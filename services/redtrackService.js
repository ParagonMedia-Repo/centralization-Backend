const axios = require("axios");
const dns = require("dns");
const { promises: dnsPromises } = dns;
const REDTRACK_CONFIG = require("../config/redtrack");

// Prefer public resolvers so we see what RedTrack is likely to see.
try {
  dns.setServers(["1.1.1.1", "8.8.8.8", "1.0.0.1"]);
} catch (_) {
  // ignore — some environments disallow setServers
}

// Create axios client with base configuration
// RedTrack uses api_key as a query parameter for authentication
const client = axios.create({
  baseURL: REDTRACK_CONFIG.API_URL,
  headers: {
    "Content-Type": "application/json",
  },
});

// Add axios interceptor to automatically add api_key query parameter to all requests
client.interceptors.request.use(
  (config) => {
    // Add api_key as query parameter to all requests
    if (REDTRACK_CONFIG.API_KEY) {
      config.params = config.params || {};
      config.params.api_key = REDTRACK_CONFIG.API_KEY;
    }
    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeHost(host) {
  return String(host || "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
}

/**
 * Build tracking domain from root domain
 * @param {string} rootDomain - Root domain name
 * @returns {string} Tracking domain (trk.{rootDomain})
 */
function buildTrackingDomain(rootDomain) {
  return `trk.${rootDomain}`; // e.g., trk.sample123.com
}

/**
 * Get RedTrack dedicated domain from config
 * @returns {string} Dedicated domain
 */
function getRedTrackDedicatedDomain() {
  return REDTRACK_CONFIG.DEDICATED_DOMAIN;
}

/**
 * Acceptable CNAME targets for our dedicated tracking host.
 * RedTrack accepts both .ttrk.io and .ttrk.net variants.
 */
function getAcceptedDedicatedHosts(dedicatedDomain) {
  const primary = normalizeHost(dedicatedDomain);
  if (!primary) return [];
  const hosts = new Set([primary]);
  if (primary.endsWith(".ttrk.io")) {
    hosts.add(primary.replace(/\.ttrk\.io$/, ".ttrk.net"));
  } else if (primary.endsWith(".ttrk.net")) {
    hosts.add(primary.replace(/\.ttrk\.net$/, ".ttrk.io"));
  }
  return [...hosts];
}

/**
 * Resolve public CNAME chain for tracking host.
 * @param {string} trackingDomain
 * @returns {Promise<string[]>}
 */
async function resolveTrackingCnames(trackingDomain) {
  try {
    const records = await dnsPromises.resolveCname(trackingDomain);
    return (records || []).map(normalizeHost).filter(Boolean);
  } catch (err) {
    if (err && (err.code === "ENODATA" || err.code === "ENOTFOUND")) {
      return [];
    }
    // Some resolvers throw ENOTIMP / ESERVFAIL while propagating
    return [];
  }
}

function cnamesPointToDedicated(cnames, dedicatedDomain) {
  const accepted = new Set(getAcceptedDedicatedHosts(dedicatedDomain));
  if (!accepted.size) return false;
  return (cnames || []).some((c) => accepted.has(normalizeHost(c)));
}

/**
 * Poll public DNS until trk.{domain} CNAMEs to the dedicated RedTrack host.
 * Fixes races where RedTrack checks DNS before Cloudflare/public resolvers catch up.
 *
 * @param {string} trackingDomain - e.g. trk.example.com
 * @param {object} [options]
 * @param {string} [options.dedicatedDomain]
 * @param {number} [options.pollMs]
 * @param {number} [options.maxWaitMs]
 * @returns {Promise<{ ok: boolean, cnames: string[], waitedMs: number, reason?: string }>}
 */
async function waitForTrackingCname(trackingDomain, options = {}) {
  const dedicatedDomain =
    options.dedicatedDomain || getRedTrackDedicatedDomain();
  const pollMs = options.pollMs ?? REDTRACK_CONFIG.DNS_POLL_MS ?? 5000;
  const maxWaitMs =
    options.maxWaitMs ?? REDTRACK_CONFIG.DNS_MAX_WAIT_MS ?? 120000;
  const accepted = getAcceptedDedicatedHosts(dedicatedDomain);

  if (!dedicatedDomain) {
    return {
      ok: false,
      cnames: [],
      waitedMs: 0,
      reason: "REDTRACK_DEDICATED_DOMAIN not configured",
    };
  }

  const started = Date.now();
  let lastCnames = [];
  let attempt = 0;

  console.log(
    `⏳ [RedTrack] Waiting for public DNS: ${trackingDomain} CNAME → ${accepted.join(
      " | "
    )} (max ${Math.round(maxWaitMs / 1000)}s, poll ${pollMs}ms)`
  );

  while (Date.now() - started <= maxWaitMs) {
    attempt += 1;
    lastCnames = await resolveTrackingCnames(trackingDomain);
    if (cnamesPointToDedicated(lastCnames, dedicatedDomain)) {
      const waitedMs = Date.now() - started;
      console.log(
        `✅ [RedTrack] DNS ready for ${trackingDomain} → ${lastCnames.join(
          ", "
        )} (waited ${waitedMs}ms, checks=${attempt})`
      );
      return { ok: true, cnames: lastCnames, waitedMs };
    }

    const waitedMs = Date.now() - started;
    const remaining = maxWaitMs - waitedMs;
    console.log(
      `🔄 [RedTrack] DNS not ready yet for ${trackingDomain} ` +
        `(saw: ${lastCnames.length ? lastCnames.join(", ") : "none"}; ` +
        `check ${attempt}, ${waitedMs}ms elapsed)`
    );
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
  }

  return {
    ok: false,
    cnames: lastCnames,
    waitedMs: Date.now() - started,
    reason: lastCnames.length
      ? `CNAME is ${lastCnames.join(", ")} (expected ${accepted.join(" or ")})`
      : `No CNAME found for ${trackingDomain} within ${maxWaitMs}ms`,
  };
}

function extractRedTrackErrorMessage(error) {
  return (
    error?.response?.data?.error ||
    error?.response?.data?.message ||
    error?.response?.data?.errors?.[0]?.message ||
    error?.message ||
    "Unknown RedTrack error"
  );
}

function isCnameVerifyErrorMessage(message) {
  const msg = String(message || "").toLowerCase();
  return (
    msg.includes("can't check your cname") ||
    msg.includes("cannot check your cname") ||
    msg.includes("cname should point") ||
    msg.includes("cname record") ||
    (msg.includes("cname") && msg.includes("point"))
  );
}

function isAlreadyExistsErrorMessage(message) {
  const msg = String(message || "").toLowerCase();
  return (
    (msg.includes("already") && msg.includes("exist")) ||
    msg.includes("duplicate") ||
    msg.includes("taken")
  );
}

/**
 * If domain is already in RedTrack, return its id.
 * @param {string} trackingDomain
 * @returns {Promise<string|null>}
 */
async function findExistingRedTrackDomainId(trackingDomain) {
  const want = normalizeHost(trackingDomain);
  try {
    const res = await client.get("/domains");
    const list = Array.isArray(res.data)
      ? res.data
      : res.data?.items || res.data?.data || res.data?.domains || [];
    for (const row of list) {
      const url = normalizeHost(row?.url || row?.domain || row?.name);
      if (url === want || url === `https://${want}` || url.endsWith(want)) {
        const id = row?.id || row?.domain_id || row?.domainId;
        if (id) return String(id);
      }
    }
  } catch (err) {
    console.warn(
      `⚠️  [RedTrack] Could not list domains while resolving existing entry: ${err.message}`
    );
  }
  return null;
}

function isRetryableRegistrationError(error) {
  const status = error?.response?.status;
  const message = extractRedTrackErrorMessage(error);

  if (status >= 500 || status === 429) return true;
  if (
    error?.code === "ETIMEDOUT" ||
    error?.code === "ECONNRESET" ||
    error?.code === "ECONNREFUSED" ||
    error?.code === "ENOTFOUND"
  ) {
    return true;
  }
  if (
    String(message).includes("time limit") ||
    String(message).includes("timeout") ||
    String(message).includes("MaxTimeMSExpired")
  ) {
    return true;
  }
  // RedTrack CNAME checks are flaky until public DNS propagates — always retry.
  if (isCnameVerifyErrorMessage(message)) return true;
  return false;
}

function retryDelayMs(attempt, error) {
  const message = extractRedTrackErrorMessage(error);
  // CNAME verify failures need longer gaps (RedTrack + public DNS).
  if (isCnameVerifyErrorMessage(message)) {
    return Math.min(15000 * attempt, 60000); // 15s, 30s, 45s... max 60s
  }
  return Math.min(1000 * Math.pow(2, Math.max(0, attempt - 1)), 20000);
}

/**
 * Add domain to RedTrack with DNS wait + retry logic for CNAME verification races.
 * @param {string} rootDomain - Root domain name
 * @param {number} [maxRetries] - Maximum registration attempts
 * @returns {Promise<object>} Domain ID and tracking domain
 */
async function addRedTrackDomain(
  rootDomain,
  maxRetries = REDTRACK_CONFIG.REGISTER_MAX_RETRIES || 8
) {
  const trackingDomain = buildTrackingDomain(rootDomain); // trk.sample123.com
  const dedicatedDomain = getRedTrackDedicatedDomain();

  // Wait for public DNS before first RedTrack call (fixes premature CNAME rejects).
  const dnsWait = await waitForTrackingCname(trackingDomain, {
    dedicatedDomain,
  });
  if (!dnsWait.ok) {
    console.warn(
      `⚠️  [RedTrack] DNS wait did not fully confirm CNAME (${dnsWait.reason}). Continuing with extended RedTrack retries...`
    );
  }

  const payload = {
    url: trackingDomain,
    rootDomain: rootDomain,
    type: "track",
    use_auto_generated_ssl: true,
  };

  console.log(`📤 Sending to RedTrack:`, JSON.stringify(payload, null, 2));

  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      if (attempt > 1) {
        // Re-check DNS between CNAME-related retries.
        if (isCnameVerifyErrorMessage(extractRedTrackErrorMessage(lastError))) {
          await waitForTrackingCname(trackingDomain, {
            dedicatedDomain,
            maxWaitMs: Math.min(
              REDTRACK_CONFIG.DNS_MAX_WAIT_MS || 120000,
              45000
            ),
          });
        }
        const delay = retryDelayMs(attempt - 1, lastError);
        console.log(
          `🔄 [RedTrack] Retrying registration (attempt ${attempt}/${maxRetries}) after ${delay}ms...`
        );
        await sleep(delay);
      } else {
        console.log(
          `🚀 [RedTrack] Attempting domain registration (attempt ${attempt}/${maxRetries})...`
        );
      }

      console.log(
        `📤 [RedTrack] POST /domains with payload:`,
        JSON.stringify(payload, null, 2)
      );
      const createRes = await client.post("/domains", payload);
      console.log(
        `✅ [RedTrack] API request successful (status: ${createRes.status})`
      );
      console.log(
        `📥 [RedTrack] Response data:`,
        JSON.stringify(createRes.data, null, 2)
      );

      const domainId =
        createRes.data?.id ||
        createRes.data?.domain?.id ||
        createRes.data?.data?.id ||
        createRes.data?.result?.id;

      if (!domainId) {
        console.error(
          "RedTrack response structure:",
          JSON.stringify(createRes.data, null, 2)
        );
        throw new Error("Failed to get domain ID from RedTrack response");
      }

      console.log(
        `🔐 [RedTrack] Attempting to enable SSL for domain ID: ${domainId}`
      );
      try {
        await client.post(`/domains/regenerated_free_ssl/${domainId}`);
        console.log(`✅ [RedTrack] Free SSL enabled for ${trackingDomain}`);
      } catch (sslError) {
        const errorMessage =
          sslError.response?.data?.error || sslError.message || "";

        if (
          errorMessage.includes("custom ssl certificate") ||
          errorMessage.includes("auto-generated ssl") ||
          errorMessage.includes("already enabled") ||
          errorMessage.includes("already active") ||
          errorMessage.includes("choose one of them")
        ) {
          console.log(
            `ℹ️  [RedTrack] SSL is already configured for ${trackingDomain}. Skipping SSL regeneration.`
          );
        } else {
          console.warn(
            `⚠️  [RedTrack] SSL regeneration may have failed: ${sslError.message}`
          );
          if (sslError.response) {
            console.warn(
              `⚠️  [RedTrack] SSL error response:`,
              JSON.stringify(sslError.response.data, null, 2)
            );
          }
        }
      }

      return {
        domainId: String(domainId),
        trackingDomain,
        status: "pending",
        dnsWait,
      };
    } catch (error) {
      lastError = error;
      const errorMessage = extractRedTrackErrorMessage(error);

      // Domain already registered → treat as success when we can resolve the id.
      if (isAlreadyExistsErrorMessage(errorMessage)) {
        const existingId = await findExistingRedTrackDomainId(trackingDomain);
        if (existingId) {
          console.log(
            `ℹ️  [RedTrack] Domain already exists; reusing id ${existingId} for ${trackingDomain}`
          );
          return {
            domainId: existingId,
            trackingDomain,
            status: "existing",
            dnsWait,
          };
        }
      }

      const retryable = isRetryableRegistrationError(error);
      if (attempt === maxRetries || !retryable) {
        console.log(
          `🛑 [RedTrack] Stopping retries - ${
            attempt === maxRetries
              ? "max attempts reached"
              : "error is not retryable"
          }`
        );
        break;
      }

      console.warn(
        `⚠️  [RedTrack] Registration attempt ${attempt} failed (retryable): ${errorMessage}`
      );
      if (error.response) {
        console.warn(
          `⚠️  [RedTrack] Error response:`,
          JSON.stringify(error.response.data, null, 2)
        );
      }
    }
  }

  if (!lastError) {
    console.error(
      "❌ [RedTrack] Registration failed with unknown error after retries."
    );
    return {
      domainId: null,
      trackingDomain,
      status: "skipped",
      reason: "Unknown error - no error captured",
    };
  }

  const error = lastError;
  const errorMessage = extractRedTrackErrorMessage(error);
  console.error(
    `❌ [RedTrack] All retries exhausted (${maxRetries} attempts). Final error:`,
    errorMessage
  );

  if (error.response) {
    console.error("RedTrack API Error Status:", error.response.status);
    console.error(
      "RedTrack API Error Data:",
      JSON.stringify(error.response.data, null, 2)
    );
  }

  console.warn(`⚠️  RedTrack registration failed (non-fatal): ${errorMessage}`);
  console.warn(
    `⚠️  Domain will be created successfully, but RedTrack registration will need to be done manually`
  );

  return {
    domainId: null,
    trackingDomain,
    status: "skipped",
    reason: errorMessage,
  };
}

/**
 * Check domain status in RedTrack
 * @param {string} domainId - RedTrack domain ID
 * @returns {Promise<object>} Domain status information
 */
async function checkDomainStatus(domainId) {
  try {
    const response = await client.get(`/domains/${domainId}`);
    const domain = response.data;

    return {
      id: domain.id,
      url: domain.url,
      status: domain.status || "pending", // 'active', 'pending', 'failed'
      sslEnabled: domain.sslEnabled || false,
      verified: domain.verified || false,
    };
  } catch (error) {
    console.error("Error checking domain status:", error);
    if (error.response) {
      throw new Error(
        `Failed to check domain status: ${
          error.response.data?.message || error.message
        }`
      );
    }
    throw new Error(`Failed to check domain status: ${error.message}`);
  }
}

/**
 * Delete domain from RedTrack
 * @param {string} domainId - RedTrack domain ID
 * @returns {Promise<boolean>}
 */
async function deleteRedTrackDomain(domainId) {
  try {
    await client.delete(`/domains/${domainId}`);
    console.log(`✅ Deleted RedTrack domain (ID: ${domainId})`);
    return true;
  } catch (error) {
    console.error("Error deleting RedTrack domain:", error);
    // If domain doesn't exist, that's okay - it's already deleted
    if (error.response && error.response.status === 404) {
      console.log(
        `ℹ️  RedTrack domain (ID: ${domainId}) not found, already deleted`
      );
      return true;
    }
    throw new Error(`Failed to delete RedTrack domain: ${error.message}`);
  }
}

/**
 * Classify a traffic channel (source) by naming prefix.
 * GG - = Google, FB - = Facebook, everything else = other.
 * @param {string} title - Channel title from RedTrack
 * @returns {"google"|"facebook"|"other"}
 */
function getTrafficChannelPlatform(title) {
  const name = String(title || "").trim();
  // Non-MCC: "GG - …" · MCC: "GG 2 - …"
  if (/^GG(\s*2)?\s*-/i.test(name)) return "google";
  if (/^FB\s*-/i.test(name)) return "facebook";
  return "other";
}

/**
 * Fetch all traffic sources (RedTrack UI: "traffic channels") with pagination.
 * @param {object} [options]
 * @param {number} [options.per=100] - Page size
 * @returns {Promise<object[]>}
 */
async function getAllTrafficSources({ per = 100 } = {}) {
  const sources = [];
  let page = 1;

  while (true) {
    const res = await client.get("/sources", { params: { page, per } });
    const batch = Array.isArray(res.data)
      ? res.data
      : res.data?.items || [];

    if (!batch.length) break;

    sources.push(...batch);
    if (batch.length < per) break;
    page += 1;
  }

  return sources;
}

/**
 * Group traffic sources by platform using GG / FB title prefixes.
 * @param {object[]} sources
 * @returns {{ google: object[], facebook: object[], other: object[], counts: object }}
 */
function groupTrafficSourcesByPlatform(sources) {
  const grouped = { google: [], facebook: [], other: [] };

  for (const source of sources) {
    const platform = getTrafficChannelPlatform(source.title);
    grouped[platform].push(source);
  }

  return {
    ...grouped,
    counts: {
      total: sources.length,
      google: grouped.google.length,
      facebook: grouped.facebook.length,
      other: grouped.other.length,
    },
  };
}

/**
 * Fetch all traffic channels and group by GG (Google) vs FB (Facebook).
 * @returns {Promise<{ google: object[], facebook: object[], other: object[], counts: object }>}
 */
async function getGroupedTrafficChannels() {
  const sources = await getAllTrafficSources();
  return groupTrafficSourcesByPlatform(sources);
}

/**
 * @param {object} sub
 * @param {object} templateSub
 * @returns {object}
 */
function normalizeSubAgainstTemplate(sub, templateSub) {
  const normalized = {};
  for (const key of ["value", "hint", "role", "alias"]) {
    if (key in templateSub) {
      normalized[key] = sub?.[key] ?? "";
    }
  }
  return normalized;
}

/**
 * Deep-clone the template subs for writing to RedTrack.
 * @param {object[]} template
 * @returns {object[]}
 */
function cloneSubsTemplate(template) {
  return template.map((entry) => ({ ...entry }));
}

/**
 * @param {object} sub
 * @param {object} templateSub
 * @returns {boolean}
 */
function subMatchesTemplate(sub, templateSub) {
  for (const key of ["value", "hint", "role", "alias"]) {
    if (key in templateSub) {
      if ((sub?.[key] ?? "") !== templateSub[key]) {
        return false;
      }
    } else if (sub?.[key] !== undefined && sub[key] !== "") {
      return false;
    }
  }
  return true;
}

/**
 * True when current subs match the template exactly (index, fields, values).
 * @param {object[]|undefined} current
 * @param {object[]} template
 * @returns {boolean}
 */
function subsMatchTemplate(current, template) {
  if (!Array.isArray(current) || current.length !== template.length) {
    return false;
  }
  for (let i = 0; i < template.length; i++) {
    if (!subMatchesTemplate(current[i], template[i])) {
      return false;
    }
  }
  return true;
}

/**
 * @param {string} sourceId
 * @returns {Promise<object>}
 */
async function getTrafficSourceById(sourceId) {
  const res = await client.get(`/sources/${sourceId}`);
  return res.data;
}

/**
 * @param {string} sourceId
 * @param {object} sourceData - Full source payload (GET + edits)
 * @returns {Promise<object>}
 */
async function updateTrafficSource(sourceId, sourceData) {
  const payload = { ...sourceData, id: sourceData.id || sourceId };
  delete payload.stat;

  const res = await client.put(`/sources/${sourceId}`, payload);
  return res.data;
}

/**
 * Best-effort: persist Ads + MCC IDs on the source for portal/copy use.
 * RedTrack's Google OAuth Customer/MCC fields live in a private integration
 * object (not exposed on public /sources), so users still paste IDs after OAuth.
 */
async function pushGoogleAccountIdsToSource(sourceId, { adsAccountId, mccAccountId }) {
  const full = await getTrafficSourceById(sourceId);
  const prevIntegrations =
    full?.integrations && typeof full.integrations === "object"
      ? full.integrations
      : {};
  const prevParams =
    prevIntegrations.params && typeof prevIntegrations.params === "object"
      ? prevIntegrations.params
      : {};

  const nextParams = {
    ...prevParams,
    google_ads_customer_id: String(adsAccountId || ""),
    customer_id: String(adsAccountId || ""),
  };
  if (mccAccountId) {
    nextParams.google_mcc_account_id = String(mccAccountId);
    nextParams.mcc_account_id = String(mccAccountId);
  }

  const updated = await updateTrafficSource(sourceId, {
    ...full,
    integrations: {
      ...prevIntegrations,
      params: nextParams,
    },
  });

  return {
    ok: true,
    method: "integrations.params",
    persisted: {
      google_ads_customer_id: updated?.integrations?.params?.google_ads_customer_id || null,
      google_mcc_account_id: updated?.integrations?.params?.google_mcc_account_id || null,
    },
    channel: updated,
  };
}

/**
 * Mirror RedTrack "Save Changes": force name + defaults + additional params (subs).
 * Returns verified channel only when title/subs/cost_level stuck.
 */
async function saveGoogleTrafficChannelBasics(sourceId, parsed, createPayload) {
  const { GG_CHANNEL_DEFAULTS } = require("../config/redtrackGgChannel");
  if (!sourceId) {
    return { ok: false, error: "missing_source_id", channel: null };
  }

  const full = await getTrafficSourceById(sourceId);
  const saved = await updateTrafficSource(sourceId, {
    ...full,
    title: parsed.title,
    alias: GG_CHANNEL_DEFAULTS.alias,
    cost_level: GG_CHANNEL_DEFAULTS.costLevel,
    currency: GG_CHANNEL_DEFAULTS.currency,
    ref_id: GG_CHANNEL_DEFAULTS.refId,
    external_id: "",
    postback_url: "",
    postback_pixel: "",
    status: GG_CHANNEL_DEFAULTS.status,
    enable_direct_traffic: false,
    enable_parallel_tracking: false,
    subs: createPayload.subs,
  });

  const verified = await getTrafficSourceById(sourceId);
  const titleOk = String(verified?.title || "").trim() === parsed.title;
  const costOk =
    String(verified?.cost_level || "").toLowerCase() ===
    GG_CHANNEL_DEFAULTS.costLevel;
  const currencyOk =
    String(verified?.currency || "").toUpperCase() ===
    GG_CHANNEL_DEFAULTS.currency;
  const refOk = String(verified?.ref_id || "") === GG_CHANNEL_DEFAULTS.refId;
  const subsOk = subsMatchTemplate(verified?.subs, createPayload.subs);

  const ok = titleOk && costOk && currencyOk && refOk && subsOk;
  return {
    ok,
    channel: verified || saved,
    checks: {
      titleOk,
      costOk,
      currencyOk,
      refOk,
      subsOk,
      subsCount: Array.isArray(verified?.subs) ? verified.subs.length : 0,
    },
    error: ok
      ? null
      : "Channel save verification failed (name / cost level / additional params).",
  };
}

/**
 * Create a Google (GG / GG 2) traffic channel with portal defaults + GG subs template.
 * Sequence mirrors RedTrack UI:
 *  1) set channel name
 *  2) set additional params (GG subs)
 *  3) Save Changes
 *  4) only then return /sources/edit/{id} for Sign in with Google
 *
 * @param {{ title: string, isMcc?: boolean|string }} input
 */
async function createGoogleTrafficChannel(input = {}) {
  const {
    parseGoogleTrafficChannelName,
    buildGoogleTrafficChannelCreatePayload,
    buildRedTrackSourceEditUrl,
    buildGoogleOauthInstructions,
    GG_CHANNEL_DEFAULTS,
  } = require("../config/redtrackGgChannel");
  const {
    lookupParentMccAccount,
    formatAdsCustomerId,
  } = require("./googleAdsMccLookupService");

  const parsed = parseGoogleTrafficChannelName(input.title, {
    isMcc: input.isMcc,
  });
  if (!parsed.ok) {
    const err = new Error(parsed.error);
    err.code = "invalid_channel_name";
    err.statusCode = 400;
    throw err;
  }

  // 1–2) Create with name + additional params (subs) + defaults
  const createPayload = buildGoogleTrafficChannelCreatePayload(parsed);
  const createRes = await client.post("/sources", createPayload);
  let channel = createRes.data;
  if (!channel?.id) {
    const err = new Error("RedTrack did not return a source id after create.");
    err.code = "redtrack_create_failed";
    err.statusCode = 502;
    throw err;
  }

  // 3) Explicit Save Changes (PUT) — same fields as the Edit Channel modal
  const saveResult = await saveGoogleTrafficChannelBasics(
    channel.id,
    parsed,
    createPayload
  );
  channel = saveResult.channel || channel;
  if (!saveResult.ok) {
    const err = new Error(saveResult.error || "Failed to save channel basics.");
    err.code = "redtrack_save_failed";
    err.statusCode = 502;
    err.details = {
      sourceId: channel.id,
      checks: saveResult.checks || null,
    };
    throw err;
  }

  let mccLookup = {
    ok: false,
    adsAccountId: parsed.adsAccountId,
    adsAccountDisplay: parsed.adsAccountDisplay,
    mccAccountId: null,
    mccAccountDisplay: null,
  };
  try {
    mccLookup = await lookupParentMccAccount({
      adsAccountId: parsed.adsAccountId,
      isMcc: parsed.isMcc,
    });
  } catch (error) {
    mccLookup = {
      ok: false,
      error: error.message,
      adsAccountId: parsed.adsAccountId,
      adsAccountDisplay: parsed.adsAccountDisplay,
      mccAccountId: null,
      mccAccountDisplay: null,
    };
  }

  let idPush = { ok: false, skipped: true, reason: "no_source_id" };
  if (channel?.id && parsed.adsAccountId) {
    try {
      idPush = await pushGoogleAccountIdsToSource(channel.id, {
        adsAccountId: parsed.adsAccountId,
        mccAccountId: mccLookup.mccAccountId || null,
      });
      if (idPush.channel) channel = idPush.channel;
    } catch (error) {
      idPush = {
        ok: false,
        error: error.response?.data || error.message,
      };
    }
  }

  // 4) Only after successful save — deep-link for Sign in with Google
  const connectUrl = buildRedTrackSourceEditUrl(channel.id);
  const adsAccountDisplay =
    mccLookup.adsAccountDisplay ||
    parsed.adsAccountDisplay ||
    formatAdsCustomerId(parsed.adsAccountId);
  const mccAccountDisplay =
    mccLookup.mccAccountDisplay || formatAdsCustomerId(mccLookup.mccAccountId);
  const oauthInstructions = buildGoogleOauthInstructions({
    isMcc: parsed.isMcc,
    adsAccountDisplay,
    mccAccountDisplay,
  });

  return {
    ok: true,
    channel: {
      ...channel,
      platform: "google",
    },
    parsed: {
      title: parsed.title,
      isMcc: parsed.isMcc,
      prefix: parsed.prefix,
      adsAccountId: parsed.adsAccountId,
      adsAccountDisplay,
    },
    defaults: {
      alias: GG_CHANNEL_DEFAULTS.alias,
      costLevel: GG_CHANNEL_DEFAULTS.costLevel,
      costUpdateFrequencyMinutes:
        GG_CHANNEL_DEFAULTS.costUpdateFrequencyMinutes,
      currency: GG_CHANNEL_DEFAULTS.currency,
      refId: GG_CHANNEL_DEFAULTS.refId,
    },
    save: {
      ok: true,
      checks: saveResult.checks,
      stepsCompleted: [
        "channel_name",
        "additional_params",
        "save_changes",
      ],
    },
    googleConnect: {
      required: true,
      status: channel?.integration_id ? "connected" : "not_connected",
      integrationId: channel?.integration_id || null,
      adsAccountId: parsed.adsAccountId,
      adsAccountDisplay,
      mccAccountId: mccLookup.mccAccountId || null,
      mccAccountDisplay,
      mccLookup,
      idPush,
      // Ready only after Save Changes succeeded above.
      ready: true,
      connectUrl,
      openInNewTab: true,
      iframeSupported: false,
      iframeBlockedReason:
        "RedTrack sets X-Frame-Options: DENY; Google OAuth also blocks iframes.",
      oauthInstructions,
    },
  };
}

/**
 * List campaigns (paginated) and return those tied to a traffic source.
 * @param {string} sourceId
 */
async function findCampaignsBySourceId(sourceId) {
  const id = String(sourceId || "").trim();
  if (!id) return [];
  const matches = [];
  let page = 1;
  for (;;) {
    const res = await client.get("/campaigns", {
      params: { page, per: 100 },
    });
    const rows = Array.isArray(res.data)
      ? res.data
      : Array.isArray(res.data?.data)
        ? res.data.data
        : [];
    for (const c of rows) {
      if (String(c?.source_id || "") === id) matches.push(c);
    }
    if (rows.length < 100) break;
    page += 1;
    if (page > 40) break;
  }
  return matches;
}

/**
 * List RedTrack offers for the portal offer dropdown.
 * @returns {Promise<Array<{ id: string, title: string }>>}
 */
async function listOffers() {
  const out = [];
  let page = 1;
  for (;;) {
    const res = await client.get("/offers", { params: { page, per: 100 } });
    const rows = Array.isArray(res.data)
      ? res.data
      : Array.isArray(res.data?.data)
        ? res.data.data
        : [];
    for (const o of rows) {
      const id = o?.id;
      if (!id) continue;
      out.push({
        id: String(id),
        title: String(o.title || o.name || id),
      });
    }
    if (rows.length < 100) break;
    page += 1;
    if (page > 40) break;
  }
  out.sort((a, b) => a.title.localeCompare(b.title));
  return out;
}

/**
 * Create a RedTrack campaign for a GG traffic channel.
 * Recipe from JM Test 1 (6b1952a15378d5e7cd54af1c): CPC $0, redirect 2, tag Paragon/Elite.
 * Title: `{INITIAL} - {channelTitle}`. Idempotent per source_id.
 *
 * @param {{ sourceId: string, channelTitle?: string, offerId?: string, offerName?: string, tag?: string, initials?: string }} input
 */
async function createGoogleCampaignForSource(input = {}) {
  const {
    GG_CAMPAIGN_DEFAULTS,
    buildGoogleCampaignTitle,
    inferCampaignTagFromChannelTitle,
  } = require("../config/redtrackGgCampaign");

  const sourceId = String(input.sourceId || "").trim();
  if (!sourceId) {
    const err = new Error("sourceId is required to create a campaign.");
    err.code = "missing_source_id";
    err.statusCode = 400;
    throw err;
  }

  const channel =
    input.channelTitle != null
      ? { id: sourceId, title: input.channelTitle }
      : await getTrafficSourceById(sourceId);
  if (!channel?.id && !input.channelTitle) {
    const err = new Error("Traffic channel not found in RedTrack.");
    err.code = "source_not_found";
    err.statusCode = 404;
    throw err;
  }

  const channelTitle = String(
    input.channelTitle || channel.title || ""
  ).trim();
  const existing = await findCampaignsBySourceId(sourceId);
  if (existing.length > 0) {
    const campaign = existing[0];
    return {
      ok: true,
      created: false,
      reused: true,
      campaignId: campaign.id,
      title: campaign.title,
      sourceId,
      trackbackUrl: campaign.trackback_url || null,
      campaignEditUrl: `https://app.redtrack.io/campaigns/edit/${campaign.id}`,
      offerId:
        campaign.streams?.[0]?.stream?.offers?.[0]?.id ||
        GG_CAMPAIGN_DEFAULTS.defaultOfferId,
      offerName:
        campaign.streams?.[0]?.stream?.offers?.[0]?.name ||
        GG_CAMPAIGN_DEFAULTS.defaultOfferName,
      tag: Array.isArray(campaign.tags) ? campaign.tags[0] : null,
      campaign,
      existingCount: existing.length,
    };
  }

  const offerId = String(
    input.offerId || GG_CAMPAIGN_DEFAULTS.defaultOfferId
  ).trim();
  const offerName = String(
    input.offerName || GG_CAMPAIGN_DEFAULTS.defaultOfferName
  ).trim();
  const tag = String(
    input.tag || inferCampaignTagFromChannelTitle(channelTitle)
  ).trim();
  const campaignTitle = buildGoogleCampaignTitle(channelTitle, {
    initials: input.initials,
  });

  const streamRes = await client.post("/streams", {
    title: "",
    template: false,
    prelandings: [],
    landings: [],
    offers: [
      {
        id: offerId,
        name: offerName,
        weight: 100,
      },
    ],
  });
  const stream = streamRes.data;
  if (!stream?.id) {
    const err = new Error("RedTrack did not return a stream id after create.");
    err.code = "stream_create_failed";
    err.statusCode = 502;
    err.details = streamRes.data;
    throw err;
  }

  const campaignRes = await client.post("/campaigns", {
    title: campaignTitle,
    source_id: sourceId,
    domain_id: GG_CAMPAIGN_DEFAULTS.domainId,
    status: GG_CAMPAIGN_DEFAULTS.status,
    cost_model: GG_CAMPAIGN_DEFAULTS.costModel,
    cpc: GG_CAMPAIGN_DEFAULTS.cpc,
    tags: tag ? [tag] : [GG_CAMPAIGN_DEFAULTS.defaultTag],
    redirect_type: GG_CAMPAIGN_DEFAULTS.redirectType,
    streams: [{ id: stream.id, weight: 100 }],
  });
  const campaign = campaignRes.data;
  if (!campaign?.id) {
    const err = new Error("RedTrack did not return a campaign id after create.");
    err.code = "campaign_create_failed";
    err.statusCode = 502;
    err.details = campaignRes.data;
    throw err;
  }

  return {
    ok: true,
    created: true,
    reused: false,
    campaignId: campaign.id,
    title: campaign.title || campaignTitle,
    sourceId,
    streamId: stream.id,
    trackbackUrl: campaign.trackback_url || null,
    offerId,
    offerName,
    tag,
    initials: String(input.initials || "").trim() || null,
    campaignEditUrl: `https://app.redtrack.io/campaigns/edit/${campaign.id}`,
    campaign,
  };
}

/**
 * After the buyer signs in with Google in RedTrack UI, verify connection
 * and re-push Ads/MCC IDs into integrations.params (best-effort; RT UI
 * fields still require paste). When connected, auto-create the RT campaign
 * unless createCampaign=false.
 *
 * @param {string} sourceId
 * @param {{ adsAccountId?: string, mccAccountId?: string, isMcc?: boolean, createCampaign?: boolean|string, offerId?: string, offerName?: string, initials?: string }} [input]
 */
async function verifyGoogleTrafficChannelConnect(sourceId, input = {}) {
  const {
    buildRedTrackSourceEditUrl,
    buildGoogleOauthInstructions,
  } = require("../config/redtrackGgChannel");
  const {
    formatAdsCustomerId,
    lookupParentMccAccount,
  } = require("./googleAdsMccLookupService");

  const id = String(sourceId || "").trim();
  if (!id) {
    const err = new Error("sourceId is required.");
    err.code = "missing_source_id";
    err.statusCode = 400;
    throw err;
  }

  const channel = await getTrafficSourceById(id);
  if (!channel?.id) {
    const err = new Error("Traffic channel not found in RedTrack.");
    err.code = "source_not_found";
    err.statusCode = 404;
    throw err;
  }

  const connected = Boolean(String(channel.integration_id || "").trim());
  const title = String(channel.title || "");
  const acctMatch = title.match(/\(([^)]+)\)\s*$/);
  const fromTitleDigits = acctMatch
    ? String(acctMatch[1]).replace(/\D/g, "")
    : "";
  const adsAccountId = String(input.adsAccountId || fromTitleDigits || "").replace(
    /\D/g,
    ""
  );
  const adsAccountDisplay =
    formatAdsCustomerId(adsAccountId) ||
    (acctMatch ? acctMatch[1].trim() : null);

  let mccAccountId = input.mccAccountId
    ? String(input.mccAccountId).replace(/\D/g, "")
    : null;
  let mccAccountDisplay = mccAccountId ? formatAdsCustomerId(mccAccountId) : null;
  let mccLookup = { ok: false, skipped: !adsAccountId };

  if (adsAccountId && !mccAccountId) {
    try {
      mccLookup = await lookupParentMccAccount({
        adsAccountId,
        isMcc: Boolean(input.isMcc) || /^GG\s*2\s*-/i.test(title),
      });
      if (mccLookup?.mccAccountId) {
        mccAccountId = String(mccLookup.mccAccountId).replace(/\D/g, "");
        mccAccountDisplay =
          mccLookup.mccAccountDisplay || formatAdsCustomerId(mccAccountId);
      }
    } catch (error) {
      mccLookup = { ok: false, error: error.message };
    }
  }

  let idPush = { ok: false, skipped: !adsAccountId };
  if (adsAccountId) {
    try {
      idPush = await pushGoogleAccountIdsToSource(id, {
        adsAccountId,
        mccAccountId: mccAccountId || null,
      });
    } catch (error) {
      idPush = {
        ok: false,
        error: error.response?.data || error.message,
      };
    }
  }

  const oauthInstructions = buildGoogleOauthInstructions({
    isMcc: Boolean(input.isMcc) || /^GG\s*2\s*-/i.test(title),
    adsAccountDisplay,
    mccAccountDisplay,
  });

  const wantCampaign =
    input.createCampaign === undefined ||
    input.createCampaign === null ||
    !["0", "false", "no"].includes(
      String(input.createCampaign).trim().toLowerCase()
    );

  let campaignCreate = {
    available: true,
    deferred: false,
    attempted: false,
    skipped: true,
    reason: connected ? "not_requested" : "google_not_connected",
  };

  if (connected && wantCampaign) {
    campaignCreate.attempted = true;
    campaignCreate.skipped = false;
    try {
      const created = await createGoogleCampaignForSource({
        sourceId: id,
        channelTitle: title,
        offerId: input.offerId,
        offerName: input.offerName,
        initials: input.initials,
      });
      campaignCreate = {
        available: true,
        deferred: false,
        attempted: true,
        skipped: false,
        ok: true,
        created: created.created,
        reused: created.reused,
        campaignId: created.campaignId,
        title: created.title,
        trackbackUrl: created.trackbackUrl,
        campaignEditUrl:
          created.campaignEditUrl ||
          (created.campaignId
            ? `https://app.redtrack.io/campaigns/edit/${created.campaignId}`
            : null),
        offerId: created.offerId,
        offerName: created.offerName,
        tag: created.tag || null,
        streamId: created.streamId || null,
        message: created.reused
          ? `Reused existing campaign ${created.campaignId}.`
          : `Created campaign ${created.campaignId}.`,
      };
    } catch (error) {
      campaignCreate = {
        available: true,
        deferred: false,
        attempted: true,
        skipped: false,
        ok: false,
        error: error.code || "campaign_create_failed",
        message: error.message,
        details: error.details || error.response?.data || null,
      };
    }
  }

  let message;
  if (!connected) {
    message =
      "Google is not connected yet. Open RedTrack, Sign in with Google, paste Ads/MCC IDs, Save + Active, then click this again.";
  } else if (campaignCreate.ok && campaignCreate.campaignId) {
    message = campaignCreate.reused
      ? `Google connected. Campaign already exists: ${campaignCreate.campaignId}`
      : `Google connected. Campaign created: ${campaignCreate.campaignId}`;
  } else if (campaignCreate.attempted && campaignCreate.ok === false) {
    message = `Google connected, but campaign create failed: ${campaignCreate.message}`;
  } else {
    message =
      "Google looks connected on this channel. Confirm Ads/MCC IDs are saved in RedTrack.";
  }

  return {
    ok: true,
    sourceId: id,
    title,
    connected,
    integrationId: channel.integration_id || null,
    connectUrl: buildRedTrackSourceEditUrl(id),
    adsAccountId: adsAccountId || null,
    adsAccountDisplay,
    mccAccountId: mccAccountId || null,
    mccAccountDisplay,
    mccLookup,
    idPush,
    oauthInstructions,
    campaignCreate,
    message,
  };
}

/**
 * Quick test function to verify API key works
 * @returns {Promise<object>} Test result
 */
async function testAPIKey() {
  try {
    const res = await client.get("/domains");
    console.log("✅ RedTrack API Key Test - Status:", res.status);
    console.log(
      "✅ RedTrack API Key Test - Data:",
      JSON.stringify(res.data, null, 2)
    );
    return { success: true, status: res.status, data: res.data };
  } catch (err) {
    console.error(
      "❌ RedTrack API Key Test Error:",
      err.response?.status,
      err.response?.data || err.message
    );
    if (err.response) {
      console.error(
        "Error Details:",
        JSON.stringify(err.response.data, null, 2)
      );
    }
    return {
      success: false,
      status: err.response?.status,
      error: err.response?.data || err.message,
    };
  }
}

module.exports = {
  buildTrackingDomain,
  addRedTrackDomain,
  waitForTrackingCname,
  resolveTrackingCnames,
  checkDomainStatus,
  getRedTrackDedicatedDomain,
  deleteRedTrackDomain,
  getTrafficChannelPlatform,
  getAllTrafficSources,
  groupTrafficSourcesByPlatform,
  getGroupedTrafficChannels,
  normalizeSubAgainstTemplate,
  subMatchesTemplate,
  cloneSubsTemplate,
  subsMatchTemplate,
  getTrafficSourceById,
  updateTrafficSource,
  createGoogleTrafficChannel,
  listOffers,
  findCampaignsBySourceId,
  createGoogleCampaignForSource,
  verifyGoogleTrafficChannelConnect,
  testAPIKey,
};
