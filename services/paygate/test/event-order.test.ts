/**
 * Providers do not promise to deliver events in the order they happened, so
 * what an event says is the state of the subscription NOW, not when the event
 * was made.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { subscriptions, webhookEvents } from '@saas-stack/db';
import { NEEDS_DATABASE } from './support/database.js';
import { APP, DAY, HttpAnswer, USER, startTestStack, stripeEvent, stripeInvoice, invoiceLine, stripeSubscription, type TestStack } from './support/stack.js';

describe('subscription events out of order', NEEDS_DATABASE, () => {
  let stack: TestStack;
  before(async () => { stack = await startTestStack(); });
  after(async () => { await stack.close(); });
  beforeEach(async () => {
    await stack.db.delete(subscriptions);
    await stack.db.delete(webhookEvents);
    stack.provider.reply = () => stripeSubscription();
    await stack.deliver(stripeEvent('customer.subscription.created', stripeSubscription()));
    stack.mails.length = 0;
    stack.licences.issued.length = 0;
  });
  const row = async () => stack.subscriptions.getSubscription(APP, USER);
  const over = () => stripeSubscription({ status: 'canceled' });

  it('an older update after the end leaves the subscription ended', async () => {
    stack.provider.reply = over;
    await stack.deliver(stripeEvent('customer.subscription.deleted', over()));
    await stack.deliver(stripeEvent('customer.subscription.updated', stripeSubscription()));
    assert.deepEqual([(await row()).tier, (await row()).status], ['free', 'cancelled']);
    assert.equal(stack.licences.issued.length, 0);
    assert.equal(stack.mails.filter((m) => m.key === 'subscription.ended').length, 1, 'and is announced once');
  });

  it('the end is taken from an update that arrives before it', async () => {
    stack.provider.reply = over;
    await stack.deliver(stripeEvent('customer.subscription.updated', stripeSubscription()));
    assert.deepEqual([(await row()).tier, (await row()).status], ['free', 'cancelled']);
  });

  it('holds when the provider no longer knows the subscription', async () => {
    stack.provider.reply = () => new HttpAnswer(404, { error: { code: 'resource_missing' } });
    await stack.deliver(stripeEvent('customer.subscription.deleted', over()));
    await stack.deliver(stripeEvent('customer.subscription.updated', stripeSubscription()));
    await stack.deliver(stripeEvent('customer.subscription.created', stripeSubscription()));
    assert.deepEqual([(await row()).tier, (await row()).status], ['free', 'cancelled']);
  });

  it('the plan is the one held now, whichever change is reported last', async () => {
    stack.provider.reply = () => stripeSubscription({}, { tier: 'pro' });
    await stack.deliver(stripeEvent('customer.subscription.updated', stripeSubscription({}, { tier: 'pro' })));
    await stack.deliver(stripeEvent('customer.subscription.updated', stripeSubscription({}, { tier: 'basic' })));
    assert.equal((await row()).tier, 'pro');
  });

  it('waits for the provider when it cannot be read', async () => {
    stack.provider.reply = () => new HttpAnswer(503);
    const event = stripeEvent('customer.subscription.updated', stripeSubscription({}, { tier: 'pro' }));
    assert.equal((await stack.deliver(event)).status, 500);
    assert.equal((await row()).tier, 'basic');
    stack.provider.reply = () => stripeSubscription({}, { tier: 'pro' });
    assert.equal((await stack.deliver(event)).status, 200);
    assert.equal((await row()).tier, 'pro');
  });

  it('a late invoice moves neither the plan nor the period back', async () => {
    const now = Math.floor(Date.now() / 1000);
    const later = () => stripeSubscription({}, { tier: 'pro', start: now, end: now + 30 * DAY });
    stack.provider.reply = later;
    await stack.deliver(stripeEvent('customer.subscription.updated', later()));
    await stack.db.update(subscriptions).set({ cancelAtPeriodEnd: true });
    await stack.deliver(stripeEvent('invoice.payment_succeeded', stripeInvoice({}, [invoiceLine({ start: now - 40 * DAY, end: now - 10 * DAY })])));
    const sub = await row();
    assert.equal(sub.tier, 'pro');
    assert.equal(new Date(sub.currentPeriodEnd!).getTime(), (now + 30 * DAY) * 1000);
    assert.equal(sub.cancelAtPeriodEnd, true);
  });

  it('a paid invoice of a subscription the customer was taken off leaves their row alone', async () => {
    await stack.db.update(subscriptions).set({ tier: 'free', providerSubscriptionId: null, detachedProviderSubscriptionId: 'sub_1', cancelledAt: new Date() });
    await stack.deliver(stripeEvent('invoice.payment_succeeded', stripeInvoice()));
    assert.equal((await row()).providerSubscriptionId, null);
  });

  it('a customer who comes back starts anew, invoice first', async () => {
    stack.provider.reply = over;
    await stack.deliver(stripeEvent('customer.subscription.deleted', over()));
    const second = stripeSubscription({ id: 'sub_2' }, { tier: 'pro' });
    const invoice = stripeInvoice({ billing_reason: 'subscription_create' }, [invoiceLine({ start: Math.floor(Date.now() / 1000), end: Math.floor(Date.now() / 1000) + 30 * DAY, tier: 'pro' })]);
    (invoice.parent as { subscription_details: { subscription: string } }).subscription_details.subscription = 'sub_2';
    stack.provider.reply = () => second;
    await stack.deliver(stripeEvent('invoice.payment_succeeded', invoice));
    assert.equal((await row()).providerSubscriptionId, 'sub_2');
    await stack.deliver(stripeEvent('customer.subscription.created', second));
    assert.deepEqual([(await row()).tier, (await row()).status, (await row()).providerSubscriptionId], ['pro', 'active', 'sub_2']);
  });

  it('two events at once are handled one after the other', async () => {
    let running = 0;
    let most = 0;
    stack.provider.reply = async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      running -= 1;
      return stripeSubscription({}, { tier: 'pro' });
    };
    await Promise.all([1, 2, 3].map(() => stack.deliver(stripeEvent('customer.subscription.updated', stripeSubscription()))));
    assert.equal(most, 1);
    assert.equal((await row()).tier, 'pro');
  });
});
