/**
 * Releasing a licence's binding: the holder may do it once a week, the
 * operator whenever. A release names the installation the licence moves to
 * (Ruling 9): required for the holder, optional for the operator. The rules
 * are pure functions; the route maps each outcome.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import type { Logger } from '@saas-stack/shared';
import { releaseAllowed, releaseTargetProblem, decideRelease } from '../src/services/license-binding.js';
import { licenseRoutes } from '../src/routes/licenses.js';

const DAY = 86_400_000;
const NOW = new Date('2026-11-07T12:00:00Z');
const A = 'a'.repeat(26);
const B = 'b'.repeat(26);

describe('who may release now', () => {
  it('refuses a holder 6 days after the last release and names when it is allowed', () => {
    const last = new Date(NOW.getTime() - 6 * DAY);
    const r = releaseAllowed('holder', last, NOW);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.nextAllowedAt.toISOString(), new Date(last.getTime() + 7 * DAY).toISOString());
  });

  it('allows a holder after 7 days', () => {
    assert.deepEqual(releaseAllowed('holder', new Date(NOW.getTime() - 7 * DAY), NOW), { ok: true });
  });

  it('allows a holder who never released', () => {
    assert.deepEqual(releaseAllowed('holder', null, NOW), { ok: true });
  });

  it('always allows the operator', () => {
    assert.deepEqual(releaseAllowed('operator', new Date(NOW.getTime() - 1000), NOW), { ok: true });
  });
});

describe('the target a release names', () => {
  it('is required from a holder', () => {
    assert.match(releaseTargetProblem('holder', undefined) ?? '', /cluster_id is required/);
    assert.equal(releaseTargetProblem('holder', A), null);
  });

  it('is optional for the operator: without one the release stays open, on purpose', () => {
    assert.equal(releaseTargetProblem('operator', undefined), null);
    assert.equal(releaseTargetProblem('operator', B), null);
  });

  it('must look like a cluster id', () => {
    for (const bad of ['', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'a'.repeat(25), 'a'.repeat(27), '0'.repeat(26), `${'a'.repeat(25)}1`]) {
      assert.match(releaseTargetProblem('operator', bad) ?? '', /26 characters/, JSON.stringify(bad));
      assert.match(releaseTargetProblem('holder', bad) ?? '', /26 characters/, JSON.stringify(bad));
    }
  });
});

describe('what a release does', () => {
  const bound = { clusterId: A, clusterReleasedAt: null };

  it('releases a bound licence to a target', () => {
    assert.deepEqual(decideRelease(bound, 'holder', B, NOW), { action: 'release' });
  });

  it('allows moving back to the cluster released last time: that is a deliberate act', () => {
    // A row bound to B after a move away from A; the holder moves it back.
    const r = decideRelease({ clusterId: B, clusterReleasedAt: new Date(NOW.getTime() - 8 * DAY) }, 'holder', A, NOW);
    assert.deepEqual(r, { action: 'release' });
  });

  it('refuses a target equal to the current binding, before the 7-day window is consulted', () => {
    // Inside the window: the answer is still "already there", and nothing is used up.
    const recent = { clusterId: A, clusterReleasedAt: new Date(NOW.getTime() - DAY) };
    assert.deepEqual(decideRelease(recent, 'holder', A, NOW), { action: 'already_bound_there' });
    assert.deepEqual(decideRelease(bound, 'operator', A, NOW), { action: 'already_bound_there' });
  });

  it('answers not_bound for an unbound licence, target or not', () => {
    const open = { clusterId: null, clusterReleasedAt: null };
    assert.deepEqual(decideRelease(open, 'holder', B, NOW), { action: 'not_bound' });
    assert.deepEqual(decideRelease(open, 'operator', undefined, NOW), { action: 'not_bound' });
  });

  it('holds a holder to the window, and not the operator', () => {
    const recent = { clusterId: A, clusterReleasedAt: new Date(NOW.getTime() - DAY) };
    const r = decideRelease(recent, 'holder', B, NOW);
    assert.equal(r.action, 'too_soon');
    if (r.action === 'too_soon') assert.equal(r.nextAllowedAt.toISOString(), new Date(NOW.getTime() + 6 * DAY).toISOString());
    assert.deepEqual(decideRelease(recent, 'operator', B, NOW), { action: 'release' });
    assert.deepEqual(decideRelease(recent, 'operator', undefined, NOW), { action: 'release' });
  });
});

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const USER = '11111111-2222-4333-8444-555555555555';

async function app(result: unknown, seen: Array<unknown[]> = []) {
  const f = Fastify();
  await f.register(licenseRoutes, {
    licenseService: {
      release: async (...args: unknown[]) => {
        seen.push(args);
        return result;
      },
    } as never,
    appAdminAuth: async () => {},
    redis: {} as never,
    logger: silent,
    platformAdminKey: 'padm_secret',
  });
  return f;
}

const release = (f: Awaited<ReturnType<typeof app>>, auth: string | null, body: unknown) =>
  f.inject({
    method: 'POST',
    url: `/api/v1/example/users/${USER}/license/release`,
    headers: auth ? { authorization: auth } : {},
    payload: body as object,
  });

describe('POST /api/v1/:appId/users/:userId/license/release', () => {
  const KEY = 'Bearer padm_secret';

  it('answers 200 released with the cluster it freed and the one it moved to', async () => {
    const seen: Array<unknown[]> = [];
    const res = await release(
      await app({ status: 'released', previousClusterId: A, clusterId: B }, seen),
      KEY,
      { by: 'holder', cluster_id: B },
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { data: { released: true, previous_cluster_id: A, cluster_id: B } });
    assert.deepEqual(seen[0], ['example', USER, 'holder', B]);
  });

  it('refuses a holder release without a target with 400, before the service is asked', async () => {
    const seen: Array<unknown[]> = [];
    const res = await release(await app({ status: 'not_bound' }, seen), KEY, { by: 'holder' });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().message, /cluster_id is required/);
    assert.equal(seen.length, 0);
  });

  it('refuses a malformed target with 400', async () => {
    const seen: Array<unknown[]> = [];
    const res = await release(await app({ status: 'not_bound' }, seen), KEY, { by: 'holder', cluster_id: 'ABC' });
    assert.equal(res.statusCode, 400);
    assert.equal(seen.length, 0);
  });

  it('lets the operator release without a target: the open release that stays on purpose', async () => {
    const seen: Array<unknown[]> = [];
    const res = await release(await app({ status: 'released', previousClusterId: A, clusterId: null }, seen), KEY, { by: 'operator' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { data: { released: true, previous_cluster_id: A, cluster_id: null } });
    assert.deepEqual(seen[0], ['example', USER, 'operator', undefined]);
  });

  it('passes the operator\'s target through as well', async () => {
    const seen: Array<unknown[]> = [];
    await release(await app({ status: 'released', previousClusterId: A, clusterId: B }, seen), KEY, { by: 'operator', cluster_id: B });
    assert.deepEqual(seen[0], ['example', USER, 'operator', B]);
  });

  it('answers 409 ALREADY_BOUND_THERE for a target equal to the current binding', async () => {
    const res = await release(await app({ status: 'already_bound_there' }), KEY, { by: 'holder', cluster_id: A });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'ALREADY_BOUND_THERE');
  });

  it('answers 200 released:false when the licence is not bound', async () => {
    const res = await release(await app({ status: 'not_bound' }), KEY, { by: 'operator' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { data: { released: false } });
  });

  it('answers 409 RELEASE_TOO_SOON with the next allowed time', async () => {
    const res = await release(await app({ status: 'too_soon', nextAllowedAt: '2026-11-10T00:00:00.000Z' }), KEY, { by: 'holder', cluster_id: B });
    assert.equal(res.statusCode, 409);
    const body = res.json();
    assert.equal(body.error, 'RELEASE_TOO_SOON');
    assert.equal(body.next_allowed_at, '2026-11-10T00:00:00.000Z');
  });

  it('answers 404 when there is no licence', async () => {
    const res = await release(await app({ status: 'no_license' }), KEY, { by: 'holder', cluster_id: B });
    assert.equal(res.statusCode, 404);
  });

  it('refuses a missing or wrong platform key', async () => {
    assert.equal((await release(await app({ status: 'not_bound' }), null, { by: 'holder', cluster_id: B })).statusCode, 401);
    assert.notEqual((await release(await app({ status: 'not_bound' }), 'Bearer nope', { by: 'holder', cluster_id: B })).statusCode, 200);
  });

  it('refuses a body without a valid actor', async () => {
    assert.equal((await release(await app({ status: 'not_bound' }), KEY, { by: 'stranger' })).statusCode, 400);
    assert.equal((await release(await app({ status: 'not_bound' }), KEY, {})).statusCode, 400);
  });
});
