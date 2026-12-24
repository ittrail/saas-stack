/**
 * An idempotency key names one deduction of one customer in one app. Said
 * again, it changes nothing; said with something else, it is refused.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { creditBalances, creditTransactions, giftedCredits } from '@saas-stack/db';
import type { Logger } from '@saas-stack/shared';
import { CreditService } from '../src/services/credit-service.js';
import { createTestDatabase, migrations, NEEDS_DATABASE, type TestDatabase } from './support/database.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const ONE = '11111111-1111-4111-8111-111111111111';
const TWO = '22222222-2222-4222-8222-222222222222';

describe('the key of a deduction', NEEDS_DATABASE, () => {
  let test: TestDatabase;
  let credits: CreditService;
  before(async () => { test = await createTestDatabase(); credits = new CreditService(test.db, silent); });
  after(async () => { await test.close(); });
  beforeEach(async () => {
    for (const table of [creditBalances, creditTransactions, giftedCredits]) await test.db.delete(table);
    for (const app of ['app-a', 'app-b']) for (const user of [ONE, TWO]) await credits.addBoughtCredits(app, user, 'render', 100, 'pack');
  });
  const left = async (app = 'app-a', user = ONE) => (await credits.getBalance(app, user, 'render')).creditTypes[0].totalBalance;
  const deduct = (amount: number, key: string, app = 'app-a', user = ONE, type = 'render') => credits.deductCredits(app, user, type, amount, 'work', key);

  it('belongs to one app and one customer', async () => {
    await deduct(1, 'job-1');
    await deduct(10, 'job-1', 'app-b');
    await deduct(10, 'job-1', 'app-a', TWO);
    assert.deepEqual([await left(), await left('app-b'), await left('app-a', TWO)], [99, 90, 90]);
  });

  it('is taken once, at the same moment too', async () => {
    await Promise.all(Array.from({ length: 5 }, () => deduct(7, 'job-1')));
    await deduct(7, 'job-1');
    assert.equal(await left(), 93);
  });

  it('stands for what it was first used for', async () => {
    await deduct(1, 'job-1');
    await assert.rejects(deduct(10, 'job-1'), { statusCode: 409 });
    await credits.addBoughtCredits('app-a', ONE, 'other', 5, 'pack');
    await assert.rejects(deduct(1, 'job-1', 'app-a', ONE, 'other'), { statusCode: 409 });
    assert.equal(await left(), 99);
  });

  it('covers a deduction from several balances', async () => {
    await credits.addGiftedCredits('app-a', ONE, 'render', 5, 'gift', 'gift');
    await credits.addTierCredits('app-a', ONE, 'render', 5, 'start');
    const key = 'k'.repeat(255);
    await deduct(8, key);
    await deduct(8, key);
    assert.equal(await left(), 102);
    await assert.rejects(deduct(3, key), { statusCode: 409 });
    const { items } = await credits.getHistory('app-a', ONE, { page: 1, perPage: 10, type: 'deduction' });
    assert.deepEqual(items.map((i) => [i.balanceCategory, i.amount, i.idempotencyKey]).sort(), [['gifted', -5, key], ['tier', -3, key]]);
  });

  it('is never the key of a purchase or of a refund', async () => {
    await deduct(1, 'purchase_txn_1_render');
    await deduct(1, 'refund_txn_1_render');
    for (let i = 0; i < 2; i += 1) await credits.addBoughtCredits('app-a', ONE, 'render', 50, 'pack', 'txn_1', 'purchase_txn_1_render');
    assert.equal(await left(), 148);
    for (let i = 0; i < 2; i += 1) assert.equal(await credits.revokeBoughtCredits('app-a', ONE, 'render', 50, 'refund', 'txn_1', 'refund_txn_1_render'), 50);
    assert.equal(await left(), 98);
  });
});

describe('the keys of an existing installation', NEEDS_DATABASE, () => {
  it('keep what they stand for, and the change can be applied again', async () => {
    const test = await createTestDatabase({ until: '008' });
    try {
      const at = '2026-12-01T10:00:00Z';
      await test.sql`INSERT INTO credit_balances (app_id, user_id, credit_type_id, tier_balance, bought_balance) VALUES ('app-a', ${ONE}, 'render', 0, 100)`;
      for (const [type, category, amount, key, created] of [
        ['deduction', 'gifted', -5, 'job-1_gifted', at], ['deduction', 'tier', -3, 'job-1_tier', at],
        ['deduction', 'tier', -2, 'monthly_tier', '2026-12-02T10:00:00Z'],
        ['purchase', 'bought', 100, 'purchase_txn_1_render', at],
        ['deduction', 'gifted', -1, 'job-2_gifted', '2026-12-03T10:00:00Z'], ['deduction', 'tier', -1, 'job-2_tier', '2026-12-03T10:00:00Z'], ['deduction', 'tier', -2, 'job-2', '2026-12-04T10:00:00Z'],
      ] as const) {
        await test.sql`INSERT INTO credit_transactions (app_id, user_id, credit_type_id, balance_category, type, amount, balance_after, idempotency_key, created_at)
          VALUES ('app-a', ${ONE}, 'render', ${category}, ${type}, ${amount}, 0, ${key}, ${created})`;
      }
      const migration = migrations().find((m) => m.name.startsWith('008'))!;
      await test.sql.unsafe(migration.sql);
      await test.sql.unsafe(migration.sql);
      const credits = new CreditService(test.db, silent);
      await credits.deductCredits('app-a', ONE, 'render', 8, 'work', 'job-1');
      await credits.deductCredits('app-a', ONE, 'render', 2, 'work', 'monthly_tier');
      await credits.addBoughtCredits('app-a', ONE, 'render', 100, 'pack', 'txn_1', 'purchase_txn_1_render');
      assert.equal((await credits.getBalance('app-a', ONE, 'render')).creditTypes[0].totalBalance, 100);
      await credits.deductCredits('app-a', ONE, 'render', 1, 'work', 'job-1_tier');
      assert.equal((await credits.getBalance('app-a', ONE, 'render')).creditTypes[0].totalBalance, 99);
      await test.sql.unsafe(migration.sql);
    } finally {
      await test.close();
    }
  });
});
