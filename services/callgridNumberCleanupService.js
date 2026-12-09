/**
 * CallGrid CTV loose-number cleanup (dry-run by default).
 *
 * Rules:
 * 1. source.name contains "TV" (case-insensitive) — e.g. "Addy - CTV", "Jake - CTV"
 * 2. pool is None (API: pool == null / missing / name "None")
 * 3. No inbound calls to this SourceNumber in the past N days (default 14, US/Eastern)
 *    via POST /api/reports/stats pivot=SourceNumber
 * 4. Billing-anchored idle: Next Billing ≈ lastBilled + 30 days; window ends
 *    (Next Billing − 1 day); require no SourceNumber calls in the N days ending
 *    on that date (same N as rule 3). Missing lastBilled → not eligible.
 *
 * Live DELETE when CALLGRID_NUMBER_CLEANUP_DRY_RUN=false (DELETE /api/phoneNumber/{id}).
 * Scheduler: daily 1:00 AM America/New_York (posts dry-run / plan Slack).
 *
 * Live deletes notify #redtrack-alert via sendRedtrackHealthSlackMessage.
 * Verbose plan Slack when notifySlack: true (scheduler enables this).
 */
const axios = require("axios");
const callgridLanderService = require("./callgridLanderService");
const {
  sendSlackMessage,
  sendRedtrackHealthSlackMessage,
} = require("./slackService");
const { PARAGON_ORGANIZATION_ID } = require("../config/callgridAccounting");

const BASE_URL = (
  process.env.CALLGRID_API_BASE_URL || "https://api.callgrid.com"
).replace(/\/$/, "");

function envFlag(name, defaultValue = false) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === "") return defaultValue;
  return ["1", "true", "yes", "on"].includes(String(raw).trim().toLowerCase());
}

function getSourceMatchNeedle() {
  const raw = (process.env.CALLGRID_NUMBER_CLEANUP_SOURCE_MATCH || "TV").trim();
  return raw || "TV";
}

function getLookbackDays() {
  const n = parseInt(process.env.CALLGRID_NUMBER_CLEANUP_IDLE_DAYS || "14", 10);
  if (!Number.isFinite(n) || n < 1) return 14;
  return Math.min(n, 90);
}

/** CallGrid bills TFNs ~monthly; UI Next Billing ≈ lastBilled + 30d. */
const BILLING_CYCLE_DAYS = Math.max(
  1,
  parseInt(process.env.CALLGRID_NUMBER_CLEANUP_BILLING_CYCLE_DAYS || "30", 10) ||
    30
);

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function computeNextBilling(lastBilled) {
  if (!lastBilled) return null;
  const last = new Date(lastBilled);
  if (Number.isNaN(last.getTime())) return null;
  return new Date(last.getTime() + BILLING_CYCLE_DAYS * MS_PER_DAY);
}

function daysUntil(date) {
  if (!date || Number.isNaN(date.getTime())) return null;
  return (date.getTime() - Date.now()) / MS_PER_DAY;
}

function ymdInEastern(date) {
  if (!date || Number.isNaN(date.getTime())) return null;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const out = {};
  for (const p of formatter.formatToParts(date)) {
    if (p.type !== "literal") out[p.type] = p.value;
  }
  return `${out.year}-${out.month}-${out.day}`;
}

function addDaysToYmd(ymd, deltaDays) {
  const [y, m, d] = String(ymd || "")
    .split("-")
    .map(Number);
  if (!y || !m || !d) return null;
  // Noon-ish UTC on that civil day, then step — same approach as lookback window.
  const utc = new Date(Date.UTC(y, m - 1, d, 16, 0, 0));
  utc.setUTCDate(utc.getUTCDate() + deltaDays);
  return ymdInEastern(utc);
}

/**
 * Rule 4 window from Next Billing:
 * end = Next Billing − 1 day; start = end − (daysInclusive − 1).
 * e.g. Next Billing Dec 15 → end Dec 14 → 14d window Dec 1→Dec 14.
 */
function getBillingAnchoredIdleWindow(
  nextBilling,
  daysInclusive = getLookbackDays()
) {
  if (!nextBilling) return null;
  const next =
    nextBilling instanceof Date ? nextBilling : new Date(nextBilling);
  if (Number.isNaN(next.getTime())) return null;
  const nextBillingDate = ymdInEastern(next);
  if (!nextBillingDate) return null;
  const endDate = addDaysToYmd(nextBillingDate, -1);
  if (!endDate) return null;
  const startDate = addDaysToYmd(endDate, -(daysInclusive - 1));
  if (!startDate) return null;
  return {
    startDate,
    endDate,
    days: daysInclusive,
    nextBillingDate,
  };
}

function formatYmdUtc(date) {
  if (!date || Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function isDryRun(override) {
  if (typeof override === "boolean") return override;
  return envFlag("CALLGRID_NUMBER_CLEANUP_DRY_RUN", true);
}

function digits(n) {
  return String(n || "").replace(/\D/g, "");
}

function normalizePhoneKey(n) {
  let d = digits(n);
  if (d.length === 10) d = `1${d}`;
  return d;
}

function getPhoneE164(p) {
  const raw = p?.phoneNumber || p?.number || p?.phone || "";
  const d = digits(raw);
  if (!d) return "";
  return d.startsWith("+") ? d : `+${d}`;
}

function getSourceName(p) {
  return String(p?.source?.name || p?.sourceName || "").trim();
}

function isCtvSource(p, needle = getSourceMatchNeedle()) {
  const name = getSourceName(p);
  if (!name) return false;
  try {
    return new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(
      name
    );
  } catch {
    return name.toLowerCase().includes(String(needle).toLowerCase());
  }
}

/** UI "Pool: None" → API pool null / empty / name None. */
function isPoolNone(p) {
  if (p == null) return true;
  const pool = p.pool;
  if (pool == null) return true;
  if (typeof pool === "string") {
    const s = pool.trim().toLowerCase();
    return !s || s === "none";
  }
  if (typeof pool === "object") {
    const n = String(pool.name || "").trim().toLowerCase();
    return !n || n === "none";
  }
  return false;
}

function getPoolLabel(p) {
  const pool = p?.pool;
  if (pool == null) return "None";
  if (typeof pool === "string") return pool.trim() || "None";
  if (typeof pool === "object") return String(pool.name || "").trim() || "None";
  return "None";
}

function readMetric(bucket, field) {
  const v = bucket?.[field];
  if (v && typeof v === "object" && v.value != null) return v.value;
  return v ?? null;
}

function toFiniteCount(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function bucketHasCalls(bucket) {
  const ended = toFiniteCount(readMetric(bucket, "ended_count"));
  const completed = toFiniteCount(readMetric(bucket, "completed_count"));
  const connected = toFiniteCount(readMetric(bucket, "connected_count"));
  const live = toFiniteCount(readMetric(bucket, "live_count"));
  const docs = toFiniteCount(bucket?.doc_count);
  return ended > 0 || completed > 0 || connected > 0 || live > 0 || docs > 0;
}

function parseSourceNumberKey(key) {
  const raw = String(key || "");
  const stripped = raw.replace(/^SourceNumber:/i, "").trim();
  if (!stripped || /^variable$/i.test(stripped)) return null;
  return stripped;
}

/** Inclusive YYYY-MM-DD window for the last `days` calendar days in America/New_York. */
function getEasternLookbackWindow(daysInclusive) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const partsOf = (date) => {
    const out = {};
    for (const p of formatter.formatToParts(date)) {
      if (p.type !== "literal") out[p.type] = p.value;
    }
    return `${out.year}-${out.month}-${out.day}`;
  };

  const endYmd = partsOf(new Date());
  const [ey, em, ed] = endYmd.split("-").map(Number);
  // Noon UTC on that ET civil day, then step back — avoids DST edge weirdness for labels.
  const endUtc = new Date(Date.UTC(ey, em - 1, ed, 16, 0, 0));
  const startUtc = new Date(endUtc);
  startUtc.setUTCDate(startUtc.getUTCDate() - (daysInclusive - 1));
  return {
    startDate: partsOf(startUtc),
    endDate: endYmd,
    days: daysInclusive,
  };
}

async function fetchAllPhoneNumbers() {
  const apiKey = callgridLanderService.getApiKey();
  if (!apiKey) {
    return {
      success: false,
      error: "CALLGRID_API_KEY is not configured on the server.",
      phoneNumbers: [],
    };
  }

  const retries = getStatsRetryLimit();
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    // Do not pass page= — CallGrid truncates when paginated.
    const response = await axios.get(`${BASE_URL}/api/phoneNumber`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      timeout: 120000,
      validateStatus: () => true,
    });

    if (response.status === 401) {
      return {
        success: false,
        error: "CallGrid 401 — check CALLGRID_API_KEY.",
        phoneNumbers: [],
      };
    }

    if (response.status === 429) {
      const waitMs = Math.min(60000, 2000 * Math.pow(2, attempt));
      lastError = `CallGrid phoneNumber HTTP 429 (attempt ${attempt + 1}/${
        retries + 1
      })`;
      console.warn(`${lastError} — retry in ${waitMs}ms`);
      await sleep(waitMs);
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      const snippet =
        typeof response.data === "string"
          ? response.data.slice(0, 300)
          : JSON.stringify(response.data || {}).slice(0, 300);
      return {
        success: false,
        error: `CallGrid phoneNumber HTTP ${response.status}: ${snippet}`,
        phoneNumbers: [],
      };
    }

    const data = response.data;
    const list = Array.isArray(data)
      ? data
      : data?.data || data?.phoneNumbers || data?.items || [];
    return {
      success: true,
      phoneNumbers: Array.isArray(list) ? list : [],
    };
  }

  return {
    success: false,
    error: lastError || "CallGrid phoneNumber rate limited.",
    phoneNumbers: [],
  };
}

function getStatsRetryLimit() {
  const n = parseInt(
    process.env.CALLGRID_NUMBER_CLEANUP_STATS_RETRIES || "6",
    10
  );
  if (!Number.isFinite(n) || n < 0) return 6;
  return Math.min(n, 12);
}

function getBillingWindowDelayMs() {
  const n = parseInt(
    process.env.CALLGRID_NUMBER_CLEANUP_STATS_DELAY_MS || "2000",
    10
  );
  if (!Number.isFinite(n) || n < 0) return 2000;
  return Math.min(n, 30000);
}

/**
 * One stats request: SourceNumbers that had any calls in the lookback window.
 * Returns Set of normalized digit keys (e.g. "18449911868").
 * Retries on HTTP 429 with exponential backoff.
 */
async function fetchSourceNumbersWithCalls(window) {
  const apiKey = callgridLanderService.getApiKey();
  if (!apiKey) {
    return {
      success: false,
      error: "CALLGRID_API_KEY is not configured on the server.",
      activeKeys: new Set(),
      activeCount: 0,
    };
  }

  const orgId =
    process.env.CALLGRID_ORGANIZATION_ID || PARAGON_ORGANIZATION_ID;
  const reportTz =
    (process.env.CALLGRID_REPORT_TIME_ZONE || "US/Eastern").trim() ||
    "US/Eastern";
  const maxItems = Math.max(
    1,
    parseInt(String(process.env.CALLGRID_STATS_MAX_ITEMS || "5000"), 10) || 5000
  );

  const url = `${BASE_URL}/api/reports/stats?organizationId=${encodeURIComponent(
    orgId
  )}`;
  const body = {
    startDate: window.startDate,
    endDate: window.endDate,
    pivot: "SourceNumber",
    pivot2: "",
    filters: { items: [] },
    page: 0,
    maxItems,
    reportTimeZone: reportTz,
  };

  const retries = getStatsRetryLimit();
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const response = await axios.post(url, body, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      timeout: 120000,
      validateStatus: () => true,
    });

    if (response.status === 401) {
      return {
        success: false,
        error: "CallGrid 401 on reports/stats — check CALLGRID_API_KEY.",
        activeKeys: new Set(),
        activeCount: 0,
      };
    }

    if (response.status === 429) {
      const waitMs = Math.min(60000, 2000 * Math.pow(2, attempt));
      lastError = `CallGrid reports/stats HTTP 429 (attempt ${attempt + 1}/${
        retries + 1
      })`;
      console.warn(
        `${lastError} — retry in ${waitMs}ms for ${window.startDate}→${window.endDate}`
      );
      await sleep(waitMs);
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      const snippet =
        typeof response.data === "string"
          ? response.data.slice(0, 300)
          : JSON.stringify(response.data || {}).slice(0, 300);
      return {
        success: false,
        error: `CallGrid reports/stats HTTP ${response.status}: ${snippet}`,
        activeKeys: new Set(),
        activeCount: 0,
      };
    }

    const buckets = response.data?.aggregations?.pivot_data?.buckets;
    if (!Array.isArray(buckets)) {
      return {
        success: false,
        error: "CallGrid stats missing aggregations.pivot_data.buckets.",
        activeKeys: new Set(),
        activeCount: 0,
      };
    }

    const activeKeys = new Set();
    for (const bucket of buckets) {
      if (!bucketHasCalls(bucket)) continue;
      const phone = parseSourceNumberKey(bucket.key);
      if (!phone) continue;
      const key = normalizePhoneKey(phone);
      if (key) activeKeys.add(key);
    }

    return {
      success: true,
      error: null,
      activeKeys,
      activeCount: activeKeys.size,
      bucketCount: buckets.length,
    };
  }

  return {
    success: false,
    error: lastError || "CallGrid reports/stats rate limited.",
    activeKeys: new Set(),
    activeCount: 0,
  };
}

function toCandidate(p) {
  const lastBilled = p?.lastBilled || null;
  const nextBilling = computeNextBilling(lastBilled);
  const until = daysUntil(nextBilling);
  const lookbackDays = getLookbackDays();
  const billingIdleWindow = getBillingAnchoredIdleWindow(
    nextBilling,
    lookbackDays
  );
  return {
    id: p.id,
    phoneNumber: getPhoneE164(p),
    sourceName: getSourceName(p),
    pool: getPoolLabel(p),
    campaign: p?.campaign?.name || p?.campaign || null,
    active: p?.active,
    isPrimary: !!(p?.isPrimary || p?.primary),
    lastBilled,
    nextBilling: nextBilling ? nextBilling.toISOString() : null,
    nextBillingDate:
      billingIdleWindow?.nextBillingDate || formatYmdUtc(nextBilling),
    daysUntilNextBilling:
      until == null ? null : Math.round(until * 10) / 10,
    billingIdleWindow,
  };
}

function groupBySource(candidates) {
  const bySource = {};
  for (const c of candidates) {
    const key = c.sourceName || "(unknown)";
    if (!bySource[key]) bySource[key] = [];
    bySource[key].push(c.phoneNumber);
  }
  return bySource;
}

/**
 * Build delete plan:
 * CTV + Pool=None + idle last N days (from now) + idle in billing-anchored window.
 */
async function buildCleanupPlan() {
  const lookbackDays = getLookbackDays();
  const idleWindow = getEasternLookbackWindow(lookbackDays);
  const inventory = await fetchAllPhoneNumbers();
  if (!inventory.success) {
    return {
      success: false,
      error: inventory.error,
      inventoryCount: 0,
      ctvCount: 0,
      poolNoneCount: 0,
      candidates: [],
      bySource: {},
      dryRun: isDryRun(),
      idleWindow,
    };
  }

  const needle = getSourceMatchNeedle();
  const all = inventory.phoneNumbers;
  const ctv = all.filter((p) => isCtvSource(p, needle));
  const poolNone = ctv
    .filter((p) => isPoolNone(p))
    .map(toCandidate)
    .filter((c) => c.id && c.phoneNumber);

  const activity = await fetchSourceNumbersWithCalls(idleWindow);
  if (!activity.success) {
    return {
      success: false,
      error: activity.error,
      inventoryCount: all.length,
      ctvCount: ctv.length,
      poolNoneCount: poolNone.length,
      candidates: [],
      bySource: {},
      dryRun: isDryRun(),
      idleWindow,
    };
  }

  const withCalls = [];
  const rollingIdle = [];
  for (const c of poolNone) {
    const key = normalizePhoneKey(c.phoneNumber);
    if (key && activity.activeKeys.has(key)) {
      withCalls.push(c);
    } else {
      rollingIdle.push(c);
    }
  }

  const idleMissingBilling = [];
  const idleWithBillingWindow = [];
  for (const c of rollingIdle) {
    if (!c.billingIdleWindow) {
      idleMissingBilling.push(c);
    } else {
      idleWithBillingWindow.push(c);
    }
  }

  // Group by billing-anchored window so we can batch stats requests.
  const byWindow = new Map();
  for (const c of idleWithBillingWindow) {
    const w = c.billingIdleWindow;
    const key = `${w.startDate}|${w.endDate}`;
    if (!byWindow.has(key)) {
      byWindow.set(key, { window: w, numbers: [] });
    }
    byWindow.get(key).numbers.push(c);
  }

  const billingHadCalls = [];
  const candidates = [];
  const billingWindowStats = [];

  let windowIndex = 0;
  for (const { window, numbers } of byWindow.values()) {
    if (windowIndex > 0) {
      await sleep(getBillingWindowDelayMs());
    }
    windowIndex += 1;
    const billingActivity = await fetchSourceNumbersWithCalls(window);
    if (!billingActivity.success) {
      return {
        success: false,
        error: `Billing-window stats ${window.startDate}→${window.endDate}: ${billingActivity.error}`,
        inventoryCount: all.length,
        ctvCount: ctv.length,
        poolNoneCount: poolNone.length,
        withCallsCount: withCalls.length,
        idleCount: rollingIdle.length,
        candidates: [],
        bySource: {},
        dryRun: isDryRun(),
        idleWindow,
      };
    }
    billingWindowStats.push({
      startDate: window.startDate,
      endDate: window.endDate,
      nextBillingDate: window.nextBillingDate,
      numberCount: numbers.length,
      activeCount: billingActivity.activeCount,
    });
    for (const c of numbers) {
      const key = normalizePhoneKey(c.phoneNumber);
      if (key && billingActivity.activeKeys.has(key)) {
        billingHadCalls.push(c);
      } else {
        candidates.push(c);
      }
    }
  }

  candidates.sort(
    (a, b) =>
      (a.daysUntilNextBilling ?? 999) - (b.daysUntilNextBilling ?? 999) ||
      String(a.sourceName).localeCompare(String(b.sourceName)) ||
      String(a.phoneNumber).localeCompare(String(b.phoneNumber))
  );

  return {
    success: true,
    error: null,
    inventoryCount: all.length,
    ctvCount: ctv.length,
    poolNoneCount: poolNone.length,
    withCallsCount: withCalls.length,
    idleCount: rollingIdle.length,
    idleMissingBillingCount: idleMissingBilling.length,
    billingHadCallsCount: billingHadCalls.length,
    billingWindowGroupCount: byWindow.size,
    billingWindowStats,
    activeSourceNumberCount: activity.activeCount,
    billingCycleDays: BILLING_CYCLE_DAYS,
    lookbackDays,
    candidateCount: candidates.length,
    candidates,
    bySource: groupBySource(candidates),
    sourceMatch: needle,
    idleWindow,
    dryRun: isDryRun(),
  };
}

function formatSlackMessage(plan, { trigger } = {}) {
  const lines = [];
  lines.push(
    plan.dryRun
      ? "*CallGrid CTV number cleanup — DRY RUN (no deletes)*"
      : "*CallGrid CTV number cleanup — LIVE DELETE*"
  );
  if (trigger) lines.push(`Trigger: \`${trigger}\``);
  lines.push(
    `Match: source contains \`${plan.sourceMatch}\` · Pool = None · No calls (rolling) ${plan.idleWindow?.startDate}→${plan.idleWindow?.endDate} ET · Billing-anchored idle: (Next Billing − 1d), prior ${plan.lookbackDays || 14}d`
  );
  lines.push(
    `Inventory: ${plan.inventoryCount} · CTV: ${plan.ctvCount} · Pool=None: ${plan.poolNoneCount} · Rolling had calls: ${plan.withCallsCount} · Rolling idle: ${plan.idleCount} · Billing-window had calls: ${plan.billingHadCallsCount || 0} · Missing billing: ${plan.idleMissingBillingCount || 0} · Delete candidates: *${plan.candidateCount}*`
  );

  if (!plan.candidateCount) {
    lines.push(
      "_No CTV Pool=None numbers matching rolling + billing-anchored idle. Nothing to delete._"
    );
    return lines.join("\n");
  }

  const sourceNames = Object.keys(plan.bySource || {}).sort();
  for (const src of sourceNames) {
    const nums = plan.bySource[src] || [];
    lines.push("");
    lines.push(`*${src}* (${nums.length})`);
    const shown = nums.slice(0, 40);
    for (const n of shown) lines.push(`• ${n}`);
    if (nums.length > shown.length) {
      lines.push(`• …and ${nums.length - shown.length} more`);
    }
  }

  if (plan.dryRun) {
    lines.push("");
    lines.push(
      "_Dry-run only. Set `CALLGRID_NUMBER_CLEANUP_DRY_RUN=false` to enable deletes._"
    );
  }

  return lines.join("\n");
}

async function deletePhoneNumber(id) {
  const apiKey = callgridLanderService.getApiKey();
  if (!apiKey) {
    return { success: false, status: 0, error: "CALLGRID_API_KEY missing" };
  }
  if (!id) {
    return { success: false, status: 0, error: "missing phoneNumber id" };
  }

  const response = await axios.delete(`${BASE_URL}/api/phoneNumber/${id}`, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    timeout: 60000,
    validateStatus: () => true,
  });

  if (response.status >= 200 && response.status < 300) {
    return { success: true, status: response.status, error: null };
  }

  const snippet =
    typeof response.data === "string"
      ? response.data.slice(0, 300)
      : JSON.stringify(response.data || {}).slice(0, 300);
  return {
    success: false,
    status: response.status,
    error: snippet || `HTTP ${response.status}`,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function deleteCandidates(candidates) {
  const deleted = [];
  const failed = [];
  const delayMs = Math.max(
    0,
    parseInt(process.env.CALLGRID_NUMBER_CLEANUP_DELETE_DELAY_MS || "250", 10) ||
      250
  );

  for (const c of candidates || []) {
    try {
      const result = await deletePhoneNumber(c.id);
      if (result.success) {
        deleted.push({
          id: c.id,
          phoneNumber: c.phoneNumber,
          sourceName: c.sourceName,
        });
        console.log(
          `CallGrid number cleanup deleted ${c.phoneNumber} (${c.id})`
        );
      } else {
        failed.push({
          id: c.id,
          phoneNumber: c.phoneNumber,
          sourceName: c.sourceName,
          status: result.status,
          error: result.error,
          isPrimary: !!c.isPrimary,
        });
        console.warn(
          `CallGrid number cleanup delete failed ${c.phoneNumber} (${c.id}): HTTP ${result.status} ${result.error}`
        );
      }
    } catch (err) {
      failed.push({
        id: c.id,
        phoneNumber: c.phoneNumber,
        sourceName: c.sourceName,
        status: 0,
        error: err?.message || String(err),
        isPrimary: !!c.isPrimary,
      });
      console.error(
        `CallGrid number cleanup delete error ${c.phoneNumber}:`,
        err?.message || err
      );
    }
    if (delayMs > 0) await sleep(delayMs);
  }

  return { deleted, failed };
}

function logIdleCandidates(plan, trigger) {
  console.log("CallGrid number cleanup plan", {
    trigger,
    dryRun: plan.dryRun,
    success: plan.success,
    error: plan.error || null,
    idleWindow: plan.idleWindow,
    inventoryCount: plan.inventoryCount,
    ctvCount: plan.ctvCount,
    poolNoneCount: plan.poolNoneCount,
    withCallsCount: plan.withCallsCount,
    idleCount: plan.idleCount,
    idleMissingBillingCount: plan.idleMissingBillingCount,
    billingHadCallsCount: plan.billingHadCallsCount,
    billingWindowGroupCount: plan.billingWindowGroupCount,
    candidateCount: plan.candidateCount,
    bySource: Object.fromEntries(
      Object.entries(plan.bySource || {}).map(([k, v]) => [k, v.length])
    ),
  });

  if (!plan.success) return;
  if (!plan.candidateCount) {
    console.log(
      "CallGrid number cleanup: no CTV+Pool=None+rolling-idle+billing-anchored-idle numbers"
    );
    return;
  }

  console.log(
    `CallGrid number cleanup candidates (${plan.candidateCount}) — rolling idle ${plan.idleWindow.startDate}→${plan.idleWindow.endDate} ET · billing-anchored idle (Next Billing − 1d):`
  );
  for (const c of plan.candidates) {
    const bw = c.billingIdleWindow;
    console.log(
      `  ${c.phoneNumber}  source=${c.sourceName}  pool=${c.pool}  nextBilling=${c.nextBillingDate} (${c.daysUntilNextBilling}d)  billingIdle=${bw?.startDate}→${bw?.endDate}  campaign=${c.campaign || "-"}  id=${c.id}`
    );
  }
}

/**
 * RedTrack-health channel format after successful deletes:
 *   {SOURCENAME} deleted numbers:
 *   - {NUMBER}
 */
function formatDeletedNumbersSlackMessage(deleted) {
  if (!deleted || !deleted.length) return "";
  const bySource = {};
  for (const row of deleted) {
    const src = String(row.sourceName || "(unknown)").trim() || "(unknown)";
    if (!bySource[src]) bySource[src] = [];
    bySource[src].push(row.phoneNumber);
  }
  const blocks = [];
  for (const src of Object.keys(bySource).sort()) {
    const lines = [`${src} deleted numbers:`];
    for (const num of bySource[src]) lines.push(`- ${num}`);
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}

/**
 * Run cleanup plan. Live deletes when dryRun is false.
 * Successful deletes always post to RedTrack health Slack.
 * Verbose plan Slack only when notifySlack === true.
 */
async function runCleanup(options = {}) {
  const trigger = (options.trigger || "manual").trim() || "manual";
  const dryRun = isDryRun(options.dryRun);
  const notifySlack = options.notifySlack === true;

  const plan = await buildCleanupPlan();
  plan.dryRun = dryRun;
  plan.trigger = trigger;

  logIdleCandidates(plan, trigger);

  if (!plan.success) {
    let slackSent = false;
    if (notifySlack) {
      await sendSlackMessage(
        `*CallGrid CTV number cleanup failed*\nTrigger: \`${trigger}\`\nError: ${plan.error}`
      );
      slackSent = true;
    }
    return { ...plan, slackSent, deleted: [], failed: [] };
  }

  let deleted = [];
  let failed = [];
  if (!dryRun && plan.candidateCount > 0) {
    const result = await deleteCandidates(plan.candidates);
    deleted = result.deleted;
    failed = result.failed;
    console.log("CallGrid number cleanup live delete finished", {
      trigger,
      attempted: plan.candidateCount,
      deleted: deleted.length,
      failed: failed.length,
    });
  }

  let slackSent = false;
  if (!dryRun && deleted.length > 0) {
    const msg = formatDeletedNumbersSlackMessage(deleted);
    if (msg) {
      await sendRedtrackHealthSlackMessage(msg);
      slackSent = true;
    }
  }

  if (notifySlack) {
    let msg = formatSlackMessage(plan, { trigger });
    if (!dryRun) {
      msg += `\n\nDeleted: *${deleted.length}* · Failed: *${failed.length}*`;
      for (const f of failed.slice(0, 20)) {
        msg += `\n• fail ${f.phoneNumber}${f.isPrimary ? " (primary)" : ""} — ${f.error}`;
      }
    }
    await sendSlackMessage(msg);
    slackSent = true;
  }

  return {
    ...plan,
    slackSent,
    deleted,
    failed,
    message: dryRun
      ? "Dry-run complete (CTV + Pool=None + rolling idle + billing-anchored idle). No numbers deleted."
      : `Live delete complete. Deleted ${deleted.length}, failed ${failed.length}.`,
  };
}

module.exports = {
  buildCleanupPlan,
  runCleanup,
  isCtvSource,
  isPoolNone,
  isDryRun,
  formatSlackMessage,
  formatDeletedNumbersSlackMessage,
  getEasternLookbackWindow,
  getBillingAnchoredIdleWindow,
  fetchSourceNumbersWithCalls,
  deletePhoneNumber,
};
