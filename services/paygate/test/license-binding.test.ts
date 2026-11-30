/**
 * A licence binds to the first installation that renews it with a cluster id
 * and refuses every other. The decision is a pure function; the route maps its
 * refusal to a 409.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import type { Logger } from '@saas-stack/shared';
import { decideRenewal, boundElsewhereDedupeKey } from '../src/services/license-binding.js';
import { licenseRoutes } from '../src/routes/licenses.js';

const A = 'a'.repeat(26);
const B = 'b'.repeat(26);
const none = { clusterId: null, previousClusterId: null, keyClusterId: null };

describe('the renewal decision', () => {
  it('renews an unbound licence as today when no cluster id is presented', () => {
    assert.equal(decideRenewal(none, undefined), 'as_today');
  });

  it('refuses an unbound licence to the cluster it was released from', () => {
    assert.equal(decideRenewal({ ...none, previousClusterId: A }, A), 'bound_elsewhere');
  });

  it('binds an unbound licence to any other cluster', () => {
    assert.equal(decideRenewal(none, A), 'bind');
    assert.equal(decideRenewal({ ...none, previousClusterId: A }, B), 'bind');
  });

  it('refuses a bound licence without a cluster id', () => {
    assert.equal(decideRenewal({ clusterId: A, previousClusterId: null, keyClusterId: A }, undefined), 'bound_elsewhere');
  });

  it('refuses a bound licence to a different cluster', () => {
    assert.equal(decideRenewal({ clusterId: A, previousClusterId: null, keyClusterId: A }, B), 'bound_elsewhere');
  });

  it('re-signs a licence bound to the cluster whose stored key carries another claim', () => {
    assert.equal(decideRenewal({ clusterId: A, previousClusterId: null, keyClusterId: B }, A), 'resign');
  });

  it('re-signs a licence bound to the cluster whose stored key has no claim at all (signing failed after the claim)', () => {
    assert.equal(decideRenewal({ clusterId: A, previousClusterId: null, keyClusterId: null }, A), 'resign');
  });

  it('leaves a licence bound to the cluster with a matching key as it is', () => {
    assert.equal(decideRenewal({ clusterId: A, previousClusterId: null, keyClusterId: A }, A), 'current');
  });

  // Ruling 9: a release names its target, so the row is bound to B while the
  // stored key still claims A. B's next renewal re-signs; A is refused.
  it('re-signs for the target of a release while the stored key still names the old cluster', () => {
    const moved = { clusterId: B, previousClusterId: A, keyClusterId: A };
    assert.equal(decideRenewal(moved, B), 'resign');
    assert.equal(decideRenewal(moved, A), 'bound_elsewhere');
    assert.equal(decideRenewal(moved, undefined), 'bound_elsewhere');
  });
});

describe('the bound-elsewhere mail dedupe', () => {
  it('is one per day and never names the cluster', () => {
    assert.equal(boundElsewhereDedupeKey(new Date('2026-11-07T23:59:59Z')), 'license_bound_2026-11-07');
  });
});

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;

async function app(result: unknown, seen: Array<unknown[]> = []) {
  const f = Fastify();
  await f.register(licenseRoutes, {
    licenseService: {
      renewFromLicense: async (...args: unknown[]) => {
        seen.push(args);
        return result;
      },
    } as never,
    appAdminAuth: async () => {},
    redis: { incrementWithExpiry: async () => 1 } as never,
    logger: silent,
    platformAdminKey: 'padm_secret',
  });
  return f;
}

const renew = (f: Awaited<ReturnType<typeof app>>, body: unknown) =>
  f.inject({ method: 'POST', url: '/api/v1/licenses/renew', payload: body as object });

describe('POST /api/v1/licenses/renew with a cluster id', () => {
  it('answers 409 LICENSE_BOUND when the licence is bound to another installation', async () => {
    const res = await renew(await app({ status: 'bound_elsewhere', reason: 'bound' }), { license: 'k', cluster_id: B });
    assert.equal(res.statusCode, 409);
    const body = res.json();
    assert.equal(body.error, 'LICENSE_BOUND');
    assert.equal(
      body.message,
      'This licence is bound to another installation. Its holder can move it to this one in the account portal.',
    );
  });

  it('hands the cluster id to the service', async () => {
    const seen: Array<unknown[]> = [];
    await renew(await app({ status: 'no_current_license', reason: 'x' }, seen), { license: 'k', cluster_id: A });
    assert.deepEqual(seen[0], ['k', A]);
  });

  it('still accepts a body without one', async () => {
    const seen: Array<unknown[]> = [];
    const res = await renew(await app({ status: 'no_current_license', reason: 'x' }, seen), { license: 'k' });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(seen[0], ['k', undefined]);
  });

  it('refuses a malformed cluster id with 400', async () => {
    const res = await renew(await app({ status: 'ok' }), { license: 'k', cluster_id: 'x' });
    assert.equal(res.statusCode, 400);
  });
});
