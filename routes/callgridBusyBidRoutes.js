/**
 * CallGrid busy-bid ops routes.
 * Base: /api/v1/callgrid-busy-bid
 * Pixel lives under /webhooks/callgrid/busy-bid
 */
const express = require("express");
const router = express.Router();
const callgridBusyBidController = require("../controllers/callgridBusyBidController");

router.get("/health", callgridBusyBidController.health);
router.get("/replay", callgridBusyBidController.replay);
router.post("/replay", callgridBusyBidController.replay);

module.exports = router;
