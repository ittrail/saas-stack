/**
 * The date a German annual subscription ends after one month's notice belongs
 * to that subscription, and the refund it causes to the term it ended.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { subscriptions, webhookEvents } from '@saas-stack/db';
import { NEEDS_DATABASE, migrations } from './support/database.js';
import { DAY, HttpAnswer, startTestStack, stripeEvent, stripeSubscription, type TestStack } from './support/stack.js';

describe('the refund after a one-month notice', NEEDS_DATABASE, () => {
  let stack: TestStack;
  before(async () => { stack = await startTestStack(); });
  after(async () => { await stack.close(); });

  const days = (n: number) => new Date(Date.now() + n * DAY * 1000);
  const refunds = () => stack.provider.calls.filter((c) => c.method === 'POST' && c.path === '/refunds');
  const row = async () => (await stack.db.select().from(subscriptions))[0];
  let current: Record<string, unknown>;
  const holds = (over: Record<string, unknown> = {}, id = 'sub_1') => {
    current = stripeSubscription({ id, ...over }, { interval: 'year', start: days(-100).getTime() / 1000 | 0, end: days(265).getTime() / 1000 | 0 });
  };
  const deliver = (type: string) => stack.deliver(stripeEvent(type, current));

  beforeEach(async () => {
    await stack.db.delete(subscriptions);
    await stack.db.delete(webhookEvents);
    stack.provider.calls.length = 0;
    stack.licences.withdrawn.length = 0;
    stack.provider.reply = (call) => {
      if (call.path === '/refunds') return { id: 're_1' };
      if (call.query.get('expand[]') === 'latest_invoice.payments') return { latest_invoice: { id: 'in_1', amount_paid: 10_000, currency: 'eur', payments: { data: [{ payment: { payment_intent: 'pi_1' } }] } } };
      return current;
    };
    holds();
    await deliver('customer.subscription.created');
  });

  it('is made once, for the rest of the term, when the subscription ends', async () => {
    await stack.db.update(subscriptions).set({ deNoticeEnd: days(0), cancelAtPeriodEnd: true });
    holds({ cancel_at: days(0).getTime() / 1000 | 0 });
    await deliver('customer.subscription.updated');
    assert.ok((await row()).deNoticeEnd, 'the notice stands while its cancellation does');
    holds({ status: 'canceled' });
    await deliver('customer.subscription.deleted');
    assert.equal(refunds().length, 1);
    assert.equal(refunds()[0].form.get('amount'), '7260');
    assert.ok(refunds()[0].headers['Idempotency-Key']);
    assert.equal(stack.licences.withdrawn.length, 1, 'the licence of the refunded term ends with it');
    assert.equal((await row()).deNoticeEnd, null);
  });

  it('is not made for a later subscription', async () => {
    await stack.db.update(subscriptions).set({ deNoticeEnd: days(20), cancelAtPeriodEnd: true });
    holds({}, 'sub_2');
    await deliver('customer.subscription.created');
    assert.equal((await row()).deNoticeEnd, null);
    holds({ status: 'canceled' }, 'sub_2');
    await deliver('customer.subscription.deleted');
    assert.equal(refunds().length, 0);
  });

  it('is not made once the cancellation has been taken back', async () => {
    await stack.db.update(subscriptions).set({ deNoticeEnd: days(20), cancelAtPeriodEnd: true });
    await deliver('customer.subscription.updated');
    holds({ status: 'canceled' });
    await deliver('customer.subscription.deleted');
    assert.equal(refunds().length, 0);
  });

  it('is not made for a date outside the term', async () => {
    await stack.db.update(subscriptions).set({ deNoticeEnd: days(-200), cancelAtPeriodEnd: true });
    holds({ status: 'canceled' });
    await deliver('customer.subscription.deleted');
    assert.equal(refunds().length, 0);
  });

  it('is asked for with the same key again, so that it is made once', async () => {
    const key = async () => {
      stack.provider.calls.length = 0;
      await stack.billing.refundUnusedTerm!('sub_1', 0.5, 'test').catch(() => undefined);
      return refunds()[0].headers['Idempotency-Key'];
    };
    const first = await key();
    stack.provider.reply = ((reply) => (call) => (call.path === '/refunds' ? new HttpAnswer(500) : reply(call)))(stack.provider.reply);
    assert.equal(await key(), first);
  });

  it('forgets the dates earlier versions left behind', async () => {
    await stack.db.update(subscriptions).set({ deNoticeEnd: days(20), cancelAtPeriodEnd: false });
    await stack.database.sql.unsafe(migrations().find((m) => m.name.startsWith('007'))!.sql);
    assert.equal((await row()).deNoticeEnd, null);
  });
});
