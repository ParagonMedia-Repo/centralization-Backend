/**
 * CallGrid busy-bid detector.
 * Pixel: GET|POST /webhooks/callgrid/busy-bid  (also /api/webhooks/...)
 *
 * Goal: find destinations that won the bid (Destination Selected) but did not
 * pick up (Connect Status: busy / no-answer / failed), usually followed by failover.
 *
 * CallGrid final tags only show the eventual connected buyer — so we fetch
 * GET /api/call/:id and parse log.items (the UI Timeline).
 *
 * Attach in CallGrid on Call Completed (or Call Ended) so the timeline is populated.
 * Pass CallId (and optionally CallerId) as query/body tags.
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

const recentHandled = new Map(); // callId -> ts
const RECENT_TTL_MS = 6 * 60 * 60 * 1000;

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
  const n = parseInt(envTrim("CALLGRID_BUSY_BID_ENRICH_DELAY_MS", "1500"), 10);
  if (!Number.isFinite(n) || n < 0) return 1500;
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
  // Prefer body over query (CallGrid POST body usually has tags)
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
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    /* missing */
  }
  return { version: 1, seenCallIds: {} };
}

async function saveState(state) {
  await fs.promises.mkdir(path.dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await fs.promises.rename(tmp, STATE_FILE);
}

function pruneSeen(state) {
  const cutoff = Date.now() - RECENT_TTL_MS;
  const next = {};
  for (const [id, ts] of Object.entries(state.seenCallIds || {})) {
    const t = Date.parse(ts);
    if (Number.isFinite(t) && t >= cutoff) next[id] = ts;
  }
  state.seenCallIds = next;
  return state;
}

function alreadyHandled(callId) {
  const ts = recentHandled.get(callId);
  if (ts && Date.now() - ts < RECENT_TTL_MS) return true;
  return false;
}

function markHandled(callId) {
  recentHandled.set(callId, Date.now());
  if (recentHandled.size > 5000) {
    const cutoff = Date.now() - RECENT_TTL_MS;
    for (const [k, v] of recentHandled) {
      if (v < cutoff) recentHandled.delete(k);
    }
  }
}

/**
 * Parse CallGrid Timeline (log.items) for bid-win → no-pickup sequences.
 */
function parseBusyBidAttempts(logItems) {
  const items = Array.isArray(logItems) ? logItems : [];
  let current = null;
  const webhookDestIds = new Map(); // name -> latest destinationId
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
      // If busy wasn't logged for some reason, still record selected+failover.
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
    const err = new Error(
      `CallGrid GET /api/call HTTP ${response.status}`
    );
    err.code = "call_api_error";
    err.status = response.status;
    throw err;
  }
  return response.data;
}

function formatSlackMessage({
  attempts,
  callerId,
  callId,
  finalDestination,
  campaignName,
  sourceName,
  failoverAttempts,
}) {
  const lines = [];
  lines.push("*CallGrid busy-bid* — won auction, did not pick up");
  lines.push(`Call: \`${callId}\` · CID: \`${callerId || "?"}\``);
  if (campaignName) lines.push(`Campaign: ${campaignName}`);
  if (sourceName) lines.push(`Source: ${sourceName}`);
  if (failoverAttempts != null) {
    lines.push(`CallFailoverAttempts (final tag): ${failoverAttempts}`);
  }
  lines.push("");
  for (const a of attempts) {
    lines.push(
      `• *${a.destinationName}* → \`${a.connectStatus}\`${a.failover ? " → failover" : ""}`
    );
  }
  if (finalDestination) {
    lines.push("");
    lines.push(`Final connected / tagged destination: *${finalDestination}*`);
  }
  return lines.join("\n");
}

function extractFromPayload(payload) {
  const tags =
    payload.tags && typeof payload.tags === "object" ? payload.tags : {};
  return {
    callId: pick(
      payload,
      "callId",
      "CallId",
      "call_id",
      "id",
      "call.id"
    ) || pick(tags, "CallId", "callId"),
    callerId: pick(
      payload,
      "callerId",
      "CallerId",
      "callerid",
      "InboundNumber",
      "inboundNumber",
      "from",
      "callerPhone"
    ) || pick(tags, "CallerId", "InboundNumber"),
    campaignId: pick(payload, "campaignId", "CampaignId") || pick(tags, "CampaignId"),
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
 * Main pixel handler.
 */
async function handleBusyBid(query, body) {
  if (!isEnabled()) {
    return { ok: true, status: "disabled" };
  }

  const payload = mergePayload(query, body);
  let extracted = extractFromPayload(payload);
  let callId = extracted.callId ? String(extracted.callId).trim() : null;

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
      hint: "Pass CallId from CallGrid (e.g. callId=[[tag:CallId]] or {{CallId}}).",
    };
  }

  if (alreadyHandled(callId)) {
    return { ok: true, status: "duplicate", callId, busyBidCount: 0 };
  }

  const state = pruneSeen(await loadState());
  if (state.seenCallIds[callId]) {
    markHandled(callId);
    return { ok: true, status: "duplicate", callId, busyBidCount: 0 };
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
  const campaignName =
    pick(tags, "CampaignName") || extracted.campaignName || null;
  const sourceName = pick(tags, "SourceName") || null;
  const failoverAttempts = pick(tags, "CallFailoverAttempts");

  state.seenCallIds[callId] = new Date().toISOString();
  await saveState(state);
  markHandled(callId);

  if (!attempts.length) {
    await appendEvent({
      type: "no_busy_bid",
      callId,
      callerId,
      finalDestination,
      campaignName,
      logItemCount: logItems.length,
      failoverAttempts: failoverAttempts ?? null,
    });
    return {
      ok: true,
      status: "no_busy_bid",
      callId,
      callerId,
      finalDestination,
      busyBidCount: 0,
      logItemCount: logItems.length,
    };
  }

  const eventPayload = {
    type: "busy_bid",
    callId,
    callerId,
    campaignName,
    sourceName,
    finalDestination,
    failoverAttempts: failoverAttempts ?? null,
    attempts,
    logItemCount: logItems.length,
  };
  await appendEvent(eventPayload);

  let slackSent = false;
  if (shouldSlack()) {
    const msg = formatSlackMessage({
      attempts,
      callerId,
      callId,
      finalDestination,
      campaignName,
      sourceName,
      failoverAttempts: failoverAttempts ?? null,
    });
    await sendSlackMessage(msg);
    slackSent = true;
  }

  console.log(
    `[callgrid-busy-bid] ${callId} busyBids=${attempts.length} final=${finalDestination || "-"}`
  );

  return {
    ok: true,
    status: "busy_bid",
    callId,
    callerId,
    finalDestination,
    busyBidCount: attempts.length,
    attempts,
    slackSent,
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
    attachHint:
      "CallGrid webhook on Call Completed — include CallId tag. GET or POST.",
  };
}

module.exports = {
  handleBusyBid,
  parseBusyBidAttempts,
  getHealthPayload,
  fetchCallDetail,
  NO_PICKUP_STATUSES,
};
