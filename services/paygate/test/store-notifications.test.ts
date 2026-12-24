/**
 * Anybody can call the addresses the stores notify. A call is told from a
 * notification before anything costly is done for it.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { afterEach, describe, it, mock } from 'node:test';
import { AppError, sealAppStoresConfig } from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';
import { StoreService } from '../src/services/store-service.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const PASSWORD = 'p'.repeat(32);
const products = { pro: { once: 'pro_forever' } };
const stored = sealAppStoresConfig({
  apple: { bundleId: 'com.demo', issuerId: 'i', keyId: 'k', privateKey: 'key', products },
  google: { packageName: 'com.demo', serviceAccountJson: '{"client_email":"a@example.com","private_key":"k"}', pushToken: 'right-token', products },
}, PASSWORD);

function service(stores = stored) {
  const platformDb = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ config: { stores } }] }) }) }) };
  const db = { insert: () => ({ values: () => ({ onConflictDoNothing: () => ({ returning: async () => [{ id: '1' }] }) }) }) };
  return new StoreService(db as never, platformDb as never, {} as never, {} as never, PASSWORD, silent);
}
const push = (n: Record<string, unknown>) => ({ message: { messageId: 'm1', data: Buffer.from(JSON.stringify({ packageName: 'com.demo', eventTimeMillis: '1', ...n })).toString('base64') } });
const derived = () => mock.method(crypto, 'scryptSync');
const refused = (err: unknown) => err instanceof AppError && err.statusCode === 401;

describe('a call that is no notification', () => {
  afterEach(() => mock.restoreAll());

  it('opens none of an App Store app\'s secrets', async () => {
    const scrypt = derived();
    for (let i = 0; i < 3; i += 1) await assert.rejects(service().appleNotification('demo', 'a.b.c'), refused);
    assert.equal(scrypt.mock.callCount(), 0);
  });

  it('opens the push token of a Google app once, however often it comes', async () => {
    const stores = service();
    const scrypt = derived();
    for (const token of ['wrong', 'right-toke', '', undefined]) await assert.rejects(stores.googleNotification('demo', push({ testNotification: {} }), { token }), refused);
    assert.equal(scrypt.mock.callCount(), 1);
    assert.deepEqual(await stores.googleNotification('demo', push({ testNotification: {} }), { token: 'right-token' }), { handled: true, reason: 'test' });
    assert.equal(scrypt.mock.callCount(), 1);
  });

  it('opens nothing at all where the push is signed', async () => {
    const stores = service({ google: { ...stored.google!, pubsubAudience: 'https://pay.example.com/webhooks/google/demo' } });
    const scrypt = derived();
    await assert.rejects(stores.googleNotification('demo', push({ testNotification: {} }), { token: 'right-token' }), refused);
    assert.equal(scrypt.mock.callCount(), 0);
  });

  it('does not try a secret again that does not open', async () => {
    const stores = new StoreService({} as never, { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ config: { stores: stored } }] }) }) }) } as never, {} as never, {} as never, 'q'.repeat(32), silent);
    const scrypt = derived();
    for (let i = 0; i < 3; i += 1) await assert.rejects(stores.googleNotification('demo', push({ testNotification: {} }), { token: 'x' }), /did not decrypt/);
    assert.equal(scrypt.mock.callCount(), 1);
  });
});
