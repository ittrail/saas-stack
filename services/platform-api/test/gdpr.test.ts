/**
 * A data-subject request spans every app the person uses (audit F-05), and
 * the platform reaches an app's webhook the safe way (F-06, F-18).
 *
 * Real HTTP throughout: the auth gateway, paygate and two app webhooks are
 * small servers on loopback, and the routes talk to them the way they talk
 * to the stack. GDPR_WEBHOOK_ALLOW_PRIVATE is on, as it is on the laptop
 * stack, because loopback is a private address; the pin and the redirect
 * refusal are exercised regardless.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { AppError, NotFoundError } from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';
import { gdprRoutes } from '../src/routes/gdpr.js';
import { isPrivateAddress } from '../src/services/webhook-target.js';
import type { OrchestratorService } from '../src/services/orchestrator.js';
import type { ConsentService } from '../src/services/consent-service.js';
import type { OpenErasures } from '../src/services/open-erasures.js';
import type { PlatformApiConfig } from '../src/config.js';

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;
const USER = '11111111-2222-4333-8444-555555555555';
const SECRET_A = 'app-a-secret-'.padEnd(40, 'a');
const SECRET_B = 'app-b-secret-'.padEnd(40, 'b');

interface Received {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A tiny HTTP server whose behaviour a test can change between calls. */
function server(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void) {
  const received: Received[] = [];
  const srv = http.createServer((req, res) => {
    // Some desktop programs ask every port that opens on the machine for "/".
    // The platform never does, so it is answered and not counted.
    if (req.method === 'GET' && req.url === '/') return void res.end();
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({ method: req.method ?? 'GET', path: req.url ?? '', headers: req.headers, body });
      handler(req, body, res);
    });
  });
  return {
    received,
    url: '',
    async start() {
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const addr = srv.address() as { port: number };
      this.url = `http://127.0.0.1:${addr.port}`;
    },
    async stop() {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}

function json(res: http.ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function verifies(secret: string, r: Received): boolean {
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(`${r.headers['x-timestamp']}.${r.body}`).digest('hex');
  return r.headers['x-signature'] === expected;
}

describe('GDPR across apps', () => {
  // The stack's own services.
  const state = {
    memberApps: ['app-a', 'app-b'], gatewayDeleteStatus: 204, webhookBStatus: 200, paygateEraseStatus: 200,
    /** The app records of the platform, `app-old` soft-deleted. */
    registered: ['app-a', 'app-b'],
    suspended: false,
    /** The identity is deleted already. */
    gone: false,
    openListFails: false,
  };
  /** Who has not confirmed yet, as `<userId> <appId>`. */
  const open = new Set<string>();
  const gateway = server((req, _body, res) => {
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/')) {
      // Membership: only app-a and app-b hold the user, and only this user exists.
      const [, , , app, , id] = req.url.split('/');
      if (state.gone) return json(res, 404, { error: { code: 'NOT_FOUND' } });
      if (!state.memberApps.includes(app) || id !== USER) return json(res, 404, { error: { code: 'NOT_FOUND' } });
      return json(res, 200, { data: { userId: USER, email: 'max@example.test', attributes: {} } });
    }
    if (req.method === 'GET' && req.url?.startsWith('/internal/users/')) {
      if (state.gone) return json(res, 404, { error: { code: 'NOT_FOUND' } });
      return json(res, 200, { data: { userId: USER, email: 'max@example.test', apps: state.memberApps, suspension: state.suspended ? { at: '2026-09-28T10:00:00.000Z', by: 'ops@example.test', reason: '' } : null } });
    }
    if (req.method === 'DELETE') {
      state.gone = state.gatewayDeleteStatus === 204;
      res.writeHead(state.gatewayDeleteStatus);
      return res.end();
    }
    json(res, 404, {});
  });
  const paygate = server((req, _body, res) => {
    if (req.url?.endsWith('/erase')) {
      return json(res, state.paygateEraseStatus, { subscriptionsDeleted: 1, app: req.url.split('/')[3] });
    }
    if (req.url?.endsWith('/data')) return json(res, 200, { subscriptions: [{ app: req.url.split('/')[3] }] });
    json(res, 404, {});
  });
  const appA = server((_req, _body, res) => json(res, 200, { status: 'deleted', from: 'a' }));
  const appB = server((_req, _body, res) => json(res, state.webhookBStatus, { status: state.webhookBStatus === 200 ? 'deleted' : 'nope' }));
  // A webhook that redirects to somewhere the platform must never go.
  const victim = server((_req, _body, res) => json(res, 200, { leaked: true }));
  const redirecting = server((_req, _body, res) => {
    res.writeHead(307, { location: `${victim.url}/internal` });
    res.end();
  });

  let fastify: FastifyInstance;
  let erased = 0;

  before(async () => {
    for (const s of [gateway, paygate, appA, appB, victim, redirecting]) await s.start();
    const configs: Record<string, Record<string, unknown>> = {
      'app-a': { gdpr: { deleteUserUrl: `${appA.url}/gdpr/delete`, exportUserDataUrl: `${appA.url}/gdpr/export`, webhookSecret: SECRET_A } },
      'app-b': { gdpr: { deleteUserUrl: `${appB.url}/gdpr/delete`, exportUserDataUrl: `${appB.url}/gdpr/export`, webhookSecret: SECRET_B } },
      'app-old': { gdpr: { deleteUserUrl: `${appB.url}/gdpr/delete`, exportUserDataUrl: `${appB.url}/gdpr/export`, webhookSecret: SECRET_B } },
      'app-gone': { gdpr: { exportUserDataUrl: 'http://gone.invalid/export', webhookSecret: SECRET_A } },
      'app-lost': { gdpr: { deleteUserUrl: 'http://gone.invalid/delete', webhookSecret: SECRET_A } },
      'app-r': { gdpr: { deleteUserUrl: `${redirecting.url}/hook`, exportUserDataUrl: `${redirecting.url}/hook`, webhookSecret: SECRET_A } },
    };
    const orchestrator = {
      getApp: async (id: string) => {
        if (!configs[id]) throw new NotFoundError('App', id);
        return { appId: id, config: { gdpr: { ...configs[id].gdpr as object, webhookSecret: '__redacted__gdpr_webhook_secret__' } } };
      },
      getAppSecrets: async (id: string) => {
        if (!configs[id]) throw new NotFoundError('App', id);
        return { appId: id, config: configs[id] };
      },
      listAppSecrets: async () => state.registered.map((id) => ({ appId: id, config: configs[id], deleted: id === 'app-old' })),
    } as unknown as OrchestratorService;
    const consent = {
      forUser: async () => [{ scope: 'platform', decision: 'accepted' }],
      erase: async () => {
        erased += 1;
        return { recordsDeleted: 2, anonymisedKept: 2 };
      },
    } as unknown as ConsentService;
    const config = {
      AUTH_GATEWAY_URL: gateway.url,
      PAYGATE_URL: paygate.url,
      PLATFORM_ADMIN_KEY: 'k'.repeat(48),
      GDPR_WEBHOOK_ALLOW_PRIVATE: true,
    } as PlatformApiConfig;

    fastify = Fastify({ logger: false });
    fastify.setErrorHandler((error, _request, reply) => {
      if (error instanceof AppError) {
        return reply.status(error.statusCode).send({ error: error.code, message: error.message, details: error.details });
      }
      return reply.status(500).send({ error: 'INTERNAL_ERROR', message: String(error) });
    });
    const openErasures = {
      appsFor: async (userId: string) => [...open].filter((row) => row.startsWith(`${userId} `)).map((row) => row.split(' ')[1]),
      list: async () => [...open].map((row) => ({ userId: row.split(' ')[0], appId: row.split(' ')[1], since: '2026-12-23T10:00:00.000Z' })),
      record: async (userId: string, confirmed: string[], unconfirmed: string[]) => {
        if (state.openListFails) throw new Error('database is down');
        for (const appId of unconfirmed) open.add(`${userId} ${appId}`);
        for (const appId of confirmed) open.delete(`${userId} ${appId}`);
      },
    } as unknown as OpenErasures;
    await fastify.register(gdprRoutes(orchestrator, config, silentLogger, async () => undefined, consent, openErasures));
    await fastify.ready();
  });

  after(async () => {
    await fastify.close();
    for (const s of [gateway, paygate, appA, appB, victim, redirecting]) await s.stop();
  });

  function reset() {
    state.memberApps = ['app-a', 'app-b'];
    state.registered = ['app-a', 'app-b'];
    state.suspended = false;
    state.gone = false;
    state.openListFails = false;
    open.clear();
    state.gatewayDeleteStatus = 204;
    state.webhookBStatus = 200;
    state.paygateEraseStatus = 200;
    for (const s of [gateway, paygate, appA, appB, victim, redirecting]) s.received.length = 0;
    erased = 0;
  }

  it('an erasure ordered through one app reaches every app the person uses, each signed with its own secret', async () => {
    reset();
    const res = await fastify.inject({ method: 'POST', url: `/api/v1/apps/app-a/users/${USER}/delete` });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();

    assert.equal(appA.received.length, 1);
    assert.equal(appB.received.length, 1);
    assert.ok(verifies(SECRET_A, appA.received[0]), 'app A verifies with its own secret');
    assert.ok(verifies(SECRET_B, appB.received[0]), 'app B verifies with its own secret');
    assert.ok(!verifies(SECRET_A, appB.received[0]), 'and not with the other app\'s');
    assert.deepEqual(JSON.parse(appB.received[0].body), { userId: USER, email: 'max@example.test' });

    const erasures = paygate.received.filter((r) => r.path.endsWith('/erase')).map((r) => r.path.split('/')[3]);
    assert.deepEqual(erasures, ['app-a', 'app-b']);
    assert.equal(erased, 1, 'the consents were erased once');
    assert.equal(gateway.received.filter((r) => r.method === 'DELETE').length, 1, 'the identity was deleted once');

    assert.equal(body.keycloakDeletion, 'success');
    assert.equal(body.appDeletion, 'success');
    assert.deepEqual(body.apps.map((a: { appId: string; appDeletion: string }) => [a.appId, a.appDeletion]), [['app-a', 'success'], ['app-b', 'success']]);
    assert.equal(body.apps[1].billingErasure.app, 'app-b');
  });

  const erase = (app = 'app-a', payload?: object) =>
    fastify.inject({ method: 'POST', url: `/api/v1/apps/${app}/users/${USER}/delete`, ...(payload ? { payload } : {}) });
  const erasedAtPaygate = () => paygate.received.filter((r) => r.path.endsWith('/erase')).map((r) => r.path.split('/')[3]);
  const identityDeleted = () => gateway.received.some((r) => r.method === 'DELETE');
  type Entry = { appId: string; appDeletion: string; billingErasure?: { app: string } };

  it('an app the person has left is asked by the id, and its billing rows go too', async () => {
    reset();
    state.memberApps = ['app-a'];
    const res = await erase();
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.deepEqual(body.apps.map((a: Entry) => a.appId), ['app-a']);
    assert.deepEqual(body.otherApps.map((a: Entry) => [a.appId, a.appDeletion, a.billingErasure?.app]), [['app-b', 'success', 'app-b']]);
    assert.deepEqual(JSON.parse(appB.received[0].body), { userId: USER, email: '' });
    assert.deepEqual(erasedAtPaygate(), ['app-a', 'app-b']);
    assert.deepEqual(body.unconfirmed, []);
  });

  it('an app the person is not marked for does not hold up the erasure, and is named', async () => {
    reset();
    state.memberApps = ['app-a'];
    state.webhookBStatus = 500;
    const res = await erase();
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().otherApps.map((a: Entry) => [a.appId, a.appDeletion]), [['app-b', 'failed:500']]);
    assert.deepEqual(res.json().unconfirmed, ['app-b']);
    assert.ok(identityDeleted());
  });

  it('an order is given again for the apps that have not confirmed, and for those alone, until they have', async () => {
    reset();
    state.memberApps = ['app-a'];
    state.webhookBStatus = 500;
    assert.deepEqual((await erase()).json().unconfirmed, ['app-b']);
    const listed = await fastify.inject({ method: 'GET', url: '/api/v1/erasures/open' });
    assert.deepEqual(listed.json(), { open: [{ userId: USER, appId: 'app-b', since: '2026-12-23T10:00:00.000Z' }] });

    for (const s of [gateway, paygate, appA, appB]) s.received.length = 0;
    state.webhookBStatus = 409;
    const again = await erase();
    assert.equal(again.statusCode, 200, again.body);
    const body = again.json();
    assert.deepEqual([body.apps, body.appDeletion, body.keycloakDeletion], [[], 'not_asked', 'already_deleted']);
    assert.deepEqual(body.otherApps.map((a: Entry) => [a.appId, a.appDeletion, a.billingErasure?.app]), [['app-b', 'held', 'app-b']]);
    assert.deepEqual(body.unconfirmed, ['app-b'], 'an app that holds the deletion back has not confirmed it');
    assert.equal(appA.received.length, 0, 'an app that has confirmed is not asked again');
    assert.deepEqual(JSON.parse(appB.received[0].body), { userId: USER, email: '' });
    assert.ok(verifies(SECRET_B, appB.received[0]));
    assert.equal(identityDeleted(), false);

    state.webhookBStatus = 200;
    const done = (await erase('app-b')).json();
    assert.deepEqual([done.appDeletion, done.unconfirmed], ['success', []]);
    assert.equal((await erase()).statusCode, 404, 'nothing is open any more');
  });

  it('a repeat reaches an app that is out of service, and keeps naming one that has no endpoint any more', async () => {
    reset();
    state.gone = true;
    state.registered = ['app-a', 'app-old', 'app-gone'];
    for (const appId of ['app-old', 'app-gone']) open.add(`${USER} ${appId}`);
    const body = (await erase('app-old')).json();
    assert.deepEqual(body.otherApps.map((a: Entry) => [a.appId, a.appDeletion]), [['app-gone', 'not_configured'], ['app-old', 'success']]);
    assert.deepEqual(body.unconfirmed, ['app-gone']);
    assert.deepEqual([...open], [`${USER} app-gone`]);
  });

  it('the identity stays until it is noted which apps have not confirmed', async () => {
    reset();
    state.memberApps = ['app-a'];
    state.webhookBStatus = 500;
    state.openListFails = true;
    const refused = await erase();
    assert.equal(refused.statusCode, 502, refused.body);
    assert.equal(refused.json().error, 'GDPR_OPEN_APPS_NOT_RECORDED');
    assert.equal(identityDeleted(), false);

    state.openListFails = false;
    state.gatewayDeleteStatus = 500;
    assert.equal((await erase()).json().error, 'GDPR_IDENTITY_DELETION_FAILED');
    assert.deepEqual([...open], [`${USER} app-b`]);
    state.gatewayDeleteStatus = 204;
    state.webhookBStatus = 200;
    const res = await erase();
    assert.deepEqual([res.json().keycloakDeletion, res.json().unconfirmed], ['success', []]);
    assert.deepEqual([...open], []);
  });

  it('an open order gives nobody a person who is there and not theirs', async () => {
    reset();
    state.memberApps = ['app-a'];
    open.add(`${USER} app-b`);
    assert.equal((await erase('app-b')).statusCode, 404);
    assert.equal(appB.received.length, 0);
  });

  it('an app of the person that holds the deletion back stops it, and that is no failure', async () => {
    reset();
    state.webhookBStatus = 409;
    const res = await erase();
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().error, 'GDPR_APP_DELETION_HELD');
    assert.match(res.json().message, /'app-b' holds the deletion back/);
    assert.deepEqual(res.json().details.apps.map((a: Entry) => [a.appId, a.appDeletion]), [['app-a', 'success'], ['app-b', 'held']]);
    assert.equal(paygate.received.length, 0);
    assert.equal(identityDeleted(), false);
  });

  it('a soft-deleted app loses its billing rows as well, and does not hold up the erasure', async () => {
    for (const memberApps of [['app-a', 'app-old'], ['app-a']]) {
      reset();
      state.memberApps = memberApps;
      state.registered = ['app-a', 'app-old'];
      state.webhookBStatus = 500;
      const res = await erase();
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(erasedAtPaygate(), ['app-a', 'app-old']);
      assert.equal(appB.received.length, memberApps.length - 1, 'asked only about somebody it was marked for');
      const old = [...res.json().apps, ...res.json().otherApps].find((a: Entry) => a.appId === 'app-old');
      if (memberApps.includes('app-old')) {
        assert.deepEqual(JSON.parse(appB.received[0].body), { userId: USER, email: '' });
        assert.deepEqual([old.appDeletion, res.json().unconfirmed], ['failed:500', ['app-old']]);
      } else {
        assert.deepEqual([old.appDeletion, res.json().unconfirmed], ['app_deleted', []]);
      }
    }
    reset();
    state.memberApps = ['app-a', 'app-gone'];
    state.registered = ['app-a'];
    const res = await erase();
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().apps.map((a: Entry) => [a.appId, a.appDeletion]), [['app-a', 'success'], ['app-gone', 'unknown_app']]);
    assert.deepEqual(erasedAtPaygate(), ['app-a', 'app-gone']);
  });

  it('an account without any membership can be erased through any app', async () => {
    reset();
    state.memberApps = [];
    const res = await erase('app-b');
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(appA.received.length, 1);
    assert.equal(appB.received.length, 1);
    assert.deepEqual(gateway.received.filter((r) => r.method === 'DELETE').map((r) => r.path), [`/internal/users/${USER}`]);
  });

  it('a suspended account is erased only when the order says so', async () => {
    reset();
    state.suspended = true;
    for (const payload of [undefined, {}, { evenIfSuspended: false }]) {
      const refused = await erase('app-a', payload);
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(refused.json().error, 'USER_SUSPENDED');
    }
    assert.equal((await erase('app-a', { evenIfSuspended: 'yes' })).statusCode, 400);
    assert.equal(appA.received.length + appB.received.length + paygate.received.length, 0, 'nothing was erased');
    assert.equal(identityDeleted(), false);

    const res = await erase('app-a', { evenIfSuspended: true });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(
      gateway.received.filter((r) => r.method === 'DELETE').map((r) => r.path),
      [`/internal/users/${USER}?evenIfSuspended=true`],
    );
  });

  it('one app refusing aborts before the identity is touched, and says what did succeed', async () => {
    reset();
    state.webhookBStatus = 500;
    const res = await fastify.inject({ method: 'POST', url: `/api/v1/apps/app-a/users/${USER}/delete` });
    assert.equal(res.statusCode, 502, res.body);
    const body = res.json();
    assert.equal(body.error, 'GDPR_APP_DELETION_FAILED');
    assert.match(body.message, /app-b/);
    assert.deepEqual(body.details.apps.map((a: { appId: string; appDeletion: string }) => [a.appId, a.appDeletion]), [['app-a', 'success'], ['app-b', 'failed:500']]);
    assert.equal(paygate.received.length, 0, 'no billing row was erased');
    assert.equal(erased, 0, 'no consent was erased');
    assert.equal(gateway.received.filter((r) => r.method === 'DELETE').length, 0, 'the identity was not touched');
  });

  it('names the app that stopped it and what is done, also where the app cannot even be called', async () => {
    reset();
    state.memberApps = ['app-a', 'app-lost'];
    state.registered = ['app-a', 'app-lost'];
    const res = await erase();
    assert.equal(res.statusCode, 502, res.body);
    assert.equal(res.json().error, 'GDPR_APP_DELETION_FAILED');
    assert.match(res.json().message, /'app-lost'.*does not resolve/);
    assert.deepEqual(res.json().details.apps.map((a: Entry) => [a.appId, a.appDeletion]), [['app-a', 'success'], ['app-lost', 'unreachable']]);
    assert.equal(identityDeleted(), false);
  });

  it('an identity that will not delete is a 502, never a 200 with a footnote', async () => {
    reset();
    state.gatewayDeleteStatus = 500;
    const res = await fastify.inject({ method: 'POST', url: `/api/v1/apps/app-a/users/${USER}/delete` });
    assert.equal(res.statusCode, 502, res.body);
    assert.equal(res.json().error, 'GDPR_IDENTITY_DELETION_FAILED');
    assert.equal(appA.received.length, 1, 'the apps had already erased their half');
    assert.equal(res.json().details.consentErasure.recordsDeleted, 2);
  });

  it('an app the requesting app does not hold is not its to erase', async () => {
    reset();
    const res = await fastify.inject({ method: 'POST', url: `/api/v1/apps/app-b/users/00000000-0000-4000-8000-000000000000/delete` });
    assert.equal(res.statusCode, 404, res.body);
  });

  it("an app whose address does not resolve costs an export its own half only", async () => {
    reset();
    state.memberApps = ['app-a', 'app-gone'];
    const res = await fastify.inject({ method: 'POST', url: `/api/v1/apps/app-a/users/${USER}/export` });
    assert.equal(res.statusCode, 200, res.body);
    const apps = res.json().apps as Array<{ appId: string; appData: Record<string, unknown>; warnings: string[] }>;
    assert.deepEqual(apps.map((a) => a.appId), ['app-a', 'app-gone']);
    assert.equal(apps[0].appData.from, 'a');
    assert.deepEqual(apps[0].warnings, []);
    assert.equal(apps[1].warnings.length, 1);
    assert.match(apps[1].warnings[0], /does not resolve/);
  });

  it('a redirecting webhook is refused and its target never contacted', async () => {
    reset();
    state.memberApps = ['app-r'];
    state.registered = ['app-r'];
    const res = await fastify.inject({ method: 'POST', url: `/api/v1/apps/app-r/users/${USER}/delete` });
    assert.equal(res.statusCode, 502, res.body);
    assert.equal(res.json().error, 'GDPR_APP_DELETION_FAILED');
    assert.match(res.json().message, /redirect/);
    assert.equal(victim.received.length, 0, 'the redirect target was never contacted');
    assert.equal(redirecting.received.length, 1);
  });

  it('an export aggregates every app, the requesting one first', async () => {
    reset();
    const res = await fastify.inject({ method: 'POST', url: `/api/v1/apps/app-b/users/${USER}/export` });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.deepEqual(body.apps.map((a: { appId: string }) => a.appId), ['app-b', 'app-a']);
    assert.deepEqual(body.appData, { status: 'deleted' }, 'the requesting app\'s data stays where it was');
    assert.equal(body.billing.subscriptions[0].app, 'app-b');
    assert.equal(body.apps[1].billing.subscriptions[0].app, 'app-a');
    assert.equal(body.consents.length, 1);
    assert.ok(verifies(SECRET_A, appA.received[0]));
  });
});

describe('the address check', () => {
  it('refuses every private range, in every spelling', () => {
    for (const ip of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '::1', '::', 'fe80::1', 'fd00::1', 'fc00::1',
      '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::7f00:1', '64:ff9b::169.254.169.254', '2002:7f00:1::1',
    ]) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
  });

  it('lets public addresses through', () => {
    for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '::ffff:1.1.1.1', '64:ff9b::101:101']) {
      assert.equal(isPrivateAddress(ip), false, ip);
    }
  });

  it('treats what is not an address as unreachable', () => {
    assert.equal(isPrivateAddress('not-an-ip'), true);
    assert.equal(isPrivateAddress('1:2:3'), true);
  });
});
