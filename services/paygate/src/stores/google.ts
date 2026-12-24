/**
 * GOOGLE PLAY, WITHOUT A DATABASE (order S8).
 *
 *   - `GooglePlayClient` — the Play Developer API (subscriptions v2, one-time
 *     products, acknowledgement, voided purchases), authenticated as the
 *     operator's service account through the OAuth2 JWT-bearer grant.
 *   - `parseRtdn` / `verifyPubSubPush` — a Real-time Developer Notification
 *     arrives as a Cloud Pub/Sub PUSH: the body is the Pub/Sub envelope, and
 *     the Authorization header carries a Google-signed OIDC token for the push
 *     subscription's service account. The notification itself says only THAT
 *     something changed; the truth is always fetched from the API afterwards.
 *   - `googleSubscriptionToGrant` / `googleProductToGrant` — the API's answer
 *     as the fields of an `entitlement_grants` row.
 *
 * Nothing here logs. The service account's private key never leaves this
 * module and never appears in an error.
 */

import { SignJWT, createLocalJWKSet, createRemoteJWKSet, importPKCS8, jwtVerify } from 'jose';
import type { JSONWebKeySet, JWTPayload, JWTVerifyGetKey } from 'jose';
import { storeRequest } from './http.js';

// ---------------------------------------------------------------------------
// Play Developer API
// ---------------------------------------------------------------------------

export const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
export const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const PUBLISHER_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const MAX_VOIDED_PAGES = 200;

export interface GooglePlayClientOptions {
  /** The service account's JSON key file, as text. */
  serviceAccountJson: string;
  packageName: string;
  fetch?: typeof fetch;
}

export class GooglePlayApiError extends Error {
  constructor(readonly status: number, readonly reason?: string, detail?: string) {
    super(`Google Play Developer API answered ${status}${reason ? ` ${reason}` : ''}${detail ? `: ${detail}` : ''}`);
    this.name = 'GooglePlayApiError';
  }
}

/** subscriptionsv2.get — only the fields read here are typed. */
export interface GoogleSubscriptionPurchaseV2 {
  kind?: string;
  regionCode?: string;
  startTime?: string;
  subscriptionState?: string;
  latestOrderId?: string;
  linkedPurchaseToken?: string;
  acknowledgementState?: 'ACKNOWLEDGEMENT_STATE_UNSPECIFIED' | 'ACKNOWLEDGEMENT_STATE_PENDING' | 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' | string;
  externalAccountIdentifiers?: { obfuscatedExternalAccountId?: string; obfuscatedExternalProfileId?: string; externalAccountId?: string };
  testPurchase?: Record<string, unknown>;
  pausedStateContext?: { autoResumeTime?: string };
  canceledStateContext?: Record<string, unknown>;
  lineItems?: Array<{
    productId: string;
    expiryTime?: string;
    latestSuccessfulOrderId?: string;
    autoRenewingPlan?: { autoRenewEnabled?: boolean; recurringPrice?: { currencyCode?: string; units?: string; nanos?: number } };
    prepaidPlan?: { allowExtendAfterTime?: string };
    offerDetails?: { basePlanId?: string; offerId?: string; offerTags?: string[] };
  }>;
}

/** purchases.products.get (v1). */
export interface GoogleProductPurchase {
  kind?: string;
  purchaseTimeMillis?: string;
  /** 0 purchased, 1 canceled, 2 pending. */
  purchaseState?: number;
  /** 0 yet to be consumed, 1 consumed. */
  consumptionState?: number;
  developerPayload?: string;
  orderId?: string;
  /** Absent for a real purchase; 0 test (license tester), 1 promo, 2 rewarded. */
  purchaseType?: number;
  /** 0 yet to be acknowledged, 1 acknowledged. */
  acknowledgementState?: number;
  purchaseToken?: string;
  productId?: string;
  quantity?: number;
  obfuscatedExternalAccountId?: string;
  obfuscatedExternalProfileId?: string;
  regionCode?: string;
  refundableQuantity?: number;
}

export interface GoogleVoidedPurchase {
  kind?: string;
  purchaseToken: string;
  purchaseTimeMillis?: string;
  voidedTimeMillis?: string;
  orderId?: string;
  /** 0 user, 1 developer, 2 Google. */
  voidedSource?: number;
  /** 0 other, 1 remorse, 2 not received, 3 defective, 4 accidental, 5 fraud, 6 friendly fraud, 7 chargeback. */
  voidedReason?: number;
  voidedQuantity?: number;
}

interface ServiceAccount { client_email: string; private_key: string; private_key_id?: string }

function parseJson(text: string): object {
  try { return (JSON.parse(text) as object | null) ?? {}; } catch { return {}; }
}

export class GooglePlayClient {
  private readonly fetchImpl: typeof fetch;
  private readonly account: ServiceAccount;
  private key: ReturnType<typeof importPKCS8> | null = null;
  private token: { value: string; expiresAt: number } | null = null;
  private pendingToken: Promise<string> | null = null;

  constructor(private readonly opts: GooglePlayClientOptions) {
    if (!opts.packageName) throw new Error('GooglePlayClient needs packageName');
    let parsed: Partial<ServiceAccount>;
    try {
      parsed = JSON.parse(opts.serviceAccountJson) as Partial<ServiceAccount>;
    } catch {
      throw new Error('Google service account JSON does not parse');
    }
    if (typeof parsed.client_email !== 'string' || typeof parsed.private_key !== 'string') {
      throw new Error('Google service account JSON lacks client_email or private_key');
    }
    this.account = parsed as ServiceAccount;
    this.fetchImpl = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** An access token for the androidpublisher scope, reused until a minute before it expires. */
  async accessToken(now: Date = new Date()): Promise<string> {
    if (this.token && this.token.expiresAt - now.getTime() > 60_000) return this.token.value;
    this.pendingToken ??= this.fetchToken(now).finally(() => { this.pendingToken = null; });
    return this.pendingToken;
  }

  private async fetchToken(now: Date): Promise<string> {
    this.key ??= importPKCS8(this.account.private_key, 'RS256').catch((err: unknown) => {
      this.key = null;
      throw new Error(`Google service account key does not import as an RS256 PKCS#8 key (${(err as Error).name})`);
    });
    const iat = Math.floor(now.getTime() / 1000);
    const assertion = await new SignJWT({ scope: ANDROID_PUBLISHER_SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', ...(this.account.private_key_id ? { kid: this.account.private_key_id } : {}) })
      .setIssuer(this.account.client_email)
      .setAudience(GOOGLE_TOKEN_URI)
      .setIssuedAt(iat)
      .setExpirationTime(iat + 3600)
      .sign(await this.key);

    // The key file's own `token_uri` is not used: an app wrote that file.
    const res = await storeRequest(this.fetchImpl, GOOGLE_TOKEN_URI, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    });
    const body = parseJson(res.text) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!res.ok || typeof body.access_token !== 'string') {
      throw new GooglePlayApiError(res.status, body.error ?? 'token_exchange_failed', body.error_description);
    }
    const ttl = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
    this.token = { value: body.access_token, expiresAt: now.getTime() + ttl * 1000 };
    return body.access_token;
  }

  private base(): string {
    return `${PUBLISHER_BASE}/${encodeURIComponent(this.opts.packageName)}`;
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const res = await storeRequest(this.fetchImpl, `${this.base()}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await this.accessToken()}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const parsed = parseJson(res.text);
    if (!res.ok) {
      const err = (parsed as { error?: { status?: string; message?: string; errors?: Array<{ reason?: string }> } }).error;
      throw new GooglePlayApiError(res.status, err?.errors?.[0]?.reason ?? err?.status, err?.message);
    }
    return parsed;
  }

  /** GET purchases/subscriptionsv2/tokens/{token}. */
  async getSubscriptionV2(purchaseToken: string): Promise<GoogleSubscriptionPurchaseV2> {
    return (await this.call('GET', `/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`)) as GoogleSubscriptionPurchaseV2;
  }

  /** GET purchases/products/{productId}/tokens/{token}. */
  async getProductPurchase(productId: string, purchaseToken: string): Promise<GoogleProductPurchase> {
    return (await this.call('GET', `/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`)) as GoogleProductPurchase;
  }

  /** POST purchases/subscriptions/{subscriptionId}/tokens/{token}:acknowledge — Google refunds what is not acknowledged within 3 days. */
  async acknowledgeSubscription(subscriptionId: string, purchaseToken: string): Promise<void> {
    await this.call('POST', `/purchases/subscriptions/${encodeURIComponent(subscriptionId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`, {});
  }

  /** POST purchases/products/{productId}/tokens/{token}:acknowledge. */
  async acknowledgeProduct(productId: string, purchaseToken: string): Promise<void> {
    await this.call('POST', `/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`, {});
  }

  /**
   * GET purchases/voidedpurchases, every page. `type` 0 = one-time products
   * only, 1 = one-time products AND subscriptions. Google keeps 30 days.
   */
  async listVoidedPurchases(input: { startTimeMillis: number; endTimeMillis?: number; type: 0 | 1; maxResults?: number }): Promise<GoogleVoidedPurchase[]> {
    const out: GoogleVoidedPurchase[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_VOIDED_PAGES; page++) {
      const q = new URLSearchParams({ startTime: String(input.startTimeMillis), type: String(input.type) });
      if (input.endTimeMillis != null) q.set('endTime', String(input.endTimeMillis));
      if (input.maxResults != null) q.set('maxResults', String(input.maxResults));
      if (pageToken) q.set('token', pageToken);
      const body = (await this.call('GET', `/purchases/voidedpurchases?${q.toString()}`)) as {
        voidedPurchases?: GoogleVoidedPurchase[]; tokenPagination?: { nextPageToken?: string };
      };
      if (Array.isArray(body.voidedPurchases)) out.push(...body.voidedPurchases);
      const next = body.tokenPagination?.nextPageToken;
      if (!next) return out;
      if (next === pageToken) throw new Error('Google voided purchases repeated a page token');
      pageToken = next;
    }
    throw new Error(`Google voided purchases exceeded ${MAX_VOIDED_PAGES} pages`);
  }
}

// ---------------------------------------------------------------------------
// Real-time developer notifications
// ---------------------------------------------------------------------------

export interface Rtdn {
  messageId: string;
  publishTime?: string;
  packageName: string;
  eventTimeMillis: number;
  /** notificationType: 1 RECOVERED, 2 RENEWED, 3 CANCELED, 4 PURCHASED, 5 ON_HOLD, 6 IN_GRACE_PERIOD, 7 RESTARTED, 8 PRICE_CHANGE_CONFIRMED (deprecated), 9 DEFERRED, 10 PAUSED, 11 PAUSE_SCHEDULE_CHANGED, 12 REVOKED, 13 EXPIRED, 17 ITEMS_CHANGED, 18 CANCELLATION_SCHEDULED, 19 PRICE_CHANGE_UPDATED, 20 PENDING_PURCHASE_CANCELED, 22 PRICE_STEP_UP_CONSENT_UPDATED. */
  subscription?: { notificationType: number; purchaseToken: string; subscriptionId?: string };
  /** notificationType: 1 PURCHASED, 2 CANCELED. */
  oneTime?: { notificationType: number; purchaseToken: string; sku: string };
  /** productType 1 subscription, 2 one-time; refundType 1 full, 2 partial (quantity-based). */
  voided?: { purchaseToken: string; orderId: string; productType: number; refundType: number };
  /** A test notification from the Play Console — acknowledge it and do nothing. */
  test?: boolean;
}

/**
 * The Pub/Sub push envelope `{ message: { data, messageId, publishTime }, subscription }`
 * → the developer notification inside. Throws on anything malformed; it
 * verifies nothing — call `verifyPubSubPush` on the header first.
 */
export function parseRtdn(pushBody: unknown): Rtdn {
  const message = (pushBody as { message?: unknown } | null)?.message as
    { data?: unknown; messageId?: unknown; message_id?: unknown; publishTime?: unknown; publish_time?: unknown } | undefined;
  if (!message || typeof message !== 'object') throw new Error('RTDN push has no message');
  if (typeof message.data !== 'string' || message.data === '') throw new Error('RTDN push message has no data');
  const messageId = message.messageId ?? message.message_id;
  if (typeof messageId !== 'string' || messageId === '') throw new Error('RTDN push message has no messageId');

  let n: Record<string, unknown>;
  try {
    n = JSON.parse(Buffer.from(message.data, 'base64').toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new Error('RTDN message data is not base64 JSON');
  }
  if (!n || typeof n !== 'object') throw new Error('RTDN message data is not a JSON object');
  if (typeof n.packageName !== 'string' || n.packageName === '') throw new Error('RTDN lacks packageName');
  const eventTimeMillis = Number(n.eventTimeMillis);
  if (!Number.isFinite(eventTimeMillis) || eventTimeMillis <= 0) throw new Error('RTDN lacks a valid eventTimeMillis');

  const publishTime = message.publishTime ?? message.publish_time;
  const out: Rtdn = {
    messageId,
    ...(typeof publishTime === 'string' ? { publishTime } : {}),
    packageName: n.packageName,
    eventTimeMillis,
  };

  const str = (v: unknown, what: string): string => {
    if (typeof v !== 'string' || v === '') throw new Error(`RTDN lacks ${what}`);
    return v;
  };
  const num = (v: unknown, what: string): number => {
    const x = Number(v);
    if (v == null || v === '' || !Number.isInteger(x)) throw new Error(`RTDN lacks ${what}`);
    return x;
  };

  const sub = n.subscriptionNotification as Record<string, unknown> | undefined;
  if (sub) {
    out.subscription = {
      notificationType: num(sub.notificationType, 'subscriptionNotification.notificationType'),
      purchaseToken: str(sub.purchaseToken, 'subscriptionNotification.purchaseToken'),
      ...(typeof sub.subscriptionId === 'string' && sub.subscriptionId ? { subscriptionId: sub.subscriptionId } : {}),
    };
  }
  const one = n.oneTimeProductNotification as Record<string, unknown> | undefined;
  if (one) {
    out.oneTime = {
      notificationType: num(one.notificationType, 'oneTimeProductNotification.notificationType'),
      purchaseToken: str(one.purchaseToken, 'oneTimeProductNotification.purchaseToken'),
      sku: str(one.sku, 'oneTimeProductNotification.sku'),
    };
  }
  const voided = n.voidedPurchaseNotification as Record<string, unknown> | undefined;
  if (voided) {
    out.voided = {
      purchaseToken: str(voided.purchaseToken, 'voidedPurchaseNotification.purchaseToken'),
      orderId: str(voided.orderId, 'voidedPurchaseNotification.orderId'),
      productType: num(voided.productType, 'voidedPurchaseNotification.productType'),
      refundType: num(voided.refundType, 'voidedPurchaseNotification.refundType'),
    };
  }
  if (n.testNotification) out.test = true;

  if (!out.subscription && !out.oneTime && !out.voided && !out.test) {
    throw new Error('RTDN carries no subscription, one-time, voided or test notification');
  }
  return out;
}

export const GOOGLE_OIDC_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
let googleJwks: JWTVerifyGetKey | null = null;

export interface PubSubVerifyOptions {
  /** A local key set (tests) instead of Google's published certs. */
  jwks?: JSONWebKeySet | JWTVerifyGetKey;
  now?: Date;
  /** The push subscription's service account; when set, the token's `email` must be it. */
  email?: string;
}

/**
 * Verify the OIDC token Pub/Sub puts on an authenticated push
 * (`Authorization: Bearer <jwt>`): RS256, signed by Google, issued by
 * accounts.google.com, for `audience` (the push endpoint URL, or the custom
 * audience configured on the subscription), `email_verified` true. Returns
 * the claims.
 */
export async function verifyPubSubPush(authorizationHeader: string | undefined, audience: string, opts: PubSubVerifyOptions = {}): Promise<JWTPayload & { email?: string; email_verified?: boolean }> {
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader?.trim() ?? '');
  if (!match) throw new Error('Pub/Sub push carries no Bearer token');
  if (!audience) throw new Error('verifyPubSubPush needs the expected audience');

  let keys: JWTVerifyGetKey;
  if (typeof opts.jwks === 'function') keys = opts.jwks;
  else if (opts.jwks) keys = createLocalJWKSet(opts.jwks);
  else keys = (googleJwks ??= createRemoteJWKSet(new URL(GOOGLE_OIDC_CERTS_URL)));

  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(match[1], keys, {
      algorithms: ['RS256'],
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience,
      ...(opts.now ? { currentDate: opts.now } : {}),
    }));
  } catch (err) {
    throw new Error(`Pub/Sub push token refused: ${(err as Error).message}`, { cause: err });
  }
  if (payload.email_verified !== true) throw new Error('Pub/Sub push token refused: email not verified');
  if (opts.email && payload.email !== opts.email) throw new Error('Pub/Sub push token refused: not the push service account');
  return payload as JWTPayload & { email?: string; email_verified?: boolean };
}

// ---------------------------------------------------------------------------
// Purchase → grant
// ---------------------------------------------------------------------------

/**
 * 'pending' is NOT a grant status: a purchase still waiting for payment (or
 * whose pending payment was cancelled) unlocks nothing and must never be
 * written as an active grant — the caller skips it (or records it outside the
 * live statuses).
 */
export type GoogleGrantStatus = 'active' | 'grace' | 'billing_retry' | 'expired' | 'revoked' | 'pending';

export interface GoogleSubscriptionGrant {
  /** The purchase token — Google's key for this subscription. */
  externalId: string;
  /** The token this purchase superseded (upgrade, downgrade, resubscribe): retire that grant. */
  replaces: string | null;
  latestTransactionId: string | null;
  productId: string;
  basePlanId: string | null;
  kind: 'subscription';
  status: GoogleGrantStatus;
  expiresAt: Date | null;
  autoRenew: boolean | null;
  acknowledged: boolean;
  /** `obfuscatedAccountId` the app passed to the billing flow — how a purchase finds its user. */
  accountId: string | null;
  environment: 'production' | 'sandbox';
}

export interface GoogleProductGrant {
  externalId: string;
  latestTransactionId: string | null;
  productId: string;
  kind: 'lifetime';
  status: Extract<GoogleGrantStatus, 'active' | 'revoked' | 'pending'>;
  expiresAt: null;
  autoRenew: null;
  acknowledged: boolean;
  accountId: string | null;
  environment: 'production' | 'sandbox';
}

/**
 * subscriptionsv2 → grant fields. `subscriptionState`:
 *   ACTIVE → active · IN_GRACE_PERIOD → grace · ON_HOLD → billing_retry ·
 *   CANCELED → active until expiryTime, then expired · PAUSED → expired (no
 *   access while paused) · EXPIRED → expired · PENDING,
 *   PENDING_PURCHASE_CANCELED → pending (never grantable).
 * An unknown state throws rather than guessing.
 */
export function googleSubscriptionToGrant(purchaseToken: string, sub: GoogleSubscriptionPurchaseV2, now: Date = new Date()): GoogleSubscriptionGrant {
  if (!purchaseToken) throw new Error('googleSubscriptionToGrant needs the purchase token');
  const line = sub.lineItems?.[0];
  if (!line?.productId) throw new Error('Google subscription has no line item');

  const expiresAt = line.expiryTime ? new Date(line.expiryTime) : null;
  if (expiresAt && Number.isNaN(expiresAt.getTime())) throw new Error(`Google subscription expiryTime "${line.expiryTime}" is not a date`);

  const state = (sub.subscriptionState ?? '').replace(/^SUBSCRIPTION_STATE_/, '');
  let status: GoogleGrantStatus;
  switch (state) {
    case 'ACTIVE': status = 'active'; break;
    case 'IN_GRACE_PERIOD': status = 'grace'; break;
    case 'ON_HOLD': status = 'billing_retry'; break;
    case 'CANCELED': status = expiresAt && expiresAt.getTime() > now.getTime() ? 'active' : 'expired'; break;
    case 'PAUSED': status = 'expired'; break;
    case 'EXPIRED': status = 'expired'; break;
    case 'PENDING':
    case 'PENDING_PURCHASE_CANCELED': status = 'pending'; break;
    default: throw new Error(`Google subscription state "${sub.subscriptionState ?? ''}" is not understood`);
  }

  return {
    externalId: purchaseToken,
    replaces: sub.linkedPurchaseToken || null,
    latestTransactionId: line.latestSuccessfulOrderId ?? sub.latestOrderId ?? null,
    productId: line.productId,
    basePlanId: line.offerDetails?.basePlanId ?? null,
    kind: 'subscription',
    status,
    expiresAt,
    autoRenew: line.autoRenewingPlan?.autoRenewEnabled ?? null,
    acknowledged: sub.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    accountId: sub.externalAccountIdentifiers?.obfuscatedExternalAccountId ?? null,
    environment: sub.testPurchase ? 'sandbox' : 'production',
  };
}

/**
 * purchases.products → a lifetime grant. purchaseState 0 → active, 1
 * (canceled/refunded) → revoked, 2 → pending (never grantable). A license
 * tester's purchase (`purchaseType` 0) is 'sandbox'.
 */
export function googleProductToGrant(productId: string, purchaseToken: string, p: GoogleProductPurchase): GoogleProductGrant {
  if (!productId || !purchaseToken) throw new Error('googleProductToGrant needs the product id and the purchase token');
  let status: GoogleProductGrant['status'];
  switch (p.purchaseState) {
    case 0: status = 'active'; break;
    case 1: status = 'revoked'; break;
    case 2: status = 'pending'; break;
    default: throw new Error(`Google product purchaseState "${String(p.purchaseState)}" is not understood`);
  }
  return {
    externalId: purchaseToken,
    latestTransactionId: p.orderId ?? null,
    productId,
    kind: 'lifetime',
    status,
    expiresAt: null,
    autoRenew: null,
    acknowledged: p.acknowledgementState === 1,
    accountId: p.obfuscatedExternalAccountId ?? null,
    environment: p.purchaseType === 0 ? 'sandbox' : 'production',
  };
}
