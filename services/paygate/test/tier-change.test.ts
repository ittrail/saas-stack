/**
 * A tier change to a plan WITHOUT a provider price — free, an operator's own
 * `admin` or `unlimited` tier — used to be refused outright
 * (`NotFoundError('Price')`), so an operator could not move a customer back
 * to free after a refund, could not grant the house tier, and could not
 * downgrade anybody from the user directory. These are the decisions that
 * call makes now, as a pure function, and the guard that keeps the provider's
 * later events for a detached subscription from rewriting the row.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AppError, NotFoundError } from '@saas-stack/shared';
import { planTierChange, rowDetachedFrom } from '../src/services/tier-change.js';

const proRow = {
  tier: 'pro',
  status: 'active',
  providerSubscriptionId: 'sub_live',
  providerCustomerId: 'cus_1',
  cancelAtPeriodEnd: false,
};
const freeRow = {
  tier: 'free',
  status: 'active',
  providerSubscriptionId: null,
  providerCustomerId: null,
  cancelAtPeriodEnd: false,
};
const pricedTier = { configKey: 'studio', providerPriceIds: { monthly: 'price_m', yearly: 'price_y' } };
const pricelessTier = { configKey: 'admin', providerPriceIds: null };

describe('a change to a PRICED tier', () => {
  it('names the price for the requested cycle and leaves the provider subscription to be updated', () => {
    const plan = planTierChange(proRow, pricedTier, 'yearly', {});
    assert.deepEqual(plan, { kind: 'priced', priceId: 'price_y', billingCycle: 'yearly' });
  });

  it('runs a change onto a tier sold ONLY by the year on the yearly price, whatever cycle was asked for', () => {
    // Demo App's Plus is 9.99 a year and has no monthly price. A monthly
    // customer upgrading onto it from the plan page asked for "monthly"
    // because that was the toggle; the change must land on the yearly price
    // rather than fail with "no monthly price".
    const annualOnly = { configKey: 'plus', providerPriceIds: { yearly: 'price_plus_y' } };
    assert.deepEqual(
      planTierChange(proRow, annualOnly, 'monthly', {}),
      { kind: 'priced', priceId: 'price_plus_y', billingCycle: 'yearly' },
    );
  });

  it('refuses a change onto a tier sold only as a one-time purchase, naming the way to buy it', () => {
    const onceOnly = { configKey: 'lifetime', providerPriceIds: { once: 'price_once' } };
    assert.throws(
      () => planTierChange(proRow, onceOnly, 'monthly', { allowPriceless: true }),
      (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === 'ONE_TIME_TIER',
    );
  });

  it('is refused for a customer with no live provider subscription: a paid plan starts with a checkout, never with a change', () => {
    // A free user could POST /public/v1/<app>/subscription/change {tier: pro}
    // with their own token and be written onto Pro without paying: with no
    // provider subscription there was nothing to update, so the row was
    // simply set. The operator's route went the same way.
    for (const row of [freeRow, { ...proRow, status: 'cancelled' }]) {
      assert.throws(
        () => planTierChange(row, pricedTier, 'monthly', { allowPriceless: true }),
        (err: unknown) => err instanceof AppError && err.statusCode === 409 && /checkout/.test(err.message),
      );
    }
  });

  it('waits until the running period is paid for: a paused subscription is resumed first, an open payment settled first', () => {
    const refusal = (status: string) => {
      try {
        planTierChange({ ...proRow, status }, pricedTier, 'monthly', { allowPriceless: true });
      } catch (err) {
        return err instanceof AppError ? [err.statusCode, err.code] : err;
      }
      return null;
    };
    assert.deepEqual(refusal('paused'), [409, 'SUBSCRIPTION_PAUSED']);
    for (const status of ['past_due', 'unpaid', 'incomplete']) {
      assert.deepEqual(refusal(status), [409, 'PAYMENT_OUTSTANDING'], status);
    }
    assert.equal(refusal('trialing'), null);
  });

  it('a customer who is behind or paused can still be moved to a tier without a price', () => {
    for (const status of ['paused', 'past_due']) {
      const plan = planTierChange({ ...proRow, status }, pricelessTier, 'monthly', { allowPriceless: true });
      assert.equal(plan.kind, 'priceless');
    }
  });

  it('is refused when the tier has no price for that cycle', () => {
    assert.throws(
      () => planTierChange(proRow, { configKey: 'studio', providerPriceIds: { monthly: 'price_m' } }, 'yearly', {}),
      NotFoundError,
    );
  });
});

describe('a change to a PRICELESS tier', () => {
  it('is refused unless the caller may hand out plans nobody pays for', () => {
    assert.throws(() => planTierChange(proRow, pricelessTier, 'monthly', {}), NotFoundError);
    assert.throws(() => planTierChange(proRow, pricelessTier, 'monthly', { allowPriceless: false }), NotFoundError);
  });

  it('ends the live provider subscription at the period end by default, and detaches the row', () => {
    const plan = planTierChange(proRow, pricelessTier, 'monthly', { allowPriceless: true });
    assert.equal(plan.kind, 'priceless');
    if (plan.kind !== 'priceless') return;
    assert.equal(plan.cancelProvider, 'end_of_period');
    assert.equal(plan.row.tier, 'admin');
    assert.equal(plan.row.status, 'active');
    assert.equal(plan.row.providerSubscriptionId, undefined, 'the row no longer belongs to the provider subscription');
    assert.equal(plan.row.providerCustomerId, 'cus_1', 'the provider customer is kept, so a later checkout reuses it');
    assert.equal(plan.row.cancelAtPeriodEnd, false);
    assert.equal(plan.row.billingCycle, undefined, 'a plan nobody pays for has no billing cycle');
    // The subscription runs on at the provider until the period ends. A row
    // that forgot its id left a later erasure unable to end it or to delete
    // the customer object behind it.
    assert.equal(plan.row.detachedProviderSubscriptionId, 'sub_live', 'the row remembers the subscription it was taken off, for the erasure');
  });

  it('ends it immediately when the operator says so', () => {
    const plan = planTierChange(proRow, pricelessTier, 'monthly', { allowPriceless: true, effective: 'immediately' });
    assert.equal(plan.kind, 'priceless');
    if (plan.kind !== 'priceless') return;
    assert.equal(plan.cancelProvider, 'immediately');
    assert.equal(plan.row.detachedProviderSubscriptionId, 'sub_live', "kept even so: the provider's events still name it, and the erasure's redaction finds them by it");
  });

  it('calls the provider for nothing when the row has no provider subscription', () => {
    const plan = planTierChange(freeRow, pricelessTier, 'monthly', { allowPriceless: true, effective: 'immediately' });
    assert.equal(plan.kind, 'priceless');
    if (plan.kind !== 'priceless') return;
    assert.equal(plan.cancelProvider, null);
    assert.equal(plan.row.tier, 'admin');
    assert.equal(plan.row.detachedProviderSubscriptionId, undefined, 'nothing to remember');
  });

  it('calls the provider for nothing when the provider subscription is already over', () => {
    const plan = planTierChange({ ...proRow, status: 'cancelled' }, pricelessTier, 'monthly', { allowPriceless: true });
    assert.equal(plan.kind, 'priceless');
    if (plan.kind !== 'priceless') return;
    assert.equal(plan.cancelProvider, null);
  });
});

describe("the provider's later events for a detached subscription", () => {
  it('leave a detached row alone: the operator moved the customer off that subscription and the row says so', () => {
    const detached = planTierChange(proRow, pricelessTier, 'monthly', { allowPriceless: true });
    assert.equal(detached.kind, 'priceless');
    if (detached.kind !== 'priceless') return;
    assert.ok(detached.row.cancelledAt instanceof Date, 'the detachment is marked on the row');
    assert.equal(rowDetachedFrom({ providerSubscriptionId: null, cancelledAt: detached.row.cancelledAt }, 'sub_live'), true);
  });

  it('leave a row that belongs to a NEWER subscription alone', () => {
    assert.equal(rowDetachedFrom({ providerSubscriptionId: 'sub_newer', cancelledAt: null }, 'sub_live'), true);
  });

  it('are applied when the row still belongs to that subscription', () => {
    assert.equal(rowDetachedFrom({ providerSubscriptionId: 'sub_live', cancelledAt: null }, 'sub_live'), false);
  });

  it("are applied to a row that never held a subscription — a new customer's first events must attach", () => {
    assert.equal(rowDetachedFrom(undefined, 'sub_live'), false);
    assert.equal(rowDetachedFrom({ providerSubscriptionId: null, cancelledAt: null }, 'sub_live'), false);
    assert.equal(rowDetachedFrom({ providerSubscriptionId: undefined, cancelledAt: undefined }, 'sub_live'), false);
  });

  it('leave a gift alone that is granted again on a row from before the mark: an old subscription has left only its id, or its customer', () => {
    for (const traces of [
      { providerCustomerId: null, detachedProviderSubscriptionId: 'sub_old' },
      { providerCustomerId: 'cus_1', detachedProviderSubscriptionId: null },
    ]) {
      const again = planTierChange({ ...freeRow, tier: 'admin', cancelledAt: null, ...traces }, pricelessTier, 'monthly', { allowPriceless: true });
      assert.ok(again.kind === 'priceless' && again.row.cancelledAt instanceof Date, JSON.stringify(traces));
      assert.equal(again.cancelProvider, null);
      assert.equal(rowDetachedFrom({ providerSubscriptionId: null, cancelledAt: again.row.cancelledAt }, 'sub_old'), true);
    }
  });

  it('does not mark a row that had no provider subscription to detach from', () => {
    const plan = planTierChange(freeRow, pricelessTier, 'monthly', { allowPriceless: true });
    assert.equal(plan.kind, 'priceless');
    if (plan.kind !== 'priceless') return;
    assert.equal(plan.row.cancelledAt, undefined);
  });
});
