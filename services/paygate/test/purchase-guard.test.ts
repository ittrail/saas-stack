/**
 * Order S2 and S9: a checkout is never a customer's second subscription, and
 * a browser can buy only a listed tier of the app it is on.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AppError, ValidationError } from '@saas-stack/shared';
import { AlreadySubscribedError, changeUrl, hasLiveProviderSubscription, planPageUrl } from '../src/services/purchase-guard.js';
import { resolveSubscriptionPurchase } from '../src/routes/checkout.js';
import type { SubscriptionService } from '../src/services/subscription-service.js';

const rows = [
  { configKey: 'free', configData: { sortOrder: 0 }, providerPriceIds: null },
  { configKey: 'plus', configData: { sortOrder: 1, annualPrice: '9.99' }, providerPriceIds: { yearly: 'price_plus_y' } },
  { configKey: 'alles', configData: { sortOrder: 2 }, providerPriceIds: { monthly: 'price_alles_m', yearly: 'price_alles_y', once: 'price_alles_o' } },
  { configKey: 'alles-code', configData: { sortOrder: 3, listed: false }, providerPriceIds: { yearly: 'price_code_y' } },
];

function subs(row: { tier: string; status: string; providerSubscriptionId: string | null }): SubscriptionService {
  return { getSubscription: async () => ({ ...row, providerCustomerId: null }) } as unknown as SubscriptionService;
}
const freeUser = subs({ tier: 'free', status: 'active', providerSubscriptionId: null });
const payingUser = subs({ tier: 'plus', status: 'active', providerSubscriptionId: 'sub_1' });

const base = { appId: 'demoapp', userId: 'u1', getBillingConfigRows: async () => rows, portalUrl: 'https://auth.example' };

describe('a live paid subscription', () => {
  it('counts while it bills, including past due and set to end', () => {
    for (const status of ['active', 'trialing', 'past_due', 'paused']) {
      assert.equal(hasLiveProviderSubscription({ tier: 'plus', status, providerSubscriptionId: 'sub' }), true, status);
    }
    assert.equal(hasLiveProviderSubscription({ tier: 'free', status: 'cancelled', providerSubscriptionId: 'sub' }), false);
    assert.equal(hasLiveProviderSubscription({ tier: 'free', status: 'active', providerSubscriptionId: null }), false);
  });
});

describe('the plan page deep link', () => {
  it('pre-selects tier and cycle', () => {
    assert.equal(planPageUrl('https://auth.example/', 'demoapp', { tier: 'alles', cycle: 'yearly' }),
      'https://auth.example/apps/demoapp/plan?tier=alles&cycle=yearly');
    assert.equal(planPageUrl('https://auth.example', 'a b'), 'https://auth.example/apps/a%20b/plan');
    assert.equal(planPageUrl(undefined, 'x'), undefined);
  });

  it("is the order step for exactly that change when the stack has one, so a paying customer's click goes straight to the order page", () => {
    assert.equal(changeUrl('https://auth.example/apps/example/order', 'https://auth.example', 'example', { tier: 'studio', cycle: 'monthly' }),
      'https://auth.example/apps/example/order?tier=studio&cycle=monthly');
    assert.equal(changeUrl(null, 'https://auth.example', 'example', { tier: 'studio', cycle: 'monthly' }),
      'https://auth.example/apps/example/plan?tier=studio&cycle=monthly');
  });
});

describe('a subscription checkout', () => {
  it('is refused with 409 already_subscribed and the deep link when the customer already pays', async () => {
    await assert.rejects(
      resolveSubscriptionPurchase({ ...base, items: [{ price_id: 'price_alles_y' }], browser: false, subscriptionService: payingUser }),
      (err: unknown) => {
        assert.ok(err instanceof AlreadySubscribedError);
        assert.equal(err.statusCode, 409);
        assert.equal(err.code, 'already_subscribed');
        assert.equal(err.details?.manageUrl, 'https://auth.example/apps/demoapp/plan?tier=alles&cycle=yearly');
        return true;
      },
    );
  });

  it('names the tier and cycle the price belongs to', async () => {
    assert.deepEqual(
      await resolveSubscriptionPurchase({ ...base, items: [{ price_id: 'price_plus_y' }], browser: true, subscriptionService: freeUser }),
      { tier: 'plus', cycle: 'yearly' },
    );
  });

  it('refuses a price that is not a recurring price of this app (another app\'s price fell back to "pro")', async () => {
    for (const price_id of ['price_of_another_app', 'price_alles_o']) {
      await assert.rejects(
        resolveSubscriptionPurchase({ ...base, items: [{ price_id }], browser: false, subscriptionService: freeUser }),
        ValidationError,
      );
    }
  });

  it('refuses an UNLISTED tier from a browser, and sells it to the app', async () => {
    await assert.rejects(
      resolveSubscriptionPurchase({ ...base, items: [{ price_id: 'price_code_y' }], browser: true, subscriptionService: freeUser }),
      (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'TIER_NOT_LISTED',
    );
    assert.deepEqual(
      await resolveSubscriptionPurchase({ ...base, items: [{ price_id: 'price_code_y' }], browser: false, subscriptionService: freeUser }),
      { tier: 'alles-code', cycle: 'yearly' },
    );
  });

  it('carries exactly one price', async () => {
    await assert.rejects(
      resolveSubscriptionPurchase({ ...base, items: [{ price_id: 'price_plus_y' }, { price_id: 'price_alles_m' }], browser: true, subscriptionService: freeUser }),
      ValidationError,
    );
  });
});
