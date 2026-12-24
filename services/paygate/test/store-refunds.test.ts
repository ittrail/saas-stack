/**
 * A store purchase is worth what the store said last. Something it signed
 * before a refund does not bring the purchase back.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { entitlementGrants, webhookEvents } from '@saas-stack/db';
import { NEEDS_DATABASE, createTestDatabase, type TestDatabase } from './support/database.js';
import { APP, HOUR, NOW, USERS, fakeStores, lifetime, month, notification, push, sign, type FakeStores } from './support/store-fixtures.js';

const [ME] = USERS;

describe('a refunded store purchase', NEEDS_DATABASE, () => {
  let database: TestDatabase;
  let plain: FakeStores;
  let withKey: FakeStores;
  before(async () => { database = await createTestDatabase(); plain = fakeStores(database); withKey = fakeStores(database, { appleKey: true }); });
  after(async () => { await database.close(); });
  beforeEach(async () => { await database.db.delete(entitlementGrants); await database.db.delete(webhookEvents); });

  const grant = async () => (await database.db.select().from(entitlementGrants))[0];
  const report = async (stores: FakeStores, tx: object) => (await stores.service.reportApple(APP, ME, { signedTransaction: await sign(tx) })).grants[0]?.status;
  const refunded = (at: number, tx = lifetime) => tx(at, { revocationDate: NOW.getTime() + at * HOUR });

  for (const [what, tx] of [['for good', lifetime], ['for a month', month]] as const) {
    it(`stays refunded when what was signed before is reported again (${what})`, async () => {
      const bought = tx(-24);
      assert.equal(await report(plain, bought), 'active');
      await plain.service.appleNotification(APP, await notification('REFUND', refunded(-1, tx)));
      assert.equal((await grant()).status, 'revoked');
      assert.equal(await report(plain, bought), 'revoked', 'the app is told what is on record');
      assert.equal((await grant()).status, 'revoked');
    });
  }

  it('is not unlocked by the first report either', async () => {
    await plain.service.appleNotification(APP, await notification('REFUND', refunded(-1)));
    plain.mails.length = 0;
    assert.equal(await report(plain, lifetime(-24)), 'revoked');
    assert.deepEqual(plain.mails, []);
    assert.equal((await grant()).status, 'revoked');
    assert.equal(await report(plain, lifetime(0)), 'active', 'what the store says afterwards counts');
  });

  it('comes back when the store takes the refund back, or it is bought again', async () => {
    await report(plain, lifetime(-24));
    await plain.service.appleNotification(APP, await notification('REFUND', refunded(-3)));
    await plain.service.appleNotification(APP, await notification('REFUND_REVERSED', lifetime(-2)));
    assert.deepEqual([(await grant()).status, (await grant()).revokedAt, (await grant()).revokeReason], ['active', null, null]);
  });

  it('is asked about at Apple where the app has a key', async () => {
    withKey.answers.set('/inApps/v1/transactions/2000000000', { signedTransactionInfo: await sign(refunded(0)) });
    assert.equal(await report(withKey, lifetime(-24)), 'revoked');
    withKey.answers.delete('/inApps/v1/transactions/2000000000');
    assert.equal(await report(withKey, lifetime(-24)), 'revoked', 'also while Apple does not answer');
  });

  it('of an earlier month leaves the month that was paid since', async () => {
    const current = month(-5, { transactionId: '2000000007', expiresDate: NOW.getTime() + 600 * HOUR });
    await report(plain, current);
    await plain.service.appleNotification(APP, await notification('REFUND', month(-1, { transactionId: '2000000003', expiresDate: NOW.getTime() - 20 * HOUR, revocationDate: NOW.getTime() - HOUR })));
    assert.equal((await grant()).status, 'active');
    await plain.service.appleNotification(APP, await notification('REFUND', { ...current, signedDate: NOW.getTime(), revocationDate: NOW.getTime() }));
    assert.equal(await report(plain, current), 'revoked');
  });

  it('of something that is no entitlement is nothing to apply', async () => {
    const coins = refunded(-1, (at, over) => lifetime(at, { ...over, type: 'Consumable', productId: 'coins' }));
    assert.deepEqual(await plain.service.appleNotification(APP, await notification('REFUND', coins)), { handled: true, reason: 'nothing to apply' });
  });

  it('is ended by the newest news, in whatever order it arrives', async () => {
    await report(plain, month(-24));
    const renewed = await notification('DID_RENEW', month(-1, { transactionId: '2000000009', expiresDate: NOW.getTime() + 900 * HOUR }));
    const expired = await notification('EXPIRED', month(-2, { expiresDate: NOW.getTime() - 2 * HOUR }));
    await plain.service.appleNotification(APP, renewed);
    await plain.service.appleNotification(APP, expired);
    assert.deepEqual([(await grant()).status, (await grant()).latestTransactionId], ['active', '2000000009']);
  });

  it('of an earlier version stays refunded too', async () => {
    await report(plain, lifetime(-24));
    await database.sql`UPDATE entitlement_grants SET status = 'revoked', revoked_at = ${new Date(NOW.getTime() - HOUR)}, state_at = NULL`;
    assert.equal(await report(plain, lifetime(-24)), 'revoked');
  });

  describe('at Google Play', () => {
    const token = 'google-purchase-token';
    const product = { purchaseState: 0, orderId: 'GPA.1', acknowledgementState: 1 };
    const subscription = (order: string, state = 'ACTIVE') => ({
      subscriptionState: `SUBSCRIPTION_STATE_${state}`, acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
      lineItems: [{ productId: 'pro.month', latestSuccessfulOrderId: order, expiryTime: new Date(Date.now() + 240 * HOUR).toISOString() }],
    });
    const voided = (orderId: string, productType: number) => push({ voidedPurchaseNotification: { purchaseToken: token, orderId, productType, refundType: 1 } });
    const reported = async (productId: string) => (await plain.service.reportGoogle(APP, ME, { purchaseToken: token, productId })).grants[0].status;

    it('stays refunded while Google still names the same order', async () => {
      plain.answers.set('/purchases/products/', product);
      assert.equal(await reported('pro.forever'), 'active');
      await plain.service.googleNotification(APP, ...voided('GPA.1', 2));
      assert.equal(await reported('pro.forever'), 'revoked');
      assert.equal((await grant()).status, 'revoked');
    });

    it('goes on with the next paid order, and the refund of an earlier one does not end it', async () => {
      plain.answers.set('/subscriptionsv2/', subscription('GPA.2'));
      await reported('pro.month');
      await plain.service.googleNotification(APP, ...voided('GPA.2', 1));
      assert.equal((await grant()).status, 'revoked');
      plain.answers.set('/subscriptionsv2/', subscription('GPA.2..0'));
      await plain.service.googleNotification(APP, ...push({ subscriptionNotification: { notificationType: 2, purchaseToken: token } }));
      assert.equal((await grant()).status, 'active');
      plain.answers.set('/voidedpurchases', { voidedPurchases: [{ purchaseToken: token, orderId: 'GPA.2' }] });
      assert.equal((await plain.service.sweep()).voided, 0);
      assert.equal((await grant()).status, 'active');
    });

    it('is applied when the notification comes again after a failure', async () => {
      plain.answers.set('/subscriptionsv2/', subscription('GPA.4'));
      await reported('pro.month');
      const [body, auth] = push({ subscriptionNotification: { notificationType: 13, purchaseToken: token } });
      plain.answers.delete('/subscriptionsv2/');
      await assert.rejects(plain.service.googleNotification(APP, body, auth));
      plain.answers.set('/subscriptionsv2/', subscription('GPA.4', 'EXPIRED'));
      assert.deepEqual(await plain.service.googleNotification(APP, body, auth), { handled: true });
      assert.equal((await grant()).status, 'expired');
      assert.deepEqual(await plain.service.googleNotification(APP, body, auth), { handled: true, reason: 'duplicate' });
    });

    it('is ended by the refund of an order the stack has not heard of yet', async () => {
      plain.answers.set('/subscriptionsv2/', subscription('GPA.3'));
      await reported('pro.month');
      plain.answers.set('/subscriptionsv2/', subscription('GPA.3..0'));
      await plain.service.googleNotification(APP, ...voided('GPA.3..0', 1));
      assert.equal((await grant()).status, 'revoked');
    });
  });
});
