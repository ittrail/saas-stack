/**
 * Orders S16–S18: a store purchase reported by the app and announced by the
 * store becomes an entitlement grant for the account it names — and for no
 * other account.
 */
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { CompactSign, importPKCS8 } from 'jose';
import type { Logger } from '@saas-stack/shared';
import { entitlementGrants, webhookEvents } from '@saas-stack/db';
import { StoreService, productLookup } from '../src/services/store-service.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const fixture = (name: string) => readFileSync(resolve(__dirname, 'fixtures/stores', name), 'utf8');
const ROOT = fixture('root.pem');
const CHAIN = [fixture('leaf.pem'), fixture('intermediate.pem'), ROOT];
const leafKey = importPKCS8(fixture('leaf.key'), 'ES256');
const NOW = new Date(new Date(new X509Certificate(fixture('leaf.pem')).validFrom).getTime() + 30 * 86_400_000);
const der64 = (pem: string) => Buffer.from(new X509Certificate(pem).raw).toString('base64');
async function sign(payload: object): Promise<string> {
  return new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
    .setProtectedHeader({ alg: 'ES256', x5c: CHAIN.map(der64) })
    .sign(await leafKey);
}

const USER = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const BUNDLE = 'com.demoapp.app';
const appleCfg = { bundleId: BUNDLE, issuerId: 'iss', keyId: 'K', products: { alles: { monthly: 'com.demoapp.alles.m', yearly: 'com.demoapp.alles.y', once: 'com.demoapp.alles.forever' } } };

function tx(over: Record<string, unknown> = {}) {
  return {
    transactionId: '2000000001', originalTransactionId: '2000000000', bundleId: BUNDLE, productId: 'com.demoapp.alles.y',
    purchaseDate: NOW.getTime() - 86_400_000, expiresDate: NOW.getTime() + 364 * 86_400_000, type: 'Auto-Renewable Subscription',
    appAccountToken: USER, inAppOwnershipType: 'PURCHASED', signedDate: NOW.getTime(), environment: 'Production', ...over,
  };
}

function harness() {
  const grants: Array<Record<string, unknown>> = [];
  const events = new Set<string>();
  const mails: Array<Record<string, unknown>> = [];
  const changed: string[] = [];
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          const rows = table === entitlementGrants ? grants : [];
          const copies = rows.map((r) => ({ ...r }));
          const first = Object.assign(Promise.resolve(copies.slice(0, 1)), { for: async () => copies.slice(0, 1) });
          return Object.assign(Promise.resolve(copies), { limit: () => first });
        },
      }),
    }),
    transaction: async (work: (tx: unknown) => Promise<unknown>) => work(db),
    execute: async () => [],
    insert: (table: unknown) => ({
      values: (v: Record<string, unknown>) => ({
        onConflictDoUpdate: async ({ set }: { set: Record<string, unknown> }) => {
          const found = grants.find((g) => g.source === v.source && g.externalId === v.externalId);
          if (found) Object.assign(found, set); else grants.push({ ...v });
        },
        onConflictDoNothing: () => ({
          returning: async () => {
            if (table !== webhookEvents) return [];
            if (events.has(String(v.providerEventId))) return [];
            events.add(String(v.providerEventId));
            return [{ id: 'e' }];
          },
        }),
      }),
    }),
    update: () => ({ set: () => ({ where: () => Object.assign(Promise.resolve(), { returning: async () => [] }) }) }),
  };
  const platformDb = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ config: { stores: { apple: appleCfg } } }] }) }) }) };
  const subs = { getSubscription: async () => ({ providerSubscriptionId: null, status: 'active' }), notifyChanged: (_a: string, u: string) => changed.push(u) };
  const notifications = { notify: async (m: Record<string, unknown>) => { mails.push(m); return 'sent'; }, planDisplayName: async (_a: string, t: string) => t };
  const service = new StoreService(db as never, platformDb as never, subs as never, notifications as never, 'p'.repeat(32), silent, { appleRootPem: ROOT, now: () => NOW });
  return { service, grants, mails, changed };
}

describe('an App Store purchase', () => {
  it('reported with its signed transaction becomes a live grant for the account it names', async () => {
    const h = harness();
    const out = await h.service.reportApple('demoapp', USER, { signedTransaction: await sign(tx()) });
    assert.deepEqual(out.grants.map((g) => [g.tier, g.kind, g.status]), [['alles', 'subscription', 'active']]);
    assert.equal(h.grants[0].externalId, '2000000000');
    assert.equal(h.grants[0].billingCycle, 'yearly');
    assert.equal(h.mails[0].key, 'subscription.started');
    assert.equal((h.mails[0].vars as Record<string, unknown>).storeName, 'App Store');
    assert.deepEqual(h.changed, [USER]);
  });

  it('naming ANOTHER account is refused', async () => {
    const h = harness();
    await assert.rejects(h.service.reportApple('demoapp', OTHER, { signedTransaction: await sign(tx()) }), /another account/);
  });

  it('for another app, or an unmapped product, is refused', async () => {
    const h = harness();
    await assert.rejects(h.service.reportApple('demoapp', USER, { signedTransaction: await sign(tx({ bundleId: 'com.evil.app' })) }), /not for this app/);
    await assert.rejects(h.service.reportApple('demoapp', USER, { signedTransaction: await sign(tx({ productId: 'com.demoapp.coins' })) }), /not mapped/);
  });

  it('bought for good is a lifetime grant', async () => {
    const h = harness();
    await h.service.reportApple('demoapp', USER, { signedTransaction: await sign(tx({ type: 'Non-Consumable', productId: 'com.demoapp.alles.forever', expiresDate: undefined })) });
    assert.deepEqual([h.grants[0].kind, h.grants[0].expiresAt, h.grants[0].billingCycle], ['lifetime', null, null]);
    assert.equal(h.mails[0].key, 'purchase.lifetime');
  });

  it('a REFUND notification revokes it, once however often Apple sends it', async () => {
    const h = harness();
    await h.service.reportApple('demoapp', USER, { signedTransaction: await sign(tx()) });
    const payload = await sign({
      notificationType: 'REFUND', notificationUUID: 'n-1', signedDate: NOW.getTime(),
      data: { bundleId: BUNDLE, environment: 'Production', signedTransactionInfo: await sign(tx({ revocationDate: NOW.getTime() })) },
    });
    assert.deepEqual(await h.service.appleNotification('demoapp', payload), { handled: true });
    assert.equal(h.grants[0].status, 'revoked');
    assert.ok(h.mails.some((m) => m.key === 'subscription.ended'));
    assert.deepEqual(await h.service.appleNotification('demoapp', payload), { handled: true, reason: 'duplicate' });
  });

  it('a notification signed by anyone but Apple is refused', async () => {
    const h = harness();
    const other = new StoreService({} as never, {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ config: { stores: { apple: appleCfg } } }] }) }) }),
    } as never, {} as never, {} as never, 'p'.repeat(32), silent, { appleRootPem: fixture('other-root.pem'), now: () => NOW });
    await assert.rejects(other.appleNotification('demoapp', await sign({ notificationType: 'TEST', notificationUUID: 'x', signedDate: 1, data: { bundleId: BUNDLE, environment: 'Production' } })), /did not confirm/);
    void h;
  });
});

describe('a store product', () => {
  it('maps to its tier and term, a Google base plan included', () => {
    const products = { alles: { monthly: 'alles_sub:monthly', yearly: 'alles_sub:yearly', once: 'alles_forever' } };
    assert.deepEqual(productLookup(products, 'alles_sub', 'yearly'), { tier: 'alles', cycle: 'yearly' });
    assert.deepEqual(productLookup(products, 'alles_forever'), { tier: 'alles', cycle: 'once' });
    assert.equal(productLookup(products, 'nope'), null);
  });
});
