/**
 * An MCP sign-in meets the consent gate (docs/mcp.md, "MCP sign-ins pass the consent gate").
 *
 * The operator's rule: the gate is never bypassed. A dynamically registered
 * client is steered to `/api/v1/_mcp/realms/:realm/auth` by discovery, and
 * that endpoint runs the SAME state machine as a first-party sign-in, with
 * the app resolved from the request instead of from the path, the login hop
 * under the app's own client (the DCR client has no gate return URL), and the
 * final hop to Keycloak with the client's original parameters.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { consentFormValue } from '@saas-stack/shared';
import type { AuthProvider, ConsentDocument, RedisClient } from '@saas-stack/shared';
import {
  consentGateRoutes,
  mcpAppsFrom,
  redirectUriMatches,
  resolveMcpApp,
  type McpApp,
} from '../src/routes/consent-gate.js';
import type { AuthGatewayConfig } from '../src/config.js';
import type { ConsentStore } from '../src/services/consent-store.js';
import { registerErrorHandler } from '../src/http/error-handler.js';
import { cimdClients } from '../src/services/cimd-clients.js';
import { DCR_STATE_KEY } from '../src/services/dcr-janitor.js';
import { silentLogger } from './harness.js';

const GATEWAY = 'http://gw.test';
const KEYCLOAK = 'http://auth.test';
const REALM = 'saas-stack';
const USER = '11111111-2222-4333-8444-555555555555';
const DCR_CLIENT = '5b0c9a1e-7c1f-4d8e-9a55-0c0ffee00001';
const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata';
const CALLBACK = 'http://localhost:33418/callback';
const RESOURCE = 'https://example.test/mcp';

const MCP_APPS: McpApp[] = [
  { appId: 'example', resourceUrl: RESOURCE, scopes: ['example:sites:read', 'example:sites:write'], openToStrangers: true },
  { appId: 'other', resourceUrl: 'https://other.test/mcp/', scopes: ['other:things:read'], openToStrangers: false },
];

const platformDoc: ConsentDocument = {
  scope: 'platform', key: 'terms', version: '1', url: 'https://stack.test/terms', title: {}, source: 'operator', required: true,
};
const appDoc: ConsentDocument = {
  scope: 'example', key: 'terms', version: '2026', url: 'https://example.test/terms', title: {}, source: 'app', required: true,
};

describe('mcpAppsFrom', () => {
  const row = (appId: string, resourceUrl?: string, scopes: string[] = [], extra: Partial<{ status: string; deletedAt: Date }> = {}) => ({
    appId, status: 'active', deletedAt: null, config: resourceUrl ? { mcp: { resourceUrl, scopes: scopes.map((name) => ({ name })), dcr: { enabled: true } } } : {}, ...extra,
  });

  it('lists the active apps with MCP', () => {
    const apps = mcpAppsFrom([
      row('plain'), row('notes', RESOURCE, ['notes:a:read']),
      row('later', 'https://later.test/mcp', [], { status: 'pending' }), row('gone', 'https://gone.test/mcp', [], { deletedAt: new Date() }),
    ]);
    assert.deepEqual(apps, [{ appId: 'notes', resourceUrl: RESOURCE, scopes: ['notes:a:read'], openToStrangers: true }]);
  });

  it("gives a name two records declare to its owner alone, so the owner's sign-ins go on", () => {
    const apps = mcpAppsFrom([
      row('shop', 'https://shop.test/mcp', ['shop:orders:read', 'notes:a:read']),
      row('notes', RESOURCE, ['notes:a:read']),
      row('copy', `${RESOURCE}/`, ['copy:a:read']),
    ]);
    assert.deepEqual(apps.map((app) => [app.appId, app.scopes]), [['shop', ['shop:orders:read']], ['notes', ['notes:a:read']]]);
  });
});

describe('resolveMcpApp', () => {
  it('matches the resource against an app\'s resourceUrl, trailing slash ignored either way', () => {
    assert.equal(resolveMcpApp(MCP_APPS, RESOURCE, null)?.appId, 'example');
    assert.equal(resolveMcpApp(MCP_APPS, `${RESOURCE}/`, null)?.appId, 'example');
    assert.equal(resolveMcpApp(MCP_APPS, 'https://other.test/mcp', null)?.appId, 'other');
  });

  it('falls back to a requested scope that is one of an app\'s MCP scopes', () => {
    assert.equal(resolveMcpApp(MCP_APPS, null, 'openid example:sites:write')?.appId, 'example');
    assert.equal(resolveMcpApp(MCP_APPS, 'https://unknown.test/mcp', 'other:things:read')?.appId, 'other');
  });

  it('names no app for a request that names none', () => {
    assert.equal(resolveMcpApp(MCP_APPS, null, null), null);
    assert.equal(resolveMcpApp(MCP_APPS, 'https://unknown.test/mcp', 'openid profile'), null);
    assert.equal(resolveMcpApp([], RESOURCE, 'example:sites:read'), null);
  });
});

describe('redirectUriMatches — Keycloak\'s own rules', () => {
  it('an exact match', () => {
    assert.equal(redirectUriMatches('https://claude.ai/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback'), true);
    assert.equal(redirectUriMatches('https://claude.ai/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback2'), false);
  });

  it('a registered value ending in * matches as a prefix', () => {
    assert.equal(redirectUriMatches('https://a.test/cb/*', 'https://a.test/cb/anything'), true);
    assert.equal(redirectUriMatches('https://a.test/cb/*', 'https://evil.test/cb/anything'), false);
  });

  it('a loopback host matches on any port, and on nothing else', () => {
    assert.equal(redirectUriMatches('http://localhost/callback', CALLBACK), true);
    assert.equal(redirectUriMatches('http://localhost:1/callback', CALLBACK), true);
    assert.equal(redirectUriMatches('http://127.0.0.1:8080/callback', 'http://127.0.0.1:5555/callback'), true);
    assert.equal(redirectUriMatches('http://[::1]/callback', 'http://[::1]:5555/callback'), true);
    assert.equal(redirectUriMatches('http://localhost:8080/callback', 'http://localhost:5555/other'), false, 'the path still has to match');
    assert.equal(redirectUriMatches('http://localhost:8080/callback', 'https://localhost:5555/callback'), false, 'so does the scheme');
    assert.equal(redirectUriMatches('http://localhost:8080/callback', 'http://127.0.0.1:8080/callback'), false, 'and the host');
    assert.equal(redirectUriMatches('https://a.test:8443/cb', 'https://a.test:9443/cb'), false, 'a port is only free on loopback');
  });
});

/** Hashes the fake keeps, readable by the tests (the janitor's register among them). */
const hashes = new Map<string, Map<string, string>>();

function fakeRedis(opts: { broken?: boolean } = {}): RedisClient {
  const store = new Map<string, string>();
  hashes.clear();
  const hash = (k: string) => {
    if (!hashes.has(k)) hashes.set(k, new Map());
    return hashes.get(k)!;
  };
  return {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => {
      if (opts.broken) throw new Error('redis is down');
      store.set(k, v);
    },
    del: async (k: string) => { store.delete(k); },
    delIfValue: async (k: string, v: string) => {
      if (opts.broken) throw new Error('redis is down');
      return store.get(k) === v && store.delete(k);
    },
    hget: async (k: string, f: string) => hash(k).get(f) ?? null,
    hset: async (k: string, f: string, v: string) => { hash(k).set(f, v); },
  } as unknown as RedisClient;
}

function idToken(sub: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256' })}.${b64({ sub, email: 'max@example.test', name: 'Max' })}.sig`;
}

async function gateway(opts: {
  consent?: boolean;
  outstanding?: ConsentDocument[];
  brokenRedis?: boolean;
  brokenApps?: boolean;
  registeredRedirects?: string[];
  sharedRealmName?: string;
  cimd?: boolean;
} = {}) {
  const recorded: Array<{ userId: string; decisions: Array<{ decision: string }> }> = [];
  const stamped: Array<{ userId: string; attrs: Record<string, string> }> = [];
  const themeReads: string[] = [];
  const consent = opts.consent === false
    ? null
    : ({
        documentsFor: async () => [platformDoc, appDoc],
        outstanding: async (_u: string, docs: ConsentDocument[]) => opts.outstanding ?? docs,
        record: async (userId: string, decisions: Array<{ decision: string }>) => { recorded.push({ userId, decisions }); },
      } as unknown as ConsentStore);
  const authProvider = {
    getTheme: async (appId: string) => {
      themeReads.push(appId);
      return { displayName: 'Example', primaryColor: '#fff' };
    },
    getUserAttributes: async () => ({}),
    setUserAttributes: async (_t: string, userId: string, attrs: Record<string, string>) => { stamped.push({ userId, attrs }); },
    getClient: async (_appId: string, clientId: string) => ({
      clientId,
      name: clientId,
      enabled: true,
      redirectUris: clientId === DCR_CLIENT || clientId === CLAUDE_CODE ? (opts.registeredRedirects ?? [CALLBACK]) : [],
    }),
    endUserSessions: async () => {},
  } as unknown as AuthProvider;
  const config = {
    ACCOUNT_SELECTOR_ENABLED: true,
    SHARED_REALM_NAME: REALM,
    SHARED_REALM_DISPLAY_NAME: 'Stack',
    BRAND_IMPRINT_URL: '',
    BRAND_PRIVACY_URL: '',
    BRAND_TERMS_URL: '',
  } as unknown as AuthGatewayConfig;
  const fetchImpl: typeof globalThis.fetch = async () =>
    new Response(JSON.stringify({ id_token: idToken(USER) }), { status: 200, headers: { 'content-type': 'application/json' } });

  const gate = consentGateRoutes({
    config,
    authProvider,
    redis: fakeRedis({ broken: opts.brokenRedis }),
    consent,
    keycloakBase: 'http://keycloak.internal',
    keycloakPublicBase: KEYCLOAK,
    gatewayPublicUrl: GATEWAY,
    sharedRealmName: opts.sharedRealmName ?? REALM,
    cimdClients: cimdClients(opts.cimd ?? true, []),
    fetch: fetchImpl,
    appRecord: async (appId: string) => (['example', 'other'].includes(appId) ? { displayName: appId } : null),
    mcpApps: async () => {
      if (opts.brokenApps) throw new Error('db is down');
      return MCP_APPS;
    },
  });
  const fastify: FastifyInstance = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);
  await fastify.register(gate.plugin);
  await fastify.register(gate.edge);
  // The first-party front door, as oidc.ts mounts it: the gate takes the
  // sign-in over, or it would go to Keycloak.
  fastify.get<{ Params: { appId: string } }>('/api/v1/:appId/protocol/openid-connect/auth', async (request, reply) => {
    const query = request.url.split('?')[1] ?? '';
    const taken = await gate.startFlow(request, reply, request.params.appId, REALM, query);
    if (!taken) reply.status(500).send({ error: 'not taken' });
  });
  await fastify.ready();
  return { fastify, recorded, stamped, themeReads };
}

/** What an MCP client sends: PKCE, a resource, its own loopback callback. */
function clientQuery(extra: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({
    response_type: 'code',
    client_id: DCR_CLIENT,
    redirect_uri: CALLBACK,
    scope: 'example:sites:read example:sites:write offline_access',
    state: 'client-state',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    code_challenge_method: 'S256',
    resource: RESOURCE,
    ...extra,
  });
}

function authorize(fastify: FastifyInstance, query: URLSearchParams, realm = REALM) {
  return fastify.inject({ method: 'GET', url: `/api/v1/_mcp/realms/${realm}/auth?${query.toString()}` });
}

/** Start at the MCP gate, come back from the probe signed in. */
async function throughProbe(fastify: FastifyInstance, query = clientQuery()) {
  const start = await authorize(fastify, query);
  assert.equal(start.statusCode, 302, start.body);
  const location = new URL(start.headers.location as string);
  assert.equal(location.searchParams.get('client_id'), 'auth-gateway-session-check', 'the probe runs under the gateway\'s own client');
  const flowId = location.searchParams.get('state')!;
  const cookie = String(start.headers['set-cookie']).split(';')[0];
  const back = await fastify.inject({
    method: 'GET',
    url: `/api/v1/_session-check/callback?state=${flowId}&code=abc`,
    headers: { cookie },
  });
  return { flowId, cookie, back };
}

async function acceptGate(fastify: FastifyInstance, flowId: string, cookie: string, decision = 'accept') {
  const page = await fastify.inject({ method: 'GET', url: `/api/v1/_consent?flow=${flowId}`, headers: { cookie } });
  assert.equal(page.statusCode, 200, page.body);
  const csrf = page.body.match(/name="csrf" value="([0-9a-f]{64})"/)?.[1] ?? '';
  const form = new URLSearchParams({ flow: flowId, decision, csrf });
  for (const doc of [platformDoc, appDoc]) form.append('accept', consentFormValue(doc));
  return fastify.inject({
    method: 'POST',
    url: '/api/v1/_consent',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    payload: form.toString(),
  });
}

describe('GET /api/v1/_mcp/realms/:realm/auth', () => {
  it('shows the gate to a person with documents outstanding, and ends at Keycloak with the client\'s ORIGINAL parameters', async () => {
    const { fastify, recorded, stamped } = await gateway();
    const query = clientQuery();
    const { flowId, cookie, back } = await throughProbe(fastify, query);
    assert.equal(back.statusCode, 302, back.body);
    assert.equal(back.headers.location, `${GATEWAY}/api/v1/_consent?flow=${flowId}`, 'the gate page, not Keycloak');

    const done = await acceptGate(fastify, flowId, cookie);
    assert.equal(done.statusCode, 302, done.body);
    const final = new URL(done.headers.location as string);
    assert.equal(`${final.origin}${final.pathname}`, `${KEYCLOAK}/realms/${REALM}/protocol/openid-connect/auth`);
    assert.deepEqual(Object.fromEntries(final.searchParams), Object.fromEntries(query));
    assert.equal(recorded.length, 1);
    assert.deepEqual(stamped, [{ userId: USER, attrs: { app_access_example: '1' } }], 'an MCP sign-in is a sign-in to the app');
  });

  it('logs in under the APP\'s own client, returning to the gate, carrying only what a login page needs', async () => {
    const { fastify } = await gateway();
    const query = clientQuery({ ui_locales: 'de', login_hint: 'max@example.test', kc_idp_hint: 'google', nonce: 'n' });
    const start = await authorize(fastify, query);
    const flowId = new URL(start.headers.location as string).searchParams.get('state')!;
    const cookie = String(start.headers['set-cookie']).split(';')[0];
    // Nobody is signed in yet.
    const probe = await fastify.inject({
      method: 'GET',
      url: `/api/v1/_session-check/callback?state=${flowId}&error=login_required`,
      headers: { cookie },
    });
    assert.equal(probe.statusCode, 302, probe.body);
    const login = new URL(probe.headers.location as string);
    assert.equal(`${login.origin}${login.pathname}`, `${KEYCLOAK}/realms/${REALM}/protocol/openid-connect/auth`);
    assert.deepEqual(Object.fromEntries(login.searchParams), {
      client_id: 'example-app',
      response_type: 'code',
      scope: 'openid',
      redirect_uri: `${GATEWAY}/api/v1/_gate/return`,
      // Named with its app and kind, so a login that outlives the flow ends
      // on a page rather than a restart of the web app (docs/authentication.md).
      state: `${flowId}.example.mcp`,
      ui_locales: 'de',
      login_hint: 'max@example.test',
      kc_idp_hint: 'google',
    });
  });

  it('prompt=login goes straight to that login, and is not asked twice on the way out', async () => {
    const { fastify } = await gateway({ outstanding: [] });
    const start = await authorize(fastify, clientQuery({ prompt: 'login' }));
    const login = new URL(start.headers.location as string);
    assert.equal(login.searchParams.get('client_id'), 'example-app');
    assert.equal(login.searchParams.get('prompt'), 'login');
    const flowId = login.searchParams.get('state')!;
    const cookie = String(start.headers['set-cookie']).split(';')[0];
    const ret = await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return?state=${flowId}&code=x`, headers: { cookie } });
    assert.equal(ret.statusCode, 302);
    const back = await fastify.inject({ method: 'GET', url: `/api/v1/_session-check/callback?state=${flowId}&code=abc`, headers: { cookie } });
    const final = new URL(back.headers.location as string);
    assert.equal(final.searchParams.get('client_id'), DCR_CLIENT);
    assert.equal(final.searchParams.has('prompt'), false);
  });

  it('max_age is met by a fresh login under the app\'s client, so the final hop cannot sign in somebody the gate never saw', async () => {
    const { fastify } = await gateway({ outstanding: [] });
    const start = await authorize(fastify, clientQuery({ max_age: '0' }));
    const login = new URL(start.headers.location as string);
    assert.equal(login.searchParams.get('client_id'), 'example-app');
    assert.equal(login.searchParams.get('prompt'), 'login');
    assert.equal(login.searchParams.has('max_age'), false);
    const flowId = login.searchParams.get('state')!;
    const cookie = String(start.headers['set-cookie']).split(';')[0];
    await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return?state=${flowId}&code=x`, headers: { cookie } });
    const back = await fastify.inject({ method: 'GET', url: `/api/v1/_session-check/callback?state=${flowId}&code=abc`, headers: { cookie } });
    const final = new URL(back.headers.location as string);
    assert.equal(final.searchParams.get('client_id'), DCR_CLIENT);
    assert.equal(final.searchParams.has('max_age'), false);
  });

  it('a decline ends at the client\'s registered callback with access_denied, its state, and the issuer', async () => {
    const { fastify } = await gateway();
    const { flowId, cookie } = await throughProbe(fastify);
    const declined = await acceptGate(fastify, flowId, cookie, 'decline');
    assert.equal(declined.statusCode, 302, declined.body);
    const to = new URL(declined.headers.location as string);
    assert.equal(`${to.origin}${to.pathname}`, CALLBACK);
    assert.equal(to.searchParams.get('error'), 'access_denied');
    assert.equal(to.searchParams.get('state'), 'client-state');
    assert.equal(to.searchParams.get('iss'), `${KEYCLOAK}/realms/${REALM}`);
  });

  it('a loopback callback registered without a port still gets its error, on the port the client asked for', async () => {
    const { fastify } = await gateway({ registeredRedirects: ['http://127.0.0.1/callback'] });
    const { flowId, cookie } = await throughProbe(fastify, clientQuery({ redirect_uri: 'http://127.0.0.1:5555/callback' }));
    const declined = await acceptGate(fastify, flowId, cookie, 'decline');
    assert.equal(declined.statusCode, 302, declined.body);
    assert.match(String(declined.headers.location), /^http:\/\/127\.0\.0\.1:5555\/callback\?error=access_denied/);
  });

  it('never sends an error to a redirect URI the client did not register', async () => {
    const { fastify } = await gateway();
    const { flowId, cookie } = await throughProbe(fastify, clientQuery({ redirect_uri: 'https://evil.example/cb' }));
    const declined = await acceptGate(fastify, flowId, cookie, 'decline');
    assert.equal(declined.statusCode, 200, 'the decline page');
    assert.equal(declined.headers.location, undefined);
  });

  it('prompt=none with documents outstanding is consent_required at the client, with the issuer', async () => {
    const { fastify } = await gateway();
    const { back } = await throughProbe(fastify, clientQuery({ prompt: 'none' }));
    assert.equal(back.statusCode, 302, back.body);
    const to = new URL(back.headers.location as string);
    assert.equal(`${to.origin}${to.pathname}`, CALLBACK);
    assert.equal(to.searchParams.get('error'), 'consent_required');
    assert.equal(to.searchParams.get('iss'), `${KEYCLOAK}/realms/${REALM}`);
  });

  it('the account selector\'s switch link comes back to the MCP gate, never straight to Keycloak', async () => {
    const { fastify } = await gateway({ outstanding: [] });
    const { back } = await throughProbe(fastify);
    assert.equal(back.statusCode, 200, 'the selector page');
    const hrefs = [...back.body.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
    const toGate = hrefs.filter((h) => h.startsWith(`${GATEWAY}/api/v1/_mcp/realms/${REALM}/auth?`));
    assert.equal(toGate.length, 1, `one switch link to the MCP gate in ${JSON.stringify(hrefs)}`);
    const sw = new URL(toGate[0]);
    assert.equal(sw.searchParams.get('prompt'), 'login');
    assert.equal(sw.searchParams.get('client_id'), DCR_CLIENT);
    assert.equal(hrefs.some((h) => h.startsWith(KEYCLOAK) && h.includes('prompt=login')), false);
  });

  it('a first-party account selector switch link comes back to the app gate, never straight to Keycloak', async () => {
    const { fastify } = await gateway({ outstanding: [] });
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: 'example-app',
      redirect_uri: 'https://example.test/account/auth/oidc/callback',
      scope: 'openid',
      state: 'app-state',
    });
    const start = await fastify.inject({ method: 'GET', url: `/api/v1/example/protocol/openid-connect/auth?${query.toString()}` });
    assert.equal(start.statusCode, 302, start.body);
    const flowId = new URL(start.headers.location as string).searchParams.get('state')!;
    const cookie = String(start.headers['set-cookie']).split(';')[0];
    const back = await fastify.inject({
      method: 'GET',
      url: `/api/v1/_session-check/callback?state=${flowId}&code=abc`,
      headers: { cookie },
    });
    assert.equal(back.statusCode, 200, 'the selector page');
    const hrefs = [...back.body.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
    const toGate = hrefs.filter((h) => h.startsWith(`${GATEWAY}/api/v1/example/protocol/openid-connect/auth?`));
    assert.equal(toGate.length, 1, `one switch link to the app's gate in ${JSON.stringify(hrefs)}`);
    const sw = new URL(toGate[0]);
    assert.equal(sw.searchParams.get('prompt'), 'login');
    assert.equal(sw.searchParams.get('client_id'), 'example-app');
    assert.equal(hrefs.some((h) => h.startsWith(KEYCLOAK) && h.includes('prompt=login')), false);
  });

  // The janitor sees an online session only while it exists, about half an
  // hour after the last use. A client used once, briefly, would look
  // abandoned and be deleted, stranding the connector that still holds its
  // id. Every sign-in that follows discovery passes here, so this is where it
  // is recorded as in use.
  it('a completed MCP sign-in marks its registered client as in use, for the janitor', async () => {
    const { fastify } = await gateway();
    const { flowId, cookie } = await throughProbe(fastify);
    const res = await acceptGate(fastify, flowId, cookie);
    assert.equal(res.statusCode, 302, res.body);
    const raw = hashes.get(DCR_STATE_KEY)?.get(DCR_CLIENT);
    assert.ok(raw, 'the client is in the janitor\'s register');
    const record = JSON.parse(raw!) as { firstSeen: string; lastActive: string | null };
    assert.ok(record.lastActive, 'with a lastActive');
    assert.ok(Date.now() - Date.parse(record.lastActive!) < 60_000);
  });

  it('refuses a request that names no app', async () => {
    const { fastify } = await gateway();
    const res = await authorize(fastify, clientQuery({ resource: 'https://unknown.test/mcp', scope: 'openid' }));
    assert.equal(res.statusCode, 403, res.body);
    assert.match(String(res.headers['content-type']), /text\/html/);
    assert.equal(res.headers['set-cookie'], undefined, 'no flow was started');
  });

  it('refuses a registered app\'s first-party client: it signs in through its own gate', async () => {
    const { fastify } = await gateway();
    const res = await authorize(fastify, clientQuery({ client_id: 'example-app' }));
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(res.headers['set-cookie'], undefined);
  });

  it('refuses scopes of another app than the one the gate would ask about', async () => {
    const { fastify } = await gateway();
    const res = await authorize(fastify, clientQuery({ scope: 'example:sites:read other:things:read' }));
    assert.equal(res.statusCode, 403, res.body);
  });

  it('refuses a request object or a pushed request, whose contents the gate cannot see', async () => {
    const { fastify } = await gateway();
    assert.equal((await authorize(fastify, clientQuery({ request_uri: 'urn:ietf:params:oauth:request_uri:x' }))).statusCode, 403);
    assert.equal((await authorize(fastify, clientQuery({ request: 'eyJ.eyJ.sig' }))).statusCode, 403);
  });

  it('fails CLOSED when it cannot park the flow — never forwards an ungated MCP sign-in', async () => {
    const { fastify } = await gateway({ brokenRedis: true });
    const res = await authorize(fastify, clientQuery());
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(res.headers.location, undefined);
  });

  it('fails closed when the app list cannot be read', async () => {
    const { fastify } = await gateway({ brokenApps: true });
    const res = await authorize(fastify, clientQuery());
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(res.headers.location, undefined);
  });

  // The gate reads the first of a repeated parameter and Keycloak may read
  // another: the person would accept one app's terms and get a code for a
  // second client.
  it('refuses a request that says anything twice', async () => {
    const { fastify } = await gateway();
    for (const [name, value] of [
      ['client_id', 'example-app'], ['client_id', DCR_CLIENT], ['scope', 'other:things:read'],
      ['redirect_uri', 'https://evil.example/cb'], ['prompt', 'login'], ['state', 'x'],
    ]) {
      const query = clientQuery({ prompt: 'consent' });
      query.append(name, value);
      const res = await authorize(fastify, query);
      assert.equal(res.statusCode, 400, name);
      assert.equal(res.headers['set-cookie'], undefined, name);
    }
  });

  it('a client may name more than one resource (RFC 8707); the first that is an app\'s decides', async () => {
    const { fastify } = await gateway();
    const query = clientQuery();
    query.append('resource', 'https://unknown.test/mcp');
    assert.equal((await authorize(fastify, query)).statusCode, 302);
  });

  // Keycloak reads `prompt` as a list, so a rule that compared the whole
  // value let `login consent` through to the final hop, with a login form
  // behind the gate.
  it('honours login and create inside a prompt list on the login hop, and keeps only the rest for the final one', async () => {
    for (const [prompt, hop] of [['consent login', 'login'], ['login consent', 'login'], ['create consent', 'create']]) {
      const { fastify } = await gateway({ outstanding: [] });
      const start = await authorize(fastify, clientQuery({ prompt }));
      const login = new URL(start.headers.location as string);
      assert.equal(login.searchParams.get('client_id'), 'example-app', prompt);
      assert.equal(login.searchParams.get('prompt'), hop, prompt);
      const flowId = login.searchParams.get('state')!;
      const cookie = String(start.headers['set-cookie']).split(';')[0];
      await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return?state=${flowId}&code=x`, headers: { cookie } });
      const back = await fastify.inject({ method: 'GET', url: `/api/v1/_session-check/callback?state=${flowId}&code=abc`, headers: { cookie } });
      assert.equal(new URL(back.headers.location as string).searchParams.get('prompt'), 'consent', prompt);
    }
  });

  it('with no gate built, goes straight to Keycloak with the original parameters', async () => {
    const { fastify } = await gateway({ consent: false });
    const query = clientQuery();
    const res = await authorize(fastify, query);
    assert.equal(res.statusCode, 302);
    const to = new URL(res.headers.location as string);
    assert.equal(`${to.origin}${to.pathname}`, `${KEYCLOAK}/realms/${REALM}/protocol/openid-connect/auth`);
    assert.deepEqual(Object.fromEntries(to.searchParams), Object.fromEntries(query));
  });

  it('answers 404 for any realm but the shared one', async () => {
    const { fastify } = await gateway();
    assert.equal((await authorize(fastify, clientQuery(), 'master')).statusCode, 404);
    assert.equal((await authorize(fastify, clientQuery(), 'other-realm')).statusCode, 404);
  });
});

/**
 * A client that signs in by its metadata document (docs/mcp.md, "Client ID
 * Metadata Documents"): its `client_id` is a public URL, so nobody has to
 * register anything to write an authorization link for it. Traefik asks the
 * gateway about every request to Keycloak's authorization endpoint, and one
 * for a document gets there only with a pass from the gate.
 */
describe('a client metadata document', () => {
  const EDGE = '/api/v1/_edge/keycloak-auth';
  const documentQuery = (extra: Record<string, string> = {}) => clientQuery({ client_id: CLAUDE_CODE, ...extra });
  const authPath = (query: URLSearchParams | string, realm = REALM) => `/realms/${realm}/protocol/openid-connect/auth?${query.toString()}`;

  /** What Traefik asks before it lets a request through to Keycloak. */
  function edge(fastify: FastifyInstance, uri: string, opts: { method?: 'GET' | 'POST' | 'HEAD'; body?: string; type?: string } = {}) {
    const method = opts.method ?? 'GET';
    return fastify.inject({
      method,
      url: EDGE,
      headers: {
        'x-forwarded-uri': uri,
        'x-forwarded-method': method,
        ...(opts.body === undefined ? {} : { 'content-type': opts.type ?? 'application/x-www-form-urlencoded' }),
      },
      ...(opts.body === undefined ? {} : { payload: opts.body }),
    });
  }
  const pathOf = (location: unknown) => String(location).slice(KEYCLOAK.length);

  it('signs in through the gate, and the request the gate sends on reaches Keycloak once', async () => {
    const { fastify, recorded } = await gateway();
    const query = documentQuery();
    const { flowId, cookie } = await throughProbe(fastify, query);
    const done = await acceptGate(fastify, flowId, cookie);
    assert.equal(done.statusCode, 302, done.body);
    const final = new URL(done.headers.location as string);
    assert.deepEqual(Object.fromEntries(final.searchParams), Object.fromEntries(query));
    assert.equal(recorded.length, 1);

    assert.equal((await edge(fastify, pathOf(done.headers.location))).statusCode, 204);
    const again = await edge(fastify, pathOf(done.headers.location));
    assert.equal(again.statusCode, 302, 'the pass is used up');
  });

  it('sent straight to Keycloak, is sent back to the gate with everything it asked for', async () => {
    const { fastify } = await gateway();
    const query = documentQuery({ ui_locales: 'de' });
    const res = await edge(fastify, authPath(query));
    assert.equal(res.statusCode, 302, res.body);
    const to = new URL(res.headers.location as string);
    assert.equal(`${to.origin}${to.pathname}`, `${GATEWAY}/api/v1/_mcp/realms/${REALM}/auth`);
    assert.deepEqual(Object.fromEntries(to.searchParams), Object.fromEntries(query));
  });

  it('a pass is for the request the gate saw, not for the client', async () => {
    const { fastify } = await gateway({ outstanding: [] });
    const { back } = await throughProbe(fastify, documentQuery({ prompt: 'none' }));
    const other = pathOf(back.headers.location).replace('example%3Asites%3Aread', 'other%3Athings%3Aread');
    assert.notEqual(other, pathOf(back.headers.location));
    assert.equal((await edge(fastify, other)).statusCode, 302);
    assert.equal((await edge(fastify, pathOf(back.headers.location))).statusCode, 204);
  });

  it('the account selector\'s continue link carries a pass too', async () => {
    const { fastify } = await gateway({ outstanding: [] });
    const { back } = await throughProbe(fastify, documentQuery());
    assert.equal(back.statusCode, 200, 'the selector page');
    const link = [...back.body.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&')).find((h) => h.startsWith(`${KEYCLOAK}/realms/`));
    assert.ok(link);
    assert.equal((await edge(fastify, pathOf(link))).statusCode, 204);
  });

  // The door an app's own sign-ins use asks for that app's documents, whatever
  // client the request names.
  it('gets no pass from an app\'s first-party door', async () => {
    const { fastify } = await gateway({ outstanding: [] });
    const start = await fastify.inject({ method: 'GET', url: `/api/v1/other/protocol/openid-connect/auth?${documentQuery({ prompt: 'none' }).toString()}` });
    const flowId = new URL(start.headers.location as string).searchParams.get('state')!;
    const cookie = String(start.headers['set-cookie']).split(';')[0];
    const back = await fastify.inject({ method: 'GET', url: `/api/v1/_session-check/callback?state=${flowId}&code=abc`, headers: { cookie } });
    assert.equal(back.statusCode, 302, back.body);
    const res = await edge(fastify, pathOf(back.headers.location));
    assert.equal(res.statusCode, 302);
    assert.match(String(res.headers.location), /\/_mcp\/realms\//);
  });

  it('that is not listed never reaches Keycloak, by link or through the gate', async () => {
    const { fastify } = await gateway();
    for (const id of ['https://claude.ai/oauth/made-up', 'https://chatgpt.com/oauth/x/client.json', `${CLAUDE_CODE}?x=1`]) {
      const res = await edge(fastify, authPath(documentQuery({ client_id: id })));
      assert.equal(res.statusCode, 403, id);
      assert.match(String(res.headers['content-type']), /text\/html/);
      const gate = await authorize(fastify, documentQuery({ client_id: id }));
      assert.equal(gate.statusCode, 403, id);
      assert.equal(gate.headers['set-cookie'], undefined);
    }
  });

  it('is refused for an app that takes no clients it does not know', async () => {
    const { fastify } = await gateway();
    const res = await authorize(fastify, documentQuery({ resource: 'https://other.test/mcp', scope: 'other:things:read' }));
    assert.equal(res.statusCode, 403, res.body);
  });

  it('switched off, is refused at both doors', async () => {
    const { fastify } = await gateway({ cimd: false });
    assert.equal((await authorize(fastify, documentQuery())).statusCode, 403);
    assert.equal((await edge(fastify, authPath(documentQuery()))).statusCode, 403);
  });

  it('fails closed when the pass cannot be looked up', async () => {
    const { fastify } = await gateway({ brokenRedis: true });
    const res = await edge(fastify, authPath(documentQuery()));
    assert.equal(res.statusCode, 403, res.body);
  });

  it('with no gate built, a listed one goes to Keycloak and any other still does not', async () => {
    const { fastify } = await gateway({ consent: false });
    assert.equal((await edge(fastify, authPath(documentQuery()))).statusCode, 204);
    assert.equal((await edge(fastify, authPath(documentQuery({ client_id: 'https://claude.ai/x' })))).statusCode, 403);
  });

  it('leaves every other client\'s request alone, posted ones and a dead Redis included', async () => {
    const { fastify } = await gateway({ brokenRedis: true });
    assert.equal((await edge(fastify, authPath(clientQuery()))).statusCode, 204);
    assert.equal((await edge(fastify, authPath(clientQuery({ client_id: 'example-app' }), 'master'))).statusCode, 204);
    assert.equal((await edge(fastify, authPath(clientQuery()), { method: 'HEAD' })).statusCode, 204);
    assert.equal((await edge(fastify, authPath(''), { method: 'POST', body: clientQuery().toString() })).statusCode, 204);
  });

  it('is found in a posted form, and a form that cannot be read is refused', async () => {
    const { fastify } = await gateway();
    assert.equal((await edge(fastify, authPath(''), { method: 'POST', body: documentQuery().toString() })).statusCode, 403);
    assert.equal((await edge(fastify, authPath(''), { method: 'POST', body: '{"a":', type: 'application/json' })).statusCode, 400);
  });

  it('refuses a question that does not say what is asked for', async () => {
    const { fastify } = await gateway();
    assert.equal((await fastify.inject({ method: 'GET', url: EDGE })).statusCode, 400);
  });

  // Keycloak finds a client_id in each of these; URLSearchParams does not.
  it('cannot be hidden from the gateway in a query Keycloak reads differently', async () => {
    const { fastify } = await gateway({ consent: false });
    for (const id of [CLAUDE_CODE, 'https://claude.ai/oauth/made-up']) {
      for (const query of [
        `=client_id=${encodeURIComponent(id)}`,
        `==client_id=${encodeURIComponent(id)}`,
        `a=1&=client_id=${encodeURIComponent(id)}`,
        `a=1;client_id=${encodeURIComponent(id)}`,
        `a=1#&client_id=${encodeURIComponent(id)}`,
      ]) {
        const res = await edge(fastify, authPath(query));
        assert.equal(res.statusCode, 400, query);
        assert.match(String(res.headers['content-type']), /text\/html/);
        assert.match(res.body, /invalid_request/);
        const gate = await fastify.inject({ method: 'GET', url: `/api/v1/_mcp/realms/${REALM}/auth?${query}` });
        assert.equal(gate.statusCode, 400, query);
        assert.equal(gate.headers.location, undefined, query);
      }
    }
  });

  it('is turned away without a call to Keycloak', async () => {
    const { fastify, themeReads } = await gateway();
    await edge(fastify, authPath('=client_id=x'));
    await edge(fastify, authPath(documentQuery({ client_id: 'https://claude.ai/oauth/made-up' })));
    assert.deepEqual(themeReads, []);
  });

  it('is not entered in the register of clients that registered themselves', async () => {
    const { fastify } = await gateway();
    const { flowId, cookie } = await throughProbe(fastify, documentQuery());
    await acceptGate(fastify, flowId, cookie);
    assert.equal(hashes.get(DCR_STATE_KEY)?.get(CLAUDE_CODE), undefined);
  });
});
