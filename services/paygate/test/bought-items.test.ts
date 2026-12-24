/**
 * What a payment unlocks follows from the prices that were paid. Paddle opens
 * its checkout in the browser, where the custom data of a transaction can be
 * set by whoever opens it, so there it only says who bought.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { creditBalances, creditTransactions, entitlementGrants, financialTransactions, subscriptions, webhookEvents } from '@saas-stack/db';
import { NEEDS_DATABASE } from './support/database.js';
import { APP, DAY, USER, nextId, startTestStack, stripeEvent, stripeSubscription, type TestStack } from './support/stack.js';

const PACK = [{ id: 'render', amount: 500 }];

describe('a Paddle purchase', NEEDS_DATABASE, () => {
  let stack: TestStack;
  before(async () => { stack = await startTestStack('paddle'); });
  after(async () => { await stack.close(); });
  beforeEach(async () => {
    for (const table of [subscriptions, webhookEvents, financialTransactions, creditBalances, creditTransactions, entitlementGrants]) await stack.db.delete(table);
    stack.log.length = 0;
  });

  const paid = (price: { id: string; product_id: string }, custom: Record<string, string>, over: Record<string, unknown> = {}) => stack.deliver({
    event_id: nextId('evt'), event_type: 'transaction.completed', occurred_at: new Date().toISOString(),
    data: {
      id: nextId('txn'), status: 'completed', customer_id: 'ctm_1', subscription_id: null, origin: 'web', billing_period: null,
      items: [{ price, quantity: 2 }], details: { totals: { total: '500', currency_code: 'EUR' } },
      custom_data: { app_id: APP, user_id: USER, ...custom }, ...over,
    },
  });
  const bought = async () => (await stack.credits.getBalance(APP, USER, 'render')).creditTypes[0].boughtBalance;
  const grants = async () => (await stack.db.select().from(entitlementGrants)).map((g) => g.tier);

  it('of a credit pack brings what the pack holds', async () => {
    await paid({ id: 'price_pack', product_id: 'prod_pack' }, { checkout_type: 'credits', credits: JSON.stringify([{ id: 'render', amount: 1_000_000 }]) });
    assert.equal(await bought(), 1000);
  });

  it('of several credit packs brings what they hold together, and a refund takes all of it back', async () => {
    const pack = { id: 'price_pack', product_id: 'prod_pack' };
    await paid(pack, { checkout_type: 'credits' }, { id: 'txn_packs', items: [{ price: pack, quantity: 1 }, { price: pack, quantity: 2 }] });
    assert.equal(await bought(), 1500);
    await stack.deliver({
      event_id: nextId('evt'), event_type: 'adjustment.created', occurred_at: new Date().toISOString(),
      data: { id: 'adj_1', action: 'refund', type: 'full', status: 'approved', transaction_id: 'txn_packs', subscription_id: null, customer_id: 'ctm_1', currency_code: 'EUR', totals: { total: '1500' } },
    });
    assert.equal(await bought(), 0);
  });

  it('of a tier for good unlocks the tier whose price was paid', async () => {
    await paid({ id: 'price_life', product_id: 'prod_life' }, { checkout_type: 'one_time', tier_key: 'pro' });
    assert.deepEqual(await grants(), ['lifetime']);
  });

  it('of something else unlocks nothing, is recorded and is reported', async () => {
    await paid({ id: 'price_pack', product_id: 'prod_pack' }, { checkout_type: 'one_time', tier_key: 'pro' });
    await paid({ id: 'price_pro_m', product_id: 'prod_pro' }, { checkout_type: 'one_time', tier_key: 'pro' });
    await paid({ id: 'price_basic_m', product_id: 'prod_basic' }, { checkout_type: 'credits', credits: JSON.stringify(PACK) });
    assert.deepEqual(await grants(), []);
    assert.equal(await bought(), 0);
    assert.equal((await stack.db.select().from(financialTransactions)).length, 3);
    assert.equal(stack.log.filter((l) => l.level === 'error').length, 3);
  });

  const subscription = (product: string, over: Record<string, unknown> = {}) => ({
    id: 'sub_9', customer_id: 'ctm_1', status: 'active',
    current_billing_period: { starts_at: new Date().toISOString(), ends_at: new Date(Date.now() + 30 * DAY * 1000).toISOString() },
    items: [{ quantity: 1, price: { id: 'price_x', product_id: product, billing_cycle: { interval: 'month', frequency: 1 } } }],
    custom_data: { app_id: APP, user_id: USER, tier_key: 'pro' }, created_at: new Date().toISOString(), ...over,
  });
  const created = (object: Record<string, unknown>) => {
    stack.provider.reply = () => object;
    return stack.deliver({ event_id: nextId('evt'), event_type: 'subscription.created', occurred_at: new Date().toISOString(), data: object });
  };

  it('of a subscription to an unknown product unlocks nothing', async () => {
    assert.equal((await created(subscription('prod_elsewhere'))).status, 500);
    assert.equal((await stack.entitlements.get(APP, USER)).tier, 'free');
  });

  it('does not displace the running subscription of another payer', async () => {
    await stack.db.insert(subscriptions).values({ appId: APP, userId: USER, tier: 'pro', status: 'active', providerSubscriptionId: 'sub_1', providerCustomerId: 'ctm_owner' });
    stack.provider.calls.length = 0;
    await created(subscription('prod_basic'));
    const [row] = await stack.db.select().from(subscriptions);
    assert.deepEqual([row.tier, row.providerSubscriptionId, row.providerCustomerId], ['pro', 'sub_1', 'ctm_owner']);
    assert.ok(!stack.provider.calls.some((c) => c.method === 'POST'), 'nothing is cancelled');
    assert.ok(stack.log.some((l) => l.level === 'error'));
  });
});

describe('a Stripe subscription whose product the app no longer lists', NEEDS_DATABASE, () => {
  let stack: TestStack;
  before(async () => { stack = await startTestStack(); });
  after(async () => { await stack.close(); });
  const tier = async () => (await stack.subscriptions.getSubscription(APP, USER)).tier;
  const deliver = async (type: string, metadata?: Record<string, string>) => {
    const sub = stripeSubscription(metadata ? { metadata } : {}, { tier: 'basic' });
    (sub.items as { data: Array<{ price: { product: string } }> }).data[0].price.product = 'prod_replaced';
    stack.provider.reply = () => sub;
    return stack.deliver(stripeEvent(type, sub));
  };

  it('starts the tier the stack sold, and keeps it afterwards', async () => {
    await deliver('customer.subscription.created');
    assert.equal(await tier(), 'basic');
    await deliver('customer.subscription.updated', { app_id: APP, user_id: USER });
    assert.equal(await tier(), 'basic');
  });

  it('starts nothing when nobody knows what was sold', async () => {
    await stack.db.delete(subscriptions);
    assert.equal((await deliver('customer.subscription.created', { app_id: APP, user_id: USER })).status, 500);
    assert.equal(await tier(), 'free');
  });
});
