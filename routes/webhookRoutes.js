const express = require("express");
const googleConversionController = require("../controllers/googleConversionController");
const dynamicRingTreeTargetController = require("../controllers/dynamicRingTreeTargetController");
const ringbaFakeTargetPingController = require("../controllers/ringbaFakeTargetPingController");
const callgridRingTreeTargetController = require("../controllers/callgridRingTreeTargetController");
const callgridTagAuditController = require("../controllers/callgridTagAuditController");
const callgridGtgBlockController = require("../controllers/callgridGtgBlockController");
const callgridBusyBidController = require("../controllers/callgridBusyBidController");
const redtrackHealthController = require("../controllers/redtrackHealthController");

const router = express.Router();

router.post(
  "/ringba/google-conversion",
  googleConversionController.handleRingbaGoogleConversion
);

router.get(
  "/ringba/google-conversion",
  googleConversionController.handleRedTrackGoogleConversion
);

router.get("/ringba/tier-rpc", dynamicRingTreeTargetController.handleTierRpcPixel);
router.post("/ringba/tier-rpc", dynamicRingTreeTargetController.handleTierRpcPixel);

// Separate pixels per campaign (path locks vertical; body does not need vertical)
router.get(
  "/ringba/tier-rpc/:vertical",
  dynamicRingTreeTargetController.handleTierRpcPixelForVertical
);
router.post(
  "/ringba/tier-rpc/:vertical",
  dynamicRingTreeTargetController.handleTierRpcPixelForVertical
);

router.get(
  "/ringba/fake-target-ping",
  ringbaFakeTargetPingController.handleFakeTargetPing
);
router.post(
  "/ringba/fake-target-ping",
  ringbaFakeTargetPingController.handleFakeTargetPing
);

router.get("/callgrid/tier-rpc/billable", callgridRingTreeTargetController.handleWebhookBillable);
router.post("/callgrid/tier-rpc/billable", callgridRingTreeTargetController.handleWebhookBillable);
router.get(
  "/callgrid/tier-rpc/medicare/billable",
  callgridRingTreeTargetController.handleWebhookBillable
);
router.post(
  "/callgrid/tier-rpc/medicare/billable",
  callgridRingTreeTargetController.handleWebhookBillable
);
router.get(
  "/callgrid/tier-rpc/fe/billable",
  callgridRingTreeTargetController.handleWebhookBillable
);
router.post(
  "/callgrid/tier-rpc/fe/billable",
  callgridRingTreeTargetController.handleWebhookBillable
);

router.get("/callgrid/tier-rpc", callgridRingTreeTargetController.handleWebhook);
router.post("/callgrid/tier-rpc", callgridRingTreeTargetController.handleWebhook);
router.get("/callgrid/tier-rpc/medicare", callgridRingTreeTargetController.handleWebhook);
router.post("/callgrid/tier-rpc/medicare", callgridRingTreeTargetController.handleWebhook);
router.get("/callgrid/tier-rpc/fe", callgridRingTreeTargetController.handleWebhook);
router.post("/callgrid/tier-rpc/fe", callgridRingTreeTargetController.handleWebhook);

// CallGrid tag completeness pixel — Slack when angle/channel/qualified/adaccount/key missing
router.post("/callgrid/tag-audit", callgridTagAuditController.handleTagAudit);
router.get("/callgrid/tag-audit", callgridTagAuditController.handleTagAudit);

// CallGrid number block — every hit with callerid posts /api/blocked
router.post("/callgrid/gtg-block", callgridGtgBlockController.handleGtgBlock);
router.get("/callgrid/gtg-block", callgridGtgBlockController.handleGtgBlock);

// CallGrid busy-bid — destinations that won bid then busy/no-answer (parses call timeline)
router.post("/callgrid/busy-bid", callgridBusyBidController.handleBusyBid);
router.get("/callgrid/busy-bid", callgridBusyBidController.handleBusyBid);

// RedTrack Health Center → same Slack channel as Google conversion errors
router.post("/redtrack/health", redtrackHealthController.handleHealthWebhook);
router.get("/redtrack/health", redtrackHealthController.handleHealthWebhook);

module.exports = router;

