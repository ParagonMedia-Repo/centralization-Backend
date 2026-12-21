/**
 * CallGrid busy-bid detector.
 * Pixel: GET|POST /webhooks/callgrid/busy-bid  (also /api/webhooks/...)
 *
 * Goal: destinations that won the bid (Destination Selected) but did not pick up
 * (Connect Status: busy / no-answer / failed), usually before failover.
 *
 * Attach on Call Connect — may fire multiple times as failover hops.
 * Each new failed-routing destination gets its own Slack:
 *   "{Destination Name} failed routing {Caller ID}"
 *
 * Always returns 200 so CallGrid does not retry the pixel.
 */
const fs = require("fs");
const path = require("path");
const axios = require("axios");
const { sendSlackMessage } = require("./slackService");

const BASE_URL = (
  process.env.CALLGRID_API_BASE_URL || "https://api.callgrid.com"
).replace(/\/$/, "");

const EVENTS_FILE = path.join(
  __dirname,
  "..",
  "logs",
  "callgrid-busy-bid-events.jsonl"
);
const STATE_FILE = path.join(
  __dirname,
  "..",
  "logs",
  "callgrid-busy-bid-state.json"
);

const NO_PICKUP_STATUSES = new Set([
  "busy",
  "no-answer",
  "noanswer",
  "no answer",
  "failed",
  "canceled",
  "cancelled",
]);

const PICKED_UP_STATUSES = new Set([
  "in-progress",
  "in progress",
  "completed",
  "connected",
  "answered",
]);

const RECENT_TTL_MS = 24 * 60 * 60 * 1000;

function envTrim(name, fallback = "") {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === "") return fallback;
  return String(raw).trim();
}

function envFlag(name, defaultTrue = false) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === "") return defaultTrue;
  return ["1", "true", "yes", "on"].includes(String(raw).trim().toLowerCase());
}

function isEnabled() {
  return envFlag("CALLGRID_BUSY_BID_ENABLED", true);
}

function shouldSlack() {
  return envFlag("CALLGRID_BUSY_BID_SLACK", true);
}

function enrichDelayMs() {
  // Short delay so Connect Status: busy is written before we fetch the log.
  const n = parseInt(envTrim("CALLGRID_BUSY_BID_ENRICH_DELAY_MS", "2000"), 10);
  if (!Number.isFinite(n) || n < 0) return 2000;
  return Math.min(n, 15000);
}

function getApiKey() {
  return (
    process.env.CALLGRID_API_KEY ||
    process.env.CALLGRID_API_TOKEN ||
    ""
  ).trim();
}

function pick(src, ...keys) {
  if (!src || typeof src !== "object") return undefined;
  for (const key of keys) {
    if (
      Object.prototype.hasOwnProperty.call(src, key) &&
      src[key] !== undefined &&
      src[key] !== null &&
      String(src[key]).trim() !== ""
    ) {
      return src[key];
    }
  }
  const lower = Object.create(null);
  for (const [k, v] of Object.entries(src)) {
    lower[String(k).toLowerCase()] = v;
  }
  for (const key of keys) {
    const hit = lower[String(key).toLowerCase()];
    if (hit !== undefined && hit !== null && String(hit).trim() !== "") return hit;
  }
  return undefined;
}

function mergePayload(query = {}, body = {}) {
  const q =
    query && typeof query === "object" && !Array.isArray(query) ? query : {};
  const b =
    body && typeof body === "object" && !Array.isArray(body) ? body : {};
  return { ...q, ...b };
}

function isPlaceholder(value) {
  if (value == null) return true;
  const s = String(value).trim();
  if (!s) return true;
  if (/^\{\{?[a-zA-Z0-9_.[\]]+\}\}?$/.test(s)) return true;
  if (/^\[\[tag:[^\]]+\]\]$/i.test(s)) return true;
  if (/^\[[^\]]+\]$/.test(s)) return true;
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function appendEvent(row) {
  try {
    await fs.promises.mkdir(path.dirname(EVENTS_FILE), { recursive: true });
    await fs.promises.appendFile(
      EVENTS_FILE,
      `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`,
      "utf8"
    );
  } catch (err) {
    console.error("[callgrid-busy-bid] appendEvent failed:", err.message);
  }
}

async function loadState() {
  try {
    const raw = await fs.promises.readFile(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      if (!parsed.alertedAttempts) parsed.alertedAttempts = {};
      return parsed;
    }
  } catch {
    /* missing */
  }
  return { version: 2, alertedAttempts: {} };
}

async function saveState(state) {
  await fs.promises.mkdir(path.dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await fs.promises.rename(tmp, STATE_FILE);
}

function pruneAlerted(state) {
  const cutoff = Date.now() - RECENT_TTL_MS;
  const next = {};
  for (const [key, ts] of Object.entries(state.alertedAttempts || {})) {
    const t = Date.parse(ts);
    if (Number.isFinite(t) && t >= cutoff) next[key] = ts;
  }
  state.alertedAttempts = next;
  return state;
}

function attemptKey(callId, attempt) {
  return [
    callId,
    attempt.destinationId || attempt.destinationName || "?",
    attempt.connectAt || attempt.selectedAt || "?",
    attempt.connectStatus || "?",
  ].join("|");
}

/**
 * Parse CallGrid Timeline (log.items) for bid-win → no-pickup sequences.
 */
function parseBusyBidAttempts(logItems) {
  const items = Array.isArray(logItems) ? logItems : [];
  let current = null;
  const webhookDestIds = new Map();
  const attempts = [];

  for (const item of items) {
    const msg = String(item?.message || "").trim();
    if (!msg) continue;

    const runHook = /^Running Webhook for Destination\s+(.+)$/i.exec(msg);
    if (runHook) {
      const name = runHook[1].trim();
      if (item.destinationId) webhookDestIds.set(name, item.destinationId);
      continue;
    }

    const selected = /^Destination Selected:\s*(.+)$/i.exec(msg);
    if (selected) {
      const name = selected[1].trim();
      current = {
        destinationName: name,
        destinationId: item.destinationId || webhookDestIds.get(name) || null,
        selectedAt: item.timestamp || null,
        pickedUp: false,
      };
      continue;
    }

    const connect = /^Connect Status:\s*(.+)$/i.exec(msg);
    if (connect && current) {
      const statusRaw = connect[1].replace(/\.$/, "").trim();
      const status = statusRaw.toLowerCase();
      if (PICKED_UP_STATUSES.has(status)) {
        current.pickedUp = true;
        current.connectStatus = status;
        current.connectAt = item.timestamp || null;
        continue;
      }
      if (NO_PICKUP_STATUSES.has(status)) {
        attempts.push({
          destinationName: current.destinationName,
          destinationId: current.destinationId,
          selectedAt: current.selectedAt,
          connectStatus: status,
          connectAt: item.timestamp || null,
        });
        current = { ...current, lastNoPickup: status };
      }
      continue;
    }

    if (/^Failover Routing initiated/i.test(msg) && current && !current.pickedUp) {
      if (
        !attempts.length ||
        attempts[attempts.length - 1].destinationName !== current.destinationName
      ) {
        attempts.push({
          destinationName: current.destinationName,
          destinationId: current.destinationId,
          selectedAt: current.selectedAt,
          connectStatus: current.lastNoPickup || "failover",
          connectAt: item.timestamp || null,
          failover: true,
          failoverAt: item.timestamp || null,
        });
      } else {
        attempts[attempts.length - 1].failover = true;
        attempts[attempts.length - 1].failoverAt = item.timestamp || null;
      }
    }
  }

  return attempts;
}

async function fetchCallDetail(callId) {
  const apiKey = getApiKey();
  if (!apiKey) {
    const err = new Error("CALLGRID_API_KEY missing");
    err.code = "missing_api_key";
    throw err;
  }
  const response = await axios.get(
    `${BASE_URL}/api/call/${encodeURIComponent(callId)}`,
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      timeout: 60000,
      validateStatus: () => true,
    }
  );
  if (response.status === 404) {
    const err = new Error("call_not_found");
    err.code = "call_not_found";
    err.status = 404;
    throw err;
  }
  if (response.status < 200 || response.status >= 300) {
    const err = new Error(`CallGrid GET /api/call HTTP ${response.status}`);
    err.code = "call_api_error";
    err.status = response.status;
    throw err;
  }
  return response.data;
}

/** Exact Slack copy requested by ops. */
function formatFailedRoutingSlack(destinationName, callerId) {
  return `${destinationName} failed routing ${callerId || "unknown"}`;
}

function extractFromPayload(payload) {
  const tags =
    payload.tags && typeof payload.tags === "object" ? payload.tags : {};
  return {
    callId:
      pick(payload, "callId", "CallId", "call_id", "id", "call.id") ||
      pick(tags, "CallId", "callId"),
    callerId:
      pick(
        payload,
        "callerId",
        "CallerId",
        "callerid",
        "InboundNumber",
        "inboundNumber",
        "from",
        "callerPhone"
      ) || pick(tags, "CallerId", "InboundNumber"),
    campaignId:
      pick(payload, "campaignId", "CampaignId") || pick(tags, "CampaignId"),
    campaignName:
      pick(payload, "campaignName", "CampaignName") ||
      pick(tags, "CampaignName"),
    destinationName:
      pick(payload, "destinationName", "DestinationName") ||
      pick(tags, "DestinationName"),
    event: pick(payload, "event", "type", "callStatus", "CallStatus"),
  };
}

/**
 * Main pixel handler — safe to fire on every Call Connect / failover hop.
 */
async function handleBusyBid(query, body) {
  if (!isEnabled()) {
    return { ok: true, status: "disabled" };
  }

  const payload = mergePayload(query, body);
  const extracted = extractFromPayload(payload);
  const callId = extracted.callId ? String(extracted.callId).trim() : null;

  if (!callId || isPlaceholder(callId)) {
    await appendEvent({
      type: "ignored",
      reason: "missing_call_id",
      rawKeys: Object.keys(payload).slice(0, 40),
    });
    return {
      ok: true,
      status: "ignored",
      reason: "missing_call_id",
      hint: "Pass CallId from CallGrid (e.g. callId=[[tag:CallId]]).",
    };
  }

  const delay = enrichDelayMs();
  if (delay > 0) await sleep(delay);

  let detail;
  try {
    detail = await fetchCallDetail(callId);
  } catch (err) {
    await appendEvent({
      type: "enrich_failed",
      callId,
      error: err.message,
      code: err.code || null,
    });
    return {
      ok: true,
      status: "enrich_failed",
      callId,
      reason: err.message,
    };
  }

  const tags = detail?.tags && typeof detail.tags === "object" ? detail.tags : {};
  const logItems = detail?.log?.items || [];
  const attempts = parseBusyBidAttempts(logItems);

  const callerId =
    extracted.callerId ||
    pick(tags, "CallerId", "InboundNumber") ||
    null;
  const finalDestination =
    pick(tags, "DestinationName") || extracted.destinationName || null;

  const state = pruneAlerted(await loadState());
  const newAttempts = [];
  for (const attempt of attempts) {
    const key = attemptKey(callId, attempt);
    if (state.alertedAttempts[key]) continue;
    newAttempts.push({ ...attempt, key });
  }

  if (!newAttempts.length) {
    return {
      ok: true,
      status: attempts.length ? "no_new_busy_bid" : "no_busy_bid",
      callId,
      callerId,
      busyBidCount: 0,
      knownAttemptCount: attempts.length,
      logItemCount: logItems.length,
    };
  }

  let slackSent = 0;
  for (const attempt of newAttempts) {
    state.alertedAttempts[attempt.key] = new Date().toISOString();
    const slackText = formatFailedRoutingSlack(
      attempt.destinationName,
      callerId
    );
    await appendEvent({
      type: "busy_bid",
      callId,
      callerId,
      destinationName: attempt.destinationName,
      destinationId: attempt.destinationId,
      connectStatus: attempt.connectStatus,
      selectedAt: attempt.selectedAt,
      connectAt: attempt.connectAt,
      failover: !!attempt.failover,
      finalDestination,
      slackText,
    });
    if (shouldSlack()) {
      await sendSlackMessage(slackText);
      slackSent += 1;
    }
    console.log(`[callgrid-busy-bid] ${slackText} (call ${callId})`);
  }

  await saveState(state);

  return {
    ok: true,
    status: "busy_bid",
    callId,
    callerId,
    busyBidCount: newAttempts.length,
    attempts: newAttempts.map(({ key, ...rest }) => rest),
    slackSent,
    knownAttemptCount: attempts.length,
  };
}

function getHealthPayload() {
  return {
    ok: true,
    enabled: isEnabled(),
    slack: shouldSlack(),
    enrichDelayMs: enrichDelayMs(),
    hasApiKey: Boolean(getApiKey()),
    eventsFile: EVENTS_FILE,
    pixelPaths: [
      "/webhooks/callgrid/busy-bid",
      "/api/webhooks/callgrid/busy-bid",
    ],
    slackFormat: "{Destination Name} failed routing {Caller ID}",
    attachHint:
      "CallGrid webhook on Call Connect — include CallId. Fires once per failed-routing destination (multi-failover OK).",
  };
}

module.exports = {
  handleBusyBid,
  parseBusyBidAttempts,
  getHealthPayload,
  fetchCallDetail,
  formatFailedRoutingSlack,
  attemptKey,
  NO_PICKUP_STATUSES,
};
