/**
 * A licence may name the installation ("cluster") it is bound to.
 *
 *   1. The issue route accepts `cluster_id` and hands it to the service.
 *   2. A malformed id is a 400, never signed.
 *   3. An unbound licence has no `cluster_id` key at all.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import {
  AppError,
  buildCertificate,
  buildLicense,
  decodeLicense,
  generateEd25519Keypair,
} from '@saas-stack/shared';
import { licensingRoutes } from '../src/routes/licensing.js';
import type { IssueLicenseRequest, LicensingService } from '../src/services/licensing-service.js';
import type { createAdminAuthMiddleware } from '../src/middleware/admin-auth.js';

const CLUSTER = 'abcdefghijklmnopqrstuvwxyz';

const body = {
  app_id: 'example',
  holder: 'Acme',
  plan: 'team',
  expires_at: '2027-01-01T00:00:00.000Z',
  grace_until: '2027-04-01T00:00:00.000Z',
};

async function api() {
  const issued: IssueLicenseRequest[] = [];
  const licensing = {
    issueLicense: async (request: IssueLicenseRequest) => {
      issued.push(request);
      return {
        license: 'x.y.z.w',
        issuedAt: '2026-11-07T00:00:00.000Z',
        expiresAt: request.expiresAt.toISOString(),
        graceUntil: request.graceUntil.toISOString(),
        entitlements: {},
      };
    },
  } as unknown as LicensingService;
  const adminAuth = (async () => {}) as unknown as ReturnType<typeof createAdminAuthMiddleware>;
  const fastify = Fastify({ logger: false });
  fastify.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) return reply.status(error.statusCode).send({ error: error.code });
    return reply.status(500).send({ error: 'INTERNAL_ERROR' });
  });
  await fastify.register(licensingRoutes(licensing, adminAuth));
  await fastify.ready();
  return { fastify, issued };
}

describe('licence cluster_id', () => {
  it('issue route passes cluster_id to the service', async () => {
    const { fastify, issued } = await api();
    const res = await fastify.inject({
      method: 'POST',
      url: '/internal/licenses/issue',
      payload: { ...body, cluster_id: CLUSTER },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(issued.length, 1);
    assert.equal(issued[0].clusterId, CLUSTER);
  });

  it('issue route refuses a malformed cluster_id', async () => {
    const { fastify, issued } = await api();
    const res = await fastify.inject({
      method: 'POST',
      url: '/internal/licenses/issue',
      payload: { ...body, cluster_id: 'ABC' },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(issued.length, 0);
  });

  it('a payload without cluster_id has no such key', () => {
    const root = generateEd25519Keypair();
    const app = generateEd25519Keypair();
    const cert = buildCertificate(root.privateKey, {
      app_id: 'example',
      pubkey: app.publicKey,
      issued_at: '2026-11-07T00:00:00.000Z',
      expires_at: '2030-01-01T00:00:00.000Z',
    });
    const license = buildLicense(cert, app.privateKey, {
      app_id: 'example',
      holder: 'Acme',
      plan: 'team',
      issued_at: '2026-11-07T00:00:00.000Z',
      expires_at: '2027-01-01T00:00:00.000Z',
      grace_until: '2027-04-01T00:00:00.000Z',
    });
    const { lic } = decodeLicense(license);
    assert.equal('cluster_id' in lic, false);
  });
});
