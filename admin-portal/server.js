const querystring = require('node:querystring');
const express = require('express');
const session = require('express-session');

const {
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
  ACCOUNT_CONSOLE_URL,
  BRAND_NAME,
  BRAND_URL,
  BRAND_LEGAL_NAME,
  LEGAL_URLS,
  BOOTSTRAP_SUPER_ADMIN_EMAIL,
  BRAND_EMAIL,
  requiredSettingsMissing,
  platformInfo,
} = require('./config');

// Before anything else loads: a portal without its keys stops here and says which.
{
  const missing = requiredSettingsMissing(process.env);
  if (missing.length > 0) {
    console.error(`Configuration validation failed:\n  ${missing.join(', ')}: required`);
    process.exit(1);
  }
}

const { sleep, escapeHtml } = require('./util');
const {
  platformApi,
  authGatewayApi,
  paygateApi,
  getKeycloakAdminToken,
  getUserAppAccess,
  keycloakIdpApi,
  keycloakRealmApi,
  EVERY_APP_MS,
} = require('./api');
const {
  ensureFreshToken,
  requireAuth,
  requireSuperAdmin,
  checkOperator,
  checkSuperAdminStatus,
} = require('./auth');
const { oidc, loginStore } = require('./oidc');
const { callbackFailure } = require('./auth-callback');
const { referrerFor, createBrandingLookup } = require('./app-referrer');
const { guardRouteParams } = require('./route-params');
const { limitVisitors, visitorKey } = require('./visitor-limit');
const { sameOriginForms } = require('./same-origin');
const { returnPath } = require('./return-path');
const { SessionStore } = require('./session-store');
const { registerWidgetsBundle } = require('./widgets-bundle');
const { registerOrderStep } = require('./order-step');
const {
  CSS,
  layout,
  renderFlash,
  mcpCard,
  appMailCard,
  appTermsCard,
  userConsentsCard,
  licenseRootsCard,
  licenseRootExportForm,
} = require('./views');
const {
  userDirectoryPage,
  userDetailPage,
  subscriptionActionPage,
  subscriptionActionsFor,
  SUBSCRIPTION_ACTIONS,
} = require('./directory');
const { subscriptionsPage, transactionsPage } = require('./overview');
const {
  statusCell,
  suspensionBanner,
  suspensionCard,
  deleteSuspendedField,
  deletionOrder,
  protectedReason,
  registerSuspensionRoutes,
} = require('./suspension');
const { signInPolicyCard, parsePolicyForm } = require('./policy');
const { planPage, planUnavailable } = require('./plan');
const { registerCancelRoutes } = require('./cancel');
const { registerOrderRoutes } = require('./order');
const { registerLicenseRoutes } = require('./license');
const { legalPage, resolveLanguage, DOCUMENTS: LEGAL_DOCUMENTS } = require('./legal');
const { bootstrap } = require('./bootstrap');
const { registerIdentityProviderRoutes } = require('./identity-providers');
const { registerAppleSignInRoutes, APPLE_CALLBACK_PATH } = require('./apple-signin');
const {
  addAppCard,
  apiKeysCard,
  pendingAppPage,
  registerAppKeyRoutes,
  statusBadge: appStatusBadge,
} = require('./app-keys');

// The addresses an app is told to use, on the Add app key page and a pending
// app's setup block: the PUBLIC ones, since the app runs outside this network.
const STACK_PUBLIC_URLS = {
  platform: PLATFORM_API_PUBLIC_URL,
  paygate: PAYGATE_PUBLIC_URL,
  gateway: AUTH_GATEWAY_PUBLIC_URL,
  issuer: `${KEYCLOAK_PUBLIC_URL}/realms/${REALM}`,
};





















// ── The user's own apps ─────────────────────────────────────────────────────

/**
 * The hub, for one signed-in user.
 *
 * Two filters, and they answer different questions:
 *
 *   `config.showInHub` is the OPERATOR's: does this app belong on a hub page
 *   at all? An internal tool or a staging deployment does not.
 *
 *   `app_access_<appId>` is the USER's: have they ever signed into it? This
 *   is the one that was missing. Without it the hub listed every app the
 *   operator runs to every person who logged in, which is both a wrong answer
 *   — these are not their apps — and an inventory of the operator's estate
 *   handed to anyone who can create an account.
 *
 * Returns rendered HTML and a count, because the caller has to say something
 * different when the answer is "none" and something different again when the
 * lookup failed.
 */
async function renderUserApps(userId) {
  const [appsRes, access] = await Promise.all([
    platformApi('GET', '/api/v1/apps'),
    getUserAppAccess(userId),
  ]);

  if (access === null) {
    return { html: '', count: 0, unavailable: true };
  }

  const appsList = appsRes.ok ? (appsRes.data?.apps || []) : [];
  const mine = appsList.filter(
    (a) => a.domain && a.config?.showInHub && access.has(a.appId),
  );

  // Each card carries the app AND the way to its plan. The plan link is the
  // whole point of the hosted page existing: a customer who wants to change
  // what they pay should not have to find the app, sign into it, and hope it
  // built a billing screen.
  const html = mine.map((a) => {
    const url = `https://${a.domain}`;
    const planUrl = `/apps/${encodeURIComponent(a.appId)}/plan`;
    return `
      <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:1rem;">
        <a href="${escapeHtml(url)}" target="_blank" rel="noopener" style="text-decoration:none;flex:1;">
          <h3 style="margin-bottom:0.15rem;">${escapeHtml(a.displayName || a.appId)}</h3>
          <span class="text-muted text-sm">${escapeHtml(a.domain)}</span>
        </a>
        <a href="${escapeHtml(planUrl)}" class="btn btn-sm btn-outline" data-testid="manage-plan">Manage plan</a>
        <a href="${escapeHtml(url)}" target="_blank" rel="noopener" style="color:#818cf8;font-size:1.2rem;">&rarr;</a>
      </div>`;
  }).join('');

  return { html, count: mine.length, unavailable: false };
}

/** The Applications section of the hub, including its empty and error states. */
function appsSection(result) {
  if (result.unavailable) {
    return `
      <div class="section" style="max-width:600px;margin:0 auto;">
        <h2 class="text-center" style="margin-bottom:1rem;">Applications</h2>
        <p class="text-muted text-center">Your applications could not be loaded just now. Try again in a moment.</p>
      </div>`;
  }
  if (result.count === 0) {
    return `
      <div class="section" style="max-width:600px;margin:0 auto;">
        <h2 class="text-center" style="margin-bottom:1rem;">Applications</h2>
        <p class="text-muted text-center">
          You are not signed in to any applications yet. Once you sign in to one, it appears here.
        </p>
      </div>`;
  }
  return `
    <div class="section" style="max-width:600px;margin:0 auto;">
      <h2 class="text-center" style="margin-bottom:1rem;">Your applications</h2>
      ${result.html}
    </div>`;
}

// ── Express App ─────────────────────────────────────────────────────────────
const app = express();
// Behind the Caddy TLS gate + Traefik: trust the proxy so `secure` cookies are
// sent (Express sees the X-Forwarded-Proto=https from the edge).
app.set('trust proxy', 1);
// One visitor's flood must not cost the others anything (visitor-limit.js).
app.use(limitVisitors());
// Forms come from the portal's own pages (same-origin.js). Apple's answer to a
// sign-in is the one post from elsewhere; Keycloak checks the `state` in it.
app.use(sameOriginForms(PORTAL_URL, [APPLE_CALLBACK_PATH], (req, res) => res.status(403).send(layout(
  'Not accepted',
  '<div class="alert alert-error">This form did not come from this site, so nothing was changed. Open the page here and send it again.</div>',
  null,
))));
// A compressed body is refused with 415: no browser sends one, and the parser runs
// before every sign-in check.
app.use(express.urlencoded({ extended: false, inflate: false }));
// A field is one text, and a form without fields is an empty one: only a request
// that no page of the portal sends is anything else. The scopes of an API key are
// the one list (app-keys.js).
const oneTextEach = (fields) => Object.fromEntries(
  Object.entries(fields || {}).map(([name, value]) => [name, Array.isArray(value) && name !== 'scopes' ? value.at(-1) : value]),
);
app.set('query parser', (query) => oneTextEach(querystring.parse(query)));
app.use((req, _res, next) => {
  req.body = oneTextEach(req.body);
  next();
});
const SECURE_COOKIE = SESSION_COOKIE_INSECURE !== 'true';
const sessions = new SessionStore();
app.use(session({
  store: sessions,
  // The prefix makes the browser refuse this cookie from any other host: the
  // apps on the hosts beside this one could set it for the whole domain. It
  // needs a Secure cookie, so plain HTTP has the name without it.
  name: SECURE_COOKIE ? '__Host-portal' : 'portal',
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    // Secure unless explicitly opted out. Over plain HTTP a Secure cookie is
    // never sent back, so the OAuth state check fails and the portal cannot be
    // signed into at all — which made it impossible to run locally without
    // standing up TLS first. The opt-out is deliberately ugly to type and
    // defaults off, so it cannot be reached by accident in a deployment.
    secure: SECURE_COOKIE,
    httpOnly: true,     // not readable from JS
    sameSite: 'lax',    // CSRF hardening while allowing top-level OAuth redirects
    maxAge: 24 * 60 * 60 * 1000,
  },
}));

// Every route parameter is checked before a handler puts it into an admin-key
// call (route-params.js).
guardRouteParams(app, (req, res) => res.status(404).send(layout(
  'Not found',
  '<div class="alert alert-error">Not found.</div>',
  req.session && req.session.user,
)));

// Flash messages
app.use((req, res, next) => {
  res.locals.flash = req.session.flash || null; // text; renderFlash escapes it
  delete req.session.flash;
  next();
});

// ── Public Routes ───────────────────────────────────────────────────────────
app.get('/', async (req, res) => {
  const user = req.session.user;
  if (user && req.session.isSuperAdmin) return res.redirect('/dashboard');

  // Signed out there is no "your apps" to answer with, and the operator's
  // list of applications is not public information — it is an inventory of
  // what they run, free to anyone who loads the page. So the hub is only a
  // hub once somebody has said who they are.
  let apps = null;
  if (user) {
    try {
      apps = await renderUserApps(user.sub);
    } catch (err) {
      console.error('Hub error:', err.message);
      apps = { html: '', count: 0, unavailable: true };
    }
  }

  const actionBtn = user
    ? `<a href="${escapeHtml(ACCOUNT_CONSOLE_URL)}" class="btn btn-primary" style="padding:0.9rem 2.5rem;font-size:1rem;">Manage your account</a>
       <a href="/account" class="btn btn-outline" style="padding:0.9rem 2rem;font-size:1rem;margin-left:0.5rem;" data-testid="your-account">Your data &amp; deletion</a>`
    : `<a href="/auth/login" class="btn btn-primary" style="padding:0.9rem 2.5rem;font-size:1rem;">Login</a>`;

  const content = `
    <div class="hero">
      <h1>Welcome to ${escapeHtml(BRAND_NAME)}${user ? `, ${escapeHtml(user.given_name || user.name || user.preferred_username)}` : ''}</h1>
      <p>Your hub for ${escapeHtml(BRAND_NAME)} applications.</p>
      ${actionBtn}
    </div>
    ${apps ? appsSection(apps) : ''}`;
  res.send(layout('Home', content, user));
});

// ── The legal pages ─────────────────────────────────────────────────────────
//
// Public, no session, no auth: an imprint that needs a sign-in is not an
// imprint. Cacheable for a few minutes — the documents change by editing a
// mounted file, which legal.js re-reads within ten seconds — and negotiated
// on Accept-Language, so `Vary` says so. The list of applications the
// documents name is read from platform-api and cached, so a page load does
// not cost an API call on every hit and a platform-api outage still renders
// the documents (with the list falling back to a generic sentence).
let legalAppsCache = { at: 0, apps: [] };
async function legalApps() {
  if (Date.now() - legalAppsCache.at < 5 * 60 * 1000) return legalAppsCache.apps;
  try {
    const appsRes = await platformApi('GET', '/api/v1/apps');
    const list = appsRes.ok ? (appsRes.data?.apps || []) : legalAppsCache.apps;
    // Only the applications the operator shows on the hub: the legal pages
    // are public, and an app hidden from the hub is not to be advertised on
    // them either.
    legalAppsCache = { at: Date.now(), apps: list.filter((a) => a.domain && a.config?.showInHub) };
  } catch (err) {
    console.error('Legal pages: could not list apps:', err.message);
    legalAppsCache.at = Date.now();
  }
  return legalAppsCache.apps;
}

app.get('/legal', (req, res) => {
  const lang = resolveLanguage(req.query.lang, req.headers['accept-language']);
  res.redirect(302, `/legal/imprint?lang=${lang}`);
});

const NO_SUCH_DOCUMENT = {
  en: 'There is no such document.', de: 'Dieses Dokument gibt es nicht.',
  fr: 'Ce document n’existe pas.', es: 'Este documento no existe.',
};

app.get('/legal/:doc', async (req, res) => {
  const doc = String(req.params.doc || '').toLowerCase();
  const lang = resolveLanguage(req.query.lang, req.headers['accept-language']);
  const missing = () => res.status(404).send(layout('Not found', `<div class="alert alert-error">${NO_SUCH_DOCUMENT[lang] || NO_SUCH_DOCUMENT.en}</div>`, req.session.user, { lang }));
  if (!Object.prototype.hasOwnProperty.call(LEGAL_DOCUMENTS, doc)) {
    missing();
    return;
  }
  const page = legalPage(doc, lang, await legalApps());
  if (!page) {
    missing();
    return;
  }
  res.set('Cache-Control', 'public, max-age=300');
  res.set('Vary', 'Accept-Language');
  res.set('Content-Language', page.lang);
  res.send(layout(page.title, page.content, req.session.user, { lang: page.lang }));
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'admin-portal', realm: REALM });
});

// Public platform info endpoint (for Keycloak login page branding)
app.get('/platform-info', (req, res) => {
  res.json(platformInfo());
});

// Public branding endpoint for per-client login customization: an app's own
// client `<appId>-app`, or a client the gateway says is that app's CLI client
// (app-referrer.js createBrandingLookup). Anything else, `{}`.
const brandingFor = createBrandingLookup({ gatewayApi: authGatewayApi });
app.get('/branding/:clientId', async (req, res) => {
  try {
    res.json(await brandingFor(req.params.clientId));
  } catch (err) {
    console.error('Branding endpoint error:', err.message);
    res.json({});
  }
});

// ── Auth Routes ─────────────────────────────────────────────────────────────
//
// Three thin routes over `@saas-stack/oidc`. The portal no longer assembles an
// authorization URL, exchanges a code, or decides whether an ID token is real:
// that is one implementation now, shared with test-app, tested in
// `packages/oidc/test`, and it sends PKCE and a nonce, which the code it
// replaced did not.
app.get('/auth/login', async (req, res) => {
  try {
    // The page the visitor asked for before being sent here (see
    // auth.js loginUrlFor), if it is one of the portal's own (return-path.js).
    req.session.returnTo = returnPath(req.query.next);
    req.session.visitor = visitorKey(req); // session-store.js counts by it
    // On the way to an app's plan page, the login page wears that app's look
    // (app-referrer.js).
    const referrer = referrerFor(req.session.returnTo);
    const { url } = await oidc.createAuthorizationRequest(loginStore(req), referrer ? { extraParams: { referrer } } : {});
    res.redirect(url);
  } catch (err) {
    console.error('Auth login error:', err);
    res.status(500).send(layout('Error', '<div class="alert alert-warning">Sign-in is unavailable right now. <a href="/">Try again</a></div>', null));
  }
});

app.get('/auth/callback', async (req, res) => {
  try {
    // state, PKCE verifier, code exchange, then the ID token's signature,
    // issuer, audience, expiry and nonce. Any of them failing throws.
    const { tokens, user } = await oidc.handleCallback(loginStore(req), req.query);

    // Check / assign super-admin role
    const adminToken = await getKeycloakAdminToken();
    const isSuperAdmin = await checkSuperAdminStatus(user.sub, adminToken, user.email, user.email_verified === true);

    // Signed in means a new session: an id that existed before could be known
    // to somebody else, and what the last person left in it is not this one's.
    const { returnTo } = req.session;
    await new Promise((resolve, reject) => {
      req.session.regenerate((err) => (err ? reject(err) : resolve()));
    });

    req.session.user = {
      sub: user.sub,
      email: user.email,
      name: user.name,
      given_name: user.given_name,
      family_name: user.family_name,
      preferred_username: user.preferred_username,
      isSuperAdmin,
    };
    req.session.accessToken = tokens.access_token;
    req.session.refreshToken = tokens.refresh_token;
    req.session.idToken = tokens.id_token;
    req.session.isSuperAdmin = isSuperAdmin;
    if (isSuperAdmin) req.session.operatorSeenAt = Date.now();

    // Back to the page that sent them to sign in, when there was one; it was
    // validated as a same-origin path when it was stored.
    res.redirect(returnTo || (isSuperAdmin ? '/dashboard' : '/'));
  } catch (err) {
    // A callback that never belonged to a login here is the user's problem to
    // retry (400) -- or no problem at all when another tab already signed
    // them in; a realm that refused us, or anything else, is ours (500).
    const failure = callbackFailure(err, req.session);
    if (failure) {
      console.warn('Auth callback rejected:', err.code, err.message, failure.redirect ? '(already signed in; continuing)' : '');
      if (failure.redirect) return res.redirect(failure.redirect);
      return res.status(failure.status).send(layout('Sign-in', `<div class="alert alert-warning">${failure.message}</div>`, null));
    }
    if (err.code === 'token_request_failed') {
      console.error('Token exchange failed:', err.status, err.details);
      return res.status(500).send(layout('Error', '<div class="alert alert-warning">Authentication failed. <a href="/">Try again</a></div>', null));
    }
    console.error('Auth callback error:', err);
    res.status(500).send(layout('Error', `<div class="alert alert-warning">Authentication error: ${escapeHtml(err.message)}. <a href="/">Try again</a></div>`, null));
  }
});

app.get('/auth/logout', async (req, res) => {
  // Read the hint before destroying the session it lives on.
  const idTokenHint = req.session.idToken;
  let url;
  try {
    url = await oidc.logoutUrl({ postLogoutRedirectUri: PORTAL_URL, idTokenHint });
  } catch (err) {
    // Discovery is down; the local session still has to end.
    console.error('Logout URL error:', err.message);
    url = PORTAL_URL;
  }
  req.session.destroy(() => res.redirect(url));
});

// ── Dashboard ───────────────────────────────────────────────────────────────
require('./account').registerAccountRoutes(app);

app.get('/dashboard', requireAuth, checkOperator, async (req, res) => {
  const user = req.session.user;
  const flash = renderFlash(res.locals.flash);

  if (req.session.isSuperAdmin) {
    // Super admin: show app overview cards
    try {
      const appsRes = await platformApi('GET', '/api/v1/apps');
      const appsList = appsRes.ok ? (appsRes.data?.apps || []) : [];

      const appCards = appsList.map(app => `
        <a href="/apps/${escapeHtml(app.appId)}" style="text-decoration:none;">
          <div class="card" style="cursor:pointer;transition:border-color 0.2s;">
            <h3>${escapeHtml(app.displayName || app.appId)}</h3>
            <p class="text-muted text-sm">ID: ${escapeHtml(app.appId)}</p>
            ${appStatusBadge(app.status)}
          </div>
        </a>
      `).join('');

      const content = `
        ${flash}
        <div class="section">
          <h1>Welcome, ${escapeHtml(user.given_name || user.preferred_username || 'Admin')}!</h1>
          <p class="text-muted">Super admin dashboard &mdash; manage all SaaS applications.</p>
        </div>
        <div class="section">
          <h2>Across every app</h2>
          <div class="grid-3">
            <a href="/users" style="text-decoration:none;"><div class="card"><h3>Users</h3><p class="text-muted text-sm" style="margin-bottom:0;">Every account on the stack, how it registered, which apps it is in.</p></div></a>
            <a href="/subscriptions" style="text-decoration:none;" data-testid="hub-subscriptions"><div class="card"><h3>Subscriptions</h3><p class="text-muted text-sm" style="margin-bottom:0;">Every plan on the stack, what it pays a month, and the provider's record behind it.</p></div></a>
            <a href="/transactions" style="text-decoration:none;" data-testid="hub-transactions"><div class="card"><h3>Transactions</h3><p class="text-muted text-sm" style="margin-bottom:0;">The ledger of every charge, purchase and refund, across every app.</p></div></a>
          </div>
        </div>
        <div class="section">
          <h2>Applications</h2>
          ${appsList.length > 0 ? `<div class="grid-2">${appCards}</div>` : '<p class="text-muted">No applications registered yet.</p>'}
        </div>`;
      res.send(layout('Dashboard', content, user));
    } catch (err) {
      console.error('Dashboard error:', err);
      res.send(layout('Dashboard', `${flash}<div class="alert alert-error">Failed to load dashboard: ${escapeHtml(err.message)}</div>`, user));
    }
  } else {
    // Normal user: their own apps, and the way to their account.
    try {
      const apps = await renderUserApps(user.sub);

      const content = `
        ${flash}
        <div class="section">
          <h1>Welcome, ${escapeHtml(user.given_name || user.preferred_username || 'User')}!</h1>
          <p class="text-muted">
            Your password, sign-in devices, linked accounts and personal data all live in
            <a href="${escapeHtml(ACCOUNT_CONSOLE_URL)}">your account</a>.
          </p>
        </div>
        ${appsSection(apps)}`;
      res.send(layout('Dashboard', content, user));
    } catch (err) {
      console.error('Dashboard error:', err);
      res.send(layout('Dashboard', `${flash}<div class="alert alert-error">Failed to load dashboard: ${escapeHtml(err.message)}</div>`, user));
    }
  }
});

// ── Apps List ────────────────────────────────────────────────────────────────
app.get('/apps', requireSuperAdmin, async (req, res) => {
  try {
    const appsRes = await platformApi('GET', '/api/v1/apps');
    const appsList = appsRes.ok ? (appsRes.data?.apps || []) : [];

    const rows = appsList.map(app => `
      <tr>
        <td style="color:#fff;">${escapeHtml(app.appId)}</td>
        <td>${escapeHtml(app.displayName || '\u2014')}</td>
        <td>${appStatusBadge(app.status)}</td>
        <td class="text-sm">${app.createdAt ? new Date(app.createdAt).toLocaleDateString() : '\u2014'}</td>
        <td><a href="/apps/${escapeHtml(app.appId)}" class="btn btn-sm btn-outline">View</a></td>
      </tr>
    `).join('');

    const content = `
      <div class="section">
        <h1>Applications</h1>
        <p class="text-muted">All registered SaaS applications, and the ones added here that have not registered yet.</p>
      </div>
      ${renderFlash(res.locals.flash)}
      ${addAppCard()}
      <div class="card">
        ${appsList.length > 0 ? `
          <table>
            <thead><tr><th>App ID</th><th>Display Name</th><th>Status</th><th>Created</th><th></th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        ` : '<p class="text-muted">No applications registered yet.</p>'}
      </div>`;
    res.send(layout('Apps', content, req.session.user));
  } catch (err) {
    console.error('Apps list error:', err);
    res.send(layout('Apps', `<div class="alert alert-error">Failed to load apps: ${escapeHtml(err.message)}</div>`, req.session.user));
  }
});

// ── The hosted plan page ────────────────────────────────────────────────────
//
// `requireAuth`, NOT `requireSuperAdmin`: every other `/apps/:appId/...` route
// in this file is an operator screen, and this one is the opposite — it is the
// app's own customer looking at their own subscription. Express matches on the
// full path, so it does not collide with the operator's `/apps/:appId`.
//
// Authorisation is the same test the hub uses: `app_access_<appId>`, the
// attribute the auth-gateway stamps when a user first completes a sign-in to
// an app. Without it, anyone with an account on the stack could open a plan
// page for any app the operator runs — which would create a free subscription
// row for them there (the endpoints ensure one) and hand out the operator's
// app inventory besides.
function appsUnavailable(res, user) {
  return res.status(503).send(layout(
    'Plan',
    planUnavailable('Your applications could not be loaded just now. Try again in a moment.'),
    user,
  ));
}

app.get('/apps/:appId/plan', requireAuth, async (req, res) => {
  const { appId } = req.params;
  const user = req.session.user;

  try {
    if (!PAYGATE_PUBLIC_URL) {
      // Every billing call on this page is made by the browser, so a PayGate
      // address that only resolves inside the compose network cannot serve it.
      // Say that, rather than rendering a page whose every button fails.
      console.error('[plan] PAYGATE_PUBLIC_URL is not set — the hosted plan page cannot be served');
      return res.status(503).send(layout(
        'Plan',
        planUnavailable('This page is not available: the stack has no browser-facing PayGate URL configured (PAYGATE_PUBLIC_URL).'),
        user,
      ));
    }

    const access = await getUserAppAccess(user.sub);
    if (access === null) return appsUnavailable(res, user);
    if (!access.has(appId)) {
      // Deliberately the same answer as an app that does not exist. Telling a
      // stranger apart from a non-existent app tells them what the operator
      // runs.
      return res.status(404).send(layout(
        'Not found',
        planUnavailable('No such application, or you are not signed in to it.'),
        user,
      ));
    }

    const [appRes, themeRes] = await Promise.all([
      platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}`),
      authGatewayApi('GET', `/api/v1/${encodeURIComponent(appId)}/theme`),
    ]);

    if (!appRes.ok && appRes.status !== 404) return appsUnavailable(res, user);
    if (!appRes.ok || !appRes.data) {
      return res.status(404).send(layout(
        'Not found',
        planUnavailable('No such application, or you are not signed in to it.'),
        user,
      ));
    }

    const appRecord = appRes.data;
    // The same document `/branding/:clientId` serves to the Keycloak login
    // theme, so an app that themed its sign-in screen has themed this page.
    // A theme that will not load is not worth failing the page over — the
    // widgets' own defaults are a working, if unbranded, design.
    const theme = (themeRes.ok && (themeRes.data?.data || themeRes.data)) || {};

    const checkoutConfig = BILLING_PROVIDER === 'stripe'
      ? { provider: 'stripe', publishableKey: STRIPE_PUBLISHABLE_KEY }
      : { provider: 'paddle', clientToken: PADDLE_CLIENT_TOKEN, environment: PADDLE_ENVIRONMENT };

    // A licence only shows up for apps that issue them; a 404 is the usual answer.
    const licenseRes = await paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(user.sub)}/license`).catch(() => null);

    res.send(planPage({
      hasLicense: Boolean(licenseRes && licenseRes.ok && licenseRes.data && licenseRes.data.data),
      appId,
      // The theme's displayName wins: it is what the app tells its users it is
      // called, and it is what the login page already says.
      appName: theme.displayName || appRecord.displayName || appId,
      appDomain: appRecord.domain || '',
      theme,
      portalUrl: PORTAL_URL,
      paygateUrl: PAYGATE_PUBLIC_URL,
      authGatewayUrl: AUTH_GATEWAY_PUBLIC_URL,
      userToken: req.session.accessToken,
      checkoutConfig,
      platformName: BRAND_NAME,
      brandUrl: BRAND_URL,
      legalName: BRAND_LEGAL_NAME,
      legalUrls: LEGAL_URLS,
      portalNotice: req.query.portal === 'none' || req.query.portal === 'error' ? req.query.portal : '',
      // Credits are a section only for an app that sells any: an app with
      // tiers and nothing else would otherwise draw an empty balance sheet and
      // an empty shop under its catalogue.
      hasCredits: Boolean(
        (appRecord.config?.billing?.creditTypes || []).length || (appRecord.config?.billing?.creditPacks || []).length,
      ),
      // Where the widgets' error modal points: the app's own support address,
      // else the operator's -- never the library's placeholder.
      brandEmail: BRAND_EMAIL,
    }));
  } catch (err) {
    console.error('[plan] Plan page error:', err);
    res.status(500).send(layout('Plan', planUnavailable(`Could not load your plan: ${err.message}`), user));
  }
});

// POST /apps/:appId/billing-portal — "Payment method & invoices" on the plan page.
//
// Opens a session at the payment provider's own portal for the SIGNED-IN
// user on THIS app, through PayGate's app-scoped route with the platform key,
// and sends the browser there. The provider returns the customer to the plan
// page: PayGate accepts a `return_url` only on an origin the app declared or
// on the stack's own, which this is. The user is never asked for anything —
// the customer is derived from their subscription row, so nobody can open a
// portal for somebody else by editing a form.
// The button's target is POST-only. A reload, a bookmark or the way back
// from a sign-in lands here as a GET, which used to be Express' bare "Cannot
// GET": the plan page, where the button is, is the answer.
app.get('/apps/:appId/billing-portal', (req, res) => {
  res.redirect(303, `/apps/${encodeURIComponent(req.params.appId)}/plan`);
});

app.post('/apps/:appId/billing-portal', requireAuth, async (req, res) => {
  const { appId } = req.params;
  const user = req.session.user;
  const planUrl = `${PORTAL_URL}/apps/${encodeURIComponent(appId)}/plan`;

  try {
    const access = await getUserAppAccess(user.sub);
    if (access === null) return appsUnavailable(res, user);
    if (!access.has(appId)) {
      // The same answer the plan page gives a stranger: nothing to see.
      return res.status(404).send(layout(
        'Not found',
        planUnavailable('No such application, or you are not signed in to it.'),
        user,
      ));
    }

    const result = await paygateApi(
      'POST',
      `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(user.sub)}/billing-portal`,
      { return_url: planUrl },
    );
    if (!result.ok) {
      console.error('[plan] billing portal refused:', result.status, JSON.stringify(result.data).slice(0, 300));
      return res.redirect(`${planUrl}?portal=error`);
    }
    const portalUrl = result.data?.data?.portal_url;
    if (!portalUrl) {
      // Not a paying customer yet: there is no card and no invoice to show.
      return res.redirect(`${planUrl}?portal=none`);
    }
    return res.redirect(portalUrl);
  } catch (err) {
    console.error('[plan] billing portal error:', err);
    return res.redirect(`${planUrl}?portal=error`);
  }
});

// ── App Detail ──────────────────────────────────────────────────────────────
app.get('/apps/:appId', requireSuperAdmin, async (req, res) => {
  // The app's terms document, from platform-api. Never fatal: a page that
  // refuses to render because one card could not be filled is worse than a
  // page with one card missing.
  let appTerms = [];
  const { appId } = req.params;
  try {
    try {
      const termsRes = await platformApi('GET', `/api/v1/apps/${encodeURIComponent(req.params.appId)}/consent`);
      // The LIST, because an app may declare more than one document. The
      // route still answers `document` as the list's head for older readers.
      if (termsRes.ok) appTerms = (termsRes.data || {}).documents || [];
    } catch (err) {
      console.error('Consent card error:', err.message);
    }
    const [appRes, billingRes] = await Promise.all([
      platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}`),
      paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/billing/config`),
    ]);

    if (!appRes.ok) {
      return res.send(layout('App Not Found', `<div class="alert alert-error">App "${escapeHtml(appId)}" not found.</div>`, req.session.user));
    }

    const appData = appRes.data || {};
    const keysRes = await platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}/api-keys`);
    const appKeys = keysRes.ok ? (keysRes.data?.apiKeys || []) : [];

    // Added on /apps and not registered yet: no client, no billing, no
    // users. Its own page says what it is waiting for and how to finish it.
    if (appData.status === 'pending') {
      return res.send(layout(`App: ${appId}`, pendingAppPage({
        app: appData,
        keys: appKeys,
        urls: STACK_PUBLIC_URLS,
        flash: renderFlash(res.locals.flash),
      }), req.session.user));
    }

    const billingConfigs = billingRes.ok ? (billingRes.data?.data || []) : [];

    // Fetch OIDC client secret from Keycloak
    let clientSecret = '';
    try {
      const kcToken = await getKeycloakAdminToken();
      const kcHeaders = { Authorization: `Bearer ${kcToken}` };
      const clientsRes = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/clients?clientId=${encodeURIComponent(appId + '-app')}`, { headers: kcHeaders });
      const clients = await clientsRes.json();
      if (clients.length > 0) {
        const secretRes = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/clients/${clients[0].id}/client-secret`, { headers: kcHeaders });
        const secretData = await secretRes.json();
        clientSecret = secretData.value || '';
      }
    } catch (err) {
      console.error('Failed to fetch client secret:', err.message);
    }

    const tierRows = billingConfigs.map(c => {
      const cd = c.config_data || {};
      return `
        <tr>
          <td style="color:#fff;">${escapeHtml(c.config_key)}</td>
          <td>${escapeHtml(cd.displayName?.en || cd.displayName || '\u2014')}</td>
          <td>${escapeHtml(cd.monthlyPrice ? cd.monthlyPrice + ' ' + (cd.currency || '') : 'Free')}</td>
        </tr>`;
    }).join('');

    const content = `
      <div class="section">
        <h1>${escapeHtml(appData.displayName || appId)}</h1>
        <p class="text-muted">App ID: <code>${escapeHtml(appId)}</code></p>
        <a href="/apps" class="btn btn-sm btn-outline">&larr; Back to Apps</a>
      </div>
      ${renderFlash(res.locals.flash)}

      <div class="grid-2 section">
        <div class="card">
          <h3>Info</h3>
          <table>
            <tr><td style="color:#6b7280;width:120px;">Status</td><td>${appStatusBadge(appData.status)}</td></tr>
            <tr><td style="color:#6b7280;">Created</td><td style="color:#fff;">${appData.createdAt ? new Date(appData.createdAt).toLocaleString() : '\u2014'}</td></tr>
            <tr><td style="color:#6b7280;">OIDC Client</td><td><code style="font-size:0.85rem;color:#fff;">${escapeHtml(appId + '-app')}</code></td></tr>
            <tr><td style="color:#6b7280;">Client Secret</td><td>${clientSecret ? `<code style="font-size:0.85rem;color:#fff;">${escapeHtml(clientSecret)}</code>` : '<span class="text-muted">\u2014</span>'}</td></tr>
          </table>
        </div>
        <div class="card">
          <h3>Quick Links</h3>
          <div style="display:flex;flex-direction:column;gap:0.5rem;margin-top:0.5rem;">
            <a href="/apps/${escapeHtml(appId)}/users" class="btn btn-sm btn-outline">Users</a>
            <a href="/apps/${escapeHtml(appId)}/transactions" class="btn btn-sm btn-outline">Transactions</a>
            <a href="/apps/${escapeHtml(appId)}/webhooks" class="btn btn-sm btn-outline">Webhook Events</a>
          </div>
          <div style="margin-top:1rem;padding-top:1rem;border-top:1px solid #3a3f44;">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <div>
                <span class="text-sm" style="color:#9ca3af;">Hub Visibility</span><br>
                <span class="badge ${appData.config?.showInHub ? 'badge-active' : 'badge-free'}">${appData.config?.showInHub ? 'Visible' : 'Hidden'}</span>
              </div>
              <form method="POST" action="/apps/${escapeHtml(appId)}/toggle-hub">
                <button type="submit" class="btn btn-sm ${appData.config?.showInHub ? 'btn-warning' : 'btn-success'}">${appData.config?.showInHub ? 'Hide from Hub' : 'Show in Hub'}</button>
              </form>
            </div>
          </div>
          <div style="margin-top:1rem;padding-top:1rem;border-top:1px solid #3a3f44;">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <div>
                <span class="text-sm" style="color:#9ca3af;">Accept New Users</span><br>
                <span class="badge ${appData.config?.acceptNewUsers === false ? 'badge-free' : 'badge-active'}">${appData.config?.acceptNewUsers === false ? 'Closed' : 'Open'}</span>
              </div>
              <form method="POST" action="/apps/${escapeHtml(appId)}/toggle-accept-users">
                <button type="submit" class="btn btn-sm ${appData.config?.acceptNewUsers === false ? 'btn-success' : 'btn-warning'}">${appData.config?.acceptNewUsers === false ? 'Open Registration' : 'Close Registration'}</button>
              </form>
            </div>
          </div>
        </div>
      </div>

      <div class="section">
        <h2>API Keys</h2>
        ${apiKeysCard({ appId, keys: appKeys })}
      </div>

      <div class="section">
        <h2>MCP Authorization</h2>
        <div class="card">
          ${mcpCard(appId, appData.config?.mcp)}
        </div>
      </div>

      <div class="section">
        <h2>Transactional Mail</h2>
        <div class="card">
          ${appMailCard(appData.config?.email)}
        </div>
      </div>

      <div class="section">
        <h2>Terms &amp; Consent</h2>
        <div class="card">
          ${appTermsCard(appId, appData.config?.consents ?? appData.config?.terms, appTerms)}
        </div>
      </div>

      <div class="section">
        <h2>GDPR Integration</h2>
        <div class="card">
          <table>
            <tr><td style="color:#6b7280;width:160px;">Delete Endpoint</td><td style="color:#fff;">${appData.config?.gdpr?.deleteUserUrl ? `<code style="font-size:0.85rem;">${escapeHtml(appData.config.gdpr.deleteUserUrl)}</code>` : '<span class="text-muted">Not configured</span>'}</td></tr>
            <tr><td style="color:#6b7280;">Export Endpoint</td><td style="color:#fff;">${appData.config?.gdpr?.exportUserDataUrl ? `<code style="font-size:0.85rem;">${escapeHtml(appData.config.gdpr.exportUserDataUrl)}</code>` : '<span class="text-muted">Not configured</span>'}</td></tr>
            <tr><td style="color:#6b7280;">Suspend Endpoint</td><td style="color:#fff;" data-testid="gdpr-suspend-endpoint">${appData.config?.gdpr?.suspendUserUrl ? `<code style="font-size:0.85rem;">${escapeHtml(appData.config.gdpr.suspendUserUrl)}</code>` : '<span class="text-muted">Not configured &mdash; the app is not told when a user is suspended</span>'}</td></tr>
            <tr><td style="color:#6b7280;">Webhook Secret</td><td>${appData.config?.gdpr?.webhookSecret ? '<span class="badge badge-active">Configured</span>' : '<span class="badge badge-free">Not configured</span>'}</td></tr>
          </table>
        </div>
      </div>

      ${billingConfigs.length > 0 ? `
      <div class="section">
        <h2>Billing Tiers</h2>
        <div class="card">
          <table>
            <thead><tr><th>Key</th><th>Name</th><th>Price</th></tr></thead>
            <tbody>${tierRows}</tbody>
          </table>
        </div>
      </div>` : ''}`;
    res.send(layout(`App: ${appId}`, content, req.session.user));
  } catch (err) {
    console.error('App detail error:', err);
    res.send(layout('App Error', `<div class="alert alert-error">Failed to load app: ${escapeHtml(err.message)}</div>`, req.session.user));
  }
});

// ── App Hub Visibility Toggle ────────────────────────────────────────────────
app.post('/apps/:appId/toggle-hub', requireSuperAdmin, async (req, res) => {
  const { appId } = req.params;
  try {
    const appRes = await platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}`);
    if (!appRes.ok) {
      req.session.flash = { type: 'warning', message: 'App not found.' };
      return res.redirect('/apps');
    }
    const currentConfig = appRes.data?.config || {};
    const newShowInHub = !currentConfig.showInHub;
    await platformApi('PATCH', `/api/v1/apps/${encodeURIComponent(appId)}`, {
      config: { ...currentConfig, showInHub: newShowInHub },
    });
    req.session.flash = { type: 'success', message: `App is now ${newShowInHub ? 'visible on' : 'hidden from'} the hub.` };
  } catch (err) {
    console.error('Toggle hub error:', err);
    req.session.flash = { type: 'warning', message: `Failed to toggle hub visibility: ${err.message}` };
  }
  res.redirect(`/apps/${appId}`);
});

// ── App Accept New Users Toggle ────────────────────────────────────────────
app.post('/apps/:appId/toggle-accept-users', requireSuperAdmin, async (req, res) => {
  const { appId } = req.params;
  try {
    const appRes = await platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}`);
    if (!appRes.ok) {
      req.session.flash = { type: 'warning', message: 'App not found.' };
      return res.redirect('/apps');
    }
    const currentConfig = appRes.data?.config || {};
    const newAcceptNewUsers = currentConfig.acceptNewUsers === false ? true : false;
    await platformApi('PATCH', `/api/v1/apps/${encodeURIComponent(appId)}`, {
      config: { ...currentConfig, acceptNewUsers: newAcceptNewUsers },
    });
    req.session.flash = { type: 'success', message: `New user registration is now ${newAcceptNewUsers ? 'open' : 'closed'} for this app.` };
  } catch (err) {
    console.error('Toggle accept users error:', err);
    req.session.flash = { type: 'warning', message: `Failed to toggle accept new users: ${err.message}` };
  }
  res.redirect(`/apps/${appId}`);
});

// ── MCP enable / revoke ─────────────────────────────────────────────────────

async function loadAppMcp(appId) {
  const appRes = await platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}`);
  if (!appRes.ok) {
    return { error: 'App not found.' };
  }
  const mcp = appRes.data?.config?.mcp;
  if (!mcp) {
    return { error: 'This app has no MCP configuration to change.' };
  }
  return { config: appRes.data.config, mcp };
}

app.post('/apps/:appId/mcp/enable', requireSuperAdmin, async (req, res) => {
  const { appId } = req.params;
  try {
    const loaded = await loadAppMcp(appId);
    if (loaded.error) {
      req.session.flash = { type: 'warning', message: loaded.error };
      return res.redirect(`/apps/${appId}`);
    }
    const mcp = { ...loaded.mcp, dcr: { ...(loaded.mcp.dcr || {}), enabled: true } };
    await authGatewayApi('POST', `/internal/tenants/${encodeURIComponent(appId)}/mcp`, mcp);
    await platformApi('PATCH', `/api/v1/apps/${encodeURIComponent(appId)}`, {
      config: { ...loaded.config, mcp },
    });
    req.session.flash = { type: 'success', message: 'MCP authorization is enabled.' };
  } catch (err) {
    console.error('MCP enable error:', err);
    req.session.flash = { type: 'warning', message: `Failed to enable MCP: ${err.message}` };
  }
  res.redirect(`/apps/${appId}`);
});

app.post('/apps/:appId/mcp/revoke', requireSuperAdmin, async (req, res) => {
  const { appId } = req.params;
  try {
    const loaded = await loadAppMcp(appId);
    if (loaded.error) {
      req.session.flash = { type: 'warning', message: loaded.error };
      return res.redirect(`/apps/${appId}`);
    }
    // The gateway keeps no app records, so it is told which scopes to withdraw.
    await authGatewayApi('DELETE', `/internal/tenants/${encodeURIComponent(appId)}/mcp`, loaded.mcp);
    const mcp = { ...loaded.mcp, dcr: { ...(loaded.mcp.dcr || {}), enabled: false } };
    await platformApi('PATCH', `/api/v1/apps/${encodeURIComponent(appId)}`, {
      config: { ...loaded.config, mcp },
    });
    req.session.flash = {
      type: 'success',
      message: 'MCP authorization revoked. Existing tokens lose this resource within one token lifetime.',
    };
  } catch (err) {
    console.error('MCP revoke error:', err);
    req.session.flash = { type: 'warning', message: `Failed to revoke MCP: ${err.message}` };
  }
  res.redirect(`/apps/${appId}`);
});

// ── App Users ───────────────────────────────────────────────────────────────
app.get('/apps/:appId/users', requireSuperAdmin, async (req, res) => {
  const { appId } = req.params;
  try {
    const usersRes = await authGatewayApi('GET', `/api/v1/${encodeURIComponent(appId)}/users`);
    const users = usersRes.ok ? (usersRes.data?.data || usersRes.data || []) : [];
    const userList = Array.isArray(users) ? users : [];

    // A suspension is recorded where an app's view of the user does not
    // reach, so the DISABLED rows of this page -- and only those -- are asked
    // about in the directory, in one call. Unanswered, they read "Disabled".
    const disabledIds = userList.filter((u) => u.enabled === false).map((u) => u.userId).slice(0, 100);
    const suspensions = new Map();
    if (disabledIds.length > 0) {
      try {
        const dirRes = await authGatewayApi('GET', `/internal/users?ids=${disabledIds.map(encodeURIComponent).join(',')}`);
        for (const d of (dirRes.ok ? (dirRes.data?.data || []) : [])) {
          if (d.suspension) suspensions.set(d.userId, d.suspension);
        }
      } catch (err) {
        console.error('App users suspension lookup error:', err.message);
      }
    }

    const rows = userList.map(u => `
      <tr>
        <td style="color:#fff;">${escapeHtml(u.email || '\u2014')}</td>
        <td>${escapeHtml((u.firstName || '') + ' ' + (u.lastName || ''))}</td>
        <td data-testid="app-user-status">${statusCell({ ...u, suspension: suspensions.get(u.userId) || null })}</td>
        <td class="text-sm">${u.createdAt ? new Date(u.createdAt).toLocaleDateString() : '\u2014'}</td>
        <td><a href="/apps/${escapeHtml(appId)}/users/${escapeHtml(u.userId)}" class="btn btn-sm btn-outline">View</a></td>
      </tr>
    `).join('');

    const content = `${renderFlash(res.locals.flash)}
      <div class="section">
        <h1>Users &mdash; ${escapeHtml(appId)}</h1>
        <p class="text-muted">All users in the ${escapeHtml(appId)} realm.</p>
        <a href="/apps/${escapeHtml(appId)}" class="btn btn-sm btn-outline">&larr; Back to App</a>
      </div>
      <div class="card">
        ${userList.length > 0 ? `
          <table>
            <thead><tr><th>Email</th><th>Name</th><th>Status</th><th>Created</th><th></th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        ` : '<p class="text-muted">No users registered yet.</p>'}
      </div>`;
    res.send(layout(`Users - ${appId}`, content, req.session.user));
  } catch (err) {
    console.error('App users error:', err);
    res.send(layout('Users', `<div class="alert alert-error">Failed to load users: ${escapeHtml(err.message)}</div>`, req.session.user));
  }
});

// ── User Detail ─────────────────────────────────────────────────────────────
app.get('/apps/:appId/users/:userId', requireSuperAdmin, async (req, res) => {
  const { appId, userId } = req.params;
  try {
    // Fetch user info + billing in parallel
    const [userRes, subRes, credRes, histRes, billingRes, consentRes, dirRes] = await Promise.all([
      authGatewayApi('GET', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}`),
      paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/subscription`),
      paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/credits`),
      paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/credits/history?per_page=30`),
      paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/billing/config`),
      // Deliberately not app-scoped: this person's PLATFORM consent is not
      // this app's, and it is the half an audit asks about first.
      platformApi('GET', `/api/v1/apps/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/consents`),
      // The suspension record lives outside the app's view of the user; the
      // directory reads it. A failure here only hides the state, never the page.
      authGatewayApi('GET', `/internal/users/${encodeURIComponent(userId)}`).catch(() => ({ ok: false })),
    ]);

    if (!userRes.ok) {
      return res.send(layout('User Not Found', `<div class="alert alert-error">User not found.</div>`, req.session.user));
    }

    const kcUser = userRes.data?.data || userRes.data || {};
    const dirUser = dirRes.ok ? (dirRes.data?.data || null) : null;
    const accountState = dirUser || { userId, email: kcUser.email, enabled: kcUser.enabled, suspension: null };
    const subscription = subRes.ok ? subRes.data?.data : null;
    const credits = credRes.ok ? credRes.data?.data : null;
    const history = histRes.ok ? (histRes.data?.data || []) : [];
    const billingConfigs = billingRes.ok ? (billingRes.data?.data || []) : [];

    // Build credit type options from billing config
    const creditTypeIds = new Set();
    for (const cfg of billingConfigs) {
      const cd = cfg.config_data || {};
      const tierCredits = cd.credits || [];
      for (const tc of tierCredits) {
        if (tc.id) creditTypeIds.add(tc.id);
      }
    }
    const creditTypeOptions = creditTypeIds.size > 0
      ? [...creditTypeIds].map(id => `<option value="${escapeHtml(id)}">${escapeHtml(id)}</option>`).join('')
      : '<option value="credits">credits</option>';

    const tier = subscription?.tier || 'free';
    const tierName = tier.charAt(0).toUpperCase() + tier.slice(1);
    const status = subscription?.status || 'none';
    const billingCycle = subscription?.billing_cycle || subscription?.billingCycle || null;
    const statusLabel = status === 'active' ? 'active' : (status === 'none' ? 'free' : status);
    const cycleLabel = billingCycle === 'yearly' || billingCycle === 'annual' ? ' (Annual)' : billingCycle === 'monthly' ? ' (Monthly)' : '';

    const creditTypes = credits?.creditTypes || [];
    const creditRows = creditTypes.map(ct => `
      <tr>
        <td style="color:#fff;">${escapeHtml(ct.creditTypeId)}</td>
        <td style="color:#fff;">${(ct.giftedBalance || 0).toLocaleString()}</td>
        <td style="color:#fff;">${(ct.tierBalance || 0).toLocaleString()}</td>
        <td style="color:#fff;">${(ct.boughtBalance || 0).toLocaleString()}</td>
        <td style="color:#fff;font-weight:700;">${(ct.totalBalance || 0).toLocaleString()}</td>
      </tr>
    `).join('');

    const historyRows = history.map(h => {
      const date = h.created_at || h.createdAt;
      const dateStr = date ? new Date(date).toLocaleString() : '\u2014';
      const amtColor = (h.amount || 0) >= 0 ? '#34d399' : '#fca5a5';
      return `
      <tr>
        <td class="text-sm">${dateStr}</td>
        <td>${escapeHtml(h.type || h.transaction_type || '\u2014')}</td>
        <td>${escapeHtml(h.credit_type_id || h.creditTypeId || '\u2014')}</td>
        <td>${escapeHtml(h.category || '\u2014')}</td>
        <td style="color:${amtColor};font-weight:600;">${(h.amount || 0) >= 0 ? '+' : ''}${escapeHtml(String(h.amount || 0))}</td>
        <td>${escapeHtml(String(h.balance_after ?? h.balanceAfter ?? '\u2014'))}</td>
        <td class="text-sm text-muted">${escapeHtml(h.reason || '\u2014')}</td>
      </tr>`;
    }).join('');

    const flash = renderFlash(res.locals.flash);
    const content = `
      ${flash}
      ${suspensionBanner(accountState)}
      <div class="section">
        <h1>${escapeHtml(kcUser.email || 'User')}</h1>
        <p class="text-muted">${escapeHtml(kcUser.email || '')} &mdash; ID: <code style="font-size:0.8rem;color:#6b7280;">${escapeHtml(userId)}</code></p>
        <a href="/apps/${escapeHtml(appId)}/users" class="btn btn-sm btn-outline">&larr; Back to Users</a>
      </div>

      <div class="grid-2 section">
        <div class="card">
          <h3>Subscription</h3>
          <table>
            <tr><td style="color:#6b7280;width:100px;">Tier</td><td style="color:#fff;">${escapeHtml(tierName)}${cycleLabel}</td></tr>
            <tr><td style="color:#6b7280;">Status</td><td><span class="badge badge-active">${escapeHtml(statusLabel)}</span></td></tr>
          </table>
        </div>
        <div class="card">
          <h3>Credit Balances</h3>
          ${creditTypes.length > 0 ? `
            <table>
              <thead><tr><th>Type</th><th>Gifted</th><th>Tier</th><th>Bought</th><th>Total</th></tr></thead>
              <tbody>${creditRows}</tbody>
            </table>
          ` : '<p class="text-muted text-sm">No credits.</p>'}
        </div>
      </div>

      <div class="section">
        <h2>Credit Actions</h2>
        <div class="grid-3">
          <div class="card">
            <h3 style="color:#34d399;">Gift Credits</h3>
            <form method="POST" action="/apps/${escapeHtml(appId)}/users/${escapeHtml(userId)}/gift">
              <div class="form-group">
                <label>Credit Type</label>
                <select name="credit_type_id" required>${creditTypeOptions}</select>
              </div>
              <div class="form-group">
                <label>Amount</label>
                <input type="number" name="amount" min="1" required placeholder="e.g. 25">
              </div>
              <div class="form-group">
                <label>Description</label>
                <input type="text" name="description" required placeholder="e.g. Welcome bonus">
              </div>
              <div class="form-group">
                <label>Reason</label>
                <input type="text" name="reason" required placeholder="e.g. promotion">
              </div>
              <div class="form-group">
                <label>Expires At (optional)</label>
                <input type="datetime-local" name="expires_at">
              </div>
              <button type="submit" class="btn btn-success btn-block btn-sm">Gift Credits</button>
            </form>
          </div>

          <div class="card">
            <h3 style="color:#60a5fa;">Add Bought Credits</h3>
            <form method="POST" action="/apps/${escapeHtml(appId)}/users/${escapeHtml(userId)}/add">
              <div class="form-group">
                <label>Credit Type</label>
                <select name="credit_type_id" required>${creditTypeOptions}</select>
              </div>
              <div class="form-group">
                <label>Amount</label>
                <input type="number" name="amount" min="1" required placeholder="e.g. 100">
              </div>
              <div class="form-group">
                <label>Reason</label>
                <input type="text" name="reason" required placeholder="e.g. manual_adjustment">
              </div>
              <button type="submit" class="btn btn-primary btn-block btn-sm">Add Credits</button>
            </form>
          </div>

          <div class="card">
            <h3 style="color:#fca5a5;">Deduct Credits</h3>
            <form method="POST" action="/apps/${escapeHtml(appId)}/users/${escapeHtml(userId)}/deduct">
              <div class="form-group">
                <label>Credit Type</label>
                <select name="credit_type_id" required>${creditTypeOptions}</select>
              </div>
              <div class="form-group">
                <label>Amount</label>
                <input type="number" name="amount" min="1" required placeholder="e.g. 10">
              </div>
              <div class="form-group">
                <label>Reason</label>
                <input type="text" name="reason" required placeholder="e.g. correction">
              </div>
              <button type="submit" class="btn btn-danger btn-block btn-sm">Deduct Credits</button>
            </form>
          </div>
        </div>
      </div>

      <div class="section">
        <h2>Credit History</h2>
        <div class="card" style="overflow-x:auto;">
          ${history.length > 0 ? `
            <table>
              <thead>
                <tr><th>Date</th><th>Type</th><th>Credit Type</th><th>Category</th><th>Amount</th><th>Balance After</th><th>Reason</th></tr>
              </thead>
              <tbody>${historyRows}</tbody>
            </table>
          ` : '<p class="text-muted">No credit history yet.</p>'}
        </div>
      </div>

      <div class="section">
        <h2>Consent</h2>
        <div class="card">
          ${userConsentsCard(consentRes.ok ? (consentRes.data || {}).consents : null)}
        </div>
      </div>

      <div class="section">
        <h2>Account &amp; GDPR Actions</h2>
        <div class="grid-3">
          <div class="card">
            <h3 style="color:#60a5fa;">Export User Data (Art. 20)</h3>
            <p class="text-muted text-sm">Export all user data as JSON — identity, app data, billing, and every consent with the document it was given against.</p>
            <form method="POST" action="/apps/${escapeHtml(appId)}/users/${escapeHtml(userId)}/gdpr-export">
              <button type="submit" class="btn btn-primary btn-block btn-sm">Export User Data</button>
            </form>
          </div>
          ${suspensionCard({
            user: accountState,
            actionBase: `/apps/${appId}/users/${userId}`,
            protectedNote: protectedReason(accountState, req.session.user, BOOTSTRAP_SUPER_ADMIN_EMAIL),
            stateUnknown: !dirUser,
          })}
          <div class="card">
            <h3 style="color:#fca5a5;">Delete User Account (Art. 17)</h3>
            <p class="text-muted text-sm">Permanently deletes the user and their data from the SaaS app and Keycloak. This cannot be undone.</p>
            <form method="POST" action="/apps/${escapeHtml(appId)}/users/${escapeHtml(userId)}/gdpr-delete" onsubmit="return confirm('PERMANENTLY DELETE this user and all their data?\\n\\nThis will:\\n- Delete user data from the SaaS application\\n- Delete the user from Keycloak\\n\\nThis action CANNOT be undone.');">
              ${deleteSuspendedField(accountState)}
              <button type="submit" class="btn btn-danger btn-block btn-sm">Delete User Account</button>
            </form>
          </div>
        </div>
      </div>`;
    res.send(layout(`User: ${kcUser.username || userId}`, content, req.session.user));
  } catch (err) {
    console.error('User detail error:', err);
    res.send(layout('User Error', `<div class="alert alert-error">Failed to load user: ${escapeHtml(err.message)}</div>`, req.session.user));
  }
});

// ── Credit Actions ──────────────────────────────────────────────────────────
app.post('/apps/:appId/users/:userId/gift', requireSuperAdmin, async (req, res) => {
  const { appId, userId } = req.params;
  const { credit_type_id, amount, description, reason, expires_at } = req.body;

  const body = {
    credit_type_id,
    amount: parseInt(amount, 10),
    description,
    reason,
    gifted_by: req.session.user?.preferred_username || 'admin',
  };
  if (expires_at) {
    const expires = new Date(expires_at);
    if (Number.isNaN(expires.getTime())) {
      req.session.flash = { type: 'warning', message: 'Failed to gift credits: the expiry is not a date.' };
      return res.redirect(`/apps/${appId}/users/${userId}`);
    }
    body.expires_at = expires.toISOString();
  }

  const result = await paygateApi('POST', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/credits/gift`, body);

  if (result.ok) {
    req.session.flash = { type: 'success', message: `Gifted ${amount} ${credit_type_id} to user.` };
  } else {
    const msg = result.data?.message || result.data?.error || 'Unknown error';
    req.session.flash = { type: 'warning', message: `Failed to gift credits: ${msg}` };
  }
  res.redirect(`/apps/${appId}/users/${userId}`);
});

app.post('/apps/:appId/users/:userId/add', requireSuperAdmin, async (req, res) => {
  const { appId, userId } = req.params;
  const { credit_type_id, amount, reason } = req.body;

  const result = await paygateApi('POST', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/credits/add`, {
    credit_type_id,
    amount: parseInt(amount, 10),
    reason,
  });

  if (result.ok) {
    req.session.flash = { type: 'success', message: `Added ${amount} ${credit_type_id} (bought) to user.` };
  } else {
    const msg = result.data?.message || result.data?.error || 'Unknown error';
    req.session.flash = { type: 'warning', message: `Failed to add credits: ${msg}` };
  }
  res.redirect(`/apps/${appId}/users/${userId}`);
});

app.post('/apps/:appId/users/:userId/deduct', requireSuperAdmin, async (req, res) => {
  const { appId, userId } = req.params;
  const { credit_type_id, amount, reason } = req.body;
  const idempotencyKey = `admin_deduct_${userId}_${Date.now()}`;

  const result = await paygateApi('POST', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/credits/deduct`, {
    credit_type_id,
    amount: parseInt(amount, 10),
    reason,
    idempotency_key: idempotencyKey,
  });

  if (result.ok) {
    req.session.flash = { type: 'success', message: `Deducted ${amount} ${credit_type_id} from user.` };
  } else {
    const msg = result.data?.message || result.data?.error || 'Unknown error';
    req.session.flash = { type: 'warning', message: `Failed to deduct credits: ${msg}` };
  }
  res.redirect(`/apps/${appId}/users/${userId}`);
});

// ── GDPR Actions ────────────────────────────────────────────────────────────
app.post('/apps/:appId/users/:userId/gdpr-export', requireSuperAdmin, async (req, res) => {
  const { appId, userId } = req.params;
  try {
    const result = await platformApi('POST', `/api/v1/apps/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/export`, undefined, { timeoutMs: EVERY_APP_MS });
    if (result.ok) {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="gdpr-export-${userId}.json"`);
      res.send(JSON.stringify(result.data, null, 2));
    } else {
      const msg = result.data?.message || result.data?.error || 'Unknown error';
      req.session.flash = { type: 'warning', message: `Export failed: ${msg}` };
      res.redirect(`/apps/${appId}/users/${userId}`);
    }
  } catch (err) {
    req.session.flash = { type: 'warning', message: `Export failed: ${err.message}` };
    res.redirect(`/apps/${appId}/users/${userId}`);
  }
});

/** What an erasure did. An app that has not confirmed may still hold the person's data, and the account's page is gone. */
function erasedFlash(what, userId, data) {
  const done = `${what} (App: ${data?.appDeletion || 'n/a'}, Keycloak: ${data?.keycloakDeletion || 'n/a'}).`;
  const open = Array.isArray(data?.unconfirmed) ? data.unconfirmed : [];
  if (open.length === 0) return { type: 'success', message: done };
  return {
    type: 'warning',
    message: `${done}\n${open.join(', ')} did NOT confirm and may still hold data under this user id. Give the order again once it answers: `
      + `POST /api/v1/apps/${open[0]}/users/${userId}/delete on the platform API, with the platform key.`,
  };
}

app.post('/apps/:appId/users/:userId/gdpr-delete', requireSuperAdmin, async (req, res) => {
  const { appId, userId } = req.params;
  try {
    const result = await platformApi('POST', `/api/v1/apps/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/delete`, deletionOrder(req.body), { timeoutMs: EVERY_APP_MS });
    if (result.ok) {
      req.session.flash = erasedFlash(`User ${userId} has been deleted`, userId, result.data);
      res.redirect(`/apps/${appId}/users`);
    } else {
      const msg = result.data?.message || result.data?.error || 'Unknown error';
      req.session.flash = { type: 'warning', message: `Deletion failed: ${msg}` };
      res.redirect(`/apps/${appId}/users/${userId}`);
    }
  } catch (err) {
    req.session.flash = { type: 'warning', message: `Deletion failed: ${err.message}` };
    res.redirect(`/apps/${appId}/users/${userId}`);
  }
});

// ── The cross-app user directory ────────────────────────────────────────────
//
// `requireSuperAdmin`, like `/apps` and `/settings` and unlike `/dashboard`.
// The per-app screens above are scoped to an app on purpose; this one
// deliberately is not, so it is the operator's screen and nobody else's.
//
// WHERE EACH HALF COMES FROM, and why the portal is what joins them:
//
//   identity, apps, registration method → auth-gateway `/internal/users*`
//   subscription, licence               → paygate, per app
//   consent records                     → platform-api, already user-scoped
//
// platform-api cannot read `paygate_db` (M-8: every service holds a
// least-privilege role on its own database), so a single upstream endpoint
// would have to be one service calling the other over HTTP — which is exactly
// what the portal already does, with the same key, for the per-app user
// screen. Adding a proxy endpoint would buy no fewer network calls and would
// put a portal-shaped view model inside a service. So the join happens here.
//
// THE QUERY COUNT. The LIST makes two calls, whatever N is: the apps, and one
// page of users. Both subscriptions and consents are deliberately absent from
// it. The DETAIL page makes 3 + 2K, where K is the number of apps this one
// person is in — the apps, the user, their consents, then a subscription and a
// licence per app, all issued together.
app.get('/users', requireSuperAdmin, async (req, res) => {
  const query = {
    q: (req.query.q || '').trim(),
    app: (req.query.app || '').trim(),
    enabled: (req.query.enabled || '').trim(),
    page: Math.max(1, parseInt(req.query.page, 10) || 1),
  };

  try {
    const params = new URLSearchParams({ page: String(query.page), perPage: '25' });
    if (query.q) params.set('search', query.q);
    if (query.app) params.set('app', query.app);
    if (query.enabled === 'true' || query.enabled === 'false') params.set('enabled', query.enabled);

    const [appsRes, usersRes] = await Promise.all([
      platformApi('GET', '/api/v1/apps'),
      authGatewayApi('GET', `/internal/users?${params.toString()}`),
    ]);

    const apps = appsRes.ok ? (appsRes.data?.apps || []) : [];

    if (!usersRes.ok) {
      // The one refusal worth naming: a stack running a realm per tenant has
      // no cross-app realm to list, and saying "failed to load" would send an
      // operator looking for a fault that is not there.
      const msg = usersRes.data?.error?.message || usersRes.data?.message || `auth-gateway answered ${usersRes.status}`;
      return res.status(usersRes.status === 400 ? 409 : 502).send(layout(
        'Users',
        userDirectoryPage({ users: [], pagination: {}, apps, query, error: msg }),
        req.session.user,
      ));
    }

    res.send(layout('Users', renderFlash(res.locals.flash) + userDirectoryPage({
      users: usersRes.data?.data || [],
      pagination: usersRes.data?.pagination || {},
      apps,
      query,
    }), req.session.user));
  } catch (err) {
    console.error('[directory] User directory error:', err);
    res.status(500).send(layout('Users', userDirectoryPage({
      users: [], pagination: {}, apps: [], query, error: err.message,
    }), req.session.user));
  }
});

app.get('/users/:userId', requireSuperAdmin, async (req, res) => {
  const { userId } = req.params;
  try {
    const [appsRes, userRes] = await Promise.all([
      platformApi('GET', '/api/v1/apps'),
      authGatewayApi('GET', `/internal/users/${encodeURIComponent(userId)}`),
    ]);

    if (!userRes.ok && userRes.status !== 404) {
      return res.status(503).send(layout(
        'User',
        '<div class="alert alert-warning">This user could not be loaded just now. Try again in a moment.</div>',
        req.session.user,
      ));
    }
    if (!userRes.ok) {
      return res.status(404).send(layout(
        'User not found',
        '<div class="alert alert-error">No such user on this stack.</div>',
        req.session.user,
      ));
    }

    const user = userRes.data?.data || {};
    const apps = appsRes.ok ? (appsRes.data?.apps || []) : [];
    const memberOf = user.apps || [];

    // ONE consent call for every app, not one per app. platform-api's consent
    // read is deliberately not filtered by the appId in its own path — a
    // person's platform acceptance is no app's — so a single call returns the
    // platform document and every app's alike. The app in the path is only
    // there because the route lives under `/apps/:appId`; any registered one
    // answers identically, so it is the user's own first, or whatever the
    // stack runs, and there is no meaningful choice to get wrong.
    const consentApp = memberOf[0] || apps[0]?.appId;

    // The expensive half, and the only place it happens: two reads per app
    // this ONE person belongs to, all in one flight with the consents. A
    // licence is a 404 for most users and that is not an error — it is the
    // answer.
    const [consentRes, ...perApp] = await Promise.all([
      consentApp
        ? platformApi('GET', `/api/v1/apps/${encodeURIComponent(consentApp)}/users/${encodeURIComponent(userId)}/consents`)
        : Promise.resolve({ ok: false, status: 0, data: null }),
      ...memberOf.map(async (appId) => {
        const [subRes, licRes] = await Promise.all([
          paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/subscription`),
          paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/license`),
        ]);
        return {
          appId,
          userId,
          subscription: subRes.ok ? (subRes.data?.data || null) : null,
          license: licRes.ok ? (licRes.data?.data || null) : null,
        };
      }),
    ]);

    res.send(layout(`User: ${user.email || userId}`, userDetailPage({
      user,
      apps,
      perApp,
      consents: consentRes.ok ? (consentRes.data || {}).consents : null,
      consentsCard: userConsentsCard,
      accountConsoleUrl: ACCOUNT_CONSOLE_URL,
      flash: renderFlash(res.locals.flash),
      suspensionProtected: protectedReason(user, req.session.user, BOOTSTRAP_SUPER_ADMIN_EMAIL),
    }), req.session.user));
  } catch (err) {
    console.error('[directory] User detail error:', err);
    res.status(500).send(layout(
      'User',
      `<div class="alert alert-error">Failed to load user: ${escapeHtml(err.message)}</div>`,
      req.session.user,
    ));
  }
});

// ── Directory management actions ────────────────────────────────────────────
//
// Each one is a thin post-redirect-get over the gateway's realm-wide route,
// which in turn makes the SAME provider call the app-scoped route makes. There
// is no second implementation of enabling a user here or anywhere.
function directoryAction(path, describe) {
  app.post(`/users/:userId/${path}`, requireSuperAdmin, async (req, res) => {
    const { userId } = req.params;
    try {
      // An explicit empty object, not nothing: `authGatewayApi` always sends
      // `Content-Type: application/json`, and Fastify answers a POST that
      // declares JSON and carries no body with FST_ERR_CTP_EMPTY_JSON_BODY —
      // a 400 that arrives as a flash saying the action failed, while the
      // action was never attempted.
      const result = await authGatewayApi('POST', `/internal/users/${encodeURIComponent(userId)}/${path}`, {});
      if (result.ok) {
        req.session.flash = { type: 'success', message: describe(result.data) };
      } else {
        const msg = result.data?.error?.message || result.data?.message || `auth-gateway answered ${result.status}`;
        req.session.flash = { type: 'warning', message: msg };
      }
    } catch (err) {
      req.session.flash = { type: 'warning', message: err.message };
    }
    res.redirect(`/users/${encodeURIComponent(userId)}`);
  });
}

// Suspend and lift, from this page and the app-scoped one. The bare
// enable/disable toggle that stood here disabled the account and did nothing
// else -- no session ended, no app told, no record of who or why -- so it is
// gone; lifting a suspension is also how a merely disabled account comes back.
registerSuspensionRoutes(app, { platformApi, requireSuperAdmin });

// Where a licence is bound, and moving it (cluster milestone 0).
registerLicenseRoutes(app, {
  paygateApi, authGatewayApi, platformApi, requireAuth, requireSuperAdmin, layout, renderFlash,
  platformName: BRAND_NAME, legalName: BRAND_LEGAL_NAME, legalUrls: LEGAL_URLS,
});
registerAppKeyRoutes(app, { platformApi, requireSuperAdmin, layout, urls: STACK_PUBLIC_URLS });
directoryAction('reset-password', () => 'Password reset email sent.');
directoryAction('verify-email', () => 'Verification email sent.');
directoryAction('logout', (data) => {
  const n = data?.data?.endedSessions;
  if (n === null || n === undefined) return 'Sessions ended.';
  if (n === 0) return 'Sessions ended — there were none active.';
  return `Sessions ended (${n} ${n === 1 ? 'was' : 'were'} active).`;
});

// The operator moves a customer between plans, including onto a tier nobody
// pays for -- free after a refund, the house `admin` tier -- which PayGate's
// admin change handles by ending the provider subscription and detaching
// the row (services/paygate/src/services/tier-change.ts). A change onto a
// PRICED tier for a customer with a live subscription changes that
// subscription's price; for one without, it grants the plan unpaid.
app.post('/users/:userId/tier', requireSuperAdmin, async (req, res) => {
  const { userId } = req.params;
  const appId = (req.body.appId || '').trim();
  const tier = (req.body.tier || '').trim();
  const billingCycle = req.body.billing_cycle === 'yearly' ? 'yearly' : 'monthly';
  const effective = req.body.effective === 'immediately' ? 'immediately' : 'end_of_period';
  try {
    const result = await paygateApi(
      'POST',
      `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/subscription/change`,
      { tier, billing_cycle: billingCycle, effective },
    );
    if (result.ok) {
      const sub = result.data?.data || {};
      req.session.flash = {
        type: 'success',
        message: `Plan changed to ${sub.tier || tier} in ${appId}` +
          (sub.providerSubscriptionId ? ' (the provider subscription was updated).' : ' (no provider subscription remains).'),
      };
    } else {
      const msg = result.data?.error?.message || result.data?.message || `paygate answered ${result.status}`;
      req.session.flash = { type: 'warning', message: `Plan not changed: ${msg}` };
    }
  } catch (err) {
    req.session.flash = { type: 'warning', message: `Plan not changed: ${err.message}` };
  }
  res.redirect(`/users/${encodeURIComponent(userId)}`);
});

// ── Subscription operations from the directory ──────────────────────────────
//
// Cancel at period end, withdraw that cancellation, pause, resume: PayGate's
// admin `subscription/<action>` routes (services/paygate/src/routes/admin.ts),
// which are the same service calls the customer's own plan page makes. The
// GET is the confirmation — what happens, to whom, in which app — and the
// POST does it and comes back to the person with a flash. Which actions a
// row offers is decided in directory.js and re-checked here, so a stale link
// cannot pause a plan that is already paused.
const APP_ID_RE = /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/;

async function loadSubscriptionAction(req) {
  const { userId, appId, action } = req.params;
  if (!SUBSCRIPTION_ACTIONS[action] || !APP_ID_RE.test(appId)) return { error: 'Unknown subscription action.', status: 404 };
  const [userRes, appsRes, subRes] = await Promise.all([
    authGatewayApi('GET', `/internal/users/${encodeURIComponent(userId)}`),
    platformApi('GET', '/api/v1/apps'),
    paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/subscription`),
  ]);
  if (!userRes.ok) return { error: 'No such user on this stack.', status: 404 };
  const user = userRes.data?.data || {};
  const apps = appsRes.ok ? (appsRes.data?.apps || []) : [];
  const appRecord = apps.find((a) => a.appId === appId);
  if (!appRecord) return { error: 'No such app on this stack.', status: 404 };
  const subscription = subRes.ok ? (subRes.data?.data || null) : null;
  const tiers = (appRecord.config && appRecord.config.billing && appRecord.config.billing.tiers) || [];
  const currentTier = subscription ? (subscription.tier || 'free') : 'free';
  const tierPriced = Boolean(tiers.find((t) => t.key === currentTier && (t.monthlyPrice || t.annualPrice)));
  const offered = subscriptionActionsFor(subscription, tierPriced);
  if (!offered.includes(action)) {
    return {
      error: `"${SUBSCRIPTION_ACTIONS[action].title}" does not apply to this subscription any more (it is ${subscription ? subscription.status : 'absent'}${subscription && subscription.cancelAtPeriodEnd ? ', cancelling' : ''}).`,
      status: 409,
    };
  }
  return { user, appId, appName: appRecord.displayName || appId, action, subscription };
}

app.get('/users/:userId/subscription/:appId/:action', requireSuperAdmin, async (req, res) => {
  const { userId } = req.params;
  try {
    const loaded = await loadSubscriptionAction(req);
    if (loaded.error) {
      req.session.flash = { type: 'warning', message: loaded.error };
      return res.redirect(`/users/${encodeURIComponent(userId)}`);
    }
    res.send(layout(
      SUBSCRIPTION_ACTIONS[loaded.action].title,
      subscriptionActionPage({ ...loaded, flash: renderFlash(res.locals.flash) }),
      req.session.user,
    ));
  } catch (err) {
    console.error('[directory] Subscription action page error:', err);
    req.session.flash = { type: 'warning', message: err.message };
    res.redirect(`/users/${encodeURIComponent(userId)}`);
  }
});

app.post('/users/:userId/subscription/:appId/:action', requireSuperAdmin, async (req, res) => {
  const { userId } = req.params;
  try {
    const loaded = await loadSubscriptionAction(req);
    if (loaded.error) {
      req.session.flash = { type: 'warning', message: loaded.error };
      return res.redirect(`/users/${encodeURIComponent(userId)}`);
    }
    const { appId, appName, action } = loaded;
    const effective = req.body.effective === 'immediately' ? 'immediately' : 'end_of_period';
    // An explicit body on every call: a bodiless POST sends no content type,
    // and PayGate's routes without a schema accept that, but the cancel route
    // reads `effective` and needs it spelled out.
    const result = await paygateApi(
      'POST',
      `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/subscription/${action}`,
      action === 'cancel' ? { effective } : {},
    );
    if (result.ok) {
      const sub = result.data?.data || {};
      const app = appName;
      const messages = {
        cancel: effective === 'immediately'
          ? `The ${app} plan has been cancelled; access ended now.`
          : `The ${app} plan is cancelled at the end of the paid period${sub.currentPeriodEnd ? ` (${new Date(sub.currentPeriodEnd).toLocaleDateString()})` : ''}. It can be kept until then.`,
        'revert-cancel': `The cancellation of the ${app} plan has been withdrawn; it renews as before.`,
        pause: `The ${app} plan is paused; nothing is collected until it is resumed.`,
        resume: `The ${app} plan has been resumed.`,
      };
      req.session.flash = { type: 'success', message: messages[action] };
    } else {
      const msg = result.data?.error?.message || result.data?.message || `paygate answered ${result.status}`;
      req.session.flash = { type: 'warning', message: `${SUBSCRIPTION_ACTIONS[action].title} failed: ${msg}` };
    }
  } catch (err) {
    req.session.flash = { type: 'warning', message: `${SUBSCRIPTION_ACTIONS[req.params.action] ? SUBSCRIPTION_ACTIONS[req.params.action].title : 'Subscription action'} failed: ${err.message}` };
  }
  res.redirect(`/users/${encodeURIComponent(userId)}`);
});

// GDPR from the directory. Both hand off to the per-app routes' own upstream —
// platform-api — because erasure is an app-scoped act by definition: it calls
// that app's deleteUserUrl. The app is chosen on the form.
app.post('/users/:userId/gdpr-export', requireSuperAdmin, async (req, res) => {
  const { userId } = req.params;
  const appId = (req.body.appId || '').trim();
  try {
    const result = await platformApi('POST', `/api/v1/apps/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/export`, undefined, { timeoutMs: EVERY_APP_MS });
    if (result.ok) {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="gdpr-export-${appId}-${userId}.json"`);
      return res.send(JSON.stringify(result.data, null, 2));
    }
    req.session.flash = { type: 'warning', message: `Export failed: ${result.data?.message || result.data?.error || 'unknown error'}` };
  } catch (err) {
    req.session.flash = { type: 'warning', message: `Export failed: ${err.message}` };
  }
  res.redirect(`/users/${encodeURIComponent(userId)}`);
});

app.post('/users/:userId/gdpr-delete', requireSuperAdmin, async (req, res) => {
  const { userId } = req.params;
  const appId = (req.body.appId || '').trim();
  try {
    const result = await platformApi('POST', `/api/v1/apps/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/delete`, deletionOrder(req.body), { timeoutMs: EVERY_APP_MS });
    if (result.ok) {
      req.session.flash = erasedFlash(`User erased from ${appId}`, userId, result.data);
      return res.redirect('/users');
    }
    req.session.flash = { type: 'warning', message: `Erasure failed: ${result.data?.message || result.data?.error || 'unknown error'}` };
  } catch (err) {
    req.session.flash = { type: 'warning', message: `Erasure failed: ${err.message}` };
  }
  res.redirect(`/users/${encodeURIComponent(userId)}`);
});

// ── Subscriptions and transactions, across every app ────────────────────────
//
// PayGate's platform-admin listings (services/paygate/src/routes/platform-admin.ts),
// which take the platform key and no app's. The rows carry the person
// already -- PayGate asks the gateway's directory for the addresses -- so
// this is one call per page, plus the app list for the names.
function overviewQuery(req, keys) {
  const out = {};
  for (const k of keys) out[k] = String(req.query[k] || '').trim();
  out.page = Math.max(1, parseInt(req.query.page, 10) || 1);
  return out;
}

function overviewParams(query, perPage) {
  const params = new URLSearchParams({ page: String(query.page), per_page: String(perPage) });
  for (const [k, v] of Object.entries(query)) if (k !== 'page' && v) params.set(k, v);
  return params;
}

app.get('/subscriptions', requireSuperAdmin, async (req, res) => {
  const query = overviewQuery(req, ['q', 'app_id', 'status', 'tier']);
  try {
    const [appsRes, listRes] = await Promise.all([
      platformApi('GET', '/api/v1/apps'),
      paygateApi('GET', `/api/v1/admin/subscriptions?${overviewParams(query, 25).toString()}`),
    ]);
    const apps = appsRes.ok ? (appsRes.data?.apps || []) : [];
    if (!listRes.ok) {
      const msg = listRes.data?.message || listRes.data?.error || `paygate answered ${listRes.status}`;
      return res.status(502).send(layout('Subscriptions', subscriptionsPage({ rows: [], pagination: {}, summary: [], apps, query, provider: null, error: msg }), req.session.user));
    }
    res.send(layout('Subscriptions', subscriptionsPage({
      rows: listRes.data?.data || [],
      pagination: listRes.data?.pagination || {},
      summary: listRes.data?.summary || [],
      provider: listRes.data?.provider || null,
      apps,
      query,
    }), req.session.user));
  } catch (err) {
    console.error('[overview] Subscriptions error:', err);
    res.status(500).send(layout('Subscriptions', subscriptionsPage({ rows: [], pagination: {}, summary: [], apps: [], query, provider: null, error: err.message }), req.session.user));
  }
});

app.get('/transactions', requireSuperAdmin, async (req, res) => {
  const query = overviewQuery(req, ['q', 'app_id', 'type', 'status']);
  try {
    const [appsRes, listRes] = await Promise.all([
      platformApi('GET', '/api/v1/apps'),
      paygateApi('GET', `/api/v1/admin/transactions?${overviewParams(query, 25).toString()}`),
    ]);
    const apps = appsRes.ok ? (appsRes.data?.apps || []) : [];
    if (!listRes.ok) {
      const msg = listRes.data?.message || listRes.data?.error || `paygate answered ${listRes.status}`;
      return res.status(502).send(layout('Transactions', transactionsPage({ rows: [], pagination: {}, apps, query, provider: null, error: msg }), req.session.user));
    }
    res.send(layout('Transactions', transactionsPage({
      rows: listRes.data?.data || [],
      pagination: listRes.data?.pagination || {},
      provider: listRes.data?.provider || null,
      apps,
      query,
    }), req.session.user));
  } catch (err) {
    console.error('[overview] Transactions error:', err);
    res.status(500).send(layout('Transactions', transactionsPage({ rows: [], pagination: {}, apps: [], query, provider: null, error: err.message }), req.session.user));
  }
});

// ── Webhook Events ──────────────────────────────────────────────────────────
app.get('/apps/:appId/webhooks', requireSuperAdmin, async (req, res) => {
  const { appId } = req.params;
  const page = parseInt(req.query.page, 10) || 1;
  try {
    const whRes = await paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/webhook-events?page=${page}&per_page=20`);
    const events = whRes.ok ? (whRes.data?.data || []) : [];
    const pagination = whRes.data?.pagination || {};

    const rows = events.map(e => `
      <tr>
        <td class="text-sm">${e.created_at ? new Date(e.created_at).toLocaleString() : '\u2014'}</td>
        <td style="color:#fff;">${escapeHtml(e.event_type)}</td>
        <td>${escapeHtml(e.provider)}</td>
        <td><span class="badge ${e.status === 'processed' ? 'badge-active' : e.status === 'failed' ? 'badge-admin' : 'badge-free'}">${escapeHtml(e.status)}</span></td>
        <td class="text-sm text-muted">${escapeHtml(e.provider_event_id || '\u2014')}</td>
        <td class="text-sm text-muted">${escapeHtml(e.error_message || '')}</td>
      </tr>
    `).join('');

    const totalPages = pagination.totalPages || 1;
    let paginationHtml = '';
    if (totalPages > 1) {
      const links = [];
      if (page > 1) links.push(`<a href="/apps/${escapeHtml(appId)}/webhooks?page=${page - 1}" class="btn btn-sm btn-outline">&laquo; Prev</a>`);
      links.push(`<span class="text-muted text-sm">Page ${page} of ${totalPages}</span>`);
      if (page < totalPages) links.push(`<a href="/apps/${escapeHtml(appId)}/webhooks?page=${page + 1}" class="btn btn-sm btn-outline">Next &raquo;</a>`);
      paginationHtml = `<div style="display:flex;justify-content:center;gap:1rem;align-items:center;margin-top:1rem;">${links.join('')}</div>`;
    }

    const content = `
      <div class="section">
        <h1>Webhook Events &mdash; ${escapeHtml(appId)}</h1>
        <a href="/apps/${escapeHtml(appId)}" class="btn btn-sm btn-outline">&larr; Back to App</a>
      </div>
      <div class="card" style="overflow-x:auto;">
        ${events.length > 0 ? `
          <table>
            <thead><tr><th>Date</th><th>Event Type</th><th>Provider</th><th>Status</th><th>Provider Event ID</th><th>Error</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
          ${paginationHtml}
        ` : '<p class="text-muted">No webhook events yet.</p>'}
      </div>`;
    res.send(layout(`Webhooks - ${appId}`, content, req.session.user));
  } catch (err) {
    console.error('Webhook events error:', err);
    res.send(layout('Webhooks', `<div class="alert alert-error">Failed to load webhook events: ${escapeHtml(err.message)}</div>`, req.session.user));
  }
});

// ── Financial Transactions ──────────────────────────────────────────────────
app.get('/apps/:appId/transactions', requireSuperAdmin, async (req, res) => {
  const { appId } = req.params;
  const page = parseInt(req.query.page, 10) || 1;
  try {
    const txRes = await paygateApi('GET', `/api/v1/${encodeURIComponent(appId)}/transactions?page=${page}&per_page=20`);
    const transactions = txRes.ok ? (txRes.data?.data || []) : [];
    const pagination = txRes.data?.pagination || {};

    const rows = transactions.map(t => `
      <tr>
        <td class="text-sm">${t.created_at ? new Date(t.created_at).toLocaleString() : '\u2014'}</td>
        <td style="color:#fff;">${escapeHtml(t.type)}</td>
        <td>${escapeHtml(t.description || '\u2014')}</td>
        <td>${t.amount ? `${escapeHtml(String(t.amount.value))} ${escapeHtml(t.amount.currency || '')}` : '\u2014'}</td>
        <td><span class="badge badge-active">${escapeHtml(t.status)}</span></td>
        <td class="text-sm text-muted">${escapeHtml(t.user_id || '\u2014')}</td>
      </tr>
    `).join('');

    const totalPages = pagination.totalPages || 1;
    let paginationHtml = '';
    if (totalPages > 1) {
      const links = [];
      if (page > 1) links.push(`<a href="/apps/${escapeHtml(appId)}/transactions?page=${page - 1}" class="btn btn-sm btn-outline">&laquo; Prev</a>`);
      links.push(`<span class="text-muted text-sm">Page ${page} of ${totalPages}</span>`);
      if (page < totalPages) links.push(`<a href="/apps/${escapeHtml(appId)}/transactions?page=${page + 1}" class="btn btn-sm btn-outline">Next &raquo;</a>`);
      paginationHtml = `<div style="display:flex;justify-content:center;gap:1rem;align-items:center;margin-top:1rem;">${links.join('')}</div>`;
    }

    const content = `
      <div class="section">
        <h1>Transactions &mdash; ${escapeHtml(appId)}</h1>
        <a href="/apps/${escapeHtml(appId)}" class="btn btn-sm btn-outline">&larr; Back to App</a>
      </div>
      <div class="card" style="overflow-x:auto;">
        ${transactions.length > 0 ? `
          <table>
            <thead><tr><th>Date</th><th>Type</th><th>Description</th><th>Amount</th><th>Status</th><th>User ID</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
          ${paginationHtml}
        ` : '<p class="text-muted">No transactions yet.</p>'}
      </div>`;
    res.send(layout(`Transactions - ${appId}`, content, req.session.user));
  } catch (err) {
    console.error('Transactions error:', err);
    res.send(layout('Transactions', `<div class="alert alert-error">Failed to load transactions: ${escapeHtml(err.message)}</div>`, req.session.user));
  }
});

// ── General Settings ────────────────────────────────────────────────────────
app.get('/settings', requireSuperAdmin, async (req, res) => {
  try {
    const realmRes = await keycloakRealmApi('GET');
    const realmData = realmRes.ok ? realmRes.data : {};
    const registrationAllowed = realmData.registrationAllowed === true;
    const verifyEmail = realmData.verifyEmail === true;
    const smtp = realmData.smtpServer || {};

    // Public halves only. The private ones are encrypted at rest and leave the
    // stack through one route, which re-prompts for the password.
    const rootRes = await platformApi('GET', '/api/v1/licensing/roots');
    const licenseRoots = rootRes.ok && rootRes.data ? rootRes.data.roots : null;
    // Whether the sealed private halves still OPEN. Listing them never needed
    // a password, so the list alone said nothing about it.
    const licenseKeyAccess = rootRes.ok && rootRes.data ? rootRes.data.key_access : null;
    const licenseRootError = rootRes.ok
      ? null
      : (rootRes.data && (rootRes.data.error?.message || rootRes.data.message || rootRes.data.error)) || `platform-api returned ${rootRes.status}`;

    // The sign-in policy, from the gateway, which is what owns the realm.
    const policyRes = await authGatewayApi('GET', '/internal/realm/policy');
    const policy = policyRes.ok ? (policyRes.data?.data || null) : null;
    const policyError = policyRes.ok
      ? null
      : policyRes.data?.error?.message || policyRes.data?.message || `auth-gateway answered ${policyRes.status}`;

    const flash = renderFlash(res.locals.flash);
    const content = `
      ${flash}
      <div class="section">
        <h1>Settings</h1>
        <p class="text-muted">Platform-wide configuration.</p>
      </div>

      <div class="section">
        <h2>General</h2>
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <div>
              <h3>Allow New User Registration</h3>
              <p class="text-sm text-muted" style="margin-bottom:0;">When enabled, new users can sign up via the login page.</p>
            </div>
            <div style="display:flex;align-items:center;gap:1rem;">
              <span class="badge ${registrationAllowed ? 'badge-active' : 'badge-free'}">${registrationAllowed ? 'Enabled' : 'Disabled'}</span>
              <form method="POST" action="/settings">
                <input type="hidden" name="registrationAllowed" value="${registrationAllowed ? 'false' : 'true'}">
                <button type="submit" class="btn btn-sm ${registrationAllowed ? 'btn-warning' : 'btn-success'}">${registrationAllowed ? 'Disable' : 'Enable'}</button>
              </form>
            </div>
          </div>
        </div>
        <div class="card" style="margin-top:1rem;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <div>
              <h3>Require Email Verification</h3>
              <p class="text-sm text-muted" style="margin-bottom:0;">When enabled, new users must verify their email address before they can log in.</p>
            </div>
            <div style="display:flex;align-items:center;gap:1rem;">
              <span class="badge ${verifyEmail ? 'badge-active' : 'badge-free'}">${verifyEmail ? 'Enabled' : 'Disabled'}</span>
              <form method="POST" action="/settings">
                <input type="hidden" name="verifyEmail" value="${verifyEmail ? 'false' : 'true'}">
                <button type="submit" class="btn btn-sm ${verifyEmail ? 'btn-warning' : 'btn-success'}">${verifyEmail ? 'Disable' : 'Enable'}</button>
              </form>
            </div>
          </div>
        </div>
      </div>

      <div class="section">
        <h2>Sign-in policy</h2>
        <p class="text-muted">
          One rule for every app on the stack: what a password must look like, whether a second
          factor is asked, when repeated failures lock an account, and how long a session lives.
          Written to the realm by the auth-gateway; the Keycloak console is not needed.
        </p>
        ${signInPolicyCard(policy, policyError)}
      </div>

      <div class="section">
        <h2>Email / SMTP</h2>
        <p class="text-muted">Configure outgoing email for password resets, email verification, etc.</p>
        <div class="card">
          <form method="POST" action="/settings/smtp">
            <div class="grid-2">
              <div class="form-group">
                <label>From Address *</label>
                <input type="email" name="from" value="${escapeHtml(smtp.from || '')}" required placeholder="noreply@example.com">
              </div>
              <div class="form-group">
                <label>From Display Name</label>
                <input type="text" name="fromDisplayName" value="${escapeHtml(smtp.fromDisplayName || '')}" placeholder="${escapeHtml(BRAND_NAME)}">
              </div>
            </div>
            <div class="form-group">
              <label>Reply-To Address</label>
              <input type="email" name="replyTo" value="${escapeHtml(smtp.replyTo || '')}" placeholder="support@example.com">
            </div>
            <div class="grid-2">
              <div class="form-group">
                <label>SMTP Host *</label>
                <input type="text" name="host" value="${escapeHtml(smtp.host || '')}" required placeholder="smtp.example.com">
              </div>
              <div class="form-group">
                <label>SMTP Port *</label>
                <input type="number" name="port" value="${escapeHtml(smtp.port || '587')}" required placeholder="587">
              </div>
            </div>
            <div class="form-group">
              <label>Encryption</label>
              <div style="display:flex;gap:1.5rem;margin-top:0.3rem;">
                <label style="color:#d1d5db;font-size:0.9rem;"><input type="radio" name="encryption" value="none" ${smtp.ssl !== 'true' && smtp.starttls !== 'true' ? 'checked' : ''} style="width:auto;margin-right:0.3rem;"> None</label>
                <label style="color:#d1d5db;font-size:0.9rem;"><input type="radio" name="encryption" value="starttls" ${smtp.starttls === 'true' ? 'checked' : ''} style="width:auto;margin-right:0.3rem;"> STARTTLS</label>
                <label style="color:#d1d5db;font-size:0.9rem;"><input type="radio" name="encryption" value="ssl" ${smtp.ssl === 'true' ? 'checked' : ''} style="width:auto;margin-right:0.3rem;"> SSL</label>
              </div>
            </div>
            <div class="form-group">
              <label style="color:#d1d5db;font-size:0.9rem;">
                <input type="checkbox" name="auth" value="true" ${smtp.auth === 'true' ? 'checked' : ''} style="width:auto;margin-right:0.3rem;"
                       onchange="document.getElementById('smtp-auth-fields').style.display=this.checked?'grid':'none'">
                Enable Authentication
              </label>
            </div>
            <div id="smtp-auth-fields" class="grid-2" style="display:${smtp.auth === 'true' ? 'grid' : 'none'};">
              <div class="form-group">
                <label>Username</label>
                <input type="text" name="user" value="${escapeHtml(smtp.user || '')}" placeholder="SMTP username">
              </div>
              <div class="form-group">
                <label>Password</label>
                <input type="password" name="password" value="" placeholder="${smtp.password ? '(unchanged)' : 'SMTP password'}">
              </div>
            </div>
            <button type="submit" class="btn btn-primary">Save SMTP Settings</button>
          </form>
        </div>
      </div>

      <div class="section">
        <h2>Licensing Roots</h2>
        <p class="text-muted">
          This stack signs app certificates with one of several root keypairs — the
          <em>active</em> one. Apps verify licences offline against the public keys, so the
          whole list travels into their builds, and rotating means activating the next root
          rather than rebuilding every binary.
        </p>
        ${licenseRootsCard(licenseRoots, licenseRootError, licenseKeyAccess)}
      </div>

      <div class="section">
        <h2>Identity Providers</h2>
        <p class="text-muted">Manage social login providers for the shared realm.</p>
        <a href="/settings/identity-providers" class="btn btn-sm btn-outline">Manage Identity Providers &rarr;</a>
      </div>`;
    res.send(layout('Settings', content, req.session.user));
  } catch (err) {
    console.error('Settings error:', err);
    res.send(layout('Settings', `<div class="alert alert-error">Failed to load settings: ${escapeHtml(err.message)}</div>`, req.session.user));
  }
});

// The root PUBLIC keys as a file, so they go straight into a build pipeline.
// All of the trusted ones by default: that LIST is what an app bakes in, and
// shipping a single constant is what turns a lost root into "rebuild and
// redistribute every binary". `?root_id=` narrows it to one.
//
// Public only. The private halves are encrypted and have their own route,
// which asks for the password again.
app.get('/settings/license-root-public-key', requireSuperAdmin, async (req, res) => {
  try {
    const rootId = (req.query.root_id || '').trim();

    if (rootId) {
      const listed = await platformApi('GET', '/api/v1/licensing/roots');
      const root = listed.ok && listed.data && Array.isArray(listed.data.roots)
        ? listed.data.roots.find(r => r.root_id === rootId)
        : null;
      if (!root) {
        req.session.flash = { type: 'warning', message: 'No such licence root.' };
        return res.redirect('/settings');
      }
      const body = [
        '# SaaS Stack licence root — PUBLIC key',
        '# Algorithm: ed25519, base64 of the raw 32 bytes.',
        `# Root id: ${root.root_id}${root.label ? ` (${root.label})` : ''}`,
        `# Status: ${root.revoked_at ? 'revoked for signing' : root.active ? 'active — signs' : 'trusted'}`,
        '# Bake this into an app build as a TRUSTED ROOT. Ship a LIST, not a single',
        '# constant, so a root can be replaced without redistributing every binary.',
        root.public_key,
        '',
      ].join('\n');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="license-root-${rootId}.pub"`);
      return res.send(body);
    }

    const result = await platformApi('GET', '/api/v1/licensing/trusted-public-keys');
    if (!result.ok || !result.data || !Array.isArray(result.data.public_keys)) {
      req.session.flash = {
        type: 'warning',
        message: `Could not read the licence roots: ${(result.data && (result.data.error?.message || result.data.message || result.data.error)) || result.status}`,
      };
      return res.redirect('/settings');
    }

    const roots = Array.isArray(result.data.roots) ? result.data.roots : [];
    const lines = [
      '# SaaS Stack licence roots — PUBLIC keys',
      '# Algorithm: ed25519, base64 of the raw 32 bytes, one per line.',
      '# Bake ALL of these into the app build as its trusted root LIST. A single',
      '# constant is what turns a lost or replaced root into "rebuild and',
      '# redistribute every binary"; a list makes rotation free.',
      '# The order is not significant: a licence verifies if ANY of them signed it.',
      '#',
    ];
    for (const key of result.data.public_keys) {
      const meta = roots.find(r => r.public_key === key);
      if (meta) {
        lines.push(`# ${meta.root_id}${meta.label ? ` (${meta.label})` : ''}${meta.active ? ' — active, signs' : ''}`);
      }
      lines.push(key);
    }
    lines.push('');

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="license-roots.pub"');
    res.send(lines.join('\n'));
  } catch (err) {
    console.error('Licence root download error:', err);
    req.session.flash = { type: 'warning', message: `Error: ${err.message}` };
    res.redirect('/settings');
  }
});

// ── Licence root actions ────────────────────────────────────────────────────
// Create, activate, revoke, export. The first three are ordinary super-admin
// POSTs; export is not, and has its own password prompt below.

function licenseRootFlash(req, result, okMessage) {
  if (result.ok) {
    req.session.flash = { type: 'success', message: okMessage };
    return;
  }
  const data = result.data || {};
  const message = (data.error && data.error.message) || data.message || data.error || `platform-api returned ${result.status}`;
  req.session.flash = { type: 'warning', message: String(message) };
}

// Another root. Deliberately the slow path: no shipped binary trusts it until
// its public key goes out in a release, so it is created inactive.
app.post('/settings/license-roots', requireSuperAdmin, async (req, res) => {
  try {
    const label = (req.body.label || '').trim();
    const result = await platformApi('POST', '/api/v1/licensing/roots', label ? { label } : {});
    licenseRootFlash(
      req,
      result,
      'Created a licence root. It is INACTIVE, and no shipped binary trusts it until its public key ships in a release — bake the updated root list into your apps before activating it.',
    );
  } catch (err) {
    console.error('Licence root create error:', err);
    req.session.flash = { type: 'warning', message: `Error: ${err.message}` };
  }
  res.redirect('/settings');
});

// New licences are signed with it from here on. Everything already issued keeps
// verifying, because an app trusts the whole list.
app.post('/settings/license-roots/:rootId/activate', requireSuperAdmin, async (req, res) => {
  try {
    const result = await platformApi('POST', `/api/v1/licensing/roots/${encodeURIComponent(req.params.rootId)}/activate`);
    licenseRootFlash(req, result, 'Activated. Every licence issued from now on is signed with this root; licences already issued keep working.');
  } catch (err) {
    console.error('Licence root activate error:', err);
    req.session.flash = { type: 'warning', message: `Error: ${err.message}` };
  }
  res.redirect('/settings');
});

// Revoke bars the root from SIGNING. It does not invalidate licences already
// signed by it, and the flash must not let anyone believe otherwise: those are
// checked offline against a baked-in list, and there is nowhere to send a
// revocation.
app.post('/settings/license-roots/:rootId/revoke', requireSuperAdmin, async (req, res) => {
  try {
    const result = await platformApi('POST', `/api/v1/licensing/roots/${encodeURIComponent(req.params.rootId)}/revoke`);
    licenseRootFlash(
      req,
      result,
      'Revoked for signing. Licences already signed by this root are NOT invalidated — they are verified offline against the root list baked into each binary, and keep working until they expire.',
    );
  } catch (err) {
    console.error('Licence root revoke error:', err);
    req.session.flash = { type: 'warning', message: `Error: ${err.message}` };
  }
  res.redirect('/settings');
});

// The password prompt. A session on this portal is not authorisation to hand
// out the key that mints every licence the stack will ever issue, so the
// licence root password is asked for again and verified against the stored key.
app.get('/settings/license-roots/:rootId/export', requireSuperAdmin, async (req, res) => {
  try {
    const listed = await platformApi('GET', '/api/v1/licensing/roots');
    const root = listed.ok && listed.data && Array.isArray(listed.data.roots)
      ? listed.data.roots.find(r => r.root_id === req.params.rootId)
      : null;
    if (!root) {
      req.session.flash = { type: 'warning', message: 'No such licence root.' };
      return res.redirect('/settings');
    }
    res.send(layout('Export licence root', licenseRootExportForm(root, null), req.session.user));
  } catch (err) {
    console.error('Licence root export form error:', err);
    req.session.flash = { type: 'warning', message: `Error: ${err.message}` };
    res.redirect('/settings');
  }
});

// The download. platform-api verifies the password by opening the stored
// envelope with it — the stack keeps no copy of the password, so the key
// itself is the only thing it can be checked against. What comes back is still
// ENCRYPTED; the password is never in the file.
app.post('/settings/license-roots/:rootId/export', requireSuperAdmin, async (req, res) => {
  const rootId = req.params.rootId;
  try {
    const password = req.body.password || '';
    const result = await platformApi('POST', `/api/v1/licensing/roots/${encodeURIComponent(rootId)}/export`, { password });

    if (!result.ok || !result.data || !result.data.private_key_encrypted) {
      const data = result.data || {};
      const message = (data.error && data.error.message) || data.message || data.error || `platform-api returned ${result.status}`;
      const listed = await platformApi('GET', '/api/v1/licensing/roots');
      const root = listed.ok && listed.data && Array.isArray(listed.data.roots)
        ? listed.data.roots.find(r => r.root_id === rootId)
        : null;
      if (!root) {
        req.session.flash = { type: 'warning', message: String(message) };
        return res.redirect('/settings');
      }
      return res.status(403).send(layout('Export licence root', licenseRootExportForm(root, String(message)), req.session.user));
    }

    const body = JSON.stringify(
      {
        root_id: result.data.root_id,
        label: result.data.label,
        algorithm: result.data.algorithm,
        public_key: result.data.public_key,
        created_at: result.data.created_at,
        note:
          'private_key_encrypted opens with LICENSE_ROOT_PASSWORD (scrypt -> AES-256-GCM). ' +
          'The password is deliberately not in this file. Store the two apart: together they ' +
          'are simply the signing key, and losing the password loses this root for good.',
        private_key_encrypted: result.data.private_key_encrypted,
      },
      null,
      2,
    );

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="license-root-${rootId}.json"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(`${body}\n`);
  } catch (err) {
    console.error('Licence root export error:', err);
    req.session.flash = { type: 'warning', message: `Error: ${err.message}` };
    res.redirect('/settings');
  }
});

app.post('/settings', requireSuperAdmin, async (req, res) => {
  try {
    if (req.body.registrationAllowed !== undefined) {
      const registrationAllowed = req.body.registrationAllowed === 'true';
      const result = await keycloakRealmApi('PUT', { registrationAllowed });
      if (!result.ok) {
        const msg = result.data?.errorMessage || result.data?.error || 'Unknown error';
        req.session.flash = { type: 'warning', message: `Failed to update setting: ${msg}` };
        return res.redirect('/settings');
      }

      // Also toggle user creation in the "first broker login" flow so that
      // social logins (Google, etc.) cannot create new accounts when
      // registration is disabled.
      try {
        await setFirstBrokerLoginCreation(registrationAllowed);
      } catch (err) {
        console.error('Failed to update first broker login flow:', err.message);
      }

      req.session.flash = { type: 'success', message: `User registration ${registrationAllowed ? 'enabled' : 'disabled'}.` };
    } else if (req.body.verifyEmail !== undefined) {
      const verifyEmail = req.body.verifyEmail === 'true';
      const result = await keycloakRealmApi('PUT', { verifyEmail });
      if (!result.ok) {
        const msg = result.data?.errorMessage || result.data?.error || 'Unknown error';
        req.session.flash = { type: 'warning', message: `Failed to update setting: ${msg}` };
        return res.redirect('/settings');
      }
      req.session.flash = { type: 'success', message: `Email verification ${verifyEmail ? 'enabled' : 'disabled'}.` };
    }
  } catch (err) {
    console.error('Settings update error:', err);
    req.session.flash = { type: 'warning', message: `Error: ${err.message}` };
  }
  res.redirect('/settings');
});

// ── The sign-in policy ──────────────────────────────────────────────────────
//
// One PUT to the gateway, which reads the realm, applies the blocks and
// writes it -- the portal never holds a Keycloak admin token for this. The
// answer is what the realm now has, so the flash can say what landed.
app.post('/settings/sign-in-policy', requireSuperAdmin, async (req, res) => {
  const { update, errors } = parsePolicyForm(req.body || {});
  if (errors.length > 0) {
    req.session.flash = { type: 'warning', message: `Sign-in policy not saved: ${errors.join('; ')}` };
    return res.redirect('/settings');
  }
  try {
    const result = await authGatewayApi('PUT', '/internal/realm/policy', update);
    if (result.ok) {
      const saved = result.data?.data || {};
      const mfa = { off: 'no second factor', optional: 'second factor optional', required: 'second factor required' }[saved.mfa] || saved.mfa;
      req.session.flash = {
        type: 'success',
        message: `Sign-in policy saved: ${mfa}, ` +
          `${saved.bruteForce && saved.bruteForce.enabled ? `lockout after ${saved.bruteForce.failureFactor} failures` : 'no lockout'}, ` +
          `sessions idle ${Math.round((saved.sessions?.idleSeconds || 0) / 60)} min / max ${Math.round((saved.sessions?.maxSeconds || 0) / 3600)} h.`,
      };
    } else {
      const issues = result.data?.error?.details?.issues;
      const msg = Array.isArray(issues) && issues.length > 0
        ? issues.map((i) => `${(i.path || []).join('.')}: ${i.message}`).join('; ')
        : result.data?.error?.message || result.data?.message || `auth-gateway answered ${result.status}`;
      req.session.flash = { type: 'warning', message: `Sign-in policy not saved: ${msg}` };
    }
  } catch (err) {
    req.session.flash = { type: 'warning', message: `Sign-in policy not saved: ${err.message}` };
  }
  res.redirect('/settings');
});

async function setFirstBrokerLoginCreation(enabled) {
  const token = await getKeycloakAdminToken();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const baseUrl = `${KEYCLOAK_URL}/admin/realms/${REALM}/authentication`;

  // Get executions for the "first broker login" flow
  const execRes = await fetch(`${baseUrl}/flows/first%20broker%20login/executions`, { headers });
  if (!execRes.ok) throw new Error(`Failed to get flow executions: ${execRes.status}`);
  const executions = await execRes.json();

  // Find the "idp-create-user-if-unique" execution
  const createUserExec = executions.find(e => e.providerId === 'idp-create-user-if-unique');
  if (!createUserExec) {
    console.warn('[settings] idp-create-user-if-unique execution not found in first broker login flow');
    return;
  }

  // Set to ALTERNATIVE (enabled) or DISABLED
  const newRequirement = enabled ? 'ALTERNATIVE' : 'DISABLED';
  if (createUserExec.requirement === newRequirement) return;

  const updateRes = await fetch(`${baseUrl}/flows/first%20broker%20login/executions`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ ...createUserExec, requirement: newRequirement }),
  });
  if (!updateRes.ok) {
    const err = await updateRes.text();
    throw new Error(`Failed to update execution: ${updateRes.status} ${err}`);
  }
  console.log(`[settings] First broker login user creation: ${newRequirement}`);
}

// ── SMTP Settings ───────────────────────────────────────────────────────────
app.post('/settings/smtp', requireSuperAdmin, async (req, res) => {
  try {
    const { from, fromDisplayName, replyTo, host, port, encryption, auth, user, password } = req.body;

    const smtpServer = {
      from: from || '',
      fromDisplayName: fromDisplayName || '',
      replyTo: replyTo || '',
      host: host || '',
      port: String(port || '587'),
      ssl: encryption === 'ssl' ? 'true' : 'false',
      starttls: encryption === 'starttls' ? 'true' : 'false',
      auth: auth === 'true' ? 'true' : 'false',
    };

    if (auth === 'true') {
      smtpServer.user = user || '';
      // A blank field keeps the stored password, but only for the server it was
      // typed for: a save that changes where or as whom it is sent needs it
      // again. The mask stands for a blank field: Keycloak would read it as
      // "keep the stored one".
      if (password && password !== '**********') {
        smtpServer.password = password;
      } else {
        const currentRealm = await keycloakRealmApi('GET');
        if (!currentRealm.ok) {
          req.session.flash = { type: 'warning', message: 'Nothing was saved: the stored SMTP settings could not be read. Please try again.' };
          return res.redirect('/settings');
        }
        const current = currentRealm.data?.smtpServer || {};
        if (current.password) {
          const unchanged = smtpServer.host === (current.host || '')
            && smtpServer.port === String(current.port || '587')
            && smtpServer.ssl === String(current.ssl || 'false')
            && smtpServer.starttls === String(current.starttls || 'false')
            && smtpServer.user === (current.user || '');
          if (!unchanged) {
            req.session.flash = { type: 'warning', message: 'Nothing was saved: the server, port, encryption or user changed, so please type the SMTP password again.' };
            return res.redirect('/settings');
          }
          smtpServer.password = current.password;
        }
      }
    }

    const result = await keycloakRealmApi('PUT', { smtpServer });
    if (result.ok || result.status === 204) {
      req.session.flash = { type: 'success', message: 'SMTP settings saved.' };
    } else {
      const msg = result.data?.errorMessage || result.data?.error || 'Unknown error';
      req.session.flash = { type: 'warning', message: `Failed to save SMTP settings: ${msg}` };
    }
  } catch (err) {
    console.error('SMTP settings error:', err);
    req.session.flash = { type: 'warning', message: `Error: ${err.message}` };
  }
  res.redirect('/settings');
});

// ── Identity Provider Management ────────────────────────────────────────────
// In identity-providers.js: the realm-wide social logins, and the account
// chooser Google and Microsoft are created with.
// The public cancellation page (§ 312k BGB): no sign-in, four languages.
registerCancelRoutes(app, {
  platformApi,
  authGatewayApi,
  paygateApi,
  secret: SESSION_SECRET,
  brandName: BRAND_NAME,
  brandEmail: BRAND_EMAIL,
  legalName: BRAND_LEGAL_NAME,
  legalUrls: LEGAL_URLS,
});

// The plan page's widget bundle, from this origin (widgets-bundle.js).
registerWidgetsBundle(app, { paygateUrl: PAYGATE_URL });

// Where an app's buy and change buttons go: straight to the order page for
// exactly that purchase (order-step.js).
registerOrderStep(app, { requireAuth, paygateApi, portalUrl: PORTAL_URL, layout });

// The order page in front of Stripe's (order S21): the button that names the
// obligation to pay.
registerOrderRoutes(app, {
  paygateApi,
  authGatewayApi,
  platformApi,
  brandName: BRAND_NAME,
  legalName: BRAND_LEGAL_NAME,
  legalUrls: LEGAL_URLS,
});

// Sign in with Apple (order S19): its card, its secret's renewal, and the
// form-post bridge for its callback. Registered before the generic provider
// routes so `/settings/identity-providers/apple` is this module's.
registerAppleSignInRoutes(app, { keycloakIdpApi, requireSuperAdmin });

registerIdentityProviderRoutes(app, {
  keycloakIdpApi,
  requireSuperAdmin,
  layout,
  renderFlash,
  redirectBase: `${KEYCLOAK_PUBLIC_URL}/realms/${REALM}/broker`,
});

// ── Start ───────────────────────────────────────────────────────────────────
async function main() {
  try {
    await bootstrap();
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Admin Portal running on port ${PORT}`);
      console.log(`Public URL: ${PORTAL_URL}`);
      console.log(`Keycloak realm: ${REALM}`);
      console.log(`Client ID: ${CLIENT_ID}`);
    });
  } catch (err) {
    console.error('Failed to start:', err);
    process.exit(1);
  }
}

// Required by a test, the routes are there and nothing starts.
if (require.main === module) main();

module.exports = { app, sessions };
