/**
 * THE APP STORE, WITHOUT A DATABASE (order S8).
 *
 * Two things live here, both pure:
 *
 *   1. `verifyAppleJws` — everything Apple signs for us (a transaction, a
 *      subscription's renewal info, a Server Notification V2) is a compact JWS,
 *      ES256, whose `x5c` header carries the chain [leaf, intermediate, root].
 *      The chain is checked against Apple Root CA – G3, pinned below; the
 *      signature is then checked with the leaf's key. Nothing Apple sends is
 *      trusted before that, and a signature only proves APPLE signed it — any
 *      developer can obtain Apple-signed JWS for their own app, so the caller
 *      must also check the bundle id (`decodeAppleNotification` does).
 *
 *   2. `AppStoreClient` — the App Store Server API (transaction info, history,
 *      subscription statuses), authenticated with an ES256 JWT made from the
 *      operator's In-App Purchase key (.p8).
 *
 * `appleTransactionToGrant` turns a verified transaction (+ renewal info) into
 * the fields of an `entitlement_grants` row. The table, the user lookup and
 * the webhook route are elsewhere; this file holds no state but a cached JWT.
 *
 * Nothing here logs. Errors name what failed, never a key or a token.
 */

import { X509Certificate } from 'node:crypto';
import { SignJWT, compactVerify, decodeProtectedHeader, importPKCS8, importX509 } from 'jose';
import { storeRequest } from './http.js';

// ---------------------------------------------------------------------------
// The pinned root
// ---------------------------------------------------------------------------

/**
 * Apple Root CA – G3 (ECC P-384), downloaded 2026-10-23 from
 * https://www.apple.com/certificateauthority/AppleRootCA-G3.cer (DER) and
 * converted to PEM. Valid 2014-04-30 – 2039-04-30.
 *
 * SHA-256 fingerprint:
 *   63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79
 */
export const APPLE_ROOT_CA_G3_PEM = `-----BEGIN CERTIFICATE-----
MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS
QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u
IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN
MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS
b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y
aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49
AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf
TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517
IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA
MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4
at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM
6BgD56KyKA==
-----END CERTIFICATE-----
`;

/** The fingerprint above, as `X509Certificate#fingerprint256` prints it. */
export const APPLE_ROOT_CA_G3_SHA256 =
  '63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79';

/** Marker extension on Apple's StoreKit signing leaf ("Prod ECC Mac App Store and iTunes Store Receipt Signing"). */
export const APPLE_LEAF_MARKER_OID = '1.2.840.113635.100.6.11.1';
/** Marker extension on Apple's WWDR intermediate. */
export const APPLE_INTERMEDIATE_MARKER_OID = '1.2.840.113635.100.6.2.1';

let pinnedRoot: X509Certificate | null = null;
function defaultRoot(): X509Certificate {
  pinnedRoot ??= new X509Certificate(APPLE_ROOT_CA_G3_PEM);
  return pinnedRoot;
}

// ---------------------------------------------------------------------------
// Signed data
// ---------------------------------------------------------------------------

export class AppleVerificationError extends Error {
  constructor(message: string) {
    super(`Apple signed data refused: ${message}`);
    this.name = 'AppleVerificationError';
  }
}

export interface AppleVerifyOptions {
  /** The root to pin instead of Apple Root CA – G3 (tests only). */
  rootPem?: string;
  /** The moment the certificates must be valid at; default now. */
  now?: Date;
}

/**
 * Verify one of Apple's compact JWS and return its payload.
 *
 * Checks, in order: ES256 with exactly three `x5c` certificates; leaf signed
 * by intermediate, intermediate signed by root (signature AND issuer name);
 * the intermediate is a CA; the chain's root is byte-for-byte the pinned
 * root; Apple's marker extensions on leaf and intermediate; every
 * certificate valid at `now`; finally the JWS signature with the leaf key.
 *
 * Not done: OCSP revocation checks of the leaf (Apple's own library makes
 * them optional), and Apple's library's habit of checking validity at the
 * payload's `signedDate` instead of now — a JWS stored for years and
 * re-verified after its leaf expired is refused here, by design.
 */
export async function verifyAppleJws<T>(jws: string, opts: AppleVerifyOptions = {}): Promise<T> {
  if (typeof jws !== 'string' || jws.split('.').length !== 3) throw new AppleVerificationError('not a compact JWS');

  let header: { alg?: string; x5c?: unknown };
  try {
    header = decodeProtectedHeader(jws) as { alg?: string; x5c?: unknown };
  } catch {
    throw new AppleVerificationError('unreadable JWS header');
  }
  if (header.alg !== 'ES256') throw new AppleVerificationError(`algorithm ${String(header.alg)} is not ES256`);
  const x5c = header.x5c;
  if (!Array.isArray(x5c) || x5c.length !== 3 || !x5c.every((c) => typeof c === 'string')) {
    throw new AppleVerificationError('x5c must hold exactly three certificates');
  }

  let leaf: X509Certificate, intermediate: X509Certificate, root: X509Certificate;
  try {
    // x5c is standard base64 DER (RFC 7515 §4.1.6), not base64url.
    [leaf, intermediate, root] = (x5c as string[]).map((c) => new X509Certificate(Buffer.from(c, 'base64')));
  } catch {
    throw new AppleVerificationError('x5c holds a certificate that does not parse');
  }

  let pinned: X509Certificate;
  try {
    pinned = opts.rootPem ? new X509Certificate(opts.rootPem) : defaultRoot();
  } catch {
    throw new AppleVerificationError('the pinned root does not parse');
  }

  if (!Buffer.from(root.raw).equals(Buffer.from(pinned.raw))) {
    throw new AppleVerificationError('the chain does not end in the pinned root');
  }
  if (!intermediate.checkIssued(root) || !intermediate.verify(root.publicKey)) {
    throw new AppleVerificationError('the intermediate is not signed by the root');
  }
  if (!intermediate.ca) throw new AppleVerificationError('the intermediate is not a CA certificate');
  if (!leaf.checkIssued(intermediate) || !leaf.verify(intermediate.publicKey)) {
    throw new AppleVerificationError('the leaf is not signed by the intermediate');
  }
  if (!x509ExtensionOids(intermediate.raw).includes(APPLE_INTERMEDIATE_MARKER_OID)) {
    throw new AppleVerificationError(`the intermediate lacks Apple's marker ${APPLE_INTERMEDIATE_MARKER_OID}`);
  }
  if (!x509ExtensionOids(leaf.raw).includes(APPLE_LEAF_MARKER_OID)) {
    throw new AppleVerificationError(`the leaf lacks Apple's marker ${APPLE_LEAF_MARKER_OID}`);
  }

  const now = opts.now ?? new Date();
  for (const [name, cert] of [['leaf', leaf], ['intermediate', intermediate], ['root', root]] as const) {
    const from = new Date(cert.validFrom);
    const to = new Date(cert.validTo);
    if (!(from.getTime() <= now.getTime() && now.getTime() <= to.getTime())) {
      throw new AppleVerificationError(`the ${name} certificate is not valid at ${now.toISOString()} (${from.toISOString()} – ${to.toISOString()})`);
    }
  }

  let payload: Uint8Array;
  try {
    const key = await importX509(leaf.toString(), 'ES256');
    ({ payload } = await compactVerify(jws, key, { algorithms: ['ES256'] }));
  } catch {
    throw new AppleVerificationError('the JWS signature does not verify with the leaf key');
  }
  try {
    return JSON.parse(new TextDecoder().decode(payload)) as T;
  } catch {
    throw new AppleVerificationError('the payload is not JSON');
  }
}

/**
 * The OIDs of a certificate's extensions, read from its DER.
 *
 * `X509Certificate` exposes no extensions (only a few derived fields like
 * `ca` and `keyUsage`), so this walks just far enough into the ASN.1:
 * Certificate → tbsCertificate → [3] extensions → each Extension's extnID.
 * Matching the OID inside the extension list (rather than searching the raw
 * DER for its bytes) means an OID quoted in, say, a subject name or a policy
 * cannot pass for the marker.
 */
export function x509ExtensionOids(der: Uint8Array): string[] {
  const cert = readTlv(der, 0);
  if (cert.tag !== 0x30) throw new AppleVerificationError('certificate DER is not a SEQUENCE');
  const tbs = children(der, cert)[0];
  if (!tbs || tbs.tag !== 0x30) throw new AppleVerificationError('certificate DER has no tbsCertificate');
  const explicit = children(der, tbs).find((t) => t.tag === 0xa3);
  if (!explicit) return [];
  const list = children(der, explicit)[0];
  if (!list || list.tag !== 0x30) return [];
  const oids: string[] = [];
  for (const ext of children(der, list)) {
    const id = children(der, ext)[0];
    if (id?.tag === 0x06) oids.push(decodeOid(der.subarray(id.start, id.end)));
  }
  return oids;
}

interface Tlv { tag: number; start: number; end: number }

function readTlv(buf: Uint8Array, offset: number): Tlv {
  if (offset + 2 > buf.length) throw new AppleVerificationError('truncated DER');
  const tag = buf[offset];
  if ((tag & 0x1f) === 0x1f) throw new AppleVerificationError('multi-byte DER tags are not expected in a certificate');
  let pos = offset + 1;
  let len = buf[pos++];
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new AppleVerificationError('unsupported DER length');
    len = 0;
    for (let i = 0; i < n; i++) {
      if (pos >= buf.length) throw new AppleVerificationError('truncated DER');
      len = len * 256 + buf[pos++];
    }
  }
  if (pos + len > buf.length) throw new AppleVerificationError('truncated DER');
  return { tag, start: pos, end: pos + len };
}

function children(buf: Uint8Array, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  for (let pos = parent.start; pos < parent.end;) {
    const t = readTlv(buf, pos);
    if (t.end > parent.end) throw new AppleVerificationError('DER element overruns its parent');
    out.push(t);
    pos = t.end;
  }
  return out;
}

function decodeOid(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const arcs: number[] = [];
  let value = 0;
  for (const b of bytes) {
    value = value * 128 + (b & 0x7f);
    if (!(b & 0x80)) {
      arcs.push(value);
      value = 0;
    }
  }
  const first = arcs.shift() ?? 0;
  const head = first < 80 ? [Math.floor(first / 40), first % 40] : [2, first - 80];
  return [...head, ...arcs].join('.');
}

// ---------------------------------------------------------------------------
// Apple's payloads
// ---------------------------------------------------------------------------

/** Apple's spelling; 'Xcode' and 'LocalTesting' never chain to Apple's root. */
export type AppleEnvironment = 'Production' | 'Sandbox' | 'Xcode' | 'LocalTesting';

/** JWSTransactionDecodedPayload — times are milliseconds since the epoch. */
export interface AppleTransaction {
  transactionId: string;
  originalTransactionId: string;
  webOrderLineItemId?: string;
  bundleId: string;
  productId: string;
  subscriptionGroupIdentifier?: string;
  purchaseDate: number;
  originalPurchaseDate?: number;
  expiresDate?: number;
  quantity?: number;
  type: 'Auto-Renewable Subscription' | 'Non-Consumable' | 'Consumable' | 'Non-Renewing Subscription' | string;
  appAccountToken?: string;
  inAppOwnershipType?: 'PURCHASED' | 'FAMILY_SHARED' | string;
  signedDate: number;
  revocationReason?: number;
  revocationDate?: number;
  isUpgraded?: boolean;
  offerType?: number;
  offerIdentifier?: string;
  environment: AppleEnvironment | string;
  storefront?: string;
  storefrontId?: string;
  transactionReason?: 'PURCHASE' | 'RENEWAL' | string;
  /** Milli-units of `currency`: 9990 is 9.99. */
  price?: number;
  currency?: string;
  offerDiscountType?: string;
  appTransactionId?: string;
}

/** JWSRenewalInfoDecodedPayload. */
export interface AppleRenewalInfo {
  originalTransactionId: string;
  autoRenewProductId?: string;
  productId?: string;
  /** 1 = renews, 0 = the customer turned renewal off. */
  autoRenewStatus?: 0 | 1 | number;
  expirationIntent?: number;
  isInBillingRetryPeriod?: boolean;
  gracePeriodExpiresDate?: number;
  priceIncreaseStatus?: number;
  offerType?: number;
  offerIdentifier?: string;
  signedDate: number;
  environment: AppleEnvironment | string;
  recentSubscriptionStartDate?: number;
  renewalDate?: number;
  renewalPrice?: number;
  currency?: string;
  appAccountToken?: string;
  appTransactionId?: string;
}

export interface AppleNotificationData {
  bundleId: string;
  environment: AppleEnvironment | string;
  appAppleId?: number;
  bundleVersion?: string;
  signedTransactionInfo?: string;
  signedRenewalInfo?: string;
  /** Subscription status 1–5 (active, expired, billing retry, grace, revoked). */
  status?: number;
}

export interface AppleNotification {
  notificationType: string;
  subtype?: string;
  notificationUUID: string;
  signedDate: number;
  version?: string;
  /** `data`, or for RENEWAL_EXTENSION's SUMMARY the `summary`'s app fields. */
  data: AppleNotificationData;
  /** Present on a SUMMARY notification (mass renewal-date extension). */
  summary?: Record<string, unknown>;
  transaction?: AppleTransaction;
  renewal?: AppleRenewalInfo;
}

export interface AppleNotificationOptions extends AppleVerifyOptions {
  /** The app's bundle id. A notification or transaction for another app is refused. */
  bundleId: string;
  /** If set, a notification from the other environment is refused. */
  environment?: 'production' | 'sandbox';
}

/**
 * Verify a Server Notification V2 (`{ signedPayload }` of the POST body) and
 * the signed transaction and renewal info inside it.
 *
 * Refused: a bad signature anywhere; a bundle id other than `opts.bundleId`
 * (outer or inner); a transaction whose environment differs from the
 * notification's; a renewal info for another original transaction; a
 * notification carrying neither `data` nor `summary` (e.g.
 * EXTERNAL_PURCHASE_TOKEN — not an in-app purchase).
 */
export async function decodeAppleNotification(signedPayload: string, opts: AppleNotificationOptions): Promise<AppleNotification> {
  const outer = await verifyAppleJws<{
    notificationType?: string; subtype?: string; notificationUUID?: string; signedDate?: number; version?: string;
    data?: AppleNotificationData; summary?: { bundleId?: string; environment?: string; appAppleId?: number } & Record<string, unknown>;
  }>(signedPayload, opts);

  if (typeof outer.notificationType !== 'string' || typeof outer.notificationUUID !== 'string') {
    throw new AppleVerificationError('notification lacks notificationType or notificationUUID');
  }
  const data: AppleNotificationData | undefined = outer.data
    ?? (outer.summary
      ? { bundleId: String(outer.summary.bundleId ?? ''), environment: String(outer.summary.environment ?? ''), appAppleId: outer.summary.appAppleId }
      : undefined);
  if (!data) throw new AppleVerificationError(`notification ${outer.notificationType} carries neither data nor summary`);
  if (data.bundleId !== opts.bundleId) throw new AppleVerificationError(`notification is for bundle ${data.bundleId}, not ${opts.bundleId}`);
  if (opts.environment && normalizeAppleEnvironment(data.environment) !== opts.environment) {
    throw new AppleVerificationError(`notification is from ${data.environment}, expected ${opts.environment}`);
  }

  const transaction = data.signedTransactionInfo ? await verifyAppleJws<AppleTransaction>(data.signedTransactionInfo, opts) : undefined;
  const renewal = data.signedRenewalInfo ? await verifyAppleJws<AppleRenewalInfo>(data.signedRenewalInfo, opts) : undefined;
  if (transaction) {
    if (transaction.bundleId !== opts.bundleId) throw new AppleVerificationError(`transaction is for bundle ${transaction.bundleId}, not ${opts.bundleId}`);
    if (transaction.environment !== data.environment) throw new AppleVerificationError('transaction and notification disagree on the environment');
  }
  if (transaction && renewal && renewal.originalTransactionId !== transaction.originalTransactionId) {
    throw new AppleVerificationError('renewal info belongs to another original transaction');
  }

  return {
    notificationType: outer.notificationType,
    ...(outer.subtype ? { subtype: outer.subtype } : {}),
    notificationUUID: outer.notificationUUID,
    signedDate: Number(outer.signedDate),
    ...(outer.version ? { version: outer.version } : {}),
    data,
    ...(outer.summary ? { summary: outer.summary } : {}),
    ...(transaction ? { transaction } : {}),
    ...(renewal ? { renewal } : {}),
  };
}

// ---------------------------------------------------------------------------
// Transaction → grant
// ---------------------------------------------------------------------------

export type AppleGrantStatus = 'active' | 'grace' | 'billing_retry' | 'expired' | 'revoked';

export interface AppleGrant {
  /** The original transaction id: stable across renewals, the grant's key. */
  externalId: string;
  latestTransactionId: string;
  productId: string;
  kind: 'subscription' | 'lifetime';
  status: AppleGrantStatus;
  /**
   * When access ends: the transaction's `expiresDate`, or — in a billing grace
   * period — `gracePeriodExpiresDate`, so a reader that also filters on
   * `expires_at > now` keeps the customer in during grace. In billing retry
   * WITHOUT grace this stays the lapsed `expiresDate` (Apple: no service).
   * Null for a lifetime purchase.
   */
  expiresAt: Date | null;
  /** renewal.autoRenewStatus === 1; null without renewal info or for a lifetime. */
  autoRenew: boolean | null;
  ownership: 'purchased' | 'family_shared';
  environment: 'production' | 'sandbox';
  /** The UUID the app passed to StoreKit as `appAccountToken` — how a purchase finds its user. */
  appAccountToken: string | null;
  bundleId: string;
}

export function normalizeAppleEnvironment(env: string): 'production' | 'sandbox' {
  return env === 'Production' ? 'production' : 'sandbox';
}

/**
 * The `entitlement_grants` fields for a VERIFIED transaction (and, for a
 * subscription, its verified renewal info).
 *
 * Status, first match wins: `revocationDate` → revoked; renewal's
 * `gracePeriodExpiresDate` in the future → grace; renewal's
 * `isInBillingRetryPeriod` → billing_retry; `expiresDate` ≤ now → expired;
 * otherwise active. Consumables and non-renewing subscriptions are not
 * entitlements and are refused.
 *
 * Feed it the LATEST transaction of the original transaction (e.g. from
 * `getAllSubscriptionStatuses`): an older one, or one with `isUpgraded`,
 * describes a period or product the customer has since left.
 */
export function appleTransactionToGrant(tx: AppleTransaction, renewal?: AppleRenewalInfo, now: Date = new Date()): AppleGrant {
  let kind: AppleGrant['kind'];
  if (tx.type === 'Auto-Renewable Subscription') kind = 'subscription';
  else if (tx.type === 'Non-Consumable') kind = 'lifetime';
  else throw new Error(`Apple product type "${tx.type}" (${tx.productId}) is not an entitlement — only auto-renewable subscriptions and non-consumables grant a tier`);

  if (!tx.originalTransactionId || !tx.transactionId || !tx.productId) {
    throw new Error('Apple transaction lacks originalTransactionId, transactionId or productId');
  }
  if (renewal && renewal.originalTransactionId !== tx.originalTransactionId) {
    throw new Error('Apple renewal info belongs to another original transaction');
  }

  const t = now.getTime();
  const expires = kind === 'subscription' && tx.expiresDate != null ? new Date(tx.expiresDate) : null;
  if (kind === 'subscription' && !expires) throw new Error(`Apple subscription transaction ${tx.transactionId} has no expiresDate`);

  let status: AppleGrantStatus;
  let expiresAt = expires;
  if (tx.revocationDate != null) {
    status = 'revoked';
  } else if (kind === 'lifetime') {
    status = 'active';
  } else if (renewal?.gracePeriodExpiresDate != null && renewal.gracePeriodExpiresDate > t) {
    status = 'grace';
    expiresAt = new Date(Math.max(renewal.gracePeriodExpiresDate, expires!.getTime()));
  } else if (renewal?.isInBillingRetryPeriod) {
    status = 'billing_retry';
  } else if (expires!.getTime() <= t) {
    status = 'expired';
  } else {
    status = 'active';
  }

  return {
    externalId: tx.originalTransactionId,
    latestTransactionId: tx.transactionId,
    productId: tx.productId,
    kind,
    status,
    expiresAt,
    autoRenew: kind === 'subscription' && renewal ? renewal.autoRenewStatus === 1 : null,
    ownership: tx.inAppOwnershipType === 'FAMILY_SHARED' ? 'family_shared' : 'purchased',
    environment: normalizeAppleEnvironment(tx.environment),
    appAccountToken: tx.appAccountToken ?? null,
    bundleId: tx.bundleId,
  };
}

// ---------------------------------------------------------------------------
// App Store Server API
// ---------------------------------------------------------------------------

export const APP_STORE_API_BASE = {
  production: 'https://api.storekit.itunes.apple.com',
  sandbox: 'https://api.storekit-sandbox.itunes.apple.com',
} as const;

export interface AppStoreClientOptions {
  issuerId: string;
  keyId: string;
  /** The In-App Purchase key (.p8), PKCS#8 PEM. */
  privateKey: string;
  bundleId: string;
  /** Unset: ask production, and on 404 ask the sandbox (Apple's documented pattern). */
  environment?: 'production' | 'sandbox';
  fetch?: typeof fetch;
}

export class AppStoreApiError extends Error {
  constructor(
    readonly status: number,
    readonly environment: 'production' | 'sandbox',
    readonly errorCode?: number,
    readonly errorMessage?: string,
  ) {
    super(`App Store Server API (${environment}) answered ${status}${errorCode ? ` ${errorCode}` : ''}${errorMessage ? `: ${errorMessage}` : ''}`);
    this.name = 'AppStoreApiError';
  }
}

export interface AppleSubscriptionStatus {
  subscriptionGroupIdentifier: string;
  originalTransactionId: string;
  /** 1 active, 2 expired, 3 billing retry, 4 grace period, 5 revoked. */
  status: number;
  signedTransactionInfo: string;
  signedRenewalInfo: string;
}

/** Apple rejects tokens that live longer than 60 minutes; this one lives 20 and is replaced 5 before it ends. */
const APPLE_JWT_TTL_S = 20 * 60;
const APPLE_JWT_REFRESH_S = 5 * 60;
const MAX_HISTORY_PAGES = 200;

export class AppStoreClient {
  private readonly fetchImpl: typeof fetch;
  private key: ReturnType<typeof importPKCS8> | null = null;
  private token: { value: string; exp: number } | null = null;

  constructor(private readonly opts: AppStoreClientOptions) {
    for (const field of ['issuerId', 'keyId', 'privateKey', 'bundleId'] as const) {
      if (!opts[field]) throw new Error(`AppStoreClient needs ${field}`);
    }
    this.fetchImpl = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** The bearer JWT, reused until five minutes before it expires. */
  async authToken(now: Date = new Date()): Promise<string> {
    const iat = Math.floor(now.getTime() / 1000);
    if (this.token && this.token.exp - iat > APPLE_JWT_REFRESH_S) return this.token.value;
    this.key ??= importPKCS8(this.opts.privateKey, 'ES256').catch((err: unknown) => {
      this.key = null;
      throw new Error(`App Store private key does not import as an ES256 PKCS#8 key (${(err as Error).name})`);
    });
    const exp = iat + APPLE_JWT_TTL_S;
    const value = await new SignJWT({ bid: this.opts.bundleId })
      .setProtectedHeader({ alg: 'ES256', kid: this.opts.keyId, typ: 'JWT' })
      .setIssuer(this.opts.issuerId)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .setAudience('appstoreconnect-v1')
      .sign(await this.key);
    this.token = { value, exp };
    return value;
  }

  /** GET /inApps/v1/transactions/{id} → the signedTransactionInfo JWS (unverified). */
  async getTransactionInfo(transactionId: string): Promise<string> {
    const { body } = await this.get(`/inApps/v1/transactions/${encodeURIComponent(transactionId)}`);
    const signed = (body as { signedTransactionInfo?: unknown }).signedTransactionInfo;
    if (typeof signed !== 'string') throw new Error('App Store transaction info lacks signedTransactionInfo');
    return signed;
  }

  /** GET /inApps/v2/history/{id}, every page → the signed transactions (unverified), oldest first. */
  async getTransactionHistory(transactionId: string): Promise<string[]> {
    const path = `/inApps/v2/history/${encodeURIComponent(transactionId)}`;
    const out: string[] = [];
    let env: 'production' | 'sandbox' | undefined;
    let revision: string | undefined;
    for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
      const res = await this.get(revision ? `${path}?revision=${encodeURIComponent(revision)}` : path, env);
      env = res.environment; // later pages go where the first one was found
      const body = res.body as { signedTransactions?: unknown; hasMore?: unknown; revision?: unknown };
      if (Array.isArray(body.signedTransactions)) out.push(...body.signedTransactions.filter((s): s is string => typeof s === 'string'));
      if (body.hasMore !== true) return out;
      if (typeof body.revision !== 'string' || body.revision === revision) throw new Error('App Store history says hasMore without a new revision');
      revision = body.revision;
    }
    throw new Error(`App Store history exceeded ${MAX_HISTORY_PAGES} pages`);
  }

  /** GET /inApps/v1/subscriptions/{id} → each group's last transaction + renewal info (unverified). */
  async getAllSubscriptionStatuses(transactionId: string): Promise<AppleSubscriptionStatus[]> {
    const { body } = await this.get(`/inApps/v1/subscriptions/${encodeURIComponent(transactionId)}`);
    const groups = (body as { data?: unknown }).data;
    if (!Array.isArray(groups)) throw new Error('App Store subscription statuses lack data');
    const out: AppleSubscriptionStatus[] = [];
    for (const group of groups as Array<{ subscriptionGroupIdentifier?: string; lastTransactions?: unknown }>) {
      if (!Array.isArray(group.lastTransactions)) continue;
      for (const last of group.lastTransactions as Array<Record<string, unknown>>) {
        out.push({
          subscriptionGroupIdentifier: String(group.subscriptionGroupIdentifier ?? ''),
          originalTransactionId: String(last.originalTransactionId ?? ''),
          status: Number(last.status),
          signedTransactionInfo: String(last.signedTransactionInfo ?? ''),
          signedRenewalInfo: String(last.signedRenewalInfo ?? ''),
        });
      }
    }
    return out;
  }

  private async get(path: string, pinned?: 'production' | 'sandbox'): Promise<{ body: unknown; environment: 'production' | 'sandbox' }> {
    const envs: Array<'production' | 'sandbox'> = pinned ? [pinned] : this.opts.environment ? [this.opts.environment] : ['production', 'sandbox'];
    for (let i = 0; i < envs.length; i++) {
      const environment = envs[i];
      const res = await storeRequest(this.fetchImpl, `${APP_STORE_API_BASE[environment]}${path}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${await this.authToken()}`, Accept: 'application/json' },
      });
      if (res.status === 404 && i < envs.length - 1) continue; // not in production: try the sandbox
      let body: unknown = undefined;
      try { body = res.text ? JSON.parse(res.text) : undefined; } catch { /* not JSON */ }
      if (!res.ok) {
        const err = (body ?? {}) as { errorCode?: number; errorMessage?: string };
        throw new AppStoreApiError(res.status, environment, err.errorCode, err.errorMessage);
      }
      return { body: body ?? {}, environment };
    }
    throw new Error('App Store Server API: no environment left to ask');
  }
}
