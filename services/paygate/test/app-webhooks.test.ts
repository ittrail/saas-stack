/**
 * Order S13: the app is told when an entitlement changes — signed like its
 * GDPR webhooks, carrying the state as it is when delivered, one pending call
 * per user, retried with backoff and given up after a day.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import type { Logger } from '@saas-stack/shared';
import { appWebhookOutbox, billingConfig } from '@saas-stack/db';
import { AppWebhookService, backoffMinutes, signEntitlementWebhook } from '../src/services/app-webhooks.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const SECRET = 's'.repeat(40);

function harness(opts: { status?: number; throws?: boolean; secret?: string | null; url?: string | null } = {}) {
  const outbox: Array<Record<string, unknown>> = [];
  const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          let rows: unknown[] = [];
          if (table === billingConfig) rows = opts.url === null ? [] : [{ configData: { entitlementWebhookUrl: opts.url ?? 'https://app.example/hooks/entitlement' } }];
          if (table === appWebhookOutbox) rows = outbox.filter((r) => !r.deliveredAt && !r.gaveUpAt);
          return { limit: async () => rows };
        },
      }),
    }),
    insert: () => ({
      values: (v: Record<string, unknown>) => ({
        returning: async () => {
          // created_at is the table's now(): a fixed date here made every first failure a give-up once that day was past
          const row = { id: `w${outbox.length + 1}`, attempts: 0, createdAt: new Date(), deliveredAt: null, gaveUpAt: null, nextAttemptAt: new Date(0), ...v };
          outbox.push(row);
          return [row];
        },
      }),
    }),
    update: () => ({ set: (v: Record<string, unknown>) => ({ where: async () => { Object.assign(outbox[outbox.length - 1], v); } }) }),
  };
  const platformDb = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ config: { gdpr: opts.secret === null ? {} : { webhookSecret: opts.secret ?? SECRET } } }] }) }) }) };
  const entitlements = { get: async () => ({ tier: 'alles', source: 'one_time', lifetime: true }) };
  const service = new AppWebhookService(db as never, platformDb as never, entitlements as never, silent, {
    send: async (url, headers, body) => {
      if (opts.throws) throw new Error('connection refused');
      sent.push({ url, headers, body });
      return opts.status ?? 204;
    },
  });
  return { service, outbox, sent };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe('the entitlement webhook', () => {
  it('is signed exactly like the GDPR webhooks and carries the current entitlement', async () => {
    const h = harness();
    h.service.entitlementChanged('demoapp', 'u1');
    await settle();
    assert.equal(h.sent.length, 1);
    const { url, headers, body } = h.sent[0];
    assert.equal(url, 'https://app.example/hooks/entitlement');
    assert.equal(headers['X-Event'], 'entitlement.changed');
    const expected = 'sha256=' + createHmac('sha256', SECRET).update(`${headers['X-Timestamp']}.${body}`).digest('hex');
    assert.equal(headers['X-Signature'], expected);
    assert.deepEqual(JSON.parse(body).entitlement, { tier: 'alles', source: 'one_time', lifetime: true });
    assert.ok(h.outbox[0].deliveredAt);
  });

  it('collapses a burst into one pending call', async () => {
    const h = harness({ status: 500 });
    h.service.entitlementChanged('demoapp', 'u1');
    await settle();
    h.service.entitlementChanged('demoapp', 'u1');
    await settle();
    assert.equal(h.outbox.length, 1);
  });

  it('retries a failure with backoff, and gives up after a day', async () => {
    const h = harness({ throws: true });
    h.service.entitlementChanged('demoapp', 'u1');
    await settle();
    const row = h.outbox[0];
    assert.equal(row.attempts, 1);
    assert.match(String(row.lastError), /connection refused/);
    assert.ok(!row.gaveUpAt);
    await h.service.deliverDue(new Date((row.createdAt as Date).getTime() + 24.5 * 60 * 60 * 1000));
    assert.ok(h.outbox[0].gaveUpAt, 'more than 24 hours after it was queued');
    assert.deepEqual([1, 2, 3, 10].map(backoffMinutes), [1, 2, 4, 360]);
  });

  it('sends nothing for an app without a URL or without a secret', async () => {
    for (const opts of [{ url: null }, { secret: null }]) {
      const h = harness(opts);
      h.service.entitlementChanged('demoapp', 'u1');
      await settle();
      assert.equal(h.sent.length, 0);
      assert.equal(h.outbox.length, 0);
    }
  });

  it('signs with the timestamp and the body, nothing else', () => {
    assert.equal(signEntitlementWebhook('k', '1', '{}'), 'sha256=' + createHmac('sha256', 'k').update('1.{}').digest('hex'));
  });
});
