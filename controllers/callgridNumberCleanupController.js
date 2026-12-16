const callgridNumberCleanupService = require("../services/callgridNumberCleanupService");

/**
 * GET /api/v1/callgrid-number-cleanup/plan
 * Dry-run plan only (no Slack).
 */
exports.getPlan = async (_req, res) => {
  try {
    const plan = await callgridNumberCleanupService.buildCleanupPlan();
    if (!plan.success) {
      return res.status(500).json(plan);
    }
    return res.status(200).json(plan);
  } catch (err) {
    console.error("CallGrid number cleanup getPlan error:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to build CallGrid number cleanup plan.",
    });
  }
};

/**
 * POST /api/v1/callgrid-number-cleanup/run
 * Uses CALLGRID_NUMBER_CLEANUP_DRY_RUN (default false = live). Slack when notifySlack=1.
 */
exports.runCleanup = async (req, res) => {
  try {
    const notifyRaw =
      (typeof req.query?.notifySlack === "string"
        ? req.query.notifySlack
        : "") ||
      (typeof req.body?.notifySlack === "string" ? req.body.notifySlack : "");
    const notifySlack = ["1", "true", "yes"].includes(
      String(notifyRaw || "").trim().toLowerCase()
    );

    const result = await callgridNumberCleanupService.runCleanup({
      trigger: "manual_endpoint",
      notifySlack,
    });

    if (!result.success) {
      return res.status(500).json(result);
    }
    return res.status(200).json(result);
  } catch (err) {
    console.error("CallGrid number cleanup runCleanup error:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to run CallGrid number cleanup.",
    });
  }
};
