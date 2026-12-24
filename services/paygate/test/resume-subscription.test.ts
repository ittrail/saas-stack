/**
 * Resuming a paused subscription.
 *
 * The provider voided every invoice that fell due during the pause. A period
 * that was paid for simply goes on; a period whose invoice was voided was
 * never paid for, so resuming starts a new one, charged at that moment.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { creditBalances, subscriptions } from '@saas-stack/db';
import { NEEDS_DATABASE } from './support/database.js';
import { APP, DAY, HttpAnswer, USER, startTestStack, stripeSubscription, type ProviderCall, type TestStack } from './support/stack.js';

const PAUSED = { pause_collection: { behavior: 'void', resumes_at: null } };

describe('resuming a paused subscription', NEEDS_DATABASE, () => {
  let stack: TestStack;
  before(async () => { stack = await startTestStack(); });
  after(async () => { await stack.close(); });
  beforeEach(async () => {
    await stack.db.delete(subscriptions);
    await stack.db.delete(creditBalances);
    await stack.report('customer.subscription.created', stripeSubscription());
    await stack.report('customer.subscription.updated', stripeSubscription(PAUSED));
    stack.provider.calls.length = 0;
  });

  it('inside the period that was paid for goes on without a charge', async () => {
    stack.provider.reply = (call) => (call.method === 'GET'
      ? stripeSubscription({ ...PAUSED, latest_invoice: { id: 'in_paid', status: 'paid' } })
      : stripeSubscription({ latest_invoice: { id: 'in_paid', status: 'paid' } }));
    const sub = await stack.subscriptions.resume(APP, USER, stack.billing);
    assert.equal(sub.status, 'active');
    const posted = stack.provider.calls.filter((c) => c.method === 'POST');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].form.get('pause_collection'), '');
    assert.equal(posted[0].form.get('billing_cycle_anchor'), null);
  });

  it('in a period whose invoice was voided starts a new paid period at that moment', async () => {
    const now = Math.floor(Date.now() / 1000);
    stack.provider.reply = (call) => (call.method === 'GET'
      ? stripeSubscription({ ...PAUSED, latest_invoice: { id: 'in_void', status: 'void' } })
      : stripeSubscription({ latest_invoice: { id: 'in_new', status: 'paid' } }, { start: now, end: now + 30 * DAY }));
    const sub = await stack.subscriptions.resume(APP, USER, stack.billing);
    assert.equal(sub.status, 'active');
    assert.equal(sub.currentPeriodEnd, new Date((now + 30 * DAY) * 1000).toISOString());
    const posted = stack.provider.calls.filter((c) => c.method === 'POST');
    assert.equal(posted.length, 1);
    assert.deepEqual(Object.fromEntries(posted[0].form), {
      pause_collection: '', billing_cycle_anchor: 'now', proration_behavior: 'none', payment_behavior: 'error_if_incomplete', 'expand[0]': 'latest_invoice',
    });
  });

  it('leaves it paused when the payment for the new period is refused', async () => {
    stack.provider.reply = (call) => (call.method === 'GET'
      ? stripeSubscription({ ...PAUSED, latest_invoice: { id: 'in_void', status: 'void' } })
      : new HttpAnswer(402, { error: { message: 'Your card was declined.' } }));
    await assert.rejects(stack.subscriptions.resume(APP, USER, stack.billing), /declined/);
    assert.equal((await stack.subscriptions.getSubscription(APP, USER)).status, 'paused');
  });

  it('pressed twice at once is one resume', async () => {
    const now = Math.floor(Date.now() / 1000);
    stack.provider.reply = (call) => (call.method === 'GET'
      ? stripeSubscription({ ...PAUSED, latest_invoice: { id: 'in_void', status: 'void' } })
      : stripeSubscription({ latest_invoice: { id: 'in_new', status: 'paid' } }, { start: now, end: now + 30 * DAY }));
    await Promise.all([stack.subscriptions.resume(APP, USER, stack.billing), stack.subscriptions.resume(APP, USER, stack.billing)]);
    await stack.subscriptions.resume(APP, USER, stack.billing);
    assert.equal(stack.provider.calls.filter((c) => c.method === 'POST').length, 1);
  });

  it('writes the standing the provider reports, not a clean one', async () => {
    stack.provider.reply = (call) => (call.method === 'GET'
      ? stripeSubscription({ ...PAUSED, latest_invoice: { id: 'in_open', status: 'open' } })
      : stripeSubscription({ status: 'past_due' }));
    assert.equal((await stack.subscriptions.resume(APP, USER, stack.billing)).status, 'past_due');
  });

  it('does not bring back a plan that has ended', async () => {
    for (const row of [
      { tier: 'pro', status: 'cancelled', providerSubscriptionId: 'sub_1' },
      { tier: 'pro', status: 'cancelled', providerSubscriptionId: null },
    ]) {
      await stack.db.update(subscriptions).set(row);
      for (const options of [{}, { byOperator: true }]) {
        await assert.rejects(stack.subscriptions.resume(APP, USER, stack.billing, options), (err: unknown) => (err as { code?: string }).code === 'NOT_PAUSED');
      }
      assert.equal((await stack.entitlements.get(APP, USER)).tier, 'free');
    }
    assert.equal(stack.provider.calls.length, 0);
  });

  it('leaves a granted plan the operator paused to the operator', async () => {
    await stack.db.update(subscriptions).set({ tier: 'pro', status: 'active', providerSubscriptionId: null });
    await assert.rejects(stack.subscriptions.pause(APP, USER, stack.billing), (err: unknown) => (err as { code?: string }).code === 'NO_SUBSCRIPTION_TO_PAUSE');
    assert.equal((await stack.subscriptions.pause(APP, USER, stack.billing, { byOperator: true })).status, 'paused');
    assert.equal((await stack.entitlements.get(APP, USER)).tier, 'free');
    await assert.rejects(stack.subscriptions.resume(APP, USER, stack.billing), (err: unknown) => (err as { code?: string }).code === 'NOT_PAUSED');
    assert.equal((await stack.subscriptions.resume(APP, USER, stack.billing, { byOperator: true })).status, 'active');
    assert.equal((await stack.entitlements.get(APP, USER)).tier, 'pro');
  });

  const newInvoice = (status: string, payments: unknown[]) => (call: ProviderCall) => {
    if (call.path === '/invoice_payments') {
      assert.equal(call.query.get('invoice'), 'in_new');
      return { object: 'list', data: payments };
    }
    if (call.method === 'GET') return stripeSubscription({ ...PAUSED, latest_invoice: { id: 'in_void', status: 'void' } });
    return stripeSubscription(call.form.get('pause_collection[behavior]') === 'void' ? PAUSED : { latest_invoice: { id: 'in_new', status } });
  };
  const payment = (status: string) => ({ id: 'inpay_1', status: 'open', payment: { type: 'payment_intent', payment_intent: { id: 'pi_1', status } } });

  it('goes on while the bank is still collecting the payment for the new period', async () => {
    stack.provider.reply = newInvoice('open', [payment('processing')]);
    assert.equal((await stack.subscriptions.resume(APP, USER, stack.billing)).status, 'active');
    assert.ok(!stack.provider.calls.some((c) => c.form.get('pause_collection[behavior]')), 'it is not paused again');
  });

  it('pauses it again when nobody is paying the invoice of the new period', async () => {
    for (const payments of [[], [payment('requires_payment_method')], [payment('requires_action')]]) {
      stack.provider.reply = newInvoice('open', payments);
      await assert.rejects(stack.subscriptions.resume(APP, USER, stack.billing), /not paid/);
      assert.equal(stack.provider.calls.at(-1)?.form.get('pause_collection[behavior]'), 'void');
      assert.equal((await stack.subscriptions.getSubscription(APP, USER)).status, 'paused');
    }
  });

  it('pauses it again when the provider resumed it without a paid invoice for the new period', async () => {
    stack.provider.reply = (call) => (call.method === 'GET'
      ? stripeSubscription({ ...PAUSED, latest_invoice: { id: 'in_void', status: 'void' } })
      : call.form.get('pause_collection[behavior]') === 'void'
        ? stripeSubscription(PAUSED)
        : stripeSubscription({ latest_invoice: { id: 'in_void', status: 'void' } }));
    await assert.rejects(stack.subscriptions.resume(APP, USER, stack.billing), /not paid|no paid/i);
    assert.equal(stack.provider.calls.at(-1)?.form.get('pause_collection[behavior]'), 'void');
    assert.equal((await stack.subscriptions.getSubscription(APP, USER)).status, 'paused');
  });
});
