/**
 * The consent status a resource server checks before it serves an MCP token
 * (docs/mcp.md, "MCP sign-ins pass the consent gate"). Steering MCP clients through the gate is
 * not a lock — a client can ignore discovery — so the app asks the stack
 * whether the person has accepted the current documents, and this is the
 * route it asks.
 *
 * The contract is pinned here because a Example resource server is built
 * against it: `{appId, userId, gate, complete, outstanding[]}`, 400 for a
 * user id that is not a uuid, 404 for an app the platform does not have.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { AppError, NotFoundError, UnauthorizedError } from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';
import type { PlatformDb } from '@saas-stack/db';
import { consentRoutes } from '../src/routes/consent.js';
import { OrchestratorService } from '../src/services/orchestrator.js';
import type { PlatformApiConfig } from '../src/config.js';
import type { LicensingService } from '../src/services/licensing-service.js';
import type { ConsentService } from '../src/services/consent-service.js';
import type { createAdminAuthMiddleware } from '../src/middleware/admin-auth.js';
import type { createRegistrantAuth } from '../src/middleware/registrant-auth.js';

const USER = '11111111-2222-4333-8444-555555555555';
const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;

const gatewayAnswer = {
  appId: 'example',
  userId: USER,
  gate: 'enabled',
  complete: false,
  outstanding: [{ scope: 'platform', key: 'terms', version: '2026-09-07', required: true }],
};

async function api(opts: { known?: string[] } = {}) {
  const asked: Array<{ appId: string; userId: string }> = [];
  const orchestrator = {
    getApp: async (appId: string) => {
      if (!(opts.known ?? ['example']).includes(appId)) throw new NotFoundError('App', appId);
      return { appId, config: {} };
    },
    consentStatus: async (appId: string, userId: string) => {
      asked.push({ appId, userId });
      return { ...gatewayAnswer, appId, userId, extra: 'not part of the contract' };
    },
  } as unknown as OrchestratorService;
  const adminAuth = (async (request: { headers: Record<string, unknown> }) => {
    if (request.headers.authorization !== 'Bearer admin') throw new UnauthorizedError('no');
  }) as unknown as ReturnType<typeof createAdminAuthMiddleware>;
  // The real registrant middleware's outcomes: the platform key for any app,
  // an app's own `register` key for that app, anything else refused.
  const registrantAuth = (async (request: { headers: Record<string, unknown>; registrant?: unknown }) => {
    const auth = request.headers.authorization;
    if (auth === 'Bearer admin') request.registrant = { kind: 'platform' };
    else if (auth === 'Bearer ssk_example') request.registrant = { kind: 'app', appId: 'example', keyId: 'k1' };
    else throw new UnauthorizedError('no');
  }) as unknown as ReturnType<typeof createRegistrantAuth>;

  const fastify = Fastify({ logger: false });
  fastify.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) return reply.status(error.statusCode).send({ error: error.code, message: error.message });
    return reply.status(500).send({ error: 'INTERNAL_ERROR' });
  });
  await fastify.register(consentRoutes(orchestrator, {} as ConsentService, adminAuth, registrantAuth));
  await fastify.ready();
  return { fastify, asked };
}

describe('GET /api/v1/apps/:appId/users/:userId/consent/status', () => {
  it('answers with exactly the contract, from the gateway', async () => {
    const { fastify, asked } = await api();
    const res = await fastify.inject({
      method: 'GET',
      url: `/api/v1/apps/example/users/${USER}/consent/status`,
      headers: { authorization: 'Bearer admin' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), gatewayAnswer);
    assert.deepEqual(asked, [{ appId: 'example', userId: USER }]);
  });

  it('refuses a user id that is not a uuid with 400, before asking anybody', async () => {
    const { fastify, asked } = await api();
    const res = await fastify.inject({
      method: 'GET',
      url: '/api/v1/apps/example/users/42/consent/status',
      headers: { authorization: 'Bearer admin' },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.deepEqual(asked, []);
  });

  it('answers 404 for an app the platform does not have', async () => {
    const { fastify, asked } = await api();
    const res = await fastify.inject({
      method: 'GET',
      url: `/api/v1/apps/nobody/users/${USER}/consent/status`,
      headers: { authorization: 'Bearer admin' },
    });
    assert.equal(res.statusCode, 404, res.body);
    assert.deepEqual(asked, []);
  });

  it('refuses a caller without a credential', async () => {
    const { fastify } = await api();
    const res = await fastify.inject({ method: 'GET', url: `/api/v1/apps/example/users/${USER}/consent/status` });
    assert.equal(res.statusCode, 401, res.body);
  });

  // The resource server that asks is the app itself, and an app instance holds
  // its own `ssk_` key, never the platform key. Admin-only made the lock
  // unreachable from the one place it has to run, and so refuse every token.
  it("answers the app's own register key, for that app", async () => {
    const { fastify, asked } = await api({ known: ['example', 'other'] });
    const res = await fastify.inject({
      method: 'GET',
      url: `/api/v1/apps/example/users/${USER}/consent/status`,
      headers: { authorization: 'Bearer ssk_example' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().complete, false);
    assert.deepEqual(asked, [{ appId: 'example', userId: USER }]);
  });

  it("refuses an app's key for any other app, before asking anybody", async () => {
    const { fastify, asked } = await api({ known: ['example', 'other'] });
    const res = await fastify.inject({
      method: 'GET',
      url: `/api/v1/apps/other/users/${USER}/consent/status`,
      headers: { authorization: 'Bearer ssk_example' },
    });
    assert.equal(res.statusCode, 403, res.body);
    assert.deepEqual(asked, []);
  });
});

describe('OrchestratorService.consentStatus', () => {
  it("asks the gateway's internal route with the platform key", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        auth: new Headers(init?.headers).get('authorization'),
      });
      return new Response(JSON.stringify(gatewayAnswer), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const config = {
      AUTH_GATEWAY_URL: 'http://auth-gateway.test',
      PAYGATE_URL: 'http://paygate.test',
      PLATFORM_ADMIN_KEY: 'k'.repeat(48),
      ENVIRONMENT: 'development',
    } as PlatformApiConfig;
    const orchestrator = new OrchestratorService(
      {} as PlatformDb, config, silentLogger, {} as LicensingService, {} as ConsentService, { fetch: fetchImpl },
    );
    const answer = await orchestrator.consentStatus('example', USER);
    assert.deepEqual(answer, gatewayAnswer);
    assert.deepEqual(calls, [{
      url: `http://auth-gateway.test/internal/consent/status?appId=example&userId=${USER}`,
      method: 'GET',
      auth: `Bearer ${'k'.repeat(48)}`,
    }]);
  });
});
