/**
 * The consent gate finishes only in the browser that started it (audit F-08),
 * ends a flow only on the app's own callback (F-22), sends its pages under a
 * Content-Security-Policy (F-24), and loads nothing from a third party (F-09).
 *
 * The flow id travels in URLs; the cookie set at /auth does not. A holder of
 * a leaked flow id used to be able to record an acceptance in the victim's
 * name or post a decline that ended every session the victim had.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { consentFormValue } from '@saas-stack/shared';
import type { AuthProvider, ConsentDocument, RedisClient } from '@saas-stack/shared';
import { consentGateRoutes } from '../src/routes/consent-gate.js';
import type { AuthGatewayConfig } from '../src/config.js';
import type { ConsentStore } from '../src/services/consent-store.js';
import { registerErrorHandler } from '../src/http/error-handler.js';
import { silentLogger } from './harness.js';

const GATEWAY = 'http://gw.test';
const USER = '11111111-2222-4333-8444-555555555555';

const platformDoc: ConsentDocument = {
  scope: 'platform', key: 'terms', version: '1', url: 'https://stack.test/terms', title: {}, source: 'operator', required: true,
};
const appDoc: ConsentDocument = {
  scope: 'a', key: 'terms', version: '2026', url: 'https://a.test/terms', title: {}, source: 'app', required: true,
};

function fakeRedis(store = new Map<string, string>()): RedisClient {
  return {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => { store.set(k, v); },
    del: async (k: string) => { store.delete(k); },
  } as unknown as RedisClient;
}

function idToken(sub: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256' })}.${b64({ sub, email: 'max@example.test', name: 'Max' })}.sig`;
}

async function gateway(opts: {
  portalIsUnregistered?: boolean;
  /** What the user already carries; the gate stamps app_access_<app> on completion. */
  attributes?: Record<string, string>;
  /** The platform's record of app 'a', as the apps table holds it. */
  appRecord?: { displayName?: string; acceptNewUsers?: boolean; initiateLoginUri?: string; domain?: string } | null;
  /** getTheme answers without a displayName, as a client with no theme does. */
  themeless?: boolean;
  /** The person has accepted everything already: the probe goes on without the gate page. */
  nothingOutstanding?: boolean;
  /** What registering the gate's return URL on a client answers (default: it is there). */
  returnUriOn?: (clientId: string) => boolean;
} = {}) {
  const ensuredOn: Array<[string, string, string]> = [];
  const redisStore = new Map<string, string>();
  const themeLookups: string[] = [];
  const stamped: Array<{ userId: string; attrs: Record<string, string> }> = [];
  const attributes: Record<string, string> = { ...(opts.attributes ?? {}) };
  const recorded: Array<{ userId: string; decisions: Array<{ decision: string }> }> = [];
  const endedSessions: string[] = [];
  const consent = {
    documentsFor: async () => [platformDoc, appDoc],
    outstanding: async (_u: string, docs: ConsentDocument[]) => (opts.nothingOutstanding ? [] : docs),
    record: async (userId: string, decisions: Array<{ decision: string }>) => { recorded.push({ userId, decisions }); },
  } as unknown as ConsentStore;
  const authProvider = {
    getTheme: async (appId: string) => {
      themeLookups.push(appId);
      // The admin portal signs in as a client of the realm with no app
      // record behind it; Keycloak has no theme to give for that id.
      if (opts.portalIsUnregistered && appId === 'admin-portal') throw new Error('no such tenant');
      if (opts.themeless) return { primaryColor: '#fff' };
      return { displayName: 'App A', primaryColor: '#fff' };
    },
    getUserAttributes: async () => ({ ...attributes }),
    setUserAttributes: async (_tenant: string, userId: string, attrs: Record<string, string>) => {
      stamped.push({ userId, attrs });
      Object.assign(attributes, attrs);
    },
    getClient: async (_appId: string, clientId: string) => ({
      clientId,
      name: clientId,
      enabled: true,
      redirectUris: clientId === 'a-app' ? ['https://a.test/cb'] : clientId === 'b-app' ? ['https://b.test/cb'] : clientId === 'admin-portal-app' ? ['https://auth.test/auth/callback'] : [],
    }),
    endUserSessions: async (_t: string, userId: string) => { endedSessions.push(userId); },
    ensureConsentRedirectUriOn: async (tenant: string, clientId: string, uri: string) => {
      ensuredOn.push([tenant, clientId, uri]);
      return opts.returnUriOn ? opts.returnUriOn(clientId) : true;
    },
  } as unknown as AuthProvider;
  const config = {
    ACCOUNT_SELECTOR_ENABLED: true,
    SHARED_REALM_NAME: 'realm',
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
    redis: fakeRedis(redisStore),
    consent,
    keycloakBase: 'http://keycloak.test',
    keycloakPublicBase: 'http://auth.test',
    gatewayPublicUrl: GATEWAY,
    sharedRealmName: 'realm',
    fetch: fetchImpl,
    appRecord: async (appId: string) => (appId === 'a' ? (opts.appRecord === undefined ? { displayName: 'App A' } : opts.appRecord) : null),
  });

  const fastify: FastifyInstance = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);
  await fastify.register(gate.plugin);
  fastify.get('/start', async (request, reply) => {
    const q = (request.query as { q?: string }).q ?? '';
    await gate.startFlow(request, reply, 'a', 'realm', q);
  });
  fastify.get('/start-portal', async (request, reply) => {
    const q = (request.query as { q?: string }).q ?? '';
    await gate.startFlow(request, reply, 'admin-portal', 'realm', q);
  });
  await fastify.ready();
  return { fastify, recorded, endedSessions, stamped, redisStore, themeLookups, ensuredOn };
}

const APP_QUERY = new URLSearchParams({
  client_id: 'a-app', redirect_uri: 'https://a.test/cb', response_type: 'code', scope: 'openid', state: 's1',
}).toString();

/** Start a flow and come back from the probe signed in; returns what the gate page needs. */
async function reachGate(fastify: FastifyInstance, query = APP_QUERY, startPath = '/start') {
  const start = await fastify.inject({ method: 'GET', url: `${startPath}?q=${encodeURIComponent(query)}` });
  assert.equal(start.statusCode, 302, start.body);
  const location = new URL(start.headers.location as string);
  const flowId = location.searchParams.get('state')!;
  const setCookie = String(start.headers['set-cookie']);
  assert.match(setCookie, new RegExp(`^sg_${flowId}=[0-9a-f]{64}; Path=/api/v1/; Max-Age=3600; HttpOnly; SameSite=Lax$`));
  const cookie = setCookie.split(';')[0];

  const back = await fastify.inject({
    method: 'GET',
    url: `/api/v1/_session-check/callback?state=${flowId}&code=abc`,
    headers: { cookie },
  });
  assert.equal(back.statusCode, 302, back.body);
  assert.equal(back.headers.location, `${GATEWAY}/api/v1/_consent?flow=${flowId}`);
  return { flowId, cookie };
}

async function gatePage(fastify: FastifyInstance, flowId: string, cookie: string) {
  const page = await fastify.inject({ method: 'GET', url: `/api/v1/_consent?flow=${flowId}`, headers: { cookie } });
  assert.equal(page.statusCode, 200, page.body);
  const csrf = page.body.match(/name="csrf" value="([0-9a-f]{64})"/)?.[1];
  assert.ok(csrf, 'the page carries the csrf token');
  return { page, csrf };
}

function acceptForm(flowId: string, csrf: string | undefined, decision = 'accept'): string {
  const form = new URLSearchParams({ flow: flowId, decision });
  if (csrf) form.set('csrf', csrf);
  for (const doc of [platformDoc, appDoc]) form.append('accept', consentFormValue(doc));
  return form.toString();
}

describe('the flow is bound to the browser that started it', () => {
  it('a callback without the cookie is refused', async () => {
    const { fastify } = await gateway();
    const start = await fastify.inject({ method: 'GET', url: `/start?q=${encodeURIComponent(APP_QUERY)}` });
    const flowId = new URL(start.headers.location as string).searchParams.get('state')!;
    const back = await fastify.inject({ method: 'GET', url: `/api/v1/_session-check/callback?state=${flowId}&code=abc` });
    assert.equal(back.statusCode, 400);
    assert.equal(back.headers.location, undefined);
    assert.match(String(back.headers['content-type']), /text\/html/, 'a page, never raw JSON');
    await fastify.close();
  });

  it('the return URL redirects nowhere for a browser that did not start the flow -- which is what makes it safe as a post-logout target', async () => {
    // Every app client carries this URL among its redirect URIs, and an app
    // that declares no post-logout list gets Keycloak's `+` ("the redirect
    // URIs"), so an RP-initiated logout may land here with Keycloak's `state`
    // echoed back. None of it may become a redirect.
    const { fastify } = await gateway();
    const start = await fastify.inject({ method: 'GET', url: `/start?q=${encodeURIComponent(APP_QUERY)}` });
    const flowId = new URL(start.headers.location as string).searchParams.get('state')!;
    for (const query of ['', '?state=anything', `?state=${flowId}`, `?state=${flowId}&error=access_denied&error_description=x`]) {
      const landed = await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return${query}` });
      assert.equal(landed.statusCode, 400, query);
      assert.equal(landed.headers.location, undefined, query);
      assert.match(String(landed.headers['content-type']), /text\/html/, query);
    }
    await fastify.close();
  });

  it('the gate page needs the cookie, and a forged one does not do', async () => {
    const { fastify } = await gateway();
    const { flowId } = await reachGate(fastify);
    const bare = await fastify.inject({ method: 'GET', url: `/api/v1/_consent?flow=${flowId}` });
    assert.equal(bare.statusCode, 400);
    const forged = await fastify.inject({ method: 'GET', url: `/api/v1/_consent?flow=${flowId}`, headers: { cookie: `sg_${flowId}=${'0'.repeat(64)}` } });
    assert.equal(forged.statusCode, 400);
    await fastify.close();
  });

  it('an acceptance needs the cookie and the token from the page; then it is recorded and the cookie is dropped', async () => {
    const { fastify, recorded } = await gateway();
    const { flowId, cookie } = await reachGate(fastify);
    const { csrf } = await gatePage(fastify, flowId, cookie);

    const noCookie = await fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: acceptForm(flowId, csrf),
    });
    assert.equal(noCookie.statusCode, 400);
    const noToken = await fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      payload: acceptForm(flowId, undefined),
    });
    assert.equal(noToken.statusCode, 400);
    assert.equal(recorded.length, 0, 'nothing was recorded for the victim');

    const ok = await fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      payload: acceptForm(flowId, csrf),
    });
    assert.equal(ok.statusCode, 302, ok.body);
    assert.match(String(ok.headers.location), /^http:\/\/auth\.test\/realms\/realm\/protocol\/openid-connect\/auth\?/);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].userId, USER);
    assert.deepEqual(recorded[0].decisions.map((d) => d.decision), ['accepted', 'accepted']);
    assert.match(String(ok.headers['set-cookie']), new RegExp(`^sg_${flowId}=; Path=/api/v1/; Max-Age=0`));
    await fastify.close();
  });

  it('a decline from elsewhere cannot end the victim\'s sessions', async () => {
    const { fastify, endedSessions } = await gateway();
    const { flowId, cookie } = await reachGate(fastify);
    const { csrf } = await gatePage(fastify, flowId, cookie);
    const forged = await fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: acceptForm(flowId, csrf, 'decline'),
    });
    assert.equal(forged.statusCode, 400);
    assert.deepEqual(endedSessions, []);

    const real = await fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      payload: acceptForm(flowId, csrf, 'decline'),
    });
    assert.equal(real.statusCode, 302, real.body);
    assert.match(String(real.headers.location), /^https:\/\/a\.test\/cb\?error=access_denied/);
    assert.deepEqual(endedSessions, [USER]);
    await fastify.close();
  });
});

const PORTAL_QUERY = new URLSearchParams({
  client_id: 'admin-portal-app', redirect_uri: 'https://auth.test/auth/callback', response_type: 'code', scope: 'openid', state: 's1',
}).toString();

describe("the stack's own portal client", () => {
  it('is presented under the platform name, never the raw client id', async () => {
    // A customer who follows "Manage subscription" to the hosted plan page
    // signs in to the portal's client, which is no registered app. The gate
    // and the account chooser said "to continue to admin-portal" for it.
    const { fastify } = await gateway({ portalIsUnregistered: true });
    const { flowId, cookie } = await reachGate(fastify, PORTAL_QUERY, '/start-portal');
    const { page } = await gatePage(fastify, flowId, cookie);
    assert.match(page.body, /to continue to Stack</, page.body.slice(0, 2000));
    assert.doesNotMatch(page.body, /admin-portal/);
  });

  it("wears the look of the app it was referred from, when that app is registered", async () => {
    // The plan page's sign-in names the app (admin-portal/app-referrer.js):
    // the customer came from it and is going back to its plan page.
    const { fastify, themeLookups } = await gateway({ portalIsUnregistered: true });
    const referred = `${PORTAL_QUERY}&referrer=a-app`;
    const { flowId, cookie } = await reachGate(fastify, referred, '/start-portal');
    const { page } = await gatePage(fastify, flowId, cookie);
    assert.match(page.body, /to continue to App A</, page.body.slice(0, 2000));
    assert.ok(themeLookups.includes('a'));
    assert.ok(!themeLookups.includes('admin-portal'));
  });

  it('ignores a referrer that names no registered app', async () => {
    const { fastify } = await gateway({ portalIsUnregistered: true });
    for (const referrer of ['b-app', 'a', '../a-app', 'admin-portal-app']) {
      const { flowId, cookie } = await reachGate(fastify, `${PORTAL_QUERY}&referrer=${encodeURIComponent(referrer)}`, '/start-portal');
      const { page } = await gatePage(fastify, flowId, cookie);
      assert.match(page.body, /to continue to Stack</, referrer);
    }
  });
});

describe('completing the gate is what makes somebody a member of the app', () => {
  // The gateway's discovery document hands apps Keycloak's own token
  // endpoint, so the code exchange never passes the gateway's token proxy --
  // the only place app_access_<app> used to be stamped. A person who signed
  // up on the login page and accepted the gate therefore belonged to no app:
  // the hosted plan page refused them, the directory listed them nowhere.
  it('stamps app_access_<app> on the way out to the app', async () => {
    const { fastify, stamped } = await gateway();
    const { flowId, cookie } = await reachGate(fastify);
    const { csrf } = await gatePage(fastify, flowId, cookie);
    const ok = await fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      payload: acceptForm(flowId, csrf),
    });
    assert.equal(ok.statusCode, 302, ok.body);
    assert.deepEqual(stamped, [{ userId: USER, attrs: { app_access_a: '1' } }]);
  });

  it('does not write the marker again for somebody who already carries it', async () => {
    const { fastify, stamped } = await gateway({ attributes: { app_access_a: '1' } });
    const { flowId, cookie } = await reachGate(fastify);
    const { csrf } = await gatePage(fastify, flowId, cookie);
    const ok = await fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      payload: acceptForm(flowId, csrf),
    });
    assert.equal(ok.statusCode, 302, ok.body);
    assert.equal(stamped.length, 0);
  });

  it('refuses a newcomer when the operator closed registration for the app, and lets a member through', async () => {
    const closed = await gateway({ appRecord: { displayName: 'App A', acceptNewUsers: false } });
    const flow = await reachGate(closed.fastify);
    const page = await gatePage(closed.fastify, flow.flowId, flow.cookie);
    const refused = await closed.fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: flow.cookie },
      payload: acceptForm(flow.flowId, page.csrf),
    });
    assert.equal(refused.statusCode, 403, refused.body);
    assert.match(refused.body, /Registration is currently closed/);
    assert.equal(closed.stamped.length, 0, 'a refusal stamps nothing');

    const member = await gateway({ appRecord: { displayName: 'App A', acceptNewUsers: false }, attributes: { app_access_a: '1' } });
    const flow2 = await reachGate(member.fastify);
    const page2 = await gatePage(member.fastify, flow2.flowId, flow2.cookie);
    const through = await member.fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: flow2.cookie },
      payload: acceptForm(flow2.flowId, page2.csrf),
    });
    assert.equal(through.statusCode, 302, through.body);
  });

  it("stamps nothing for the portal's own client: membership is of registered apps, and the portal is not one", async () => {
    const { fastify, stamped } = await gateway({ portalIsUnregistered: true });
    const { flowId, cookie } = await reachGate(fastify, PORTAL_QUERY, '/start-portal');
    const { csrf } = await gatePage(fastify, flowId, cookie);
    const ok = await fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      payload: acceptForm(flowId, csrf),
    });
    assert.equal(ok.statusCode, 302, ok.body);
    assert.equal(stamped.length, 0, 'a customer who opened the plan page must not appear in the directory as a member of "admin-portal"');
  });

  it('presents a registered app that declared no theme under its registered name', async () => {
    const { fastify } = await gateway({ themeless: true, appRecord: { displayName: 'Registered A' } });
    const { flowId, cookie } = await reachGate(fastify);
    const { page } = await gatePage(fastify, flowId, cookie);
    assert.match(page.body, /to continue to Registered A</);
  });
});

describe('the pages', () => {
  it('carry a CSP whose nonce the one script uses, and load nothing from Google', async () => {
    const { fastify } = await gateway();
    const { flowId, cookie } = await reachGate(fastify);
    const { page } = await gatePage(fastify, flowId, cookie);
    const csp = String(page.headers['content-security-policy']);
    const nonce = csp.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/)?.[1];
    assert.ok(nonce, `a nonce in ${csp}`);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    // Chromium applies form-action to the redirect after a submission, and
    // the gate's whole job is to redirect after its form.
    assert.doesNotMatch(csp, /form-action/);
    assert.ok(page.body.includes(`<script nonce="${nonce}">`), 'the script carries the nonce');
    assert.equal(page.body.includes('fonts.gstatic.com'), false);
    assert.equal(page.body.includes('googleapis'), false);
    await fastify.close();
  });

  it("speak the language the app asked for, whatever the browser says", async () => {
    const { fastify } = await gateway();
    const query = new URLSearchParams(APP_QUERY);
    query.set('ui_locales', 'de');
    const { flowId, cookie } = await reachGate(fastify, query.toString());
    const page = await fastify.inject({
      method: 'GET', url: `/api/v1/_consent?flow=${flowId}`, headers: { cookie, 'accept-language': 'en-US' },
    });
    assert.match(page.body, /<html lang="de" data-ss-page="consent">/);
    await fastify.close();
  });
});

describe('the error path', () => {
  it('ends a flow only on the app\'s own client callback, never another app\'s', async () => {
    const { fastify, endedSessions } = await gateway();
    // A flow for app a that names app b's client and b's registered callback.
    const foreign = new URLSearchParams({
      client_id: 'b-app', redirect_uri: 'https://b.test/cb', response_type: 'code', scope: 'openid', state: 's1',
    }).toString();
    const { flowId, cookie } = await reachGate(fastify, foreign);
    const { csrf } = await gatePage(fastify, flowId, cookie);
    const declined = await fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      payload: acceptForm(flowId, csrf, 'decline'),
    });
    assert.equal(declined.statusCode, 200, 'the decline page, not a redirect to b.test');
    assert.match(String(declined.headers['content-type']), /text\/html/);
    assert.equal(declined.headers.location, undefined);
    assert.deepEqual(endedSessions, [USER]);
    await fastify.close();
  });
});

const START_OVER = 'https://a.test/login';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEAD = '00000000-0000-4000-8000-000000000000';

/** Start a flow that goes straight to the login form, as prompt=login does. */
async function reachLogin(fastify: FastifyInstance) {
  const query = new URLSearchParams(APP_QUERY);
  query.set('prompt', 'login');
  const start = await fastify.inject({ method: 'GET', url: `/start?q=${encodeURIComponent(query.toString())}` });
  assert.equal(start.statusCode, 302, start.body);
  const login = new URL(start.headers.location as string);
  assert.equal(login.searchParams.get('redirect_uri'), `${GATEWAY}/api/v1/_gate/return`);
  const state = login.searchParams.get('state')!;
  const cookie = String(start.headers['set-cookie']).split(';')[0];
  return { state, flowId: state.split('.')[0], cookie, setCookie: String(start.headers['set-cookie']) };
}

function setCookies(headers: Record<string, unknown>): string[] {
  return ([] as string[]).concat((headers['set-cookie'] as string | string[] | undefined) ?? []);
}

describe('a sign-in that outlives its flow (docs/authentication.md, 2026-09-30)', () => {
  // Keycloak keeps a login form alive for 30 minutes and, when it times out,
  // RESTARTS from the original request -- same redirect URI, same state. The
  // flow that state names may be long gone by then; the person who just
  // signed in got {"error":"expired_or_invalid_state"} and nowhere to go.

  it("the login hop names its app in the state, and the flow outlives the realm's 30-minute login", async () => {
    const { fastify } = await gateway();
    const { state, flowId, setCookie } = await reachLogin(fastify);
    const [id, appId, ...rest] = state.split('.');
    assert.match(id, UUID);
    assert.equal(appId, 'a');
    assert.deepEqual(rest, []);
    assert.match(setCookie, new RegExp(`^sg_${flowId}=[0-9a-f]{64}; Path=/api/v1/; Max-Age=3600;`));
    await fastify.close();
  });

  it("the login hop's answer is a code in the query, whatever way the app asked for its own", async () => {
    for (const mode of ['form_post', 'fragment']) {
      const { fastify } = await gateway();
      const query = new URLSearchParams(APP_QUERY);
      query.set('prompt', 'login');
      query.set('response_mode', mode);
      query.set('response_type', 'code id_token');
      const start = await fastify.inject({ method: 'GET', url: `/start?q=${encodeURIComponent(query.toString())}` });
      const login = new URL(start.headers.location as string);
      assert.equal(login.searchParams.get('response_mode'), null, mode);
      assert.equal(login.searchParams.get('response_type'), 'code');
      await fastify.close();
    }
  });

  it('a login that returns to a live flow goes on as before', async () => {
    const { fastify } = await gateway({ appRecord: { displayName: 'App A', initiateLoginUri: START_OVER } });
    const { state, flowId, cookie } = await reachLogin(fastify);
    const ret = await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return?state=${state}&code=x`, headers: { cookie } });
    assert.equal(ret.statusCode, 302, ret.body);
    const probe = new URL(ret.headers.location as string);
    assert.equal(probe.searchParams.get('client_id'), 'auth-gateway-session-check');
    assert.equal(probe.searchParams.get('state'), flowId);
    await fastify.close();
  });

  it('a login that returns to an expired flow starts the sign-in again at the app', async () => {
    const { fastify, redisStore } = await gateway({ appRecord: { displayName: 'App A', initiateLoginUri: START_OVER } });
    const { state, flowId, cookie } = await reachLogin(fastify);
    redisStore.delete(`gate:${flowId}`);
    const ret = await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return?state=${state}&code=x&session_state=y`, headers: { cookie } });
    assert.equal(ret.statusCode, 303, ret.body);
    assert.equal(ret.headers.location, START_OVER);
    const cookies = setCookies(ret.headers);
    assert.ok(cookies.some((c) => /^sg_resume_a=1; Path=\/api\/v1\/; Max-Age=300; HttpOnly; SameSite=Lax/.test(c)), cookies.join(' | '));
    assert.ok(cookies.some((c) => new RegExp(`^sg_${flowId}=; Path=/api/v1/; Max-Age=0`).test(c)), "the dead flow's cookie goes");
    await fastify.close();
  });

  it('a browser that did not start the flow gets the same restart, and the parked flow is left alone', async () => {
    const { fastify, redisStore } = await gateway({ appRecord: { displayName: 'App A', initiateLoginUri: START_OVER } });
    const { state, flowId } = await reachLogin(fastify);
    const parked = redisStore.get(`gate:${flowId}`);
    const ret = await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return?state=${state}&code=x` });
    assert.equal(ret.statusCode, 303);
    assert.equal(ret.headers.location, START_OVER);
    assert.equal(redisStore.get(`gate:${flowId}`), parked);
    await fastify.close();
  });

  it('the restarted sign-in skips "continue as you?" once, for that app', async () => {
    const { fastify } = await gateway({ nothingOutstanding: true, appRecord: { displayName: 'App A', initiateLoginUri: START_OVER } });
    const probeBack = async (extraCookie?: string) => {
      const start = await fastify.inject({ method: 'GET', url: `/start?q=${encodeURIComponent(APP_QUERY)}` });
      const flowId = new URL(start.headers.location as string).searchParams.get('state')!;
      const cookie = String(start.headers['set-cookie']).split(';')[0];
      return fastify.inject({
        method: 'GET',
        url: `/api/v1/_session-check/callback?state=${flowId}&code=abc`,
        headers: { cookie: extraCookie ? `${cookie}; ${extraCookie}` : cookie },
      });
    };

    const asked = await probeBack();
    assert.equal(asked.statusCode, 200, 'an ordinary sign-in with a session shows the selector');
    assert.match(String(asked.headers['content-type']), /text\/html/);

    const resumed = await probeBack('sg_resume_a=1');
    assert.equal(resumed.statusCode, 302, resumed.body);
    const to = new URL(resumed.headers.location as string);
    assert.equal(to.searchParams.get('client_id'), 'a-app');
    assert.equal(to.searchParams.get('redirect_uri'), 'https://a.test/cb');
    assert.equal(to.searchParams.get('state'), 's1');
    assert.ok(setCookies(resumed.headers).some((c) => /^sg_resume_a=; Path=\/api\/v1\/; Max-Age=0/.test(c)), 'used once');

    const other = await probeBack('sg_resume_b=1');
    assert.equal(other.statusCode, 200, "another app's restart does not skip this app's question");
    await fastify.close();
  });

  it('an app that declared no address gets the page, linking its domain -- never JSON', async () => {
    const { fastify, redisStore } = await gateway({ appRecord: { displayName: 'App A', domain: 'a.test' } });
    const { state, flowId, cookie } = await reachLogin(fastify);
    redisStore.delete(`gate:${flowId}`);
    const ret = await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return?state=${state}&code=x`, headers: { cookie } });
    assert.equal(ret.statusCode, 400);
    assert.equal(ret.headers.location, undefined);
    assert.match(String(ret.headers['content-type']), /text\/html/);
    assert.match(ret.body, /Please start again from the application\./);
    assert.match(ret.body, /href="https:\/\/a\.test\/"/);
    assert.match(ret.body, /App A/);
    await fastify.close();
  });

  it('Keycloak reporting an error to a dead flow is not a restart: nobody signed in', async () => {
    const { fastify, redisStore } = await gateway({ appRecord: { displayName: 'App A', initiateLoginUri: START_OVER } });
    const { state, flowId, cookie } = await reachLogin(fastify);
    redisStore.delete(`gate:${flowId}`);
    const ret = await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return?state=${state}&error=access_denied`, headers: { cookie } });
    assert.equal(ret.statusCode, 400);
    assert.equal(ret.headers.location, undefined);
    assert.ok(ret.body.includes(`href="${START_OVER}"`), 'but the page offers the way back');
    await fastify.close();
  });

  it('an MCP flow is never restarted at the app: only its client can start again', async () => {
    const { fastify } = await gateway({ appRecord: { displayName: 'App A', initiateLoginUri: START_OVER } });
    const ret = await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return?state=${DEAD}.a.mcp&code=x` });
    assert.equal(ret.statusCode, 400);
    assert.equal(ret.headers.location, undefined);
    assert.match(String(ret.headers['content-type']), /text\/html/);
    await fastify.close();
  });

  it('an id that is no registered app gets the platform page, without asking Keycloak for a theme', async () => {
    const { fastify, themeLookups } = await gateway();
    const ret = await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return?state=${DEAD}.no-such-app&code=x` });
    assert.equal(ret.statusCode, 400);
    assert.equal(ret.headers.location, undefined);
    assert.match(String(ret.headers['content-type']), /text\/html/);
    assert.deepEqual(themeLookups, []);
    await fastify.close();
  });

  it("the stack's own portal restarts at its own sign-in, though it is no registered app", async () => {
    // The portal is a platform surface with no app record to declare an
    // address in; it signs in at /auth/login on the Keycloak hostname it is
    // served from (admin-portal/server.js).
    const { fastify, redisStore } = await gateway({ portalIsUnregistered: true });
    const query = new URLSearchParams(PORTAL_QUERY);
    query.set('prompt', 'login');
    const start = await fastify.inject({ method: 'GET', url: `/start-portal?q=${encodeURIComponent(query.toString())}` });
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    assert.match(state, /\.admin-portal$/);
    redisStore.delete(`gate:${state.split('.')[0]}`);
    const ret = await fastify.inject({ method: 'GET', url: `/api/v1/_gate/return?state=${state}&code=x` });
    assert.equal(ret.statusCode, 303, ret.body);
    assert.equal(ret.headers.location, 'http://auth.test/auth/login');
    await fastify.close();
  });

  it('a dead probe never restarts -- that is what keeps a browser without the cookie out of a loop', async () => {
    const { fastify } = await gateway({ appRecord: { displayName: 'App A', initiateLoginUri: START_OVER } });
    for (const state of [DEAD, `${DEAD}.a`]) {
      const ret = await fastify.inject({ method: 'GET', url: `/api/v1/_session-check/callback?state=${state}&code=abc` });
      assert.equal(ret.statusCode, 400, state);
      assert.equal(ret.headers.location, undefined, state);
      assert.match(String(ret.headers['content-type']), /text\/html/, state);
    }
    await fastify.close();
  });

  it('an expired gate page and a late decision get the page too', async () => {
    const { fastify, redisStore } = await gateway();
    const { flowId, cookie } = await reachGate(fastify);
    const { csrf } = await gatePage(fastify, flowId, cookie);
    redisStore.delete(`gate:${flowId}`);
    const page = await fastify.inject({ method: 'GET', url: `/api/v1/_consent?flow=${flowId}`, headers: { cookie } });
    assert.equal(page.statusCode, 400);
    assert.match(String(page.headers['content-type']), /text\/html/);
    const post = await fastify.inject({
      method: 'POST', url: '/api/v1/_consent', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      payload: acceptForm(flowId, csrf),
    });
    assert.equal(post.statusCode, 400);
    assert.match(String(post.headers['content-type']), /text\/html/);
    await fastify.close();
  });
});

/** A first sign-in: the probe finds nobody, so the gate sends the browser to the login form. */
async function firstLoginHop(fastify: FastifyInstance, query = APP_QUERY, startPath = '/start') {
  const start = await fastify.inject({ method: 'GET', url: `${startPath}?q=${encodeURIComponent(query)}` });
  assert.equal(start.statusCode, 302, start.body);
  const flowId = new URL(start.headers.location as string).searchParams.get('state')!;
  const cookie = String(start.headers['set-cookie']).split(';')[0];
  const back = await fastify.inject({
    method: 'GET',
    url: `/api/v1/_session-check/callback?state=${flowId}&error=login_required`,
    headers: { cookie },
  });
  assert.equal(back.statusCode, 302, back.body);
  return new URL(back.headers.location as string);
}

describe("the login hop's client accepts the gate's return URL", () => {
  // The gateway registers its return URL on every client when it starts. The
  // admin portal writes its own client when IT starts -- on a first
  // installation after the gateway -- and Keycloak refused the portal's first
  // sign-in with "Invalid parameter: redirect_uri" until the gateway restarted.

  it("registers it on the app's own client before the first login hop, once per client", async () => {
    const { fastify, ensuredOn } = await gateway();
    for (let i = 0; i < 2; i++) {
      const login = await firstLoginHop(fastify);
      assert.equal(login.searchParams.get('client_id'), 'a-app');
      assert.equal(login.searchParams.get('redirect_uri'), `${GATEWAY}/api/v1/_gate/return`);
    }
    assert.deepEqual(ensuredOn, [['realm', 'a-app', `${GATEWAY}/api/v1/_gate/return`]]);
    await fastify.close();
  });

  it("does it for the portal's own client too, on a prompt=login hop", async () => {
    const { fastify, ensuredOn } = await gateway();
    const query = new URLSearchParams({
      client_id: 'admin-portal-app', redirect_uri: 'https://auth.test/auth/callback', response_type: 'code', scope: 'openid', state: 's', prompt: 'login',
    }).toString();
    const start = await fastify.inject({ method: 'GET', url: `/start-portal?q=${encodeURIComponent(query)}` });
    assert.equal(start.statusCode, 302, start.body);
    assert.equal(new URL(start.headers.location as string).searchParams.get('redirect_uri'), `${GATEWAY}/api/v1/_gate/return`);
    assert.deepEqual(ensuredOn, [['realm', 'admin-portal-app', `${GATEWAY}/api/v1/_gate/return`]]);
    await fastify.close();
  });

  it('asks again next time when the client was not there, and never for a client the query names', async () => {
    const { fastify, ensuredOn } = await gateway({ returnUriOn: () => false });
    await firstLoginHop(fastify);
    await firstLoginHop(fastify);
    await firstLoginHop(fastify, APP_QUERY.replace('client_id=a-app', 'client_id=b-app'));
    assert.deepEqual(ensuredOn.map(([, clientId]) => clientId), ['a-app', 'a-app']);
    await fastify.close();
  });
});
