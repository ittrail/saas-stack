// Which app a page the portal serves is really about.
//
// The portal signs in as its own client, `admin-portal-app`, also for a
// customer who followed an app's "Manage subscription" link to the hosted plan
// page. Keycloak's login page fetched `/branding/admin-portal-app` for that and
// showed the stack's look, between the app and a plan page that wears the
// app's. So the portal names the app in that authorization request as
// `referrer=<appId>-app` — Keycloak's own convention, the one the account
// console reads already — and the login theme (branding.ftl) and the
// auth-gateway's selector and consent pages wear that app's look for this one
// sign-in. Only the look: what is signed in to, and the terms asked for, stay
// the portal's.

// The platform's app id rule (platform-api services/app-id.ts).
const APP_ID_RE = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;

// The rule for an app's CLI client id (packages/shared mcp-cli-client.ts).
const CLI_CLIENT_ID_RE = /^[a-z0-9-]{3,64}$/;

/**
 * The `referrer` for a sign-in that will land on `next`: the app's client id
 * when `next` is that app's plan page or its order step (order-step.js), ''
 * for every page of the portal's own.
 */
function referrerFor(next) {
  const m = typeof next === 'string' ? /^\/apps\/([^/?#]+)\/(?:plan|order)(?:[/?#]|$)/.exec(next) : null;
  if (!m || !APP_ID_RE.test(m[1]) || m[1] === 'admin-portal') return '';
  return `${m[1]}-app`;
}

/**
 * The app id behind an app's own client `<appId>-app`, or '' for any other
 * id. The route is public and the theme lookup behind it carries the platform
 * admin key, so the id must never reach that path as it came in: `..` or a
 * decoded `/` in it would turn the lookup into a different request.
 */
function brandingAppId(clientId) {
  if (typeof clientId !== 'string' || !clientId.endsWith('-app')) return '';
  const appId = clientId.slice(0, -4);
  return APP_ID_RE.test(appId) ? appId : '';
}

/**
 * The public `/branding/:clientId`: the stored theme of the app a client signs
 * people in for, or `{}`.
 *
 * `<appId>-app` is that app. Any other id may be an app's CLI client
 * (`mcp.cliClient`, `example-git`), whose id is free, so the auth-gateway is
 * asked (`GET /internal/clients/:clientId/app`), and it names an app only
 * for a client carrying the stack's own marker. A client anybody registered
 * — an MCP connector, through DCR — gets no app's look: its consent page in
 * an app's dress would be a phishing aid. An id that is no client id is
 * answered `{}` before anything is asked.
 *
 * The client -> app answer, app or none, is remembered for `ttlMs` (the login
 * page asks on every load) and for at most `maxEntries` clients, because the
 * route is public. A failed lookup is not remembered. The theme itself is read
 * every time, as it always was, so a theme change shows on the next page.
 */
function createBrandingLookup({ gatewayApi, ttlMs = 60_000, maxEntries = 500, now = Date.now }) {
  const known = new Map(); // clientId -> { appId, at }

  async function appOfClient(clientId) {
    const hit = known.get(clientId);
    if (hit && now() - hit.at < ttlMs) return hit.appId;
    const res = await gatewayApi('GET', `/internal/clients/${encodeURIComponent(clientId)}/app`);
    if (!res.ok) return '';
    const answer = res.data?.data?.appId;
    const appId = typeof answer === 'string' && APP_ID_RE.test(answer) ? answer : '';
    known.delete(clientId);
    while (known.size >= maxEntries) known.delete(known.keys().next().value);
    known.set(clientId, { appId, at: now() });
    return appId;
  }

  return async function brandingFor(clientId) {
    let appId = brandingAppId(clientId);
    if (!appId) {
      if (typeof clientId !== 'string' || clientId.endsWith('-app') || !CLI_CLIENT_ID_RE.test(clientId)) return {};
      appId = await appOfClient(clientId);
      if (!appId) return {};
    }
    const themeRes = await gatewayApi('GET', `/api/v1/${encodeURIComponent(appId)}/theme`);
    return themeRes.ok && themeRes.data ? (themeRes.data.data || themeRes.data) : {};
  };
}

module.exports = { referrerFor, brandingAppId, createBrandingLookup };
