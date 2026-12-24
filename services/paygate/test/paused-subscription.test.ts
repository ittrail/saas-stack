/**
 * A paused subscription, from the provider's event to the entitlement.
 *
 * Stripe pauses the COLLECTION: the subscription keeps `status: active` and
 * its periods go on while every invoice is voided. PayGate reads that as what
 * it is for the customer: a plan nobody is paying for. The widget says the
 * same before the customer confirms: "Your plan's features stop with it."
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { creditBalances, subscriptions } from '@saas-stack/db';
import { resolveEntitlement } from '../src/services/entitlement-service.js';
import type { SubscriptionRecord } from '../src/services/subscription-service.js';
import { NEEDS_DATABASE } from './support/database.js';
import { APP, DAY, USER, invoiceLine, startTestStack, stripeEvent, stripeInvoice, stripeSubscription, type TestStack } from './support/stack.js';

const PAUSED = { pause_collection: { behavior: 'void', resumes_at: null } };

describe('a paused subscription', NEEDS_DATABASE, () => {
  let stack: TestStack;
  before(async () => { stack = await startTestStack(); });
  after(async () => { await stack.close(); });
  beforeEach(async () => {
    await stack.db.delete(subscriptions);
    await stack.db.delete(creditBalances);
    stack.provider.calls.length = 0;
    stack.licences.issued.length = 0;
    await stack.report('customer.subscription.created', stripeSubscription());
  });

  it('is paused after the provider reports the change it caused, and stays paused through later updates', async () => {
    stack.provider.reply = () => stripeSubscription(PAUSED);
    assert.equal((await stack.subscriptions.pause(APP, USER, stack.billing)).status, 'paused');
    // Stripe names what changed beside the object, not inside it.
    await stack.report('customer.subscription.updated', stripeSubscription(PAUSED), { previous_attributes: { pause_collection: null } });
    assert.equal((await stack.subscriptions.getSubscription(APP, USER)).status, 'paused');
    // The next billing period begins while it is paused.
    const start = Math.floor(Date.now() / 1000);
    await stack.report('customer.subscription.updated', stripeSubscription(PAUSED, { start, end: start + 30 * DAY }), { previous_attributes: { items: {} } });
    assert.equal((await stack.subscriptions.getSubscription(APP, USER)).status, 'paused');
  });

  it('gives no paid tier and no licence, and gives both back when it is resumed', async () => {
    stack.licences.issued.length = 0;
    await stack.report('customer.subscription.updated', stripeSubscription(PAUSED));
    const paused = await stack.entitlements.get(APP, USER);
    assert.deepEqual([paused.tier, paused.source], ['free', null]);
    assert.deepEqual(paused.sources.map((s) => [s.source, s.tier, s.status]), [['stripe', 'basic', 'paused']], 'the plan page still finds it');
    assert.equal(stack.licences.issued.length, 0);

    await stack.report('customer.subscription.updated', stripeSubscription());
    const resumed = await stack.entitlements.get(APP, USER);
    assert.deepEqual([resumed.tier, resumed.source, resumed.status], ['basic', 'stripe', 'active']);
    assert.equal(stack.licences.issued.length, 1);
  });

  it('keeps the charge of a renewal out of the row of a paused plan', async () => {
    // An invoice from before the pause is still collected by the provider.
    await stack.report('customer.subscription.updated', stripeSubscription(PAUSED));
    const start = Math.floor(Date.now() / 1000) - 10 * DAY;
    stack.licences.issued.length = 0;
    await stack.deliver(stripeEvent('invoice.payment_succeeded', stripeInvoice({}, [invoiceLine({ start, end: start + 30 * DAY })])));
    assert.equal((await stack.subscriptions.getSubscription(APP, USER)).status, 'paused');
    assert.equal(stack.licences.issued.length, 0);
  });
});

describe('a pause the provider makes at the end of the paid period', NEEDS_DATABASE, () => {
  it('leaves the plan in place until then', async () => {
    const stack = await startTestStack('paddle');
    try {
      const start = new Date(Date.now() - 10 * DAY * 1000).toISOString();
      const end = new Date(Date.now() + 20 * DAY * 1000).toISOString();
      const paddleSubscription = {
        id: 'sub_p', customer_id: 'ctm_1', status: 'active', created_at: start,
        current_billing_period: { starts_at: start, ends_at: end }, billing_cycle: { interval: 'month' },
        items: [{ quantity: 1, price: { id: 'price_basic_m', product_id: 'prod_basic' } }],
        custom_data: { app_id: APP, user_id: USER },
      };
      stack.provider.reply = () => paddleSubscription;
      await stack.deliver({ event_id: 'evt_p1', event_type: 'subscription.created', occurred_at: start, data: paddleSubscription });
      stack.provider.reply = () => ({ ...paddleSubscription, scheduled_change: { action: 'pause', effective_at: end } });
      assert.equal((await stack.subscriptions.pause(APP, USER, stack.billing)).status, 'active');
      assert.equal((await stack.entitlements.get(APP, USER)).tier, 'basic');

      const paused = { ...paddleSubscription, status: 'paused', current_billing_period: null };
      stack.provider.reply = () => paused;
      await stack.deliver({ event_id: 'evt_p2', event_type: 'subscription.paused', occurred_at: end, data: paused });
      assert.equal((await stack.entitlements.get(APP, USER)).tier, 'free');
    } finally {
      await stack.close();
    }
  });
});

describe('only a subscription in good standing gives its tier', () => {
  const tiers = new Map([
    ['free', { configData: { sortOrder: 0 }, displayName: null }],
    ['basic', { configData: { sortOrder: 1 }, displayName: null }],
    ['pro', { configData: { sortOrder: 2 }, displayName: null }],
  ]);
  const row = (status: string): SubscriptionRecord => ({
    id: 'row', appId: APP, userId: USER, tier: 'pro', status, billingCycle: 'monthly', currentPeriodStart: null, currentPeriodEnd: null,
    cancelAtPeriodEnd: false, providerSubscriptionId: 'sub_1', providerCustomerId: 'cus_1', createdAt: '', updatedAt: '', cancelledAt: null,
    detachedProviderSubscriptionId: null, deNoticeEnd: null,
  });
  const resolve = (status: string, grants: Parameters<typeof resolveEntitlement>[0]['grants'] = []) =>
    resolveEntitlement({ sub: row(status), tiers, defaultTier: 'free', grants, everPaid: true, planUrl: null });

  it('active, trialing and past due do; paused, unpaid and never paid do not', () => {
    assert.deepEqual(['active', 'trialing', 'past_due'].map((s) => resolve(s).tier), ['pro', 'pro', 'pro']);
    assert.deepEqual(['paused', 'unpaid', 'incomplete'].map((s) => resolve(s).tier), ['free', 'free', 'free']);
    assert.equal(resolve('paused').sources[0].status, 'paused');
  });

  it('a purchase the customer holds beside a paused subscription counts, though its tier is lower', () => {
    const grant = { source: 'one_time', tier: 'basic', kind: 'lifetime', status: 'active', expiresAt: null, productId: null, ownership: null, autoRenew: null, billingCycle: null };
    const e = resolve('paused', [grant]);
    assert.deepEqual([e.tier, e.source, e.lifetime], ['basic', 'one_time', true]);
  });
});
