/**
 * A licence is verified offline until the date signed into it, so a term a
 * licence was issued for is not refunded by a purchase that ends it.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { entitlementGrants, subscriptions, webhookEvents } from '@saas-stack/db';
import { NEEDS_DATABASE } from './support/database.js';
import { APP, DAY, USER, nextId, startTestStack, stripeEvent, stripeSubscription, type TestStack } from './support/stack.js';

describe('buying a tier once while a licensed subscription runs', NEEDS_DATABASE, () => {
  let stack: TestStack;
  before(async () => { stack = await startTestStack(); });
  after(async () => { await stack.close(); });
  beforeEach(async () => {
    for (const table of [subscriptions, webhookEvents, entitlementGrants]) await stack.db.delete(table);
    stack.provider.calls.length = 0;
    stack.licences.withdrawn.length = 0;
    stack.mails.length = 0;
    stack.provider.reply = (call) => {
      if (call.path === '/refunds') return { id: 're_1' };
      if (call.query.get('expand[]') === 'latest_invoice.payments') return { latest_invoice: { id: 'in_1', amount_paid: 10_000, currency: 'eur', payments: { data: [{ payment: { payment_intent: 'pi_1' } }] } } };
      return stripeSubscription();
    };
    await stack.deliver(stripeEvent('customer.subscription.created', stripeSubscription()));
  });
  const buyOnce = () => stack.deliver(stripeEvent('checkout.session.completed', {
    id: nextId('cs'), object: 'checkout.session', mode: 'payment', payment_status: 'paid', invoice: nextId('in'), customer: 'cus_1', amount_total: 14900, currency: 'eur',
    metadata: { app_id: APP, user_id: USER, checkout_type: 'one_time', tier_key: 'lifetime' },
  }));
  const refunds = () => stack.provider.calls.filter((c) => c.path === '/refunds').length;

  it('ends the subscription and its licence, and refunds nothing', async () => {
    const until = new Date(Date.now() + 30 * DAY * 1000).toISOString();
    stack.licences.current = { plan: 'basic', expiresAt: until, graceUntil: until };
    await buyOnce();
    assert.ok(stack.provider.calls.some((c) => c.method === 'DELETE'), 'the subscription is ended');
    assert.equal(refunds(), 0);
    assert.equal(stack.licences.withdrawn.length, 1);
    assert.equal((await stack.entitlements.get(APP, USER)).tier, 'lifetime');
  });

  it('refunds the rest of the term when no licence is out', async () => {
    await buyOnce();
    assert.equal(refunds(), 1);
  });
});
