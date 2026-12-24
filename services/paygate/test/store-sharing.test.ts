/**
 * What Family Sharing and Apple's test environment unlock: a family is five
 * members besides the buyer, and a purchase nobody paid for is no purchase.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { AppError } from '@saas-stack/shared';
import { entitlementGrants, webhookEvents } from '@saas-stack/db';
import { NEEDS_DATABASE, createTestDatabase, type TestDatabase } from './support/database.js';
import { APP, HOUR, NOW, USERS, fakeStores, lifetime, month, notification, sign, type FakeStores } from './support/store-fixtures.js';

const code = (expected: string) => (err: unknown) => err instanceof AppError && err.code === expected;

describe('what an App Store transaction unlocks', NEEDS_DATABASE, () => {
  let database: TestDatabase;
  let stores: FakeStores;
  before(async () => { database = await createTestDatabase(); });
  after(async () => { await database.close(); });
  beforeEach(async () => { stores = fakeStores(database); await database.db.delete(entitlementGrants); await database.db.delete(webhookEvents); });
  const report = async (user: string, tx: object) => (await stores.service.reportApple(APP, user, { signedTransaction: await sign(tx) })).grants[0];
  const grants = async () => database.db.select().from(entitlementGrants);

  describe('shared in a family', () => {
    const shared = (member: number, over: Record<string, unknown> = {}) => lifetime(-1, { inAppOwnershipType: 'FAMILY_SHARED', appTransactionId: `member-${member}`, ...over });

    it('is one member\'s, who may report it as often as they like', async () => {
      await report(USERS[1], shared(1));
      assert.equal((await report(USERS[1], shared(1))).status, 'active');
      await assert.rejects(report(USERS[2], shared(1)), code('STORE_ACCOUNT_MISMATCH'));
      assert.equal((await grants()).length, 1);
    });

    it('is one account\'s without the member\'s id too', async () => {
      const without = shared(1, { appTransactionId: undefined });
      await report(USERS[1], without);
      await assert.rejects(report(USERS[2], without), code('STORE_ACCOUNT_MISMATCH'));
    });

    it('serves the buyer and five members, at the same moment too', async () => {
      await report(USERS[0], lifetime(-1));
      const answers = await Promise.allSettled([1, 2, 3, 4, 5, 6, 7].map((n) => report(USERS[n], shared(n))));
      assert.equal(answers.filter((a) => a.status === 'fulfilled').length, 5);
      for (const a of answers) if (a.status === 'rejected') assert.ok(code('STORE_FAMILY_FULL')(a.reason), String(a.reason));
      assert.equal((await grants()).length, 6);
    });

    it('has room again when a member\'s share has ended', async () => {
      for (const n of [1, 2, 3, 4, 5]) await report(USERS[n], shared(n));
      await database.sql`UPDATE entitlement_grants SET status = 'revoked' WHERE user_id = ${USERS[3]}`;
      assert.equal((await report(USERS[6], shared(6))).status, 'active');
    });

    it('ends for the members and not for the buyer', async () => {
      await report(USERS[0], lifetime(-1));
      await report(USERS[1], shared(1));
      await stores.service.appleNotification(APP, await notification('REVOKE', shared(1, { signedDate: NOW.getTime(), revocationDate: NOW.getTime() })));
      const status = Object.fromEntries((await grants()).map((g) => [g.userId, g.status]));
      assert.deepEqual(status, { [USERS[0]]: 'active', [USERS[1]]: 'revoked' });
    });
  });

  describe('made in the test environment', () => {
    const test = (over: Record<string, unknown> = {}) => ({ environment: 'Sandbox', ...over });

    it('is refused by an app that says its purchases are real', async () => {
      stores.stores.apple!.environment = 'production';
      await assert.rejects(report(USERS[0], lifetime(-1, test())), code('STORE_ENVIRONMENT_MISMATCH'));
      const bought = month(-1, test({ appAccountToken: USERS[0] }));
      assert.deepEqual(await stores.service.appleNotification(APP, await notification('SUBSCRIBED', bought)), { handled: true, reason: 'other environment' });
      assert.deepEqual(await grants(), []);
      assert.equal((await report(USERS[0], lifetime(-1))).status, 'active');
    });

    it('is all an app under test accepts', async () => {
      stores.stores.apple!.environment = 'sandbox';
      assert.equal((await report(USERS[0], lifetime(-1, test()))).expiresAt, null);
      await assert.rejects(report(USERS[1], lifetime(-1, { originalTransactionId: '3', transactionId: '3' })), code('STORE_ENVIRONMENT_MISMATCH'));
    });

    it('lasts a day where the app says nothing, for Apple\'s reviewers', async () => {
      const bought = NOW.getTime() - HOUR;
      const day = new Date(bought + 24 * HOUR).toISOString();
      assert.equal((await report(USERS[0], lifetime(-1, test({ purchaseDate: bought })))).expiresAt, day);
      assert.equal((await report(USERS[0], lifetime(0, test({ purchaseDate: bought })))).expiresAt, day, 'and no longer for being reported again');
      assert.equal((await report(USERS[1], month(-1, test({ originalTransactionId: '4', transactionId: '4', purchaseDate: bought })))).expiresAt, day);
      assert.equal((await report(USERS[2], lifetime(-1, test({ originalTransactionId: '5', transactionId: '5', purchaseDate: NOW.getTime() - 30 * HOUR })))).status, 'expired');
    });
  });
});
