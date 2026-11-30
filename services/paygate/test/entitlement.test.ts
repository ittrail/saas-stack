/**
 * Order S8: one answer to "what has this person unlocked", merged from the
 * Stripe subscription, an operator's grant, a one-time purchase and the
 * stores — the highest tier wins.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveEntitlement, type GrantView } from '../src/services/entitlement-service.js';
import type { SubscriptionRecord } from '../src/services/subscription-service.js';

const tiers = new Map([
  ['free', { configData: { sortOrder: 0, listed: true }, displayName: { en: 'Free' } }],
  ['plus', { configData: { sortOrder: 1, listed: true, annualPrice: '9.99', currency: 'EUR' }, displayName: { en: 'Plus' } }],
  ['alles', { configData: { sortOrder: 2, listed: true, monthlyPrice: '5.99', annualPrice: '49.99', oneTimePrice: '149.99', currency: 'EUR' }, displayName: { en: 'All', de: 'Alles' } }],
  ['alles-code', { configData: { sortOrder: 3, listed: false, annualPrice: '24.99', currency: 'EUR' }, displayName: { en: 'All (code)' } }],
]);

function sub(over: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  return {
    id: 'row', appId: 'demoapp', userId: 'u1', tier: 'free', status: 'active', billingCycle: null,
    currentPeriodStart: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, providerSubscriptionId: null,
    providerCustomerId: null, createdAt: '', updatedAt: '', cancelledAt: null, detachedProviderSubscriptionId: null,
    deNoticeEnd: null, ...over,
  };
}
function grant(over: Partial<GrantView>): GrantView {
  return { source: 'one_time', tier: 'alles', kind: 'lifetime', status: 'active', expiresAt: null, productId: null, ownership: null, autoRenew: null, billingCycle: null, ...over };
}
const base = { tiers, defaultTier: 'free', everPaid: false, planUrl: 'https://auth.example/apps/demoapp/plan' };

describe('the entitlement', () => {
  it('nothing bought is the registration tier, from no source', () => {
    const e = resolveEntitlement({ ...base, sub: sub(), grants: [] });
    assert.deepEqual([e.tier, e.source, e.lifetime, e.until], ['free', null, false, null]);
  });

  it('a live Stripe subscription is source stripe, until its period end, cancelling when set to end', () => {
    const e = resolveEntitlement({ ...base, everPaid: true, sub: sub({ tier: 'plus', providerSubscriptionId: 'sub_1', currentPeriodEnd: '2027-10-23T00:00:00.000Z', cancelAtPeriodEnd: true, billingCycle: 'yearly' }), grants: [] });
    assert.deepEqual([e.tier, e.source, e.status, e.until, e.everPaid], ['plus', 'stripe', 'cancelling', '2027-10-23T00:00:00.000Z', true]);
    assert.equal(e.manageUrl, 'https://auth.example/apps/demoapp/plan');
  });

  it('the German one-month notice end wins over the period end (S11)', () => {
    const e = resolveEntitlement({ ...base, sub: sub({ tier: 'plus', providerSubscriptionId: 'sub_1', currentPeriodEnd: '2027-10-23T00:00:00.000Z', deNoticeEnd: '2026-11-23T00:00:00.000Z', cancelAtPeriodEnd: true }), grants: [] });
    assert.equal(e.until, '2026-11-23T00:00:00.000Z');
  });

  it('a lifetime purchase is source one_time, without an end', () => {
    const e = resolveEntitlement({ ...base, sub: sub({ tier: 'alles' }), grants: [grant({})] });
    assert.deepEqual([e.tier, e.source, e.lifetime, e.until], ['alles', 'one_time', true, null]);
    assert.equal(e.sources.length, 1, 'the row showing the bought tier is the purchase, not an operator grant');
  });

  it('the highest tier wins across sources, and a lifetime beats a subscription on a tie', () => {
    const e = resolveEntitlement({ ...base, sub: sub({ tier: 'plus', providerSubscriptionId: 'sub_1' }), grants: [grant({ source: 'apple', kind: 'subscription', tier: 'alles', expiresAt: new Date('2026-12-01T00:00:00Z'), productId: 'com.r.alles.m' })] });
    assert.deepEqual([e.tier, e.source], ['alles', 'apple']);
    assert.equal(e.manageUrl, 'https://apps.apple.com/account/subscriptions');
    assert.equal(e.sources.find((s) => s.source === 'apple')?.storeName, 'App Store');

    const tie = resolveEntitlement({ ...base, sub: sub({ tier: 'alles', providerSubscriptionId: 'sub_1' }), grants: [grant({})] });
    assert.equal(tie.source, 'one_time');
  });

  it('an operator grant is source admin', () => {
    const e = resolveEntitlement({ ...base, sub: sub({ tier: 'alles' }), grants: [] });
    assert.deepEqual([e.tier, e.source], ['alles', 'admin']);
  });

  it('a Google subscription links Play with its product and package', () => {
    const e = resolveEntitlement({ ...base, packageName: 'com.demoapp.app', sub: sub(), grants: [grant({ source: 'google', kind: 'subscription', productId: 'alles_yearly' })] });
    assert.equal(e.manageUrl, 'https://play.google.com/store/account/subscriptions?sku=alles_yearly&package=com.demoapp.app');
  });

  it('an unlisted tier is named through tierInfo (S9)', () => {
    const e = resolveEntitlement({ ...base, sub: sub({ tier: 'alles-code', providerSubscriptionId: 'sub_1' }), grants: [] });
    assert.deepEqual(e.tierInfo, { key: 'alles-code', displayName: { en: 'All (code)' }, listed: false, annualPrice: '24.99', currency: 'EUR' });
  });

  it('a cancelled row falls back to the registration tier', () => {
    const e = resolveEntitlement({ ...base, sub: sub({ tier: 'plus', status: 'cancelled' }), grants: [] });
    assert.deepEqual([e.tier, e.source], ['free', null]);
  });
});
