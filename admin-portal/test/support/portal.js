/**
 * The whole portal on a local port, for tests of what holds on every page.
 *
 * The services behind it are played by one function: `backend({ service,
 * method, path, query, body })` answers `{ status, data }`, and whatever it
 * leaves undefined is a 404. The sign-in is played too: `browser.signIn()` goes
 * through the portal's own `/auth/login` and `/auth/callback`, only the
 * identity provider's part is made up.
 *
 * Load this before anything else of the portal: it sets the environment.
 */

const http = require('node:http');

const HOSTS = {
  'platform-api.test': 'platform',
  'auth-gateway.test': 'gateway',
  'paygate.test': 'paygate',
  'keycloak.test': 'keycloak',
};

Object.assign(process.env, {
  PORTAL_URL: 'https://auth.example.com',
  PLATFORM_API_URL: 'http://platform-api.test',
  AUTH_GATEWAY_URL: 'http://auth-gateway.test',
  PAYGATE_URL: 'http://paygate.test',
  PAYGATE_PUBLIC_URL: 'https://paygate.example.com',
  AUTH_GATEWAY_PUBLIC_URL: 'https://auth-gw.example.com',
  KEYCLOAK_URL: 'http://keycloak.test',
  KEYCLOAK_PUBLIC_URL: 'https://auth.example.com',
  KEYCLOAK_SVC_CLIENT_ID: 'svc',
  KEYCLOAK_SVC_CLIENT_SECRET: 'svc-secret',
  PLATFORM_ADMIN_KEY: 'test-platform-admin-key-0123456789abcdef',
  SESSION_SECRET: 'test-session-secret-0123456789abcdef0123456789',
  BILLING_PROVIDER: 'stripe',
  BRAND_NAME: 'Example Stack',
});

const { app } = require('../../server');
const { oidc } = require('../../oidc');

const OPERATOR = { sub: 'operator-1', email: 'operator@example.com', name: 'Olivia Operator', email_verified: true };

/** An access token as far as the portal reads one: its expiry. */
function accessToken(secondsLeft = 3600) {
  const part = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ exp: Math.floor(Date.now() / 1000) + secondsLeft })}.x`;
}

/** What a stack answers for a super-admin's sign-in, for a backend to fall back to. */
function keycloakAnswers({ service, path }, { superAdmins = [OPERATOR.sub], disabled = [], attributes = {} } = {}) {
  if (service !== 'keycloak') return undefined;
  if (path.endsWith('/protocol/openid-connect/token')) return { data: { access_token: 'svc-token' } };
  const roles = /\/users\/([^/]+)\/role-mappings\/realm$/.exec(path);
  if (roles) return { data: superAdmins.includes(roles[1]) ? [{ name: 'super-admin' }] : [] };
  const account = /^\/admin\/realms\/[^/]+\/users\/([^/]+)$/.exec(path);
  if (account && superAdmins.includes(account[1])) return { data: { id: account[1], enabled: !disabled.includes(account[1]), attributes } };
  if (path.endsWith('/roles/super-admin/users')) return { data: superAdmins.map((id) => ({ id })) };
  return undefined;
}

class Browser {
  constructor(port, user, headers = {}) {
    this.port = port;
    this.user = user;
    this.headers = headers;
    this.cookies = new Map();
  }

  request(method, path, { body, headers = {} } = {}) {
    const payload = body === undefined ? undefined : new URLSearchParams(body).toString();
    const all = {
      host: 'auth.example.com',
      'x-forwarded-proto': 'https',
      ...(this.cookies.size > 0 ? { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
      ...(payload === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(payload) }),
      ...this.headers,
      ...headers,
    };
    for (const [k, v] of Object.entries(all)) if (v === undefined) delete all[k];
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: this.port, method, path, headers: all }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          for (const line of res.headers['set-cookie'] || []) {
            const [pair] = line.split(';');
            const at = pair.indexOf('=');
            this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
          }
          resolve({ status: res.statusCode, headers: res.headers, location: res.headers.location, text });
        });
      });
      req.on('error', reject);
      req.end(payload);
    });
  }

  get(path, options) { return this.request('GET', path, options); }

  /** A form on one of the portal's own pages, as a browser sends it. */
  post(path, body = {}, options = {}) {
    return this.request('POST', path, {
      body, ...options, headers: { origin: 'https://auth.example.com', 'sec-fetch-site': 'same-origin', ...options.headers },
    });
  }

  /** Sign in, landing on `next`; answers the callback's response. */
  async signIn(next = '') {
    const login = await this.get(`/auth/login${next ? `?next=${encodeURIComponent(next)}` : ''}`);
    const state = new URL(login.location).searchParams.get('state');
    return this.callback(state);
  }

  callback(state) {
    signingIn.set(state, this.user);
    return this.get(`/auth/callback?state=${state}&code=c`);
  }
}

const signingIn = new Map();
let tokens = () => ({ access_token: accessToken(), refresh_token: 'refresh', id_token: 'id' });
let seq = 0;

async function startPortal({ backend }) {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const service = HOSTS[url.hostname];
    if (!service) return realFetch(input, init);
    let body = init.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* a form stays text */ } }
    const call = { service, method: init.method || 'GET', path: decodeURIComponent(url.pathname), query: url.searchParams, body, headers: new Headers(init.headers) };
    calls.push(call);
    // A backend that never answers is given up on when the caller gives up.
    const answer = await Promise.race([
      backend(call),
      new Promise((_, reject) => { init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true }); }),
    ]);
    const { status = 200, data = null } = answer || { status: 404, data: { error: 'NOT_FOUND' } };
    if (data instanceof Error) throw data;
    return new Response(status === 204 ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  };

  oidc.createAuthorizationRequest = async (store) => {
    const state = `state-${seq += 1}`;
    await store.put(state, { state, nonce: 'n'.repeat(43), codeVerifier: 'v'.repeat(43), createdAt: Date.now() });
    return { url: `https://auth.example.com/realms/saas-stack/login?state=${state}` };
  };
  oidc.handleCallback = async (store, query) => {
    const tx = await store.take(String(query.state || ''));
    if (!tx) throw Object.assign(new Error('no such login'), { code: 'invalid_state' });
    return { tokens: tokens(), user: signingIn.get(query.state) };
  };
  oidc.refresh = async () => tokens();
  oidc.logoutUrl = async () => 'https://auth.example.com/';

  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return {
    calls,
    browser: (user = OPERATOR, headers) => new Browser(server.address().port, user, headers),
    /** What the identity provider hands out from here on. */
    setTokens(make) { tokens = make; },
    async stop() {
      globalThis.fetch = realFetch;
      server.closeAllConnections();
      await new Promise((resolve) => { server.close(resolve); });
    },
  };
}

module.exports = { startPortal, keycloakAnswers, accessToken, OPERATOR };
