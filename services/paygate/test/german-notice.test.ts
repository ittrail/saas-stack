/**
 * Order S11 — § 309 Nr. 9 BGB: after its first term a German consumer's
 * annual subscription is cancellable with at most one month's notice, the
 * rest refunded. Behind a switch the operator turns on after legal review.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Logger } from '@saas-stack/shared';
import { addOneMonth, germanNoticeEnd, unusedShare } from '../src/services/german-notice.js';
import { SubscriptionService } from '../src/services/subscription-service.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const now = new Date('2026-10-23T12:00:00Z');
const secondTerm = {
  country: 'DE',
  startDate: new Date('2025-03-01T00:00:00Z'),
  currentPeriodStart: new Date('2026-03-01T00:00:00Z'),
  currentPeriodEnd: new Date('2027-03-01T00:00:00Z'),
};

describe('when the German notice applies', () => {
  it('ends a yearly subscription one month from now, after its first term, for a German address', () => {
    assert.equal(germanNoticeEnd(secondTerm, 'yearly', now)?.toISOString(), '2026-11-23T12:00:00.000Z');
  });
  it('not in the first term, not outside Germany, not for a monthly subscription', () => {
    assert.equal(germanNoticeEnd({ ...secondTerm, currentPeriodStart: secondTerm.startDate }, 'yearly', now), null);
    assert.equal(germanNoticeEnd({ ...secondTerm, country: 'AT' }, 'yearly', now), null);
    assert.equal(germanNoticeEnd({ ...secondTerm, country: null }, 'yearly', now), null);
    assert.equal(germanNoticeEnd(secondTerm, 'monthly', now), null);
  });
  it('not when the year ends within the month anyway', () => {
    assert.equal(germanNoticeEnd({ ...secondTerm, currentPeriodEnd: new Date('2026-11-10T00:00:00Z') }, 'yearly', now), null);
  });
  it('a month is a calendar month, clamped', () => {
    assert.equal(addOneMonth(new Date('2026-01-31T10:00:00Z')).toISOString(), '2026-02-28T10:00:00.000Z');
    assert.equal(addOneMonth(new Date('2026-12-15T00:00:00Z')).toISOString(), '2027-01-15T00:00:00.000Z');
  });
  it('the refund is the unused share of the term', () => {
    const share = unusedShare(secondTerm.currentPeriodStart, secondTerm.currentPeriodEnd, new Date('2026-11-23T12:00:00Z'));
    assert.ok(share > 0.26 && share < 0.27, String(share));
    assert.equal(unusedShare(secondTerm.currentPeriodStart, secondTerm.currentPeriodEnd, secondTerm.currentPeriodEnd), 0);
  });
});

describe('the cancellation', () => {
  // `cancel` reads the real clock, so its second term lies around today: a
  // fixed one ran out under the test once today plus a month passed its end.
  const day = 86_400_000;
  const secondTermNow = {
    country: 'DE',
    startDate: new Date(Date.now() - 500 * day),
    currentPeriodStart: new Date(Date.now() - 135 * day),
    currentPeriodEnd: new Date(Date.now() + 230 * day),
  };

  function harness(facts: typeof secondTerm, on: boolean) {
    const calls: string[] = [];
    const updates: Array<Record<string, unknown>> = [];
    const row = {
      id: 'r', appId: 'demoapp', userId: 'u1', tier: 'alles', status: 'active', billingCycle: 'yearly',
      currentPeriodStart: facts.currentPeriodStart, currentPeriodEnd: facts.currentPeriodEnd, cancelAtPeriodEnd: false,
      providerSubscriptionId: 'sub_1', providerCustomerId: 'cus_1', createdAt: new Date(), updatedAt: new Date(),
      cancelledAt: null, detachedProviderSubscriptionId: null, deNoticeEnd: null, initialChargeSeen: true,
    };
    const db = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }),
      update: () => ({ set: (v: Record<string, unknown>) => ({ where: async () => { updates.push(v); Object.assign(row, v); } }) }),
    };
    const provider = {
      subscriptionNoticeFacts: async () => ({
        country: facts.country,
        startDate: facts.startDate.toISOString(),
        currentPeriodStart: facts.currentPeriodStart.toISOString(),
        currentPeriodEnd: facts.currentPeriodEnd.toISOString(),
      }),
      cancelSubscriptionAt: async (_id: string, at: Date) => { calls.push(`cancelAt ${at.toISOString().slice(0, 10)}`); return {}; },
      cancelSubscription: async (_id: string, effective: string) => { calls.push(`cancel ${effective}`); return {}; },
      clearScheduledCancel: async () => { calls.push('clear'); return {}; },
      revertCancelSubscription: async () => { calls.push('revert'); return {}; },
    };
    const service = new SubscriptionService(db as never, silent);
    service.germanMonthlyNotice = on;
    return { service, provider, calls, updates };
  }

  it('with the switch on, schedules the end one month out and records it', async () => {
    const h = harness(secondTermNow, true);
    const out = await h.service.cancel('demoapp', 'u1', 'end_of_period', h.provider as never);
    assert.equal(h.calls.length, 1);
    assert.match(h.calls[0], /^cancelAt 20\d\d-\d\d-\d\d$/);
    assert.equal(out.cancelAtPeriodEnd, true);
    assert.ok(out.deNoticeEnd);
  });

  it('with the switch off, cancels to the end of the period as always', async () => {
    const h = harness(secondTermNow, false);
    await h.service.cancel('demoapp', 'u1', 'end_of_period', h.provider as never);
    assert.deepEqual(h.calls, ['cancel end_of_period']);
  });

  it('withdrawing it clears the scheduled moment and the marker', async () => {
    const h = harness(secondTermNow, true);
    await h.service.cancel('demoapp', 'u1', 'end_of_period', h.provider as never);
    await h.service.revertCancel('demoapp', 'u1', h.provider as never);
    assert.equal(h.calls.at(-1), 'clear');
    assert.equal(h.updates.at(-1)?.deNoticeEnd, null);
  });
});
