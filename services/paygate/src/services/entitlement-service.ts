import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { billingConfig, entitlementGrants, financialTransactions } from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import type { Logger } from '@saas-stack/shared';
import type { SubscriptionRecord, SubscriptionService } from './subscription-service.js';
import { givesPaidTier, hasLiveProviderSubscription, planPageUrl } from './purchase-guard.js';
import { declaredAmounts, isListedTier, tierRankOf } from './tier-pricing.js';
import { storeDisplayName, storeManageUrl } from './store-links.js';

/**
 * ONE ANSWER TO "WHAT HAS THIS PERSON UNLOCKED?" (order S8).
 *
 * A customer can hold a plan through several doors at once — a Stripe
 * subscription, a one-time purchase that unlocked a tier for good, an App
 * Store or Google Play purchase, a plan the operator granted. An app used to
 * ask `/subscription`, which knows only the first and the last. This merges
 * all of them:
 *
 *   - the subscription row is `stripe` while it holds a live provider
 *     subscription, and `admin` while it holds a tier other than the
 *     registration tier without one (an operator's grant). A paused or unpaid
 *     subscription stays in the list with its status and never wins;
 *   - every active `entitlement_grants` row is a source of its own
 *     (`one_time`, `apple`, `google`);
 *   - the HIGHEST tier wins — rank is the declared tier order, later is higher
 *     — and on a tie a lifetime beats a subscription;
 *   - nothing at all is the registration tier, `source: null`.
 *
 * `everPaid` is for offers to new customers only: any completed payment, or
 * any store or one-time purchase ever (refunded ones included).
 */

export type EntitlementSourceName = 'stripe' | 'admin' | 'one_time' | 'apple' | 'google';

export interface EntitlementSource {
  source: EntitlementSourceName;
  tier: string;
  status: string;
  until: string | null;
  lifetime: boolean;
  manageUrl: string | null;
  storeName?: string;
  productId?: string | null;
  ownership?: string | null;
  autoRenew?: boolean | null;
  billingCycle?: string | null;
}

export interface Entitlement {
  tier: string;
  source: EntitlementSourceName | null;
  status: string;
  until: string | null;
  lifetime: boolean;
  manageUrl: string | null;
  everPaid: boolean;
  /** The winning tier as the app declared it — the only way a customer on an UNLISTED tier sees its name. */
  tierInfo: {
    key: string;
    displayName: Record<string, string> | null;
    listed: boolean;
    monthlyPrice?: string;
    annualPrice?: string;
    oneTimePrice?: string;
    currency?: string;
  } | null;
  sources: EntitlementSource[];
}

/** Grant statuses that still unlock: billing retry and grace are the store's own "keep access" states. */
export const LIVE_GRANT_STATUSES = ['active', 'grace', 'billing_retry'];

export interface GrantView {
  source: string;
  tier: string;
  kind: string;
  status: string;
  expiresAt: Date | null;
  productId: string | null;
  ownership: string | null;
  autoRenew: boolean | null;
  billingCycle: string | null;
}

export interface TierView {
  configData: unknown;
  displayName: unknown;
}

/**
 * The decision, without a database: which of a customer's sources wins.
 * `grants` are the LIVE ones (status and expiry already checked).
 */
export function resolveEntitlement(input: {
  sub: SubscriptionRecord;
  tiers: Map<string, TierView>;
  defaultTier: string;
  grants: GrantView[];
  everPaid: boolean;
  planUrl: string | null;
  packageName?: string | null;
}): Entitlement {
  const { sub, tiers, defaultTier, grants, everPaid, planUrl } = input;
  const sources: EntitlementSource[] = [];

  if (hasLiveProviderSubscription(sub)) {
    sources.push({
      source: 'stripe',
      tier: sub.tier,
      status: sub.cancelAtPeriodEnd && givesPaidTier(sub) ? 'cancelling' : sub.status,
      until: sub.deNoticeEnd ?? sub.currentPeriodEnd,
      lifetime: false,
      manageUrl: planUrl,
      billingCycle: sub.billingCycle,
    });
  }

  for (const grant of grants) {
    const store = grant.source === 'apple' || grant.source === 'google';
    sources.push({
      source: grant.source as EntitlementSourceName,
      tier: grant.tier,
      status: grant.status,
      until: grant.expiresAt?.toISOString() ?? null,
      lifetime: grant.kind === 'lifetime',
      manageUrl: store
        ? storeManageUrl(grant.source, { productId: grant.productId, packageName: grant.source === 'google' ? input.packageName : null })
        : planUrl,
      ...(store ? { storeName: storeDisplayName(grant.source) } : {}),
      productId: grant.productId,
      ownership: grant.ownership,
      autoRenew: grant.autoRenew,
      billingCycle: grant.billingCycle,
    });
  }

  // An operator's grant: a tier on the row that nobody pays for and that no
  // purchase explains. A lifetime purchase writes its tier on the row too
  // (so `/subscription` stays right for apps that read only that); that is
  // the purchase, not a grant.
  if (
    sub.id && !hasLiveProviderSubscription(sub) && sub.tier !== defaultTier && sub.status === 'active'
    && !grants.some((g) => g.tier === sub.tier)
  ) {
    sources.push({ source: 'admin', tier: sub.tier, status: 'active', until: null, lifetime: false, manageUrl: planUrl });
  }

  const rank = (tier: string) => tierRankOf(tiers.get(tier)?.configData);
  // A subscription nobody pays for at the moment is shown and unlocks nothing.
  const unlocking = sources.filter((s) => s.source !== 'stripe' || givesPaidTier(sub));
  const winner = unlocking.sort((a, b) => (rank(b.tier) - rank(a.tier)) || (Number(b.lifetime) - Number(a.lifetime)))[0];
  const tier = winner?.tier ?? (sub.id && sub.status === 'active' ? sub.tier : defaultTier);
  const row = tiers.get(tier);
  const amounts = declaredAmounts(row?.configData);
  const currency = (row?.configData as { currency?: string } | null | undefined)?.currency;

  return {
    tier,
    source: winner?.source ?? null,
    status: winner?.status ?? 'active',
    until: winner?.until ?? null,
    lifetime: winner?.lifetime ?? false,
    manageUrl: winner?.manageUrl ?? planUrl,
    everPaid,
    tierInfo: row
      ? {
        key: tier,
        displayName: (row.displayName as Record<string, string> | null) ?? null,
        listed: isListedTier(row.configData),
        ...(amounts.monthly ? { monthlyPrice: amounts.monthly } : {}),
        ...(amounts.yearly ? { annualPrice: amounts.yearly } : {}),
        ...(amounts.once ? { oneTimePrice: amounts.once } : {}),
        ...(currency ? { currency } : {}),
      }
      : null,
    sources,
  };
}

export class EntitlementService {
  constructor(
    private readonly db: PaygateDb,
    private readonly subscriptions: SubscriptionService,
    private readonly options: { portalUrl?: string; googlePackageName?: (appId: string) => Promise<string | null> },
    private readonly logger: Logger,
  ) {}

  async get(appId: string, userId: string, now: Date = new Date()): Promise<Entitlement> {
    const [sub, tiers, defaultTier, grants, everPaid] = await Promise.all([
      this.subscriptions.getSubscription(appId, userId),
      this.tierRows(appId),
      this.registrationTier(appId),
      this.liveGrants(appId, userId, now),
      this.everPaid(appId, userId),
    ]);
    const packageName = grants.some((g) => g.source === 'google') && this.options.googlePackageName
      ? await this.options.googlePackageName(appId)
      : null;
    return resolveEntitlement({
      sub, tiers, defaultTier, grants, everPaid, packageName,
      planUrl: planPageUrl(this.options.portalUrl, appId) ?? null,
    });
  }

  /**
   * The best tier the person bought once from the stack, which is what the
   * subscription row falls back to. Never a store purchase: that one ends or
   * is refunded without anybody touching the row, and the row would go on
   * giving its tier. A store purchase answers for itself (`get`).
   */
  async lifetimeTier(appId: string, userId: string, now: Date = new Date()): Promise<string | null> {
    const [live, tiers] = await Promise.all([this.liveGrants(appId, userId, now), this.tierRows(appId)]);
    const grants = live.filter((g) => g.kind === 'lifetime' && g.source === 'one_time');
    if (grants.length === 0) return null;
    const rank = (tier: string) => tierRankOf(tiers.get(tier)?.configData);
    return [...grants].sort((a, b) => rank(b.tier) - rank(a.tier))[0].tier;
  }

  /** The tier rank, for the purchase guard (`already_entitled`). */
  async rankOf(appId: string, tier: string): Promise<number> {
    return tierRankOf((await this.tierRows(appId)).get(tier)?.configData);
  }

  async liveGrants(appId: string, userId: string, now: Date = new Date()) {
    return this.db
      .select()
      .from(entitlementGrants)
      .where(and(
        eq(entitlementGrants.appId, appId),
        eq(entitlementGrants.userId, userId),
        inArray(entitlementGrants.status, LIVE_GRANT_STATUSES),
        or(isNull(entitlementGrants.expiresAt), gt(entitlementGrants.expiresAt, now)),
      ));
  }

  private async tierRows(appId: string) {
    const rows = await this.db
      .select({ configKey: billingConfig.configKey, configData: billingConfig.configData, displayName: billingConfig.displayName })
      .from(billingConfig)
      .where(and(eq(billingConfig.appId, appId), eq(billingConfig.configType, 'tier')));
    return new Map(rows.map((r) => [r.configKey, r]));
  }

  private async registrationTier(appId: string): Promise<string> {
    const rows = await this.db
      .select({ configData: billingConfig.configData })
      .from(billingConfig)
      .where(and(eq(billingConfig.appId, appId), eq(billingConfig.configType, 'settings'), eq(billingConfig.configKey, 'defaults')))
      .limit(1);
    return (rows[0]?.configData as { tierAfterRegistration?: string } | undefined)?.tierAfterRegistration ?? 'free';
  }

  private async everPaid(appId: string, userId: string): Promise<boolean> {
    try {
      const [paid] = await this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(financialTransactions)
        .where(and(
          eq(financialTransactions.appId, appId),
          eq(financialTransactions.userId, userId),
          eq(financialTransactions.status, 'completed'),
          inArray(financialTransactions.type, ['subscription_payment', 'credit_purchase', 'one_time_purchase']),
        ));
      if ((paid?.n ?? 0) > 0) return true;
      const [bought] = await this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(entitlementGrants)
        .where(and(eq(entitlementGrants.appId, appId), eq(entitlementGrants.userId, userId)));
      return (bought?.n ?? 0) > 0;
    } catch (err) {
      this.logger.warn({ err, appId, userId }, 'Could not tell whether this customer ever paid');
      return false;
    }
  }
}

export type { SubscriptionRecord };
