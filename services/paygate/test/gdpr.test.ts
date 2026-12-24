/**
 * What PayGate hands over about a person, and what is left of them once they
 * are erased: every table that knows a user takes part in both.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import {
  appWebhookOutbox, cancellationRequests, checkoutOrders, creditBalances, creditTransactions, customerSettings,
  entitlementGrants, financialTransactions, giftedCredits, licenses, mailDeliveries, subscriptions, webhookEvents,
} from '@saas-stack/db';
import type { BillingProvider } from '@saas-stack/shared';
import { gdprInternalRoutes } from '../src/routes/gdpr.js';
import { NEEDS_DATABASE, createTestDatabase, type TestDatabase } from './support/database.js';
import { recordingLogger } from './support/stack.js';

const APP = 'testapp';
const KEY = 'platform-key-of-the-test';
const ADA = '00000000-0000-4000-8000-0000000000a1';
const BOB = '00000000-0000-4000-8000-0000000000b2';

/** Everything that names a person or leads to them at a provider, per person. */
function person(id: string, name: string) {
  const tag = name.toLowerCase();
  return {
    id, name: `${name} Example`, email: `${tag}@example.com`, note: `${name} asked for it`,
    customer: `cus_${tag}`, subscription: `sub_${tag}`, invoice: `in_${tag}`, session: `cs_${tag}`, token: `token-${tag}`, ip: `ip-hash-${tag}`,
  };
}
type Person = ReturnType<typeof person>;

/** One row in every table that has a user, written the way the services write it. */
async function fill({ db }: TestDatabase, p: Person): Promise<void> {
  const own = { appId: APP, userId: p.id };
  await db.insert(subscriptions).values({ ...own, tier: 'pro', status: 'cancelled', providerCustomerId: p.customer, providerSubscriptionId: p.subscription });
  await db.insert(creditBalances).values({ ...own, creditTypeId: 'render', tierBalance: 5 });
  await db.insert(giftedCredits).values({ ...own, creditTypeId: 'render', originalAmount: 5, remaining: 5, reason: 'goodwill', description: p.note });
  await db.insert(creditTransactions).values({ ...own, creditTypeId: 'render', amount: 5, type: 'gift', balanceAfter: 5, balanceCategory: 'gifted', reason: p.note });
  await db.insert(financialTransactions).values({
    ...own, type: 'subscription_payment', amountValue: '9.00', amountCurrency: 'EUR', providerReference: p.invoice, status: 'completed', providerData: { email: p.email },
  });
  await db.insert(licenses).values({
    ...own, plan: 'pro', holder: p.name, deliveredTo: p.email, licenseKey: `signed for ${p.name}`,
    issuedAt: new Date(), expiresAt: new Date(), graceUntil: new Date(), licenseId: p.id,
  } as typeof licenses.$inferInsert);
  await db.insert(mailDeliveries).values({ ...own, templateKey: 'payment.failed', dedupeKey: '1', recipient: p.email, subject: `Hello ${p.name}` });
  await db.insert(customerSettings).values({ ...own, locale: 'de' });
  await db.insert(entitlementGrants).values({
    ...own, source: 'google', tier: 'pro', kind: 'subscription', status: 'active', productId: 'pro_monthly', externalId: p.token, expiresAt: new Date(Date.now() + 86_400_000),
  });
  await db.insert(checkoutOrders).values([
    { ...own, kind: 'subscription', tier: 'pro', providerSessionId: p.session, providerSessionUrl: `https://pay.example.com/${p.session}`, cancelUrl: `https://app.example.com/${p.session}`, confirmedAt: new Date(), confirmedIpHash: p.ip },
    { ...own, kind: 'subscription', tier: 'pro', providerSessionId: `${p.session}_2`, providerSessionUrl: `https://pay.example.com/${p.session}_2` },
  ]);
  await db.insert(appWebhookOutbox).values({ ...own, event: 'entitlement.changed', payload: { email: p.email } });
  await db.insert(cancellationRequests).values({
    ...own, name: p.name, email: p.email, kind: 'extraordinary', reason: p.note, contractRef: p.note, outcome: 'cancelled',
    details: { contracts: [{ tier: 'pro', providerSubscriptionId: p.subscription }] },
  });
  // Before the account existed: the request belongs to nobody but the address.
  const [early] = await db.insert(cancellationRequests)
    .values({ appId: APP, name: p.name, email: p.email.toUpperCase(), kind: 'ordinary', reason: p.note, outcome: 'not_found' })
    .returning({ id: cancellationRequests.id });
  await db.insert(mailDeliveries).values({ appId: APP, userId: early.id, templateKey: 'subscription.cancellation_received', dedupeKey: `cancellation_${early.id}`, recipient: p.email, subject: 'Received' });
  await db.insert(webhookEvents).values([
    { appId: APP, provider: 'stripe', eventType: 'invoice.paid', providerEventId: `evt_${p.id}`, payload: { customer: p.customer, email: p.email }, status: 'processed' },
    { appId: APP, provider: 'google', eventType: 'SUBSCRIPTION_RENEWED', providerEventId: `google:${p.id}`, payload: { purchaseToken: p.token }, status: 'processed' },
    { appId: 'unattributed', provider: 'stripe', eventType: 'payment.refunded', providerEventId: `evt_unattributed_${p.id}`, payload: { customer: p.customer, email: p.email }, status: 'failed' },
  ]);
}

describe('a person, handed over and erased', NEEDS_DATABASE, () => {
  let database: TestDatabase;
  let app: FastifyInstance;
  const ada = person(ADA, 'Ada');
  const bob = person(BOB, 'Bob');
  const billing = {
    cancelSubscription: async () => undefined,
    getSubscription: async () => ({ status: 'cancelled' }),
    deleteCustomer: async () => undefined,
  } as unknown as BillingProvider;

  before(async () => {
    database = await createTestDatabase();
    await fill(database, ada);
    await fill(database, bob);
    app = Fastify();
    await app.register(gdprInternalRoutes({
      db: database.db, billingProvider: billing, platformAdminKey: KEY, logger: recordingLogger().logger,
      addressOf: async (_app, userId) => (userId === ADA ? ada.email : null),
    }));
  });
  after(async () => { await app?.close(); await database?.close(); });

  const call = async (method: 'GET' | 'POST', path: string) => {
    const res = await app.inject({ method, url: `/internal/apps/${APP}/users/${ADA}/${path}`, headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as Record<string, unknown>;
  };
  /** The tables with a user, as the database itself knows them. */
  const tables = async () => (await database.sql<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'user_id' ORDER BY 1`).map((r) => r.table_name);
  const rows = async (table: string) => database.sql.unsafe(`SELECT * FROM ${table}`) as unknown as Array<Record<string, unknown>>;
  const camel = (table: string) => table.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());

  it('is filled in for every table that has a user', async () => {
    for (const table of await tables()) {
      assert.ok((await rows(table)).some((row) => row.user_id === ADA), `${table} has a user_id: add it to this test, the export and the erasure`);
    }
  });

  it('is exported from every table that has a user, and nobody else is', async () => {
    const data = await call('GET', 'data');
    for (const table of await tables()) {
      const exported = data[camel(table)] as Array<Record<string, unknown>> | undefined;
      assert.ok(exported && exported.length > 0, `${table} is missing from the export`);
    }
    assert.equal((data.cancellationRequests as unknown[]).length, 2, 'the request made before the account existed belongs to the person too');
    assert.doesNotMatch(JSON.stringify(data), /bob/i);
  });

  it('leaves nothing that names the person once erased, and everybody else as they were', async () => {
    const all = [...await tables(), 'webhook_events'];
    const others = async () => JSON.stringify(await Promise.all(all.map(async (table) =>
      (await rows(table)).filter((row) => /bob/i.test(JSON.stringify(row)) || row.user_id === BOB).map((row) => JSON.stringify(row)).sort())));
    const before = await others();

    const report = await call('POST', 'erase');
    assert.deepEqual(report.storeSubscriptions, [{ store: 'google', productId: 'pro_monthly' }], 'only the store can end what the store charges for');
    assert.equal(report.entitlementGrantsDeleted, 1);
    assert.equal(report.cancellationRequestsAnonymised, 2);
    assert.equal(report.checkoutOrdersDeleted, 1);
    assert.equal(report.checkoutOrdersAnonymised, 1);

    for (const table of all) {
      for (const row of await rows(table)) {
        const personal = [ada.name, ada.email, ada.note, ada.customer, ada.subscription, ada.session, ada.token, ada.ip]
          .filter((value) => JSON.stringify(row).toLowerCase().includes(value.toLowerCase()));
        assert.deepEqual(personal, [], `${table} still holds it`);
      }
    }
    assert.equal(await others(), before);

    const again = await call('POST', 'erase');
    assert.equal(again.entitlementGrantsDeleted, 0);
    assert.equal(again.checkoutOrdersAnonymised, 1, 'a second call finds the kept order and changes nothing about it');
  });

  it('keeps that a purchase was refunded, so that it does not come back with another account', async () => {
    await database.db.insert(entitlementGrants).values({
      appId: APP, userId: ADA, source: 'apple', tier: 'pro', kind: 'lifetime', status: 'revoked', externalId: '7000001', stateAt: new Date(1_700_000_000_000), revokedAt: new Date(),
    });
    await call('POST', 'erase');
    const [marker] = await database.sql`SELECT payload FROM webhook_events WHERE provider_event_id = ${`apple:revoked:${APP}:7000001`}`;
    assert.deepEqual(marker?.payload, { purchase: '7000001', signedDate: 1_700_000_000_000 });
    await call('POST', 'erase');
    const [kept] = await database.sql`SELECT payload FROM webhook_events WHERE provider_event_id = ${`apple:revoked:${APP}:7000001`}`;
    assert.deepEqual(kept?.payload, marker?.payload);
  });
});
