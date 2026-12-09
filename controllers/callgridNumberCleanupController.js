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
 * Runs dry-run cleanup and Slack-notifies when candidates exist.
 * Body/query: notifySlack=0 to skip Slack.
 */
exports.runCleanup = async (req, res) => {
  try {
    // Slack is opt-in while validating the 7-day idle filter (?notifySlack=1 to enable).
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
      dryRun: true,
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
