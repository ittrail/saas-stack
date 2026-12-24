/**
 * Money that went back takes with it what it paid for: whose payment it was
 * is found from what the provider really sends, on the shared webhook URL.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { creditTransactions, entitlementGrants, financialTransactions, subscriptions, webhookEvents } from '@saas-stack/db';
import { NEEDS_DATABASE } from './support/database.js';
import { APP, HttpAnswer, USER, nextId, startTestStack, stripeEvent, stripeInvoice, stripeSubscription, type Reply, type TestStack } from './support/stack.js';

const OTHER_USER = '00000000-0000-4000-8000-000000000002';

async function clean(stack: TestStack) {
  for (const table of [subscriptions, webhookEvents, financialTransactions, creditTransactions, entitlementGrants]) await stack.db.delete(table);
  stack.provider.calls.length = 0;
  stack.licences.withdrawn.length = 0;
  stack.log.length = 0;
}

describe('a Stripe payment that came back', NEEDS_DATABASE, () => {
  let stack: TestStack;
  before(async () => { stack = await startTestStack('stripe'); });
  after(async () => { await stack.close(); });
  beforeEach(async () => {
    await clean(stack);
    stack.provider.reply = stripe;
    await stack.deliver(stripeEvent('customer.subscription.created', stripeSubscription()));
  });

  // A charge as the API has sent it since 2025-03-31.basil: no `invoice`.
  const charge = { id: 'ch_1', object: 'charge', amount: 1000, amount_refunded: 1000, refunded: true, currency: 'eur', customer: 'cus_1', payment_intent: 'pi_1', metadata: {} };
  const stripe: Reply = (call) => {
    if (call.path === '/invoice_payments') {
      assert.equal(call.query.get('payment[type]'), 'payment_intent');
      return { object: 'list', data: call.query.get('payment[payment_intent]') === 'pi_1' ? [{ id: 'inpay_1', object: 'invoice_payment', invoice: 'in_1', status: 'paid' }] : [] };
    }
    if (call.path === '/invoices/in_1') return stripeInvoice({ id: 'in_1' });
    if (call.path === '/charges/ch_1') return charge;
    return stripeSubscription(call.method === 'DELETE' ? { status: 'canceled' } : {});
  };
  const row = async () => stack.subscriptions.getSubscription(APP, USER);

  it('ends the plan and withdraws the licence when the subscription charge is refunded in full', async () => {
    const answer = await stack.deliver(stripeEvent('charge.refunded', charge));
    assert.equal(answer.status, 200);
    assert.deepEqual([(await row()).tier, (await row()).status], ['free', 'cancelled']);
    assert.equal(stack.licences.withdrawn.length, 1);
    assert.ok(stack.provider.calls.some((c) => c.method === 'DELETE' && c.path === '/subscriptions/sub_1'), 'it is ended at Stripe too');
    const [money] = await stack.db.select().from(financialTransactions);
    assert.deepEqual([money.type, money.userId, money.providerReference], ['refund', USER, 'in_1']);
  });

  it('does the same when the bank takes the money back', async () => {
    await stack.deliver(stripeEvent('charge.dispute.created', { id: 'dp_1', object: 'dispute', charge: 'ch_1', amount: 1000, currency: 'eur', status: 'needs_response' }));
    assert.equal((await row()).tier, 'free');
    assert.equal(stack.licences.withdrawn.length, 1);
  });

  it('is asked for again when Stripe could not be read', async () => {
    stack.provider.reply = (call) => (call.path === '/invoice_payments' ? new HttpAnswer(500) : stripe(call));
    const event = stripeEvent('charge.refunded', charge);
    assert.ok((await stack.deliver(event)).status >= 500);
    assert.equal((await row()).tier, 'basic');
    stack.provider.reply = stripe;
    assert.equal((await stack.deliver(event)).status, 200);
    assert.equal((await row()).tier, 'free');
  });

  it('is kept and reported when nobody here made the payment', async () => {
    const stranger = { ...charge, id: 'ch_2', payment_intent: 'pi_2', customer: 'cus_unknown' };
    const event = stripeEvent('charge.refunded', stranger);
    assert.equal((await stack.deliver(event)).status, 200);
    const [stored] = (await stack.db.select().from(webhookEvents)).filter((e) => e.providerEventId === event.id);
    assert.equal(stored?.status, 'failed');
    assert.ok(stack.log.some((l) => l.level === 'error' && /belongs to nobody/.test(l.message)));
    assert.equal((await row()).tier, 'basic');
  });

  it('ends no plan when it is not known to have paid for one', async () => {
    await stack.deliver(stripeEvent('charge.refunded', { ...charge, id: 'ch_3', payment_intent: 'pi_3' }));
    assert.equal((await row()).tier, 'basic');
    assert.equal((await stack.db.select().from(financialTransactions)).length, 1, 'the money is recorded');
    assert.ok(stack.log.some((l) => l.level === 'error'));
  });

  it('leaves the plan of a customer who is no longer on that subscription', async () => {
    await stack.db.update(subscriptions).set({ tier: 'pro', providerSubscriptionId: null, detachedProviderSubscriptionId: 'sub_1', cancelledAt: new Date() });
    await stack.deliver(stripeEvent('charge.refunded', charge));
    assert.deepEqual([(await row()).tier, (await row()).status], ['pro', 'active']);
  });

  it('leaves a plan that was granted after the subscription had ended', async () => {
    const grant = async () => stack.subscriptions.change(APP, USER, 'gift', 'monthly', 'none', stack.billing,
      [{ configKey: 'gift', configData: {}, providerPriceIds: null }], { allowPriceless: true });
    const late: Array<[string, () => Promise<unknown>]> = [
      ['its end is reported', () => stack.deliver(stripeEvent('customer.subscription.deleted', stripeSubscription({ status: 'canceled' })))],
      ['an update is reported', () => stack.deliver(stripeEvent('customer.subscription.updated', stripeSubscription()))],
      ['an old invoice is refunded', () => stack.deliver(stripeEvent('charge.refunded', charge))],
    ];
    for (const [name, happens] of late) {
      await clean(stack);
      await stack.deliver(stripeEvent('customer.subscription.created', stripeSubscription()));
      await stack.db.update(subscriptions).set({ status: 'cancelled' });
      await grant();
      await happens();
      assert.deepEqual([(await row()).tier, (await row()).status], ['gift', 'active'], name);

      await clean(stack);
      await stack.deliver(stripeEvent('customer.subscription.created', stripeSubscription()));
      await grant();
      await grant();
      await happens();
      assert.deepEqual([(await row()).tier, (await row()).status], ['gift', 'active'], `granted twice, then ${name}`);
      assert.equal(stack.licences.withdrawn.length, 0);
    }
  });

  it('keeps the plan until the subscription is ended at Stripe as well, and is booked once', async () => {
    let ended = false;
    stack.provider.reply = (call) => {
      if (call.method === 'DELETE') return new HttpAnswer(500);
      return call.path === '/subscriptions/sub_1' ? stripeSubscription(ended ? { status: 'canceled' } : {}) : stripe(call);
    };
    const event = stripeEvent('charge.refunded', charge);
    assert.equal((await stack.deliver(event)).status, 500);
    assert.deepEqual([(await row()).tier, (await row()).status], ['basic', 'active']);
    ended = true;
    assert.equal((await stack.deliver(event)).status, 200);
    assert.deepEqual([(await row()).tier, (await row()).status], ['free', 'cancelled']);
    assert.equal((await stack.db.select().from(financialTransactions)).length, 1);
  });

  it('in two parts is booked as two', async () => {
    await stack.deliver(stripeEvent('charge.refunded', { ...charge, amount_refunded: 300, refunded: false }));
    await stack.deliver(stripeEvent('charge.refunded', { ...charge, amount_refunded: 500, refunded: false }));
    assert.equal((await stack.db.select().from(financialTransactions)).length, 2);
    assert.equal((await row()).tier, 'basic');
  });

  it('is booked once when its event arrives twice at the same moment', async () => {
    const event = stripeEvent('charge.refunded', charge);
    // The event is known already, so both deliveries find the same open row.
    await stack.db.insert(webhookEvents).values({ appId: APP, provider: 'stripe', eventType: 'payment.refunded', providerEventId: event.id as string, payload: {}, status: 'failed' });
    await Promise.all([stack.deliver(event), stack.deliver(event)]);
    assert.equal((await stack.db.select().from(financialTransactions)).length, 1);
    assert.equal(stack.licences.withdrawn.length, 1);
  });
});

describe('a Paddle payment that came back', NEEDS_DATABASE, () => {
  let stack: TestStack;
  before(async () => { stack = await startTestStack('paddle'); });
  after(async () => { await stack.close(); });
  beforeEach(async () => {
    await clean(stack);
    stack.provider.reply = () => ({ id: 'sub_1', customer_id: 'ctm_1', status: 'canceled', items: [], created_at: '2026-01-01T00:00:00Z' });
    await stack.db.insert(subscriptions).values([
      { appId: APP, userId: USER, tier: 'basic', status: 'active', providerSubscriptionId: 'sub_1', providerCustomerId: 'ctm_1' },
      // Paddle knows a customer by the email address, so one id may hold plans in several apps.
      { appId: 'otherapp', userId: OTHER_USER, tier: 'pro', status: 'active', providerSubscriptionId: 'sub_2', providerCustomerId: 'ctm_1' },
    ]);
  });

  const adjustment = (over: Record<string, unknown>) => ({
    event_id: nextId('evt'), event_type: 'adjustment.created', occurred_at: new Date().toISOString(),
    data: { id: 'adj_1', action: 'refund', type: 'full', status: 'approved', transaction_id: 'txn_1', subscription_id: null, customer_id: 'ctm_1', currency_code: 'EUR', totals: { total: '1000' }, ...over },
  });
  const tiers = async () => Object.fromEntries((await stack.db.select().from(subscriptions)).map((r) => [r.appId, r.tier]));

  it('ends the subscription it names, and no other', async () => {
    await stack.deliver(adjustment({ subscription_id: 'sub_2', action: 'chargeback' }));
    assert.deepEqual(await tiers(), { [APP]: 'basic', otherapp: 'free' });
    assert.equal(stack.licences.withdrawn.length, 1);
  });

  it('withdraws nothing for a refund that is only requested, until it is approved', async () => {
    await stack.deliver(adjustment({ subscription_id: 'sub_1', status: 'pending_approval' }));
    await stack.deliver({ ...adjustment({ subscription_id: 'sub_1', status: 'rejected' }), event_type: 'adjustment.updated' });
    assert.equal((await tiers())[APP], 'basic');
    await stack.deliver({ ...adjustment({ subscription_id: 'sub_1', status: 'approved' }), event_type: 'adjustment.updated' });
    assert.equal((await tiers())[APP], 'free');
  });

  it('withdraws nothing for a credit on the customer balance', async () => {
    await stack.deliver(adjustment({ subscription_id: 'sub_1', action: 'credit' }));
    await stack.deliver(adjustment({ subscription_id: 'sub_1', action: 'credit_reverse' }));
    assert.equal((await tiers())[APP], 'basic');
  });

  it('takes the credits of a pack back and leaves the plan alone', async () => {
    await stack.credits.addBoughtCredits(APP, USER, 'render', 500, 'pack', 'txn_1', 'purchase_txn_1_render');
    await stack.db.insert(financialTransactions).values({ appId: APP, userId: USER, type: 'credit_purchase', amountValue: '5.00', amountCurrency: 'EUR', status: 'completed', providerReference: 'txn_1' });
    await stack.deliver(adjustment({}));
    assert.equal((await stack.credits.getBalance(APP, USER, 'render')).creditTypes[0].boughtBalance, 0);
    assert.deepEqual(await tiers(), { [APP]: 'basic', otherapp: 'pro' });
  });

  it('revokes the tier a one-time purchase unlocked', async () => {
    await stack.db.insert(entitlementGrants).values({ appId: APP, userId: USER, source: 'one_time', tier: 'lifetime', kind: 'lifetime', status: 'active', externalId: 'txn_1' });
    await stack.db.insert(financialTransactions).values({ appId: APP, userId: USER, type: 'one_time_purchase', amountValue: '149.00', amountCurrency: 'EUR', status: 'completed', providerReference: 'txn_1' });
    await stack.deliver(adjustment({}));
    const [grant] = await stack.db.select().from(entitlementGrants);
    assert.equal(grant.status, 'revoked');
    assert.deepEqual(await tiers(), { [APP]: 'basic', otherapp: 'pro' });
  });

  it('is not guessed when only a customer of several apps is known', async () => {
    const event = adjustment({ transaction_id: 'txn_unknown' });
    assert.equal((await stack.deliver(event)).status, 200);
    assert.deepEqual(await tiers(), { [APP]: 'basic', otherapp: 'pro' });
    const [stored] = await stack.db.select().from(webhookEvents);
    assert.equal(stored.status, 'failed');
  });
});
