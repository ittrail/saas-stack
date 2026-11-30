// Split out of server.js, which had grown past 2000 lines. The sections were
// already marked there; this module is one of them, moved verbatim.

const crypto = require('crypto');

const { accountUrl } = require('@saas-stack/oidc');

// ── Config ──────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3020;

const PORTAL_URL = process.env.PORTAL_URL || 'http://localhost:3020';

const PLATFORM_API_URL = process.env.PLATFORM_API_URL || 'http://platform-api:3002';

const PLATFORM_ADMIN_KEY = process.env.PLATFORM_ADMIN_KEY || '';

const KEYCLOAK_URL = process.env.KEYCLOAK_URL || 'http://keycloak:8080';

const KEYCLOAK_PUBLIC_URL = process.env.KEYCLOAK_PUBLIC_URL || KEYCLOAK_URL;

// Runtime Keycloak admin access uses the dedicated service account
// (client-credentials) provisioned by the auth-gateway — never the master admin.
const KEYCLOAK_SVC_CLIENT_ID = process.env.KEYCLOAK_SVC_CLIENT_ID || '';

const KEYCLOAK_SVC_CLIENT_SECRET = process.env.KEYCLOAK_SVC_CLIENT_SECRET || '';

const AUTH_GATEWAY_URL = process.env.AUTH_GATEWAY_URL || 'http://auth-gateway:3000';

const PAYGATE_URL = process.env.PAYGATE_URL || 'http://paygate:3001';

// THE BROWSER-FACING URLS.
//
// Everything above is an in-cluster address the portal calls from Node. The
// hosted plan page is different: the widgets on it run in the customer's
// browser and call PayGate directly with the customer's own token, exactly as
// they do when an app embeds them. So the page needs the address PayGate
// answers on from OUTSIDE, and it needs the widget bundle from the same place
// (PayGate already serves it at /static/saas-stack-widgets.js — it is baked
// into that image, so there is no second copy to keep in step here).
//
// Unset, the plan page says so rather than rendering a page whose every
// billing call would fail on a hostname that only resolves inside Docker.
const PAYGATE_PUBLIC_URL = process.env.PAYGATE_PUBLIC_URL || '';

const AUTH_GATEWAY_PUBLIC_URL = process.env.AUTH_GATEWAY_PUBLIC_URL || '';

// Where an app outside this network reaches the platform API to register
// itself. Shown to the operator only (the Add app key page); unset, the setup
// block says "<platform-api URL>" rather than an in-cluster address.
const PLATFORM_API_PUBLIC_URL = process.env.PLATFORM_API_PUBLIC_URL || '';

// Which checkout the widgets should open for a FIRST purchase. A plan change
// never opens one — it updates the subscription in place — but a free user
// moving onto a paid plan for the first time has nothing to change yet.
const BILLING_PROVIDER = process.env.BILLING_PROVIDER || 'paddle';

const STRIPE_PUBLISHABLE_KEY = process.env.STRIPE_PUBLISHABLE_KEY || '';

const PADDLE_CLIENT_TOKEN = process.env.PADDLE_CLIENT_TOKEN || '';

const PADDLE_ENVIRONMENT = process.env.PADDLE_ENVIRONMENT || 'sandbox';

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

// LOCAL DEVELOPMENT ONLY. Setting this to 'true' drops the Secure flag from the
// session cookie so the portal works over plain HTTP. Never set it anywhere the
// portal is reachable off the machine running it.
const SESSION_COOKIE_INSECURE = process.env.SESSION_COOKIE_INSECURE || 'false';

const REALM = process.env.KEYCLOAK_REALM || 'saas-stack';

const CLIENT_ID = 'admin-portal-app';

const REDIRECT_URI = `${PORTAL_URL}/auth/callback`;

const BRAND_NAME = process.env.BRAND_NAME || 'SaaS Stack';

const BRAND_URL = process.env.BRAND_URL || '';

// The operator's own logo on the login page and in the account console, in place of the
// theme's neutral mark; an app's own logo still wins on its branded pages. The value ends
// up in a CSS url() and an <img src>, so only three forms pass: an http(s) URL, a base64
// data:image URL and a path on this host. Anything else stops the portal at start.
const LOGO_URL_FORMS = [
  /^https?:\/\/[^\s"'()\\]+$/,
  /^data:image\/(png|svg\+xml|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/,
  /^\/(?!\/)[^\s"'()\\]*$/,
];

function parseBrandLogoUrl(value) {
  const url = (value || '').trim();
  if (!url) return '';
  if (!LOGO_URL_FORMS.some((form) => form.test(url))) {
    throw new Error('BRAND_LOGO_URL must be an http(s) URL, a base64 data:image URL or a path starting with a single /');
  }
  return url;
}

const BRAND_LOGO_URL = parseBrandLogoUrl(process.env.BRAND_LOGO_URL);

// ── The operator's identity ────────────────────────────────────────────────
//
// WHO RUNS THIS STACK, IN LAW. The portal serves the stack's imprint, privacy
// notice and platform terms (`/legal/*`, see legal.js) and puts the operator's
// name and links in the footer of every page it renders, the hosted plan page
// included. None of it may be a string in this public repo, so all of it is
// configuration — the same BRAND_* variables the services read through
// `packages/shared/src/config.ts`, mirrored here because the portal is plain
// CommonJS and does not depend on that package.
const ENVIRONMENT = process.env.ENVIRONMENT || 'development';

const BRAND_LEGAL_NAME = (process.env.BRAND_LEGAL_NAME || '').trim();

/**
 * The postal address, one line per entry. Both a real newline and the
 * two-character `\n` count, because an .env file cannot carry a real one.
 */
const BRAND_ADDRESS_LINES = (process.env.BRAND_ADDRESS || '')
  .split(/\\n|\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.length > 0);

const BRAND_EMAIL = (process.env.BRAND_EMAIL || '').trim();

const BRAND_PHONE = (process.env.BRAND_PHONE || '').trim();

const BRAND_REGISTER = (process.env.BRAND_REGISTER || '').trim();

const BRAND_VAT_ID = (process.env.BRAND_VAT_ID || '').trim();

const BRAND_REPRESENTATIVE = (process.env.BRAND_REPRESENTATIVE || '').trim();

// Where the three legal documents live. Empty means THIS portal's own pages,
// which is the default every other service on the stack derives the same way
// (`resolveLegalUrls` in packages/shared): the imprint of a stack nobody has
// pointed elsewhere is /legal/imprint on the auth hostname.
function legalUrl(explicit, path) {
  const value = (explicit || '').trim();
  return value || `${PORTAL_URL.replace(/\/+$/, '')}/legal/${path}`;
}

const LEGAL_URLS = {
  imprint: legalUrl(process.env.BRAND_IMPRINT_URL, 'imprint'),
  privacy: legalUrl(process.env.BRAND_PRIVACY_URL, 'privacy'),
  terms: legalUrl(process.env.BRAND_TERMS_URL, 'terms'),
};

// The operator's OWN wording for the legal pages: `terms.<lang>.md`,
// `privacy.<lang>.md`, `imprint.<lang>.md` in this directory (a mounted
// volume in compose). A document that is not there renders the shipped
// template from admin-portal/legal/ instead, filled from the values above.
const LEGAL_DIR = process.env.LEGAL_DIR || '/etc/saas-stack/legal';

// The version the consent gate names when it asks for the platform terms.
// Printed on the terms page so the document a user reads states the version
// their consent record will carry.
const PLATFORM_TERMS_VERSION = (process.env.PLATFORM_TERMS_VERSION || '').trim();

// REFUSE TO RUN A PRODUCTION STACK THAT CANNOT SAY WHO OPERATES IT. The same
// stance `requireOperatorIdentity` takes in every TypeScript service: a legal
// name, a postal address and an e-mail address are the floor under an imprint
// in every EU member state, and an imprint that is blank is not an imprint.
// Anything but `production` is left alone — a laptop has no imprint duty.
if (ENVIRONMENT === 'production') {
  const missing = [
    ['BRAND_LEGAL_NAME', BRAND_LEGAL_NAME],
    ['BRAND_ADDRESS', BRAND_ADDRESS_LINES.join('')],
    ['BRAND_EMAIL', BRAND_EMAIL],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(
      `Configuration validation failed:\n  ${missing.join(', ')}: required when ENVIRONMENT=production. ` +
        'The imprint, the privacy notice and the footer of every page name the operator, and a ' +
        'production stack that cannot say who operates it must not run.',
    );
  }
}

// THE STACK'S ACCOUNT SURFACE.
//
// Keycloak's own Account Console, which the stack themes (`saas-stack` account
// theme) and Traefik already routes — /realms goes to Keycloak on the same
// hostname this portal is served from. It is where a user changes a password,
// sees and revokes sessions and devices, manages second factors, links and
// unlinks identity providers, edits their personal information, downloads
// their data and deletes their account. NO APP HAS TO BUILD ANY OF IT, and
// neither does this portal — it only has to link to it, which until now it
// did not.
//
// `referrer` and `referrer_uri` are Keycloak's own convention for "where the
// user came from": the console renders a "Back to …" link from them, and the
// account theme's branding script reads `referrer` to colour the page for the
// app that sent the user. referrer_uri has to match one of the client's
// registered redirect URIs or Keycloak drops it.
const ACCOUNT_CONSOLE_URL = accountUrl(`${KEYCLOAK_PUBLIC_URL}/realms/${REALM}`, {
  referrer: CLIENT_ID,
  referrerUri: PORTAL_URL + '/',
});

// Email allowed to auto-claim the super-admin role on first login. If unset, no
// user is auto-promoted — assign the 'super-admin' realm role manually in Keycloak.
const BOOTSTRAP_SUPER_ADMIN_EMAIL = (process.env.BOOTSTRAP_SUPER_ADMIN_EMAIL || '').trim().toLowerCase();

// The settings without which the portal must not start. Without them it would wait for
// Keycloak forever, or run with no way to reach the platform; the release's start check
// relies on every image stopping at once and naming what is missing.
const REQUIRED_SETTINGS = ['PLATFORM_ADMIN_KEY', 'KEYCLOAK_SVC_CLIENT_SECRET'];

function requiredSettingsMissing(env) {
  return REQUIRED_SETTINGS.filter((name) => !(env[name] || '').trim());
}

// What the Keycloak login theme and the account console read from /platform-info.
function platformInfo() {
  return {
    brandName: BRAND_NAME,
    brandUrl: BRAND_URL,
    brandLegalName: BRAND_LEGAL_NAME,
    legalUrls: LEGAL_URLS,
    brandLogoUrl: BRAND_LOGO_URL,
  };
}

module.exports = {
  requiredSettingsMissing,
  parseBrandLogoUrl,
  platformInfo,
  BRAND_LOGO_URL,
  PORT,
  PORTAL_URL,
  PLATFORM_API_URL,
  PLATFORM_ADMIN_KEY,
  KEYCLOAK_URL,
  KEYCLOAK_PUBLIC_URL,
  KEYCLOAK_SVC_CLIENT_ID,
  KEYCLOAK_SVC_CLIENT_SECRET,
  AUTH_GATEWAY_URL,
  PAYGATE_URL,
  PAYGATE_PUBLIC_URL,
  AUTH_GATEWAY_PUBLIC_URL,
  PLATFORM_API_PUBLIC_URL,
  BILLING_PROVIDER,
  STRIPE_PUBLISHABLE_KEY,
  PADDLE_CLIENT_TOKEN,
  PADDLE_ENVIRONMENT,
  SESSION_SECRET,
  SESSION_COOKIE_INSECURE,
  REALM,
  CLIENT_ID,
  REDIRECT_URI,
  ACCOUNT_CONSOLE_URL,
  BRAND_NAME,
  BRAND_URL,
  ENVIRONMENT,
  BRAND_LEGAL_NAME,
  BRAND_ADDRESS_LINES,
  BRAND_EMAIL,
  BRAND_PHONE,
  BRAND_REGISTER,
  BRAND_VAT_ID,
  BRAND_REPRESENTATIVE,
  LEGAL_URLS,
  LEGAL_DIR,
  PLATFORM_TERMS_VERSION,
  BOOTSTRAP_SUPER_ADMIN_EMAIL,
};
