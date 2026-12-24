/**
 * What a customer keeps when their subscription ends: a tier they own for
 * good. A store subscription answers for itself, as long as it runs.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { entitlementGrants, subscriptions, webhookEvents } from '@saas-stack/db';
import { NEEDS_DATABASE, createTestDatabase, migrations } from './support/database.js';
import { APP, DAY, USER, nextId, startTestStack, stripeEvent, stripeInvoice, stripeSubscription, type TestStack } from './support/stack.js';

describe('after a subscription has ended', NEEDS_DATABASE, () => {
  let stack: TestStack;
  before(async () => { stack = await startTestStack(); });
  after(async () => { await stack.close(); });
  let current: Record<string, unknown>;
  beforeEach(async () => {
    for (const table of [subscriptions, webhookEvents, entitlementGrants]) await stack.db.delete(table);
    current = stripeSubscription();
    stack.provider.reply = () => current;
    await stack.deliver(stripeEvent('customer.subscription.created', current));
  });
  const grant = (source: 'apple' | 'one_time', tier: string) => stack.db.insert(entitlementGrants).values({
    appId: APP, userId: USER, source, tier, kind: source === 'apple' ? 'subscription' : 'lifetime', status: 'active',
    externalId: nextId('grant'), expiresAt: source === 'apple' ? new Date(Date.now() + 30 * DAY * 1000) : null,
  });
  const end = async () => {
    current = stripeSubscription({ status: 'canceled' });
    await stack.deliver(stripeEvent('customer.subscription.deleted', current));
  };
  const row = async () => stack.subscriptions.getSubscription(APP, USER);
  const tier = async () => (await stack.entitlements.get(APP, USER)).tier;

  it('a store subscription unlocks its tier only while it runs', async () => {
    await grant('apple', 'pro');
    await end();
    assert.equal(await tier(), 'pro');
    assert.deepEqual([(await row()).tier, (await row()).status], ['free', 'cancelled']);
    await stack.db.update(entitlementGrants).set({ status: 'expired' });
    assert.equal(await tier(), 'free');
  });

  it('a tier bought for good in a store unlocks until the store takes it back', async () => {
    await grant('apple', 'lifetime');
    await stack.db.update(entitlementGrants).set({ kind: 'lifetime', expiresAt: null });
    await end();
    assert.equal(await tier(), 'lifetime');
    await stack.db.update(entitlementGrants).set({ status: 'revoked' });
    assert.equal(await tier(), 'free');
  });

  it('a tier bought for good stays, without the subscription that ended', async () => {
    await grant('one_time', 'lifetime');
    await end();
    const kept = await row();
    assert.deepEqual([kept.tier, kept.status, kept.providerSubscriptionId, kept.providerCustomerId], ['lifetime', 'active', null, 'cus_1']);
    const view = await stack.entitlements.get(APP, USER);
    assert.deepEqual([view.tier, view.source, view.lifetime], ['lifetime', 'one_time', true]);
    // Late news about the ended subscription does not bring it back.
    await stack.deliver(stripeEvent('invoice.payment_succeeded', stripeInvoice()));
    await stack.deliver(stripeEvent('customer.subscription.updated', stripeSubscription()));
    assert.equal((await row()).providerSubscriptionId, null);
  });
});

describe('rows an earlier version left active after the end', NEEDS_DATABASE, () => {
  it('are set to what the customer still holds, once', async () => {
    const database = await createTestDatabase({ until: '007' });
    try {
      const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
      await database.sql.unsafe(`
        INSERT INTO subscriptions (app_id, user_id, tier, status, provider_subscription_id, cancelled_at, current_period_end, detached_provider_subscription_id) VALUES
          ('${APP}', '${id(1)}', 'pro', 'active', 'sub_1', now(), NULL, NULL),
          ('${APP}', '${id(2)}', 'lifetime', 'active', 'sub_2', now(), NULL, NULL),
          ('${APP}', '${id(3)}', 'pro', 'active', NULL, now(), NULL, NULL),
          ('${APP}', '${id(4)}', 'pro', 'active', 'sub_4', NULL, now() + interval '9 days', NULL),
          ('${APP}', '${id(5)}', 'team', 'active', NULL, now(), NULL, 'sub_5'),
          ('${APP}', '${id(6)}', 'pro', 'active', NULL, NULL, NULL, NULL);
        INSERT INTO entitlement_grants (app_id, user_id, source, tier, kind, status, external_id) VALUES
          ('${APP}', '${id(1)}', 'apple', 'pro', 'subscription', 'expired', 'a1'),
          ('${APP}', '${id(2)}', 'one_time', 'lifetime', 'lifetime', 'active', 'o2'),
          ('${APP}', '${id(3)}', 'google', 'pro', 'subscription', 'expired', 'g3'),
          ('${APP}', '${id(6)}', 'apple', 'pro', 'subscription', 'active', 'a6');
      `);
      const migrate = () => database.sql.unsafe(migrations().find((m) => m.name.startsWith('007'))!.sql);
      const rows = async () => (await database.sql`SELECT tier, status, provider_subscription_id AS sub FROM subscriptions ORDER BY user_id`).map((r) => [r.tier, r.status, r.sub]);
      await migrate();
      const expected = [
        ['free', 'cancelled', 'sub_1'],
        ['lifetime', 'active', null],
        ['free', 'cancelled', null],
        ['pro', 'active', 'sub_4'],
        ['team', 'active', null],
        ['pro', 'active', null],
      ];
      assert.deepEqual(await rows(), expected);
      await migrate();
      assert.deepEqual(await rows(), expected);
    } finally {
      await database.close();
    }
  });
});
