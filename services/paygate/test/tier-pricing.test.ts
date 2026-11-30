/**
 * The three questions a tier is asked before anything is sold: is it free,
 * which cycle is it sold on, is it on the public list. Each used to be
 * answered by whoever asked; `tier-pricing.ts` answers them once.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isPricelessTier, tierCycle, isListedTier, tierForPrice, priceIdsOf, recurringCycles, tierRankOf,
} from '../src/services/tier-pricing.js';

describe('a tier is free only when it has no price at all', () => {
  it('a tier with only an annual price is NOT free (it used to read "Free" with no Buy button)', () => {
    assert.equal(isPricelessTier({ annualPrice: '9.99' }, { yearly: 'price_y' }), false);
  });
  it('a tier with only a one-time price is not free', () => {
    assert.equal(isPricelessTier({ oneTimePrice: '149.99' }, { once: 'price_o' }), false);
  });
  it('a tier with no amount and no price id is free', () => {
    assert.equal(isPricelessTier({ features: [] }, null), true);
  });
});

describe('the cycle a purchase runs on', () => {
  it('keeps the requested cycle when the tier offers it', () => {
    assert.equal(tierCycle({ monthly: 'm', yearly: 'y' }, 'monthly'), 'monthly');
    assert.equal(tierCycle({ monthly: 'm', yearly: 'y' }, 'yearly'), 'yearly');
  });
  it('forces yearly on a tier sold only by the year', () => {
    assert.equal(tierCycle({ yearly: 'y' }, 'monthly'), 'yearly');
    assert.equal(tierCycle({ yearly: 'y', once: 'o' }, 'monthly'), 'yearly');
  });
  it('does NOT quietly sell a monthly-only tier when a yearly price was asked for', () => {
    assert.equal(tierCycle({ monthly: 'm' }, 'yearly'), 'yearly');
  });
  it('ignores the one-time price when listing recurring cycles', () => {
    assert.deepEqual(recurringCycles({ yearly: 'y', once: 'o' }), ['yearly']);
  });
});

describe('the public list', () => {
  it('a tier is listed unless it says listed: false', () => {
    assert.equal(isListedTier({}), true);
    assert.equal(isListedTier({ listed: true }), true);
    assert.equal(isListedTier({ listed: false }), false);
  });
});

describe('which tier a price belongs to', () => {
  const rows = [
    { configKey: 'plus', providerPriceIds: { yearly: 'p_y' } },
    { configKey: 'alles', providerPriceIds: { monthly: 'a_m', yearly: 'a_y', once: 'a_o' } },
  ];
  it('finds the tier and the interval', () => {
    assert.deepEqual(tierForPrice(rows, 'a_o'), { row: rows[1], interval: 'once' });
    assert.deepEqual(tierForPrice(rows, 'p_y'), { row: rows[0], interval: 'yearly' });
    assert.equal(tierForPrice(rows, 'nope'), null);
  });
  it('drops empty and non-string ids', () => {
    assert.deepEqual(priceIdsOf({ monthly: '', yearly: 'y', once: 7 }), { yearly: 'y' });
  });
});

describe('tier rank', () => {
  it('is the declared position; a row without one ranks lowest', () => {
    assert.equal(tierRankOf({ sortOrder: 2 }), 2);
    assert.equal(tierRankOf({}), -1);
  });
});
