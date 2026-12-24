import { createHash, timingSafeEqual } from 'node:crypto';
import { and, eq, inArray, like, or, sql } from 'drizzle-orm';
import { apps, entitlementGrants, webhookEvents } from '@saas-stack/db';
import type { PaygateDb, PlatformDb } from '@saas-stack/db';
import { AppError, openStoreSecret } from '@saas-stack/shared';
import { LIVE_GRANT_STATUSES } from './entitlement-service.js';
import type { Logger, StoredStoresConfig, StoreProducts } from '@saas-stack/shared';
import {
  AppStoreClient, GooglePlayClient, appleTransactionToGrant, decodeAppleNotification, googleProductToGrant,
  googleSubscriptionToGrant, parseRtdn, verifyAppleJws, verifyPubSubPush,
  type AppleGrant, type AppleNotification, type AppleRenewalInfo, type AppleTransaction, type Rtdn,
} from '../stores/index.js';
import type { NotificationService } from './notification-service.js';
import type { SubscriptionService } from './subscription-service.js';
import { hasLiveProviderSubscription } from './purchase-guard.js';
import { storeDisplayName } from './store-links.js';

/**
 * PURCHASES MADE IN THE APP STORE AND ON GOOGLE PLAY (orders S16–S18).
 *
 * A store purchase reaches the stack two ways, and both end in the same row
 * of `entitlement_grants`, which the entitlement (S8) merges with Stripe:
 *
 *   - the app REPORTS it right after the purchase (or on "restore"):
 *     `POST /api/v1/:app/users/:user/stores/apple/transactions` with the
 *     signed transaction or its id, `…/stores/google/purchases` with the
 *     purchase token — or the same through the user-token routes;
 *   - the store NOTIFIES the stack: App Store Server Notifications V2 at
 *     `/webhooks/apple/:app`, Google's real-time developer notifications
 *     (Pub/Sub push) at `/webhooks/google/:app` — renewals, grace periods,
 *     billing retries, expiry, refunds, revocations, family sharing.
 *
 * Nothing is trusted that the store did not sign or answer: an Apple
 * transaction is verified against Apple's root, a Google purchase is fetched
 * from the Play Developer API. A purchase belongs to the account it names —
 * Apple's `appAccountToken`, Google's `obfuscatedExternalAccountId`, both the
 * stack user id the app passed to the store — and one naming another account
 * is refused. Google purchases are acknowledged on first sight (Google refunds
 * an unacknowledged one after three days), and the sweep acknowledges any it
 * missed and reads the voided-purchases list.
 *
 * What the store said LAST counts, whichever way and in whatever order it
 * arrives: a signed transaction stays genuine after the purchase was refunded,
 * so its date decides (`supersedes`).
 */

/** Apple's Family Sharing: the buyer and up to five members. */
const FAMILY_MEMBERS = 5;

/** How long a purchase of Apple's test environment unlocks for an app that does not say which one it uses. */
const TEST_PURCHASE_MS = 24 * 60 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A store product id → the tier and term it sells. Google ids may be `subscriptionId:basePlanId`. */
export function productLookup(products: StoreProducts | undefined, productId: string, basePlanId?: string | null): { tier: string; cycle: 'monthly' | 'yearly' | 'once' } | null {
  for (const [tier, ids] of Object.entries(products ?? {})) {
    for (const cycle of ['monthly', 'yearly', 'once'] as const) {
      const id = ids[cycle];
      if (!id) continue;
      if (id === productId || (basePlanId && id === `${productId}:${basePlanId}`)) return { tier, cycle };
    }
  }
  return null;
}

interface StoreGrant {
  externalId: string; tier: string; kind: 'subscription' | 'lifetime'; status: string; billingCycle: string | null;
  productId: string; latestTransactionId: string | null; ownership: string; environment: string; autoRenew: boolean | null;
  expiresAt: Date | null; acknowledged: boolean; revokeReason?: string;
  /** Whose share of a family's purchase it is, when the member reports it. */
  memberId?: string;
  /** When the store signed this state, or was asked for it. */
  asOf: Date;
}
type RecordedGrant = typeof entitlementGrants.$inferSelect;

/**
 * Whether what the store says now takes the place of what is on record. Apple
 * dates what it signs. Google is asked, and goes on calling a purchase bought
 * whose money it gave back; only another order is another payment.
 */
function supersedes(now: StoreGrant, before: RecordedGrant): boolean {
  if (before.status === 'revoked' && before.source === 'google') {
    return now.latestTransactionId !== null && now.latestTransactionId !== before.latestTransactionId;
  }
  const last = before.stateAt ?? (before.status === 'revoked' ? before.revokedAt : null);
  if (!last) return true;
  return before.status === 'revoked' && LIVE_GRANT_STATUSES.includes(now.status) ? now.asOf > last : now.asOf >= last;
}

/**
 * What an App Store transaction unlocks, given which environment the app
 * says it sells in. The test environment (TestFlight, Apple's reviewers) signs
 * like the real one and costs nothing: an app that sells for real does not
 * accept it (`null`), and for one that does not say, it lasts a day.
 */
function appleGrant(tx: AppleTransaction, renewal: AppleRenewalInfo | undefined, declared: 'production' | 'sandbox' | undefined, now: Date): AppleGrant | null {
  const grant = appleTransactionToGrant(tx, renewal, now);
  if (declared) return grant.environment === declared ? grant : null;
  if (grant.environment === 'production') return grant;
  const day = new Date(tx.purchaseDate + TEST_PURCHASE_MS);
  const expiresAt = grant.expiresAt && grant.expiresAt < day ? grant.expiresAt : day;
  return { ...grant, expiresAt, status: LIVE_GRANT_STATUSES.includes(grant.status) && expiresAt <= now ? 'expired' : grant.status };
}

/**
 * The ledger entry that keeps a refund on record where no grant does: the
 * purchase was refunded before any account reported it, or the account it
 * was recorded for has been erased.
 */
export function refundMarker(appId: string, purchase: string, signedDate: number) {
  return {
    appId, provider: 'apple', eventType: 'REVOKED_BEFORE_REPORTED', providerEventId: `${REFUND_MARKER}${appId}:${purchase}`,
    payload: { purchase, signedDate }, status: 'processed', processedAt: new Date(),
  };
}
/** How the ids of those entries begin. */
export const REFUND_MARKER = 'apple:revoked:';

/** Whether two secrets are the same, in a time that says nothing about them. */
function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export class StoreService {
  /** The credentials opened so far, by their sealed form. Opening one is slow on purpose. */
  private readonly opened = new Map<string, { secret: string } | { error: unknown }>();

  constructor(
    private readonly db: PaygateDb,
    private readonly platformDb: PlatformDb,
    private readonly subscriptions: SubscriptionService,
    private readonly notifications: NotificationService,
    private readonly encryptionPassword: string,
    private readonly logger: Logger,
    private readonly overrides: { appleRootPem?: string; googleJwks?: unknown; fetch?: typeof fetch; now?: () => Date } = {},
  ) {}

  private now(): Date {
    return this.overrides.now ? this.overrides.now() : new Date();
  }

  private verifyOpts(): { rootPem?: string; now?: Date } {
    return {
      ...(this.overrides.appleRootPem ? { rootPem: this.overrides.appleRootPem } : {}),
      ...(this.overrides.now ? { now: this.overrides.now() } : {}),
    };
  }

  // ── Configuration ───────────────────────────────────────────────────────

  private async stores(appId: string): Promise<StoredStoresConfig> {
    const rows = await this.platformDb.select({ config: apps.config }).from(apps).where(eq(apps.appId, appId)).limit(1);
    return ((rows[0]?.config as { stores?: StoredStoresConfig | null } | null)?.stores) ?? {};
  }

  private open(sealed: string): string {
    let known = this.opened.get(sealed);
    if (!known) {
      try {
        known = { secret: openStoreSecret(sealed, this.encryptionPassword) };
      } catch (error) {
        known = { error };
      }
      if (this.opened.size >= 500) this.opened.clear();
      this.opened.set(sealed, known);
    }
    if ('error' in known) throw known.error;
    return known.secret;
  }

  private async appleConfig(appId: string) {
    const cfg = (await this.stores(appId)).apple;
    if (!cfg) throw new AppError(`App '${appId}' declares no App Store setup (stores.apple)`, 409, 'STORE_NOT_CONFIGURED');
    return cfg;
  }

  private async apple(appId: string) {
    const cfg = await this.appleConfig(appId);
    const client = cfg.privateKeyEnc
      ? new AppStoreClient({
        issuerId: cfg.issuerId, keyId: cfg.keyId, bundleId: cfg.bundleId, environment: cfg.environment,
        privateKey: this.open(cfg.privateKeyEnc),
        ...(this.overrides.fetch ? { fetch: this.overrides.fetch } : {}),
      })
      : null;
    return { cfg, client };
  }

  private async googleConfig(appId: string) {
    const cfg = (await this.stores(appId)).google;
    if (!cfg || !cfg.serviceAccountJsonEnc) throw new AppError(`App '${appId}' declares no Google Play setup (stores.google)`, 409, 'STORE_NOT_CONFIGURED');
    return { ...cfg, serviceAccountJsonEnc: cfg.serviceAccountJsonEnc };
  }

  private async google(appId: string) {
    const cfg = await this.googleConfig(appId);
    const client = new GooglePlayClient({
      packageName: cfg.packageName,
      serviceAccountJson: this.open(cfg.serviceAccountJsonEnc),
      ...(this.overrides.fetch ? { fetch: this.overrides.fetch } : {}),
    });
    return { cfg, client };
  }

  // ── App Store ───────────────────────────────────────────────────────────

  /** The app reports a purchase (or asks to restore). Returns what was granted. */
  async reportApple(appId: string, userId: string, input: { signedTransaction?: string; transactionId?: string; restore?: boolean }) {
    const { cfg, client } = await this.apple(appId);
    const verify = (jws: string) => verifyAppleJws<AppleTransaction>(jws, this.verifyOpts());
    let first: AppleTransaction;
    if (input.signedTransaction) {
      first = await verify(input.signedTransaction).catch((err) => { throw storeRefusal(err); });
    } else if (input.transactionId && client) {
      first = await verify(await client.getTransactionInfo(input.transactionId)).catch((err) => { throw storeRefusal(err); });
    } else {
      throw new AppError('Send signedTransaction, or transactionId with an App Store API key declared', 400, 'VALIDATION_ERROR');
    }
    if (first.bundleId !== cfg.bundleId) throw new AppError('The transaction is not for this app', 400, 'STORE_VERIFICATION_FAILED');

    // Every transaction of the customer when restoring; the current state of a
    // subscription (its latest transaction and renewal info) either way.
    const transactions: Array<{ tx: AppleTransaction; renewal?: AppleRenewalInfo }> = [];
    if (input.restore && client) {
      for (const jws of await client.getTransactionHistory(first.originalTransactionId)) {
        transactions.push({ tx: await verify(jws) });
      }
    } else {
      transactions.push({ tx: first });
    }
    if (client) {
      for (const item of transactions) {
        try {
          if (item.tx.type !== 'Auto-Renewable Subscription') {
            // What the app sent may be older than a refund.
            if (input.signedTransaction && !input.restore) item.tx = await verify(await client.getTransactionInfo(item.tx.transactionId));
            continue;
          }
          const statuses = await client.getAllSubscriptionStatuses(item.tx.originalTransactionId);
          const mine = statuses.find((st) => st.originalTransactionId === item.tx.originalTransactionId);
          if (mine) {
            item.tx = await verify(mine.signedTransactionInfo);
            item.renewal = await verifyAppleJws<AppleRenewalInfo>(mine.signedRenewalInfo, this.verifyOpts());
          }
        } catch (err) {
          this.logger.warn({ err, appId }, 'Could not read the state of an App Store purchase; granting from the transaction alone');
        }
      }
    }

    const granted = [];
    const seen = new Set<string>();
    for (const { tx, renewal } of transactions) {
      if (seen.has(tx.originalTransactionId)) continue;
      seen.add(tx.originalTransactionId);
      if (tx.appAccountToken && tx.appAccountToken.toLowerCase() !== userId.toLowerCase()) {
        throw new AppError('This purchase belongs to another account', 403, 'STORE_ACCOUNT_MISMATCH');
      }
      const grant = appleGrant(tx, renewal, cfg.environment, this.now());
      if (!grant) {
        if (input.restore) continue;
        throw new AppError(`This purchase was not made in the App Store's ${cfg.environment} environment, which is the one this app declares (stores.apple.environment)`, 400, 'STORE_ENVIRONMENT_MISMATCH');
      }
      const product = productLookup(cfg.products, grant.productId);
      if (!product) {
        if (input.restore) continue;
        throw new AppError(`App Store product '${grant.productId}' is not mapped to a tier in stores.apple.products`, 400, 'STORE_PRODUCT_UNKNOWN');
      }
      granted.push(await this.upsertGrant(appId, userId, 'apple', {
        externalId: grant.ownership === 'family_shared' ? `${grant.externalId}:${userId}` : grant.externalId,
        ...(grant.ownership === 'family_shared' ? { memberId: tx.appTransactionId ?? tx.transactionId } : {}),
        tier: product.tier,
        kind: grant.kind,
        status: grant.status,
        billingCycle: product.cycle === 'once' ? null : product.cycle,
        productId: grant.productId,
        latestTransactionId: grant.latestTransactionId,
        ownership: grant.ownership,
        environment: grant.environment,
        autoRenew: grant.autoRenew,
        expiresAt: grant.expiresAt,
        acknowledged: true,
        asOf: new Date(tx.signedDate),
      }));
    }
    return { grants: granted, ...(await this.stripeWarning(appId, userId)) };
  }

  /** App Store Server Notifications V2. Answers 200 for anything it has handled or may ignore. */
  async appleNotification(appId: string, signedPayload: string): Promise<{ handled: boolean; reason?: string }> {
    const cfg = await this.appleConfig(appId);
    const note = await decodeAppleNotification(signedPayload, {
      bundleId: cfg.bundleId,
      ...this.verifyOpts(),
    }).catch((err) => { throw storeRefusal(err, 401); });
    return this.once(appId, 'apple', note.notificationUUID, note.notificationType, { notificationType: note.notificationType, subtype: note.subtype },
      () => this.applyAppleNotification(appId, cfg, note));
  }

  private async applyAppleNotification(appId: string, cfg: NonNullable<StoredStoresConfig['apple']>, note: AppleNotification): Promise<{ handled: boolean; reason?: string }> {
    const tx = note.transaction;
    if (note.notificationType === 'TEST' || !tx) return { handled: true, reason: 'nothing to apply' };
    if (tx.type !== 'Auto-Renewable Subscription' && tx.type !== 'Non-Consumable') return { handled: true, reason: 'nothing to apply' };

    const grant = appleGrant(tx, note.renewal, cfg.environment, this.now());
    if (!grant) return { handled: true, reason: 'other environment' };
    const product = productLookup(cfg.products, grant.productId);
    if (!product) {
      this.logger.warn({ appId, productId: grant.productId, type: note.notificationType }, 'App Store notification for an unmapped product');
      return { handled: true, reason: 'unmapped product' };
    }

    // Which grants it is about: those already stored for this original
    // transaction (a family member's key carries their user id), else a new
    // one for the account the purchase names. What happens to a member's
    // share is that member's, and never the buyer's own.
    const family = grant.ownership === 'family_shared';
    const stored = await this.db
      .select()
      .from(entitlementGrants)
      .where(and(
        eq(entitlementGrants.appId, appId),
        eq(entitlementGrants.source, 'apple'),
        or(eq(entitlementGrants.externalId, grant.externalId), like(entitlementGrants.externalId, `${grant.externalId}:%`)),
      ));
    const shares = stored.filter((r) => r.externalId.includes(':'));
    const own = shares.filter((r) => r.memberId === (tx.appTransactionId ?? tx.transactionId));
    const recorded = !family ? stored : own.length > 0 ? own : shares;
    const targets: Array<Pick<RecordedGrant, 'userId' | 'externalId'>> = [...recorded];
    if (recorded.length === 0 && grant.appAccountToken && UUID_RE.test(grant.appAccountToken)) {
      targets.push({ userId: grant.appAccountToken, externalId: family ? `${grant.externalId}:${grant.appAccountToken}` : grant.externalId });
    }
    if (note.notificationType === 'REFUND' && grant.kind === 'subscription' && recorded.some((r) =>
      r.latestTransactionId !== grant.latestTransactionId && r.expiresAt && grant.expiresAt && r.expiresAt > grant.expiresAt)) {
      this.logger.info({ appId, originalTransactionId: grant.externalId, transactionId: grant.latestTransactionId }, 'App Store refund of an earlier period; the current one was paid for and goes on');
      return { handled: true, reason: 'earlier period' };
    }
    const revoked = note.notificationType === 'REFUND' || note.notificationType === 'REVOKE' || grant.status === 'revoked';
    if (targets.length === 0) {
      if (revoked) await this.rememberRevoked(appId, family ? `${grant.externalId}:family` : grant.externalId, tx.signedDate);
      this.logger.warn({ appId, type: note.notificationType, originalTransactionId: grant.externalId }, 'App Store notification for a purchase no account has reported yet; it is applied when the app reports it');
      return { handled: true, reason: 'unknown purchase' };
    }
    for (const target of targets) {
      await this.upsertGrant(appId, target.userId, 'apple', {
        externalId: target.externalId,
        tier: product.tier,
        kind: grant.kind,
        status: revoked ? 'revoked' : grant.status,
        billingCycle: product.cycle === 'once' ? null : product.cycle,
        productId: grant.productId,
        latestTransactionId: grant.latestTransactionId,
        ownership: target.externalId.includes(':') ? 'family_shared' : grant.ownership,
        environment: grant.environment,
        autoRenew: grant.autoRenew,
        expiresAt: grant.expiresAt,
        acknowledged: true,
        asOf: new Date(tx.signedDate),
        revokeReason: note.notificationType === 'REFUND' ? 'App Store refund' : note.notificationType === 'REVOKE' ? 'App Store revocation' : undefined,
      });
    }
    return { handled: true };
  }

  // ── Google Play ─────────────────────────────────────────────────────────

  async reportGoogle(appId: string, userId: string, input: { purchaseToken: string; productId: string }) {
    const { cfg, client } = await this.google(appId);
    const asOf = new Date();
    const mapped = productLookup(cfg.products, input.productId);
    const subscriptionMapped = mapped && mapped.cycle !== 'once';
    let granted;
    if (subscriptionMapped || !mapped) {
      const sub = await client.getSubscriptionV2(input.purchaseToken).catch((err) => { throw storeRefusal(err); });
      const grant = googleSubscriptionToGrant(input.purchaseToken, sub);
      const product = productLookup(cfg.products, grant.productId, grant.basePlanId);
      if (!product) throw new AppError(`Google Play product '${grant.productId}' is not mapped to a tier in stores.google.products`, 400, 'STORE_PRODUCT_UNKNOWN');
      this.assertAccount(grant.accountId, userId);
      if (grant.status === 'pending') throw new AppError('The purchase is still pending at Google Play', 409, 'PURCHASE_PENDING');
      if (grant.replaces) await this.expireReplaced(appId, grant.replaces);
      granted = await this.upsertGrant(appId, userId, 'google', {
        externalId: grant.externalId, tier: product.tier, kind: 'subscription', status: grant.status,
        billingCycle: product.cycle === 'once' ? null : product.cycle, productId: grant.productId,
        latestTransactionId: grant.latestTransactionId, ownership: 'purchased', environment: grant.environment,
        autoRenew: grant.autoRenew, expiresAt: grant.expiresAt, acknowledged: grant.acknowledged, asOf,
      });
      if (!grant.acknowledged) await this.acknowledge(appId, client, 'subscription', grant.productId, input.purchaseToken);
    } else {
      const purchase = await client.getProductPurchase(input.productId, input.purchaseToken).catch((err) => { throw storeRefusal(err); });
      const grant = googleProductToGrant(input.productId, input.purchaseToken, purchase);
      this.assertAccount(grant.accountId, userId);
      if (grant.status === 'pending') throw new AppError('The purchase is still pending at Google Play', 409, 'PURCHASE_PENDING');
      granted = await this.upsertGrant(appId, userId, 'google', {
        externalId: grant.externalId, tier: mapped.tier, kind: 'lifetime', status: grant.status, billingCycle: null,
        productId: grant.productId, latestTransactionId: grant.latestTransactionId, ownership: 'purchased',
        environment: grant.environment, autoRenew: null, expiresAt: null, acknowledged: grant.acknowledged, asOf,
      });
      if (!grant.acknowledged) await this.acknowledge(appId, client, 'product', grant.productId, input.purchaseToken);
    }
    return { grants: [granted], ...(await this.stripeWarning(appId, userId)) };
  }

  /** Real-time developer notifications (Pub/Sub push). */
  async googleNotification(appId: string, body: unknown, auth: { authorization?: string; token?: string }) {
    const cfg = await this.googleConfig(appId);
    // Anybody can call this address: nothing is done before the push is known to be Google's.
    await this.authenticatePush(cfg, auth);
    const rtdn = parseRtdn(body);
    if (rtdn.packageName !== cfg.packageName) throw new AppError('The notification is for another package', 400, 'STORE_VERIFICATION_FAILED');
    return this.once(appId, 'google', rtdn.messageId, 'rtdn', { ...rtdn }, () => this.applyGoogleNotification(appId, cfg, rtdn));
  }

  private async applyGoogleNotification(appId: string, cfg: NonNullable<StoredStoresConfig['google']>, rtdn: Rtdn): Promise<{ handled: boolean; reason?: string }> {
    if (rtdn.test) return { handled: true, reason: 'test' };

    const { client } = await this.google(appId);
    if (rtdn.voided) {
      await this.voided(appId, client, cfg.products, rtdn.voided.purchaseToken, rtdn.voided.orderId);
      return { handled: true };
    }
    const token = rtdn.subscription?.purchaseToken ?? rtdn.oneTime?.purchaseToken;
    if (!token) return { handled: true, reason: 'nothing to apply' };

    const asOf = new Date();
    if (rtdn.subscription) {
      return await this.applyGoogleSubscription(appId, client, cfg.products, token);
    } else if (rtdn.oneTime) {
      const purchase = await client.getProductPurchase(rtdn.oneTime.sku, token);
      const grant = googleProductToGrant(rtdn.oneTime.sku, token, purchase);
      const product = productLookup(cfg.products, rtdn.oneTime.sku);
      const owner = await this.ownerOf(appId, token) ?? (grant.accountId && UUID_RE.test(grant.accountId) ? grant.accountId : null);
      if (!product || !owner || grant.status === 'pending') return { handled: true, reason: 'not applicable' };
      await this.upsertGrant(appId, owner, 'google', {
        externalId: token, tier: product.tier, kind: 'lifetime', status: grant.status, billingCycle: null,
        productId: grant.productId, latestTransactionId: grant.latestTransactionId, ownership: 'purchased',
        environment: grant.environment, autoRenew: null, expiresAt: null, acknowledged: grant.acknowledged, asOf,
      });
      if (!grant.acknowledged && grant.status === 'active') await this.acknowledge(appId, client, 'product', grant.productId, token);
    }
    return { handled: true };
  }

  /** What Google answers about a subscription, on its record. */
  private async applyGoogleSubscription(appId: string, client: GooglePlayClient, products: StoreProducts, token: string): Promise<{ handled: boolean; reason?: string }> {
    const asOf = new Date();
    const sub = await client.getSubscriptionV2(token);
    const grant = googleSubscriptionToGrant(token, sub);
    const product = productLookup(products, grant.productId, grant.basePlanId);
    const owner = await this.ownerOf(appId, token) ?? (grant.accountId && UUID_RE.test(grant.accountId) ? grant.accountId : null);
    if (!product || !owner) return { handled: true, reason: !product ? 'unmapped product' : 'unknown purchase' };
    if (grant.status === 'pending') return { handled: true, reason: 'pending' };
    if (grant.replaces) await this.expireReplaced(appId, grant.replaces);
    await this.upsertGrant(appId, owner, 'google', {
      externalId: token, tier: product.tier, kind: 'subscription', status: grant.status,
      billingCycle: product.cycle === 'once' ? null : product.cycle, productId: grant.productId,
      latestTransactionId: grant.latestTransactionId, ownership: 'purchased', environment: grant.environment,
      autoRenew: grant.autoRenew, expiresAt: grant.expiresAt, acknowledged: grant.acknowledged, asOf,
    });
    if (!grant.acknowledged && grant.status !== 'expired' && grant.status !== 'revoked') {
      await this.acknowledge(appId, client, 'subscription', grant.productId, token);
    }
    return { handled: true };
  }

  /**
   * The sweep: acknowledge every Google purchase still unacknowledged (Google
   * refunds one after three days), and revoke what Google lists as voided.
   */
  async sweep(now: Date = new Date()): Promise<{ acknowledged: number; voided: number }> {
    let acknowledged = 0;
    let voided = 0;
    const pending = await this.db
      .select()
      .from(entitlementGrants)
      .where(and(eq(entitlementGrants.source, 'google'), eq(entitlementGrants.acknowledged, false)))
      .limit(200);
    for (const grant of pending) {
      try {
        const { client } = await this.google(grant.appId);
        await this.acknowledge(grant.appId, client, grant.kind === 'lifetime' ? 'product' : 'subscription', grant.productId ?? '', grant.externalId);
        acknowledged += 1;
      } catch (err) {
        this.logger.error({ err, appId: grant.appId }, 'Could not acknowledge a Google Play purchase; Google refunds it after three days');
      }
    }
    const appsWithGoogle = await this.platformDb.select({ appId: apps.appId, config: apps.config }).from(apps);
    for (const app of appsWithGoogle) {
      const google = (app.config as { stores?: StoredStoresConfig | null } | null)?.stores?.google;
      if (!google?.serviceAccountJsonEnc) continue;
      try {
        const { cfg, client } = await this.google(app.appId);
        for (const type of [0, 1] as const) {
          const list = await client.listVoidedPurchases({ startTimeMillis: now.getTime() - 3 * 86_400_000, type });
          for (const v of list) {
            if (await this.voided(app.appId, client, cfg.products, v.purchaseToken, v.orderId)) voided += 1;
          }
        }
      } catch (err) {
        this.logger.warn({ err, appId: app.appId }, 'Could not read the Google Play voided purchases');
      }
    }
    return { acknowledged, voided };
  }

  // ── Shared ──────────────────────────────────────────────────────────────

  private assertAccount(accountId: string | null, userId: string): void {
    if (accountId && accountId.toLowerCase() !== userId.toLowerCase()) {
      throw new AppError('This purchase belongs to another account', 403, 'STORE_ACCOUNT_MISMATCH');
    }
  }

  private async authenticatePush(cfg: NonNullable<StoredStoresConfig['google']>, auth: { authorization?: string; token?: string }) {
    if (cfg.pubsubAudience) {
      await verifyPubSubPush(auth.authorization, cfg.pubsubAudience, this.overrides.googleJwks ? { jwks: this.overrides.googleJwks as never } : {})
        .catch((err) => { throw storeRefusal(err, 401); });
      return;
    }
    if (cfg.pushTokenEnc) {
      if (typeof auth.token === 'string' && sameSecret(auth.token, this.open(cfg.pushTokenEnc))) return;
    }
    throw new AppError('The notification could not be authenticated (declare pubsubAudience or pushToken)', 401, 'STORE_VERIFICATION_FAILED');
  }

  private async acknowledge(appId: string, client: GooglePlayClient, kind: 'subscription' | 'product', productId: string, token: string): Promise<void> {
    if (kind === 'subscription') await client.acknowledgeSubscription(productId, token);
    else await client.acknowledgeProduct(productId, token);
    await this.db.update(entitlementGrants)
      .set({ acknowledged: true, updatedAt: new Date() })
      .where(and(eq(entitlementGrants.source, 'google'), eq(entitlementGrants.externalId, token)));
    this.logger.info({ appId, productId }, 'Acknowledged a Google Play purchase');
  }

  private async ownerOf(appId: string, externalId: string): Promise<string | null> {
    const rows = await this.db.select({ userId: entitlementGrants.userId }).from(entitlementGrants)
      .where(and(eq(entitlementGrants.appId, appId), eq(entitlementGrants.externalId, externalId))).limit(1);
    return rows[0]?.userId ?? null;
  }

  private async expireReplaced(appId: string, externalId: string): Promise<void> {
    await this.db.update(entitlementGrants)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(and(eq(entitlementGrants.appId, appId), eq(entitlementGrants.source, 'google'), eq(entitlementGrants.externalId, externalId)));
  }

  /**
   * Google gave the money of an order back and lists it for days. It ends the
   * purchase the order paid for; a subscription renewed since then was paid
   * for again. Returns whether something ended.
   */
  private async voided(appId: string, client: GooglePlayClient, products: StoreProducts, token: string, orderId: string | undefined): Promise<boolean> {
    const mine = and(eq(entitlementGrants.appId, appId), eq(entitlementGrants.source, 'google'), eq(entitlementGrants.externalId, token));
    const recorded = async () => (await this.db.select().from(entitlementGrants).where(mine).limit(1))[0];
    let grant = await recorded();
    if (!grant || grant.status === 'revoked') return false;
    const another = () => Boolean(orderId && grant.latestTransactionId && grant.latestTransactionId !== orderId);
    if (another() && grant.kind === 'subscription') {
      // An earlier order, or one the stack has not heard of yet: Google knows.
      await this.applyGoogleSubscription(appId, client, products, token);
      grant = await recorded();
      if (another()) return false;
    }
    const now = new Date();
    await this.db.update(entitlementGrants)
      .set({ status: 'revoked', revokedAt: now, revokeReason: 'Google Play voided purchase', stateAt: now, updatedAt: now })
      .where(mine);
    this.subscriptions.notifyChanged(appId, grant.userId);
    return true;
  }

  /**
   * A purchase was refunded that no account has reported. The date is kept, in
   * the ledger of the store's notifications, for the day somebody does.
   */
  private async rememberRevoked(appId: string, externalId: string, signedDate: number): Promise<void> {
    const values = refundMarker(appId, externalId, signedDate);
    await this.db.insert(webhookEvents).values(values)
      .onConflictDoUpdate({ target: webhookEvents.providerEventId, set: { payload: values.payload, processedAt: values.processedAt } });
  }

  private async revokedBeforeReported(appId: string, externalId: string, asOf: Date): Promise<boolean> {
    const [purchase, share] = externalId.split(':');
    const keys = [purchase, ...(share ? [`${purchase}:family`] : [])].map((key) => `${REFUND_MARKER}${appId}:${key}`);
    const events = await this.db.select({ payload: webhookEvents.payload }).from(webhookEvents).where(inArray(webhookEvents.providerEventId, keys));
    return events.some((event) => Number((event.payload as { signedDate?: number }).signedDate) >= asOf.getTime());
  }

  /** One member's share serves one account, and a family has five members besides the buyer. */
  private async checkFamily(tx: Pick<PaygateDb, 'select'>, userId: string, g: StoreGrant, before: RecordedGrant | undefined): Promise<void> {
    const shares = (await tx.select().from(entitlementGrants)
      .where(and(eq(entitlementGrants.source, 'apple'), like(entitlementGrants.externalId, `${g.externalId.split(':')[0]}:%`))))
      .filter((share) => share.userId !== userId);
    if (shares.some((share) => share.memberId === g.memberId)) {
      throw new AppError('This purchase is already recorded for another account', 409, 'STORE_ACCOUNT_MISMATCH');
    }
    const now = this.now();
    const live = shares.filter((share) => LIVE_GRANT_STATUSES.includes(share.status) && (!share.expiresAt || share.expiresAt > now));
    if (!before && live.length >= FAMILY_MEMBERS) {
      throw new AppError(`This purchase is already shared with ${FAMILY_MEMBERS} other accounts`, 409, 'STORE_FAMILY_FULL');
    }
  }

  /**
   * Handle a store notification once, by its own id, in the same ledger as
   * provider webhooks. One that could not be handled is taken off it again:
   * the store repeats it.
   */
  private async once(
    appId: string, provider: string, id: string, type: string, payload: Record<string, unknown>,
    handle: () => Promise<{ handled: boolean; reason?: string }>,
  ): Promise<{ handled: boolean; reason?: string }> {
    const providerEventId = `${provider}:${id}`;
    const inserted = await this.db.insert(webhookEvents)
      .values({ appId, provider, eventType: type.slice(0, 100), providerEventId, payload, status: 'processed', processedAt: new Date() })
      .onConflictDoNothing()
      .returning({ id: webhookEvents.id });
    if (inserted.length === 0) return { handled: true, reason: 'duplicate' };
    try {
      return await handle();
    } catch (err) {
      await this.db.delete(webhookEvents).where(eq(webhookEvents.providerEventId, providerEventId));
      throw err;
    }
  }

  private async stripeWarning(appId: string, userId: string): Promise<{ warning?: string }> {
    // Order S18: the money is taken, so the purchase is recorded — but the
    // customer now pays twice, and the app should tell them where to cancel.
    const sub = await this.subscriptions.getSubscription(appId, userId);
    return hasLiveProviderSubscription(sub) ? { warning: 'stripe_subscription_active' } : {};
  }

  /** Write a grant, mail the customer on what changes, tell the app. */
  private async upsertGrant(appId: string, userId: string, source: 'apple' | 'google', state: StoreGrant) {
    const g = source === 'apple' && LIVE_GRANT_STATUSES.includes(state.status) && await this.revokedBeforeReported(appId, state.externalId, state.asOf)
      ? { ...state, status: 'revoked', revokeReason: 'App Store refund' }
      : state;
    const now = new Date();
    const values = {
      appId, userId, source, tier: g.tier, kind: g.kind, status: g.status, billingCycle: g.billingCycle, productId: g.productId,
      externalId: g.externalId, latestTransactionId: g.latestTransactionId, ownership: g.ownership, environment: g.environment,
      autoRenew: g.autoRenew, expiresAt: g.expiresAt, acknowledged: g.acknowledged, updatedAt: now, stateAt: g.asOf, memberId: g.memberId,
      ...(g.status === 'revoked' ? { revokedAt: now, revokeReason: g.revokeReason ?? null } : { revokedAt: null, revokeReason: null }),
    };
    // One state after the other: which one is newer is decided and written under the same lock.
    const { before, kept } = await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`store:${source}:${g.externalId.split(':')[0]}`}, 0))`);
      const [row] = await tx.select().from(entitlementGrants)
        .where(and(eq(entitlementGrants.source, source), eq(entitlementGrants.externalId, g.externalId)))
        .limit(1)
        .for('update');
      if (row && row.userId !== userId) {
        throw new AppError('This purchase is already recorded for another account', 409, 'STORE_ACCOUNT_MISMATCH');
      }
      if (g.memberId) await this.checkFamily(tx, userId, g, row);
      if (row && !supersedes(g, row)) return { before: row, kept: row };
      await tx.insert(entitlementGrants).values(values)
        .onConflictDoUpdate({ target: [entitlementGrants.source, entitlementGrants.externalId], set: values });
      return { before: row, kept: null };
    });
    if (kept) {
      this.logger.info({ appId, source, status: g.status, recorded: kept.status, asOf: g.asOf, stateAt: kept.stateAt }, 'A store purchase has a newer state on record; nothing changed');
      return { source, tier: kept.tier, kind: kept.kind, status: kept.status, expiresAt: kept.expiresAt?.toISOString() ?? null, productId: kept.productId };
    }

    const wasLive = before && LIVE_GRANT_STATUSES.includes(before.status);
    const isLive = LIVE_GRANT_STATUSES.includes(g.status);
    const storeName = storeDisplayName(source);
    if (!before && isLive) {
      await this.notifications.notify({
        key: g.kind === 'lifetime' ? 'purchase.lifetime' : 'subscription.started',
        appId, userId, dedupeKey: `${source}_${g.externalId}`,
        vars: { planName: await this.notifications.planDisplayName(appId, g.tier), storeName, isPaid: true, billingCycle: g.billingCycle ?? 'monthly' },
      });
    } else if (wasLive && !isLive) {
      await this.notifications.notify({
        key: 'subscription.ended', appId, userId, dedupeKey: `${source}_${g.externalId}_${g.status}_${now.toISOString().slice(0, 10)}`,
        vars: { planName: await this.notifications.planDisplayName(appId, g.tier), storeName },
      });
    }
    this.subscriptions.notifyChanged(appId, userId);
    return { source, tier: g.tier, kind: g.kind, status: g.status, expiresAt: g.expiresAt?.toISOString() ?? null, productId: g.productId };
  }
}

function storeRefusal(err: unknown, status = 400): AppError {
  const message = err instanceof Error ? err.message : String(err);
  return new AppError(`The store did not confirm this purchase: ${message}`, status, 'STORE_VERIFICATION_FAILED');
}
