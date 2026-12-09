const callgridNumberCleanupService = require("./callgridNumberCleanupService");

let schedulerTimer = null;
let runInProgress = false;
let lastRunDateKey = "";

function getEasternClock() {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(new Date());
  const out = {};
  for (const p of parts) {
    if (p.type !== "literal") out[p.type] = p.value;
  }
  return {
    hour: out.hour,
    minute: out.minute,
    dateKey: `${out.year}-${out.month}-${out.day}`,
  };
}

function isSchedulerEnabled() {
  const raw = process.env.CALLGRID_NUMBER_CLEANUP_ENABLED;
  if (raw == null || String(raw).trim() === "") return true;
  return ["1", "true", "yes", "on"].includes(String(raw).trim().toLowerCase());
}

async function runScheduledCleanup() {
  if (runInProgress) return;
  runInProgress = true;
  try {
    // Dry-run and live both post plan Slack; live deletes also hit health Slack.
    const result = await callgridNumberCleanupService.runCleanup({
      trigger: "scheduler_1am_et",
      notifySlack: true,
    });
    console.log("CallGrid number cleanup scheduler finished", {
      success: result.success,
      dryRun: result.dryRun,
      candidateCount: result.candidateCount || 0,
      deleted: result.deleted?.length || 0,
      failed: result.failed?.length || 0,
      slackSent: result.slackSent,
      error: result.error || null,
    });
  } catch (error) {
    console.error(
      "CallGrid number cleanup scheduler failed:",
      error?.message || error
    );
  } finally {
    runInProgress = false;
  }
}

function startCallgridNumberCleanupScheduler() {
  if (schedulerTimer) return;
  if (!isSchedulerEnabled()) {
    console.log(
      "CallGrid number cleanup scheduler disabled (CALLGRID_NUMBER_CLEANUP_ENABLED=false)"
    );
    return;
  }

  schedulerTimer = setInterval(async () => {
    const nowEt = getEasternClock();
    // 1:00 AM America/New_York — before CallGrid accounting at 1:30
    const shouldRun = nowEt.hour === "01" && nowEt.minute === "00";
    if (!shouldRun) return;
    if (lastRunDateKey === nowEt.dateKey) return;
    lastRunDateKey = nowEt.dateKey;
    await runScheduledCleanup();
  }, 60000);

  const dry =
    process.env.CALLGRID_NUMBER_CLEANUP_DRY_RUN == null ||
    ["1", "true", "yes", "on"].includes(
      String(process.env.CALLGRID_NUMBER_CLEANUP_DRY_RUN).trim().toLowerCase()
    );
  console.log(
    `CallGrid number cleanup scheduler started (daily 1:00 AM America/New_York, dryRun=${dry})`
  );
}

function stopCallgridNumberCleanupScheduler() {
  if (!schedulerTimer) return;
  clearInterval(schedulerTimer);
  schedulerTimer = null;
}

module.exports = {
  startCallgridNumberCleanupScheduler,
  stopCallgridNumberCleanupScheduler,
  runScheduledCleanup,
};
