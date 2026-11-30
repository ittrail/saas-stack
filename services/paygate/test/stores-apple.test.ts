/**
 * App Store signed data and the App Store Server API, checked without Apple.
 *
 *   cd services/paygate && npx tsx --test test/stores-apple.test.ts
 *
 * The chain in fixtures/stores/ is a THROWAWAY copy of Apple's shape (P-384
 * root → P-384 intermediate with Apple's intermediate marker → P-256 leaf
 * with the receipt-signing marker), made by fixtures/stores/generate.sh. The
 * tests sign real-shaped payloads with its leaf and verify them with the
 * test root pinned instead of Apple Root CA – G3. The clock is the leaf's
 * notBefore + 30 days, so a regenerated chain needs no edits here.
 */

import assert from 'node:assert/strict';
import crypto, { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { CompactSign, decodeProtectedHeader, decodeJwt, importPKCS8, importSPKI, jwtVerify } from 'jose';
import {
  APPLE_INTERMEDIATE_MARKER_OID,
  APPLE_LEAF_MARKER_OID,
  APPLE_ROOT_CA_G3_PEM,
  APPLE_ROOT_CA_G3_SHA256,
  AppStoreApiError,
  AppStoreClient,
  appleTransactionToGrant,
  decodeAppleNotification,
  verifyAppleJws,
  x509ExtensionOids,
  type AppleRenewalInfo,
  type AppleTransaction,
} from '../src/stores/index.js';

const fixture = (name: string) => readFileSync(resolve(__dirname, 'fixtures/stores', name), 'utf8');
const ROOT = fixture('root.pem');
const OTHER_ROOT = fixture('other-root.pem');
const INTERMEDIATE = fixture('intermediate.pem');
const INTERMEDIATE_NO_OID = fixture('intermediate-no-oid.pem');
const LEAF = fixture('leaf.pem');
const LEAF_NO_OID = fixture('leaf-no-oid.pem');
const leafKey = importPKCS8(fixture('leaf.key'), 'ES256');

const DAY = 86_400_000;
const leafCert = new X509Certificate(LEAF);
const NOW = new Date(new Date(leafCert.validFrom).getTime() + 30 * DAY);
const T = NOW.getTime();
const BUNDLE = 'com.example.studio';

const der64 = (pem: string) => Buffer.from(new X509Certificate(pem).raw).toString('base64');
const CHAIN = [LEAF, INTERMEDIATE, ROOT];
const pinned = { rootPem: ROOT, now: NOW };

async function sign(payload: object, chain: string[] = CHAIN): Promise<string> {
  return new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
    .setProtectedHeader({ alg: 'ES256', x5c: chain.map(der64) })
    .sign(await leafKey);
}

/** A JWSTransactionDecodedPayload as Apple documents it, for a monthly renewal. */
function transaction(over: Partial<AppleTransaction> = {}): AppleTransaction {
  return {
    transactionId: '2000000987654321',
    originalTransactionId: '2000000900000001',
    webOrderLineItemId: '2000000077777777',
    bundleId: BUNDLE,
    productId: 'com.example.studio.pro.monthly',
    subscriptionGroupIdentifier: '21456789',
    purchaseDate: T - 5 * DAY,
    originalPurchaseDate: T - 95 * DAY,
    expiresDate: T + 25 * DAY,
    quantity: 1,
    type: 'Auto-Renewable Subscription',
    appAccountToken: '00000000-0000-4000-8000-000000000001',
    inAppOwnershipType: 'PURCHASED',
    signedDate: T,
    environment: 'Production',
    transactionReason: 'RENEWAL',
    storefront: 'AUT',
    storefrontId: '143445',
    price: 9990,
    currency: 'EUR',
    appTransactionId: '704512345678901234',
    ...over,
  };
}

/** A JWSRenewalInfoDecodedPayload that will renew. */
function renewalInfo(over: Partial<AppleRenewalInfo> = {}): AppleRenewalInfo {
  return {
    originalTransactionId: '2000000900000001',
    autoRenewProductId: 'com.example.studio.pro.monthly',
    productId: 'com.example.studio.pro.monthly',
    autoRenewStatus: 1,
    signedDate: T,
    environment: 'Production',
    recentSubscriptionStartDate: T - 95 * DAY,
    renewalDate: T + 25 * DAY,
    renewalPrice: 9990,
    currency: 'EUR',
    ...over,
  };
}

describe('the pinned Apple root', () => {
  it('is Apple Root CA – G3 with the fingerprint in the comment', () => {
    const root = new X509Certificate(APPLE_ROOT_CA_G3_PEM);
    assert.equal(root.fingerprint256, APPLE_ROOT_CA_G3_SHA256);
    assert.match(root.subject, /CN=Apple Root CA - G3/);
    assert.equal(root.ca, true);
  });

  it('reads extension OIDs from the DER, so the markers are found where they belong', () => {
    assert.ok(x509ExtensionOids(new X509Certificate(LEAF).raw).includes(APPLE_LEAF_MARKER_OID));
    assert.ok(x509ExtensionOids(new X509Certificate(INTERMEDIATE).raw).includes(APPLE_INTERMEDIATE_MARKER_OID));
    assert.ok(!x509ExtensionOids(new X509Certificate(LEAF_NO_OID).raw).includes(APPLE_LEAF_MARKER_OID));
    const rootOids = x509ExtensionOids(new X509Certificate(APPLE_ROOT_CA_G3_PEM).raw);
    assert.deepEqual(rootOids.sort(), ['2.5.29.14', '2.5.29.15', '2.5.29.19'], "Apple's root: SKI, key usage, basic constraints");
  });
});

describe('verifying signed data', () => {
  it('returns the payload of a JWS whose chain ends in the pinned root', async () => {
    const tx = await verifyAppleJws<AppleTransaction>(await sign(transaction()), pinned);
    assert.equal(tx.transactionId, '2000000987654321');
    assert.equal(tx.bundleId, BUNDLE);
  });

  it('refuses the test chain against the real Apple root (the default pin)', async () => {
    await assert.rejects(verifyAppleJws(await sign(transaction()), { now: NOW }), /does not end in the pinned root/);
  });

  it('refuses a chain that ends in a different root', async () => {
    await assert.rejects(verifyAppleJws(await sign(transaction()), { rootPem: OTHER_ROOT, now: NOW }), /does not end in the pinned root/);
    // The attacker's root in the chain AND pinned: the intermediate is not its child.
    await assert.rejects(
      verifyAppleJws(await sign(transaction(), [LEAF, INTERMEDIATE, OTHER_ROOT]), { rootPem: OTHER_ROOT, now: NOW }),
      /intermediate is not signed by the root/,
    );
  });

  it('refuses a leaf or an intermediate without Apple\'s marker extension', async () => {
    await assert.rejects(verifyAppleJws(await sign(transaction(), [LEAF_NO_OID, INTERMEDIATE, ROOT]), pinned), /leaf lacks Apple's marker 1\.2\.840\.113635\.100\.6\.11\.1/);
    await assert.rejects(verifyAppleJws(await sign(transaction(), [LEAF, INTERMEDIATE_NO_OID, ROOT]), pinned), /intermediate lacks Apple's marker 1\.2\.840\.113635\.100\.6\.2\.1/);
  });

  it('refuses a tampered payload', async () => {
    const [h, , s] = (await sign(transaction())).split('.');
    const forged = Buffer.from(JSON.stringify(transaction({ productId: 'com.example.studio.max.yearly' }))).toString('base64url');
    await assert.rejects(verifyAppleJws(`${h}.${forged}.${s}`, pinned), /signature does not verify/);
  });

  it('refuses an expired leaf, and one not yet valid', async () => {
    const jws = await sign(transaction());
    const afterLeaf = new Date(new Date(leafCert.validTo).getTime() + DAY);
    await assert.rejects(verifyAppleJws(jws, { rootPem: ROOT, now: afterLeaf }), /leaf certificate is not valid/);
    const beforeLeaf = new Date(new Date(leafCert.validFrom).getTime() - DAY);
    await assert.rejects(verifyAppleJws(jws, { rootPem: ROOT, now: beforeLeaf }), /leaf certificate is not valid/);
  });

  it('refuses a chain of the wrong length, a missing x5c and garbage', async () => {
    await assert.rejects(verifyAppleJws(await sign(transaction(), [LEAF, INTERMEDIATE]), pinned), /exactly three certificates/);
    const bare = await new CompactSign(new TextEncoder().encode('{}')).setProtectedHeader({ alg: 'ES256' }).sign(await leafKey);
    await assert.rejects(verifyAppleJws(bare, pinned), /exactly three certificates/);
    await assert.rejects(verifyAppleJws('not-a-jws', pinned), /not a compact JWS/);
  });

  it('refuses a JWS signed by a key other than the leaf\'s', async () => {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const jws = await new CompactSign(new TextEncoder().encode(JSON.stringify(transaction())))
      .setProtectedHeader({ alg: 'ES256', x5c: CHAIN.map(der64) })
      .sign(await importPKCS8(privateKey, 'ES256'));
    await assert.rejects(verifyAppleJws(jws, pinned), /signature does not verify/);
  });
});

describe('a transaction becomes a grant', () => {
  it('an auto-renewable subscription in its paid period is active', () => {
    const g = appleTransactionToGrant(transaction(), renewalInfo(), NOW);
    assert.deepEqual(g, {
      externalId: '2000000900000001',
      latestTransactionId: '2000000987654321',
      productId: 'com.example.studio.pro.monthly',
      kind: 'subscription',
      status: 'active',
      expiresAt: new Date(T + 25 * DAY),
      autoRenew: true,
      ownership: 'purchased',
      environment: 'production',
      appAccountToken: '00000000-0000-4000-8000-000000000001',
      bundleId: BUNDLE,
    });
  });

  it('a lapsed payment inside the grace period is grace, and access runs to the grace end', () => {
    const g = appleTransactionToGrant(
      transaction({ expiresDate: T - DAY }),
      renewalInfo({ isInBillingRetryPeriod: true, gracePeriodExpiresDate: T + 5 * DAY, expirationIntent: 2 }),
      NOW,
    );
    assert.equal(g.status, 'grace');
    assert.deepEqual(g.expiresAt, new Date(T + 5 * DAY));
  });

  it('a lapsed payment after the grace period is billing retry, with the lapsed expiry', () => {
    const g = appleTransactionToGrant(
      transaction({ expiresDate: T - 10 * DAY }),
      renewalInfo({ isInBillingRetryPeriod: true, gracePeriodExpiresDate: T - 4 * DAY, expirationIntent: 2 }),
      NOW,
    );
    assert.equal(g.status, 'billing_retry');
    assert.deepEqual(g.expiresAt, new Date(T - 10 * DAY));
  });

  it('a subscription past its expiry and not retrying is expired', () => {
    const g = appleTransactionToGrant(transaction({ expiresDate: T - DAY }), renewalInfo({ autoRenewStatus: 0, expirationIntent: 1 }), NOW);
    assert.equal(g.status, 'expired');
    assert.equal(g.autoRenew, false);
    assert.equal(appleTransactionToGrant(transaction({ expiresDate: T }), undefined, NOW).status, 'expired', 'expiry at now is over');
  });

  it('a refunded transaction is revoked, whatever its dates say', () => {
    const g = appleTransactionToGrant(transaction({ revocationDate: T - DAY, revocationReason: 0 }), renewalInfo(), NOW);
    assert.equal(g.status, 'revoked');
  });

  it('a family-shared purchase says so, and a sandbox one says that', () => {
    const g = appleTransactionToGrant(transaction({ inAppOwnershipType: 'FAMILY_SHARED', environment: 'Sandbox', appAccountToken: undefined }), renewalInfo({ environment: 'Sandbox' }), NOW);
    assert.equal(g.ownership, 'family_shared');
    assert.equal(g.environment, 'sandbox');
    assert.equal(g.appAccountToken, null);
  });

  it('a non-consumable is a lifetime grant with no expiry', () => {
    const g = appleTransactionToGrant(
      transaction({ type: 'Non-Consumable', productId: 'com.example.studio.lifetime', expiresDate: undefined, subscriptionGroupIdentifier: undefined, transactionReason: 'PURCHASE' }),
      undefined,
      NOW,
    );
    assert.equal(g.kind, 'lifetime');
    assert.equal(g.status, 'active');
    assert.equal(g.expiresAt, null);
    assert.equal(g.autoRenew, null);
    assert.equal(appleTransactionToGrant(transaction({ type: 'Non-Consumable', expiresDate: undefined, revocationDate: T }), undefined, NOW).status, 'revoked');
  });

  it('refuses consumables and non-renewing subscriptions, and a renewal info of another subscription', () => {
    assert.throws(() => appleTransactionToGrant(transaction({ type: 'Consumable' }), undefined, NOW), /not an entitlement/);
    assert.throws(() => appleTransactionToGrant(transaction({ type: 'Non-Renewing Subscription' }), undefined, NOW), /not an entitlement/);
    assert.throws(() => appleTransactionToGrant(transaction(), renewalInfo({ originalTransactionId: '999' }), NOW), /another original transaction/);
  });

  it('maps a verified signed transaction end to end', async () => {
    const tx = await verifyAppleJws<AppleTransaction>(await sign(transaction()), pinned);
    const rn = await verifyAppleJws<AppleRenewalInfo>(await sign(renewalInfo()), pinned);
    assert.equal(appleTransactionToGrant(tx, rn, NOW).status, 'active');
  });
});

describe('a Server Notification V2', () => {
  async function notification(over: Record<string, unknown> = {}, data: Record<string, unknown> = {}) {
    return sign({
      notificationType: 'DID_RENEW',
      notificationUUID: '002e14d5-51f5-4503-b5a8-c3a1af68eb20',
      version: '2.0',
      signedDate: T,
      data: {
        appAppleId: 1234567890,
        bundleId: BUNDLE,
        bundleVersion: '42',
        environment: 'Production',
        signedTransactionInfo: await sign(transaction()),
        signedRenewalInfo: await sign(renewalInfo()),
        status: 1,
        ...data,
      },
      ...over,
    });
  }

  it('verifies the outer and the inner JWS and returns all three', async () => {
    const n = await decodeAppleNotification(await notification(), { ...pinned, bundleId: BUNDLE });
    assert.equal(n.notificationType, 'DID_RENEW');
    assert.equal(n.notificationUUID, '002e14d5-51f5-4503-b5a8-c3a1af68eb20');
    assert.equal(n.signedDate, T);
    assert.equal(n.data.environment, 'Production');
    assert.equal(n.data.status, 1);
    assert.equal(n.transaction?.transactionId, '2000000987654321');
    assert.equal(n.renewal?.autoRenewStatus, 1);
    assert.equal(appleTransactionToGrant(n.transaction!, n.renewal, NOW).status, 'active');
  });

  it("refuses another app's notification, and another app's transaction inside ours", async () => {
    await assert.rejects(decodeAppleNotification(await notification(), { ...pinned, bundleId: 'com.other.app' }), /not com\.other\.app/);
    const smuggled = await notification({}, { signedTransactionInfo: await sign(transaction({ bundleId: 'com.other.app' })) });
    await assert.rejects(decodeAppleNotification(smuggled, { ...pinned, bundleId: BUNDLE }), /transaction is for bundle com\.other\.app/);
  });

  it('refuses a tampered inner transaction', async () => {
    const [h, , s] = (await sign(transaction())).split('.');
    const forged = `${h}.${Buffer.from(JSON.stringify(transaction({ expiresDate: T + 999 * DAY }))).toString('base64url')}.${s}`;
    await assert.rejects(decodeAppleNotification(await notification({}, { signedTransactionInfo: forged }), { ...pinned, bundleId: BUNDLE }), /signature does not verify/);
  });

  it('refuses the other environment when one is expected', async () => {
    await assert.rejects(decodeAppleNotification(await notification(), { ...pinned, bundleId: BUNDLE, environment: 'sandbox' }), /from Production, expected sandbox/);
  });

  it('reads a TEST notification, which carries no transaction', async () => {
    const test = await sign({ notificationType: 'TEST', notificationUUID: 'u-test', signedDate: T, version: '2.0', data: { bundleId: BUNDLE, environment: 'Sandbox' } });
    const n = await decodeAppleNotification(test, { ...pinned, bundleId: BUNDLE });
    assert.equal(n.notificationType, 'TEST');
    assert.equal(n.transaction, undefined);
    assert.equal(n.renewal, undefined);
  });

  it("takes a SUMMARY notification's app fields from its summary", async () => {
    const summary = await sign({
      notificationType: 'RENEWAL_EXTENSION', subtype: 'SUMMARY', notificationUUID: 'u-sum', signedDate: T, version: '2.0',
      summary: { requestIdentifier: 'r1', environment: 'Production', appAppleId: 1234567890, bundleId: BUNDLE, productId: 'p', storefrontCountryCodes: ['AUT'], succeededCount: 3, failedCount: 0 },
    });
    const n = await decodeAppleNotification(summary, { ...pinned, bundleId: BUNDLE });
    assert.equal(n.subtype, 'SUMMARY');
    assert.equal(n.data.bundleId, BUNDLE);
    assert.equal(n.summary?.succeededCount, 3);
  });
});

describe('the App Store Server API client', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const base = { issuerId: '57246542-96fe-1a63-e053-0824d011072a', keyId: '2X9R4HXF34', privateKey, bundleId: BUNDLE };

  type Call = { url: URL; auth: string | null };
  function fakeFetch(answer: (url: URL) => { status: number; body: unknown }) {
    const calls: Call[] = [];
    const fn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
      const { status, body } = answer(url);
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    return { calls, fn };
  }

  it('signs an ES256 JWT Apple accepts: kid, typ, iss, aud, bid, at most an hour', async () => {
    const fx = fakeFetch(() => ({ status: 200, body: { signedTransactionInfo: 'jws' } }));
    const client = new AppStoreClient({ ...base, environment: 'production', fetch: fx.fn });
    await client.getTransactionInfo('2000000987654321');
    const token = fx.calls[0].auth!.replace(/^Bearer /, '');
    const header = decodeProtectedHeader(token);
    assert.deepEqual(header, { alg: 'ES256', kid: '2X9R4HXF34', typ: 'JWT' });
    const { payload } = await jwtVerify(token, await importSPKI(publicKey, 'ES256'), { issuer: base.issuerId, audience: 'appstoreconnect-v1' });
    assert.equal(payload.bid, BUNDLE);
    assert.ok(payload.exp! - payload.iat! <= 3600 && payload.exp! > payload.iat!);

    await client.getTransactionInfo('2000000987654321');
    assert.equal(fx.calls[1].auth, fx.calls[0].auth, 'the token is reused while it is fresh');
    assert.equal(fx.calls[0].url.href, 'https://api.storekit.itunes.apple.com/inApps/v1/transactions/2000000987654321');
  });

  it('a transaction production does not know is asked of the sandbox', async () => {
    const fx = fakeFetch((url) => url.host === 'api.storekit.itunes.apple.com'
      ? { status: 404, body: { errorCode: 4040010, errorMessage: 'Transaction id not found.' } }
      : { status: 200, body: { signedTransactionInfo: 'sandbox-jws' } });
    const client = new AppStoreClient({ ...base, fetch: fx.fn });
    assert.equal(await client.getTransactionInfo('2000000111'), 'sandbox-jws');
    assert.deepEqual(fx.calls.map((c) => c.url.host), ['api.storekit.itunes.apple.com', 'api.storekit-sandbox.itunes.apple.com']);
  });

  it('a client pinned to production reports the 404 instead', async () => {
    const fx = fakeFetch(() => ({ status: 404, body: { errorCode: 4040010, errorMessage: 'Transaction id not found.' } }));
    const client = new AppStoreClient({ ...base, environment: 'production', fetch: fx.fn });
    await assert.rejects(client.getTransactionInfo('1'), (err: unknown) => {
      assert.ok(err instanceof AppStoreApiError);
      assert.equal(err.status, 404);
      assert.equal(err.errorCode, 4040010);
      assert.equal(err.environment, 'production');
      return true;
    });
    assert.equal(fx.calls.length, 1);
  });

  it('follows the history revision by revision, in the environment that answered', async () => {
    const fx = fakeFetch((url) => {
      if (url.host === 'api.storekit.itunes.apple.com') return { status: 404, body: { errorCode: 4040010 } };
      const revision = url.searchParams.get('revision');
      return revision === null
        ? { status: 200, body: { revision: 'rev-1', hasMore: true, bundleId: BUNDLE, environment: 'Sandbox', signedTransactions: ['t1', 't2'] } }
        : { status: 200, body: { revision: 'rev-2', hasMore: false, bundleId: BUNDLE, environment: 'Sandbox', signedTransactions: ['t3'] } };
    });
    const client = new AppStoreClient({ ...base, fetch: fx.fn });
    assert.deepEqual(await client.getTransactionHistory('2000000900000001'), ['t1', 't2', 't3']);
    assert.deepEqual(
      fx.calls.map((c) => `${c.url.host}${c.url.pathname}${c.url.search}`),
      [
        'api.storekit.itunes.apple.com/inApps/v2/history/2000000900000001',
        'api.storekit-sandbox.itunes.apple.com/inApps/v2/history/2000000900000001',
        'api.storekit-sandbox.itunes.apple.com/inApps/v2/history/2000000900000001?revision=rev-1',
      ],
    );
  });

  it('flattens every group\'s last transactions from the subscription statuses', async () => {
    const fx = fakeFetch(() => ({
      status: 200,
      body: {
        environment: 'Production', bundleId: BUNDLE, appAppleId: 1234567890,
        data: [
          { subscriptionGroupIdentifier: '21456789', lastTransactions: [{ originalTransactionId: '2000000900000001', status: 1, signedTransactionInfo: 'tx-a', signedRenewalInfo: 'rn-a' }] },
          { subscriptionGroupIdentifier: '21456790', lastTransactions: [{ originalTransactionId: '2000000900000002', status: 4, signedTransactionInfo: 'tx-b', signedRenewalInfo: 'rn-b' }] },
        ],
      },
    }));
    const client = new AppStoreClient({ ...base, environment: 'production', fetch: fx.fn });
    const statuses = await client.getAllSubscriptionStatuses('2000000900000001');
    assert.equal(fx.calls[0].url.pathname, '/inApps/v1/subscriptions/2000000900000001');
    assert.deepEqual(statuses, [
      { subscriptionGroupIdentifier: '21456789', originalTransactionId: '2000000900000001', status: 1, signedTransactionInfo: 'tx-a', signedRenewalInfo: 'rn-a' },
      { subscriptionGroupIdentifier: '21456790', originalTransactionId: '2000000900000002', status: 4, signedTransactionInfo: 'tx-b', signedRenewalInfo: 'rn-b' },
    ]);
  });

  it('refuses to start without its credentials, and never puts the key in an error', async () => {
    assert.throws(() => new AppStoreClient({ ...base, keyId: '' }), /needs keyId/);
    const broken = new AppStoreClient({ ...base, privateKey: '-----BEGIN PRIVATE KEY-----\nc2VjcmV0LWtleS1tYXRlcmlhbA==\n-----END PRIVATE KEY-----', environment: 'production', fetch: fakeFetch(() => ({ status: 200, body: {} })).fn });
    await assert.rejects(broken.getTransactionInfo('1'), (err: Error) => {
      assert.match(err.message, /does not import/);
      assert.ok(!err.message.includes('c2VjcmV0'));
      return true;
    });
    assert.equal(decodeJwt(await new AppStoreClient({ ...base }).authToken()).iss, base.issuerId);
  });
});
