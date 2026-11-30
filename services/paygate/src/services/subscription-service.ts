import { eq, and } from 'drizzle-orm';
import { subscriptions, billingConfig } from '@saas-stack/db';
import { NotFoundError, ProviderError } from '@saas-stack/shared';
import type { PaygateDb } from '@saas-stack/db';
import type { BillingProvider, ProrationMode, SubscriptionResult } from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';
import type { CreditService } from './credit-service.js';
import { planTierChange, type TierChangeOptions } from './tier-change.js';
import { germanNoticeEnd } from './german-notice.js';

export interface SubscriptionRecord {
  id: string;
  appId: string;
  userId: string;
  tier: string;
  status: string;
  billingCycle: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  providerSubscriptionId: string | null;
  providerCustomerId: string | null;
  createdAt: string;
  updatedAt: string;
  cancelledAt: string | null;
  /** The provider subscription an operator's plan change took the row off. See tier-change.ts. */
  detachedProviderSubscriptionId: string | null;
  /**
   * When a German annual subscription cancelled with one month's notice after
   * its first term really ends (order S11) — before `currentPeriodEnd`.
   */
  deNoticeEnd: string | null;
}

const FREE_TIER: Omit<SubscriptionRecord, 'id' | 'appId' | 'userId' | 'createdAt' | 'updatedAt'> = {
  tier: 'free',
  status: 'active',
  billingCycle: null,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  providerSubscriptionId: null,
  providerCustomerId: null,
  cancelledAt: null,
  detachedProviderSubscriptionId: null,
  deNoticeEnd: null,
};

export class SubscriptionService {
  private initializedUsers = new Set<string>();
  private pendingInits = new Map<string, Promise<SubscriptionRecord>>();
  private pendingOps = new Map<string, Promise<SubscriptionRecord>>();
  /**
   * Called after every write that can change what a customer has unlocked —
   * where the entitlement webhook to the app is queued (order S13). Never
   * awaited and never allowed to fail the write.
   */
  onChange?: (appId: string, userId: string) => void;
  /**
   * Order S11: German annual subscriptions end one month after an ordinary
   * cancellation once past their first term. Off until the operator turns
   * it on (STRIPE_DE_MONTHLY_NOTICE).
   */
  germanMonthlyNotice = false;

  /** Tell whoever listens that this customer's entitlement may have changed. */
  notifyChanged(appId: string, userId: string): void {
    try {
      this.onChange?.(appId, userId);
    } catch (err) {
      this.logger.warn({ err, appId, userId }, 'An entitlement-change listener failed');
    }
  }

  constructor(
    private readonly db: PaygateDb,
    private readonly logger: Logger,
  ) {}

  async ensureSubscription(
    appId: string,
    userId: string,
    creditService: CreditService,
  ): Promise<SubscriptionRecord> {
    const cacheKey = `${appId}:${userId}`;

    // Fast path: already initialized in this process
    if (this.initializedUsers.has(cacheKey)) {
      return this.getSubscription(appId, userId);
    }

    // Deduplicate concurrent calls for the same user
    const pending = this.pendingInits.get(cacheKey);
    if (pending) {
      return pending;
    }

    const promise = this.doEnsureSubscription(appId, userId, creditService, cacheKey);
    this.pendingInits.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      this.pendingInits.delete(cacheKey);
    }
  }

  private async doEnsureSubscription(
    appId: string,
    userId: string,
    creditService: CreditService,
    cacheKey: string,
  ): Promise<SubscriptionRecord> {
    // Check if subscription exists in DB
    const existing = await this.db
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.appId, appId),
          eq(subscriptions.userId, userId),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      this.initializedUsers.add(cacheKey);
      return this.mapRow(existing[0]);
    }

    // Look up tierAfterRegistration from billing_config
    const settingsRows = await this.db
      .select({ configData: billingConfig.configData })
      .from(billingConfig)
      .where(
        and(
          eq(billingConfig.appId, appId),
          eq(billingConfig.configType, 'settings'),
          eq(billingConfig.configKey, 'defaults'),
        ),
      )
      .limit(1);

    const settings = settingsRows[0]?.configData as { tierAfterRegistration?: string } | null;
    const defaultTier = settings?.tierAfterRegistration ?? 'free';

    // Create subscription record
    const subscription = await this.createOrUpdate(appId, userId, {
      tier: defaultTier,
      status: 'active',
    });

    // Look up tier's credit config
    const tierConfigRows = await this.db
      .select({ configData: billingConfig.configData })
      .from(billingConfig)
      .where(
        and(
          eq(billingConfig.appId, appId),
          eq(billingConfig.configType, 'tier'),
          eq(billingConfig.configKey, defaultTier),
        ),
      )
      .limit(1);

    const tierConfig = tierConfigRows[0]?.configData as {
      credits?: Array<{ id: string; addOnSubscription?: number }>;
    } | null;

    // Grant initial tier credits
    if (tierConfig?.credits) {
      for (const credit of tierConfig.credits) {
        if (credit.addOnSubscription && credit.addOnSubscription > 0) {
          await creditService.addTierCredits(
            appId, userId, credit.id, credit.addOnSubscription,
            'Initial subscription credits',
          );
        }
      }
    }

    this.initializedUsers.add(cacheKey);
    this.logger.info({ appId, userId, tier: defaultTier }, 'Auto-initialized subscription');

    return subscription;
  }

  async getSubscription(appId: string, userId: string): Promise<SubscriptionRecord> {
    const results = await this.db
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.appId, appId),
          eq(subscriptions.userId, userId),
        ),
      )
      .limit(1);

    if (results.length === 0) {
      // Return a virtual free tier subscription
      const now = new Date().toISOString();
      return {
        id: '',
        appId,
        userId,
        ...FREE_TIER,
        createdAt: now,
        updatedAt: now,
      };
    }

    return this.mapRow(results[0]);
  }

  async createOrUpdate(
    appId: string,
    userId: string,
    data: {
      tier: string;
      status: string;
      billingCycle?: string;
      currentPeriodStart?: Date;
      currentPeriodEnd?: Date;
      cancelAtPeriodEnd?: boolean;
      providerSubscriptionId?: string;
      providerCustomerId?: string;
      cancelledAt?: Date;
      /**
       * Unlike every other field, NOT cleared when omitted: a provider event
       * that rewrites the row (a renewal, a new checkout) says nothing about
       * the subscription an operator took the row off earlier, and that one
       * may still be running. Only a plan change sets it; only the provider
       * ending that subscription (webhooks.ts) or an erasure clears it.
       */
      detachedProviderSubscriptionId?: string | null;
    },
  ): Promise<SubscriptionRecord> {
    const now = new Date();

    const values = {
      appId,
      userId,
      tier: data.tier,
      status: data.status,
      billingCycle: data.billingCycle ?? null,
      currentPeriodStart: data.currentPeriodStart ?? null,
      currentPeriodEnd: data.currentPeriodEnd ?? null,
      cancelAtPeriodEnd: data.cancelAtPeriodEnd ?? false,
      providerSubscriptionId: data.providerSubscriptionId ?? null,
      providerCustomerId: data.providerCustomerId ?? null,
      cancelledAt: data.cancelledAt ?? null,
      updatedAt: now,
    };
    const detached = data.detachedProviderSubscriptionId === undefined ? {} : { detachedProviderSubscriptionId: data.detachedProviderSubscriptionId };

    // Upsert: insert if not exists, update if exists
    await this.db
      .insert(subscriptions)
      .values({ ...values, detachedProviderSubscriptionId: data.detachedProviderSubscriptionId ?? null, createdAt: now })
      .onConflictDoUpdate({
        target: [subscriptions.appId, subscriptions.userId],
        set: { ...values, ...detached },
      });

    this.notifyChanged(appId, userId);
    return this.getSubscription(appId, userId);
  }

  async cancel(
    appId: string,
    userId: string,
    effective: 'immediately' | 'end_of_period',
    billingProvider: BillingProvider,
  ): Promise<SubscriptionRecord> {
    const opKey = `cancel:${appId}:${userId}`;

    // Deduplicate concurrent cancel calls for the same subscription
    const pending = this.pendingOps.get(opKey);
    if (pending) return pending;

    const promise = this.doCancel(appId, userId, effective, billingProvider);
    this.pendingOps.set(opKey, promise);
    try {
      return await promise;
    } finally {
      this.pendingOps.delete(opKey);
    }
  }

  private async doCancel(
    appId: string,
    userId: string,
    effective: 'immediately' | 'end_of_period',
    billingProvider: BillingProvider,
  ): Promise<SubscriptionRecord> {
    const sub = await this.getSubscription(appId, userId);

    if (!sub.id) {
      throw new NotFoundError('Subscription', `${appId}/${userId}`);
    }

    // Already cancelled or already scheduled for cancellation
    if (sub.status === 'cancelled' || sub.cancelAtPeriodEnd) {
      return sub;
    }

    // Order S11: the German monthly notice, when it applies, ends the
    // subscription one month from now instead of at the end of the year.
    if (
      effective === 'end_of_period' && this.germanMonthlyNotice && sub.providerSubscriptionId
      && billingProvider.subscriptionNoticeFacts && billingProvider.cancelSubscriptionAt
    ) {
      try {
        const facts = await billingProvider.subscriptionNoticeFacts(sub.providerSubscriptionId);
        const end = germanNoticeEnd({
          country: facts.country,
          startDate: new Date(facts.startDate),
          currentPeriodStart: new Date(facts.currentPeriodStart),
          currentPeriodEnd: new Date(facts.currentPeriodEnd),
        }, sub.billingCycle, new Date());
        if (end) {
          await billingProvider.cancelSubscriptionAt(sub.providerSubscriptionId, end);
          await this.db
            .update(subscriptions)
            .set({ cancelAtPeriodEnd: true, deNoticeEnd: end, updatedAt: new Date() })
            .where(and(eq(subscriptions.appId, appId), eq(subscriptions.userId, userId)));
          this.logger.info({ appId, userId, endsAt: end.toISOString() }, 'German annual subscription cancelled with one month\'s notice');
          this.notifyChanged(appId, userId);
          return this.getSubscription(appId, userId);
        }
      } catch (err) {
        // The ordinary cancellation still happens below: the customer is
        // never left uncancelled because the notice rule could not be read.
        this.logger.error({ err, appId, userId }, 'Could not apply the German monthly notice; cancelling to the end of the period');
      }
    }

    // Cancel via billing provider if there's a provider subscription
    if (sub.providerSubscriptionId) {
      try {
        await billingProvider.cancelSubscription(sub.providerSubscriptionId, effective);
      } catch (err) {
        // If Paddle says there are already pending changes, check actual state and sync
        if (err instanceof ProviderError && err.message.includes('subscription_locked_pending_changes')) {
          const providerSub = await billingProvider.getSubscription(sub.providerSubscriptionId);
          if (providerSub.cancelAtPeriodEnd) {
            // Already scheduled for cancel on provider side — sync our DB
            this.logger.info({ appId, userId }, 'Subscription already has pending cancel on provider, syncing local state');
            await this.db
              .update(subscriptions)
              .set({ cancelAtPeriodEnd: true, updatedAt: new Date() })
              .where(and(eq(subscriptions.appId, appId), eq(subscriptions.userId, userId)));
            return this.getSubscription(appId, userId);
          }
        }
        throw err;
      }
    }

    // Update local record
    const now = new Date();
    const updateData: Record<string, unknown> = {
      updatedAt: now,
    };

    if (effective === 'immediately') {
      updateData.status = 'cancelled';
      updateData.cancelledAt = now;
      updateData.cancelAtPeriodEnd = false;
    } else {
      updateData.cancelAtPeriodEnd = true;
    }

    await this.db
      .update(subscriptions)
      .set(updateData)
      .where(
        and(
          eq(subscriptions.appId, appId),
          eq(subscriptions.userId, userId),
        ),
      );

    this.notifyChanged(appId, userId);
    return this.getSubscription(appId, userId);
  }

  async revertCancel(
    appId: string,
    userId: string,
    billingProvider: BillingProvider,
  ): Promise<SubscriptionRecord> {
    const sub = await this.getSubscription(appId, userId);

    if (!sub.id) {
      throw new NotFoundError('Subscription', `${appId}/${userId}`);
    }

    if (!sub.cancelAtPeriodEnd) {
      return sub; // nothing to revert
    }

    // Revert via billing provider if there's a provider subscription. A
    // German one-month notice was scheduled for a moment, not the period end.
    if (sub.providerSubscriptionId) {
      if (sub.deNoticeEnd && billingProvider.clearScheduledCancel) {
        await billingProvider.clearScheduledCancel(sub.providerSubscriptionId);
      } else {
        await billingProvider.revertCancelSubscription(sub.providerSubscriptionId);
      }
    }

    // Update local record
    await this.db
      .update(subscriptions)
      .set({
        cancelAtPeriodEnd: false,
        cancelledAt: null,
        deNoticeEnd: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(subscriptions.appId, appId),
          eq(subscriptions.userId, userId),
        ),
      );

    this.notifyChanged(appId, userId);
    return this.getSubscription(appId, userId);
  }

  async change(
    appId: string,
    userId: string,
    newTier: string,
    billingCycle: 'monthly' | 'yearly',
    proration: ProrationMode,
    billingProvider: BillingProvider,
    billingConfigRows: Array<{ configKey: string; configData: unknown; providerPriceIds: unknown }>,
    options: TierChangeOptions = {},
  ): Promise<SubscriptionRecord> {
    const sub = await this.getSubscription(appId, userId);

    // Find the billing config for the new tier
    const tierConfig = billingConfigRows.find(
      (c) => c.configKey === newTier,
    );

    if (!tierConfig) {
      throw new NotFoundError('Billing tier', newTier);
    }

    const plan = planTierChange(sub, tierConfig, billingCycle, options);

    // A tier nobody pays for: there is no price to put on the provider
    // subscription, so the subscription ENDS and the row stops belonging to
    // it. See tier-change.ts for the decision and for the guard that keeps
    // the provider's later events for that subscription off the row.
    if (plan.kind === 'priceless') {
      if (plan.cancelProvider && sub.providerSubscriptionId) {
        await billingProvider.cancelSubscription(sub.providerSubscriptionId, plan.cancelProvider);
        this.logger.info(
          { appId, userId, tier: newTier, providerSubscriptionId: sub.providerSubscriptionId, effective: plan.cancelProvider },
          'Provider subscription ended by a change to a tier without a price',
        );
      }
      return this.createOrUpdate(appId, userId, plan.row);
    }

    // The cycle the change actually runs on: a tier sold only by the year
    // is moved onto yearly whatever the caller asked for.
    const { priceId, billingCycle: cycle } = plan;

    let providerResult: SubscriptionResult | undefined;

    // If user has an existing provider subscription, update it. The caller's
    // proration choice goes with it: it was accepted and validated at the
    // route for exactly as long as this call ignored it.
    if (sub.providerSubscriptionId) {
      providerResult = await billingProvider.updateSubscription(
        sub.providerSubscriptionId,
        priceId,
        { proration, ...(options.prorationDate ? { prorationDate: options.prorationDate } : {}) },
      );
    }

    // Update local subscription
    return this.createOrUpdate(appId, userId, {
      tier: newTier,
      status: providerResult?.status ?? sub.status,
      billingCycle: cycle,
      currentPeriodStart: providerResult?.currentPeriodStart
        ? new Date(providerResult.currentPeriodStart)
        : undefined,
      currentPeriodEnd: providerResult?.currentPeriodEnd
        ? new Date(providerResult.currentPeriodEnd)
        : undefined,
      cancelAtPeriodEnd: providerResult?.cancelAtPeriodEnd ?? false,
      providerSubscriptionId: providerResult?.subscriptionId ?? sub.providerSubscriptionId ?? undefined,
      providerCustomerId: providerResult?.customerId ?? sub.providerCustomerId ?? undefined,
    });
  }

  async pause(
    appId: string,
    userId: string,
    billingProvider: BillingProvider,
  ): Promise<SubscriptionRecord> {
    const sub = await this.getSubscription(appId, userId);

    if (!sub.id) {
      throw new NotFoundError('Subscription', `${appId}/${userId}`);
    }

    if (sub.providerSubscriptionId) {
      await billingProvider.pauseSubscription(sub.providerSubscriptionId);
    }

    await this.db
      .update(subscriptions)
      .set({
        status: 'paused',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(subscriptions.appId, appId),
          eq(subscriptions.userId, userId),
        ),
      );

    this.notifyChanged(appId, userId);
    return this.getSubscription(appId, userId);
  }

  async resume(
    appId: string,
    userId: string,
    billingProvider: BillingProvider,
  ): Promise<SubscriptionRecord> {
    const sub = await this.getSubscription(appId, userId);

    if (!sub.id) {
      throw new NotFoundError('Subscription', `${appId}/${userId}`);
    }

    if (sub.providerSubscriptionId) {
      await billingProvider.resumeSubscription(sub.providerSubscriptionId);
    }

    await this.db
      .update(subscriptions)
      .set({
        status: 'active',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(subscriptions.appId, appId),
          eq(subscriptions.userId, userId),
        ),
      );

    this.notifyChanged(appId, userId);
    return this.getSubscription(appId, userId);
  }

  private mapRow(row: typeof subscriptions.$inferSelect): SubscriptionRecord {
    return {
      id: row.id,
      appId: row.appId,
      userId: row.userId,
      tier: row.tier,
      status: row.status,
      billingCycle: row.billingCycle,
      currentPeriodStart: row.currentPeriodStart?.toISOString() ?? null,
      currentPeriodEnd: row.currentPeriodEnd?.toISOString() ?? null,
      cancelAtPeriodEnd: row.cancelAtPeriodEnd ?? false,
      providerSubscriptionId: row.providerSubscriptionId,
      providerCustomerId: row.providerCustomerId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      detachedProviderSubscriptionId: row.detachedProviderSubscriptionId ?? null,
      deNoticeEnd: row.deNoticeEnd?.toISOString() ?? null,
    };
  }
}
