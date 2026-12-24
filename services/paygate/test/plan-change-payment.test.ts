/**
 * A plan change that costs money is made when the money has been taken.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { NEEDS_DATABASE } from './support/database.js';
import { APP, HttpAnswer, USER, startTestStack, stripeSubscription, type TestStack } from './support/stack.js';

describe('the payment for a plan change', NEEDS_DATABASE, () => {
  let stack: TestStack;
  before(async () => {
    stack = await startTestStack();
    await stack.report('customer.subscription.created', stripeSubscription());
  });
  after(async () => { await stack.close(); });

  const change = async () => stack.subscriptions.change(APP, USER, 'pro', 'monthly', 'prorated_immediately', stack.billing, await stack.tierRows());

  it('is asked for as a condition of the change', async () => {
    stack.provider.calls.length = 0;
    stack.provider.reply = (call) => (call.method === 'POST'
      ? new HttpAnswer(402, { error: { code: 'card_declined', message: 'Your card was declined.' } })
      : stripeSubscription());
    await assert.rejects(change(), (err: unknown) => {
      const e = err as { statusCode?: number; message: string };
      return e.statusCode === 402 && /Your card was declined\.$/.test(e.message);
    });
    const post = stack.provider.calls.find((c) => c.method === 'POST')!;
    assert.equal(post.form.get('payment_behavior'), 'error_if_incomplete');
    const sub = await stack.subscriptions.getSubscription(APP, USER);
    assert.deepEqual([sub.tier, sub.status], ['basic', 'active'], 'a refused payment changes nothing');
  });

  it('once taken moves the customer', async () => {
    stack.provider.reply = () => stripeSubscription({}, { tier: 'pro' });
    const sub = await change();
    assert.deepEqual([sub.tier, sub.status], ['pro', 'active']);
  });
});
