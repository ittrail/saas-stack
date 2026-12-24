/**
 * The credits of a plan are settled like its price: a billing period brings
 * them once, and a plan changed in the middle of it brings the difference for
 * what is left.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { creditBalances, creditTransactions, financialTransactions, subscriptions, webhookEvents } from '@saas-stack/db';
import { NEEDS_DATABASE } from './support/database.js';
import { APP, DAY, USER, invoiceLine, startTestStack, stripeEvent, stripeInvoice, stripeSubscription, type TestStack } from './support/stack.js';

// basic: 50 at the start, 100 a month (cap 200), 1200 a year.
// pro: 50 at the start, 300 a month (cap 600), 3600 a year.
describe('the credits of a plan', NEEDS_DATABASE, () => {
  let stack: TestStack;
  const now = () => Math.floor(Date.now() / 1000);
  let start: number;
  let end: number;
  let current: Record<string, unknown>;

  before(async () => { stack = await startTestStack(); });
  after(async () => { await stack.close(); });
  beforeEach(async () => {
    for (const table of [subscriptions, webhookEvents, creditBalances, creditTransactions]) await stack.db.delete(table);
    stack.provider.reply = () => current;
    start = now() - 15 * DAY;
    end = now() + 15 * DAY;
    await buy('basic');
  });

  const tierCredits = async () => (await stack.credits.getBalance(APP, USER, 'render')).creditTypes[0].tierBalance;
  const holds = (tier: string, over: Record<string, unknown> = {}, interval = 'month') => { current = stripeSubscription(over, { tier, start, end, interval }); };
  const updated = () => stack.deliver(stripeEvent('customer.subscription.updated', current));
  const invoice = (tier: string, reason: string, lines = [invoiceLine({ start, end, tier })]) =>
    stack.deliver(stripeEvent('invoice.payment_succeeded', stripeInvoice({ billing_reason: reason }, lines)));
  /** What Stripe sends for a change inside a period: prorations only, and the update. */
  const change = async (tier: string) => {
    holds(tier);
    await updated();
    await invoice(tier, 'subscription_update', [
      invoiceLine({ start: now(), end, tier: tier === 'pro' ? 'basic' : 'pro', amount: -500, proration: true }),
      invoiceLine({ start: now(), end, tier, amount: 1500, proration: true }),
    ]);
  };
  const buy = async (tier: string) => {
    holds(tier);
    await invoice(tier, 'subscription_create');
    await stack.deliver(stripeEvent('customer.subscription.created', current));
  };
  const spendAll = async () => stack.credits.deductCredits(APP, USER, 'render', await tierCredits(), 'work');

  it('come with the first period, whichever event arrives first', async () => {
    assert.equal(await tierCredits(), 150);
    for (const table of [subscriptions, creditBalances, creditTransactions]) await stack.db.delete(table);
    await stack.deliver(stripeEvent('customer.subscription.created', current));
    await invoice('basic', 'subscription_create');
    assert.equal(await tierCredits(), 150);
  });

  it('come once for a period, however often it is reported', async () => {
    await invoice('basic', 'subscription_cycle');
    await updated();
    assert.equal(await tierCredits(), 150);
  });

  it('come again with the next period, when it has been paid', async () => {
    start = end; end = start + 30 * DAY;
    holds('basic');
    await updated();
    assert.equal(await tierCredits(), 150, 'the period has begun but is not paid');
    await invoice('basic', 'subscription_cycle');
    assert.equal(await tierCredits(), 200, 'and are capped');
  });

  it('are not brought by an invoice for something else on the subscription', async () => {
    await spendAll();
    const issued = stack.licences.issued.length;
    const at = now();
    await invoice('basic', 'manual', [{ ...invoiceLine({ start: at, end: at }), parent: { type: 'invoice_item_details', invoice_item_details: { proration: false, subscription: 'sub_1' } } }]);
    assert.equal(await tierCredits(), 0);
    for (const licence of stack.licences.issued.slice(issued)) {
      assert.equal(licence.currentPeriodEnd?.getTime(), end * 1000, 'a licence still runs to the end of the period');
    }
  });

  it('and its payment are counted once when the payment is reported twice at the same moment', async () => {
    const event = stripeEvent('invoice.payment_succeeded', stripeInvoice({ billing_reason: 'subscription_cycle' }, [invoiceLine({ start, end })]));
    await stack.db.insert(webhookEvents).values({ appId: APP, provider: 'stripe', eventType: 'payment.succeeded', providerEventId: event.id as string, payload: {}, status: 'failed' });
    const booked = async () => (await stack.db.select().from(financialTransactions)).length;
    const before = await booked();
    await Promise.all([stack.deliver(event), stack.deliver(event)]);
    assert.equal(await booked(), before + 1);
  });

  it('grow by the difference for the days left when the plan is raised', async () => {
    await change('pro');
    // Half the period is left: 150 of pro's 300, less 50 of basic's 100, and pro's 50 at the start.
    const credits = await tierCredits();
    assert.ok(credits >= 299 && credits <= 300, String(credits));
  });

  it('are not brought again by going back and forth', async () => {
    await change('pro');
    await spendAll();
    for (let i = 0; i < 5; i += 1) {
      await change('basic');
      await change('pro');
    }
    assert.ok((await tierCredits()) <= 1, String(await tierCredits()));
  });

  it('are not brought again by going back and forth between month and year', async () => {
    const year = async () => {
      start = now(); end = start + 365 * DAY;
      holds('basic', {}, 'year');
      await updated();
      await invoice('basic', 'subscription_update', [invoiceLine({ start, end, tier: 'basic', interval: 'year' }), invoiceLine({ start, end: start + 15 * DAY, proration: true, amount: -500 })]);
    };
    const month = async () => {
      start = now(); end = start + 30 * DAY;
      holds('basic');
      await updated();
      await invoice('basic', 'subscription_update', [invoiceLine({ start, end, tier: 'basic' }), invoiceLine({ start, end: start + 365 * DAY, proration: true, amount: -9900 })]);
    };
    await year();
    const first = await tierCredits();
    assert.ok(first >= 1150 && first <= 1200, String(first));
    await spendAll();
    for (let i = 0; i < 3; i += 1) { start += 1; await month(); start += 1; await year(); }
    assert.ok((await tierCredits()) <= 10, String(await tierCredits()));
  });

  it('that were given back with a cheaper plan are missing from the next period only as far as they were spent', async () => {
    await change('pro');
    await spendAll();
    await change('basic');
    assert.equal(await tierCredits(), 0);
    start = end; end = start + 30 * DAY;
    holds('basic');
    await invoice('basic', 'subscription_cycle');
    const next = await tierCredits();
    assert.ok(next >= 0 && next <= 2, `100 of the new period less the 100 owed: ${next}`);
    start = end; end = start + 30 * DAY;
    holds('basic');
    await invoice('basic', 'subscription_cycle');
    assert.ok((await tierCredits()) >= 100, 'and then come in full again');
  });

  it('are not raised by a plan that is not paid for', async () => {
    holds('pro', { status: 'past_due' });
    await updated();
    assert.equal(await tierCredits(), 150);
  });

  it('are counted right when two reports arrive at once', async () => {
    start = end; end = start + 30 * DAY;
    holds('basic');
    await spendAll();
    await Promise.all([invoice('basic', 'subscription_cycle'), invoice('basic', 'subscription_cycle')]);
    assert.equal(await tierCredits(), 100);
  });
});
