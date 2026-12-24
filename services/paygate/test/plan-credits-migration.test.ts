/**
 * An installation with running subscriptions takes the new column once, and
 * nobody is given a period's credits a second time by it.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { creditBalances, subscriptions } from '@saas-stack/db';
import { CreditService } from '../src/services/credit-service.js';
import { NEEDS_DATABASE, createTestDatabase, migrations, type TestDatabase } from './support/database.js';
import { recordingLogger } from './support/stack.js';

const APP = 'testapp';
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

describe('recording what running subscriptions were granted', NEEDS_DATABASE, () => {
  let database: TestDatabase;
  before(async () => {
    database = await createTestDatabase({ until: '007' });
    await database.sql.unsafe(`
      INSERT INTO billing_config (app_id, config_type, config_key, config_data)
      VALUES ('${APP}', 'tier', 'pro', '{"credits":[{"id":"render","monthlyReload":300,"annualReload":3600}]}'), ('${APP}', 'tier', 'odd', '{"credits":"none"}');
      INSERT INTO subscriptions (app_id, user_id, tier, status, billing_cycle, current_period_start, current_period_end, provider_subscription_id) VALUES
        ('${APP}', '${id(1)}', 'pro', 'active', 'monthly', now() - interval '10 days', now() + interval '20 days', 'sub_1'),
        ('${APP}', '${id(2)}', 'pro', 'active', 'yearly', now() - interval '1 minute', now() + interval '365 days', 'sub_2'),
        ('${APP}', '${id(3)}', 'pro', 'active', 'monthly', now() - interval '1 day', now() + interval '29 days', 'sub_3'),
        ('${APP}', '${id(4)}', 'odd', 'active', 'monthly', now() - interval '1 day', now() + interval '29 days', 'sub_4'),
        ('${APP}', '${id(5)}', 'pro', 'cancelled', 'monthly', now() - interval '1 day', now() + interval '29 days', 'sub_5'),
        ('${APP}', '${id(6)}', 'pro', 'active', 'monthly', now() - interval '30 minutes', now() + interval '30 days', 'sub_6'),
        ('${APP}', '${id(7)}', 'pro', 'past_due', 'monthly', now() - interval '10 days', now() + interval '20 days', 'sub_7');
      INSERT INTO credit_balances (app_id, user_id, credit_type_id, tier_balance, last_refresh_at) VALUES
        ('${APP}', '${id(1)}', 'render', 5, now() - interval '10 days' + interval '5 seconds'),
        ('${APP}', '${id(2)}', 'render', 5, now() - interval '365 days'),
        ('${APP}', '${id(3)}', 'render', 5, NULL),
        ('${APP}', '${id(4)}', 'render', 5, now()),
        ('${APP}', '${id(5)}', 'render', 5, now()),
        ('${APP}', '${id(6)}', 'render', 0, now() - interval '30 days'),
        ('${APP}', '${id(7)}', 'render', 0, now() - interval '40 days');
    `);
  });
  after(async () => { await database.close(); });

  const migrate = async () => database.sql.unsafe(migrations().find((m) => m.name.startsWith('007'))!.sql);
  const periods = async () => Object.fromEntries((await database.db.select().from(creditBalances)).map((r) => [r.userId, r.planPeriod]));

  it('settles the period in which credits last came, and only that', async () => {
    await migrate();
    const after = await periods();
    assert.deepEqual([after[id(1)]?.granted, after[id(1)]?.cycle, after[id(1)]?.subscription, after[id(1)]?.owed], [300, 'monthly', 'sub_1', 0]);
    assert.equal(after[id(2)]?.granted, 3600);
    assert.ok(Date.parse(after[id(2)]!.start) < Date.now() - 300 * 86_400_000, 'the renewal that is not paid yet still brings its credits');
    assert.equal(after[id(3)], null, 'no credits ever came');
    assert.equal(after[id(4)]?.granted, 0);
    assert.equal(after[id(5)], null);
  });

  it('changes nothing when it runs again', async () => {
    const before = await periods();
    await database.sql.unsafe(`UPDATE credit_balances SET last_refresh_at = now() WHERE user_id = '${id(3)}'`);
    await migrate();
    assert.deepEqual(await periods(), before);
  });

  it('a renewal that was under way brings the whole credits of its period when it is paid, once', async () => {
    for (const later of migrations().filter((m) => m.name >= '008')) await database.sql.unsafe(later.sql);
    const credits = new CreditService(database.db, recordingLogger().logger);
    const rows = await database.db.select().from(subscriptions);
    for (const [user, expected] of [[id(6), 300], [id(7), 300], [id(1), 5]] as const) {
      const row = rows.find((r) => r.userId === user)!;
      for (let i = 0; i < 2; i += 1) {
        await credits.settlePlanCredits(APP, user, {
          subscriptionId: row.providerSubscriptionId!, tier: 'pro', billingCycle: 'monthly',
          start: row.currentPeriodStart!, end: row.currentPeriodEnd!, at: new Date(), paid: true,
          credits: [{ id: 'render', monthlyReload: 300 }] as never,
        });
      }
      assert.equal((await credits.getBalance(APP, user, 'render')).creditTypes[0].tierBalance, expected, row.providerSubscriptionId!);
    }
  });
});
