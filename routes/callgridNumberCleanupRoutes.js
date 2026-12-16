/**
 * CallGrid CTV number cleanup (live deletes; dry-run via env).
 * Base: /api/v1/callgrid-number-cleanup
 */
const express = require("express");
const router = express.Router();
const callgridNumberCleanupController = require("../controllers/callgridNumberCleanupController");

router.get("/plan", callgridNumberCleanupController.getPlan);
router.post("/run", callgridNumberCleanupController.runCleanup);

module.exports = router;
