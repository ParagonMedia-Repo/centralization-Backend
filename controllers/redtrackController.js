const redtrackService = require("../services/redtrackService");
const { parseIsMcc } = require("../config/redtrackGgChannel");

function enrichChannel(source) {
  return {
    ...source,
    platform: redtrackService.getTrafficChannelPlatform(source.title),
  };
}

/**
 * GET /api/v1/redtrack/traffic-channels
 * Query: grouped=true — bucket by GG (google) / FB (facebook) / other
 */
exports.getTrafficChannels = async (req, res) => {
  try {
    if (!process.env.REDTRACK_API_KEY) {
      return res.status(503).json({
        ok: false,
        error: "REDTRACK_API_KEY is not configured",
      });
    }

    const grouped = ["1", "true", "yes"].includes(
      String(req.query?.grouped ?? "").trim().toLowerCase()
    );

    if (grouped) {
      const result = await redtrackService.getGroupedTrafficChannels();
      return res.status(200).json({
        ok: true,
        grouped: true,
        counts: result.counts,
        google: result.google.map(enrichChannel),
        facebook: result.facebook.map(enrichChannel),
        other: result.other.map(enrichChannel),
      });
    }

    const sources = await redtrackService.getAllTrafficSources();
    const channels = sources.map(enrichChannel);

    return res.status(200).json({
      ok: true,
      count: channels.length,
      channels,
    });
  } catch (err) {
    const upstreamStatus = err.response?.status;
    const upstreamError =
      err.response?.data?.error ||
      err.response?.data?.message ||
      err.message;

    console.error("RedTrack getTrafficChannels error:", {
      message: err.message,
      upstreamStatus,
      upstreamError,
      path: "/sources",
    });

    // RedTrack often returns 500 when api_key is invalid/expired (not 401).
    if (upstreamStatus === 500) {
      return res.status(502).json({
        ok: false,
        error: "RedTrack API returned an error",
        upstream: "redtrack",
        upstreamStatus,
        upstreamError,
        hint:
          "Verify REDTRACK_API_KEY in .env matches RedTrack → Tools → Integrations → General. Run: node scripts/test-redtrack-key.js",
      });
    }

    const status = upstreamStatus || 500;
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      ok: false,
      error: upstreamError,
      upstream: upstreamStatus ? "redtrack" : undefined,
      upstreamStatus,
    });
  }
};

/**
 * GET /api/v1/redtrack/offers
 * Lists RedTrack offers for the campaign create dropdown.
 */
exports.getOffers = async (req, res) => {
  try {
    if (!process.env.REDTRACK_API_KEY) {
      return res.status(503).json({
        ok: false,
        error: "REDTRACK_API_KEY is not configured",
      });
    }
    const offers = await redtrackService.listOffers();
    return res.status(200).json({ ok: true, count: offers.length, offers });
  } catch (err) {
    const upstreamStatus = err.response?.status;
    const upstreamError =
      err.response?.data?.error ||
      err.response?.data?.message ||
      err.message;
    console.error("RedTrack getOffers error:", {
      message: err.message,
      upstreamStatus,
      upstreamError,
    });
    return res
      .status(upstreamStatus && upstreamStatus >= 400 ? upstreamStatus : 500)
      .json({
        ok: false,
        error: upstreamError,
        upstream: upstreamStatus ? "redtrack" : undefined,
        upstreamStatus,
      });
  }
};

/**
 * POST /api/v1/redtrack/traffic-channels/:id/verify-google
 * Body (optional): { adsAccountId?, mccAccountId?, isMcc?, offerId?, offerName?, initials? }
 * Confirms RedTrack Google OAuth connection after buyer signs in in RT UI.
 * When connected, auto-creates campaign and returns campaignId for MBs.
 */
exports.verifyGoogleTrafficChannel = async (req, res) => {
  try {
    if (!process.env.REDTRACK_API_KEY) {
      return res.status(503).json({
        ok: false,
        error: "REDTRACK_API_KEY is not configured",
      });
    }

    const sourceId = String(req.params?.id || "").trim();
    const body =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? req.body
        : {};

    const result = await redtrackService.verifyGoogleTrafficChannelConnect(
      sourceId,
      {
        adsAccountId: body.adsAccountId || body.adsId,
        mccAccountId: body.mccAccountId || body.mccId,
        isMcc: parseIsMcc(body.isMcc ?? body.mcc),
        createCampaign: body.createCampaign,
        offerId: body.offerId,
        offerName: body.offerName,
        initials: body.initials,
      }
    );

    return res.status(200).json(result);
  } catch (err) {
    if (err.statusCode === 400 || err.statusCode === 404) {
      return res.status(err.statusCode).json({
        ok: false,
        error: err.code || "verify_failed",
        message: err.message,
      });
    }

    const upstreamStatus = err.response?.status;
    const upstreamError =
      err.response?.data?.error ||
      err.response?.data?.message ||
      err.message;

    console.error("RedTrack verifyGoogleTrafficChannel error:", {
      message: err.message,
      upstreamStatus,
      upstreamError,
      sourceId: req.params?.id,
    });

    return res
      .status(upstreamStatus && upstreamStatus >= 400 ? upstreamStatus : 500)
      .json({
        ok: false,
        error: upstreamError,
        upstream: upstreamStatus ? "redtrack" : undefined,
        upstreamStatus,
      });
  }
};

/**
 * POST /api/v1/redtrack/traffic-channels
 * Body: { title: string, isMcc: boolean, platform?: "google" }
 * Google only for v1. Creates RT source with GG defaults + subs template.
 */
exports.createTrafficChannel = async (req, res) => {
  try {
    if (!process.env.REDTRACK_API_KEY) {
      return res.status(503).json({
        ok: false,
        error: "REDTRACK_API_KEY is not configured",
      });
    }

    const body =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? req.body
        : {};
    const platform = String(body.platform || "google")
      .trim()
      .toLowerCase();

    if (platform === "facebook" || platform === "fb") {
      return res.status(501).json({
        ok: false,
        error: "facebook_not_supported_yet",
        message:
          "Facebook traffic channel create is deferred (multiple Meta profiles).",
      });
    }
    if (platform && platform !== "google" && platform !== "gg") {
      return res.status(400).json({
        ok: false,
        error: "unsupported_platform",
        message: 'Only platform "google" is supported right now.',
      });
    }

    const result = await redtrackService.createGoogleTrafficChannel({
      title: body.title || body.channelName || body.name,
      isMcc: parseIsMcc(body.isMcc ?? body.mcc),
    });

    return res.status(201).json(result);
  } catch (err) {
    if (err.code === "invalid_channel_name" || err.statusCode === 400) {
      return res.status(400).json({
        ok: false,
        error: err.code || "invalid_channel_name",
        message: err.message,
      });
    }

    const upstreamStatus = err.response?.status;
    const upstreamError =
      err.response?.data?.error ||
      err.response?.data?.message ||
      err.message;

    console.error("RedTrack createTrafficChannel error:", {
      message: err.message,
      upstreamStatus,
      upstreamError,
      path: "/sources",
    });

    return res.status(upstreamStatus && upstreamStatus >= 400 ? upstreamStatus : 500).json({
      ok: false,
      error: upstreamError,
      upstream: upstreamStatus ? "redtrack" : undefined,
      upstreamStatus,
    });
  }
};
