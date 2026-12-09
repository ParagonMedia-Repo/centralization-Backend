/**
 * Default RedTrack campaign recipe for portal GG channel finalize.
 * Gold example: JM - GG - Paragon - [JM - PGNM - Test 1] (926-665-3384)
 *   campaign id 6b1952a15378d5e7cd54af1c · offer CCW · redirect_type 2
 */
const GG_CAMPAIGN_DEFAULTS = {
  costModel: "CPC",
  cpc: 0,
  /** 2 = meta refresh (matches JM Test 1 gold campaign) */
  redirectType: 2,
  status: 1,
  domainId: "",
  defaultOfferId: "6a70e31a406ffd42c56b7662",
  defaultOfferName: "CCW",
  defaultTag: "Paragon",
  eliteTag: "Elite",
};

/**
 * MB initials for campaign name — simple pull from the channel title string:
 * prefer first 2 letters inside `[bracket tag]` (e.g. [JM - PGNM - Test 1] → JM),
 * else first 2 letters of the whole title. Login-initials can replace this later.
 * @param {string} channelTitle
 */
function deriveCampaignInitials(channelTitle) {
  const title = String(channelTitle || "");
  const bracket = title.match(/\[([^\]]*)\]/);
  const fromBracket = ((bracket && bracket[1]) || "").match(/[A-Za-z]/g) || [];
  if (fromBracket.length >= 2) {
    return fromBracket.slice(0, 2).join("").toUpperCase();
  }
  const letters = title.match(/[A-Za-z]/g) || [];
  return (letters.slice(0, 2).join("") || "XX").toUpperCase();
}

/**
 * Campaign title = `{INITIAL} - {TRAFFIC CHANNEL}`
 * Example: JM sample used login initials; for now INITIAL = first 2 letters of channel title.
 * @param {string} channelTitle
 * @param {{ initials?: string }} [options]
 */
function buildGoogleCampaignTitle(channelTitle, options = {}) {
  const title = String(channelTitle || "").trim() || "Untitled";
  const initials = String(options.initials || deriveCampaignInitials(title))
    .trim()
    .toUpperCase()
    .slice(0, 8);
  const prefix = `${initials} - `;
  if (title.startsWith(prefix)) return title;
  // Avoid "GG - GG - …" double-prefix only when title already starts with same initials pattern
  if (new RegExp(`^${initials}\\s*-\\s*`, "i").test(title)) return title;
  return `${prefix}${title}`;
}

/**
 * Tag is always Paragon, unless channel title contains ELITE → Elite.
 * @param {string} channelTitle
 */
function inferCampaignTagFromChannelTitle(channelTitle) {
  if (/elite/i.test(String(channelTitle || ""))) {
    return GG_CAMPAIGN_DEFAULTS.eliteTag;
  }
  return GG_CAMPAIGN_DEFAULTS.defaultTag;
}

module.exports = {
  GG_CAMPAIGN_DEFAULTS,
  deriveCampaignInitials,
  buildGoogleCampaignTitle,
  inferCampaignTagFromChannelTitle,
};
