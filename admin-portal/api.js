// Split out of server.js, which had grown past 2000 lines. The sections were
// already marked there; this module is one of them, moved verbatim.

const {
  PLATFORM_API_URL, PLATFORM_ADMIN_KEY, AUTH_GATEWAY_URL, PAYGATE_URL,
  KEYCLOAK_URL, KEYCLOAK_SVC_CLIENT_ID, KEYCLOAK_SVC_CLIENT_SECRET, REALM,
} = require('./config');
const { sleep } = require('./util');

// ── API Helpers ─────────────────────────────────────────────────────────────

// How long an answer may take. A service that takes a call and then says nothing
// is as good as down, and the page in front of it must not wait for it for ever.
// What is known to take longer, or must not keep a page waiting, says so itself.
const READ_MS = 15_000;
const CHANGE_MS = 120_000;
const KEYCLOAK_MS = 10_000;
/** An export or an erasure asks one application after the other. */
const EVERY_APP_MS = 300_000;

async function serviceApi(base, method, path, body, { timeoutMs = method === 'GET' ? READ_MS : CHANGE_MS } = {}) {
  // A content type only WITH a body: Fastify refuses a JSON content type on
  // an empty body with a 500, which is what every bodiless POST from here --
  // the GDPR export and erasure among them -- used to get back.
  const opts = { method, headers: { 'Authorization': `Bearer ${PLATFORM_ADMIN_KEY}` }, signal: AbortSignal.timeout(timeoutMs) };
  if (body && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${base}${path}`, opts);
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  return { ok: res.ok, status: res.status, data };
}

const platformApi = (method, path, body, options) => serviceApi(PLATFORM_API_URL, method, path, body, options);
const authGatewayApi = (method, path, body, options) => serviceApi(AUTH_GATEWAY_URL, method, path, body, options);
const paygateApi = (method, path, body, options) => serviceApi(PAYGATE_URL, method, path, body, options);

// ── Keycloak Admin Helpers ──────────────────────────────────────────────────
// `attempts: 1` is for a check in front of a page, which fails at once rather than
// after a minute.
async function getKeycloakAdminToken({ attempts = 20, timeoutMs = KEYCLOAK_MS } = {}) {
  if (!KEYCLOAK_SVC_CLIENT_ID || !KEYCLOAK_SVC_CLIENT_SECRET) {
    throw new Error('Keycloak service account not configured (set KEYCLOAK_SVC_CLIENT_ID / KEYCLOAK_SVC_CLIENT_SECRET)');
  }
  // The service account is provisioned by the auth-gateway at startup; retry a few
  // times in case it isn't ready yet on a fresh boot.
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const tokenRes = await fetch(`${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: KEYCLOAK_SVC_CLIENT_ID,
          client_secret: KEYCLOAK_SVC_CLIENT_SECRET,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const tokenData = await tokenRes.json();
      if (tokenData.access_token) return tokenData.access_token;
      lastErr = new Error(tokenData.error_description || tokenData.error || 'no access_token');
    } catch (e) { lastErr = e; }
    if (attempt < attempts) await sleep(3000);
  }
  throw new Error('Failed to get Keycloak service-account token: ' + (lastErr && lastErr.message));
}

async function keycloakIdpApi(method, path, body) {
  const token = await getKeycloakAdminToken();
  const url = `${KEYCLOAK_URL}/admin/realms/${REALM}/identity-provider/instances${path}`;
  const opts = {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(KEYCLOAK_MS),
  };
  if (body && (method === 'POST' || method === 'PUT')) {
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  return { ok: res.ok, status: res.status, data };
}

async function keycloakRealmApi(method, body) {
  const token = await getKeycloakAdminToken();
  const url = `${KEYCLOAK_URL}/admin/realms/${REALM}`;
  const opts = {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(KEYCLOAK_MS),
  };
  if (body && (method === 'PUT' || method === 'PATCH')) {
    // Keycloak puts this one back to ten minutes with every write that does not
    // name it. Device codes are for the apps that declare them; in the realm they
    // are over at once (the auth-gateway writes the same).
    opts.body = JSON.stringify({ oauth2DeviceCodeLifespan: 1, ...body });
  }
  const res = await fetch(url, opts);
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  return { ok: res.ok, status: res.status, data };
}

/**
 * WHICH APPS THIS USER IS ACTUALLY IN.
 *
 * Ground truth is the `app_access_<appId>` attribute the auth-gateway stamps
 * on a user the first time they complete a sign-in to that app
 * (routes/oidc.ts). Nothing else in the stack records the relationship — a
 * user is "in" an app exactly when they have signed into it — so the hub asks
 * Keycloak rather than inferring it from a subscription or a licence, both of
 * which a free user would not have.
 *
 * Returns null, never an empty set, when the lookup fails. The difference
 * matters: an empty set means "this user has signed into nothing", and
 * showing that to a user whose Keycloak read merely timed out would tell them
 * their apps had gone away.
 */
async function getUserAppAccess(userId) {
  try {
    const token = await getKeycloakAdminToken({ attempts: 1 });
    const res = await fetch(
      `${KEYCLOAK_URL}/admin/realms/${REALM}/users/${encodeURIComponent(userId)}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(KEYCLOAK_MS) },
    );
    if (!res.ok) return null;
    const user = await res.json();
    const attrs = user.attributes || {};
    const apps = new Set();
    for (const key of Object.keys(attrs)) {
      if (key.startsWith('app_access_')) apps.add(key.slice('app_access_'.length));
    }
    return apps;
  } catch (err) {
    console.error('[api] Could not read app access for user:', err.message);
    return null;
  }
}

module.exports = {
  platformApi,
  authGatewayApi,
  paygateApi,
  getKeycloakAdminToken,
  getUserAppAccess,
  keycloakIdpApi,
  keycloakRealmApi,
  EVERY_APP_MS,
};
