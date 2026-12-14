/**
 * CallGrid ring-tree — ingest, RPC batches, tier discovery, dry-run moves.
 */
const fs = require("fs");
const path = require("path");
const CFG = require("../config/callgridRingTreeTarget");
const slackService = require("./slackService");

const targetLocks = new Map();
/** In-memory grace timers: `${profileKey}:${destinationId}` → Timeout */
const pendingEvalTimers = new Map();
/** In-memory campaign cache: campaignId → { at, data } — no retry of failed evals. */
const campaignCache = new Map();
/** Rate-limit recovery: `${profileKey}:${destinationId}` → Timeout */
const pendingMoveRetries = new Map();
const pendingEvalRetries = new Map();
/** Serialize + pace CallGrid HTTP to avoid 429 stampedes. */
let apiGate = Promise.resolve();
let lastApiAt = 0;
/** Skip webhook call-enrich while CallGrid is rate-limiting us. */
let enrichCooldownUntil = 0;
let stateMutex = Promise.resolve();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableHttpStatus(status) {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function isRateLimitError(err) {
  if (!err) return false;
  if (err.status === 429) return true;
  if (err.code === 5001) return true;
  const msg = String(err.message || "");
  if (/rate limit/i.test(msg)) return true;
  const details = err.details;
  if (details && (details.code === 5001 || /rate limit/i.test(String(details.message || "")))) {
    return true;
  }
  return false;
}

function markEnrichCooldown(reason = "429") {
  const ms = CFG.ENRICH_COOLDOWN_AFTER_429_MS || 0;
  if (ms <= 0) return;
  enrichCooldownUntil = Math.max(enrichCooldownUntil, Date.now() + ms);
  console.warn(
    `[callgrid-ring-tree] enrich cooldown ${ms}ms after ${reason} (until ${new Date(enrichCooldownUntil).toISOString()})`
  );
}

function retryDelayMs(attempt, response, baseMs, maxMs) {
  const retryAfter = response?.headers?.get?.("retry-after");
  if (retryAfter != null && String(retryAfter).trim() !== "") {
    const asNum = Number(retryAfter);
    if (Number.isFinite(asNum)) {
      return Math.min(maxMs, Math.max(0, asNum * 1000));
    }
    const asDate = Date.parse(retryAfter);
    if (Number.isFinite(asDate)) {
      return Math.min(maxMs, Math.max(0, asDate - Date.now()));
    }
  }
  const exp = Math.min(maxMs, baseMs * 2 ** attempt);
  const jitter = Math.floor(Math.random() * 250);
  return exp + jitter;
}

async function withApiGate(fn) {
  const run = apiGate.then(async () => {
    const minInterval = CFG.API_MIN_INTERVAL_MS || 0;
    const wait = Math.max(0, minInterval - (Date.now() - lastApiAt));
    if (wait > 0) await sleep(wait);
    try {
      return await fn();
    } finally {
      lastApiAt = Date.now();
    }
  });
  apiGate = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function withStateMutex(fn) {
  const run = stateMutex.then(fn, fn);
  stateMutex = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function emptyState() {
  return { version: 2, profiles: {} };
}

function ensureProfileState(state, profileKey) {
  if (!state.profiles[profileKey]) {
    state.profiles[profileKey] = { destinations: {}, lastMoveAt: {} };
  }
  return state.profiles[profileKey];
}

async function loadState() {
  try {
    const raw = await fs.promises.readFile(CFG.STATE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return emptyState();
    if (!parsed.profiles) {
      return {
        version: 2,
        profiles: parsed.destinations
          ? { medicare: { destinations: parsed.destinations, lastMoveAt: parsed.lastMoveAt || {} } }
          : {},
      };
    }
    return parsed;
  } catch (err) {
    if (err.code === "ENOENT") return emptyState();
    throw err;
  }
}

async function saveState(state) {
  await fs.promises.mkdir(path.dirname(CFG.STATE_FILE), { recursive: true });
  const tmp = `${CFG.STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await fs.promises.rename(tmp, CFG.STATE_FILE);
}

async function appendEvent(entry = {}) {
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
  await fs.promises.mkdir(path.dirname(CFG.EVENTS_FILE), { recursive: true });
  await fs.promises.appendFile(CFG.EVENTS_FILE, line, "utf8");
}

function parseRevenue(value) {
  if (value == null || value === "") return 0;
  const n = parseFloat(String(value).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
}

function isBlankOrPlaceholder(value) {
  const s = String(value ?? "").trim();
  if (!s) return true;
  const lower = s.toLowerCase();
  if (["-no value-", "no value", "null", "undefined", "none", "n/a", "na"].includes(lower)) {
    return true;
  }
  // Unresolved CallGrid tokens: [[tag:X]], [[destinationId]], {{x}}, [x]
  if (/^\[\[[^\]]+\]\]$/.test(s)) return true;
  if (/^\[[^\]]+\]$/.test(s) || /^\{\{[^}]+\}\}$/.test(s)) return true;
  return false;
}

function normalizePhone(phone) {
  return String(phone || "").replace(/\D/g, "");
}

function pick(src, ...keys) {
  for (const k of keys) {
    const parts = String(k).split(".");
    let cur = src;
    for (const p of parts) {
      if (cur == null || typeof cur !== "object") {
        cur = undefined;
        break;
      }
      cur = cur[p];
    }
    if (cur != null && String(cur).trim() !== "") return String(cur).trim();
  }
  return "";
}

function parseIngestParams(query = {}, body = {}) {
  const src = { ...query, ...(body && typeof body === "object" && !Array.isArray(body) ? body : {}) };
  const nestedCall = src.call && typeof src.call === "object" ? src.call : {};
  const nestedTags = src.tags && typeof src.tags === "object" ? src.tags : {};
  const merged = { ...nestedTags, ...nestedCall, ...src };
  return {
    event: pick(merged, "event", "type", "callStatus", "CallStatus"),
    callId: pick(merged, "callId", "call_id", "CallId", "id"),
    destinationId: pick(merged, "destinationId", "destination_id", "DestinationId", "destination.id"),
    destinationName: pick(merged, "destinationName", "destination_name", "DestinationName", "destination.name"),
    callerPhone: pick(merged, "callerPhone", "caller_phone", "CallerId", "callerId", "ani", "phone", "InboundNumber", "from"),
    revenue: pick(merged, "revenue", "CallRevenue", "callRevenue", "payout", "CallPayout", "conversionAmount"),
    campaignId: pick(merged, "campaignId", "campaign_id", "CampaignId", "campaign.id"),
    campaignName: pick(merged, "campaignName", "campaign_name", "CampaignName"),
    routingGroupName: pick(merged, "routingGroupName", "RoutingGroupName"),
    profileKey: pick(merged, "profile", "vertical", "profileKey"),
    callStatus: pick(merged, "callStatus", "CallStatus", "status"),
  };
}

/**
 * CallGrid webhooks often leave DestinationId / CallRevenue / RoutingGroupName blank
 * even when GET /api/call/:id has them. Backfill from the Call API when needed.
 * Kept lean: few attempts + low retry budget so enrich cannot starve live moves.
 */
async function enrichParamsFromCallApi(params) {
  const callId = params.callId;
  if (!callId) return { params, enriched: false, reason: "no_call_id" };

  const needsDestination = isBlankOrPlaceholder(params.destinationId);
  const needsRevenue = isBlankOrPlaceholder(params.revenue);
  const needsRouting = isBlankOrPlaceholder(params.routingGroupName);
  const needsDestName = isBlankOrPlaceholder(params.destinationName);
  const needsCaller = isBlankOrPlaceholder(params.callerPhone);
  const needsCampaign = isBlankOrPlaceholder(params.campaignId);

  if (!needsDestination && !needsRevenue && !needsRouting && !needsDestName && !needsCaller && !needsCampaign) {
    return { params, enriched: false, reason: "already_complete" };
  }

  // DestinationId is required to ingest; optional fields alone are not worth burning quota.
  if (!needsDestination && Date.now() < enrichCooldownUntil) {
    return { params, enriched: false, reason: "enrich_cooldown_optional" };
  }
  if (Date.now() < enrichCooldownUntil) {
    return { params, enriched: false, reason: "enrich_cooldown" };
  }

  const maxAttempts = Math.max(1, CFG.ENRICH_MAX_ATTEMPTS || 2);
  const retryDelay = Math.max(0, CFG.ENRICH_RETRY_DELAY_MS || 2500);
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0 && retryDelay > 0) {
      await sleep(retryDelay);
    }
    try {
      const call = await callgridGet(`/api/call/${encodeURIComponent(callId)}`, {
        maxRetries: CFG.ENRICH_API_MAX_RETRIES ?? 1,
        purpose: "enrich",
      });
      const tags = call?.tags && typeof call.tags === "object" ? call.tags : {};
      // Docs: destinationId/campaignId/from/callStatus are top-level; tags mirror many of them.
      const fromApi = {
        destinationId: pick(call, "destinationId") || pick(tags, "DestinationId", "destinationId"),
        destinationName: pick(tags, "DestinationName", "destinationName"),
        callerPhone:
          pick(call, "from") || pick(tags, "CallerId", "InboundNumber", "callerPhone"),
        revenue: pick(tags, "CallRevenue", "CallPayout", "revenue", "payout") || pick(call, "revenue", "payout"),
        campaignId: pick(call, "campaignId") || pick(tags, "CampaignId", "campaignId"),
        campaignName: pick(tags, "CampaignName", "campaignName"),
        routingGroupName: pick(tags, "RoutingGroupName", "routingGroupName"),
        callStatus: pick(call, "callStatus") || pick(tags, "CallStatus", "callStatus"),
      };

      const next = { ...params };
      if (needsDestination && fromApi.destinationId) next.destinationId = fromApi.destinationId;
      if (needsDestName && fromApi.destinationName) next.destinationName = fromApi.destinationName;
      if (needsCaller && fromApi.callerPhone) next.callerPhone = fromApi.callerPhone;
      if (needsRevenue && !isBlankOrPlaceholder(fromApi.revenue)) next.revenue = fromApi.revenue;
      if (needsCampaign && fromApi.campaignId) next.campaignId = fromApi.campaignId;
      if (isBlankOrPlaceholder(next.campaignName) && fromApi.campaignName) {
        next.campaignName = fromApi.campaignName;
      }
      if (needsRouting && fromApi.routingGroupName) next.routingGroupName = fromApi.routingGroupName;

      const gotDestination = !isBlankOrPlaceholder(next.destinationId);
      if (!gotDestination && needsDestination) {
        // Call exists but destination not set yet — limited retries only.
        lastError = new Error("destination_not_ready");
        continue;
      }

      return {
        params: next,
        enriched: true,
        reason: "call_api",
        attempt: attempt + 1,
        callStatus: fromApi.callStatus || null,
        fromApi,
      };
    } catch (err) {
      lastError = err;
      if (isRateLimitError(err)) {
        markEnrichCooldown("enrich_429");
        console.warn("[callgrid-ring-tree] call API enrich rate-limited:", callId, err.message);
        return { params, enriched: false, reason: "rate_limited", error: err.message };
      }
      const notFound =
        err.status === 404 || /not found/i.test(String(err.message || ""));
      if (!notFound) {
        console.warn("[callgrid-ring-tree] call API enrich failed:", callId, err.message);
        return { params, enriched: false, reason: "api_error", error: err.message };
      }
      // retry on Call not found
    }
  }

  console.warn(
    "[callgrid-ring-tree] call API enrich failed:",
    callId,
    lastError?.message || "exhausted_retries"
  );
  return {
    params,
    enriched: false,
    reason: "api_error",
    error: lastError?.message || "exhausted_retries",
  };
}

function asArray(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.items)) return payload.items;
  return [];
}

async function callgridRequest(method, apiPath, body = null, options = {}) {
  const apiKey = CFG.getApiKey();
  if (!apiKey) {
    const err = new Error("CALLGRID_API_KEY is not configured on the server.");
    err.code = "missing_api_key";
    throw err;
  }

  const maxRetries =
    options.maxRetries != null ? Number(options.maxRetries) : CFG.API_MAX_RETRIES ?? 6;
  const baseMs = CFG.API_RETRY_BASE_MS || 1000;
  const maxMs = CFG.API_RETRY_MAX_MS || 60000;
  const purpose = options.purpose || method.toLowerCase();
  const url = `${CFG.API_BASE_URL}${apiPath.startsWith("/") ? apiPath : `/${apiPath}`}`;

  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let response;
    try {
      response = await withApiGate(() =>
        fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/json",
            ...(method === "PATCH" || method === "POST"
              ? { "Content-Type": "application/json" }
              : {}),
          },
          body: body != null ? JSON.stringify(body) : undefined,
        })
      );
    } catch (err) {
      // Network / fetch failures: retry like 5xx
      lastErr = err;
      if (err?.code === "missing_api_key") throw err;
      if (attempt >= maxRetries) throw err;
      if (isRateLimitError(err)) markEnrichCooldown(`${purpose}_429`);
      const waitMs = retryDelayMs(attempt, null, baseMs, maxMs);
      console.warn(
        `[callgrid-ring-tree] CallGrid ${method} ${apiPath} network error (attempt ${attempt + 1}/${maxRetries + 1}): ${err.message} — retry in ${waitMs}ms`
      );
      await sleep(waitMs);
      continue;
    }

    const json = await response.json().catch(() => null);
    if (response.ok) return json;

    const err = new Error(
      json?.message ||
        json?.error ||
        `CallGrid HTTP ${response.status} ${method} ${apiPath}`
    );
    err.status = response.status;
    err.details = json;
    err.code = json?.code;
    lastErr = err;

    if (response.status === 429) markEnrichCooldown(`${purpose}_429`);
    if (!isRetryableHttpStatus(response.status) || attempt >= maxRetries) {
      throw err;
    }

    const waitMs = retryDelayMs(attempt, response, baseMs, maxMs);
    console.warn(
      `[callgrid-ring-tree] CallGrid ${response.status} on ${method} ${apiPath} (attempt ${attempt + 1}/${maxRetries + 1}) — retry in ${waitMs}ms`
    );
    await sleep(waitMs);
  }
  throw lastErr || new Error(`CallGrid ${method} ${apiPath} failed`);
}

async function callgridGet(apiPath, options = {}) {
  return callgridRequest("GET", apiPath, null, options);
}

async function callgridPatch(apiPath, body, options = {}) {
  return callgridRequest("PATCH", apiPath, body || {}, options);
}

async function verifyAuth() {
  const apiKey = CFG.getApiKey();
  if (!apiKey) {
    return { ok: false, error: "missing_api_key", message: "Set CALLGRID_API_KEY in .env (publisher org key)." };
  }
  try {
    const [orgPayload, campaignPayload] = await Promise.all([
      callgridGet("/api/organization"),
      callgridGet("/api/campaign"),
    ]);
    const orgs = asArray(orgPayload);
    const campaigns = asArray(campaignPayload);
    return {
      ok: true,
      organizationId: orgs[0]?.id || orgs[0]?.organizationId || process.env.CALLGRID_ORGANIZATION_ID || null,
      campaignCount: campaigns.length,
      campaigns: campaigns.map((c) => ({ id: c.id, name: c.name, paused: Boolean(c.paused), groupMode: Boolean(c.groupMode) })),
    };
  } catch (err) {
    return {
      ok: false,
      error: err.code || "auth_failed",
      status: err.status || null,
      message: err.message,
      hint:
        err.status === 401
          ? "Invalid or revoked API key — regenerate in CallGrid → Organization Settings → API Keys."
          : undefined,
    };
  }
}

async function fetchDestinationNameMap() {
  // Omit page= — CallGrid truncates paginated /api/destination results.
  const byId = new Map();
  const payload = await callgridGet("/api/destination");
  for (const row of asArray(payload)) {
    if (row?.id) byId.set(row.id, row.name || row.id);
  }
  return byId;
}

function putCampaignCache(campaignId, data) {
  const id = String(campaignId || "").trim();
  if (!id || !data) return;
  campaignCache.set(id, { at: Date.now(), data });
}

function invalidateCampaignCache(campaignId) {
  const id = String(campaignId || "").trim();
  if (!id) {
    campaignCache.clear();
    return;
  }
  campaignCache.delete(id);
}

/**
 * Fetch campaign for tier eval / discover.
 * Cached briefly so concurrent batch completions don't each hit CallGrid.
 * Does not retry failed historical evals — forward path + existing open counts only.
 */
async function fetchCampaignById(campaignId, options = {}) {
  const id = String(campaignId || "").trim();
  if (!id) {
    const err = new Error("campaignId is required");
    err.code = "missing_campaign_id";
    throw err;
  }

  const ttlMs = CFG.CAMPAIGN_CACHE_MS;
  const bypass = options.bypassCache === true;
  if (!bypass && ttlMs > 0) {
    const hit = campaignCache.get(id);
    if (hit && Date.now() - hit.at < ttlMs) {
      return hit.data;
    }
  }

  const data = await callgridGet(`/api/campaign/${encodeURIComponent(id)}`);
  if (ttlMs > 0) putCampaignCache(id, data);
  return data;
}

function findPlan(campaign, profile) {
  const plans = campaign?.routingGroups?.plans || [];
  if (profile?.planId) {
    const match = plans.find((p) => p.id === profile.planId);
    if (match) return match;
  }
  return plans[0] || null;
}

/**
 * Groups the ring-tree may move destinations between.
 * When profile.tierGroupNames is set (FE: T1/T2/T3), Sales Pulse and any other
 * groups are excluded from tierOrder and automation.
 */
function getManagedGroups(plan, profile) {
  const groups = plan?.groups || [];
  const names = profile?.tierGroupNames;
  if (Array.isArray(names) && names.length) {
    const want = new Set(names.map((n) => String(n || "").trim()));
    return groups.filter((g) => want.has(String(g.name || "").trim()));
  }
  return groups;
}

function buildTierSnapshot(campaign, profile, destNameById) {
  const plan = findPlan(campaign, profile);
  const managed = getManagedGroups(plan, profile);
  const groups = managed.map((g) => {
    const destIds = (g.destinations || [])
      .map((d) => (typeof d === "string" ? d : d?.id))
      .filter(Boolean);
    const weights = Array.isArray(g.weights) ? g.weights : [];
    return {
      id: g.id,
      name: g.name,
      mode: g.mode,
      destinationCount: destIds.length,
      destinations: destIds.map((id) => {
        const w = weights.find((row) => row.destinationId === id);
        return {
          id,
          name: destNameById.get(id) || null,
          weight: w?.weight ?? null,
          priority: w?.priority ?? null,
        };
      }),
    };
  });
  return {
    profileKey: profile.key,
    label: profile.label,
    campaignId: campaign.id,
    campaignName: campaign.name,
    paused: Boolean(campaign.paused),
    groupMode: Boolean(campaign.groupMode),
    routing: campaign.routing || null,
    plan: plan ? { id: plan.id, name: plan.name, groupCount: groups.length } : null,
    tierGroupNames: Array.isArray(profile.tierGroupNames) ? profile.tierGroupNames : null,
    tiers: groups,
    totalDestinations: groups.reduce((sum, g) => sum + g.destinationCount, 0),
  };
}

function logTierSnapshot(snapshot) {
  console.log("\n========== CallGrid Ring Tree Discovery ==========");
  console.log(`Profile: ${snapshot.label} (${snapshot.profileKey})`);
  console.log(`Campaign: ${snapshot.campaignName} (${snapshot.campaignId})`);
  console.log(`Group mode: ${snapshot.groupMode} | Routing: ${snapshot.routing}`);
  if (snapshot.plan) {
    console.log(`Plan: ${snapshot.plan.name} (${snapshot.plan.id}) — ${snapshot.plan.groupCount} tier(s)`);
  }
  for (const tier of snapshot.tiers) {
    console.log(`\n--- ${tier.name} (${tier.id}) mode=${tier.mode} targets=${tier.destinationCount} ---`);
    for (const dest of tier.destinations) {
      console.log(
        `  • ${dest.name || "(unnamed)"} | id=${dest.id} | weight=${dest.weight ?? "-"} | priority=${dest.priority ?? "-"}`
      );
    }
  }
  console.log(`\nTotal destinations in tiers: ${snapshot.totalDestinations}`);
  console.log("==================================================\n");
}

async function discoverProfile(profile, destNameById) {
  const campaign = await fetchCampaignById(profile.campaignId);
  const snapshot = buildTierSnapshot(campaign, profile, destNameById);
  logTierSnapshot(snapshot);
  return snapshot;
}

async function discoverAllCampaigns(options = {}) {
  const logToConsole = options.logToConsole !== false;
  const auth = await verifyAuth();
  if (!auth.ok) {
    if (logToConsole) console.error("[callgrid-ring-tree] auth failed:", auth.message);
    return { ok: false, auth, profiles: [], enabledProfiles: [] };
  }

  if (logToConsole) {
    console.log("\n[callgrid-ring-tree] CallGrid auth OK");
    console.log("[callgrid-ring-tree] organizationId:", auth.organizationId);
    console.log("[callgrid-ring-tree] campaigns in account:", auth.campaignCount);
    for (const c of auth.campaigns) {
      const enabledProfile = CFG.resolveProfileKeyFromCampaign(c.id, c.name);
      console.log(
        `  - ${c.name} (${c.id}) paused=${c.paused} groupMode=${c.groupMode}` +
          (enabledProfile ? ` → ENABLED profile: ${enabledProfile}` : "")
      );
    }
  }

  const destNameById = await fetchDestinationNameMap();
  const enabledProfiles = CFG.getEnabledProfiles();
  const snapshots = [];

  for (const profile of enabledProfiles) {
    try {
      const snapshot = await discoverProfile(profile, destNameById);
      snapshots.push(snapshot);
    } catch (err) {
      console.error(`[callgrid-ring-tree] discover failed for ${profile.key}:`, err.message);
      snapshots.push({
        profileKey: profile.key,
        label: profile.label,
        campaignId: profile.campaignId,
        error: err.message,
        tiers: [],
      });
    }
  }

  const payload = {
    ok: true,
    auth,
    dryRun: CFG.DRY_RUN,
    batchSize: CFG.BATCH_SIZE,
    enabledProfileKeys: enabledProfiles.map((p) => p.key),
    allCampaigns: auth.campaigns,
    profiles: snapshots,
  };

  if (logToConsole) {
    console.log("[callgrid-ring-tree] discovery complete — enabled profiles:", payload.enabledProfileKeys.join(", ") || "(none)");
  }

  return payload;
}

let startupDiscoverStarted = false;
let pendingEvalResumeStarted = false;

function resumePendingEvalsOnce() {
  if (pendingEvalResumeStarted) return;
  pendingEvalResumeStarted = true;
  setImmediate(() => {
    resumePendingEvalsOnStartup().catch((err) =>
      console.error("[callgrid-ring-tree] resume pendingEval error:", err.message)
    );
  });
}

function runStartupDiscover() {
  resumePendingEvalsOnce();
  if (startupDiscoverStarted || !CFG.STARTUP_DISCOVER) return;
  if (!CFG.getApiKey()) {
    console.warn("[callgrid-ring-tree] startup discover skipped — CALLGRID_API_KEY not set");
    return;
  }
  startupDiscoverStarted = true;
  setImmediate(async () => {
    try {
      await discoverAllCampaigns({ logToConsole: true });
    } catch (err) {
      console.error("[callgrid-ring-tree] startup discover error:", err.message);
    }
  });
}

function computeRpc(batch) {
  const sum = (batch || []).reduce((acc, c) => acc + parseRevenue(c.revenue), 0);
  return Math.round((sum / CFG.BATCH_SIZE) * 10000) / 10000;
}

function batchHasZeroRevenue(batch) {
  return (batch || []).some((c) => parseRevenue(c?.revenue) === 0);
}

function cancelPendingEvalTimer(profileKey, destinationId) {
  const lockKey = `${profileKey}:${destinationId}`;
  const existing = pendingEvalTimers.get(lockKey);
  if (existing) {
    clearTimeout(existing);
    pendingEvalTimers.delete(lockKey);
  }
}

function shortTierLabel(name) {
  const m = /\bT(\d+)\b/i.exec(String(name || ""));
  return m ? `T${m[1]}` : String(name || "unknown");
}

/** Medicare RPC rules cover T1–T3 only. A group named T4 is left where it is. */
function isUnconfiguredTier(groupName) {
  return shortTierLabel(groupName) === "T4";
}

function getRawTierFromRpc(rpc, profile) {
  const rules = CFG.getProfileRpcRules(profile);
  const tierNames = (profile.tierNames || []).length
    ? profile.tierNames
    : ["Tier 1", "Tier 2", "Tier 3"];
  const t1 = tierNames[0];
  const t2 = tierNames[1] || tierNames[0];
  const t3 = tierNames[2] || tierNames[1] || tierNames[0];

  if (rules.mode === "above") {
    if (rpc > rules.tier1Above) return t1;
    if (rpc >= rules.tier2Min) return t2;
    return t3;
  }
  if (rpc >= rules.tier1Min) return t1;
  if (rpc >= rules.tier2Min) return t2;
  return t3;
}

function getDesiredTierWithHysteresis(rpc, currentTier, profile, tierOrder) {
  const h = CFG.getProfileHysteresis(profile);
  const rules = CFG.getProfileRpcRules(profile);
  const order = tierOrder.length ? tierOrder : [currentTier];
  const t1 = order[0];
  const t2 = order[1] || order[0];
  const t3 = order[2] || order[1] || order[0];
  const t4 = order[3] || order[2] || order[1] || order[0];
  const tier2Floor = rules.mode === "above" ? rules.tier2Min : rules.tier2Min;

  if (currentTier === t1) {
    if (rpc < h.demoteFromTier1) return rpc >= tier2Floor ? t2 : t3;
    return t1;
  }
  if (currentTier === t2) {
    if (rpc >= h.promoteToTier1) return t1;
    if (rpc < h.demoteFromTier2) return t3;
    return t2;
  }
  if (currentTier === t3) {
    if (rpc >= h.promoteToTier1) return t1;
    if (rpc >= h.promoteToTier2) return t2;
    return t3;
  }
  if (currentTier === t4) {
    if (rpc >= h.promoteToTier1) return t1;
    if (rpc >= h.promoteToTier2) return t2;
    if (rpc >= tier2Floor) return t3;
    return t4;
  }
  return getRawTierFromRpc(rpc, profile);
}

/**
 * Cap destination moves to ±1 tier per batch (FE). Sales Pulse does not use this.
 * Example: T1 + RPC that wants T3 → move to T2 only; next batch can demote again.
 */
function clampToOneTierStep(currentTier, desiredTier, tierOrder) {
  const a = tierOrder.indexOf(currentTier);
  const b = tierOrder.indexOf(desiredTier);
  if (a < 0 || b < 0 || a === b) return desiredTier;
  if (Math.abs(b - a) <= 1) return desiredTier;
  return tierOrder[a + (b > a ? 1 : -1)];
}

function isDemotion(currentTier, desiredTier, tierOrder) {
  const a = tierOrder.indexOf(currentTier);
  const b = tierOrder.indexOf(desiredTier);
  if (a < 0 || b < 0) return false;
  return b > a;
}

function locateDestinationInPlan(plan, destinationId) {
  for (const group of plan?.groups || []) {
    const dests = Array.isArray(group.destinations) ? group.destinations : [];
    const weights = Array.isArray(group.weights) ? group.weights : [];
    const inDests = dests.some((d) => (typeof d === "string" ? d : d?.id) === destinationId);
    const weight = weights.find((w) => w?.destinationId === destinationId);
    if (inDests || weight) {
      return {
        groupId: group.id,
        groupName: group.name,
        mode: group.mode,
        weight: weight?.weight ?? 1,
        priority: weight?.priority ?? 1,
      };
    }
  }
  return null;
}

function buildDryRunMovePlan(plan, destinationId, fromGroupName, toGroupName, campaignId) {
  const from = (plan?.groups || []).find((g) => g.name === fromGroupName);
  const to = (plan?.groups || []).find((g) => g.name === toGroupName);
  if (!from || !to) {
    return { ok: false, reason: "missing_group", fromGroupName, toGroupName };
  }
  return {
    ok: true,
    writePath: `PATCH /api/campaign/${campaignId}`,
    writeImplemented: true,
    from: { id: from.id, name: from.name },
    to: { id: to.id, name: to.name },
    destinationId,
  };
}

function groupHasDestination(group, destinationId) {
  const dests = Array.isArray(group?.destinations) ? group.destinations : [];
  const weights = Array.isArray(group?.weights) ? group.weights : [];
  const inDests = dests.some((d) => (typeof d === "string" ? d : d?.id) === destinationId);
  const inWeights = weights.some((w) => w?.destinationId === destinationId);
  return inDests || inWeights;
}

function removeDestinationFromGroup(group, destinationId) {
  const dests = Array.isArray(group.destinations) ? group.destinations : [];
  group.destinations = dests.filter((d) => (typeof d === "string" ? d : d?.id) !== destinationId);
  const weights = Array.isArray(group.weights) ? group.weights : [];
  group.weights = weights.filter((w) => w?.destinationId !== destinationId);
}

function addDestinationToGroup(group, destinationId, weight = 1, priority = 1) {
  const dests = Array.isArray(group.destinations) ? [...group.destinations] : [];
  const already = dests.some((d) => (typeof d === "string" ? d : d?.id) === destinationId);
  if (!already) dests.push(destinationId);
  group.destinations = dests;

  const weights = Array.isArray(group.weights) ? [...group.weights] : [];
  const idx = weights.findIndex((w) => w?.destinationId === destinationId);
  if (idx >= 0) {
    weights[idx] = {
      ...weights[idx],
      weight: weights[idx].weight ?? weight,
      priority: weights[idx].priority ?? priority,
      destinationId,
    };
  } else {
    weights.push({ destinationId, weight, priority });
  }
  group.weights = weights;
}

/**
 * Move destination between tiers across every plan that has matching T1/T2/... groups.
 * Keeps A/B Medicare plans (Best + Test) in sync by tier number.
 */
function buildMovedRoutingGroups(campaign, destinationId, fromGroupName, toGroupName, weight, priority) {
  const fromTier = shortTierLabel(fromGroupName);
  const toTier = shortTierLabel(toGroupName);
  const routingGroups = JSON.parse(JSON.stringify(campaign.routingGroups || { plans: [] }));
  const planResults = [];

  for (const plan of routingGroups.plans || []) {
    const fromGroup = (plan.groups || []).find((g) => shortTierLabel(g.name) === fromTier);
    const toGroup = (plan.groups || []).find((g) => shortTierLabel(g.name) === toTier);
    if (!fromGroup || !toGroup) {
      planResults.push({ planId: plan.id, planName: plan.name, changed: false, reason: "tier_groups_missing" });
      continue;
    }

    const currentlyHere =
      groupHasDestination(fromGroup, destinationId) ||
      (plan.groups || []).some((g) => groupHasDestination(g, destinationId));

    if (!currentlyHere) {
      planResults.push({ planId: plan.id, planName: plan.name, changed: false, reason: "destination_not_in_plan" });
      continue;
    }

    for (const g of plan.groups || []) {
      removeDestinationFromGroup(g, destinationId);
    }
    addDestinationToGroup(toGroup, destinationId, weight, priority);
    planResults.push({
      planId: plan.id,
      planName: plan.name,
      changed: true,
      from: fromGroup.name,
      to: toGroup.name,
    });
  }

  return {
    routingGroups,
    planResults,
    changedPlans: planResults.filter((p) => p.changed).length,
  };
}

async function applyLiveDestinationMove({
  campaign,
  destinationId,
  fromGroupName,
  toGroupName,
  weight = 1,
  priority = 1,
}) {
  const built = buildMovedRoutingGroups(
    campaign,
    destinationId,
    fromGroupName,
    toGroupName,
    weight,
    priority
  );
  if (!built.changedPlans) {
    const err = new Error("destination not found in any plan tier groups for this move");
    err.code = "move_noop";
    err.details = built.planResults;
    throw err;
  }

  const patched = await callgridPatch(`/api/campaign/${encodeURIComponent(campaign.id)}`, {
    routingGroups: built.routingGroups,
    updatedAt: campaign.updatedAt,
  });

  // Keep cache coherent for the next eval without an extra GET.
  putCampaignCache(campaign.id, {
    ...campaign,
    routingGroups: built.routingGroups,
    updatedAt: patched?.updatedAt || campaign.updatedAt,
  });

  return {
    ok: true,
    writePath: `PATCH /api/campaign/${campaign.id}`,
    changedPlans: built.changedPlans,
    planResults: built.planResults,
    updatedAt: patched?.updatedAt || null,
  };
}

async function lookupDestinationName(destinationId) {
  try {
    const json = await callgridGet(`/api/destination/${encodeURIComponent(destinationId)}`);
    return json?.name || json?.data?.name || null;
  } catch {
    return null;
  }
}

function formatMoveSlackMessage({ destinationName, currentTier, desiredTier, rpc, dryRun, profileKey }) {
  const prefix = dryRun ? "[DRY-RUN] " : "";
  return `${prefix}[CallGrid ${profileKey}] ${destinationName} move from ${shortTierLabel(currentTier)} to ${shortTierLabel(desiredTier)}. RPC = ${rpc}`;
}

function formatSalesPulseSlotLabel(slot) {
  if (slot === "above_t1") return "above T1";
  if (slot === "above_t2") return "above T2";
  if (slot === "above_t3") return "above T3";
  if (slot === "below_t3") return "below T3";
  return String(slot || "unknown");
}

function formatSalesPulseSlackMessage({
  desiredSlot,
  rpc,
  dryRun,
}) {
  const prefix = dryRun ? "[DRY-RUN] " : "";
  return `${prefix}[CallGrid] Sales Pulse moved ${formatSalesPulseSlotLabel(desiredSlot)}. RPC = ${rpc}`;
}

/** RPC → Sales Pulse slot. Never above Destination Test. */
function desiredSalesPulseSlot(rpc, salesPulseCfg) {
  const rules = salesPulseCfg?.rpcRules || {};
  const aboveT1Min = Number(rules.aboveT1Min);
  const aboveT2Min = Number(rules.aboveT2Min);
  const aboveT3Min = Number(rules.aboveT3Min);
  const t1 = Number.isFinite(aboveT1Min) ? aboveT1Min : 23;
  const t2 = Number.isFinite(aboveT2Min) ? aboveT2Min : 20;
  const t3 = Number.isFinite(aboveT3Min) ? aboveT3Min : 16;
  if (rpc >= t1) return "above_t1";
  if (rpc >= t2) return "above_t2";
  if (rpc >= t3) return "above_t3";
  return "below_t3";
}

function getSalesPulseSlotFromOrder(groups, salesPulseCfg) {
  const spName = salesPulseCfg.groupName;
  const t1Name = salesPulseCfg.tier1GroupName;
  const t2Name = salesPulseCfg.tier2GroupName;
  const t3Name = salesPulseCfg.tier3GroupName;
  const names = (groups || []).map((g) => g.name);
  const spi = names.indexOf(spName);
  if (spi < 0) return null;
  const t1i = names.indexOf(t1Name);
  const t2i = names.indexOf(t2Name);
  const t3i = names.indexOf(t3Name);
  // DT → Sales Pulse → T1 → …
  if (t1i >= 0 && spi < t1i) return "above_t1";
  // DT → T1 → Sales Pulse → T2 → …
  if (t1i >= 0 && spi > t1i && (t2i < 0 || spi < t2i)) return "above_t2";
  // DT → T1 → T2 → Sales Pulse → T3 → …
  if (t2i >= 0 && spi > t2i && (t3i < 0 || spi < t3i)) return "above_t3";
  // After T3 (or T3 missing and after T2)
  if (t3i >= 0 && spi > t3i) return "below_t3";
  if (t2i >= 0 && spi > t2i) return "below_t3";
  return "misplaced";
}

/**
 * Rebuild plan.groups with Sales Pulse inserted at the desired slot.
 * Always keeps Destination Test first.
 */
function reorderGroupsForSalesPulseSlot(groups, salesPulseCfg, slot) {
  const spName = salesPulseCfg.groupName;
  const spGroup = (groups || []).find((g) => g.name === spName);
  if (!spGroup) {
    return { ok: false, reason: "sales_pulse_group_missing", groups };
  }

  const without = (groups || []).filter((g) => g.name !== spName);
  const dtName = salesPulseCfg.destinationTestGroupName;
  const t1Name = salesPulseCfg.tier1GroupName;
  const t2Name = salesPulseCfg.tier2GroupName;
  const t3Name = salesPulseCfg.tier3GroupName;

  let idx;
  if (slot === "above_t1") {
    const dti = without.findIndex((g) => g.name === dtName);
    idx = dti >= 0 ? dti + 1 : 0;
  } else if (slot === "above_t2") {
    const t1i = without.findIndex((g) => g.name === t1Name);
    idx = t1i >= 0 ? t1i + 1 : 1;
  } else if (slot === "above_t3") {
    const t2i = without.findIndex((g) => g.name === t2Name);
    idx = t2i >= 0 ? t2i + 1 : without.length;
  } else {
    // below_t3 (and misplaced fallback): after T3
    const t3i = without.findIndex((g) => g.name === t3Name);
    idx = t3i >= 0 ? t3i + 1 : without.length;
  }

  // Hard floor: never above Destination Test.
  const dti = without.findIndex((g) => g.name === dtName);
  if (dti >= 0 && idx <= dti) idx = dti + 1;

  // Slots below T1 must stay after T1.
  if (slot !== "above_t1") {
    const t1i = without.findIndex((g) => g.name === t1Name);
    if (t1i >= 0 && idx <= t1i) idx = t1i + 1;
  }

  const next = without.slice();
  next.splice(idx, 0, spGroup);
  return {
    ok: true,
    groups: next,
    insertIndex: idx,
    groupOrder: next.map((g) => g.name),
  };
}

function buildSalesPulseRoutingGroups(campaign, salesPulseCfg, desiredSlot) {
  const routingGroups = JSON.parse(JSON.stringify(campaign.routingGroups || { plans: [] }));
  const planResults = [];

  for (const plan of routingGroups.plans || []) {
    const currentSlot = getSalesPulseSlotFromOrder(plan.groups || [], salesPulseCfg);
    if (!currentSlot) {
      planResults.push({
        planId: plan.id,
        planName: plan.name,
        changed: false,
        reason: "sales_pulse_group_missing",
      });
      continue;
    }
    if (currentSlot === desiredSlot) {
      planResults.push({
        planId: plan.id,
        planName: plan.name,
        changed: false,
        reason: "already_in_slot",
        currentSlot,
        desiredSlot,
        groupOrder: (plan.groups || []).map((g) => g.name),
      });
      continue;
    }

    const rebuilt = reorderGroupsForSalesPulseSlot(plan.groups || [], salesPulseCfg, desiredSlot);
    if (!rebuilt.ok) {
      planResults.push({
        planId: plan.id,
        planName: plan.name,
        changed: false,
        reason: rebuilt.reason,
        currentSlot,
        desiredSlot,
      });
      continue;
    }

    plan.groups = rebuilt.groups;
    planResults.push({
      planId: plan.id,
      planName: plan.name,
      changed: true,
      currentSlot,
      desiredSlot,
      groupOrder: rebuilt.groupOrder,
    });
  }

  return {
    routingGroups,
    planResults,
    changedPlans: planResults.filter((p) => p.changed).length,
  };
}

async function applyLiveSalesPulseGroupReorder({ campaign, salesPulseCfg, desiredSlot }) {
  const built = buildSalesPulseRoutingGroups(campaign, salesPulseCfg, desiredSlot);
  if (!built.changedPlans) {
    const err = new Error("Sales Pulse group already in desired slot (or missing)");
    err.code = "group_reorder_noop";
    err.details = built.planResults;
    throw err;
  }

  const patched = await callgridPatch(`/api/campaign/${encodeURIComponent(campaign.id)}`, {
    routingGroups: built.routingGroups,
    updatedAt: campaign.updatedAt,
  });

  putCampaignCache(campaign.id, {
    ...campaign,
    routingGroups: built.routingGroups,
    updatedAt: patched?.updatedAt || campaign.updatedAt,
  });

  return {
    ok: true,
    writePath: `PATCH /api/campaign/${campaign.id}`,
    changedPlans: built.changedPlans,
    planResults: built.planResults,
    updatedAt: patched?.updatedAt || null,
  };
}

async function evaluateSalesPulseGroupReorder({
  profileKey,
  profile,
  campaign,
  plan,
  destinationId,
  destinationName,
  batch,
  rpc,
  state,
  located,
}) {
  const salesPulseCfg = CFG.getSalesPulseGroupConfig(profile);
  if (!salesPulseCfg) {
    return { action: "skipped", reason: "sales_pulse_disabled", rpc };
  }

  const resolvedName =
    destinationName ||
    located?.destinationName ||
    (await lookupDestinationName(destinationId)) ||
    destinationId;
  const currentSlot = getSalesPulseSlotFromOrder(plan.groups || [], salesPulseCfg);
  const desiredSlot = desiredSalesPulseSlot(rpc, salesPulseCfg);
  const dryRun = CFG.isSalesPulseDryRun(profile);
  const pState = ensureProfileState(state, profileKey);

  const preview = reorderGroupsForSalesPulseSlot(
    plan.groups || [],
    salesPulseCfg,
    desiredSlot
  );
  const summary = {
    profileKey,
    campaignId: profile.campaignId,
    destinationId,
    destinationName: resolvedName,
    groupName: salesPulseCfg.groupName,
    rpc,
    currentSlot,
    desiredSlot,
    batchSize: batch?.length || CFG.BATCH_SIZE,
    dryRun,
    groupOrder: preview.groupOrder || (plan.groups || []).map((g) => g.name),
  };

  if (!currentSlot) {
    await appendEvent({ type: "eval_skipped", reason: "sales_pulse_group_missing", ...summary });
    return { action: "skipped", reason: "sales_pulse_group_missing", ...summary };
  }

  if (desiredSlot === currentSlot) {
    await appendEvent({ type: "sales_pulse_no_move", ...summary });
    console.log("[callgrid-ring-tree] sales pulse no reorder", summary);
    return { action: "no_move", ...summary };
  }

  if (isMoveCooldownActive(pState, destinationId)) {
    await appendEvent({ type: "eval_skipped", reason: "move_cooldown", ...summary });
    console.log("[callgrid-ring-tree] sales pulse cooldown — skip reorder", summary);
    return { action: "skipped", reason: "move_cooldown", ...summary };
  }

  const movePlan = {
    kind: "sales_pulse_group_reorder",
    writePath: `PATCH /api/campaign/${profile.campaignId}`,
    currentSlot,
    desiredSlot,
    groupOrder: summary.groupOrder,
  };
  const slackMessage = formatSalesPulseSlackMessage(summary);

  if (dryRun) {
    if (!pState.lastMoveAt) pState.lastMoveAt = {};
    pState.lastMoveAt[destinationId] = new Date().toISOString();
    await appendEvent({ type: "dry_run_sales_pulse_reorder", ...summary, movePlan });
    console.log("[callgrid-ring-tree]", slackMessage);
    console.log("[callgrid-ring-tree] intended group reorder", JSON.stringify(movePlan));
    await slackService.sendCallGridRingTreeSlackMessage(slackMessage);
    return {
      action: "dry_run_sales_pulse_reorder",
      message: slackMessage,
      ...summary,
      movePlan,
    };
  }

  let writeResult = null;
  try {
    writeResult = await applyLiveSalesPulseGroupReorder({
      campaign,
      salesPulseCfg,
      desiredSlot,
    });
  } catch (err) {
    await appendEvent({
      type: "sales_pulse_reorder_failed",
      ...summary,
      movePlan,
      error: err.message,
      details: err.details || null,
    });
    console.error("[callgrid-ring-tree] sales pulse reorder failed", err.message);
    if (isRateLimitError(err) || isRetryableHttpStatus(err.status)) {
      // Re-run full eval later (group slot still wrong until PATCH succeeds).
      scheduleEvalRetry({
        profileKey,
        destinationId,
        destinationName: resolvedName,
        batch,
        rpc,
        attempt: 0,
      });
      await slackService.sendCallGridRingTreeSlackMessage(
        `[RETRY] ${slackMessage} — ${err.message}`
      );
    } else {
      await slackService.sendCallGridRingTreeSlackMessage(
        `[FAILED] ${slackMessage} — ${err.message}`
      );
    }
    return {
      action: "sales_pulse_reorder_failed",
      message: slackMessage,
      error: err.message,
      ...summary,
      movePlan,
    };
  }

  if (!pState.lastMoveAt) pState.lastMoveAt = {};
  pState.lastMoveAt[destinationId] = new Date().toISOString();
  await appendEvent({ type: "live_sales_pulse_reorder", ...summary, movePlan, writeResult });
  console.log("[callgrid-ring-tree]", slackMessage);
  await slackService.sendCallGridRingTreeSlackMessage(slackMessage);
  return {
    action: "live_sales_pulse_reorder",
    message: slackMessage,
    ...summary,
    movePlan,
    writeResult,
  };
}

function ingestCall(state, params, profileKey) {
  const profile = CFG.getProfile(profileKey);
  if (!profile) {
    return {
      state,
      result: { ok: false, status: "unknown_profile", message: `Profile "${profileKey}" not enabled or configured` },
    };
  }

  const pState = ensureProfileState(state, profileKey);
  const { callId, destinationId, destinationName, callerPhone, revenue } = params;

  if (isBlankOrPlaceholder(destinationId)) {
    return {
      state,
      result: {
        ok: true,
        status: "ignored_no_destination",
        profileKey,
        message: "Completed call with no destination — skipped",
        dryRun: CFG.isProfileDryRun(profile),
      },
    };
  }
  if (!callId || !callerPhone) {
    return {
      state,
      result: {
        ok: false,
        status: "invalid_payload",
        message: "destinationId, callId, and callerPhone are required",
      },
    };
  }

  if (!pState.destinations[destinationId]) {
    pState.destinations[destinationId] = { batch: [], seenCallIds: [], destinationName: destinationName || null };
  }
  const destState = pState.destinations[destinationId];
  if (destinationName) destState.destinationName = destinationName;

  if (destState.seenCallIds.includes(callId)) {
    return {
      state,
      result: {
        ok: true,
        status: "duplicate_call_id",
        profileKey,
        destinationId,
        destinationName: destState.destinationName,
        batchSize: destState.batch.length,
        dryRun: CFG.isProfileDryRun(profile),
      },
    };
  }

  const phoneNorm = normalizePhone(callerPhone);
  if (destState.batch.some((c) => normalizePhone(c.callerPhone) === phoneNorm)) {
    return {
      state,
      result: {
        ok: true,
        status: "duplicate_caller_in_batch",
        profileKey,
        destinationId,
        destinationName: destState.destinationName,
        batchSize: destState.batch.length,
        dryRun: CFG.isProfileDryRun(profile),
      },
    };
  }

  destState.seenCallIds.push(callId);
  destState.batch.push({
    callId,
    callerPhone,
    revenue: parseRevenue(revenue),
    receivedAt: new Date().toISOString(),
  });

  if (destState.batch.length < CFG.BATCH_SIZE) {
    return {
      state,
      result: {
        ok: true,
        status: "accumulating",
        profileKey,
        destinationId,
        destinationName: destState.destinationName,
        batchSize: destState.batch.length,
        batchNeeded: CFG.BATCH_SIZE,
        rpc: null,
        dryRun: CFG.isProfileDryRun(profile),
      },
    };
  }

  // Prior batch still in grace — keep accumulating; close after prior eval finishes.
  if (destState.pendingEval?.batch?.length) {
    return {
      state,
      result: {
        ok: true,
        status: "awaiting_prior_eval",
        profileKey,
        destinationId,
        destinationName: destState.destinationName,
        batchSize: destState.batch.length,
        batchNeeded: CFG.BATCH_SIZE,
        rpc: null,
        dryRun: CFG.isProfileDryRun(profile),
      },
    };
  }

  return closeOpenBatch(state, destState, profileKey, destinationId, profile);
}

/**
 * Close the first BATCH_SIZE calls from an open destination batch.
 * If any revenue is $0 and grace is enabled, park in pendingEval and delay RPC.
 */
function closeOpenBatch(state, destState, profileKey, destinationId, profile) {
  const batchCopy = destState.batch.slice(0, CFG.BATCH_SIZE);
  const remainder = destState.batch.slice(CFG.BATCH_SIZE);
  destState.batch = remainder;
  destState.seenCallIds = remainder.map((c) => c.callId);

  const needsGrace = CFG.BATCH_GRACE_MS > 0 && batchHasZeroRevenue(batchCopy);
  if (needsGrace) {
    destState.pendingEval = {
      batch: batchCopy,
      destinationName: destState.destinationName,
      filledAt: new Date().toISOString(),
    };
    return {
      state,
      result: {
        ok: true,
        status: "batch_complete_pending_grace",
        profileKey,
        destinationId,
        destinationName: destState.destinationName,
        batchSize: CFG.BATCH_SIZE,
        graceMs: CFG.BATCH_GRACE_MS,
        rpc: null,
        dryRun: CFG.isProfileDryRun(profile),
      },
      shouldScheduleGrace: true,
      evalPayload: {
        profileKey,
        destinationId,
        destinationName: destState.destinationName,
      },
    };
  }

  const rpc = computeRpc(batchCopy);
  return {
    state,
    result: {
      ok: true,
      status: "batch_complete",
      profileKey,
      destinationId,
      destinationName: destState.destinationName,
      batchSize: CFG.BATCH_SIZE,
      rpc,
      dryRun: CFG.isProfileDryRun(profile),
    },
    shouldEval: true,
    evalPayload: {
      profileKey,
      destinationId,
      destinationName: destState.destinationName,
      batch: batchCopy,
      rpc,
    },
  };
}

function isMoveCooldownActive(profileState, destinationId) {
  const last = profileState.lastMoveAt?.[destinationId];
  if (!last) return false;
  return Date.now() - new Date(last).getTime() < CFG.MOVE_COOLDOWN_MS;
}

function moveRetryWaitMs(attempt) {
  const base = CFG.MOVE_RETRY_BASE_MS || 15000;
  const max = CFG.MOVE_RETRY_MAX_MS || 300000;
  return Math.min(max, base * 2 ** Math.max(0, attempt));
}

function scheduleEvalRetry(payload = {}) {
  const profileKey = payload.profileKey;
  const destinationId = payload.destinationId;
  if (!profileKey || !destinationId) return;
  const key = `${profileKey}:${destinationId}`;
  if (pendingEvalRetries.has(key)) return;

  const attempt = Number(payload.attempt || 0);
  const max = CFG.MOVE_RETRY_MAX ?? 5;
  if (attempt >= max) {
    console.error("[callgrid-ring-tree] eval retry exhausted", key);
    appendEvent({
      type: "eval_retry_exhausted",
      profileKey,
      destinationId,
      destinationName: payload.destinationName || null,
      rpc: payload.rpc,
      attempts: attempt,
    }).catch(() => {});
    return;
  }

  const waitMs = moveRetryWaitMs(attempt);
  console.warn(
    `[callgrid-ring-tree] scheduling eval retry ${key} attempt=${attempt + 1}/${max} in ${waitMs}ms`
  );
  appendEvent({
    type: "eval_retry_scheduled",
    profileKey,
    destinationId,
    destinationName: payload.destinationName || null,
    rpc: payload.rpc,
    attempt: attempt + 1,
    waitMs,
  }).catch(() => {});

  const timer = setTimeout(() => {
    pendingEvalRetries.delete(key);
    const lockKey = key;
    withTargetLock(lockKey, async () => {
      try {
        await withStateMutex(async () => {
          const state = await loadState();
          await evaluateBatchMove({
            profileKey,
            destinationId,
            destinationName: payload.destinationName,
            batch: payload.batch,
            rpc: payload.rpc,
            state,
            retryAttempt: attempt + 1,
          });
          await saveState(state);
        });
      } catch (err) {
        console.error("[callgrid-ring-tree] eval retry error:", err.message);
        if (isRateLimitError(err)) {
          scheduleEvalRetry({ ...payload, attempt: attempt + 1 });
        }
      }
    }).catch((err) => {
      console.error("[callgrid-ring-tree] eval retry lock error:", err.message);
    });
  }, waitMs);
  pendingEvalRetries.set(key, timer);
}

function scheduleMoveRetry(payload = {}) {
  const profileKey = payload.profileKey;
  const destinationId = payload.destinationId;
  if (!profileKey || !destinationId) return;
  const key = `${profileKey}:${destinationId}`;
  if (pendingMoveRetries.has(key)) return;

  const attempt = Number(payload.attempt || 0);
  const max = CFG.MOVE_RETRY_MAX ?? 5;
  if (attempt >= max) {
    console.error("[callgrid-ring-tree] move retry exhausted", key);
    appendEvent({
      type: "move_retry_exhausted",
      profileKey,
      destinationId,
      destinationName: payload.destinationName || null,
      currentTier: payload.fromGroupName,
      desiredTier: payload.toGroupName,
      rpc: payload.rpc,
      attempts: attempt,
    }).catch(() => {});
    slackService
      .sendCallGridRingTreeSlackMessage(
        `[FAILED] [CallGrid ${profileKey}] ${payload.destinationName || destinationId} move from ${shortTierLabel(payload.fromGroupName)} to ${shortTierLabel(payload.toGroupName)}. RPC = ${payload.rpc} — retries exhausted (still rate limited)`
      )
      .catch(() => {});
    return;
  }

  const waitMs = moveRetryWaitMs(attempt);
  console.warn(
    `[callgrid-ring-tree] scheduling move retry ${key} ${payload.fromGroupName}→${payload.toGroupName} attempt=${attempt + 1}/${max} in ${waitMs}ms`
  );
  appendEvent({
    type: "move_retry_scheduled",
    profileKey,
    destinationId,
    destinationName: payload.destinationName || null,
    currentTier: payload.fromGroupName,
    desiredTier: payload.toGroupName,
    rpc: payload.rpc,
    attempt: attempt + 1,
    waitMs,
  }).catch(() => {});

  const timer = setTimeout(() => {
    pendingMoveRetries.delete(key);
    retryLiveDestinationMove({ ...payload, attempt: attempt + 1 }).catch((err) => {
      console.error("[callgrid-ring-tree] move retry error:", err.message);
    });
  }, waitMs);
  pendingMoveRetries.set(key, timer);
}

async function retryLiveDestinationMove(payload) {
  const {
    profileKey,
    destinationId,
    destinationName,
    fromGroupName,
    toGroupName,
    weight = 1,
    priority = 1,
    rpc,
    attempt = 1,
    noReschedule = false,
  } = payload;
  const profile = CFG.getProfile(profileKey);
  if (!profile || CFG.isProfileDryRun(profile)) {
    return { ok: false, reason: "profile_unavailable_or_dry_run" };
  }

  const lockKey = `${profileKey}:${destinationId}`;
  return withTargetLock(lockKey, async () => {
    let campaign;
    try {
      campaign = await fetchCampaignById(profile.campaignId, { bypassCache: true });
    } catch (err) {
      await appendEvent({
        type: "move_retry_failed",
        reason: "campaign_fetch_failed",
        profileKey,
        destinationId,
        destinationName,
        error: err.message,
        attempt,
      });
      const retryable = isRateLimitError(err) || isRetryableHttpStatus(err.status);
      if (retryable && !noReschedule) scheduleMoveRetry({ ...payload, attempt });
      return { ok: false, reason: "campaign_fetch_failed", retryable, error: err.message };
    }

    const plan = findPlan(campaign, profile);
    const located = locateDestinationInPlan(plan, destinationId);
    if (!located) {
      await appendEvent({
        type: "move_retry_failed",
        reason: "destination_not_in_plan",
        profileKey,
        destinationId,
        attempt,
      });
      return { ok: false, reason: "destination_not_in_plan" };
    }
    // Already left the source tier (manual move or prior success).
    if (located.groupName !== fromGroupName) {
      await appendEvent({
        type: "move_retry_noop",
        reason: "already_moved",
        profileKey,
        destinationId,
        destinationName,
        currentTier: located.groupName,
        desiredTier: toGroupName,
        attempt,
      });
      return { ok: true, noop: true, reason: "already_moved", currentTier: located.groupName };
    }

    const slackMessage = formatMoveSlackMessage({
      destinationName: destinationName || destinationId,
      currentTier: fromGroupName,
      desiredTier: toGroupName,
      rpc,
      dryRun: false,
      profileKey,
    });

    try {
      const writeResult = await applyLiveDestinationMove({
        campaign,
        destinationId,
        fromGroupName,
        toGroupName,
        weight: located.weight ?? weight,
        priority: located.priority ?? priority,
      });
      await withStateMutex(async () => {
        const state = await loadState();
        const pState = ensureProfileState(state, profileKey);
        if (!pState.lastMoveAt) pState.lastMoveAt = {};
        pState.lastMoveAt[destinationId] = new Date().toISOString();
        await saveState(state);
      });
      await appendEvent({
        type: "live_move",
        profileKey,
        destinationId,
        destinationName,
        rpc,
        currentTier: fromGroupName,
        desiredTier: toGroupName,
        dryRun: false,
        retryAttempt: attempt,
        writeResult,
      });
      console.log("[callgrid-ring-tree] move retry succeeded", slackMessage);
      await slackService.sendCallGridRingTreeSlackMessage(slackMessage);
      return { ok: true, writeResult };
    } catch (err) {
      await appendEvent({
        type: "move_retry_failed",
        profileKey,
        destinationId,
        destinationName,
        rpc,
        currentTier: fromGroupName,
        desiredTier: toGroupName,
        error: err.message,
        details: err.details || null,
        attempt,
      });
      console.error("[callgrid-ring-tree] move retry failed", err.message);
      const retryable = isRateLimitError(err) || isRetryableHttpStatus(err.status);
      if (retryable && !noReschedule) {
        scheduleMoveRetry({ ...payload, attempt });
      } else if (!retryable) {
        await slackService.sendCallGridRingTreeSlackMessage(
          `[FAILED] ${slackMessage} — ${err.message}`
        );
      }
      return { ok: false, reason: "move_failed", retryable, error: err.message };
    }
  });
}

function batchRevenueAllZero(batch) {
  if (!Array.isArray(batch) || batch.length === 0) return true;
  return batch.every((c) => parseRevenue(c?.revenue) === 0);
}

async function evaluateBatchMove({
  profileKey,
  destinationId,
  destinationName,
  batch,
  rpc,
  state,
  retryAttempt = 0,
}) {
  const profile = CFG.getProfile(profileKey);
  if (!profile) {
    return { action: "skipped", reason: "unknown_profile" };
  }

  let campaign;
  try {
    campaign = await fetchCampaignById(profile.campaignId);
  } catch (err) {
    await appendEvent({
      type: "eval_skipped",
      reason: "campaign_fetch_failed",
      profileKey,
      destinationId,
      destinationName,
      rpc,
      error: err.message,
      retryAttempt,
    });
    if (isRateLimitError(err) || isRetryableHttpStatus(err.status)) {
      scheduleEvalRetry({
        profileKey,
        destinationId,
        destinationName,
        batch,
        rpc,
        attempt: retryAttempt,
      });
    }
    return { action: "skipped", reason: "campaign_fetch_failed", error: err.message };
  }

  const plan = findPlan(campaign, profile);
  if (!plan) {
    return { action: "skipped", reason: "routing_plan_missing" };
  }

  const managedGroups = getManagedGroups(plan, profile);
  const tierOrder = managedGroups.map((g) => g.name);
  profile.tierNames = tierOrder;

  const located = locateDestinationInPlan(plan, destinationId);
  if (!located) {
    await appendEvent({
      type: "eval_skipped",
      reason: "destination_not_in_profile_tiers",
      profileKey,
      destinationId,
      destinationName,
      rpc,
    });
    return { action: "skipped", reason: "destination_not_in_profile_tiers", rpc };
  }

  const salesPulseCfg = CFG.getSalesPulseGroupConfig(profile);
  if (
    salesPulseCfg &&
    String(located.groupName || "") === String(salesPulseCfg.groupName || "")
  ) {
    return evaluateSalesPulseGroupReorder({
      profileKey,
      profile,
      campaign,
      plan,
      destinationId,
      destinationName,
      batch,
      rpc,
      state,
      located,
    });
  }

  if (!tierOrder.includes(located.groupName)) {
    await appendEvent({
      type: "eval_skipped",
      reason: "destination_outside_managed_tiers",
      profileKey,
      destinationId,
      destinationName,
      currentTier: located.groupName,
      managedTiers: tierOrder,
      rpc,
    });
    console.log("[callgrid-ring-tree] skip — outside managed tiers", {
      profileKey,
      destinationId,
      currentTier: located.groupName,
      managedTiers: tierOrder,
    });
    return {
      action: "skipped",
      reason: "destination_outside_managed_tiers",
      currentTier: located.groupName,
      managedTiers: tierOrder,
      rpc,
    };
  }

  const resolvedName = destinationName || (await lookupDestinationName(destinationId)) || destinationId;
  const currentTier = located.groupName;
  const rawTier = getRawTierFromRpc(rpc, profile);
  const hysteresisTier = getDesiredTierWithHysteresis(rpc, currentTier, profile, tierOrder);
  const oneStepEnabled = profile.oneStepTierMoves === true;
  const desiredTier = oneStepEnabled
    ? clampToOneTierStep(currentTier, hysteresisTier, tierOrder)
    : hysteresisTier;
  const oneStepClamped = oneStepEnabled && desiredTier !== hysteresisTier;
  const blockedByHysteresis =
    rawTier !== currentTier && desiredTier === currentTier && !oneStepClamped;
  const demotion = isDemotion(currentTier, desiredTier, tierOrder);
  const pState = ensureProfileState(state, profileKey);
  const dryRun = CFG.isProfileDryRun(profile);

  const summary = {
    profileKey,
    campaignId: profile.campaignId,
    destinationId,
    destinationName: resolvedName,
    rpc,
    currentTier,
    rawTier,
    hysteresisTier,
    desiredTier,
    oneStepClamped,
    batchSize: batch?.length || CFG.BATCH_SIZE,
    dryRun,
  };

  if (isUnconfiguredTier(currentTier) || isUnconfiguredTier(desiredTier)) {
    await appendEvent({
      type: "eval_skipped",
      reason: "tier_not_configured",
      ...summary,
    });
    console.log("[callgrid-ring-tree] skip — no RPC rule for this tier", summary);
    return { action: "skipped", reason: "tier_not_configured", ...summary };
  }

  // Ringba parity: do not demote on an all-zero revenue batch (often lagging payouts).
  if (
    demotion &&
    CFG.SKIP_DEMOTION_ON_UNCONFIRMED_ZERO_RPC &&
    rpc === 0 &&
    batchRevenueAllZero(batch)
  ) {
    await appendEvent({
      type: "eval_skipped",
      reason: "insufficient_revenue_data",
      ...summary,
    });
    console.log("[callgrid-ring-tree] skip demotion — unconfirmed zero RPC", summary);
    return { action: "skipped", reason: "insufficient_revenue_data", ...summary };
  }

  if (desiredTier === currentTier) {
    await appendEvent({ type: "eval_no_move", ...summary, blockedByHysteresis });
    console.log("[callgrid-ring-tree] no move", summary);
    return { action: "no_move", ...summary, blockedByHysteresis };
  }

  if (isMoveCooldownActive(pState, destinationId)) {
    await appendEvent({ type: "eval_skipped", reason: "move_cooldown", ...summary });
    console.log("[callgrid-ring-tree] cooldown — skip move", summary);
    return { action: "skipped", reason: "move_cooldown", ...summary };
  }

  const movePlan = buildDryRunMovePlan(plan, destinationId, currentTier, desiredTier, profile.campaignId);
  const slackMessage = formatMoveSlackMessage({
    destinationName: resolvedName,
    currentTier,
    desiredTier,
    rpc,
    dryRun,
    profileKey,
  });

  if (dryRun) {
    if (!pState.lastMoveAt) pState.lastMoveAt = {};
    pState.lastMoveAt[destinationId] = new Date().toISOString();
    await appendEvent({ type: "dry_run_move", ...summary, movePlan });
    console.log("[callgrid-ring-tree]", slackMessage);
    console.log("[callgrid-ring-tree] intended write", JSON.stringify(movePlan));
    await slackService.sendCallGridRingTreeSlackMessage(slackMessage);
    return {
      action: "dry_run_move",
      message: slackMessage,
      ...summary,
      demotion,
      movePlan,
    };
  }

  let writeResult = null;
  try {
    writeResult = await applyLiveDestinationMove({
      campaign,
      destinationId,
      fromGroupName: currentTier,
      toGroupName: desiredTier,
      weight: located.weight ?? 1,
      priority: located.priority ?? 1,
    });
  } catch (err) {
    await appendEvent({
      type: "move_failed",
      ...summary,
      movePlan,
      error: err.message,
      details: err.details || null,
    });
    console.error("[callgrid-ring-tree] live move failed", err.message, err.details || "");
    if (isRateLimitError(err) || isRetryableHttpStatus(err.status)) {
      scheduleMoveRetry({
        profileKey,
        destinationId,
        destinationName: resolvedName,
        fromGroupName: currentTier,
        toGroupName: desiredTier,
        weight: located.weight ?? 1,
        priority: located.priority ?? 1,
        rpc,
        attempt: 0,
      });
      await slackService.sendCallGridRingTreeSlackMessage(
        `[RETRY] ${slackMessage} — ${err.message}`
      );
    } else {
      await slackService.sendCallGridRingTreeSlackMessage(
        `[FAILED] ${slackMessage} — ${err.message}`
      );
    }
    return {
      action: "move_failed",
      message: slackMessage,
      error: err.message,
      ...summary,
      demotion,
      movePlan,
    };
  }

  if (!pState.lastMoveAt) pState.lastMoveAt = {};
  pState.lastMoveAt[destinationId] = new Date().toISOString();
  await appendEvent({ type: "live_move", ...summary, movePlan, writeResult });
  console.log("[callgrid-ring-tree]", slackMessage);
  console.log("[callgrid-ring-tree] live write", JSON.stringify(writeResult));
  await slackService.sendCallGridRingTreeSlackMessage(slackMessage);

  return {
    action: "live_move",
    message: slackMessage,
    ...summary,
    demotion,
    movePlan,
    writeResult,
  };
}

async function withTargetLock(lockKey, fn) {
  while (targetLocks.get(lockKey)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  targetLocks.set(lockKey, true);
  try {
    return await fn();
  } finally {
    targetLocks.delete(lockKey);
  }
}

/**
 * Patch $0 revenue on a matching call inside a batch array.
 * Prefer callId; fall back to phone (most recent $0 row).
 */
function applyBillableToBatch(batch, params) {
  const newRev = parseRevenue(params.revenue);
  if (!(newRev > 0)) {
    return { updated: false, reason: "no_positive_revenue" };
  }
  if (!Array.isArray(batch) || batch.length === 0) {
    return { updated: false, reason: "empty_batch" };
  }

  let idx = -1;
  if (params.callId) {
    idx = batch.findIndex((c) => c.callId === params.callId);
  }
  if (idx < 0 && params.callerPhone) {
    const phone = normalizePhone(params.callerPhone);
    for (let i = batch.length - 1; i >= 0; i -= 1) {
      if (
        normalizePhone(batch[i].callerPhone) === phone &&
        parseRevenue(batch[i].revenue) === 0
      ) {
        idx = i;
        break;
      }
    }
  }
  if (idx < 0) {
    return { updated: false, reason: "not_found" };
  }

  const oldRev = parseRevenue(batch[idx].revenue);
  if (oldRev > 0) {
    return {
      updated: false,
      reason: "already_has_revenue",
      oldRevenue: oldRev,
      newRevenue: newRev,
      callId: batch[idx].callId || null,
    };
  }

  batch[idx].revenue = newRev;
  batch[idx].billableAt = new Date().toISOString();
  return {
    updated: true,
    reason: "patched",
    oldRevenue: oldRev,
    newRevenue: newRev,
    callId: batch[idx].callId || null,
  };
}

/**
 * Find open batch or pendingEval batch and patch $0 → billable revenue.
 */
function applyBillableRevenue(state, params, profileKey) {
  const pState = ensureProfileState(state, profileKey);
  const hasDest =
    params.destinationId && !isBlankOrPlaceholder(params.destinationId);
  const destIds = hasDest
    ? [params.destinationId]
    : Object.keys(pState.destinations || {});

  for (const destinationId of destIds) {
    const destState = pState.destinations[destinationId];
    if (!destState) continue;

    if (Array.isArray(destState.batch) && destState.batch.length) {
      const r = applyBillableToBatch(destState.batch, params);
      if (r.updated || r.reason === "already_has_revenue") {
        return {
          ...r,
          destinationId,
          location: "open_batch",
          destinationName: destState.destinationName || null,
        };
      }
    }

    if (Array.isArray(destState.pendingEval?.batch) && destState.pendingEval.batch.length) {
      const r = applyBillableToBatch(destState.pendingEval.batch, params);
      if (r.updated || r.reason === "already_has_revenue") {
        return {
          ...r,
          destinationId,
          location: "pending_eval",
          destinationName:
            destState.pendingEval.destinationName || destState.destinationName || null,
        };
      }
    }
  }

  return {
    updated: false,
    reason: "not_found_in_open_or_pending",
    destinationId: hasDest ? params.destinationId : null,
  };
}

async function runPendingEval(profileKey, destinationId) {
  let followUp = null;

  await withStateMutex(async () => {
    const state = await loadState();
    const pState = ensureProfileState(state, profileKey);
    const destState = pState.destinations[destinationId];
    if (!destState?.pendingEval?.batch?.length) {
      await appendEvent({
        type: "eval_skipped",
        reason: "no_pending_eval",
        profileKey,
        destinationId,
      });
      return;
    }

    const pending = destState.pendingEval;
    delete destState.pendingEval;
    const batch = pending.batch;
    const rpc = computeRpc(batch);
    const destinationName = pending.destinationName || destState.destinationName;

    await appendEvent({
      type: "grace_eval_start",
      profileKey,
      destinationId,
      destinationName,
      rpc,
      batchSize: batch.length,
      graceMs: CFG.BATCH_GRACE_MS,
    });

    await evaluateBatchMove({
      profileKey,
      destinationId,
      destinationName,
      batch,
      rpc,
      state,
    });

    // If open batch filled while we waited, close it now.
    const profile = CFG.getProfile(profileKey);
    if (profile && (destState.batch || []).length >= CFG.BATCH_SIZE && !destState.pendingEval) {
      followUp = closeOpenBatch(state, destState, profileKey, destinationId, profile);
    }

    await saveState(state);
  });

  if (followUp?.shouldScheduleGrace && followUp.evalPayload) {
    scheduleGraceEval(followUp.evalPayload.profileKey, followUp.evalPayload.destinationId);
  } else if (followUp?.shouldEval && followUp.evalPayload) {
    const lockKey = `${followUp.evalPayload.profileKey}:${followUp.evalPayload.destinationId}`;
    setImmediate(() => {
      withTargetLock(lockKey, async () => {
        try {
          await withStateMutex(async () => {
            const freshState = await loadState();
            await evaluateBatchMove({ ...followUp.evalPayload, state: freshState });
            await saveState(freshState);
          });
        } catch (err) {
          console.error("[callgrid-ring-tree] follow-up eval error:", err.message);
        }
      });
    });
  }
}

function scheduleGraceEval(profileKey, destinationId, delayMs = CFG.BATCH_GRACE_MS) {
  const lockKey = `${profileKey}:${destinationId}`;
  cancelPendingEvalTimer(profileKey, destinationId);

  const wait = Math.max(0, delayMs);
  const timer = setTimeout(() => {
    pendingEvalTimers.delete(lockKey);
    withTargetLock(lockKey, async () => {
      try {
        await runPendingEval(profileKey, destinationId);
      } catch (err) {
        console.error("[callgrid-ring-tree] grace eval error:", err.message);
        await appendEvent({
          type: "eval_skipped",
          reason: "grace_eval_exception",
          profileKey,
          destinationId,
          error: err.message,
        });
        await slackService.sendCallGridRingTreeSlackMessage(
          `[CallGrid ${profileKey}] grace eval error for ${destinationId}: ${err.message}`
        );
      }
    });
  }, wait);

  pendingEvalTimers.set(lockKey, timer);
  console.log(
    `[callgrid-ring-tree] grace timer started ${lockKey} waitMs=${wait}`
  );
}

async function resumePendingEvalsOnStartup() {
  const state = await loadState();
  let resumed = 0;
  for (const [profileKey, pState] of Object.entries(state.profiles || {})) {
    for (const [destinationId, destState] of Object.entries(pState.destinations || {})) {
      if (!destState?.pendingEval?.batch?.length) continue;
      const filledAt = Date.parse(destState.pendingEval.filledAt || "");
      const elapsed = Number.isFinite(filledAt) ? Date.now() - filledAt : CFG.BATCH_GRACE_MS;
      const remaining = Math.max(0, CFG.BATCH_GRACE_MS - elapsed);
      scheduleGraceEval(profileKey, destinationId, remaining);
      resumed += 1;
    }
  }
  if (resumed > 0) {
    console.log(`[callgrid-ring-tree] resumed ${resumed} pendingEval grace timer(s)`);
  }
}

function webhookSecretOk(query, body, headers) {
  if (!CFG.WEBHOOK_SECRET) return true;
  const provided =
    headers?.["x-callgrid-secret"] ||
    headers?.["x-webhook-secret"] ||
    query?.secret ||
    query?.token ||
    body?.secret ||
    body?.token ||
    "";
  return String(provided).trim() === CFG.WEBHOOK_SECRET;
}

function summarizeIncomingPayload(query, body) {
  const q = query && typeof query === "object" ? query : {};
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  return {
    queryKeys: Object.keys(q),
    bodyKeys: Object.keys(b),
    body: b,
    query: q,
  };
}

async function handleWebhookIngest(query, body, headers = {}) {
  if (!webhookSecretOk(query, body, headers)) {
    return { ok: false, status: "unauthorized", message: "Invalid webhook secret" };
  }

  const raw = summarizeIncomingPayload(query, body);
  // Temporary: log full inbound payload so we can fix CallGrid tag mapping.
  console.log("[callgrid-ring-tree] raw webhook payload", JSON.stringify(raw));

  let params = parseIngestParams(query, body);
  const enrich = await enrichParamsFromCallApi(params);
  params = enrich.params;
  if (enrich.enriched) {
    console.log(
      "[callgrid-ring-tree] enriched from call API",
      JSON.stringify({
        callId: params.callId,
        destinationId: params.destinationId,
        destinationName: params.destinationName,
        revenue: params.revenue,
        routingGroupName: params.routingGroupName,
        callStatus: enrich.callStatus,
      })
    );
  }
  const profileKey =
    params.profileKey ||
    CFG.resolveProfileKeyFromCampaign(params.campaignId, params.campaignName) ||
    "medicare";

  const profile = CFG.getProfile(profileKey);
  if (!profile) {
    return {
      ok: true,
      status: "ignored_profile",
      message: `Profile "${profileKey}" is not enabled`,
      campaignId: params.campaignId || null,
    };
  }

  if (params.campaignId && profile.campaignId && params.campaignId !== profile.campaignId) {
    return {
      ok: true,
      status: "ignored_other_campaign",
      message: `Campaign ${params.campaignId} does not match profile ${profileKey}`,
      campaignId: params.campaignId,
    };
  }

  let ingested;
  await withStateMutex(async () => {
    const state = await loadState();
    ingested = ingestCall(state, params, profileKey);
    await saveState(ingested.state);
  });

  await appendEvent({
    type: "pixel_ingest",
    status: ingested.result.status,
    profileKey,
    destinationId: params.destinationId || null,
    destinationName: params.destinationName || ingested.result.destinationName || null,
    callId: params.callId || null,
    revenue: parseRevenue(params.revenue),
    batchSize: ingested.result.batchSize || null,
    rpc: ingested.result.rpc ?? null,
    // Keep a copy of what CallGrid actually sent (for tag debugging).
    rawBodyKeys: raw.bodyKeys,
    rawBody: raw.body,
    enrichedFromApi: Boolean(enrich.enriched),
    enrichReason: enrich.reason || null,
    parsed: {
      destinationId: params.destinationId || null,
      destinationName: params.destinationName || null,
      callerPhone: params.callerPhone || null,
      revenue: params.revenue || null,
      campaignId: params.campaignId || null,
      campaignName: params.campaignName || null,
      routingGroupName: params.routingGroupName || null,
    },
  });

  if (ingested.shouldScheduleGrace && ingested.evalPayload) {
    scheduleGraceEval(ingested.evalPayload.profileKey, ingested.evalPayload.destinationId);
  } else if (ingested.shouldEval && ingested.evalPayload) {
    const lockKey = `${profileKey}:${params.destinationId}`;
    setImmediate(() => {
      withTargetLock(lockKey, async () => {
        try {
          await withStateMutex(async () => {
            const freshState = await loadState();
            await evaluateBatchMove({ ...ingested.evalPayload, state: freshState });
            await saveState(freshState);
          });
        } catch (err) {
          console.error("[callgrid-ring-tree] eval error:", err.message);
          await appendEvent({
            type: "eval_skipped",
            reason: "eval_exception",
            profileKey,
            destinationId: params.destinationId,
            error: err.message,
          });
          await slackService.sendCallGridRingTreeSlackMessage(
            `[CallGrid ${profileKey}] eval error for ${params.destinationId}: ${err.message}`
          );
        }
      });
    });
  }

  return ingested.result;
}

/**
 * Billable webhook — patch $0 revenue in open/pending batches with buyer postback $.
 * Same payload shape as the completed tier-rpc pixel. Does not add new calls.
 */
async function handleWebhookBillable(query, body, headers = {}) {
  if (!webhookSecretOk(query, body, headers)) {
    return { ok: false, status: "unauthorized", message: "Invalid webhook secret" };
  }

  const raw = summarizeIncomingPayload(query, body);
  console.log("[callgrid-ring-tree] raw billable webhook payload", JSON.stringify(raw));

  let params = parseIngestParams(query, body);
  // Billable: avoid long Call API enrich retries when we already have enough to patch.
  // Matching prefers callId; destination/phone enrich only helps when those are blank.
  const hasMatchKey = Boolean(params.callId || params.callerPhone);
  const hasPositiveRevenue = parseRevenue(params.revenue) > 0;
  let enrich = { enriched: false, reason: "skipped" };
  if (!(hasMatchKey && hasPositiveRevenue)) {
    enrich = await enrichParamsFromCallApi(params);
    params = enrich.params;
  }
  if (enrich.enriched) {
    console.log(
      "[callgrid-ring-tree] billable enriched from call API",
      JSON.stringify({
        callId: params.callId,
        destinationId: params.destinationId,
        revenue: params.revenue,
      })
    );
  }

  const profileKey =
    params.profileKey ||
    CFG.resolveProfileKeyFromCampaign(params.campaignId, params.campaignName) ||
    "medicare";

  const profile = CFG.getProfile(profileKey);
  if (!profile) {
    return {
      ok: true,
      status: "ignored_profile",
      message: `Profile "${profileKey}" is not enabled`,
      campaignId: params.campaignId || null,
    };
  }

  if (params.campaignId && profile.campaignId && params.campaignId !== profile.campaignId) {
    return {
      ok: true,
      status: "ignored_other_campaign",
      message: `Campaign ${params.campaignId} does not match profile ${profileKey}`,
      campaignId: params.campaignId,
    };
  }

  if (!params.callId && !params.callerPhone) {
    return {
      ok: false,
      status: "invalid_payload",
      message: "callId or callerPhone is required for billable patch",
    };
  }

  const newRev = parseRevenue(params.revenue);
  if (!(newRev > 0)) {
    await appendEvent({
      type: "billable_ingest",
      status: "ignored_no_revenue",
      profileKey,
      callId: params.callId || null,
      revenue: newRev,
      rawBody: raw.body,
    });
    return {
      ok: true,
      status: "ignored_no_revenue",
      profileKey,
      message: "Billable webhook had no positive revenue — nothing to patch",
      revenue: newRev,
    };
  }

  let patch;
  await withStateMutex(async () => {
    const state = await loadState();
    patch = applyBillableRevenue(state, params, profileKey);
    if (patch.updated) {
      await saveState(state);
    }
  });

  await appendEvent({
    type: "billable_ingest",
    status: patch.updated
      ? "revenue_updated"
      : patch.reason === "already_has_revenue"
        ? "already_has_revenue"
        : "skipped",
    profileKey,
    destinationId: patch.destinationId || params.destinationId || null,
    destinationName: patch.destinationName || params.destinationName || null,
    callId: patch.callId || params.callId || null,
    callerPhone: params.callerPhone || null,
    oldRevenue: patch.oldRevenue ?? null,
    newRevenue: patch.newRevenue ?? newRev,
    location: patch.location || null,
    reason: patch.reason || null,
    enrichedFromApi: Boolean(enrich.enriched),
    rawBody: raw.body,
  });

  if (patch.updated) {
    return {
      ok: true,
      status: "revenue_updated",
      profileKey,
      destinationId: patch.destinationId,
      destinationName: patch.destinationName,
      callId: patch.callId,
      location: patch.location,
      oldRevenue: patch.oldRevenue,
      newRevenue: patch.newRevenue,
    };
  }

  return {
    ok: true,
    status:
      patch.reason === "already_has_revenue" ? "already_has_revenue" : "skipped",
    profileKey,
    destinationId: patch.destinationId || params.destinationId || null,
    callId: params.callId || null,
    reason: patch.reason,
    message:
      patch.reason === "already_has_revenue"
        ? "Open/pending call already has non-zero revenue — left unchanged"
        : "No matching $0 call in open batch or pendingEval",
  };
}

async function listMedicareGroups() {
  const profile = CFG.getProfile("medicare");
  if (!profile) return { ok: false, error: "medicare profile not configured" };
  const destNameById = await fetchDestinationNameMap();
  const campaign = await fetchCampaignById(profile.campaignId);
  const snapshot = buildTierSnapshot(campaign, profile, destNameById);
  return {
    ok: true,
    dryRun: CFG.isProfileDryRun(profile),
    ...snapshot,
    rpcRules: CFG.getProfileRpcRules(profile),
    hysteresis: CFG.getProfileHysteresis(profile),
    batchSize: CFG.BATCH_SIZE,
    groups: snapshot.tiers,
  };
}

async function listProfileGroups(profileKey) {
  const profile = CFG.getProfile(profileKey);
  if (!profile) return { ok: false, error: `Profile "${profileKey}" not enabled or configured` };
  const destNameById = await fetchDestinationNameMap();
  const campaign = await fetchCampaignById(profile.campaignId);
  const snapshot = buildTierSnapshot(campaign, profile, destNameById);
  return { ok: true, ...snapshot, groups: snapshot.tiers };
}

async function getStatus(profileKeyFilter) {
  const state = await loadState();
  const profiles = profileKeyFilter
    ? { [profileKeyFilter]: state.profiles[profileKeyFilter] }
    : state.profiles;

  const destinations = [];
  for (const [pKey, pState] of Object.entries(profiles || {})) {
    if (!pState) continue;
    for (const [destinationId, tState] of Object.entries(pState.destinations || {})) {
      destinations.push({
        profileKey: pKey,
        destinationId,
        destinationName: tState.destinationName || null,
        batchSize: tState.batch?.length || 0,
        seenCallIds: tState.seenCallIds?.length || 0,
        batch: tState.batch || [],
      });
    }
  }

  return {
    ok: true,
    dryRun: CFG.DRY_RUN,
    writeImplemented: true,
    batchSize: CFG.BATCH_SIZE,
    enabledProfiles: CFG.getEnabledProfiles().map((p) => ({
      key: p.key,
      label: p.label,
      campaignId: p.campaignId,
      planId: p.planId || null,
      dryRun: CFG.isProfileDryRun(p),
    })),
    destinationCount: destinations.length,
    destinations,
  };
}

function getHealthPayload() {
  return {
    ok: true,
    dryRun: CFG.DRY_RUN,
    writeImplemented: true,
    batchSize: CFG.BATCH_SIZE,
    batchGraceMs: CFG.BATCH_GRACE_MS,
    skipDemotionOnUnconfirmedZeroRpc: CFG.SKIP_DEMOTION_ON_UNCONFIRMED_ZERO_RPC,
    dailyBatchResetEnabled: CFG.DAILY_BATCH_RESET_ENABLED,
    dailyBatchResetHour: CFG.DAILY_BATCH_RESET_HOUR,
    dailyBatchResetTimezone: CFG.DAILY_BATCH_RESET_TIMEZONE,
    hasApiKey: Boolean(CFG.getApiKey()),
    hasSlackWebhook: Boolean(CFG.SLACK_WEBHOOK_URL),
    startupDiscover: CFG.STARTUP_DISCOVER,
    enabledProfiles: CFG.getEnabledProfiles().map((p) => ({
      key: p.key,
      dryRun: CFG.isProfileDryRun(p),
      oneStepTierMoves: p.oneStepTierMoves === true,
    })),
  };
}

function listProfilesConfig() {
  return Object.values(CFG.getProfiles()).map((p) => {
    const salesPulse = CFG.getSalesPulseGroupConfig(p);
    return {
      key: p.key,
      label: p.label,
      enabled: p.enabled,
      configured: CFG.isProfileConfigured(p),
      campaignId: p.campaignId || null,
      planId: p.planId || null,
      campaignName: p.campaignName || null,
      tierGroupNames: Array.isArray(p.tierGroupNames) ? p.tierGroupNames : null,
      dryRun: CFG.isProfileDryRun(p),
      oneStepTierMoves: p.oneStepTierMoves === true,
      salesPulseGroup: salesPulse
        ? {
            enabled: true,
            groupName: salesPulse.groupName,
            dryRun: CFG.isSalesPulseDryRun(p),
            rpcRules: salesPulse.rpcRules || null,
          }
        : null,
    };
  });
}

async function simulateSingle(options = {}) {
  const profileKey = options.profileKey || options.profile || "medicare";
  const profile = CFG.getProfile(profileKey);
  if (!profile) return { ok: false, error: `Profile "${profileKey}" not configured` };
  return handleWebhookIngest(
    {
      campaignId: profile.campaignId,
      profile: profileKey,
      callId: options.callId || `cg-test-single-${Date.now()}`,
      destinationId: options.destinationId,
      destinationName: options.destinationName || "",
      callerPhone: options.callerPhone || "+15551234567",
      revenue: options.revenue ?? "12",
    },
    {},
    {}
  );
}

async function simulateBatch(options = {}) {
  const profileKey = options.profileKey || options.profile || "medicare";
  const profile = CFG.getProfile(profileKey);
  if (!profile) return { ok: false, error: `Profile "${profileKey}" not configured` };
  const destinationId = String(options.destinationId || "").trim();
  if (!destinationId) {
    return { ok: false, error: "destinationId is required (CallGrid destination id)" };
  }
  const count = Math.min(50, Math.max(1, parseInt(options.count, 10) || CFG.BATCH_SIZE));
  const baseRevenue = parseRevenue(options.revenuePerCall ?? options.revenue ?? 12);
  const results = [];
  for (let i = 0; i < count; i += 1) {
    const result = await handleWebhookIngest(
      {
        campaignId: profile.campaignId,
        profile: profileKey,
        callId: `cg-test-${Date.now()}-${i}`,
        destinationId,
        destinationName: options.destinationName || "",
        callerPhone: `+1555100${String(i).padStart(4, "0")}`,
        revenue: String(baseRevenue),
      },
      {},
      {}
    );
    results.push(result);
  }
  return {
    ok: true,
    profileKey,
    destinationId,
    hits: count,
    last: results[results.length - 1],
    results,
    note: "If last.status is batch_complete, eval runs async — check logs / Slack shortly after.",
  };
}

async function resetState(profileKey) {
  await withStateMutex(async () => {
    const state = await loadState();
    if (profileKey) {
      delete state.profiles[profileKey];
    } else {
      state.profiles = {};
    }
    await saveState(state);
  });
  return { ok: true, reset: true, profileKey: profileKey || "all" };
}

/**
 * Sales Pulse is low-volume — accumulate across days until BATCH_SIZE.
 * Do not wipe those open batches on the Ringba-parity daily reset.
 */
function isSalesPulsePersistedDestination(profileKey, destinationId, dState) {
  const profile = CFG.getProfile(profileKey);
  const salesPulse = CFG.getSalesPulseGroupConfig(profile);
  if (!salesPulse) return false;

  const name = String(dState?.destinationName || "").toLowerCase();
  const groupName = String(salesPulse.groupName || "Sales Pulse").toLowerCase();
  if (name && (name.includes(groupName) || name.includes("sales pulse"))) {
    return true;
  }

  // Explicit opt-in flag if set during ingest/eval.
  if (dState?.persistAcrossDailyReset === true) return true;

  return false;
}

/**
 * Clear in-progress batches (batch + seenCallIds) for destinations.
 * Preserves profile lastMoveAt cooldowns. Runs daily at 1am ET by default.
 * Parity with dynamicRingTreeTargetService.clearAllOpenBatches for T1/T2/T3,
 * but Sales Pulse batches persist until they hit BATCH_SIZE.
 */
async function clearAllOpenBatches(options = {}) {
  return withStateMutex(async () => {
    const state = await loadState();
    let destinationsCleared = 0;
    let callsCleared = 0;
    let destinationsPreserved = 0;
    let callsPreserved = 0;
    const clearedByProfile = {};
    const preservedByProfile = {};

    for (const [pKey, pState] of Object.entries(state.profiles || {})) {
      if (!pState?.destinations) continue;
      let profileDestinations = 0;
      let profileCalls = 0;
      let profilePreserved = 0;
      let profilePreservedCalls = 0;

      for (const [destinationId, dState] of Object.entries(pState.destinations)) {
        const batchLen = dState.batch?.length || 0;
        const seenLen = dState.seenCallIds?.length || 0;
        const pendingLen = dState.pendingEval?.batch?.length || 0;
        if (batchLen === 0 && seenLen === 0 && pendingLen === 0) continue;

        if (isSalesPulsePersistedDestination(pKey, destinationId, dState)) {
          profilePreserved += 1;
          profilePreservedCalls += batchLen + pendingLen;
          destinationsPreserved += 1;
          callsPreserved += batchLen + pendingLen;
          continue;
        }

        profileCalls += batchLen + pendingLen;
        profileDestinations += 1;
        cancelPendingEvalTimer(pKey, destinationId);
        delete pState.destinations[destinationId];
      }

      if (profileDestinations > 0) {
        clearedByProfile[pKey] = {
          destinationsCleared: profileDestinations,
          callsCleared: profileCalls,
        };
        destinationsCleared += profileDestinations;
        callsCleared += profileCalls;
      }
      if (profilePreserved > 0) {
        preservedByProfile[pKey] = {
          destinationsPreserved: profilePreserved,
          callsPreserved: profilePreservedCalls,
        };
      }
    }

    await saveState(state);

    const summary = {
      ok: true,
      destinationsCleared,
      callsCleared,
      destinationsPreserved,
      callsPreserved,
      clearedByProfile,
      preservedByProfile,
      trigger: options.trigger || "manual",
    };

    if (destinationsCleared > 0 || destinationsPreserved > 0 || options.trigger) {
      await appendEvent({
        type: "batch_daily_reset",
        ...summary,
      });
    }

    return summary;
  });
}

module.exports = {
  verifyAuth,
  discoverAllCampaigns,
  runStartupDiscover,
  handleWebhookIngest,
  handleWebhookBillable,
  listMedicareGroups,
  listProfileGroups,
  listProfilesConfig,
  getStatus,
  getHealthPayload,
  simulateSingle,
  simulateBatch,
  resetState,
  clearAllOpenBatches,
  parseIngestParams,
  retryLiveDestinationMove,
};
