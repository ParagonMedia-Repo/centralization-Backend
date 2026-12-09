/**
 * RedTrack API proxy.
 * Base: /api/v1/redtrack
 */
const express = require("express");
const router = express.Router();
const redtrackController = require("../controllers/redtrackController");

router.get("/offers", redtrackController.getOffers);
router.get("/traffic-channels", redtrackController.getTrafficChannels);
router.post("/traffic-channels", redtrackController.createTrafficChannel);
router.post(
  "/traffic-channels/:id/verify-google",
  redtrackController.verifyGoogleTrafficChannel
);

module.exports = router;
