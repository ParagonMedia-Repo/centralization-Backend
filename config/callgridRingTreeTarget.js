/**
 * CallGrid Dynamic Ring Tree — multi-campaign profiles.
 * Ringba ping trees ≈ campaign.routingGroups.plans[].groups[] (tiers).
 * Ringba targets ≈ destinations (destinationId).
 */
const path = require("path");

function envTrim(name, fallback = "") {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === "") return fallback;
  return String(raw).trim();
}

function parseProfilesJson(raw) {
  if (!raw || typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const MEDICARE_RPC_RULES = { mode: "above", tier1Above: 11, tier2Min: 8 };
const MEDICARE_HYSTERESIS = {
  promoteToTier1: 11.5,
  demoteFromTier1: 10.5,
  promoteToTier2: 8.5,
  demoteFromTier2: 7.5,
};

const FE_RPC_RULES = { mode: "min", tier1Min: 23, tier2Min: 17 };
const FE_HYSTERESIS = {
  promoteToTier1: 23,
  demoteFromTier1: 23, // T1 only when RPC >= 23; RPC < 23 demotes out of T1
  promoteToTier2: 18,
  demoteFromTier2: 16,
};

/**
 * FE Sales Pulse — reorder the whole routing group (not destinations).
 * Never above Destination Test.
 * RPC >= aboveT1Min → DT → Sales Pulse → T1 → T2 → T3
 * RPC >= aboveT2Min → DT → T1 → Sales Pulse → T2 → T3
 * RPC >= aboveT3Min → DT → T1 → T2 → Sales Pulse → T3
 * else             → DT → T1 → T2 → T3 → Sales Pulse
 * Dry-run by default until CALLGRID_RING_TREE_FE_SALES_PULSE_DRY_RUN=false.
 */
const FE_SALES_PULSE_GROUP = {
  enabled: envTrim("CALLGRID_RING_TREE_FE_SALES_PULSE_ENABLED", "true").toLowerCase() !== "false",
  groupName: envTrim("CALLGRID_RING_TREE_FE_SALES_PULSE_GROUP", "Sales Pulse"),
  destinationTestGroupName: "Destination Test",
  tier1GroupName: "FE - T1",
  tier2GroupName: "FE - T2",
  tier3GroupName: "FE - T3",
  dryRun: envTrim("CALLGRID_RING_TREE_FE_SALES_PULSE_DRY_RUN", "true").toLowerCase() !== "false",
  rpcRules: {
    /** RPC >= this → above T1 (after Destination Test) */
    aboveT1Min: Number(envTrim("CALLGRID_RING_TREE_FE_SALES_PULSE_ABOVE_T1", "23")) || 23,
    /** RPC >= this (and < aboveT1Min) → between T1 and T2 */
    aboveT2Min: Number(envTrim("CALLGRID_RING_TREE_FE_SALES_PULSE_ABOVE_T2", "20")) || 20,
    /** RPC >= this (and < aboveT2Min) → between T2 and T3 */
    aboveT3Min: Number(envTrim("CALLGRID_RING_TREE_FE_SALES_PULSE_ABOVE_T3", "16")) || 16,
  },
};

/** Default profiles — Medicare live writes; FE dry-run; ACA opt-in. */
const DEFAULT_PROFILES = {
  medicare: {
    key: "medicare",
    label: "Medicare",
    enabled: envTrim("CALLGRID_RING_TREE_MEDICARE_ENABLED", "true").toLowerCase() !== "false",
    campaignId: envTrim("CALLGRID_RING_TREE_MEDICARE_CAMPAIGN_ID", "cmrwhonxu04ak07jzvllrcf4d"),
    planId: envTrim("CALLGRID_RING_TREE_MEDICARE_PLAN_ID", "plan-1787681293268"),
    campaignName: "Medicare",
    targetNamePrefix: "Medi -",
    /**
     * Managed tiers only — Select Quote, T4, and any other groups are never
     * promotion/demotion targets. Match is trimmed (CallGrid names may trail spaces).
     */
    tierGroupNames: ["Medicare - T1", "Medicare - T2", "Medicare - T3"],
    /** false = live CallGrid PATCH moves. */
    dryRun: envTrim("CALLGRID_RING_TREE_MEDICARE_DRY_RUN", "false").toLowerCase() !== "false",
    /**
     * Same as FE: never jump more than one tier per batch.
     * Set CALLGRID_RING_TREE_MEDICARE_ONE_STEP_MOVES=false to allow multi-tier jumps.
     */
    oneStepTierMoves:
      envTrim("CALLGRID_RING_TREE_MEDICARE_ONE_STEP_MOVES", "true").toLowerCase() !== "false",
    rpcRules: MEDICARE_RPC_RULES,
    hysteresis: MEDICARE_HYSTERESIS,
  },
  fe: {
    key: "fe",
    label: "Final Expense",
    enabled: envTrim("CALLGRID_RING_TREE_FE_ENABLED", "true").toLowerCase() !== "false",
    campaignId: envTrim(
      "CALLGRID_RING_TREE_FE_CAMPAIGN_ID",
      "cmt4ixea7006s06jv02u1wn6w"
    ),
    planId: envTrim("CALLGRID_RING_TREE_FE_PLAN_ID", "plan-1784829558366"),
    campaignName: "Final Expense",
    targetNamePrefix: "FE -",
    /** Destination moves: T1/T2/T3 only. Sales Pulse uses salesPulseGroup reorder. */
    tierGroupNames: ["FE - T1", "FE - T2", "FE - T3"],
    /** Keep FE dry-run until explicitly enabled via CALLGRID_RING_TREE_FE_DRY_RUN=false. */
    dryRun: envTrim("CALLGRID_RING_TREE_FE_DRY_RUN", "false").toLowerCase() !== "false",
    /**
     * Destination moves only (not Sales Pulse): never jump more than one tier
     * per batch. T1 + RPC $9 → T2, then a fresh 15 calls before T2 → T3.
     * Set CALLGRID_RING_TREE_FE_ONE_STEP_MOVES=false to allow multi-tier jumps.
     */
    oneStepTierMoves:
      envTrim("CALLGRID_RING_TREE_FE_ONE_STEP_MOVES", "true").toLowerCase() !== "false",
    rpcRules: FE_RPC_RULES,
    hysteresis: FE_HYSTERESIS,
    salesPulseGroup: FE_SALES_PULSE_GROUP,
  },
  aca: {
    key: "aca",
    label: "ACA",
    enabled: envTrim("CALLGRID_RING_TREE_ACA_ENABLED", "false").toLowerCase() === "true",
    campaignId: envTrim("CALLGRID_RING_TREE_ACA_CAMPAIGN_ID", ""),
    planId: envTrim("CALLGRID_RING_TREE_ACA_PLAN_ID", ""),
    campaignName: "ACA",
    targetNamePrefix: "ACA -",
    dryRun: envTrim("CALLGRID_RING_TREE_ACA_DRY_RUN", "true").toLowerCase() !== "false",
    rpcRules: FE_RPC_RULES,
    hysteresis: FE_HYSTERESIS,
  },
};

const envOverrides = parseProfilesJson(process.env.CALLGRID_RING_TREE_PROFILES_JSON);

function mergeProfile(base, override) {
  if (!override || typeof override !== "object") return base;
  const merged = { ...base, ...override };
  if (override.rpcRules && typeof override.rpcRules === "object") {
    merged.rpcRules = { ...(base.rpcRules || {}), ...override.rpcRules };
  }
  if (override.hysteresis && typeof override.hysteresis === "object") {
    merged.hysteresis = { ...(base.hysteresis || {}), ...override.hysteresis };
  }
  if (override.salesPulseGroup && typeof override.salesPulseGroup === "object") {
    merged.salesPulseGroup = {
      ...(base.salesPulseGroup || {}),
      ...override.salesPulseGroup,
      rpcRules: {
        ...((base.salesPulseGroup && base.salesPulseGroup.rpcRules) || {}),
        ...(override.salesPulseGroup.rpcRules || {}),
      },
    };
  }
  return merged;
}

function getSalesPulseGroupConfig(profile) {
  const cfg = profile?.salesPulseGroup;
  if (!cfg || cfg.enabled === false) return null;
  return cfg;
}

/** Sales Pulse group-reorder dry-run (independent of FE destination-move dry-run). */
function isSalesPulseDryRun(profile) {
  const cfg = getSalesPulseGroupConfig(profile);
  if (!cfg) return true;
  if (typeof cfg.dryRun === "boolean") return cfg.dryRun;
  return true;
}

function getProfiles() {
  const out = {};
  for (const [key, base] of Object.entries(DEFAULT_PROFILES)) {
    out[key] = mergeProfile(base, envOverrides?.[key]);
  }
  return out;
}

function isProfileConfigured(profile) {
  if (!profile || !profile.enabled) return false;
  return Boolean(profile.campaignId);
}

function getEnabledProfiles() {
  return Object.values(getProfiles()).filter(isProfileConfigured);
}

function getProfile(profileKey) {
  const key = String(profileKey || "medicare").trim().toLowerCase();
  const profile = getProfiles()[key];
  if (!profile || !isProfileConfigured(profile)) return null;
  return profile;
}

function resolveProfileKeyFromCampaign(campaignId, campaignName) {
  const id = String(campaignId || "").trim();
  const name = String(campaignName || "").trim();
  for (const profile of Object.values(getProfiles())) {
    if (!profile.enabled) continue;
    if (profile.campaignId && id && profile.campaignId === id) return profile.key;
    if (profile.campaignName && name && profile.campaignName === name) return profile.key;
  }
  return null;
}

function getProfileRpcRules(profile) {
  return profile?.rpcRules || MEDICARE_RPC_RULES;
}

function getProfileHysteresis(profile) {
  return profile?.hysteresis || MEDICARE_HYSTERESIS;
}

/** Per-profile dry-run when set; otherwise global CALLGRID_RING_TREE_DRY_RUN. */
function isProfileDryRun(profile) {
  if (profile && typeof profile.dryRun === "boolean") return profile.dryRun;
  return module.exports.DRY_RUN;
}

module.exports = {
  // Evaluate RPC / tier moves after this many unique callers per destination.
  BATCH_SIZE: Math.max(
    1,
    parseInt(envTrim("CALLGRID_RING_TREE_BATCH_SIZE", "15"), 10) || 15
  ),
  MOVE_COOLDOWN_MS: Math.max(
    0,
    parseInt(envTrim("CALLGRID_RING_TREE_MOVE_COOLDOWN_MS", "1800000"), 10) || 1800000
  ),
  /**
   * After a batch hits BATCH_SIZE, wait this long before RPC/move so the
   * billable webhook can patch $0 → real revenue. Tunable via env.
   */
  BATCH_GRACE_MS: Math.max(
    0,
    parseInt(envTrim("CALLGRID_RING_TREE_BATCH_GRACE_MS", "5000"), 10) || 5000
  ),
  /**
   * In-memory campaign GET cache for evals (FE + Medicare share 2 campaign IDs).
   * Cuts CallGrid rate-limit stampede when many destinations hit batch size together.
   * 0 = disable cache.
   */
  CAMPAIGN_CACHE_MS: Math.max(
    0,
    parseInt(envTrim("CALLGRID_RING_TREE_CAMPAIGN_CACHE_MS", "60000"), 10) || 60000
  ),
  /** Global min spacing between CallGrid API calls (serialize + pace). */
  API_MIN_INTERVAL_MS: Math.max(
    0,
    parseInt(envTrim("CALLGRID_RING_TREE_API_MIN_INTERVAL_MS", "120"), 10) || 120
  ),
  /** Retries for campaign GET / move PATCH on 429/5xx (enrich uses fewer). */
  API_MAX_RETRIES: Math.max(
    0,
    parseInt(envTrim("CALLGRID_RING_TREE_API_MAX_RETRIES", "6"), 10) || 6
  ),
  API_RETRY_BASE_MS: Math.max(
    100,
    parseInt(envTrim("CALLGRID_RING_TREE_API_RETRY_BASE_MS", "1000"), 10) || 1000
  ),
  API_RETRY_MAX_MS: Math.max(
    1000,
    parseInt(envTrim("CALLGRID_RING_TREE_API_RETRY_MAX_MS", "60000"), 10) || 60000
  ),
  /** Webhook call-enrich: fewer attempts so destination_not_ready does not burn quota. */
  ENRICH_MAX_ATTEMPTS: Math.max(
    1,
    parseInt(envTrim("CALLGRID_RING_TREE_ENRICH_MAX_ATTEMPTS", "2"), 10) || 2
  ),
  ENRICH_RETRY_DELAY_MS: Math.max(
    0,
    parseInt(envTrim("CALLGRID_RING_TREE_ENRICH_RETRY_DELAY_MS", "2500"), 10) || 2500
  ),
  ENRICH_API_MAX_RETRIES: Math.max(
    0,
    parseInt(envTrim("CALLGRID_RING_TREE_ENRICH_API_MAX_RETRIES", "1"), 10) || 1
  ),
  /** After a 429, skip call-enrich for this long (moves still retry with backoff). */
  ENRICH_COOLDOWN_AFTER_429_MS: Math.max(
    0,
    parseInt(envTrim("CALLGRID_RING_TREE_ENRICH_COOLDOWN_MS", "60000"), 10) || 60000
  ),
  /** Re-attempt live moves / evals that failed on rate limit. */
  MOVE_RETRY_MAX: Math.max(
    0,
    parseInt(envTrim("CALLGRID_RING_TREE_MOVE_RETRY_MAX", "5"), 10) || 5
  ),
  MOVE_RETRY_BASE_MS: Math.max(
    1000,
    parseInt(envTrim("CALLGRID_RING_TREE_MOVE_RETRY_BASE_MS", "15000"), 10) || 15000
  ),
  MOVE_RETRY_MAX_MS: Math.max(
    5000,
    parseInt(envTrim("CALLGRID_RING_TREE_MOVE_RETRY_MAX_MS", "300000"), 10) || 300000
  ),
  DRY_RUN: envTrim("CALLGRID_RING_TREE_DRY_RUN", "true").toLowerCase() !== "false",
  STARTUP_DISCOVER:
    envTrim("CALLGRID_RING_TREE_STARTUP_DISCOVER", "true").toLowerCase() !== "false",
  /**
   * Skip demotion when a completed batch has RPC=0 and every call revenue is 0
   * (parity with Ringba SKIP_DEMOTION_ON_UNCONFIRMED_ZERO_RPC).
   */
  SKIP_DEMOTION_ON_UNCONFIRMED_ZERO_RPC:
    envTrim("CALLGRID_RING_TREE_SKIP_DEMOTION_ON_ZERO_RPC", "true").toLowerCase() !==
    "false",
  /**
   * CallGrid keeps open RPC batches until BATCH_SIZE — no daily wipe.
   * Set CALLGRID_RING_TREE_DAILY_BATCH_RESET=true only if you explicitly want Ringba-style overnight clears.
   */
  DAILY_BATCH_RESET_ENABLED:
    envTrim("CALLGRID_RING_TREE_DAILY_BATCH_RESET", "false").toLowerCase() === "true",
  DAILY_BATCH_RESET_TIMEZONE: envTrim(
    "CALLGRID_RING_TREE_DAILY_BATCH_RESET_TIMEZONE",
    "America/New_York"
  ),
  DAILY_BATCH_RESET_HOUR: Math.min(
    23,
    Math.max(
      0,
      parseInt(envTrim("CALLGRID_RING_TREE_DAILY_BATCH_RESET_HOUR", "1"), 10) || 1
    )
  ),
  WEBHOOK_SECRET: envTrim("CALLGRID_RING_TREE_WEBHOOK_SECRET"),
  SLACK_WEBHOOK_URL:
    envTrim("CALLGRID_RING_TREE_SLACK_WEBHOOK_URL") ||
    envTrim("DYNAMIC_RING_TREE_SLACK_WEBHOOK_URL") ||
    envTrim("SLACK_WEBHOOK_URL"),
  STATE_FILE: path.join(__dirname, "..", "logs", "callgrid-ring-tree-state.json"),
  EVENTS_FILE: path.join(__dirname, "..", "logs", "callgrid-ring-tree-events.jsonl"),
  API_BASE_URL: envTrim("CALLGRID_API_BASE_URL", "https://api.callgrid.com").replace(/\/$/, ""),
  getApiKey() {
    return envTrim("CALLGRID_API_KEY") || envTrim("CALLGRID_API_TOKEN");
  },
  getProfiles,
  getProfile,
  getEnabledProfiles,
  isProfileConfigured,
  resolveProfileKeyFromCampaign,
  getProfileRpcRules,
  getProfileHysteresis,
  isProfileDryRun,
  getSalesPulseGroupConfig,
  isSalesPulseDryRun,
  FE_SALES_PULSE_GROUP,
  // Legacy exports for medicare-only callers
  PROFILE_KEY: "medicare",
  CAMPAIGN_ID: DEFAULT_PROFILES.medicare.campaignId,
  PLAN_ID: DEFAULT_PROFILES.medicare.planId,
  RPC_RULES: MEDICARE_RPC_RULES,
  HYSTERESIS: MEDICARE_HYSTERESIS,
};
