/** What Apple and Google send, made up: signed with the test chain, answered by a fake API. */
import { X509Certificate, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CompactSign, importPKCS8 } from 'jose';
import type { Logger, StoredStoresConfig } from '@saas-stack/shared';
import { sealAppStoresConfig } from '@saas-stack/shared';
import { StoreService } from '../../src/services/store-service.js';
import type { TestDatabase } from './database.js';

const fixture = (name: string) => readFileSync(resolve(__dirname, '../fixtures/stores', name), 'utf8');
const ROOT = fixture('root.pem');
const CHAIN = [fixture('leaf.pem'), fixture('intermediate.pem'), ROOT];
const leafKey = importPKCS8(fixture('leaf.key'), 'ES256');
const der64 = (pem: string) => Buffer.from(new X509Certificate(pem).raw).toString('base64');

export const NOW = new Date(new Date(new X509Certificate(fixture('leaf.pem')).validFrom).getTime() + 30 * 86_400_000);
export const BUNDLE = 'com.demoapp.app';
export const APP = 'demoapp';
export const USERS = Array.from({ length: 8 }, (_, i) => `${i}1111111-2222-4333-8444-555555555555`);
export const HOUR = 3_600_000;

export async function sign(payload: object): Promise<string> {
  return new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
    .setProtectedHeader({ alg: 'ES256', x5c: CHAIN.map(der64) })
    .sign(await leafKey);
}

/** A purchase for good, signed `at` hours from now. */
export const lifetime = (at: number, over: Record<string, unknown> = {}) => ({
  transactionId: '2000000000', originalTransactionId: '2000000000', bundleId: BUNDLE, productId: 'pro.forever', type: 'Non-Consumable',
  purchaseDate: NOW.getTime() - 48 * HOUR, inAppOwnershipType: 'PURCHASED', signedDate: NOW.getTime() + at * HOUR, environment: 'Production', ...over,
});
/** A month, signed `at` hours from now. */
export const month = (at: number, over: Record<string, unknown> = {}) => lifetime(at, {
  productId: 'pro.month', type: 'Auto-Renewable Subscription', expiresDate: NOW.getTime() + 240 * HOUR, ...over,
});

let count = 0;
export async function notification(type: string, tx: Record<string, unknown>, over: Record<string, unknown> = {}): Promise<string> {
  count += 1;
  return sign({
    notificationType: type, notificationUUID: `n-${count}`, signedDate: tx.signedDate,
    data: { bundleId: BUNDLE, environment: tx.environment, signedTransactionInfo: await sign(tx) }, ...over,
  });
}

const products = { pro: { monthly: 'pro.month', once: 'pro.forever' } };
const PASSWORD = 'p'.repeat(32);
const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;

export interface FakeStores {
  service: StoreService;
  stores: StoredStoresConfig;
  /** Answers by path; anything else is a 500. */
  answers: Map<string, unknown>;
  asked: string[];
  mails: string[];
}

export function fakeStores(database: TestDatabase, options: { appleKey?: boolean } = {}): FakeStores {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const stores = sealAppStoresConfig({
    apple: { bundleId: BUNDLE, issuerId: 'i', keyId: 'k', products, ...(options.appleKey ? { privateKey: fixture('leaf.key') } : {}) },
    google: { packageName: BUNDLE, serviceAccountJson: JSON.stringify({ client_email: 'a@example.com', private_key: rsa.privateKey }), pushToken: 'push-token-push-token', products },
  }, PASSWORD);
  const answers = new Map<string, unknown>([['/token', { access_token: 't', expires_in: 3600 }]]);
  const asked: string[] = [];
  const mails: string[] = [];
  const answer = (async (input: string | URL) => {
    const { pathname } = new URL(String(input));
    asked.push(pathname);
    const key = [...answers.keys()].find((k) => (k === '/token' ? pathname === k : pathname.includes(k)));
    return key === undefined ? new Response('{}', { status: 500 }) : new Response(JSON.stringify(answers.get(key)), { status: 200 });
  }) as typeof fetch;
  const platformDb = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ config: { stores } }] }), then: (done: (rows: unknown[]) => void) => done([{ appId: APP, config: { stores } }]) }) }) };
  const subscriptions = { getSubscription: async () => ({ providerSubscriptionId: null, status: 'active' }), notifyChanged: () => undefined };
  const notifications = { notify: async (m: { key: string }) => { mails.push(m.key); return 'sent'; }, planDisplayName: async (_a: string, t: string) => t };
  const service = new StoreService(database.db, platformDb as never, subscriptions as never, notifications as never, PASSWORD, silent, { appleRootPem: ROOT, now: () => NOW, fetch: answer });
  return { service, stores, answers, asked, mails };
}

/** A Google developer notification as Pub/Sub pushes it. */
export function push(notice: Record<string, unknown>) {
  count += 1;
  return [
    { message: { messageId: `m-${count}`, data: Buffer.from(JSON.stringify({ packageName: BUNDLE, eventTimeMillis: '1', ...notice })).toString('base64') } },
    { token: 'push-token-push-token' },
  ] as const;
}
