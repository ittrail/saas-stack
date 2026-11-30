/**
 * Order S6 — the cancellation button (§ 312k BGB), paygate's half: what is
 * cancelled, what the person is told, and when the operator has to look.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Logger } from '@saas-stack/shared';
import { CancellationService, type AccountDirectory } from '../src/services/cancellation-service.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const now = new Date('2026-10-23T14:05:00Z');

function harness(opts: {
  account?: string | null;
  sub?: Record<string, unknown>;
  grants?: Array<Record<string, unknown>>;
  cancelThrows?: boolean;
}) {
  const inserted: Array<Record<string, unknown>> = [];
  const mails: Array<Record<string, unknown>> = [];
  const operator: Array<{ to: string; subject: string; text: string }> = [];
  const cancelled: string[] = [];
  const baseSub = { tier: 'free', status: 'active', providerSubscriptionId: null, cancelAtPeriodEnd: false, currentPeriodEnd: null, deNoticeEnd: null };
  const sub = { ...baseSub, ...(opts.sub ?? {}) };
  const db = {
    insert: () => ({ values: (v: Record<string, unknown>) => ({ returning: async () => { inserted.push(v); return [{ id: 'req-1' }]; } }) }),
    select: () => ({ from: () => ({ where: async () => opts.grants ?? [] }) }),
  };
  const subscriptions = {
    getSubscription: async () => sub,
    cancel: async (_app: string, user: string) => {
      if (opts.cancelThrows) throw new Error('provider said no');
      cancelled.push(user);
      return { ...sub, cancelAtPeriodEnd: true };
    },
  };
  const notifications = {
    planDisplayName: async (_app: string, tier: string) => tier.toUpperCase(),
    notify: async (m: Record<string, unknown>) => { mails.push(m); return 'sent'; },
    notifyOperator: async (to: string, subject: string, text: string) => { operator.push({ to, subject, text }); return true; },
  };
  const directory: AccountDirectory = { findByEmail: async () => (opts.account ? { userId: opts.account } : null) };
  const service = new CancellationService(
    db as never, subscriptions as never, {} as never, notifications as never, directory,
    { PORTAL_PUBLIC_URL: 'https://auth.example', BRAND_EMAIL: 'ops@example', CANCELLATION_NOTIFY_EMAIL: '' }, silent,
  );
  return { service, inserted, mails, operator, cancelled };
}

const input = { name: 'Ada Lovelace', email: 'ada@example.org', kind: 'ordinary' as const, locale: 'de' };

describe('pressing "jetzt kündigen"', () => {
  it('cancels the live subscription to the end of its term and confirms it at once, in the page language', async () => {
    const h = harness({ account: 'u1', sub: { tier: 'alles', providerSubscriptionId: 'sub_1', currentPeriodEnd: '2027-10-23T00:00:00.000Z' } });
    const result = await h.service.cancel('demoapp', input, now);
    assert.deepEqual(result, { id: 'req-1', receivedAt: now.toISOString(), outcome: 'cancelled' });
    assert.deepEqual(h.cancelled, ['u1']);
    const mail = h.mails[0] as { key: string; userId: string; locale: string; recipient: { email: string }; vars: Record<string, unknown> };
    assert.equal(mail.key, 'subscription.cancellation_received');
    assert.equal(mail.recipient.email, 'ada@example.org');
    assert.equal(mail.locale, 'de');
    assert.equal(mail.userId, 'u1');
    assert.equal(mail.vars.receivedAtIso, now.toISOString());
    assert.deepEqual(mail.vars.contracts, [{ planName: 'ALLES', endsAt: '2027-10-23T00:00:00.000Z', endsAtIso: '2027-10-23T00:00:00.000Z' }]);
    assert.equal(mail.vars.notFound, false);
    assert.equal(mail.vars.keepUrl, 'https://auth.example/apps/demoapp/plan');
    assert.equal(h.operator.length, 0, 'an ordinary, found cancellation needs nobody');
    assert.equal(h.inserted[0].outcome, 'cancelled');
  });

  it('says nothing about whether an account exists: the mail goes out, the operator looks', async () => {
    const h = harness({ account: null });
    const result = await h.service.cancel('demoapp', input, now);
    assert.equal(result.outcome, 'not_found');
    const mail = h.mails[0] as { userId: string; vars: Record<string, unknown> };
    assert.equal(mail.vars.notFound, true);
    assert.equal(mail.userId, 'req-1', 'no account: the request stands in');
    assert.equal(h.operator.length, 1);
    assert.match(h.operator[0].text, /no running contract was found/);
    assert.equal(h.operator[0].to, 'ops@example');
  });

  it('an extraordinary cancellation is carried out and its reason goes to the operator', async () => {
    const h = harness({ account: 'u1', sub: { tier: 'alles', providerSubscriptionId: 'sub_1', currentPeriodEnd: '2027-10-23T00:00:00.000Z' } });
    await h.service.cancel('demoapp', { ...input, kind: 'extraordinary', reason: 'Umzug ins Ausland' }, now);
    assert.deepEqual(h.cancelled, ['u1']);
    assert.match(h.operator[0].text, /EXTRAORDINARY/);
    assert.match(h.operator[0].text, /Umzug ins Ausland/);
  });

  it('an already cancelled subscription is confirmed again with its end, not cancelled twice', async () => {
    const h = harness({ account: 'u1', sub: { tier: 'alles', providerSubscriptionId: 'sub_1', cancelAtPeriodEnd: true, currentPeriodEnd: '2027-01-01T00:00:00.000Z' } });
    const result = await h.service.cancel('demoapp', input, now);
    assert.equal(result.outcome, 'already_cancelled');
    assert.deepEqual(h.cancelled, []);
  });

  it('a store subscription is named with the store and its page, and the operator is told', async () => {
    const h = harness({ account: 'u1', grants: [{ source: 'apple', tier: 'alles', productId: 'com.demoapp.alles.y' }] });
    const result = await h.service.cancel('demoapp', input, now);
    assert.equal(result.outcome, 'store_managed');
    const vars = (h.mails[0] as { vars: Record<string, unknown> }).vars;
    assert.deepEqual(vars.storeContracts, [{ planName: 'ALLES', storeName: 'App Store', manageUrl: 'https://apps.apple.com/account/subscriptions' }]);
    assert.equal(h.operator.length, 1);
  });

  it('a provider refusal is recorded, confirmed as received, and handed to the operator', async () => {
    const h = harness({ account: 'u1', sub: { tier: 'alles', providerSubscriptionId: 'sub_1' }, cancelThrows: true });
    const result = await h.service.cancel('demoapp', input, now);
    assert.equal(result.outcome, 'failed');
    assert.equal(h.mails.length, 1);
    assert.match(h.operator[0].text, /provider said no/);
  });
});
