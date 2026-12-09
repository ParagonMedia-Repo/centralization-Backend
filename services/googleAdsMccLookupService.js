const axios = require("axios");

const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_ADS_API_VERSION = (process.env.GOOGLE_ADS_API_VERSION || "v25").trim();
const GOOGLE_ADS_API_BASE = `https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}`;

const DEFAULT_PARAGON_LOGIN_CUSTOMER_ID = "4316986825";
const DEFAULT_MCC1_LOGIN_CUSTOMER_ID = "9126998560";

function envTrim(name, fallback = "") {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === "") return fallback;
  return String(raw).trim();
}

function digitsOnly(value) {
  return String(value || "").replace(/\D/g, "");
}

function formatAdsCustomerId(value) {
  const digits = digitsOnly(value);
  if (digits.length !== 10) return digits || null;
  return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
}

/**
 * Same pack split as conversion uploads / parent-lookup probe:
 * non-MCC → Paragon GOOGLE_ADS_*; MCC → GOOGLE_ADS_MCC1_* (client may fall back).
 */
function resolveLookupAccountPack(isMcc = false) {
  if (isMcc) {
    const clientId =
      envTrim("GOOGLE_ADS_MCC1_CLIENT_ID") || envTrim("GOOGLE_ADS_CLIENT_ID");
    const clientSecret =
      envTrim("GOOGLE_ADS_MCC1_CLIENT_SECRET") ||
      envTrim("GOOGLE_ADS_CLIENT_SECRET");
    const developerToken =
      envTrim("GOOGLE_ADS_MCC1_DEVELOPER_TOKEN") ||
      envTrim("GOOGLE_ADS_DEVELOPER_TOKEN");
    const refreshToken = envTrim("GOOGLE_ADS_MCC1_REFRESH_TOKEN");
    const loginCustomerId = digitsOnly(
      envTrim("GOOGLE_ADS_MCC1_LOGIN_CUSTOMER_ID", DEFAULT_MCC1_LOGIN_CUSTOMER_ID) ||
        DEFAULT_MCC1_LOGIN_CUSTOMER_ID
    );

    if (!clientId || !clientSecret || !developerToken || !refreshToken) {
      const error = new Error(
        "Missing MCC1 Google Ads env vars for parent MCC lookup."
      );
      error.code = "mcc1_config_missing";
      throw error;
    }

    return {
      accountKey: "mcc1",
      clientId,
      clientSecret,
      developerToken,
      refreshToken,
      loginCustomerIds: [...new Set([loginCustomerId, DEFAULT_MCC1_LOGIN_CUSTOMER_ID])],
    };
  }

  const clientId = envTrim("GOOGLE_ADS_CLIENT_ID");
  const clientSecret = envTrim("GOOGLE_ADS_CLIENT_SECRET");
  const developerToken = envTrim("GOOGLE_ADS_DEVELOPER_TOKEN");
  const refreshToken = envTrim("GOOGLE_ADS_REFRESH_TOKEN");
  const loginCustomerId = digitsOnly(
    envTrim("GOOGLE_ADS_LOGIN_CUSTOMER_ID", DEFAULT_PARAGON_LOGIN_CUSTOMER_ID) ||
      DEFAULT_PARAGON_LOGIN_CUSTOMER_ID
  );

  if (!clientId || !clientSecret || !developerToken || !refreshToken) {
    const error = new Error(
      "Missing Google Ads env vars for parent MCC lookup."
    );
    error.code = "google_ads_config_missing";
    throw error;
  }

  return {
    accountKey: "default",
    clientId,
    clientSecret,
    developerToken,
    refreshToken,
    loginCustomerIds: [
      ...new Set([loginCustomerId, DEFAULT_PARAGON_LOGIN_CUSTOMER_ID]),
    ],
  };
}

async function getAccessToken(pack) {
  const response = await axios.post(
    GOOGLE_OAUTH_TOKEN_URL,
    new URLSearchParams({
      client_id: pack.clientId,
      client_secret: pack.clientSecret,
      refresh_token: pack.refreshToken,
      grant_type: "refresh_token",
    }).toString(),
    {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      timeout: 20000,
    }
  );
  const token = response.data?.access_token;
  if (!token) throw new Error("Failed to obtain Google OAuth access token.");
  return token;
}

async function searchStream(accessToken, pack, customerId, loginCustomerId, query) {
  const url = `${GOOGLE_ADS_API_BASE}/customers/${customerId}/googleAds:searchStream`;
  const response = await axios.post(
    url,
    { query },
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "developer-token": pack.developerToken,
        "login-customer-id": String(loginCustomerId),
        "Content-Type": "application/json",
      },
      validateStatus: () => true,
      timeout: 30000,
    }
  );

  const rows = [];
  if (Array.isArray(response.data)) {
    for (const batch of response.data) {
      for (const row of batch.results || []) rows.push(row);
    }
  }

  return { status: response.status, rows, data: response.data };
}

function managerIdFromResourceName(resourceName) {
  const match = String(resourceName || "").match(/customers\/(\d+)/);
  return match ? match[1] : digitsOnly(resourceName);
}

/**
 * Resolve immediate parent MCC for a leaf Ads account.
 * Prefers customer_manager_link; falls back to level-1 client under login root.
 *
 * @param {{ adsAccountId: string, isMcc?: boolean }} input
 */
async function lookupParentMccAccount(input = {}) {
  const adsAccountId = digitsOnly(input.adsAccountId);
  if (!adsAccountId) {
    return {
      ok: false,
      error: "adsAccountId is required",
      adsAccountId: null,
      mccAccountId: null,
    };
  }

  let pack;
  try {
    pack = resolveLookupAccountPack(Boolean(input.isMcc));
  } catch (error) {
    return {
      ok: false,
      error: error.message,
      code: error.code || null,
      adsAccountId,
      adsAccountDisplay: formatAdsCustomerId(adsAccountId),
      mccAccountId: null,
      accountKey: input.isMcc ? "mcc1" : "default",
    };
  }

  let accessToken;
  try {
    accessToken = await getAccessToken(pack);
  } catch (error) {
    return {
      ok: false,
      error: error.response?.data?.error_description || error.message,
      code: error.response?.data?.error || error.code || "token_error",
      accountKey: pack.accountKey,
      adsAccountId,
      adsAccountDisplay: formatAdsCustomerId(adsAccountId),
      mccAccountId: null,
    };
  }

  const attempts = [];

  for (const loginCustomerId of pack.loginCustomerIds) {
    const managerLink = await searchStream(
      accessToken,
      pack,
      adsAccountId,
      loginCustomerId,
      "SELECT customer_manager_link.manager_customer, customer_manager_link.status FROM customer_manager_link"
    );
    attempts.push({
      method: "customer_manager_link",
      loginCustomerId,
      status: managerLink.status,
      rowCount: managerLink.rows.length,
    });

    if (managerLink.status === 200 && managerLink.rows.length) {
      const active = managerLink.rows.find(
        (row) =>
          String(row.customerManagerLink?.status || "").toUpperCase() === "ACTIVE"
      );
      const chosen = active || managerLink.rows[0];
      const mccAccountId = managerIdFromResourceName(
        chosen?.customerManagerLink?.managerCustomer
      );
      if (mccAccountId) {
        return {
          ok: true,
          method: "customer_manager_link",
          accountKey: pack.accountKey,
          loginCustomerId,
          adsAccountId,
          adsAccountDisplay: formatAdsCustomerId(adsAccountId),
          mccAccountId,
          mccAccountDisplay: formatAdsCustomerId(mccAccountId),
          attempts,
        };
      }
    }

    const clientHit = await searchStream(
      accessToken,
      pack,
      loginCustomerId,
      loginCustomerId,
      `SELECT customer_client.id, customer_client.level, customer_client.manager, customer_client.descriptive_name, customer_client.status FROM customer_client WHERE customer_client.id = ${adsAccountId}`
    );
    attempts.push({
      method: "customer_client_by_id",
      loginCustomerId,
      status: clientHit.status,
      rowCount: clientHit.rows.length,
    });

    if (clientHit.status === 200 && clientHit.rows.length) {
      const cc = clientHit.rows[0].customerClient || {};
      const level = Number(cc.level || 0);
      if (level === 1) {
        return {
          ok: true,
          method: "level_1_login_root",
          accountKey: pack.accountKey,
          loginCustomerId,
          adsAccountId,
          adsAccountDisplay: formatAdsCustomerId(adsAccountId),
          mccAccountId: loginCustomerId,
          mccAccountDisplay: formatAdsCustomerId(loginCustomerId),
          clientName: cc.descriptiveName || null,
          attempts,
        };
      }

      // Deeper leaf under this login — parent is still the login MCC for RT field purposes.
      return {
        ok: true,
        method: "login_root_fallback",
        accountKey: pack.accountKey,
        loginCustomerId,
        adsAccountId,
        adsAccountDisplay: formatAdsCustomerId(adsAccountId),
        mccAccountId: loginCustomerId,
        mccAccountDisplay: formatAdsCustomerId(loginCustomerId),
        clientName: cc.descriptiveName || null,
        clientLevel: level,
        attempts,
      };
    }
  }

  return {
    ok: false,
    error: "Parent MCC not found under configured Google Ads login roots.",
    accountKey: pack.accountKey,
    adsAccountId,
    adsAccountDisplay: formatAdsCustomerId(adsAccountId),
    mccAccountId: null,
    attempts,
  };
}

module.exports = {
  formatAdsCustomerId,
  resolveLookupAccountPack,
  lookupParentMccAccount,
};
