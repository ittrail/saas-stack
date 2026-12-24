/**
 * Google Play: the Developer API client, RTDN parsing, the Pub/Sub push token
 * and the purchase → grant mapping, checked without Google.
 *
 *   cd services/paygate && npx tsx --test test/stores-google.test.ts
 *
 * The service account and the OIDC signing key are generated per run; the
 * notification and purchase bodies are shaped like the documented ones.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { SignJWT, decodeProtectedHeader, exportJWK, generateKeyPair, importSPKI, jwtVerify } from 'jose';
import {
  ANDROID_PUBLISHER_SCOPE,
  GooglePlayApiError,
  GooglePlayClient,
  googleProductToGrant,
  googleSubscriptionToGrant,
  parseRtdn,
  verifyPubSubPush,
  type GoogleProductPurchase,
  type GoogleSubscriptionPurchaseV2,
} from '../src/stores/index.js';

const PACKAGE = 'com.example.studio';
const NOW = new Date('2026-10-23T12:00:00.000Z');

const sa = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const serviceAccountJson = JSON.stringify({
  type: 'service_account',
  project_id: 'example-project',
  private_key_id: '3f1c0d6e9b2a',
  private_key: sa.privateKey,
  client_email: 'paygate@example-project.iam.gserviceaccount.com',
  client_id: '104000000000000000001',
  token_uri: 'https://oauth2.googleapis.com/token',
});

type Call = { method: string; url: URL; auth: string | null; body: string };

/** A fake Google: the token endpoint checks the assertion; everything else answers `api(url)`. */
function fakeGoogle(api: (url: URL, method: string) => { status: number; body: unknown }, token: { status: number; body: unknown } = { status: 200, body: { access_token: 'ya29.test-token', expires_in: 3599, token_type: 'Bearer' } }) {
  const calls: Call[] = [];
  const assertions: string[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({ method, url, auth: new Headers(init?.headers).get('authorization'), body });
    const reply = url.href === 'https://oauth2.googleapis.com/token'
      ? (assertions.push(new URLSearchParams(body).get('assertion') ?? ''), token)
      : api(url, method);
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return { calls, assertions, fn };
}

/** A subscriptionsv2 answer as the API shapes it. */
function subscriptionV2(over: Partial<GoogleSubscriptionPurchaseV2> = {}, line: Record<string, unknown> = {}): GoogleSubscriptionPurchaseV2 {
  return {
    kind: 'androidpublisher#subscriptionPurchaseV2',
    regionCode: 'AT',
    startTime: '2026-08-23T11:58:31.401Z',
    subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
    latestOrderId: 'GPA.3345-6789-0123-45678..2',
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    externalAccountIdentifiers: { obfuscatedExternalAccountId: '00000000-0000-4000-8000-000000000001' },
    lineItems: [{
      productId: 'studio_pro',
      expiryTime: '2026-11-23T11:58:30.112Z',
      latestSuccessfulOrderId: 'GPA.3345-6789-0123-45678..2',
      autoRenewingPlan: { autoRenewEnabled: true, recurringPrice: { currencyCode: 'EUR', units: '9', nanos: 990000000 } },
      offerDetails: { basePlanId: 'monthly', offerTags: [] },
      ...line,
    } as NonNullable<GoogleSubscriptionPurchaseV2['lineItems']>[number]],
    ...over,
  };
}

describe('the Play Developer API client', () => {
  it('exchanges an RS256 JWT-bearer assertion signed by the service account, once', async () => {
    const g = fakeGoogle(() => ({ status: 200, body: subscriptionV2() }));
    const client = new GooglePlayClient({ serviceAccountJson, packageName: PACKAGE, fetch: g.fn });
    await client.getSubscriptionV2('tok-1');
    await client.getSubscriptionV2('tok-2');

    const tokenCalls = g.calls.filter((c) => c.url.host === 'oauth2.googleapis.com');
    assert.equal(tokenCalls.length, 1, 'the access token is cached');
    assert.equal(tokenCalls[0].method, 'POST');
    assert.equal(new URLSearchParams(tokenCalls[0].body).get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');

    const assertion = g.assertions[0];
    assert.deepEqual(decodeProtectedHeader(assertion), { alg: 'RS256', typ: 'JWT', kid: '3f1c0d6e9b2a' });
    const { payload } = await jwtVerify(assertion, await importSPKI(sa.publicKey, 'RS256'), {
      issuer: 'paygate@example-project.iam.gserviceaccount.com',
      audience: 'https://oauth2.googleapis.com/token',
    });
    assert.equal(payload.scope, ANDROID_PUBLISHER_SCOPE);
    assert.ok(payload.exp! - payload.iat! <= 3600);

    const apiCalls = g.calls.filter((c) => c.url.host === 'androidpublisher.googleapis.com');
    assert.deepEqual(apiCalls.map((c) => c.auth), ['Bearer ya29.test-token', 'Bearer ya29.test-token']);
    assert.equal(apiCalls[0].url.pathname, `/androidpublisher/v3/applications/${PACKAGE}/purchases/subscriptionsv2/tokens/tok-1`);
  });

  it('sends the assertion to Google, whatever address the key file names', async () => {
    const g = fakeGoogle(() => ({ status: 200, body: {} }));
    const file = JSON.stringify({ ...JSON.parse(serviceAccountJson), token_uri: 'http://service.test:8080/token' });
    await new GooglePlayClient({ serviceAccountJson: file, packageName: PACKAGE, fetch: g.fn }).getSubscriptionV2('tok-1');
    assert.deepEqual(g.calls.map((c) => c.url.origin), ['https://oauth2.googleapis.com', 'https://androidpublisher.googleapis.com']);
  });

  it('reads a bounded answer, in a bounded time, from the address it asked', async () => {
    const inits: RequestInit[] = [];
    const answer = (body: ConstructorParameters<typeof Response>[0]) => (async (_url: string | URL | Request, init?: RequestInit) => {
      inits.push(init!);
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({ pull(c) { pulled += 1; if (pulled > 40) c.close(); else c.enqueue(new Uint8Array(1024 * 1024)); } });
    await assert.rejects(new GooglePlayClient({ serviceAccountJson, packageName: PACKAGE, fetch: answer(endless) }).accessToken(), /larger than/);
    assert.ok(pulled < 20);
    assert.equal(inits[0].redirect, 'error');
    assert.ok(inits[0].signal);
  });

  it('a new access token is fetched once the old one is about to expire', async () => {
    const g = fakeGoogle(() => ({ status: 200, body: {} }), { status: 200, body: { access_token: 'short', expires_in: 30 } });
    const client = new GooglePlayClient({ serviceAccountJson, packageName: PACKAGE, fetch: g.fn });
    await client.accessToken(NOW);
    await client.accessToken(NOW);
    assert.equal(g.assertions.length, 2, 'a token with under a minute left is not reused');
  });

  it('reads a one-time purchase and acknowledges both kinds on the documented paths', async () => {
    const g = fakeGoogle(() => ({ status: 200, body: {} }));
    const client = new GooglePlayClient({ serviceAccountJson, packageName: PACKAGE, fetch: g.fn });
    await client.getProductPurchase('studio_lifetime', 'tok-p');
    await client.acknowledgeSubscription('studio_pro', 'tok-s');
    await client.acknowledgeProduct('studio_lifetime', 'tok-p');
    const api = g.calls.filter((c) => c.url.host === 'androidpublisher.googleapis.com');
    const prefix = `/androidpublisher/v3/applications/${PACKAGE}`;
    assert.deepEqual(api.map((c) => `${c.method} ${c.url.pathname}`), [
      `GET ${prefix}/purchases/products/studio_lifetime/tokens/tok-p`,
      `POST ${prefix}/purchases/subscriptions/studio_pro/tokens/tok-s:acknowledge`,
      `POST ${prefix}/purchases/products/studio_lifetime/tokens/tok-p:acknowledge`,
    ]);
    assert.equal(api[1].body, '{}');
  });

  it('pages through voided purchases by their next-page token', async () => {
    const g = fakeGoogle((url) => url.searchParams.get('token') === null
      ? { status: 200, body: { pageInfo: { totalResults: 1, resultPerPage: 1 }, tokenPagination: { nextPageToken: 'page-2' }, voidedPurchases: [{ kind: 'androidpublisher#voidedPurchase', purchaseToken: 'v1', orderId: 'GPA.1', voidedTimeMillis: '1761200000000', voidedSource: 0, voidedReason: 1 }] } }
      : { status: 200, body: { voidedPurchases: [{ kind: 'androidpublisher#voidedPurchase', purchaseToken: 'v2', orderId: 'GPA.2', voidedReason: 7 }] } });
    const client = new GooglePlayClient({ serviceAccountJson, packageName: PACKAGE, fetch: g.fn });
    const voided = await client.listVoidedPurchases({ startTimeMillis: 1761000000000, type: 1 });
    assert.deepEqual(voided.map((v) => v.purchaseToken), ['v1', 'v2']);
    const api = g.calls.filter((c) => c.url.host === 'androidpublisher.googleapis.com');
    assert.equal(api[0].url.pathname, `/androidpublisher/v3/applications/${PACKAGE}/purchases/voidedpurchases`);
    assert.equal(api[0].url.searchParams.get('startTime'), '1761000000000');
    assert.equal(api[0].url.searchParams.get('type'), '1');
    assert.equal(api[1].url.searchParams.get('token'), 'page-2');
  });

  it('reports an API error with its status and reason', async () => {
    const g = fakeGoogle(() => ({ status: 410, body: { error: { code: 410, message: 'The subscription purchase is no longer available for query because it has been expired for too long.', status: 'GONE', errors: [{ reason: 'subscriptionPurchaseNoLongerAvailable' }] } } }));
    const client = new GooglePlayClient({ serviceAccountJson, packageName: PACKAGE, fetch: g.fn });
    await assert.rejects(client.getSubscriptionV2('old'), (err: unknown) => {
      assert.ok(err instanceof GooglePlayApiError);
      assert.equal(err.status, 410);
      assert.equal(err.reason, 'subscriptionPurchaseNoLongerAvailable');
      return true;
    });
  });

  it('a refused token exchange names the error and never the key', async () => {
    const g = fakeGoogle(() => ({ status: 200, body: {} }), { status: 400, body: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } });
    const client = new GooglePlayClient({ serviceAccountJson, packageName: PACKAGE, fetch: g.fn });
    await assert.rejects(client.getSubscriptionV2('t'), (err: Error) => {
      assert.match(err.message, /400 invalid_grant: Invalid JWT Signature/);
      assert.ok(!err.message.includes('PRIVATE KEY'));
      return true;
    });
    assert.throws(() => new GooglePlayClient({ serviceAccountJson: '{"private_key":"x"}', packageName: PACKAGE }), /lacks client_email or private_key/);
    assert.throws(() => new GooglePlayClient({ serviceAccountJson: 'not json', packageName: PACKAGE }), /does not parse/);
  });
});

describe('a real-time developer notification', () => {
  /** The Pub/Sub push envelope around a developer notification. */
  function push(notification: unknown, messageId = '136969346945') {
    return {
      message: {
        attributes: {},
        data: Buffer.from(JSON.stringify(notification)).toString('base64'),
        messageId,
        message_id: messageId,
        publishTime: '2026-10-23T11:58:31.401Z',
        publish_time: '2026-10-23T11:58:31.401Z',
      },
      subscription: 'projects/example-project/subscriptions/play-rtdn-push',
    };
  }

  it('reads a subscription notification', () => {
    const n = parseRtdn(push({
      version: '1.0', packageName: PACKAGE, eventTimeMillis: '1761220711401',
      subscriptionNotification: { version: '1.0', notificationType: 4, purchaseToken: 'PURCHASE_TOKEN', subscriptionId: 'studio_pro' },
    }));
    assert.deepEqual(n, {
      messageId: '136969346945', publishTime: '2026-10-23T11:58:31.401Z', packageName: PACKAGE, eventTimeMillis: 1761220711401,
      subscription: { notificationType: 4, purchaseToken: 'PURCHASE_TOKEN', subscriptionId: 'studio_pro' },
    });
  });

  it('reads a one-time product, a voided purchase and a test notification', () => {
    const one = parseRtdn(push({ version: '1.0', packageName: PACKAGE, eventTimeMillis: '1761220711401', oneTimeProductNotification: { version: '1.0', notificationType: 1, purchaseToken: 'PT', sku: 'studio_lifetime' } }));
    assert.deepEqual(one.oneTime, { notificationType: 1, purchaseToken: 'PT', sku: 'studio_lifetime' });

    const voided = parseRtdn(push({ version: '1.0', packageName: PACKAGE, eventTimeMillis: '1761220711401', voidedPurchaseNotification: { purchaseToken: 'PT', orderId: 'GPA.3313-5503-3858-32549', productType: 1, refundType: 1 } }));
    assert.deepEqual(voided.voided, { purchaseToken: 'PT', orderId: 'GPA.3313-5503-3858-32549', productType: 1, refundType: 1 });

    const test = parseRtdn(push({ version: '1.0', packageName: PACKAGE, eventTimeMillis: '1761220711401', testNotification: { version: '1.0' } }));
    assert.equal(test.test, true);
    assert.equal(test.subscription, undefined);
  });

  it('a subscription notification without a subscriptionId is still read', () => {
    const n = parseRtdn(push({ version: '1.0', packageName: PACKAGE, eventTimeMillis: '1761220711401', subscriptionNotification: { version: '1.0', notificationType: 2, purchaseToken: 'PT' } }));
    assert.deepEqual(n.subscription, { notificationType: 2, purchaseToken: 'PT' });
  });

  it('refuses a malformed push', () => {
    assert.throws(() => parseRtdn(null), /no message/);
    assert.throws(() => parseRtdn({ subscription: 's' }), /no message/);
    assert.throws(() => parseRtdn({ message: { messageId: '1' } }), /no data/);
    assert.throws(() => parseRtdn({ message: { data: Buffer.from('{}').toString('base64') } }), /no messageId/);
    assert.throws(() => parseRtdn({ message: { messageId: '1', data: Buffer.from('not json').toString('base64') } }), /not base64 JSON/);
    assert.throws(() => parseRtdn(push({ eventTimeMillis: '1', testNotification: {} })), /lacks packageName/);
    assert.throws(() => parseRtdn(push({ packageName: PACKAGE, testNotification: {} })), /eventTimeMillis/);
    assert.throws(() => parseRtdn(push({ packageName: PACKAGE, eventTimeMillis: '1761220711401' })), /carries no/);
    assert.throws(() => parseRtdn(push({ packageName: PACKAGE, eventTimeMillis: '1761220711401', subscriptionNotification: { notificationType: 4 } })), /purchaseToken/);
  });
});

describe("the Pub/Sub push's OIDC token", () => {
  const AUDIENCE = 'https://pay.stack.test/api/v1/webhooks/google/studio';
  const PUSHER = 'play-rtdn@example-project.iam.gserviceaccount.com';

  async function keys() {
    const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
    const jwk = { ...(await exportJWK(publicKey)), kid: 'google-test-1', alg: 'RS256', use: 'sig' };
    return { privateKey, jwks: { keys: [jwk] } };
  }
  const k = keys();

  async function token(claims: Record<string, unknown> = {}, opts: { iss?: string; aud?: string; exp?: number; key?: CryptoKeyLike } = {}) {
    const { privateKey } = await k;
    const iat = Math.floor(NOW.getTime() / 1000);
    return new SignJWT({ email: PUSHER, email_verified: true, azp: '104000000000000000002', sub: '104000000000000000002', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'google-test-1', typ: 'JWT' })
      .setIssuer(opts.iss ?? 'https://accounts.google.com')
      .setAudience(opts.aud ?? AUDIENCE)
      .setIssuedAt(iat)
      .setExpirationTime(opts.exp ?? iat + 3600)
      .sign(opts.key ?? privateKey);
  }
  type CryptoKeyLike = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

  it('accepts a Google-signed token for this endpoint and returns its claims', async () => {
    const { jwks } = await k;
    const claims = await verifyPubSubPush(`Bearer ${await token()}`, AUDIENCE, { jwks, now: NOW, email: PUSHER });
    assert.equal(claims.email, PUSHER);
    assert.equal(claims.email_verified, true);
    const bare = await verifyPubSubPush(`Bearer ${await token({}, { iss: 'accounts.google.com' })}`, AUDIENCE, { jwks, now: NOW });
    assert.equal(bare.iss, 'accounts.google.com', 'both spellings of the issuer are Google');
  });

  it('refuses another audience, another issuer, an unverified email and another pusher', async () => {
    const { jwks } = await k;
    await assert.rejects(verifyPubSubPush(`Bearer ${await token({}, { aud: 'https://elsewhere.test/hook' })}`, AUDIENCE, { jwks, now: NOW }), /"aud"/);
    await assert.rejects(verifyPubSubPush(`Bearer ${await token({}, { iss: 'https://evil.test' })}`, AUDIENCE, { jwks, now: NOW }), /"iss"/);
    await assert.rejects(verifyPubSubPush(`Bearer ${await token({ email_verified: false })}`, AUDIENCE, { jwks, now: NOW }), /email not verified/);
    await assert.rejects(verifyPubSubPush(`Bearer ${await token({ email: 'someone@else.test' })}`, AUDIENCE, { jwks, now: NOW, email: PUSHER }), /not the push service account/);
  });

  it('refuses an expired token, a foreign signature and a missing header', async () => {
    const { jwks } = await k;
    const iat = Math.floor(NOW.getTime() / 1000);
    await assert.rejects(verifyPubSubPush(`Bearer ${await token({}, { exp: iat - 60 })}`, AUDIENCE, { jwks, now: NOW }), /"exp"/);
    const stranger = await generateKeyPair('RS256');
    await assert.rejects(verifyPubSubPush(`Bearer ${await token({}, { key: stranger.privateKey })}`, AUDIENCE, { jwks, now: NOW }), /signature verification failed/);
    await assert.rejects(verifyPubSubPush(undefined, AUDIENCE, { jwks, now: NOW }), /no Bearer token/);
    await assert.rejects(verifyPubSubPush('Basic dXNlcjpwYXNz', AUDIENCE, { jwks, now: NOW }), /no Bearer token/);
  });
});

describe('a Google subscription becomes a grant', () => {
  it('an active, acknowledged, auto-renewing subscription', () => {
    assert.deepEqual(googleSubscriptionToGrant('tok-1', subscriptionV2(), NOW), {
      externalId: 'tok-1',
      replaces: null,
      latestTransactionId: 'GPA.3345-6789-0123-45678..2',
      productId: 'studio_pro',
      basePlanId: 'monthly',
      kind: 'subscription',
      status: 'active',
      expiresAt: new Date('2026-11-23T11:58:30.112Z'),
      autoRenew: true,
      acknowledged: true,
      accountId: '00000000-0000-4000-8000-000000000001',
      environment: 'production',
    });
  });

  it('maps every subscription state', () => {
    const state = (s: string, line: Record<string, unknown> = {}) => googleSubscriptionToGrant('t', subscriptionV2({ subscriptionState: s }, line), NOW).status;
    assert.equal(state('SUBSCRIPTION_STATE_ACTIVE'), 'active');
    assert.equal(state('SUBSCRIPTION_STATE_IN_GRACE_PERIOD'), 'grace');
    assert.equal(state('SUBSCRIPTION_STATE_ON_HOLD', { expiryTime: '2026-10-20T00:00:00Z' }), 'billing_retry');
    assert.equal(state('SUBSCRIPTION_STATE_CANCELED'), 'active', 'cancelled but paid to the end of the period');
    assert.equal(state('SUBSCRIPTION_STATE_CANCELED', { expiryTime: '2026-10-23T11:59:59Z' }), 'expired');
    assert.equal(state('SUBSCRIPTION_STATE_PAUSED'), 'expired', 'no access while paused');
    assert.equal(state('SUBSCRIPTION_STATE_EXPIRED'), 'expired');
    assert.equal(state('SUBSCRIPTION_STATE_PENDING'), 'pending');
    assert.equal(state('SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED'), 'pending');
    assert.throws(() => state('SUBSCRIPTION_STATE_UNSPECIFIED'), /not understood/);
  });

  it('names the token it replaces, the test purchase, the missing acknowledgement and a turned-off renewal', () => {
    const g = googleSubscriptionToGrant('tok-new', subscriptionV2({
      linkedPurchaseToken: 'tok-old',
      testPurchase: {},
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
      externalAccountIdentifiers: undefined,
    }, { autoRenewingPlan: { autoRenewEnabled: false } }), NOW);
    assert.equal(g.externalId, 'tok-new');
    assert.equal(g.replaces, 'tok-old');
    assert.equal(g.environment, 'sandbox');
    assert.equal(g.acknowledged, false);
    assert.equal(g.autoRenew, false);
    assert.equal(g.accountId, null);
  });

  it('a prepaid plan has no auto-renew flag, and a purchase without line items is refused', () => {
    const prepaid = googleSubscriptionToGrant('t', subscriptionV2({}, { autoRenewingPlan: undefined, prepaidPlan: { allowExtendAfterTime: '2026-11-20T00:00:00Z' } }), NOW);
    assert.equal(prepaid.autoRenew, null);
    assert.throws(() => googleSubscriptionToGrant('t', subscriptionV2({ lineItems: [] }), NOW), /no line item/);
  });
});

describe('a Google one-time product becomes a lifetime grant', () => {
  const purchase = (over: Partial<GoogleProductPurchase> = {}): GoogleProductPurchase => ({
    kind: 'androidpublisher#productPurchase',
    purchaseTimeMillis: '1761220711401',
    purchaseState: 0,
    consumptionState: 0,
    orderId: 'GPA.3312-0000-1111-22222',
    acknowledgementState: 1,
    obfuscatedExternalAccountId: '00000000-0000-4000-8000-000000000001',
    regionCode: 'AT',
    ...over,
  });

  it('a purchased, acknowledged product', () => {
    assert.deepEqual(googleProductToGrant('studio_lifetime', 'tok-p', purchase()), {
      externalId: 'tok-p',
      latestTransactionId: 'GPA.3312-0000-1111-22222',
      productId: 'studio_lifetime',
      kind: 'lifetime',
      status: 'active',
      expiresAt: null,
      autoRenew: null,
      acknowledged: true,
      accountId: '00000000-0000-4000-8000-000000000001',
      environment: 'production',
    });
  });

  it('cancelled is revoked, pending is pending, a tester is sandbox, unacknowledged says so', () => {
    assert.equal(googleProductToGrant('p', 't', purchase({ purchaseState: 1 })).status, 'revoked');
    assert.equal(googleProductToGrant('p', 't', purchase({ purchaseState: 2 })).status, 'pending');
    assert.equal(googleProductToGrant('p', 't', purchase({ purchaseType: 0 })).environment, 'sandbox');
    assert.equal(googleProductToGrant('p', 't', purchase({ acknowledgementState: 0 })).acknowledged, false);
    assert.equal(googleProductToGrant('p', 't', purchase({ obfuscatedExternalAccountId: undefined })).accountId, null);
    assert.throws(() => googleProductToGrant('p', 't', purchase({ purchaseState: undefined })), /not understood/);
  });
});
