const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const path = require('path');

const { OidcClient, objectStore, decodeJwtPayload, isExpiring } = require('@saas-stack/oidc');

// ── Config ──────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3010;
const APP_URL = process.env.APP_URL || 'http://localhost:3010';
const PLATFORM_API_URL = process.env.PLATFORM_API_URL || 'http://platform-api:3002';
const PLATFORM_ADMIN_KEY = process.env.PLATFORM_ADMIN_KEY || '';
const KEYCLOAK_URL = process.env.KEYCLOAK_URL || 'http://keycloak:8080';
const KEYCLOAK_PUBLIC_URL = process.env.KEYCLOAK_PUBLIC_URL || KEYCLOAK_URL;
const PAYGATE_URL = process.env.PAYGATE_URL || 'http://paygate:3001';
const PAYGATE_PUBLIC_URL = process.env.PAYGATE_PUBLIC_URL || PAYGATE_URL;
const AUTH_GATEWAY_URL = process.env.AUTH_GATEWAY_URL || 'http://auth-gateway:3000';
const AUTH_GATEWAY_PUBLIC_URL = process.env.AUTH_GATEWAY_PUBLIC_URL || '';
const BILLING_PROVIDER = process.env.BILLING_PROVIDER || 'paddle';
const PADDLE_CLIENT_TOKEN = process.env.PADDLE_CLIENT_TOKEN || '';
const PADDLE_ENVIRONMENT = process.env.PADDLE_ENVIRONMENT || 'sandbox';
const STRIPE_PUBLISHABLE_KEY = process.env.STRIPE_PUBLISHABLE_KEY || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

// LOCAL DEVELOPMENT ONLY, and the same switch the admin portal has. Over plain
// HTTP a Secure cookie is never sent back, so the login transaction — state,
// nonce and the PKCE verifier — is gone by the time the callback arrives and
// sign-in cannot succeed at all. Without this the demo app's own sign-in is
// untestable on a laptop, which is how it came to be the one flow nothing
// exercised. Never set it anywhere this app is reachable off the machine.
const SESSION_COOKIE_INSECURE = process.env.SESSION_COOKIE_INSECURE || 'false';


const APP_ID = 'test-app';
const CLIENT_ID = `${APP_ID}-app`;
const REALM = process.env.KEYCLOAK_REALM || APP_ID;
const REDIRECT_URI = `${APP_URL}/auth/callback`;
const BRAND_NAME = process.env.BRAND_NAME || 'SaaS Stack';
const BRAND_URL = process.env.BRAND_URL || '';
// The operator's legal pages, exactly as every app on the stack should link
// them: BRAND_*_URL when set, else the admin portal's own /legal pages on the
// Keycloak hostname. An app has its own imprint duty; this demo satisfies it
// by pointing at the stack's, which names the same operator.
const BRAND_LEGAL_NAME = process.env.BRAND_LEGAL_NAME || '';
function legalUrl(explicit, path) {
  const value = (explicit || '').trim();
  if (value) return value;
  return KEYCLOAK_PUBLIC_URL ? `${KEYCLOAK_PUBLIC_URL.replace(/\/+$/, '')}/legal/${path}` : '';
}
const LEGAL_URLS = {
  imprint: legalUrl(process.env.BRAND_IMPRINT_URL, 'imprint'),
  privacy: legalUrl(process.env.BRAND_PRIVACY_URL, 'privacy'),
  terms: legalUrl(process.env.BRAND_TERMS_URL, 'terms'),
};

// Runtime state populated during bootstrap
let API_KEY = '';
let CLIENT_SECRET = '';

// ── Sign-in ─────────────────────────────────────────────────────────────────
//
// A demo app is exactly the audience for `@saas-stack/oidc`: everything below
// used to be hand-written here — an authorization URL, a code exchange, and a
// `parseJwt` of the ID token that read the user's identity out of an
// unverified base64 blob. The package does discovery, PKCE, the nonce and real
// ID-token validation, and it is the same code the admin portal runs.
const oidc = new OidcClient({
  // The issuer the BROWSER sees, and therefore the `iss` in every token.
  issuer: `${KEYCLOAK_PUBLIC_URL}/realms/${REALM}`,
  // Discovery through the AUTH-GATEWAY, over the internal address this
  // container can reach. The gateway serves Keycloak's document with
  // `authorization_endpoint` rewritten to its own, so every sign-in passes the
  // consent gate; the token and JWKS URLs stay on the internal origin.
  discoveryUrl: `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/.well-known/openid-configuration`,
  clientId: CLIENT_ID,
  // Learned during bootstrap, after this object exists.
  clientSecret: () => CLIENT_SECRET,
  redirectUri: REDIRECT_URI,
  // THE CODE EXCHANGE GOES THROUGH THE GATEWAY, NOT STRAIGHT TO THE REALM.
  //
  // That is what makes per-app registration control work: the gateway watches
  // the authorization_code grant, refuses a user the app has never seen when
  // `acceptNewUsers` is false, and otherwise stamps `app_access_<appId>` — the
  // attribute PayGate and the hosted plan page authorise on. It proxies the
  // realm's own response, so the ID token still has to validate against the
  // realm's keys, and PKCE passes straight through.
  tokenEndpoint: `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/protocol/openid-connect/token`,
});

async function ensureFreshToken(req, res, next) {
  if (!req.session.accessToken || !req.session.refreshToken) return next();
  // An unverified read of a token we are only CARRYING, to ask how long it has
  // left. Nothing is decided from it.
  const payload = decodeJwtPayload(req.session.accessToken);
  if (!payload) return next();

  // Refresh if token expires in less than 30 seconds
  if (!isExpiring(payload, 30)) return next();

  try {
    const tokens = await oidc.refresh(req.session.refreshToken);
    req.session.accessToken = tokens.access_token;
    req.session.refreshToken = tokens.refresh_token;
    if (tokens.id_token) req.session.idToken = tokens.id_token;
    console.log('[auth] Refreshed access token');
  } catch (err) {
    // `invalid_grant`: the session is over at the realm. Any other answer (a rate
    // limit, an error, none at all) says nothing about the person, so the
    // session goes on and the next request asks again.
    if (err.oauthError === 'invalid_grant') {
      console.error('[auth] Token refresh failed, forcing re-login:', err.oauthError || err.message);
      req.session.destroy(() => {});
      return res.redirect('/auth/login');
    }
    console.error('[auth] Token refresh error:', err.message);
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.session.user) return res.redirect('/auth/login');
  ensureFreshToken(req, res, next);
}


async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── API Helpers ─────────────────────────────────────────────────────────────
async function platformApi(method, path, body) {
  const url = `${PLATFORM_API_URL}${path}`;
  const opts = {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${PLATFORM_ADMIN_KEY}`,
    },
  };
  if (body && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  return { ok: res.ok, status: res.status, data };
}

async function paygateApi(method, path, body, userAccessToken) {
  const url = `${PAYGATE_URL}${path}`;
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${API_KEY}`,
  };
  if (userAccessToken) {
    headers['X-User-Token'] = userAccessToken;
  }
  const opts = { method, headers };
  if (body && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  return { ok: res.ok, status: res.status, data };
}

// ── Bootstrap via Platform API ──────────────────────────────────────────────
async function bootstrap() {
  console.log('[bootstrap] Starting full-stack bootstrap...');

  // 1. Wait for platform-api health
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${PLATFORM_API_URL}/api/v1/health`, {
        headers: { 'Authorization': `Bearer ${PLATFORM_ADMIN_KEY}` },
      });
      if (res.status === 200 || res.status === 503) {
        console.log(`[bootstrap] Platform API is up (status: ${res.status})`);
        break;
      }
    } catch {}
    if (i === 59) throw new Error('Platform API not available after 5 minutes');
    console.log('[bootstrap] Waiting for Platform API...');
    await sleep(5000);
  }

  // 1b. Wait for Keycloak to be ready (prevents partial Paddle product creation on auth-gateway 502)
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${KEYCLOAK_URL}/realms/master`);
      if (res.ok) {
        console.log('[bootstrap] Keycloak is up');
        break;
      }
    } catch {}
    if (i === 59) throw new Error('Keycloak not available after 5 minutes');
    console.log('[bootstrap] Waiting for Keycloak...');
    await sleep(5000);
  }

  // 2. Check if app already exists
  const existing = await platformApi('GET', `/api/v1/apps/${APP_ID}`);

  if (existing.status === 404) {
    // 3. Register the app via platform-api orchestrator
    console.log('[bootstrap] Registering app with platform-api...');
    const result = await platformApi('POST', '/api/v1/apps', {
      app_id: APP_ID,
      display_name: 'Test SaaS App',
      domain: new URL(APP_URL).host,
      // Registration is a realm-wide operator setting (docs/authentication.md, "Operator pages and policy"), not an
      // app declaration: platform-api refuses it here with REALM_WIDE_SETTING.
      auth: {
        redirectUris: [REDIRECT_URI, APP_URL],
        webOrigins: [APP_URL],
      },
      billing: {
        provider: BILLING_PROVIDER,
        tierAfterRegistration: 'free',
        creditTypes: [
          { id: 'basic-credits', displayName: { en: 'Basic Credit', de: 'Basis-Guthaben' } },
          { id: 'premium-credits', displayName: { en: 'Premium Credit', de: 'Premium-Guthaben' } },
        ],
        tiers: [
          {
            key: 'free',
            displayName: { en: 'Free / Pay as you go', de: 'Kostenlos' },
            credits: [
              { id: 'basic-credits', addOnSubscription: 50 },
              { id: 'premium-credits', addOnSubscription: 10 },
            ],
            features: [
              { en: '5 projects', de: '5 Projekte' },
              { en: '50 basic credits', de: '50 Basis-Guthaben' },
              { en: '10 premium credits', de: '10 Premium-Guthaben' },
              { en: 'Community support', de: 'Community Support' },
            ],
          },
          {
            key: 'basic',
            displayName: { en: 'Basic', de: 'Basis' },
            billingName: 'Basic',
            monthlyPrice: '9.99',
            currency: 'EUR',
            credits: [
              { id: 'basic-credits', monthlyReload: 500, monthlyCap: 700 },
              { id: 'premium-credits', monthlyReload: 100, monthlyCap: 150 },
            ],
            features: [
              { en: '25 projects', de: '25 Projekte' },
              { en: '500 basic credits/month', de: '500 Basis-Guthaben/Monat' },
              { en: '100 premium credits/month', de: '100 Premium-Guthaben/Monat' },
              { en: 'Email support', de: 'E-Mail Support' },
            ],
          },
          {
            key: 'pro',
            displayName: { en: 'Pro', de: 'Pro' },
            billingName: 'Pro',
            monthlyPrice: '29.99',
            annualPrice: '299.99',
            currency: 'EUR',
            credits: [
              { id: 'basic-credits', monthlyReload: 2000, monthlyCap: 4500, annualReload: 26000, annualCap: 30000 },
              { id: 'premium-credits', monthlyReload: 500, monthlyCap: 1000, annualReload: 6500, annualCap: 7500 },
            ],
            features: [
              { en: 'Unlimited projects', de: 'Unbegrenzte Projekte' },
              { en: '2000 basic credits/month', de: '2000 Basis-Guthaben/Monat' },
              { en: '500 premium credits/month', de: '500 Premium-Guthaben/Monat' },
              { en: 'Priority support', de: 'Priorit\u00e4ts-Support' },
              { en: 'API access', de: 'API-Zugang' },
            ],
          },
        ],
        creditPacks: [
          { key: 'basic-100', billingName: '100 Basic Credits', displayName: { en: '100 Basic Credits', de: '100 Basis-Guthaben' }, credits: [{ id: 'basic-credits', amount: 100 }], price: '4.99', currency: 'EUR' },
          { key: 'basic-500', billingName: '500 Basic Credits', displayName: { en: '500 Basic Credits', de: '500 Basis-Guthaben' }, credits: [{ id: 'basic-credits', amount: 500 }], price: '19.99', currency: 'EUR' },
          { key: 'premium-50', billingName: '50 Premium Credits', displayName: { en: '50 Premium Credits', de: '50 Premium-Guthaben' }, credits: [{ id: 'premium-credits', amount: 50 }], price: '9.99', currency: 'EUR' },
          { key: 'premium-200', billingName: '200 Premium Credits', displayName: { en: '200 Premium Credits', de: '200 Premium-Guthaben' }, credits: [{ id: 'premium-credits', amount: 200 }], price: '29.99', currency: 'EUR' },
          { key: 'combo-500-100', billingName: 'Combo Pack (500 Basic + 100 Premium)', displayName: { en: 'Combo Pack', de: 'Kombi-Paket' }, credits: [{ id: 'basic-credits', amount: 500 }, { id: 'premium-credits', amount: 100 }], price: '24.99', currency: 'EUR' },
        ],
      },
    });

    if (!result.ok) {
      throw new Error(`Failed to register app: ${result.status} ${JSON.stringify(result.data)}`);
    }

    API_KEY = result.data.apiKey;
    CLIENT_SECRET = result.data.auth?.client?.secret || '';
    console.log(`[bootstrap] App registered. API key: ${API_KEY.slice(0, 16)}...`);
    console.log(`[bootstrap] Client secret: ${CLIENT_SECRET.slice(0, 8)}...`);
  } else if (existing.ok) {
    console.log('[bootstrap] App already exists, updating domain and generating new API key...');

    // Ensure domain is up to date
    await platformApi('PATCH', `/api/v1/apps/${APP_ID}`, {
      domain: new URL(APP_URL).host,
    });

    const keyResult = await platformApi('POST', `/api/v1/apps/${APP_ID}/api-keys`, {
      name: `test-app-${Date.now()}`,
      scopes: ['auth', 'billing', 'credits'],
    });

    if (!keyResult.ok) {
      throw new Error(`Failed to generate API key: ${keyResult.status} ${JSON.stringify(keyResult.data)}`);
    }

    API_KEY = keyResult.data.api_key || keyResult.data.apiKey || '';
    console.log(`[bootstrap] New API key: ${API_KEY.slice(0, 16)}...`);

    await fetchClientSecret();
  } else {
    throw new Error(`Unexpected platform-api response: ${existing.status} ${JSON.stringify(existing.data)}`);
  }

  console.log('[bootstrap] Bootstrap complete!');
}

async function getKeycloakAdminToken() {
  const clientId = process.env.KEYCLOAK_SVC_CLIENT_ID || '';
  const clientSecret = process.env.KEYCLOAK_SVC_CLIENT_SECRET || '';
  if (!clientId || !clientSecret) {
    throw new Error('Keycloak service account not configured (set KEYCLOAK_SVC_CLIENT_ID / KEYCLOAK_SVC_CLIENT_SECRET)');
  }
  // Provisioned by the auth-gateway at startup; retry in case it isn't ready yet.
  let lastErr;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const tokenRes = await fetch(`${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: clientId,
          client_secret: clientSecret,
        }),
      });
      const tokenData = await tokenRes.json();
      if (tokenData.access_token) return tokenData.access_token;
      lastErr = new Error(tokenData.error_description || tokenData.error || 'no access_token');
    } catch (e) { lastErr = e; }
    await sleep(3000);
  }
  throw new Error('Failed to get Keycloak service-account token: ' + (lastErr && lastErr.message));
}

async function fetchClientSecret() {
  console.log('[bootstrap] Fetching client secret from Keycloak...');
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${KEYCLOAK_URL}/realms/master`);
      if (res.ok) break;
    } catch {}
    if (i === 29) throw new Error('Keycloak not available');
    await sleep(3000);
  }

  const adminToken = await getKeycloakAdminToken();
  const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

  const clientsRes = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/clients?clientId=${CLIENT_ID}`, { headers: adminHeaders });
  const clients = await clientsRes.json();
  if (clients.length === 0) {
    throw new Error(`Client ${CLIENT_ID} not found in realm ${REALM}`);
  }

  const clientUuid = clients[0].id;
  const secretRes = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/clients/${clientUuid}/client-secret`, { headers: adminHeaders });
  const secretData = await secretRes.json();
  CLIENT_SECRET = secretData.value;
  console.log(`[bootstrap] Client secret: ${CLIENT_SECRET.slice(0, 8)}...`);

  // KEEP THE REGISTERED REDIRECT URI IN STEP WITH APP_URL.
  //
  // The stack writes redirect URIs once, when an app is first registered, and
  // a later domain change does not revisit them. So an app whose APP_URL moves
  // — which is exactly what the local-http overlay does — keeps asking for a
  // callback the realm no longer knows, and every sign-in dies on Keycloak's
  // "Invalid parameter: redirect_uri" before the app sees anything at all.
  // That is why this demo app's own sign-in could not be run on a laptop.
  const wanted = [`${APP_URL}/auth/callback`, APP_URL];
  const registered = clients[0].redirectUris || [];
  if (wanted.some((u) => !registered.includes(u))) {
    const merged = [...new Set([...registered, ...wanted])];
    const res = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/clients/${clientUuid}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ ...clients[0], redirectUris: merged, webOrigins: [...new Set([...(clients[0].webOrigins || []), APP_URL])] }),
    });
    console.log(`[bootstrap] Registered redirect URI ${APP_URL}/auth/callback (${res.status})`);
  }
}

// ── HTML Templates ──────────────────────────────────────────────────────────
const CSS = `
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: 'Source Sans Pro', -apple-system, BlinkMacSystemFont, sans-serif; background: #1b1f22; color: #d1d5db; min-height: 100vh; }
a { color: #818cf8; text-decoration: none; }
a:hover { color: #a5b4fc; }

nav { display: flex; justify-content: space-between; align-items: center; padding: 0.875rem 2rem; background: #16191c; border-bottom: 1px solid #2a2e33; }
.nav-brand { font-size: 1.2rem; font-weight: 700; color: #fff; letter-spacing: 0.5px; }
.nav-links { display: flex; gap: 1.25rem; align-items: center; }
.nav-links a { color: #9ca3af; font-size: 0.9rem; transition: color 0.2s; }
.nav-links a:hover { color: #fff; }

main { max-width: 960px; margin: 2rem auto; padding: 0 1.5rem; }
h1 { font-size: 2rem; font-weight: 700; color: #fff; margin-bottom: 0.5rem; }
h2 { font-size: 1.4rem; font-weight: 600; color: #fff; margin-bottom: 0.75rem; }
h3 { font-size: 1.1rem; font-weight: 600; color: #fff; margin-bottom: 0.5rem; }
p { line-height: 1.6; margin-bottom: 1rem; }

.hero { text-align: center; padding: 5rem 1rem 3rem; }
.hero h1 { font-size: 2.75rem; margin-bottom: 0.75rem; }
.hero p { font-size: 1.1rem; max-width: 550px; margin: 0 auto 2rem; color: #9ca3af; }

.btn { display: inline-block; padding: 0.7rem 1.4rem; border-radius: 6px; font-size: 0.9rem; font-weight: 600; cursor: pointer; border: none; transition: all 0.2s; text-align: center; color: #fff; }
.btn-primary { background: #4F46E5; color: #fff; }
.btn-primary:hover { background: #4338CA; color: #fff; }
.btn-outline { background: transparent; color: #e5e7eb; border: 1px solid #3a3f44; }
.btn-outline:hover { border-color: #4F46E5; color: #4F46E5; }
.btn-sm { padding: 0.5rem 1rem; font-size: 0.85rem; }
.btn-danger { background: #DC2626; color: #fff; }
.btn-danger:hover { background: #B91C1C; }
.btn-success { background: #059669; color: #fff; }
.btn-success:hover { background: #047857; }
.btn-warning { background: #D97706; color: #fff; }
.btn-warning:hover { background: #B45309; }
.btn-block { display: block; width: 100%; }

.card { background: #2a2e33; border: 1px solid #3a3f44; border-radius: 8px; padding: 1.5rem; margin-bottom: 1rem; }
.grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
.grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1.25rem; }
@media (max-width: 768px) { .grid-2, .grid-3 { grid-template-columns: 1fr; } }

.stat-value { font-size: 2rem; font-weight: 700; color: #fff; }
.stat-label { font-size: 0.8rem; color: #6b7280; text-transform: uppercase; letter-spacing: 1px; margin-top: 0.25rem; }

.badge { display: inline-block; padding: 0.2rem 0.6rem; border-radius: 99px; font-size: 0.7rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; vertical-align: middle; margin-left: 0.5rem; }
.badge-free { background: #374151; color: #9ca3af; }
.badge-active { background: #064e3b; color: #34d399; }
.badge-current { background: #1e3a5f; color: #60a5fa; }
.badge-admin { background: #7f1d1d; color: #fca5a5; }
.badge-annual { background: #3b0764; color: #c084fc; }

.alert { padding: 1rem 1.25rem; border-radius: 8px; margin-bottom: 1.25rem; font-size: 0.9rem; line-height: 1.5; }
.alert-info { background: #172554; border: 1px solid #1e40af; color: #93c5fd; }
.alert-success { background: #052e16; border: 1px solid #16a34a; color: #86efac; }
.alert-warning { background: #422006; border: 1px solid #d97706; color: #fcd34d; }
.alert-error { background: #450a0a; border: 1px solid #dc2626; color: #fca5a5; }

.hint { background: #16191c; border: 1px solid #2a2e33; border-radius: 6px; padding: 0.875rem 1rem; margin: 0.75rem 0; font-family: 'SF Mono', Monaco, 'Cascadia Code', monospace; font-size: 0.8rem; color: #6b7280; overflow-x: auto; white-space: pre; }

.section { margin-bottom: 2.5rem; }
.mb { margin-bottom: 1rem; }
.mt { margin-top: 1rem; }
.text-muted { color: #6b7280; }
.text-center { text-align: center; }
.text-sm { font-size: 0.85rem; }

table { width: 100%; border-collapse: collapse; }
th { text-align: left; padding: 0.6rem 0.75rem; font-size: 0.75rem; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 1px solid #3a3f44; }
td { padding: 0.6rem 0.75rem; border-bottom: 1px solid #2a2e33; font-size: 0.9rem; }

.features-row { display: flex; justify-content: center; gap: 3rem; margin: 2rem 0; }
.feature-item { text-align: center; }
.feature-icon { font-size: 2rem; margin-bottom: 0.5rem; }
.feature-label { font-size: 0.9rem; color: #9ca3af; }

footer { text-align: center; padding: 2rem; color: #4b5563; font-size: 0.8rem; border-top: 1px solid #2a2e33; margin-top: 3rem; line-height: 1.8; }
footer .legal-links a { color: #6b7280; }
footer .legal-links a:hover { color: #d1d5db; }
footer .legal-sep { margin: 0 0.4rem; color: #374151; }

/* Form styles */
.form-group { margin-bottom: 1rem; }
.form-group label { display: block; font-size: 0.85rem; color: #9ca3af; margin-bottom: 0.3rem; }
.form-group select, .form-group input, .form-group textarea { width: 100%; padding: 0.5rem 0.75rem; background: #1b1f22; border: 1px solid #3a3f44; border-radius: 6px; color: #fff; font-size: 0.9rem; }
.form-group select:focus, .form-group input:focus, .form-group textarea:focus { outline: none; border-color: #4F46E5; }
.form-group textarea { resize: vertical; min-height: 60px; }

/* Login form */
.login-box { max-width: 400px; margin: 4rem auto; }
.login-box h1 { text-align: center; margin-bottom: 1.5rem; }
`;

function getCheckoutConfig() {
  if (BILLING_PROVIDER === 'stripe') {
    return `{
      provider: 'stripe',
      publishableKey: '${STRIPE_PUBLISHABLE_KEY}',
    }`;
  }
  return `{
      provider: 'paddle',
      clientToken: '${PADDLE_CLIENT_TOKEN}',
      environment: '${PADDLE_ENVIRONMENT}',
    }`;
}

function widgetInitScript(req) {
  const userToken = req.session?.accessToken || null;
  return `
<script src="${PAYGATE_PUBLIC_URL}/static/saas-stack-widgets.js"></script>
<script>
  SaasStack.init({
    paygateUrl: '${PAYGATE_PUBLIC_URL}',
    authGatewayUrl: '${AUTH_GATEWAY_PUBLIC_URL}',
    appId: '${APP_ID}',
    userToken: ${userToken ? `'${userToken}'` : 'null'},
    locale: 'en',
    checkout: ${getCheckoutConfig()},
    successUrl: '${APP_URL}/billing/success',
    cancelUrl: '${APP_URL}/billing/cancel',
    consent: { termsUrl: '/terms' },
    onTokenExpired: function() { window.location.href = '/auth/login'; },
  });
</script>`;
}

function layout(title, content, user, req) {
  const nav = user ? `
    <nav>
      <div class="nav-brand">Test SaaS App</div>
      <div class="nav-links">
        <a href="/dashboard">Dashboard</a>
        <a href="/pricing">Pricing</a>
        <a href="/credits">Credits</a>
        <a href="/account">Account</a>
        <a href="/auth/logout" class="btn btn-sm btn-outline">Logout</a>
      </div>
    </nav>` : `
    <nav>
      <div class="nav-brand">Test SaaS App</div>
      <div class="nav-links">
        <a href="/pricing">Pricing</a>
        <a href="/auth/login" class="btn btn-sm btn-primary">Login</a>
      </div>
    </nav>`;

  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} - Test SaaS App</title>
<style>${CSS}</style>
</head><body>
${nav}
<main>${content}</main>
<footer>
  <div>${BRAND_URL ? `Powered by <a href="${BRAND_URL}">${BRAND_NAME}</a>` : `Powered by ${BRAND_NAME}`}${BRAND_LEGAL_NAME ? `<span class="legal-sep">&middot;</span>${escapeHtml(BRAND_LEGAL_NAME)}` : ''}</div>
  <div class="legal-links" data-testid="legal-links">${[
    ['Legal notice', LEGAL_URLS.imprint],
    ['Privacy', LEGAL_URLS.privacy],
    ['Terms', LEGAL_URLS.terms],
  ].filter(([, url]) => url).map(([label, url]) => `<a href="${escapeHtml(url)}" rel="noopener">${label}</a>`).join('<span class="legal-sep">&middot;</span>')}</div>
</footer>
${req ? widgetInitScript(req) : ''}
</body></html>`;
}


function landingPage() {
  return `
    <div class="hero">
      <h1>Test SaaS App</h1>
      <p>A demo application showcasing the full SaaS Stack &mdash; multi-type credits, annual billing, gifted credits, combo packs, and admin management.</p>
      <a href="/auth/login" class="btn btn-primary" style="padding:0.9rem 2.5rem;font-size:1rem;">Get Started</a>
    </div>
    <div class="features-row">
      <div class="feature-item">
        <div class="feature-icon">&#128274;</div>
        <div class="feature-label">OIDC Login via Keycloak</div>
      </div>
      <div class="feature-item">
        <div class="feature-icon">&#128179;</div>
        <div class="feature-label">Subscriptions (Paddle/Stripe)</div>
      </div>
      <div class="feature-item">
        <div class="feature-icon">&#9889;</div>
        <div class="feature-label">Multi-Type Credits</div>
      </div>
    </div>
    <div class="alert alert-info text-center">
      This app auto-provisions via Platform API on first start.<br>
      Keycloak realm, Paddle products &amp; prices are created automatically.
    </div>`;
}

function dashboardPage(user) {
  return `
    <div class="section">
      <h1>Welcome back, ${user.given_name || user.preferred_username || 'User'}!</h1>
      <p class="text-muted">Here's your account overview.</p>
    </div>

    <div class="grid-2 section">
      <div class="card">
        <div class="stat-label">Current Plan</div>
        <saas-plan-badge></saas-plan-badge>
        <a href="/pricing" class="btn btn-sm btn-outline mt" style="margin-top:1rem;display:inline-block;">Manage Plan</a>
      </div>
      <div class="card">
        <div class="stat-label">Credit Balances</div>
        <div style="margin-top:0.5rem;">
          <saas-credit-balance type="basic-credits"></saas-credit-balance>
          <saas-credit-balance type="premium-credits"></saas-credit-balance>
        </div>
        <a href="/credits" class="btn btn-sm btn-outline mt" style="margin-top:1rem;display:inline-block;">Buy Credits</a>
      </div>
    </div>

    <div class="section">
      <h2>Quick Actions</h2>
      <div class="grid-2">
        <div class="card">
          <p>Use <strong>5 Basic Credits</strong>:</p>
          <form method="POST" action="/billing/use-credits" style="display:inline;">
            <input type="hidden" name="credit_type" value="basic-credits">
            <input type="hidden" name="amount" value="5">
            <button type="submit" class="btn btn-primary btn-sm">Use 5 Basic Credits</button>
          </form>
          <div class="hint mt">POST /api/v1/${APP_ID}/credits/deduct
{ "credit_type_id": "basic-credits", "amount": 5 }</div>
        </div>
        <div class="card">
          <p>Use <strong>2 Premium Credits</strong>:</p>
          <form method="POST" action="/billing/use-credits" style="display:inline;">
            <input type="hidden" name="credit_type" value="premium-credits">
            <input type="hidden" name="amount" value="2">
            <button type="submit" class="btn btn-primary btn-sm" style="background:#7c3aed;">Use 2 Premium Credits</button>
          </form>
          <div class="hint mt">POST /api/v1/${APP_ID}/credits/deduct
{ "credit_type_id": "premium-credits", "amount": 2 }</div>
        </div>
      </div>
    </div>`;
}

function successPage() {
  return `
    <div class="text-center" style="padding:4rem 1rem;">
      <div style="font-size:4rem;margin-bottom:1rem;">&#9989;</div>
      <h1>Payment Successful!</h1>
      <p class="text-muted">Your subscription/purchase is being processed. Credits will be added after webhook confirmation.</p>
      <a href="/dashboard" class="btn btn-primary" style="margin-top:1rem;">Go to Dashboard</a>
    </div>`;
}

function cancelledPage() {
  return `
    <div class="text-center" style="padding:4rem 1rem;">
      <div style="font-size:4rem;margin-bottom:1rem;">&#10060;</div>
      <h1>Payment Cancelled</h1>
      <p class="text-muted">No charges were made. You can try again anytime.</p>
      <a href="/pricing" class="btn btn-outline" style="margin-top:1rem;">Back to Pricing</a>
    </div>`;
}



// ── Express App ─────────────────────────────────────────────────────────────
const app = express();
// Behind the Caddy TLS gate + Traefik: trust the proxy so `secure` cookies are
// sent (Express sees the X-Forwarded-Proto=https from the edge).
app.set('trust proxy', 1);
// A compressed body is refused with 415: no browser sends one, and the parser runs
// before every sign-in check.
app.use(express.urlencoded({ extended: false, inflate: false }));
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: SESSION_COOKIE_INSECURE !== 'true', // HTTPS only, unless opted out
    httpOnly: true,     // not readable from JS
    sameSite: 'lax',    // CSRF hardening while allowing top-level OAuth redirects
    maxAge: 24 * 60 * 60 * 1000,
  },
}));


// Flash messages middleware
app.use((req, res, next) => {
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  next();
});

function renderFlash(flash) {
  if (!flash) return '';
  return `<div class="alert alert-${flash.type}">${flash.message}</div>`;
}


// ── Public Routes ───────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  if (req.session.user) return res.redirect('/dashboard');
  res.send(layout('Home', landingPage(), null, null));
});

app.get('/pricing', async (req, res) => {
  if (req.session.user && req.session.accessToken) {
    await new Promise((resolve) => ensureFreshToken(req, res, resolve));
  }
  res.send(layout('Pricing', '<saas-pricing></saas-pricing>', req.session.user, req));
});

app.get('/billing/success', (req, res) => {
  res.send(layout('Payment Successful', successPage(), req.session.user, req));
});

app.get('/billing/cancel', (req, res) => {
  res.send(layout('Payment Cancelled', cancelledPage(), req.session.user, req));
});

// ── Protected Routes ────────────────────────────────────────────────────────
app.get('/dashboard', requireAuth, async (req, res) => {
  const flash = renderFlash(res.locals.flash);
  res.send(layout('Dashboard', flash + dashboardPage(req.session.user), req.session.user, req));
});

app.get('/credits', requireAuth, async (req, res) => {
  const flash = renderFlash(res.locals.flash);
  res.send(layout('Credits', flash + '<saas-credits></saas-credits>', req.session.user, req));
});

app.get('/account', requireAuth, async (req, res) => {
  res.send(layout('Account', '<saas-account></saas-account>\n<saas-credit-history></saas-credit-history>\n<saas-invoices></saas-invoices>', req.session.user, req));
});

// ── Billing Actions ─────────────────────────────────────────────────────────
app.post('/billing/use-credits', requireAuth, async (req, res) => {
  const creditType = req.body.credit_type || 'basic-credits';
  const amount = parseInt(req.body.amount, 10) || 5;
  const idempotencyKey = `demo_${req.session.user.sub}_${Date.now()}`;

  const result = await paygateApi('POST', `/api/v1/${APP_ID}/credits/deduct`, {
    credit_type_id: creditType,
    amount,
    reason: 'demo_action',
    idempotency_key: idempotencyKey,
  }, req.session.accessToken);

  if (result.ok) {
    const creditTypes = result.data?.data?.creditTypes || [];
    const deducted = creditTypes.find(ct => ct.creditTypeId === creditType);
    const remaining = deducted ? deducted.totalBalance : '?';
    req.session.flash = { type: 'success', message: escapeHtml(`${amount} ${creditType} deducted. Remaining ${creditType}: ${remaining}`) };
  } else {
    const msg = result.data?.message || result.data?.error || 'Unknown error';
    req.session.flash = { type: 'warning', message: `Failed to deduct credits: ${escapeHtml(msg)}. <a href="/credits">Buy more credits</a>` };
  }
  res.redirect('/dashboard');
});

// ── Auth Routes ─────────────────────────────────────────────────────────────
app.get('/auth/login', async (req, res) => {
  try {
    // state + nonce + PKCE, all three, kept on the session that already exists.
    const { url } = await oidc.createAuthorizationRequest(objectStore(req.session));
    res.redirect(url);
  } catch (err) {
    console.error('Auth login error:', err);
    res.status(500).send(layout('Error', '<div class="alert alert-warning">Sign-in is unavailable right now. <a href="/">Try again</a></div>', null, null));
  }
});

app.get('/auth/callback', async (req, res) => {
  try {
    const { tokens, user } = await oidc.handleCallback(objectStore(req.session), req.query);

    // A new session, with a new id, for the person who has just signed in.
    await new Promise((done, failed) => req.session.regenerate((err) => (err ? failed(err) : done())));
    req.session.user = {
      sub: user.sub,
      email: user.email,
      email_verified: user.email_verified,
      name: user.name,
      given_name: user.given_name,
      family_name: user.family_name,
      preferred_username: user.preferred_username,
    };
    req.session.accessToken = tokens.access_token;
    req.session.refreshToken = tokens.refresh_token;
    req.session.idToken = tokens.id_token;

    res.redirect('/dashboard');
  } catch (err) {
    if (err.code === 'invalid_state' || err.code === 'authorization_error') {
      return res.status(400).send(layout('Error', '<div class="alert alert-warning">Invalid auth callback. <a href="/">Try again</a></div>', null, null));
    }
    if (err.code === 'token_request_failed') {
      console.error('Token exchange failed:', err.status, err.details);
      // `access_denied` here is the gateway, not Keycloak: this app's
      // `acceptNewUsers` is false and the user has no `app_access_test-app`.
      // Its own wording is the useful one, so it is shown.
      const errorMsg = err.oauthError === 'access_denied'
        ? `<div class="alert alert-warning">${escapeHtml(err.oauthErrorDescription) || 'Access denied'}. <a href="/">Go back</a></div>`
        : '<div class="alert alert-warning">Authentication failed. <a href="/">Try again</a></div>';
      return res.status(err.status === 403 ? 403 : 500).send(layout('Error', errorMsg, null, null));
    }
    console.error('Auth callback error:', err);
    res.status(500).send(layout('Error', `<div class="alert alert-warning">Authentication error: ${escapeHtml(err.message)}. <a href="/">Try again</a></div>`, null, null));
  }
});

app.get('/auth/logout', async (req, res) => {
  const idTokenHint = req.session.idToken;
  let url;
  try {
    url = await oidc.logoutUrl({ postLogoutRedirectUri: APP_URL, idTokenHint });
  } catch (err) {
    console.error('Logout URL error:', err.message);
    url = APP_URL;
  }
  req.session.destroy(() => res.redirect(url));
});

// ── Health ───────────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', realm: REALM, clientId: CLIENT_ID, hasApiKey: !!API_KEY });
});

// ── Start ───────────────────────────────────────────────────────────────────
async function main() {
  try {
    await bootstrap();
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Test SaaS App running on port ${PORT}`);
      console.log(`Public URL: ${APP_URL}`);
      console.log(`Keycloak realm: ${REALM}`);
      console.log(`Client ID: ${CLIENT_ID}`);
    });
  } catch (err) {
    console.error('Failed to start:', err);
    process.exit(1);
  }
}

main();
