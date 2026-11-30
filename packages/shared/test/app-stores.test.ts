/**
 * Order S15: an app's App Store and Google Play credentials are sealed like
 * the SMTP password, redacted on every read, and sticky when omitted.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  sealAppStoresConfig, redactStoresConfig, openStoreSecret, STORE_SECRET_REDACTED, StoreSecretNotEncryptableError,
} from '../src/app-stores.js';
import { redactAppConfig } from '../src/app-smtp.js';

const PASSWORD = 'p'.repeat(32);
const declared = {
  apple: { bundleId: 'com.demoapp.app', issuerId: 'iss', keyId: 'KEY', privateKey: '-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY-----', products: { alles: { yearly: 'com.demoapp.alles.y' } } },
  google: { packageName: 'com.demoapp.app', serviceAccountJson: '{"client_email":"x"}', pushToken: 't'.repeat(24), products: { alles: { yearly: 'alles:yearly' } } },
};

describe('store credentials', () => {
  it('are sealed, never stored in the clear, and open again with the same password', () => {
    const stored = sealAppStoresConfig(declared, PASSWORD);
    const text = JSON.stringify(stored);
    assert.doesNotMatch(text, /BEGIN PRIVATE KEY|client_email|tttttttt/);
    assert.equal(openStoreSecret(stored.apple!.privateKeyEnc!, PASSWORD), declared.apple.privateKey);
    assert.equal(openStoreSecret(stored.google!.serviceAccountJsonEnc!, PASSWORD), declared.google.serviceAccountJson);
    assert.deepEqual(stored.apple!.products, declared.apple.products);
  });

  it('are kept when a declaration omits them or echoes the marker', () => {
    const stored = sealAppStoresConfig(declared, PASSWORD);
    const { privateKey: _a, ...appleNoKey } = declared.apple;
    const again = sealAppStoresConfig({ apple: appleNoKey, google: { ...declared.google, serviceAccountJson: STORE_SECRET_REDACTED, pushToken: undefined } }, PASSWORD, stored);
    assert.equal(again.apple!.privateKeyEnc, stored.apple!.privateKeyEnc);
    assert.equal(again.google!.serviceAccountJsonEnc, stored.google!.serviceAccountJsonEnc);
    assert.equal(again.google!.pushTokenEnc, stored.google!.pushTokenEnc);
  });

  it('are refused without an encryption password', () => {
    assert.throws(() => sealAppStoresConfig(declared, ''), StoreSecretNotEncryptableError);
  });

  it('read back as the marker, through redactAppConfig too', () => {
    const stored = sealAppStoresConfig(declared, PASSWORD);
    const redacted = redactStoresConfig(stored) as typeof declared;
    assert.equal(redacted.apple.privateKey, STORE_SECRET_REDACTED);
    assert.equal(redacted.google.serviceAccountJson, STORE_SECRET_REDACTED);
    assert.ok(!('privateKeyEnc' in (redacted.apple as object)));
    const app = redactAppConfig({ stores: stored }) as { stores: typeof declared };
    assert.equal(app.stores.google.pushToken, STORE_SECRET_REDACTED);
  });
});
