/**
 * LicenseService against a fake database that records what it is asked to
 * write. No Postgres: the claims pinned here are about the SHAPE of the
 * writes — which columns an upsert names, what a release sets — and about the
 * refusal not waiting on a mail relay. The SQL itself is the e2e's.
 *
 * docs/licensing.md: a re-issue must never name the four cluster columns in
 * its `onConflictDoUpdate.set`, or a webhook would unbind a licence the holder
 * never released.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { apps, licenses, subscriptions } from '@saas-stack/db';
import type { Logger } from '@saas-stack/shared';
import { LicenseService } from '../src/services/license-service.js';

const A = 'a'.repeat(26);
const B = 'b'.repeat(26);
const USER = '11111111-2222-4333-8444-555555555555';
const CLUSTER_COLUMNS = ['clusterId', 'clusterBoundAt', 'previousClusterId', 'clusterReleasedAt'];

interface Captured {
  upserts: Array<{ values: Record<string, unknown>; set: Record<string, unknown> }>;
  updates: Array<{ set: Record<string, unknown>; where?: unknown }>;
}

/** Just enough of drizzle's builder: select/insert/update chains that record and answer. */
function fakeDb(rows: { licenses?: unknown[]; subscriptions?: unknown[]; apps?: unknown[]; updateReturns?: unknown[];
  /** Successive answers to the licences select (the last one repeats). */
  licensesSeq?: unknown[][];
  /** Successive answers to the update's returning() (the last one repeats). */
  updateSeq?: unknown[][] }) {
  const captured: Captured = { upserts: [], updates: [] };
  let selects = 0;
  let updateCalls = 0;
  const answer = (table: unknown): unknown[] => {
    if (table === licenses) {
      if (rows.licensesSeq) return rows.licensesSeq[Math.min(selects++, rows.licensesSeq.length - 1)];
      return rows.licenses ?? [];
    }
    if (table === subscriptions) return rows.subscriptions ?? [];
    if (table === apps) return rows.apps ?? [];
    throw new Error('the fake db was asked for a table it does not know');
  };
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({ limit: async () => answer(table) }),
      }),
    }),
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoUpdate: async (cfg: { set: Record<string, unknown> }) => {
          captured.upserts.push({ values, set: cfg.set });
        },
      }),
    }),
    update: () => ({
      set: (set: Record<string, unknown>) => {
        const entry: { set: Record<string, unknown>; where?: unknown } = { set };
        captured.updates.push(entry);
        const done = {
          returning: async () =>
            rows.updateSeq ? rows.updateSeq[Math.min(updateCalls++, rows.updateSeq.length - 1)] : rows.updateReturns ?? [],
          then: (ok: (v: unknown) => unknown) => Promise.resolve(undefined).then(ok),
        };
        return { where: (cond: unknown) => { entry.where = cond; return done; } };
      },
    }),
  };
  return { db, captured };
}

const warnings: unknown[] = [];
const logger = {
  debug() {}, info() {}, error() {},
  warn(obj: unknown) { warnings.push(obj); },
  child() { return logger; },
} as unknown as Logger;

const config = {
  LICENSE_GRACE_MONTHS: 3,
  PLATFORM_API_URL: 'http://platform.test',
  AUTH_GATEWAY_URL: 'http://gateway.test',
  PLATFORM_ADMIN_KEY: 'padm_test',
} as never;

type Notified = { key: string; vars: Record<string, unknown> };

function notifications(notify: (input: Notified) => Promise<unknown> = async () => 'sent') {
  const sent: Notified[] = [];
  return {
    sent,
    service: {
      notify: (input: Notified) => {
        sent.push(input);
        return notify(input);
      },
      planDisplayName: async () => 'Team',
    } as never,
  };
}

// fetch stands in for platform-api (signing, verification) and the gateway.
const realFetch = globalThis.fetch;
let signed: Array<Record<string, unknown>> = [];
beforeEach(() => {
  signed = [];
  warnings.length = 0;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/internal/licenses/issue')) {
      signed.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ license: `KEY${signed.length}`, issued_at: '2026-11-07T12:00:00.000Z' }), { status: 200 });
    }
    if (u.endsWith('/internal/licenses/verify')) {
      return new Response(JSON.stringify({ valid: true, lic_payload: { app_id: 'example', holder_id: USER } }), { status: 200 });
    }
    // The gateway does not know the holder: the licence is made out to the
    // user id and mailed to nobody, which keeps deliver() out of the way.
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const boundRow = {
  appId: 'example', userId: USER, holder: 'ACME', plan: 'team', licenseKey: 'OLDKEY', entitlements: {},
  issuedAt: new Date('2026-01-01T00:00:00Z'), expiresAt: new Date('2027-01-01T00:00:00Z'),
  graceUntil: new Date('2027-04-01T00:00:00Z'), deliveredTo: null, deliveredAt: null,
  clusterId: A, clusterBoundAt: new Date('2026-06-01T00:00:00Z'), previousClusterId: B,
  clusterReleasedAt: new Date('2026-05-01T00:00:00Z'),
};

describe('a re-issue keeps the binding (trap 38)', () => {
  it('never names a cluster column in the upsert, and signs the new key with the bound cluster', async () => {
    const { db, captured } = fakeDb({
      licenses: [boundRow],
      apps: [{ config: { licensing: { plans: { team: {} } } } }],
    });
    const svc = new LicenseService(db as never, db as never, config, notifications().service, logger);

    const rec = await svc.issueByOperator({ appId: 'example', userId: USER, plan: 'team', expiresAt: new Date('2028-01-01T00:00:00Z') });

    assert.equal(captured.upserts.length, 1);
    const { set, values } = captured.upserts[0];
    for (const column of CLUSTER_COLUMNS) {
      assert.equal(column in set, false, `onConflictDoUpdate.set names ${column}`);
      assert.equal(column in values, false, `values names ${column}`);
    }
    // Not vacuous: the re-issue does rewrite the key and its dates.
    for (const column of ['licenseKey', 'expiresAt', 'graceUntil', 'issuedAt', 'plan']) {
      assert.ok(column in set, `onConflictDoUpdate.set lacks ${column}`);
    }
    assert.equal(signed.length, 1);
    assert.equal(signed[0].cluster_id, A, 'the re-signed key carries the bound cluster');
    assert.equal(rec?.clusterId, A);
  });

  it('signs a first licence without any cluster claim', async () => {
    const { db } = fakeDb({ licenses: [], apps: [{ config: { licensing: { plans: { team: {} } } } }] });
    const svc = new LicenseService(db as never, db as never, config, notifications().service, logger);
    await svc.issueByOperator({ appId: 'example', userId: USER, plan: 'team', expiresAt: new Date('2028-01-01T00:00:00Z') });
    assert.equal(signed.length, 1);
    assert.equal('cluster_id' in signed[0] && signed[0].cluster_id !== undefined, false);
  });
});

describe('a release that names its target', () => {
  const row = (over: Record<string, unknown> = {}) => [{ plan: 'team', clusterId: A, clusterReleasedAt: null, ...over }];

  it('binds the licence to the target in one write and mails its prefix', async () => {
    const { db, captured } = fakeDb({ licenses: row(), updateReturns: [{ previousClusterId: A }] });
    const mail = notifications();
    const svc = new LicenseService(db as never, db as never, config, mail.service, logger);

    const result = await svc.release('example', USER, 'holder', B);

    assert.deepEqual(result, { status: 'released', previousClusterId: A, clusterId: B });
    assert.equal(captured.updates.length, 1);
    const { set } = captured.updates[0];
    assert.equal(set.clusterId, B);
    assert.ok(set.clusterBoundAt instanceof Date, 'cluster_bound_at is set to now');
    assert.ok(set.clusterReleasedAt instanceof Date, 'cluster_released_at is set to now');
    assert.equal(typeof set.previousClusterId === 'object' && set.previousClusterId !== null, true,
      'previous_cluster_id is the row\'s own old cluster_id (SQL), not a literal');
    assert.equal(mail.sent.length, 1);
    assert.equal(mail.sent[0].key, 'license.released');
    assert.equal(mail.sent[0].vars.targetPrefix, 'bbbbbb');
    assert.equal(mail.sent[0].vars.releasedByOperator, false);
  });

  it('answers already_bound_there for the current binding, writes nothing and mails nothing', async () => {
    const { db, captured } = fakeDb({ licenses: row({ clusterReleasedAt: new Date() }) });
    const mail = notifications();
    const svc = new LicenseService(db as never, db as never, config, mail.service, logger);
    assert.deepEqual(await svc.release('example', USER, 'holder', A), { status: 'already_bound_there' });
    assert.equal(captured.updates.length, 0);
    assert.equal(mail.sent.length, 0);
  });

  it('leaves the operator\'s open release as it was: unbound, and the mail names no target', async () => {
    const { db, captured } = fakeDb({ licenses: row(), updateReturns: [{ previousClusterId: A }] });
    const mail = notifications();
    const svc = new LicenseService(db as never, db as never, config, mail.service, logger);

    const result = await svc.release('example', USER, 'operator');

    assert.deepEqual(result, { status: 'released', previousClusterId: A, clusterId: null });
    const { set } = captured.updates[0];
    assert.equal(set.clusterId, null);
    assert.equal(set.clusterBoundAt, null);
    assert.ok(set.clusterReleasedAt instanceof Date);
    assert.equal(mail.sent[0].vars.targetPrefix, '');
    assert.equal(mail.sent[0].vars.releasedByOperator, true);
  });

  it('holds the holder to the 7-day window even with a target', async () => {
    const { db, captured } = fakeDb({ licenses: row({ clusterReleasedAt: new Date(Date.now() - 86_400_000) }) });
    const svc = new LicenseService(db as never, db as never, config, notifications().service, logger);
    const result = await svc.release('example', USER, 'holder', B);
    assert.equal(result.status, 'too_soon');
    assert.equal(captured.updates.length, 0);
  });
});

describe('a release is serialised against the binding it read', () => {
  const row = (over: Record<string, unknown> = {}) => ({ plan: 'team', clusterId: A, clusterReleasedAt: null, ...over });
  const params = (cond: unknown) => new PgDialect().sqlToQuery(cond as never).params;
  const C = 'c'.repeat(26);

  it('names the cluster_id it read in the UPDATE condition (asserted on the WHERE params)', async () => {
    const { db, captured } = fakeDb({ licenses: [row()], updateReturns: [{ previousClusterId: A }] });
    const svc = new LicenseService(db as never, db as never, config, notifications().service, logger);
    await svc.release('example', USER, 'holder', B);
    assert.ok(params(captured.updates[0].where).includes(A), 'WHERE carries the cluster_id that was read');
    const op = fakeDb({ licenses: [row()], updateReturns: [{ previousClusterId: A }] });
    const svc2 = new LicenseService(op.db as never, op.db as never, config, notifications().service, logger);
    await svc2.release('example', USER, 'operator');
    assert.ok(params(op.captured.updates[0].where).includes(A), 'the open release has the same guard');
  });

  it('re-decides after a lost UPDATE: a holder whose rival just moved it gets too_soon', async () => {
    const { db, captured } = fakeDb({
      licensesSeq: [[row()], [row({ clusterId: C, clusterReleasedAt: new Date() })]],
      updateSeq: [[]],
    });
    const mail = notifications();
    const svc = new LicenseService(db as never, db as never, config, mail.service, logger);
    const result = await svc.release('example', USER, 'holder', B);
    assert.equal(result.status, 'too_soon');
    assert.equal(captured.updates.length, 1, 'only the lost write ran');
    assert.equal(mail.sent.length, 0);
  });

  it('re-decides after a lost UPDATE: the same target gives already_bound_there', async () => {
    const { db } = fakeDb({
      licensesSeq: [[row()], [row({ clusterId: B, clusterReleasedAt: new Date() })]],
      updateSeq: [[]],
    });
    const svc = new LicenseService(db as never, db as never, config, notifications().service, logger);
    assert.deepEqual(await svc.release('example', USER, 'holder', B), { status: 'already_bound_there' });
  });

  it('stops after 3 attempts with release_conflict', async () => {
    const { db, captured } = fakeDb({ licenses: [row()], updateSeq: [[]] });
    const mail = notifications();
    const svc = new LicenseService(db as never, db as never, config, mail.service, logger);
    assert.deepEqual(await svc.release('example', USER, 'holder', B), { status: 'release_conflict' });
    assert.equal(captured.updates.length, 3);
    assert.equal(mail.sent.length, 0);
  });

  it('refuses a holder release without a target inside the service, with no read and no write', async () => {
    const { db, captured } = fakeDb({ licenses: [row()], updateReturns: [{ previousClusterId: A }] });
    const mail = notifications();
    const svc = new LicenseService(db as never, db as never, config, mail.service, logger);
    assert.deepEqual(await svc.release('example', USER, 'holder', undefined), { status: 'target_required' });
    assert.equal(captured.updates.length, 0);
    assert.equal(mail.sent.length, 0);
  });
});

describe('a refusal does not wait on the mail relay', () => {
  const renewalRows = {
    subscriptions: [{ tier: 'team', status: 'active' }],
    licenses: [boundRow],
  };

  it('answers bound_elsewhere while the mail is still hanging', async () => {
    const { db } = fakeDb(renewalRows);
    const mail = notifications(() => new Promise(() => {})); // a relay that never answers
    const svc = new LicenseService(db as never, db as never, config, mail.service, logger);

    const result = await Promise.race([
      svc.renewFromLicense('K', B),
      new Promise((_, fail) => setTimeout(() => fail(new Error('the 409 waited on the mail')), 1000)),
    ]);

    assert.deepEqual(result, { status: 'bound_elsewhere', reason: 'The licence is bound to another installation' });
    await new Promise((r) => setImmediate(r));
    assert.equal(mail.sent.length, 1, 'the mail was still started');
    assert.equal(mail.sent[0].key, 'license.bound_elsewhere');
  });

  it('never throws when the mail fails: it is logged', async () => {
    const { db } = fakeDb(renewalRows);
    const mail = notifications(async () => { throw new Error('relay down'); });
    const svc = new LicenseService(db as never, db as never, config, mail.service, logger);

    const result = await svc.renewFromLicense('K', undefined);

    assert.equal(result.status, 'bound_elsewhere');
    await new Promise((r) => setImmediate(r));
    assert.equal(warnings.length, 1, 'the failed mail is logged, not thrown');
  });
});
