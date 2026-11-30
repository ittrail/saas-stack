import { and, eq } from 'drizzle-orm';
import { apps, entitlementGrants, webhookEvents } from '@saas-stack/db';
import type { PaygateDb, PlatformDb } from '@saas-stack/db';
import { AppError, openStoreSecret } from '@saas-stack/shared';
import type { Logger, StoredStoresConfig, StoreProducts } from '@saas-stack/shared';
import {
  AppStoreClient, GooglePlayClient, appleTransactionToGrant, decodeAppleNotification, googleProductToGrant,
  googleSubscriptionToGrant, parseRtdn, verifyAppleJws, verifyPubSubPush,
  type AppleRenewalInfo, type AppleTransaction,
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
 */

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

export class StoreService {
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

  private async apple(appId: string) {
    const cfg = (await this.stores(appId)).apple;
    if (!cfg) throw new AppError(`App '${appId}' declares no App Store setup (stores.apple)`, 409, 'STORE_NOT_CONFIGURED');
    const client = cfg.privateKeyEnc
      ? new AppStoreClient({
        issuerId: cfg.issuerId, keyId: cfg.keyId, bundleId: cfg.bundleId, environment: cfg.environment,
        privateKey: openStoreSecret(cfg.privateKeyEnc, this.encryptionPassword),
        ...(this.overrides.fetch ? { fetch: this.overrides.fetch } : {}),
      })
      : null;
    return { cfg, client };
  }

  private async google(appId: string) {
    const cfg = (await this.stores(appId)).google;
    if (!cfg || !cfg.serviceAccountJsonEnc) throw new AppError(`App '${appId}' declares no Google Play setup (stores.google)`, 409, 'STORE_NOT_CONFIGURED');
    const client = new GooglePlayClient({
      packageName: cfg.packageName,
      serviceAccountJson: openStoreSecret(cfg.serviceAccountJsonEnc, this.encryptionPassword),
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
        if (item.tx.type !== 'Auto-Renewable Subscription') continue;
        try {
          const statuses = await client.getAllSubscriptionStatuses(item.tx.originalTransactionId);
          const mine = statuses.find((st) => st.originalTransactionId === item.tx.originalTransactionId);
          if (mine) {
            item.tx = await verify(mine.signedTransactionInfo);
            item.renewal = await verifyAppleJws<AppleRenewalInfo>(mine.signedRenewalInfo, this.verifyOpts());
          }
        } catch (err) {
          this.logger.warn({ err, appId }, 'Could not read the App Store subscription status; granting from the transaction alone');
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
      const grant = appleTransactionToGrant(tx, renewal, this.now());
      const product = productLookup(cfg.products, grant.productId);
      if (!product) {
        if (input.restore) continue;
        throw new AppError(`App Store product '${grant.productId}' is not mapped to a tier in stores.apple.products`, 400, 'STORE_PRODUCT_UNKNOWN');
      }
      granted.push(await this.upsertGrant(appId, userId, 'apple', {
        externalId: grant.ownership === 'family_shared' ? `${grant.externalId}:${userId}` : grant.externalId,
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
      }));
    }
    return { grants: granted, ...(await this.stripeWarning(appId, userId)) };
  }

  /** App Store Server Notifications V2. Answers 200 for anything it has handled or may ignore. */
  async appleNotification(appId: string, signedPayload: string): Promise<{ handled: boolean; reason?: string }> {
    const { cfg } = await this.apple(appId);
    const note = await decodeAppleNotification(signedPayload, {
      bundleId: cfg.bundleId,
      ...this.verifyOpts(),
    }).catch((err) => { throw storeRefusal(err, 401); });
    if (!(await this.firstDelivery(appId, 'apple', note.notificationUUID, note.notificationType, { notificationType: note.notificationType, subtype: note.subtype }))) {
      return { handled: true, reason: 'duplicate' };
    }
    if (note.notificationType === 'TEST' || !note.transaction) return { handled: true, reason: 'nothing to apply' };

    const tx = note.transaction;
    const grant = appleTransactionToGrant(tx, note.renewal, this.now());
    const product = productLookup(cfg.products, grant.productId);
    if (!product) {
      this.logger.warn({ appId, productId: grant.productId, type: note.notificationType }, 'App Store notification for an unmapped product');
      return { handled: true, reason: 'unmapped product' };
    }

    // Which grant it is about: the one already stored for this original
    // transaction (a family member's key carries their user id), else a new
    // one for the account the purchase names.
    const existing = await this.db
      .select({ userId: entitlementGrants.userId, externalId: entitlementGrants.externalId })
      .from(entitlementGrants)
      .where(and(eq(entitlementGrants.appId, appId), eq(entitlementGrants.source, 'apple')));
    const targets = existing.filter((g) => g.externalId === grant.externalId || g.externalId.startsWith(`${grant.externalId}:`));
    if (targets.length === 0 && grant.appAccountToken && UUID_RE.test(grant.appAccountToken)) {
      targets.push({ userId: grant.appAccountToken, externalId: grant.externalId });
    }
    if (targets.length === 0) {
      this.logger.warn({ appId, type: note.notificationType, originalTransactionId: grant.externalId }, 'App Store notification for a purchase no account has reported yet; it is applied when the app reports it');
      return { handled: true, reason: 'unknown purchase' };
    }
    // REVOKE with FAMILY_SHARED: the purchaser stopped sharing — every family
    // member's grant ends, the purchaser's own is unaffected unless it says so.
    const revokedFamily = note.notificationType === 'REVOKE' && tx.inAppOwnershipType === 'FAMILY_SHARED';
    for (const target of targets) {
      await this.upsertGrant(appId, target.userId, 'apple', {
        externalId: target.externalId,
        tier: product.tier,
        kind: grant.kind,
        status: revokedFamily || note.notificationType === 'REFUND' || note.notificationType === 'REVOKE' ? 'revoked' : grant.status,
        billingCycle: product.cycle === 'once' ? null : product.cycle,
        productId: grant.productId,
        latestTransactionId: grant.latestTransactionId,
        ownership: target.externalId.includes(':') ? 'family_shared' : grant.ownership,
        environment: grant.environment,
        autoRenew: grant.autoRenew,
        expiresAt: grant.expiresAt,
        acknowledged: true,
        revokeReason: note.notificationType === 'REFUND' ? 'App Store refund' : note.notificationType === 'REVOKE' ? 'App Store revocation' : undefined,
      });
    }
    return { handled: true };
  }

  // ── Google Play ─────────────────────────────────────────────────────────

  async reportGoogle(appId: string, userId: string, input: { purchaseToken: string; productId: string }) {
    const { cfg, client } = await this.google(appId);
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
        autoRenew: grant.autoRenew, expiresAt: grant.expiresAt, acknowledged: grant.acknowledged,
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
        environment: grant.environment, autoRenew: null, expiresAt: null, acknowledged: grant.acknowledged,
      });
      if (!grant.acknowledged) await this.acknowledge(appId, client, 'product', grant.productId, input.purchaseToken);
    }
    return { grants: [granted], ...(await this.stripeWarning(appId, userId)) };
  }

  /** Real-time developer notifications (Pub/Sub push). */
  async googleNotification(appId: string, body: unknown, auth: { authorization?: string; token?: string }) {
    const { cfg, client } = await this.google(appId);
    await this.authenticatePush(cfg, auth);
    const rtdn = parseRtdn(body);
    if (rtdn.packageName !== cfg.packageName) throw new AppError('The notification is for another package', 400, 'STORE_VERIFICATION_FAILED');
    if (!(await this.firstDelivery(appId, 'google', rtdn.messageId, 'rtdn', { ...rtdn }))) return { handled: true, reason: 'duplicate' };
    if (rtdn.test) return { handled: true, reason: 'test' };

    if (rtdn.voided) {
      await this.revokeByToken(appId, rtdn.voided.purchaseToken, 'Google Play voided purchase');
      return { handled: true };
    }
    const token = rtdn.subscription?.purchaseToken ?? rtdn.oneTime?.purchaseToken;
    if (!token) return { handled: true, reason: 'nothing to apply' };

    if (rtdn.subscription) {
      const sub = await client.getSubscriptionV2(token);
      const grant = googleSubscriptionToGrant(token, sub);
      const product = productLookup(cfg.products, grant.productId, grant.basePlanId);
      const owner = await this.ownerOf(appId, token) ?? (grant.accountId && UUID_RE.test(grant.accountId) ? grant.accountId : null);
      if (!product || !owner) return { handled: true, reason: !product ? 'unmapped product' : 'unknown purchase' };
      if (grant.status === 'pending') return { handled: true, reason: 'pending' };
      if (grant.replaces) await this.expireReplaced(appId, grant.replaces);
      await this.upsertGrant(appId, owner, 'google', {
        externalId: token, tier: product.tier, kind: 'subscription', status: grant.status,
        billingCycle: product.cycle === 'once' ? null : product.cycle, productId: grant.productId,
        latestTransactionId: grant.latestTransactionId, ownership: 'purchased', environment: grant.environment,
        autoRenew: grant.autoRenew, expiresAt: grant.expiresAt, acknowledged: grant.acknowledged,
      });
      if (!grant.acknowledged && grant.status !== 'expired' && grant.status !== 'revoked') {
        await this.acknowledge(appId, client, 'subscription', grant.productId, token);
      }
    } else if (rtdn.oneTime) {
      const purchase = await client.getProductPurchase(rtdn.oneTime.sku, token);
      const grant = googleProductToGrant(rtdn.oneTime.sku, token, purchase);
      const product = productLookup(cfg.products, rtdn.oneTime.sku);
      const owner = await this.ownerOf(appId, token) ?? (grant.accountId && UUID_RE.test(grant.accountId) ? grant.accountId : null);
      if (!product || !owner || grant.status === 'pending') return { handled: true, reason: 'not applicable' };
      await this.upsertGrant(appId, owner, 'google', {
        externalId: token, tier: product.tier, kind: 'lifetime', status: grant.status, billingCycle: null,
        productId: grant.productId, latestTransactionId: grant.latestTransactionId, ownership: 'purchased',
        environment: grant.environment, autoRenew: null, expiresAt: null, acknowledged: grant.acknowledged,
      });
      if (!grant.acknowledged && grant.status === 'active') await this.acknowledge(appId, client, 'product', grant.productId, token);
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
        const { client } = await this.google(app.appId);
        for (const type of [0, 1] as const) {
          const list = await client.listVoidedPurchases({ startTimeMillis: now.getTime() - 3 * 86_400_000, type });
          for (const v of list) {
            if (await this.revokeByToken(app.appId, v.purchaseToken, 'Google Play voided purchase')) voided += 1;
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
      const expected = openStoreSecret(cfg.pushTokenEnc, this.encryptionPassword);
      if (auth.token && auth.token === expected) return;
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

  private async revokeByToken(appId: string, token: string, reason: string): Promise<boolean> {
    const rows = await this.db.update(entitlementGrants)
      .set({ status: 'revoked', revokedAt: new Date(), revokeReason: reason, updatedAt: new Date() })
      .where(and(eq(entitlementGrants.appId, appId), eq(entitlementGrants.source, 'google'), eq(entitlementGrants.externalId, token)))
      .returning({ userId: entitlementGrants.userId, status: entitlementGrants.status });
    for (const row of rows) this.subscriptions.notifyChanged(appId, row.userId);
    return rows.length > 0;
  }

  /** Dedupe a store notification on its own id, in the same ledger as provider webhooks. */
  private async firstDelivery(appId: string, provider: string, id: string, type: string, payload: Record<string, unknown>): Promise<boolean> {
    const inserted = await this.db.insert(webhookEvents)
      .values({ appId, provider, eventType: type.slice(0, 100), providerEventId: `${provider}:${id}`, payload, status: 'processed', processedAt: new Date() })
      .onConflictDoNothing()
      .returning({ id: webhookEvents.id });
    return inserted.length > 0;
  }

  private async stripeWarning(appId: string, userId: string): Promise<{ warning?: string }> {
    // Order S18: the money is taken, so the purchase is recorded — but the
    // customer now pays twice, and the app should tell them where to cancel.
    const sub = await this.subscriptions.getSubscription(appId, userId);
    return hasLiveProviderSubscription(sub) ? { warning: 'stripe_subscription_active' } : {};
  }

  /** Write a grant, mail the customer on what changes, tell the app. */
  private async upsertGrant(appId: string, userId: string, source: 'apple' | 'google', g: {
    externalId: string; tier: string; kind: 'subscription' | 'lifetime'; status: string; billingCycle: string | null;
    productId: string; latestTransactionId: string | null; ownership: string; environment: string; autoRenew: boolean | null;
    expiresAt: Date | null; acknowledged: boolean; revokeReason?: string;
  }) {
    const before = await this.db.select({ id: entitlementGrants.id, userId: entitlementGrants.userId, status: entitlementGrants.status })
      .from(entitlementGrants)
      .where(and(eq(entitlementGrants.source, source), eq(entitlementGrants.externalId, g.externalId)))
      .limit(1);
    if (before[0] && before[0].userId !== userId) {
      throw new AppError('This purchase is already recorded for another account', 409, 'STORE_ACCOUNT_MISMATCH');
    }
    const now = new Date();
    const values = {
      appId, userId, source, tier: g.tier, kind: g.kind, status: g.status, billingCycle: g.billingCycle, productId: g.productId,
      externalId: g.externalId, latestTransactionId: g.latestTransactionId, ownership: g.ownership, environment: g.environment,
      autoRenew: g.autoRenew, expiresAt: g.expiresAt, acknowledged: g.acknowledged, updatedAt: now,
      ...(g.status === 'revoked' ? { revokedAt: now, revokeReason: g.revokeReason ?? null } : {}),
    };
    await this.db.insert(entitlementGrants).values(values)
      .onConflictDoUpdate({ target: [entitlementGrants.source, entitlementGrants.externalId], set: values });

    const wasLive = before[0] && ['active', 'grace', 'billing_retry'].includes(before[0].status);
    const isLive = ['active', 'grace', 'billing_retry'].includes(g.status);
    const storeName = storeDisplayName(source);
    if (!before[0] && isLive) {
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
