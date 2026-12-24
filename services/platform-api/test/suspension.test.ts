/**
 * Suspending a user across the stack (docs/operations.md): the gateway
 * does the Keycloak half, and every app that declared a
 * `gdpr.suspendUserUrl` is told, signed with its own secret — byte for byte
 * the GDPR webhooks' scheme.
 *
 * Real HTTP throughout, as in gdpr.test.ts: the auth gateway and the app
 * webhooks are small servers on loopback. What is pinned:
 *
 *   1. The contract an app implements: headers, signature, the exact body.
 *   2. Per-app outcomes, and the suspension STANDING when an app fails — the
 *      opposite of erasure, which refuses to finish.
 *   3. A repeat re-sends every webhook: that is the retry.
 *   4. A refusal by the gateway is passed through, and nobody is told.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { AppError, NotFoundError } from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';
import { suspensionRoutes } from '../src/routes/suspension.js';
import { signWebhookBody } from '../src/services/app-webhook.js';
import type { OrchestratorService } from '../src/services/orchestrator.js';
import type { PlatformApiConfig } from '../src/config.js';

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;
const USER = '11111111-2222-4333-8444-555555555555';
const SECRET_A = 'app-a-secret-'.padEnd(40, 'a');
const SECRET_B = 'app-b-secret-'.padEnd(40, 'b');
const AT = '2026-09-28T10:00:00.000Z';

interface Received {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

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
      this.url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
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
  return r.headers['x-signature'] === signWebhookBody(secret, String(r.headers['x-timestamp']), r.body)
    && r.headers['x-signature'] === 'sha256=' + crypto.createHmac('sha256', secret).update(`${r.headers['x-timestamp']}.${r.body}`).digest('hex');
}

describe('suspending a user across the stack', () => {
  const state = {
    apps: ['app-a', 'app-b', 'app-quiet', 'app-gone'],
    gatewayStatus: 200,
    gatewayError: { code: 'PROTECTED_ACCOUNT', message: 'holds the super-admin role' },
    webhookBStatus: 200,
    reason: 'Phishing page',
    /** The apps on the platform; the ones a test names as the person's come on top. */
    registered: ['app-a', 'app-b', 'app-quiet'],
    listFails: false,
  };
  const gateway = server((req, body, res) => {
    if (state.gatewayStatus !== 200) return json(res, state.gatewayStatus, { error: state.gatewayError });
    const leaf = (req.url ?? '').split('/').pop();
    const sent = JSON.parse(body || '{}') as { actor?: string; reason?: string };
    if (leaf === 'suspend') {
      return json(res, 200, {
        data: {
          userId: USER,
          email: 'phish@example.test',
          enabled: false,
          suspension: { at: AT, by: sent.actor, reason: state.reason },
          apps: state.apps,
          sessionsEnded: 2,
          consentsRevoked: ['mcp-client'],
          warnings: [],
        },
      });
    }
    return json(res, 200, { data: { userId: USER, email: 'phish@example.test', enabled: true, suspension: null, apps: state.apps } });
  });
  const appA = server((_req, _body, res) => json(res, 200, { ok: true }));
  const appB = server((_req, _body, res) => json(res, state.webhookBStatus, { ok: state.webhookBStatus < 300 }));
  const victim = server((_req, _body, res) => json(res, 200, { leaked: true }));
  const redirecting = server((_req, _body, res) => {
    res.writeHead(307, { location: `${victim.url}/internal` });
    res.end();
  });

  let fastify: FastifyInstance;

  before(async () => {
    for (const s of [gateway, appA, appB, victim, redirecting]) await s.start();
    const configs: Record<string, Record<string, unknown>> = {
      'app-a': { gdpr: { deleteUserUrl: `${appA.url}/gdpr/delete`, exportUserDataUrl: `${appA.url}/gdpr/export`, suspendUserUrl: `${appA.url}/gdpr/suspend`, webhookSecret: SECRET_A } },
      'app-b': { gdpr: { deleteUserUrl: `${appB.url}/gdpr/delete`, exportUserDataUrl: `${appB.url}/gdpr/export`, suspendUserUrl: `${appB.url}/gdpr/suspend`, webhookSecret: SECRET_B } },
      // Declares GDPR, but not the suspension webhook: simply not told.
      'app-quiet': { gdpr: { deleteUserUrl: `${appA.url}/gdpr/delete`, exportUserDataUrl: `${appA.url}/gdpr/export`, webhookSecret: SECRET_A } },
      'app-r': { gdpr: { deleteUserUrl: `${redirecting.url}/x`, exportUserDataUrl: `${redirecting.url}/x`, suspendUserUrl: `${redirecting.url}/hook`, webhookSecret: SECRET_A } },
      'app-old': { gdpr: { suspendUserUrl: `${appB.url}/gdpr/suspend`, webhookSecret: SECRET_B } },
      // Nothing listens on port 2 of loopback, and it is a port that may be called.
      'app-down': { gdpr: { deleteUserUrl: 'http://127.0.0.1:2/x', exportUserDataUrl: 'http://127.0.0.1:2/x', suspendUserUrl: 'http://127.0.0.1:2/suspend', webhookSecret: SECRET_A } },
    };
    const orchestrator = {
      getAppSecrets: async (id: string) => {
        if (!configs[id]) throw new NotFoundError('App', id);
        return { appId: id, config: configs[id] };
      },
      listAppSecrets: async () => {
        if (state.listFails) throw new Error('database is down');
        return state.registered.map((id) => ({ appId: id, config: configs[id], deleted: id === 'app-old' }));
      },
    } as unknown as OrchestratorService;
    const config = {
      AUTH_GATEWAY_URL: gateway.url,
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
    await fastify.register(suspensionRoutes(orchestrator, config, silentLogger, async () => undefined));
    await fastify.ready();
  });

  after(async () => {
    await fastify.close();
    for (const s of [gateway, appA, appB, victim, redirecting]) await s.stop();
  });

  function reset() {
    state.apps = ['app-a', 'app-b', 'app-quiet', 'app-gone'];
    state.gatewayStatus = 200;
    state.webhookBStatus = 200;
    state.reason = 'Phishing page';
    state.registered = ['app-a', 'app-b', 'app-quiet'];
    state.listFails = false;
    for (const s of [gateway, appA, appB, victim, redirecting]) s.received.length = 0;
  }

  const suspend = (payload: unknown = { actor: 'ops@example.test', reason: 'Phishing page' }) =>
    fastify.inject({ method: 'POST', url: `/api/v1/users/${USER}/suspend`, payload: payload as object });

  it('tells every member app that declared a suspendUserUrl, each signed with its own secret, in the exact contract', async () => {
    reset();
    const res = await suspend();
    assert.equal(res.statusCode, 200, res.body);

    // The gateway was asked once, with who and why.
    assert.equal(gateway.received.length, 1);
    assert.equal(gateway.received[0].path, `/internal/users/${USER}/suspend`);
    assert.deepEqual(JSON.parse(gateway.received[0].body), { actor: 'ops@example.test', reason: 'Phishing page' });
    assert.equal(gateway.received[0].headers.authorization, `Bearer ${'k'.repeat(48)}`);

    assert.equal(appA.received.length, 1);
    assert.equal(appB.received.length, 1);
    const a = appA.received[0];
    assert.equal(a.method, 'POST');
    assert.equal(a.path, '/gdpr/suspend');
    assert.equal(a.headers['content-type'], 'application/json');
    assert.match(String(a.headers['x-timestamp']), /^\d{10}$/, 'X-Timestamp is unix seconds');
    assert.ok(Math.abs(Number(a.headers['x-timestamp']) - Date.now() / 1000) < 60);
    assert.ok(verifies(SECRET_A, a), 'app A verifies with its own secret');
    assert.ok(verifies(SECRET_B, appB.received[0]), 'app B verifies with its own secret');
    assert.ok(!verifies(SECRET_A, appB.received[0]), 'and not with the other app\'s');
    // Byte for byte: the key order is part of what an app may hash or log.
    assert.equal(a.body, `{"userId":"${USER}","email":"phish@example.test","suspended":true,"reason":"Phishing page"}`);

    const body = res.json();
    assert.equal(body.suspended, true);
    assert.equal(body.email, 'phish@example.test');
    assert.deepEqual(body.suspension, { at: AT, by: 'ops@example.test', reason: 'Phishing page' });
    assert.deepEqual(body.keycloak, { enabled: false, sessionsEnded: 2, consentsRevoked: ['mcp-client'], warnings: [] });
    assert.deepEqual(
      body.apps.map((o: { appId: string; outcome: string }) => [o.appId, o.outcome]),
      [['app-a', 'confirmed'], ['app-b', 'confirmed'], ['app-gone', 'unknown_app'], ['app-quiet', 'not_configured']],
    );
    assert.deepEqual(body.unconfirmed, []);
  });

  it('tells an app the account carries no membership of as well, by the id alone', async () => {
    for (const apps of [[], ['app-a']]) {
      reset();
      state.apps = apps;
      state.registered.push('app-old');
      const res = await suspend();
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(appB.received.length, 1, 'a soft-deleted app is not asked');
      assert.equal(appB.received[0].body, `{"userId":"${USER}","email":"","suspended":true,"reason":""}`);
      assert.ok(verifies(SECRET_B, appB.received[0]));
      assert.deepEqual(
        res.json().apps.map((o: { appId: string; outcome: string; member: boolean }) => [o.appId, o.outcome, o.member]),
        [['app-a', 'confirmed', apps.length > 0], ['app-b', 'confirmed', false]],
      );

      const lifted = await fastify.inject({ method: 'POST', url: `/api/v1/users/${USER}/unsuspend`, payload: { actor: 'ops@example.test' } });
      assert.equal(lifted.statusCode, 200, lifted.body);
      assert.equal(appB.received[1].body, `{"userId":"${USER}","email":"","suspended":false,"reason":""}`);
    }

    reset();
    state.apps = [];
    state.webhookBStatus = 500;
    assert.deepEqual((await suspend()).json().unconfirmed, ['app-b'], 'and one that does not confirm is named');
  });

  it('says so when the apps could not be listed, and tells the ones the account names', async () => {
    reset();
    state.apps = ['app-a'];
    state.listFails = true;
    const res = await suspend();
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(appA.received.length, 1);
    assert.match(res.json().keycloak.warnings.join(), /could not be listed/);
  });

  it('an app that does not confirm is reported, and the suspension stands', async () => {
    reset();
    state.webhookBStatus = 500;
    const res = await suspend();
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.suspended, true);
    const b = body.apps.find((o: { appId: string }) => o.appId === 'app-b');
    assert.equal(b.outcome, 'failed');
    assert.equal(b.status, 500);
    assert.deepEqual(body.unconfirmed, ['app-b']);
    assert.equal(appA.received.length, 1, 'the other app was told regardless');
    assert.deepEqual(
      gateway.received.map((r) => r.path),
      [`/internal/users/${USER}/suspend`],
      'nothing undid the Keycloak half',
    );
  });

  it('suspending again re-sends every webhook: that is the retry', async () => {
    reset();
    state.webhookBStatus = 503;
    assert.deepEqual((await suspend()).json().unconfirmed, ['app-b']);
    state.webhookBStatus = 200;
    const retry = await suspend({ actor: 'ops@example.test' });
    assert.equal(retry.statusCode, 200, retry.body);
    assert.deepEqual(retry.json().unconfirmed, []);
    assert.equal(appA.received.length, 2);
    assert.equal(appB.received.length, 2);
    // The retry carries the reason the gateway kept, not the empty one sent.
    assert.equal(JSON.parse(appB.received[1].body).reason, 'Phishing page');
  });

  it('an app that cannot be reached, or that redirects, is reported and the redirect never followed', async () => {
    reset();
    state.registered = [];
    state.apps = ['app-down', 'app-r'];
    const res = await suspend();
    assert.equal(res.statusCode, 200, res.body);
    const outcomes = Object.fromEntries(res.json().apps.map((o: { appId: string; outcome: string; message?: string }) => [o.appId, o]));
    assert.equal(outcomes['app-down'].outcome, 'unreachable');
    assert.equal(outcomes['app-r'].outcome, 'failed');
    assert.match(outcomes['app-r'].message, /redirect/);
    assert.equal(victim.received.length, 0, 'the redirect target was never contacted');
    assert.deepEqual([...res.json().unconfirmed].sort(), ['app-down', 'app-r']);
  });

  it('passes a refusal by the gateway through, and tells nobody', async () => {
    reset();
    state.gatewayStatus = 403;
    const res = await suspend();
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(res.json().error, 'PROTECTED_ACCOUNT');
    assert.equal(appA.received.length + appB.received.length, 0);
  });

  it('a gateway that fails is a 502, and nobody is told', async () => {
    reset();
    state.gatewayStatus = 500;
    const res = await suspend();
    assert.equal(res.statusCode, 502, res.body);
    assert.equal(res.json().error, 'UPSTREAM_ERROR');
    assert.equal(appA.received.length + appB.received.length, 0);
  });

  it('unsuspend tells the same apps, with suspended false and an empty reason', async () => {
    reset();
    const res = await fastify.inject({ method: 'POST', url: `/api/v1/users/${USER}/unsuspend`, payload: { actor: 'ops@example.test' } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(gateway.received[0].path, `/internal/users/${USER}/unsuspend`);
    assert.equal(appA.received[0].body, `{"userId":"${USER}","email":"phish@example.test","suspended":false,"reason":""}`);
    assert.ok(verifies(SECRET_A, appA.received[0]));
    const body = res.json();
    assert.equal(body.suspended, false);
    assert.equal(body.suspension, null);
    assert.deepEqual(body.unconfirmed, []);
  });

  it('refuses a body without who is acting, a reason too long, an unknown key and a user id that is not one', async () => {
    reset();
    for (const payload of [{}, { actor: '' }, { actor: 'ops@example.test', reason: 'x'.repeat(501) }, { actor: 'ops@example.test', until: 'x' }]) {
      const res = await suspend(payload);
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
    }
    const bad = await fastify.inject({ method: 'POST', url: '/api/v1/users/not-a-uuid/suspend', payload: { actor: 'ops@example.test' } });
    assert.equal(bad.statusCode, 400);
    assert.equal(gateway.received.length, 0, 'nothing reached the gateway');
  });
});
