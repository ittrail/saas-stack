/**
 * An app's own client, `<app>-app`, that starts a sign-in at Keycloak instead
 * of the gateway meets the consent gate all the same (docs/authentication.md,
 * "Enforcement and failure behavior"): Traefik asks before the request reaches
 * Keycloak, and without a pass from the gate the browser goes there first.
 *
 *   npm test --workspace=services/auth-gateway
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AuthProvider, ConsentDocument, RedisClient } from '@saas-stack/shared';
import { KEYCLOAK_EDGE_PATH, consentGateRoutes } from '../src/routes/consent-gate.js';
import type { AuthGatewayConfig } from '../src/config.js';
import type { ConsentStore } from '../src/services/consent-store.js';
import { registerErrorHandler } from '../src/http/error-handler.js';
import { cimdClients } from '../src/services/cimd-clients.js';
import { silentLogger } from './harness.js';

const GATEWAY = 'http://gw.test';
const KEYCLOAK = 'http://auth.test';
const REALM = 'saas-stack';
const CALLBACK = 'https://example.test/auth/callback';
const RETURN = `${GATEWAY}/api/v1/_gate/return`;

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const ID_TOKEN = `${b64({ alg: 'RS256' })}.${b64({ sub: '11111111-2222-4333-8444-555555555555', email: 'max@example.test' })}.sig`;

async function gateway(opts: { consent?: boolean; redis?: 'down' | 'read-only' } = {}) {
  const store = new Map<string, string>();
  const down = () => { throw new Error('redis is down'); };
  const redis = {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => { if (opts.redis) down(); store.set(k, v); },
    del: async (k: string) => { store.delete(k); },
    delIfValue: async (k: string, v: string) => { if (opts.redis === 'down') down(); return store.get(k) === v && store.delete(k); },
  } as unknown as RedisClient;
  const consent = opts.consent === false ? null : ({
    documentsFor: async () => [] as ConsentDocument[],
    outstanding: async () => [],
  } as unknown as ConsentStore);
  const gate = consentGateRoutes({
    config: { ACCOUNT_SELECTOR_ENABLED: true, SHARED_REALM_NAME: REALM, SHARED_REALM_DISPLAY_NAME: 'Stack', BRAND_IMPRINT_URL: '', BRAND_PRIVACY_URL: '', BRAND_TERMS_URL: '' } as unknown as AuthGatewayConfig,
    authProvider: {
      getTheme: async () => ({}),
      getUserAttributes: async () => ({}),
      setUserAttributes: async () => {},
      getClient: async (_app: string, clientId: string) => ({ clientId, name: clientId, enabled: true, redirectUris: clientId === 'example-app' ? [CALLBACK] : [] }),
    } as unknown as AuthProvider,
    redis,
    consent,
    keycloakBase: 'http://keycloak.internal',
    keycloakPublicBase: KEYCLOAK,
    gatewayPublicUrl: GATEWAY,
    sharedRealmName: REALM,
    cimdClients: cimdClients(true, []),
    fetch: async () => new Response(JSON.stringify({ id_token: ID_TOKEN }), { status: 200, headers: { 'content-type': 'application/json' } }),
    appRecord: async (appId: string) => (appId === 'example' ? { displayName: appId } : null),
  });
  const fastify: FastifyInstance = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);
  await fastify.register(gate.plugin);
  await fastify.register(gate.edge);
  fastify.get<{ Params: { appId: string } }>('/api/v1/:appId/protocol/openid-connect/auth', async (request, reply) => {
    const taken = await gate.startFlow(request, reply, request.params.appId, REALM, request.url.split('?')[1] ?? '');
    if (!taken) reply.status(500).send({ error: 'not taken' });
  });
  await fastify.ready();
  return fastify;
}

const query = (extra: Record<string, string> = {}) => new URLSearchParams({
  response_type: 'code', client_id: 'example-app', redirect_uri: CALLBACK, scope: 'openid', state: 'app-state', ...extra,
});
const at = (params: URLSearchParams | string, path = `/realms/${REALM}/protocol/openid-connect/auth`) => `${path}?${params.toString()}`;

/** What Traefik asks before it lets a request through to Keycloak. */
function ask(fastify: FastifyInstance, uri: string, opts: { body?: string; headers?: Record<string, string> } = {}) {
  const method = opts.body === undefined ? 'GET' : 'POST';
  return fastify.inject({
    method,
    url: KEYCLOAK_EDGE_PATH,
    headers: {
      'x-forwarded-uri': uri,
      'x-forwarded-method': method,
      ...(opts.body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
      ...opts.headers,
    },
    ...(opts.body === undefined ? {} : { payload: opts.body }),
  });
}

/** From the app's door on the gateway to where the gate sends a signed-in person. */
async function throughGate(fastify: FastifyInstance, params: URLSearchParams, app = 'example') {
  const start = await fastify.inject({ method: 'GET', url: `/api/v1/${app}/protocol/openid-connect/auth?${params.toString()}` });
  assert.equal(start.statusCode, 302, start.body);
  const state = new URL(String(start.headers.location)).searchParams.get('state')!;
  const cookie = String(start.headers['set-cookie']).split(';')[0];
  const back = await fastify.inject({ method: 'GET', url: `/api/v1/_session-check/callback?state=${state}&code=abc`, headers: { cookie } });
  return { start, back };
}
const pathOf = (location: unknown) => String(location).slice(KEYCLOAK.length);
const toGate = (location: unknown) => {
  const url = new URL(String(location));
  return { at: `${url.origin}${url.pathname}`, params: Object.fromEntries(url.searchParams) };
};
const DOOR = `${GATEWAY}/api/v1/example/protocol/openid-connect/auth`;

describe("an app's sign-in that starts at Keycloak", () => {
  it('goes to the gate first, with everything it asked for', async () => {
    const fastify = await gateway();
    const res = await ask(fastify, at(query({ ui_locales: 'de' })));
    assert.equal(res.statusCode, 303, res.body);
    assert.deepEqual(toGate(res.headers.location), { at: DOOR, params: Object.fromEntries(query({ ui_locales: 'de' })) });
  });

  it('reaches Keycloak from the gate, once', async () => {
    const fastify = await gateway();
    const { back } = await throughGate(fastify, query({ prompt: 'consent' }));
    assert.equal(back.statusCode, 302, back.body);
    assert.equal((await ask(fastify, pathOf(back.headers.location))).statusCode, 204);
    assert.equal((await ask(fastify, pathOf(back.headers.location))).statusCode, 303, 'used up');
  });

  it("reaches Keycloak from the account selector's continue link", async () => {
    const fastify = await gateway();
    const { back } = await throughGate(fastify, query());
    const link = [...back.body.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&')).find((h) => h.startsWith(`${KEYCLOAK}/realms/`));
    assert.ok(link, back.body);
    assert.equal((await ask(fastify, pathOf(link))).statusCode, 204);
  });

  it("the gate's own login hop passes: its code comes back to the gate", async () => {
    const fastify = await gateway();
    const { start } = await throughGate(fastify, query({ prompt: 'login' }));
    assert.equal(new URL(String(start.headers.location)).searchParams.get('redirect_uri'), RETURN);
    for (let reload = 0; reload < 2; reload += 1) assert.equal((await ask(fastify, pathOf(start.headers.location))).statusCode, 204);
  });

  it("gets no pass at another app's door", async () => {
    const fastify = await gateway();
    const { back } = await throughGate(fastify, query({ prompt: 'consent' }), 'other');
    const res = await ask(fastify, pathOf(back.headers.location));
    assert.equal(res.statusCode, 303);
    assert.equal(toGate(res.headers.location).at, DOOR);
  });

  it('is the same however the path of the realm is written', async () => {
    const fastify = await gateway();
    for (const path of [
      `/realms/%73${REALM.slice(1)}/protocol/openid-connect/auth`, `/realms//${REALM}/protocol//openid-connect/auth/`,
      `/realms/other/../${REALM}/protocol/openid-connect/auth`, `/realms/${REALM};v=1/protocol/openid-connect/auth`,
    ]) {
      assert.equal((await ask(fastify, at(query(), path))).statusCode, 303, path);
    }
    assert.equal((await ask(fastify, at(query(), '/realms/other/protocol/openid-connect/auth'))).statusCode, 204, "another realm's own client");
  });

  it('posted, goes to the gate as a request a browser can repeat', async () => {
    const fastify = await gateway();
    const res = await ask(fastify, at('ui_locales=de'), { body: query().toString() });
    assert.equal(res.statusCode, 303);
    assert.deepEqual(toGate(res.headers.location).params, { ui_locales: 'de', ...Object.fromEntries(query()) });
  });

  it('for a new account or a forgotten password goes to the gate too, and still asks for the new account', async () => {
    const fastify = await gateway();
    const register = await ask(fastify, at(query(), `/realms/${REALM}/protocol/openid-connect/registrations`));
    assert.deepEqual(toGate(register.headers.location), { at: DOOR, params: { ...Object.fromEntries(query()), prompt: 'create' } });
    const forgot = await ask(fastify, at(query(), `/realms/${REALM}/protocol/openid-connect/forgot-credentials`));
    assert.deepEqual(toGate(forgot.headers.location), { at: DOOR, params: Object.fromEntries(query()) });
  });

  it('a new account is made before the gate, and not asked for again behind it', async () => {
    const fastify = await gateway();
    const { start, back } = await throughGate(fastify, query({ prompt: 'create' }));
    const hop = new URL(String(start.headers.location)).searchParams;
    assert.deepEqual([hop.get('client_id'), hop.get('prompt'), hop.get('redirect_uri')], ['example-app', 'create', RETURN]);
    assert.equal(new URL(String(back.headers.location)).searchParams.get('prompt'), null);
    assert.equal((await ask(fastify, pathOf(back.headers.location))).statusCode, 204);
  });

  it('a silent check in a frame gets its answer at the app, never a page', async () => {
    const fastify = await gateway();
    const res = await ask(fastify, at(query({ prompt: 'none' })), { headers: { 'sec-fetch-dest': 'iframe' } });
    assert.equal(res.statusCode, 302);
    const to = new URL(String(res.headers.location));
    assert.equal(`${to.origin}${to.pathname}`, CALLBACK);
    assert.deepEqual([to.searchParams.get('error'), to.searchParams.get('state')], ['login_required', 'app-state']);
    // In the window itself the gate can answer it.
    const top = await ask(fastify, at(query({ prompt: 'none' })), { headers: { 'sec-fetch-dest': 'document' } });
    assert.equal(toGate(top.headers.location).at, DOOR);
  });

  it('a request object, which the gate cannot read, is refused; one the app pushed itself passes', async () => {
    const fastify = await gateway();
    for (const [name, value] of [['request', 'eyJhbGciOiJub25lIn0.e30.'], ['Request', 'x'], ['request_uri', 'https://example.test/r']]) {
      for (const redirect of [CALLBACK, RETURN]) {
        const res = await ask(fastify, at(query({ [name]: value, redirect_uri: redirect })));
        assert.equal(res.statusCode, 403, `${name} ${redirect}`);
      }
    }
    const pushed = new URLSearchParams({ client_id: 'example-app', request_uri: 'urn:ietf:params:oauth:request_uri:abc' });
    assert.equal((await ask(fastify, at(pushed))).statusCode, 204);
  });

  it('goes on while Redis cannot keep a sign-in, as it does at the gateway itself', async () => {
    for (const redis of ['down', 'read-only'] as const) {
      const fastify = await gateway({ redis });
      assert.equal((await ask(fastify, at(query()))).statusCode, 204, redis);
    }
  });

  it('goes to Keycloak where no gate is built, and so does every client that is no app', async () => {
    assert.equal((await ask(await gateway({ consent: false }), at(query()))).statusCode, 204);
    const fastify = await gateway();
    for (const id of ['account-console', 'auth-gateway-session-check', 'example-git', '5b0c9a1e-7c1f-4d8e-9a55-0c0ffee00001']) {
      assert.equal((await ask(fastify, at(query({ client_id: id })))).statusCode, 204, id);
    }
  });
});
