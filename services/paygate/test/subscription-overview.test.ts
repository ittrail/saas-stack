/**
 * The operator's cross-app subscriptions table: what the search box means,
 * which dashboard a provider id links to, and what a row is worth a month.
 *
 *   npm test --workspace=services/paygate
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyQuery,
  monthlyRevenueOf,
  providerMode,
  summarise,
  tierPriceIndex,
} from '../src/services/subscription-overview.js';

describe('test or live', () => {
  it('reads the mode off a Stripe key, restricted keys included', () => {
    assert.equal(providerMode('stripe', { stripeSecretKey: 'sk_test_abc' }), 'test');
    assert.equal(providerMode('stripe', { stripeSecretKey: 'sk_live_abc' }), 'live');
    assert.equal(providerMode('stripe', { stripeSecretKey: 'rk_live_abc' }), 'live');
    assert.equal(providerMode('stripe', {}), 'test');
  });

  it('reads it off the Paddle environment', () => {
    assert.equal(providerMode('paddle', { paddleEnvironment: 'sandbox' }), 'test');
    assert.equal(providerMode('paddle', { paddleEnvironment: 'production' }), 'live');
  });
});

describe('the search box', () => {
  it('takes a uuid as the stack user id', () => {
    assert.deepEqual(classifyQuery('550E8400-e29b-41d4-a716-446655440000'), {
      kind: 'user_id',
      value: '550e8400-e29b-41d4-a716-446655440000',
    });
  });

  it('takes a provider handle as the row it is on', () => {
    assert.deepEqual(classifyQuery('sub_1Nx'), { kind: 'provider_id', value: 'sub_1Nx' });
    assert.deepEqual(classifyQuery('cus_Abc9'), { kind: 'provider_id', value: 'cus_Abc9' });
    assert.deepEqual(classifyQuery('ctm_01h'), { kind: 'provider_id', value: 'ctm_01h' });
  });

  it('sends everything else to the directory, and nothing to nowhere', () => {
    assert.deepEqual(classifyQuery('  ada@example.test '), { kind: 'search', value: 'ada@example.test' });
    assert.deepEqual(classifyQuery('Lovelace'), { kind: 'search', value: 'Lovelace' });
    assert.deepEqual(classifyQuery(''), { kind: 'none' });
    assert.deepEqual(classifyQuery(undefined), { kind: 'none' });
  });
});

const prices = tierPriceIndex([
  { appId: 'a', configKey: 'pro', configData: { monthlyPrice: '9.00', annualPrice: '90.00', currency: 'EUR' } },
  { appId: 'a', configKey: 'yearly-only', configData: { annualPrice: '120.00', currency: 'usd' } },
  { appId: 'a', configKey: 'free', configData: {} },
]);

describe('what a row is worth a month', () => {
  const live = { appId: 'a', tier: 'pro', billingCycle: 'monthly', status: 'active', hasProvider: true };

  it('is the monthly price for a monthly plan and a twelfth of the annual price for a yearly one', () => {
    assert.equal(monthlyRevenueOf(live, prices.get('a/pro')), 9);
    assert.equal(monthlyRevenueOf({ ...live, billingCycle: 'yearly' }, prices.get('a/pro')), 7.5);
    assert.equal(monthlyRevenueOf({ ...live, tier: 'yearly-only', billingCycle: 'yearly' }, prices.get('a/yearly-only')), 10);
  });

  it('is nothing for a plan nobody is charged for', () => {
    // No provider subscription: the operator granted it.
    assert.equal(monthlyRevenueOf({ ...live, hasProvider: false }, prices.get('a/pro')), 0);
    // A tier without a price.
    assert.equal(monthlyRevenueOf({ ...live, tier: 'free' }, prices.get('a/free')), 0);
    // A yearly cycle on a tier that has only a monthly price.
    assert.equal(monthlyRevenueOf({ ...live, billingCycle: 'yearly' }, { monthly: 9, currency: 'EUR' }), 0);
    // Ended, paused.
    for (const status of ['cancelled', 'paused', 'expired']) {
      assert.equal(monthlyRevenueOf({ ...live, status }, prices.get('a/pro')), 0, status);
    }
  });

  it('still counts a plan that is cancelling: it pays until the period ends', () => {
    assert.equal(monthlyRevenueOf({ ...live, status: 'past_due' }, prices.get('a/pro')), 9);
  });
});

describe('the per-app summary', () => {
  it('is computed from grouped counts and rounds to cents', () => {
    const summary = summarise(
      [
        { appId: 'a', tier: 'pro', billingCycle: 'monthly', status: 'active', hasProvider: true, cancelAtPeriodEnd: false, count: 3 },
        { appId: 'a', tier: 'pro', billingCycle: 'yearly', status: 'active', hasProvider: true, cancelAtPeriodEnd: true, count: 1 },
        { appId: 'a', tier: 'pro', billingCycle: 'monthly', status: 'paused', hasProvider: true, cancelAtPeriodEnd: false, count: 2 },
        { appId: 'a', tier: 'free', billingCycle: null, status: 'active', hasProvider: false, cancelAtPeriodEnd: false, count: 40 },
        { appId: 'b', tier: 'pro', billingCycle: 'monthly', status: 'active', hasProvider: true, cancelAtPeriodEnd: false, count: 1 },
      ],
      prices,
    );
    assert.deepEqual(summary, [
      // 3 × 9 + 1 × 7.5 = 34.5; the paused two and the forty free rows count nothing.
      { appId: 'a', subscriptions: 46, live: 4, cancelling: 1, paused: 2, mrr: 34.5, currency: 'EUR' },
      // App b declared no prices at all: its row is listed, worth nothing.
      { appId: 'b', subscriptions: 1, live: 1, cancelling: 0, paused: 0, mrr: 0, currency: 'EUR' },
    ]);
  });
});
