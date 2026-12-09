/**
 * Replay Google conversions that timed out or dropped on the network.
 * Runs at 1:00 America/New_York, then the queue is cleared.
 */
const googleConversionService = require("./googleConversionService");

const TIMEZONE = "America/New_York";
const HOUR = "01";

let schedulerTimer = null;
let runInProgress = false;
let lastRunDateKey = "";

function getEasternClock() {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: TIMEZONE,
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
  const hour = out.hour === "24" ? "00" : out.hour;
  return {
    hour,
    minute: out.minute,
    dateKey: `${out.year}-${out.month}-${out.day}`,
  };
}

async function runScheduledConversionRetry() {
  if (runInProgress) return;
  runInProgress = true;
  try {
    const result = await googleConversionService.replayQueuedGoogleConversions();
    console.log("[google-conversion] scheduler: 1am Eastern retry finished", result);
  } catch (error) {
    console.error("[google-conversion] scheduler retry failed:", error.message);
  } finally {
    runInProgress = false;
  }
}

function startGoogleConversionRetryScheduler() {
  if (schedulerTimer) return;

  schedulerTimer = setInterval(async () => {
    const now = getEasternClock();
    if (now.hour !== HOUR || now.minute !== "00") return;
    if (lastRunDateKey === now.dateKey) return;
    lastRunDateKey = now.dateKey;
    await runScheduledConversionRetry();
  }, 60000);

  console.log(
    `[google-conversion] retry scheduler started (daily ${HOUR}:00 ${TIMEZONE})`
  );
}

function stopGoogleConversionRetryScheduler() {
  if (!schedulerTimer) return;
  clearInterval(schedulerTimer);
  schedulerTimer = null;
}

module.exports = {
  startGoogleConversionRetryScheduler,
  stopGoogleConversionRetryScheduler,
};
