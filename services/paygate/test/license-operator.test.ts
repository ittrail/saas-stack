/**
 * A licence the operator issues by hand — for its own hosted instance, a
 * partner, a pilot — through the same signing and the same record as one a
 * subscription pays for. Only with the platform admin key: an app key is held
 * by the app itself, and an app that could mint its own licence would need no
 * licence at all.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import type { Logger } from '@saas-stack/shared';
import { licenseRoutes, operatorLicenseExpiry } from '../src/routes/licenses.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const USER = '11111111-2222-4333-8444-555555555555';
const NOW = new Date('2026-10-23T12:00:00Z');

async function app(issued: Array<Record<string, unknown>>, licensable = true) {
  const f = Fastify();
  const licenseService = {
    issueByOperator: async (input: Record<string, unknown>) => {
      issued.push(input);
      if (!licensable) return null;
      return {
        appId: input.appId, userId: input.userId, holder: 'Example Operator GmbH', plan: input.plan, license: 'a.b.c.d', entitlements: {},
        issuedAt: NOW.toISOString(), expiresAt: (input.expiresAt as Date).toISOString(), graceUntil: '2028-01-23T00:00:00.000Z',
        deliveredTo: 'operator@example.test', deliveredAt: NOW.toISOString(),
      };
    },
  };
  // The app-key guard admits anything here, to prove the route does not use it.
  await f.register(licenseRoutes, {
    licenseService: licenseService as never,
    appAdminAuth: async () => {},
    redis: {} as never,
    logger: silent,
    platformAdminKey: 'padm_secret',
    now: () => NOW,
  });
  return f;
}

const post = (f: Awaited<ReturnType<typeof app>>, auth: string | null, body: unknown) =>
  f.inject({ method: 'POST', url: `/api/v1/example/users/${USER}/license`, headers: auth ? { authorization: auth } : {}, payload: body as object });

describe('a licence issued by the operator', () => {
  it('is signed for the plan and term asked, and answered like a fetched one', async () => {
    const issued: Array<Record<string, unknown>> = [];
    const res = await post(await app(issued), 'Bearer padm_secret', { plan: 'platform', expiresAt: '2027-10-23T00:00:00Z' });
    assert.equal(res.statusCode, 201);
    assert.deepEqual(issued.map((i) => [i.appId, i.userId, i.plan, (i.expiresAt as Date).toISOString()]), [['example', USER, 'platform', '2027-10-23T00:00:00.000Z']]);
    const data = res.json().data;
    assert.equal(data.license, 'a.b.c.d');
    assert.equal(data.delivered_to, 'operator@example.test');
  });

  it('needs the platform admin key, never an app key or nothing', async () => {
    const issued: Array<Record<string, unknown>> = [];
    const f = await app(issued);
    assert.equal((await post(f, null, { plan: 'platform', expiresAt: '2027-10-23T00:00:00Z' })).statusCode, 401);
    assert.equal((await post(f, 'Bearer ssk_live_example_app_key', { plan: 'platform', expiresAt: '2027-10-23T00:00:00Z' })).statusCode, 403);
    assert.equal(issued.length, 0);
  });

  it('a plan the app does not license is refused, not issued as unlimited', async () => {
    const res = await post(await app([], false), 'Bearer padm_secret', { plan: 'pro', expiresAt: '2027-10-23T00:00:00Z' });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().message, /not licensed/);
  });

  it('never without an end, never in the past, never longer than three years', () => {
    assert.throws(() => operatorLicenseExpiry(undefined, NOW), /expiresAt/);
    assert.throws(() => operatorLicenseExpiry('2026-10-01T00:00:00Z', NOW), /future/);
    assert.throws(() => operatorLicenseExpiry('2030-01-01T00:00:00Z', NOW), /three years/);
    assert.throws(() => operatorLicenseExpiry('soon', NOW), /date/);
    assert.equal(operatorLicenseExpiry('2029-10-23T12:00:00Z', NOW).toISOString(), '2029-10-23T12:00:00.000Z');
  });
});
