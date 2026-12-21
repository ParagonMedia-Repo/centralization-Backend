const callgridBusyBidService = require("../services/callgridBusyBidService");

/**
 * CallGrid pixel — detect destinations that won bid but did not pick up.
 * Always 200 so CallGrid does not retry.
 */
async function handleBusyBid(req, res) {
  try {
    const result = await callgridBusyBidService.handleBusyBid(
      req.query || {},
      req.body || {}
    );
    return res.status(200).json(result);
  } catch (err) {
    console.error("[callgrid-busy-bid] handler error:", err);
    return res.status(200).json({
      ok: true,
      status: "error",
      message: err.message || "Server error",
      busyBidCount: 0,
    });
  }
}

async function health(_req, res) {
  return res.status(200).json(callgridBusyBidService.getHealthPayload());
}

/**
 * Dev/ops: re-run detection for a known CallGrid call id (no CallGrid pixel needed).
 * GET /api/v1/callgrid-busy-bid/replay?callId=...
 */
async function replay(req, res) {
  try {
    const callId = String(req.query?.callId || req.body?.callId || "").trim();
    if (!callId) {
      return res.status(400).json({ ok: false, error: "callId is required" });
    }
    const result = await callgridBusyBidService.handleBusyBid(
      {},
      { callId, _replay: true }
    );
    return res.status(200).json(result);
  } catch (err) {
    console.error("[callgrid-busy-bid] replay error:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
}

module.exports = {
  handleBusyBid,
  health,
  replay,
};
