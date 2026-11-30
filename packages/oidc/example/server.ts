/**
 * A tiny web app on the IT-Trail SaaS Stack, in Node: it registers itself,
 * signs a user in, shows who they are, and links to the two pages it does not
 * build.
 *
 * It runs from a COLD START — no client id, no client secret, no app in the
 * stack. The registrar creates the realm client and the sign-in reads the
 * secret straight out of the registration, which is the same story
 * `sdk/go/example` and `sdk/python/example` tell.
 *
 *   PLATFORM_ADMIN_KEY=$(grep '^PLATFORM_ADMIN_KEY=' docker_compose_pkg_dev/.env | cut -d= -f2) \
 *   npx tsx packages/oidc/example/server.ts
 *
 * Then open http://localhost:8098.
 *
 * Environment (every one has a working default for the local dev stack):
 *
 *   STACK_APP_ID        the permanent app identifier   node-sdk-example
 *   STACK_APP_URL       this app's public origin       http://localhost:8098
 *   STACK_ISSUER        the realm as the BROWSER sees it
 *   STACK_DISCOVERY_URL where THIS PROCESS fetches discovery, when different
 *   PLATFORM_URL        the platform API
 *   PLATFORM_ADMIN_KEY  the operator's key — required to self-register
 *   AUTH_GATEWAY_URL    optional; routes the code exchange through the gateway,
 *                       which is what stamps `app_access_<appId>`
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

import { OidcClient } from '../src/client.js';
import { Registrar } from '../src/registration.js';
import { MemoryTransactionStore } from '../src/store.js';
import { accountUrl, planUrl } from '../src/urls.js';
import { isOidcError } from '../src/errors.js';
import type { StackUser } from '../src/types.js';

const env = (key: string, fallback = ''): string => process.env[key]?.trim() || fallback;

const appId = env('STACK_APP_ID', 'node-sdk-example');
const appName = env('STACK_APP_NAME', 'Node SDK Example');
const appUrl = env('STACK_APP_URL', 'http://localhost:8098').replace(/\/$/, '');
const issuer = env('STACK_ISSUER', 'http://auth.saas.localtest.me:8080/realms/saas-stack');
const portalUrl = env('STACK_PORTAL_URL', 'http://auth.saas.localtest.me:8080');
const platformUrl = env('PLATFORM_URL', 'http://platform.saas-stack.saas.localtest.me:8080');
// The first boot registers with the operator's PLATFORM_ADMIN_KEY; the
// response carries the app's own apiKey (register scope), which every later
// boot uses instead -- set SAAS_STACK_APP_KEY and drop the master key.
const adminKey = env('PLATFORM_ADMIN_KEY');
const appKey = env('SAAS_STACK_APP_KEY');
const gatewayUrl = env('AUTH_GATEWAY_URL', 'http://auth-gw.saas-stack.saas.localtest.me:8080').replace(/\/$/, '');
const discoveryUrl = env('STACK_DISCOVERY_URL') || undefined;
const port = Number(env('PORT', new URL(appUrl).port || '8098'));

const callbackUri = `${appUrl}/auth/callback`;

// ── 1. Self-registration ─────────────────────────────────────────────────────
//
// Convergent and safe on every boot, and it can neither block nor fail startup:
// a stack that is briefly unreachable must not stop this app from serving. The
// declaration says only what this app alone knows — there is nowhere in it to
// put an identity provider, a password policy, MFA or realm registration,
// because those are the realm's and shared with every other app.
const registration = adminKey || appKey
  ? new Registrar({ platformUrl, adminKey: adminKey || undefined, appKey: appKey || undefined }).registerInBackground({
      appId,
      displayName: appName,
      auth: {
        // Built from the same appUrl the login handler redirects with, so a
        // declared URI and a used URI cannot disagree.
        redirectUris: [callbackUri],
        webOrigins: [appUrl],
      },
      billing: {
        tierAfterRegistration: 'free',
        tiers: [
          {
            key: 'free',
            displayName: { en: 'Free' },
            features: [{ en: 'One workspace' }],
            // No amount: this tier creates no product at the payment processor,
            // which is how a free plan says so.
          },
          {
            key: 'pro',
            displayName: { en: 'Pro' },
            features: [{ en: 'Ten workspaces' }, { en: 'Priority support' }],
            // The AMOUNT, never a provider price id. `'price_1Abc'` here is a
            // compile error, not a product priced at nothing.
            monthlyPrice: '9.00',
            annualPrice: '90.00',
            currency: 'EUR',
            featured: true,
          },
        ],
      },
      email: { brandName: appName },
    })
  : undefined;

if (!registration) {
  console.warn('[example] PLATFORM_ADMIN_KEY is unset: not self-registering, expecting STACK_CLIENT_SECRET');
}

// ── 2. The client ────────────────────────────────────────────────────────────
const client = new OidcClient({
  // What the BROWSER sees, and therefore the `iss` on every token.
  issuer,
  // What THIS PROCESS can reach, when that is different. Keycloak answers over
  // the internal address with front-channel URLs on its public hostname and
  // back-channel URLs on the address it was asked over, so one document gives
  // both halves correctly.
  discoveryUrl,
  clientId: env('STACK_CLIENT_ID', `${appId}-app`),
  // The secret is LEARNED from the registration, after this object is built —
  // so it is read through a getter rather than captured. This is what makes a
  // cold start work: a sign-in that arrives before the stack has answered waits
  // for the secret instead of failing with `unauthorized_client`.
  clientSecret: registration ? registration.clientSecret : env('STACK_CLIENT_SECRET'),
  redirectUri: callbackUri,
  // Send the exchange through the gateway, which enforces per-app registration
  // and stamps `app_access_<appId>` into the token.
  tokenEndpoint: gatewayUrl
    ? `${gatewayUrl}/api/v1/${encodeURIComponent(appId)}/protocol/openid-connect/token`
    : undefined,
});

// ── 3. Sessions ──────────────────────────────────────────────────────────────
//
// A cookie and a Map. A real app has a session library; the SDK cares about
// neither, which is the point of TransactionStore being two methods.

interface Session {
  user?: StackUser;
  idToken?: string;
  appAccess: string[];
  realmRoles: string[];
  transactions: MemoryTransactionStore;
}

const SESSION_COOKIE = 'nodesdk_session';
const sessions = new Map<string, Session>();

function readCookie(req: IncomingMessage, name: string): string | undefined {
  return req.headers.cookie
    ?.split(';')
    .map((part) => part.trim().split('='))
    .find(([key]) => key === name)?.[1];
}

function session(req: IncomingMessage, res: ServerResponse): Session {
  const existing = readCookie(req, SESSION_COOKIE);
  if (existing && sessions.has(existing)) return sessions.get(existing)!;
  const id = randomUUID();
  const fresh: Session = { appAccess: [], realmRoles: [], transactions: new MemoryTransactionStore() };
  sessions.set(id, fresh);
  res.setHeader(
    'set-cookie',
    `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax${appUrl.startsWith('https://') ? '; Secure' : ''}`,
  );
  return fresh;
}

function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
}

function escape(value: unknown): string {
  return String(value ?? '').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

// ── 4. The three routes any app needs, and one page ──────────────────────────

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', appUrl);
    const sess = session(req, res);

    if (url.pathname === '/auth/login') {
      const request = await client.createAuthorizationRequest(sess.transactions, { returnTo: '/' });
      res.writeHead(302, { location: request.url });
      res.end();
      return;
    }

    if (url.pathname === '/auth/callback') {
      try {
        const result = await client.handleCallback(sess.transactions, url.searchParams);
        sess.user = result.user;
        sess.idToken = result.tokens.id_token;
        sess.appAccess = Object.keys(result.claims)
          .filter((claim) => claim.startsWith('app_access_'))
          .map((claim) => `${claim}=${String(result.claims[claim])}`);
        sess.realmRoles = (result.claims.realm_access as { roles?: string[] } | undefined)?.roles ?? [];
        // The SDK never redirects to returnTo; validate it first. Anything that
        // is not a same-site path is an open redirect waiting to happen.
        const to = result.transaction.returnTo;
        res.writeHead(302, { location: to?.startsWith('/') && !to.startsWith('//') ? to : '/' });
        res.end();
      } catch (err: unknown) {
        // The CODE is what an app decides on — never the message.
        const code = isOidcError(err) ? err.code : 'unknown';
        console.error('[example] sign-in failed:', err);
        // A forged or stale `state` is the user's problem, not the server's:
        // 400, never 500. All four SDKs answer the same way.
        const status = code === 'invalid_state' ? 400 : code === 'authorization_error' ? 403 : 500;
        html(res, status, `<p>Sign-in failed (<code>${escape(code)}</code>).</p><p><a href="/">Back</a></p>`);
      }
      return;
    }

    if (url.pathname === '/auth/logout') {
      const to = await client.logoutUrl({ postLogoutRedirectUri: `${appUrl}/`, idTokenHint: sess.idToken });
      // Destroy our own session FIRST: an IdP logout that fails must not leave
      // the user signed into this app.
      sessions.delete(readCookie(req, SESSION_COOKIE) ?? '');
      res.writeHead(302, { location: to });
      res.end();
      return;
    }

    if (url.pathname === '/me') {
      if (!sess.user) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"not signed in"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ user: sess.user, appAccess: sess.appAccess, realmRoles: sess.realmRoles }, null, 2));
      return;
    }

    if (url.pathname !== '/') {
      html(res, 404, '<p>Not found.</p>');
      return;
    }

    const style =
      'body{font:16px/1.6 system-ui,sans-serif;max-width:44rem;margin:4rem auto;padding:0 1.5rem;' +
      'background:#14110d;color:#e8e2d8}a{color:#f0b429}dt{color:#8a8072;font-size:.85rem;margin-top:.6rem}' +
      'dd{margin:0;font-family:ui-monospace,monospace}code{background:#221d16;padding:.1rem .35rem;border-radius:.2rem}';

    if (!sess.user) {
      html(
        res,
        200,
        `<!doctype html><meta charset=utf-8><title>${escape(appName)}</title><style>${style}</style>` +
          `<h1>${escape(appName)}</h1><p><a href="/auth/login">Sign in</a></p>`,
      );
      return;
    }

    html(
      res,
      200,
      `<!doctype html><meta charset=utf-8><title>${escape(appName)}</title><style>${style}</style>` +
        `<h1>${escape(appName)}</h1><p>Signed in.</p><dl>` +
        `<dt>sub — the stable id; key your records on this, never on the email</dt><dd>${escape(sess.user.sub)}</dd>` +
        `<dt>email</dt><dd>${escape(sess.user.email)} ${sess.user.email_verified ? '(verified)' : ''}</dd>` +
        `<dt>name</dt><dd>${escape(sess.user.name)}</dd>` +
        `<dt>app_access_* — the apps this user has ever signed into</dt><dd>${
          sess.appAccess.length
            ? sess.appAccess.map((entry) => `<code>${escape(entry)}</code>`).join(' ')
            : '<em>none in this ID token</em>'
        }</dd>` +
        `<dt>realm roles</dt><dd>${sess.realmRoles.map((role) => `<code>${escape(role)}</code>`).join(' ')}</dd>` +
        `</dl><p>` +
        `<a href="${escape(accountUrl(issuer, { referrer: `${appId}-app`, referrerUri: callbackUri }))}">Manage my account</a> · ` +
        `<a href="${escape(planUrl(portalUrl, appId))}">Manage my plan</a> · ` +
        `<a href="/auth/logout">Sign out</a></p>` +
        `<p><small>Neither of the first two is a page this app builds. That is the point.</small></p>`,
    );
  })().catch((err: unknown) => {
    console.error('[example] unhandled:', err);
    if (!res.headersSent) html(res, 500, '<p>Something went wrong.</p>');
  });
});

server.listen(port, () => {
  console.log(`[example] ${appName} listening on ${appUrl} (app_id ${appId})`);
  console.log(`[example]   issuer   ${issuer}`);
  if (gatewayUrl) console.log(`[example]   token    through the gateway at ${gatewayUrl}`);
  if (registration) {
    void registration.done.then(() => {
      const result = registration.result();
      console.log(
        result
          ? `[example]   registered: client=${result.clientId} secret=${result.clientSecret ? 'received' : 'none'} ` +
              `api_key=${result.apiKey ? 'issued (first registration)' : 'already held'}`
          : `[example]   registration failed (${registration.error()?.code}); serving anyway`,
      );
    });
  }
});
