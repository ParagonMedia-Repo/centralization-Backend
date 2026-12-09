/**
 * Google (GG / GG 2) traffic channel create defaults for the portal.
 * FB is out of scope for v1.
 */
const { GG_TRAFFIC_CHANNEL_SUBS } = require("./redtrackGgSubsTemplate");

/** RedTrack "Google Ads (No-redirect tracking)" preset — alias google, ref {gclid}. */
const GOOGLE_SOURCE_PRESET_ID = "5f631fd2a49037000154d075";

const GG_CHANNEL_DEFAULTS = {
  alias: "google",
  type: "i",
  presetId: GOOGLE_SOURCE_PRESET_ID,
  currency: "USD",
  /** UI: Ad level */
  costLevel: "ad",
  /** UI: 5 minutes — not always exposed on source create; documented for FE. */
  costUpdateFrequencyMinutes: 5,
  refId: "{gclid}",
  status: "active",
};

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function parseIsMcc(value) {
  if (typeof value === "boolean") return value;
  const s = String(value ?? "")
    .trim()
    .toLowerCase();
  return ["1", "true", "yes", "mcc", "mcc1"].includes(s);
}

/**
 * Parse portal channel name.
 * Non-MCC: `GG - Paragon - [JH - PGNM - MEDI 8] - (405-553-6254)`
 * MCC:     `GG 2 - Paragon - [NS - CCW 1] - (388-500-7144)`
 *
 * @param {string} rawTitle
 * @param {{ isMcc?: boolean }} [options]
 */
function parseGoogleTrafficChannelName(rawTitle, options = {}) {
  const isMcc = parseIsMcc(options.isMcc);
  const title = String(rawTitle || "")
    .trim()
    .replace(/\s+/g, " ");

  if (!title) {
    return { ok: false, error: "Channel name is required." };
  }

  const acctMatch = title.match(/\(([^)]+)\)\s*$/);
  if (!acctMatch) {
    return {
      ok: false,
      error:
        'Channel name must end with a Google Ads Account ID in parentheses, e.g. "(405-553-6254)".',
    };
  }

  const adsAccountDisplay = acctMatch[1].trim();
  const adsAccountId = adsAccountDisplay.replace(/\D/g, "");
  if (adsAccountId.length < 6) {
    return {
      ok: false,
      error: "Google Ads Account ID in parentheses looks invalid.",
    };
  }

  const isGg2 = /^GG\s*2\s*-/i.test(title);
  const isGg = /^GG\s*-/i.test(title) && !isGg2;

  if (isMcc && !isGg2) {
    return {
      ok: false,
      error: 'MCC channels must start with "GG 2 -".',
    };
  }
  if (!isMcc && !isGg) {
    return {
      ok: false,
      error: 'Non-MCC Google channels must start with "GG -" (not "GG 2 -").',
    };
  }
  if (!isGg && !isGg2) {
    return {
      ok: false,
      error: 'Google channel name must start with "GG -" or "GG 2 -".',
    };
  }

  return {
    ok: true,
    title,
    isMcc,
    platform: "google",
    prefix: isGg2 ? "GG 2" : "GG",
    adsAccountId,
    adsAccountDisplay,
  };
}

function buildGoogleTrafficChannelCreatePayload(parsed) {
  return {
    title: parsed.title,
    alias: GG_CHANNEL_DEFAULTS.alias,
    type: GG_CHANNEL_DEFAULTS.type,
    preset_id: GG_CHANNEL_DEFAULTS.presetId,
    currency: GG_CHANNEL_DEFAULTS.currency,
    cost_level: GG_CHANNEL_DEFAULTS.costLevel,
    ref_id: GG_CHANNEL_DEFAULTS.refId,
    external_id: "",
    postback_url: "",
    postback_pixel: "",
    status: GG_CHANNEL_DEFAULTS.status,
    enable_direct_traffic: false,
    enable_parallel_tracking: false,
    subs: GG_TRAFFIC_CHANNEL_SUBS.map((entry) => ({ ...entry })),
  };
}

/**
 * Deep-link into RedTrack source editor (OAuth must be completed there).
 * Override with REDTRACK_APP_BASE_URL / REDTRACK_APP_SOURCE_PATH_TEMPLATE.
 */
function buildRedTrackSourceEditUrl(sourceId) {
  const id = String(sourceId || "").trim();
  if (!id) return null;
  const base = String(process.env.REDTRACK_APP_BASE_URL || "https://app.redtrack.io")
    .trim()
    .replace(/\/$/, "");
  const template = String(
    process.env.REDTRACK_APP_SOURCE_PATH_TEMPLATE || "/sources/edit/{id}"
  ).trim();
  const path = template.includes("{id}")
    ? template.replace(/\{id\}/g, encodeURIComponent(id))
    : `${template.replace(/\/$/, "")}/${encodeURIComponent(id)}`;
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * Portal copy for which Google login to use on RedTrack's Sign in with Google.
 */
function buildGoogleOauthInstructions({ isMcc, adsAccountDisplay, mccAccountDisplay } = {}) {
  const googleAccountHint = isMcc
    ? "Use the IPM / MCC Google account (GG 2)."
    : "Use the Paragon (non-MCC) Google account (GG).";
  const lines = [
    "Channel name + additional params are already saved.",
    "Open the RedTrack edit link in a new tab.",
    "Scroll to Google API integration → Sign in with Google.",
    googleAccountHint,
    "Those Ads / MCC fields stay locked until Google is connected — sign in first.",
    adsAccountDisplay
      ? `After auth, paste Google Ads Account ID: ${adsAccountDisplay}`
      : "After auth, paste the Google Ads Account ID from the channel name.",
  ];
  if (mccAccountDisplay) {
    lines.push(`Then paste Google MCC Account ID (optional): ${mccAccountDisplay}`);
  } else {
    lines.push(
      "Leave Google MCC Account ID blank unless you intentionally send conversions to an MCC."
    );
  }
  lines.push("Click Save Changes, then confirm the Active toggle is on.");
  lines.push(
    "Return here and click “I’ve connected Google” so we can confirm the link."
  );
  return {
    googleAccountHint,
    steps: lines,
    summary: lines.join(" "),
    pasteFields: {
      adsAccountDisplay: adsAccountDisplay || null,
      mccAccountDisplay: mccAccountDisplay || null,
    },
  };
}

module.exports = {
  GOOGLE_SOURCE_PRESET_ID,
  GG_CHANNEL_DEFAULTS,
  parseIsMcc,
  parseGoogleTrafficChannelName,
  buildGoogleTrafficChannelCreatePayload,
  buildRedTrackSourceEditUrl,
  buildGoogleOauthInstructions,
};
