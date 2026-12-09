function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = parseInt(String(raw).trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const REDTRACK_CONFIG = {
  API_KEY: (process.env.REDTRACK_API_KEY || "").trim(),
  API_URL: process.env.REDTRACK_API_URL || "https://api.redtrack.io",
  DEDICATED_DOMAIN: (process.env.REDTRACK_DEDICATED_DOMAIN || "").trim(),
  /** How often to re-check public DNS for trk CNAME (ms). */
  DNS_POLL_MS: intEnv("REDTRACK_DNS_POLL_MS", 5000),
  /** Max time to wait for trk CNAME to point at dedicated host (ms). */
  DNS_MAX_WAIT_MS: intEnv("REDTRACK_DNS_MAX_WAIT_MS", 120000),
  /** Registration attempts (includes CNAME-verify 400s from RedTrack). */
  REGISTER_MAX_RETRIES: intEnv("REDTRACK_REGISTER_MAX_RETRIES", 8),
};

module.exports = REDTRACK_CONFIG;
