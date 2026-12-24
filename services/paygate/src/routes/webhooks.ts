import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and } from 'drizzle-orm';
import { webhookEvents, subscriptions, billingConfig, financialTransactions, entitlementGrants } from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import { ProviderError } from '@saas-stack/shared';
import type { BillingProvider, WebhookEvent, NormalizedSubscriptionData, NormalizedPaymentData, Logger } from '@saas-stack/shared';
import type { CreditService, TierCredit } from '../services/credit-service.js';
import type { SubscriptionService } from '../services/subscription-service.js';
import type { LicenseService } from '../services/license-service.js';
import type { NotificationService } from '../services/notification-service.js';
import { dateVars } from '../services/notification-service.js';
import { rowDetachedFrom } from '../services/tier-change.js';
import type { EntitlementService } from '../services/entitlement-service.js';
import { givesPaidTier, hasLiveProviderSubscription } from '../services/purchase-guard.js';
import { unusedShare } from '../services/german-notice.js';
import { refundableShareNow } from '../services/one-time-switch.js';
import { storeDisplayName } from '../services/store-links.js';
import { UNATTRIBUTED, findChargeOwner } from '../services/charge-owner.js';
import { priceIdsOf, tierForPrice } from '../services/tier-pricing.js';

interface WebhookRouteOptions {
  db: PaygateDb;
  billingProvider: BillingProvider;
  creditService: CreditService;
  subscriptionService: SubscriptionService;
  licenseService: LicenseService;
  notifications: NotificationService;
  logger: Logger;
  /** Everything a customer keeps when a subscription ends or a payment comes back (order S10). */
  entitlements?: EntitlementService;
  /** Invoices sold to organisations (order S14). */
  orgInvoices?: { applyProviderUpdate(invoice: { id: string }): Promise<void> };
}

/**
 * A money amount as the provider reports it: minor units in a string.
 * Templates want "19.00", not 1900.
 */
function majorUnits(amount: string): string {
  const cents = Number.parseInt(amount, 10);
  return Number.isFinite(cents) ? (cents / 100).toFixed(2) : '0.00';
}

/**
 * Which subscriptions produce a licence.
 *
 * A paid plan that is live: the free tier buys nothing, and a cancelled or
 * past-due one has stopped paying. `trialing` counts — the customer is inside
 * a period the provider considers current, and the licence expires with it.
 */
function licensable(tier: string, status: string): boolean {
  return tier !== 'free' && (status === 'active' || status === 'trialing');
}

export async function webhookRoutes(
  fastify: FastifyInstance,
  options: WebhookRouteOptions,
): Promise<void> {
  const { db, billingProvider, creditService, subscriptionService, licenseService, notifications, logger, entitlements, orgInvoices } = options;

  const routeConfig = { config: { rawBody: true } };

  /**
   * A refund or a chargeback nobody can be named for. Delivering it again
   * would change nothing, so it is acknowledged — but money moved and nothing
   * was withdrawn for it, so it is stored as failed and an operator is told.
   * Delivered again from the provider's dashboard, it is tried afresh.
   */
  async function keepUnattributed(
    event: WebhookEvent,
    provider: string,
    urlAppId: string | undefined,
    pmt: NormalizedPaymentData,
  ): Promise<Record<string, unknown>> {
    const errorMessage = 'No customer of the stack is known for this payment; withdraw what it paid for by hand';
    await db
      .insert(webhookEvents)
      .values({
        appId: urlAppId ?? UNATTRIBUTED, provider, eventType: event.eventType, providerEventId: event.eventId,
        payload: event.data, status: 'failed', errorMessage,
      })
      .onConflictDoNothing({ target: webhookEvents.providerEventId });
    logger.error(
      { eventId: event.eventId, eventType: event.eventType, transactionId: pmt.transactionId, subscriptionId: pmt.subscriptionId, customerId: pmt.customerId },
      'A payment that came back belongs to nobody the stack knows; nothing was withdrawn, look it up at the provider',
    );
    return { received: true, warning: 'unattributed payment' };
  }

  async function handleWebhook(
    request: FastifyRequest,
    reply: FastifyReply,
    urlAppId: string | undefined,
  ): Promise<unknown> {
    const provider = (request.params as { provider: string }).provider;

    // Get the raw body for signature verification
    const rawBody = (request as unknown as { rawBody?: string }).rawBody ?? JSON.stringify(request.body);
    const headers = request.headers as Record<string, string>;

    let event: WebhookEvent;

    try {
      event = await billingProvider.parseWebhook(headers, rawBody);
    } catch (err) {
      // Unhandled event types (statusCode 0) — acknowledge but skip processing
      if (err instanceof ProviderError && err.statusCode === 0) {
        return reply.status(200).send({ received: true });
      }
      if (err instanceof ProviderError && err.statusCode === 401) {
        logger.error({ err, provider }, 'Webhook signature verification failed');
        return reply.status(401).send({ error: 'Invalid webhook signature' });
      }
      // A signed event that needed a look at the provider's API which failed.
      // The provider sends it again.
      logger.error({ err, provider }, 'Webhook could not be read; the provider will deliver it again');
      return reply.status(500).send({ received: false, status: 'processing_failed' });
    }

    // Resolve appId: URL param, else the normalized metadata every checkout
    // the stack creates carries.
    const normalizedAppId = (event.normalized as { metadata?: Record<string, string> } | undefined)?.metadata?.app_id;
    let appId = urlAppId || normalizedAppId;

    // A payment that came back often names neither app nor user; what the
    // stack recorded about the payment does (charge-owner.ts).
    if (event.eventType === 'payment.refunded' || event.eventType === 'payment.disputed') {
      const pmt = event.normalized as NormalizedPaymentData;
      if (!pmt.metadata?.app_id || !pmt.metadata.user_id) {
        const owner = await findChargeOwner(db, pmt);
        if (!owner) return reply.status(200).send(await keepUnattributed(event, provider, urlAppId, pmt));
        appId = owner.appId;
        pmt.metadata = { ...pmt.metadata, app_id: owner.appId, user_id: owner.userId };
        pmt.checkoutType ??= owner.paidFor;
      }
    }

    if (!appId) {
      logger.error({ eventId: event.eventId, eventType: event.eventType }, 'Webhook missing app_id in both URL and payload');
      return reply.status(200).send({ received: true, warning: 'missing app_id' });
    }

    // Dedup: a fully-processed event is acknowledged and skipped. An event that
    // previously FAILED (or was left mid-flight) is re-attempted so a transient
    // failure isn't silently dropped — the credit grants are idempotent (keyed
    // off the provider transaction id), so reprocessing can't double-grant.
    const existingEvent = await db
      .select({ id: webhookEvents.id, status: webhookEvents.status })
      .from(webhookEvents)
      .where(eq(webhookEvents.providerEventId, event.eventId))
      .limit(1);

    if (existingEvent.length > 0 && existingEvent[0].status === 'processed') {
      logger.info({ eventId: event.eventId }, 'Duplicate processed webhook event, skipping');
      return reply.status(200).send({ received: true });
    }

    // Reuse the existing row on retry, else store a new one.
    let eventRowId: string;
    if (existingEvent.length > 0) {
      eventRowId = existingEvent[0].id;
    } else {
      const [storedEvent] = await db
        .insert(webhookEvents)
        .values({
          appId,
          provider,
          eventType: event.eventType,
          providerEventId: event.eventId,
          payload: event.data,
          status: 'received',
        })
        .returning({ id: webhookEvents.id });
      eventRowId = storedEvent.id;
    }

    // An organisation's invoice (S14) is bookkeeping on its own row.
    if (event.eventType === 'org_invoice.updated') {
      try {
        await orgInvoices?.applyProviderUpdate(event.data as { id: string });
        await db.update(webhookEvents).set({ status: 'processed', processedAt: new Date() }).where(eq(webhookEvents.id, eventRowId));
      } catch (err) {
        logger.error({ err, eventId: event.eventId }, 'Failed to apply an organisation invoice update');
        await db.update(webhookEvents).set({ status: 'failed', errorMessage: err instanceof Error ? err.message : 'Unknown error' }).where(eq(webhookEvents.id, eventRowId));
        return reply.status(500).send({ received: true, status: 'processing_failed' });
      }
      return reply.status(200).send({ received: true });
    }

    // Process the event, one at a time per subscription: a subscription's
    // events come in bursts, and each reads the row before it writes it.
    const about = event.normalized as { subscriptionId?: string } | undefined;
    try {
      await oneAtATime(about?.subscriptionId ?? event.eventId, async () => {
        // The same event may have been delivered twice at once; the other
        // delivery has finished by the time this one gets its turn.
        const [stored] = await db.select({ status: webhookEvents.status }).from(webhookEvents).where(eq(webhookEvents.id, eventRowId));
        if (stored?.status === 'processed') return;

        await processWebhookEvent(event, appId, db, creditService, subscriptionService, licenseService, notifications, logger, billingProvider, entitlements);

        // Mark as processed
        await db
          .update(webhookEvents)
          .set({
            appId,
            status: 'processed',
            errorMessage: null,
            processedAt: new Date(),
          })
          .where(eq(webhookEvents.id, eventRowId));
      });
    } catch (err) {
      logger.error({ err, eventId: event.eventId, eventType: event.eventType }, 'Failed to process webhook event');

      // Mark as failed and return 5xx so the provider retries (with backoff).
      // Providers cap their retries, so a permanently-failing event won't loop
      // forever; a transient failure gets another chance instead of being lost.
      await db
        .update(webhookEvents)
        .set({
          status: 'failed',
          errorMessage: err instanceof Error ? err.message : 'Unknown error',
        })
        .where(eq(webhookEvents.id, eventRowId));

      return reply.status(500).send({ received: true, status: 'processing_failed' });
    }

    return reply.status(200).send({ received: true });
  }

  // POST /webhooks/:provider — global webhook (appId from the checkout metadata)
  fastify.post<{ Params: { provider: string } }>(
    '/webhooks/:provider',
    routeConfig,
    async (request, reply) => handleWebhook(request, reply, undefined),
  );

  // POST /webhooks/:provider/:appId — per-app webhook (appId from URL)
  fastify.post<{ Params: { provider: string; appId: string } }>(
    '/webhooks/:provider/:appId',
    routeConfig,
    async (request, reply) => handleWebhook(request, reply, request.params.appId),
  );
}

const running = new Map<string, Promise<unknown>>();

/** Runs `work` after everything already waiting under the same key. */
async function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const result = (running.get(key) ?? Promise.resolve()).then(work);
  const settled = result.catch(() => undefined);
  running.set(key, settled);
  try {
    return await result;
  } finally {
    if (running.get(key) === settled) running.delete(key);
  }
}

/**
 * A subscription event with the state the subscription has NOW.
 *
 * Providers deliver in any order and retry for days, so the state an event
 * carries may be long gone: an update handled after the end would bring a
 * cancelled subscription back. The provider is asked instead, whatever the
 * event says; a read that fails fails the event, which is then delivered
 * again. An end is final and needs no second look.
 */
async function atPresent(event: WebhookEvent, billingProvider: BillingProvider | undefined): Promise<WebhookEvent> {
  const told = event.normalized as NormalizedSubscriptionData | undefined;
  if (!told || !billingProvider?.readSubscription || event.eventType === 'subscription.cancelled') return event;
  const now = await billingProvider.readSubscription(told.subscriptionId);
  if (!now) return event;
  return {
    ...event,
    eventType: mapProviderStatus(now.status) === 'cancelled' ? 'subscription.cancelled' : event.eventType,
    normalized: { ...now, metadata: now.metadata ?? told.metadata },
  };
}

/** Whether the provider says a subscription is over; false when it does not say. */
async function isOver(providerSubscriptionId: string, billingProvider: BillingProvider | undefined): Promise<boolean> {
  const now = await billingProvider?.readSubscription?.(providerSubscriptionId);
  return now ? mapProviderStatus(now.status) === 'cancelled' : false;
}

/** The row holds this subscription and has seen it end. The end is final. */
function hasEnded(row: { providerSubscriptionId?: string | null; status: string }, providerSubscriptionId: string): boolean {
  return row.status === 'cancelled' && row.providerSubscriptionId === providerSubscriptionId;
}

/**
 * Everything one provider event causes: the subscription row, the credit
 * grants, the licence, and the mail.
 *
 * Exported so the mail end-to-end test can drive the real handler with real
 * events rather than calling the notifier directly — the wiring between an
 * event and the mail it produces is exactly the part worth testing, and a test
 * that skipped it would prove nothing about it.
 */
export async function processWebhookEvent(
  delivered: WebhookEvent,
  appId: string,
  db: PaygateDb,
  creditService: CreditService,
  subscriptionService: SubscriptionService,
  licenseService: LicenseService,
  notifications: NotificationService,
  logger: Logger,
  /**
   * Optional so the mail end-to-end test can still drive this handler without
   * standing up a provider adapter. When it IS supplied — which is every real
   * delivery — `subscription.created` will cancel a superseded provider
   * subscription instead of silently orphaning it.
   */
  billingProvider?: BillingProvider,
  /**
   * What the customer keeps when a subscription ends or a one-time purchase
   * is refunded: the best tier they own for good, else `free` (order S10).
   */
  entitlements?: EntitlementService,
): Promise<void> {
  /**
   * The row when what paid for its tier is gone: a tier owned for good, else
   * free. The ended subscription stays named on a cancelled row only; an
   * active one would show it as running.
   */
  const rowAfterTheEnd = async (userId: string, ended: { subscriptionId?: string | null; customerId?: string | null }) => {
    const kept = entitlements ? await entitlements.lifetimeTier(appId, userId) : null;
    return {
      tier: kept ?? 'free',
      status: kept ? 'active' : 'cancelled',
      cancelledAt: new Date(),
      providerSubscriptionId: kept ? undefined : ended.subscriptionId ?? undefined,
      providerCustomerId: ended.customerId ?? undefined,
    };
  };

  /** The credits of the plan a subscription is on, as far as it is paid for. */
  const settleCredits = async (sub: NormalizedSubscriptionData, userId: string, tier: string): Promise<void> => {
    if (!licensable(tier, mapProviderStatus(sub.status)) || !sub.currentPeriodStart || !sub.currentPeriodEnd) return;
    const start = new Date(sub.currentPeriodStart);
    const end = new Date(sub.currentPeriodEnd);
    await creditService.settlePlanCredits(appId, userId, {
      subscriptionId: sub.subscriptionId, tier, billingCycle: sub.billingCycle ?? cycleOf(start, end),
      start, end, at: new Date(delivered.occurredAt), paid: false,
      credits: (await getTierCreditConfig(appId, tier, db))?.credits ?? [],
    });
  };

  const event = delivered.eventType.startsWith('subscription.') ? await atPresent(delivered, billingProvider) : delivered;

  switch (event.eventType) {
    case 'subscription.created': {
      const sub = event.normalized as NormalizedSubscriptionData | undefined;
      if (!sub) {
        logger.warn({ eventId: event.eventId }, 'Missing normalized subscription data');
        return;
      }

      const userId = sub.metadata?.user_id;
      if (!userId) {
        logger.warn({ eventId: event.eventId }, 'Subscription webhook missing user_id in metadata');
        return;
      }

      if (hasEnded(await subscriptionService.getSubscription(appId, userId), sub.subscriptionId)) {
        logger.info({ eventId: event.eventId, appId, userId, subscriptionId: sub.subscriptionId }, 'Subscription start ignored: it has ended since');
        return;
      }

      const tier = await tierOfSubscription(appId, sub, null, db, logger);
      const billingCycle = sub.billingCycle;

      // Whoever opens a checkout in the browser can name any user. A user who
      // is already paying is not moved onto somebody else's subscription.
      const holding = await subscriptionService.getSubscription(appId, userId);
      if (sub.metadataFromBrowser && hasLiveProviderSubscription(holding)
        && holding.providerSubscriptionId !== sub.subscriptionId && holding.providerCustomerId !== sub.customerId) {
        logger.error(
          { eventId: event.eventId, appId, userId, subscriptionId: sub.subscriptionId, customerId: sub.customerId, rowSubscriptionId: holding.providerSubscriptionId },
          'A second subscription names a user whose running one belongs to another customer; the running one stays, end the second one at the provider',
        );
        return;
      }

      // ── Superseded-subscription guard ─────────────────────────────────
      //
      // The row below is keyed on (appId, userId) and is about to be
      // overwritten. If it already holds a DIFFERENT provider subscription
      // id, that subscription is real, live, and billing — and after the
      // upsert nothing in this stack would remember it exists. That is the
      // double-billing defect: the customer pays twice, forever, and support
      // has no record to go looking for.
      //
      // So cancel it here, immediately, before the only reference to it is
      // lost. This is a backstop, not the fix — the fix is that the widget
      // now changes the plan in place rather than buying a second one — but
      // it is the only thing that can rescue a customer who double-subscribed
      // through ANY path, including one nobody has thought of yet.
      //
      // It must never break the webhook: an event that failed here would be
      // retried and reprocessed, and a customer whose new subscription was
      // never recorded is worse off than one paying twice. A failure is
      // logged loudly with both ids and processing continues.
      await cancelSupersededSubscription(
        appId, userId, sub.subscriptionId, db, billingProvider, logger,
      );

      await subscriptionService.createOrUpdate(appId, userId, {
        tier,
        status: mapProviderStatus(sub.status),
        billingCycle,
        providerSubscriptionId: sub.subscriptionId,
        providerCustomerId: sub.customerId,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        currentPeriodStart: sub.currentPeriodStart ? new Date(sub.currentPeriodStart) : undefined,
        currentPeriodEnd: sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : undefined,
      });

      // The seller's legal footer on the customer the provider just created.
      // This is the first the stack hears of them, so it is the first chance.
      await ensureInvoiceDefaults(billingProvider, sub.customerId, logger, sub.metadata?.locale);

      // Apply tier change credits (addOnSubscription + caps)
      const tierConfig = await getTierCreditConfig(appId, tier, db);
      if (tierConfig) {
        await creditService.handleTierChange(
          appId, userId, tierConfig,
          billingCycle === 'yearly' ? 'yearly' : 'monthly',
          `${sub.subscriptionId}_${tier}`,
        );
      }
      await settleCredits(sub, userId, tier);

      // Issuance follows the subscription: a paid plan that is live gets a
      // licence, and every renewal re-issues it with the later period end.
      if (licensable(tier, mapProviderStatus(sub.status))) {
        await licenseService.issueForSubscription({
          appId,
          userId,
          plan: tier,
          currentPeriodEnd: sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null,
        });
      }

      // "Your plan is active" — for every tier, free included. The stack knows
      // about a free plan exactly as well as a paid one, and the app is the
      // thing that decides whether a welcome mail is wanted: it can replace
      // this template or render it empty for its free tier. Suppressing it
      // here would take that choice away from every app at once.
      await notifications.notify({
        key: 'subscription.started',
        appId,
        userId,
        dedupeKey: event.eventId,
        // A paid plan is a contract: the confirmation carries the terms, the
        // withdrawal instructions and form, and the consent (order S22).
        ...(tier !== 'free' ? { contract: { kind: 'subscription' as const } } : {}),
        vars: {
          planName: await notifications.planDisplayName(appId, tier),
          isPaid: tier !== 'free',
          billingCycle: billingCycle === 'yearly' ? 'yearly' : 'monthly',
          ...dateVars('periodEnd', sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null),
        },
      });

      logger.info({ appId, userId, tier }, 'Subscription created from webhook');
      break;
    }

    // A pause and a resume are updates like any other: the status, the period
    // and the licence follow from what the subscription is now.
    case 'subscription.paused':
    case 'subscription.resumed':
    case 'subscription.updated': {
      const sub = event.normalized as NormalizedSubscriptionData | undefined;
      if (!sub) {
        logger.warn({ eventId: event.eventId }, 'Missing normalized subscription data');
        return;
      }

      let userId = sub.metadata?.user_id;
      if (!userId) {
        const existingSub = await db
          .select({ userId: subscriptions.userId })
          .from(subscriptions)
          .where(eq(subscriptions.providerSubscriptionId, sub.subscriptionId))
          .limit(1);

        if (existingSub.length === 0) {
          logger.warn({ eventId: event.eventId, subscriptionId: sub.subscriptionId }, 'Cannot find user for subscription update');
          return;
        }
        userId = existingSub[0].userId;
      }

      // Detect tier change
      const oldSub = await subscriptionService.getSubscription(appId, userId);

      // An operator can move a customer OFF this provider subscription (a
      // change to a tier the provider does not price ends it and detaches
      // the row). The provider goes on describing the subscription it still
      // holds; the row no longer does. See tier-change.ts.
      if (rowDetachedFrom(oldSub, sub.subscriptionId)) {
        logger.info(
          { eventId: event.eventId, appId, userId, subscriptionId: sub.subscriptionId, rowSubscriptionId: oldSub.providerSubscriptionId },
          'Subscription update ignored: the row no longer belongs to this provider subscription',
        );
        return;
      }
      if (hasEnded(oldSub, sub.subscriptionId)) {
        logger.info({ eventId: event.eventId, appId, userId, subscriptionId: sub.subscriptionId }, 'Subscription update ignored: the subscription has ended');
        return;
      }

      const newTier = await tierOfSubscription(appId, sub, oldSub, db, logger);
      const billingCycle = sub.billingCycle;

      await subscriptionService.createOrUpdate(appId, userId, {
        tier: newTier,
        status: mapProviderStatus(sub.status),
        billingCycle,
        providerSubscriptionId: sub.subscriptionId,
        providerCustomerId: sub.customerId,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        currentPeriodStart: sub.currentPeriodStart ? new Date(sub.currentPeriodStart) : undefined,
        currentPeriodEnd: sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : undefined,
      });

      // If the tier changed and is paid for, apply its credit config
      if (oldSub.tier !== newTier && licensable(newTier, mapProviderStatus(sub.status))) {
        const tierConfig = await getTierCreditConfig(appId, newTier, db);
        if (tierConfig) {
          await creditService.handleTierChange(
            appId, userId, tierConfig,
            billingCycle === 'yearly' ? 'yearly' : 'monthly',
            `${sub.subscriptionId}_${newTier}`,
          );
        }
      }
      // Whether or not the row changed just now: a change made through the
      // stack has written the row before this event arrives.
      await settleCredits(sub, userId, newTier);

      // Re-issue on any update that leaves the subscription paid and live: an
      // upgrade changes the entitlements, a renewal moves the period end, and
      // a licence that is merely stale is as useless as a missing one.
      if (licensable(newTier, mapProviderStatus(sub.status))) {
        await licenseService.issueForSubscription({
          appId,
          userId,
          plan: newTier,
          currentPeriodEnd: sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null,
        });
      }

      const periodEndVars = dateVars(
        'periodEnd',
        sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null,
      );

      // A tier change is an upgrade or a downgrade, and which one it is has to
      // be established rather than assumed — the monthly price is the only
      // ordering the stack stores. When neither tier has a price recorded,
      // nothing is claimed: a customer told they were "upgraded" onto a
      // cheaper plan believes the next mail less.
      if (oldSub.tier !== newTier) {
        const [oldRank, newRank] = await Promise.all([
          notifications.tierRank(appId, oldSub.tier),
          notifications.tierRank(appId, newTier),
        ]);

        if (oldRank !== null && newRank !== null && oldRank !== newRank) {
          await notifications.notify({
            key: newRank > oldRank ? 'subscription.upgraded' : 'subscription.downgraded',
            appId,
            userId,
            dedupeKey: event.eventId,
            vars: {
              planName: await notifications.planDisplayName(appId, newTier),
              previousPlanName: await notifications.planDisplayName(appId, oldSub.tier),
              billingCycle: billingCycle === 'yearly' ? 'yearly' : 'monthly',
              ...periodEndVars,
            },
          });
        } else {
          logger.warn(
            { appId, userId, oldTier: oldSub.tier, newTier },
            'Tier changed but neither tier has a price recorded, so no upgrade/downgrade mail was sent',
          );
        }
      }

      // Cancelling with the period left to run is its own mail: nothing has
      // stopped yet, and the customer needs to know exactly when it will.
      if (sub.cancelAtPeriodEnd && !oldSub.cancelAtPeriodEnd) {
        // The day it really ends: a German monthly notice (S11) ends it
        // before the period does.
        const endsAt = sub.cancelAt ?? oldSub.deNoticeEnd ?? null;
        await notifications.notify({
          key: 'subscription.cancel_scheduled',
          appId,
          userId,
          dedupeKey: event.eventId,
          vars: {
            planName: await notifications.planDisplayName(appId, newTier),
            ...(endsAt ? dateVars('periodEnd', new Date(endsAt)) : periodEndVars),
          },
        });
      }

      logger.info({ appId, userId }, 'Subscription updated from webhook');
      break;
    }

    case 'subscription.cancelled': {
      const sub = event.normalized as NormalizedSubscriptionData | undefined;
      const subId = sub?.subscriptionId ?? (event.data as { id?: string }).id;
      if (!subId) {
        logger.warn({ eventId: event.eventId }, 'Missing subscription ID in cancelled event');
        return;
      }

      const userId = sub?.metadata?.user_id ?? await findUserByProviderSubId(appId, subId, db);
      if (!userId) {
        logger.warn({ eventId: event.eventId }, 'Cannot find user for subscription cancellation');
        return;
      }

      // Read the plan before the row is rewritten to `free`, or the mail can
      // only say the customer's plan has ended and not which plan it was.
      const current = await subscriptionService.getSubscription(appId, userId);
      if (rowDetachedFrom(current, subId)) {
        // The subscription an operator took the row off has now run out at
        // the provider. Forget it: there is nothing left for an erasure to
        // end, and a stale id would be reported as a failed cancellation.
        if (current.detachedProviderSubscriptionId === subId) {
          await db
            .update(subscriptions)
            .set({ detachedProviderSubscriptionId: null, updatedAt: new Date() })
            .where(and(eq(subscriptions.appId, appId), eq(subscriptions.userId, userId)));
        }
        logger.info(
          { eventId: event.eventId, appId, userId, subscriptionId: subId, rowSubscriptionId: current.providerSubscriptionId },
          'Subscription end ignored: the row no longer belongs to this provider subscription',
        );
        return;
      }
      // Ended here before (`free` is what the end leaves; a cancellation made
      // through the stack still carries the plan until this event).
      if (hasEnded(current, subId) && current.tier === 'free') {
        logger.info({ eventId: event.eventId, appId, userId, subscriptionId: subId }, 'Subscription end already recorded');
        return;
      }
      const endedTier = current.tier;
      // Order S11: ended early under the German monthly notice — the unused
      // rest of the paid year goes back to the card, pro rata.
      let refundVars: Record<string, unknown> = {};
      const noticeEnd = current.deNoticeEnd ? new Date(current.deNoticeEnd) : null;
      if (
        noticeEnd && current.currentPeriodStart && current.currentPeriodEnd && billingProvider?.refundUnusedTerm
        && noticeEnd > new Date(current.currentPeriodStart) && noticeEnd < new Date(current.currentPeriodEnd)
      ) {
        const share = unusedShare(new Date(current.currentPeriodStart), new Date(current.currentPeriodEnd), noticeEnd);
        try {
          const refund = await billingProvider.refundUnusedTerm(subId, share, `German monthly notice: unused ${(share * 100).toFixed(1)}% of the term`);
          if (refund) {
            refundVars = { refundAmount: majorUnits(String(refund.amount)), refundCurrency: refund.currency };
            await licenseService.withdraw(appId, userId, `The rest of the term of ${subId} was refunded after a German monthly notice`);
            logger.info({ appId, userId, subscriptionId: subId, share, refund }, 'Refunded the unused rest of a German annual subscription ended with monthly notice');
          }
        } catch (err) {
          logger.error({ err, appId, userId, subscriptionId: subId, share }, 'COULD NOT REFUND the unused rest of a German annual subscription; refund it by hand');
        }
      }

      // The customer is kept: a payment of theirs may still come back, and the
      // next checkout is the same customer's.
      await subscriptionService.createOrUpdate(appId, userId, await rowAfterTheEnd(userId, {
        subscriptionId: subId,
        customerId: sub?.customerId || current.providerCustomerId,
      }));

      await notifications.notify({
        key: 'subscription.ended',
        appId,
        userId,
        dedupeKey: event.eventId,
        vars: { planName: await notifications.planDisplayName(appId, endedTier), ...refundVars },
      });

      logger.info({ appId, userId }, 'Subscription cancelled from webhook');
      break;
    }

    case 'payment.succeeded': {
      const pmt = event.normalized as NormalizedPaymentData | undefined;
      if (!pmt) {
        logger.warn({ eventId: event.eventId }, 'Missing normalized payment data');
        return;
      }

      const userId = pmt.metadata?.user_id;
      if (!userId) {
        logger.warn({ eventId: event.eventId }, 'Payment webhook missing user_id');
        return;
      }

      const checkoutType = pmt.checkoutType;
      // A one-time purchase creates its customer at the moment of payment, so
      // this event is the first the stack sees of them too.
      if (pmt.customerId) await ensureInvoiceDefaults(billingProvider, pmt.customerId, logger, pmt.metadata?.locale);
      // What was actually granted, so the receipt lists what the customer got
      // rather than what they asked for.
      const grantedCredits: Array<{ id: string; amount: number }> = [];

      if (checkoutType === 'one_time') {
        await fulfillOneTimePurchase({
          event, pmt, appId, userId, db, creditService, subscriptionService, licenseService, notifications, logger, billingProvider, entitlements,
        });
      } else if (checkoutType === 'credits') {
        // Credit pack purchase: the granted amounts are those of the packs that
        // were paid for, or were derived server-side at checkout and travel as
        // a JSON array in the metadata.
        const packs = perCreditType(pmt.items ? await creditsOfItems(appId, pmt.items, db) : parseCreditsMetadata(pmt.metadata?.credits, event.eventId, logger));
        if (packs.length === 0) {
          logger.error({ eventId: event.eventId, appId, userId, transactionId: pmt.transactionId, items: pmt.items }, 'A credit purchase paid for no credit pack of this app; nothing was granted');
        }
        for (const item of packs) {
          await creditService.addBoughtCredits(
            appId, userId, item.id, item.amount,
            `Credit purchase via ${event.eventId}`,
            pmt.transactionId,
            // Key the grant off the charge, not the event id, so duplicate
            // logical payments (distinct event ids) grant exactly once.
            `purchase_${pmt.transactionId}_${item.id}`,
          );
          grantedCredits.push(item);
        }

        if (grantedCredits.length > 0) {
          await notifications.notify({
            key: 'credits.purchased',
            appId,
            userId,
            contract: { kind: 'payment' },
            // The charge, not the event: two provider events for one logical
            // payment must produce one receipt.
            dedupeKey: `purchase_${pmt.transactionId}`,
            vars: {
              paidAmount: majorUnits(pmt.amount),
              currency: pmt.currency,
              credits: await Promise.all(
                grantedCredits.map(async (item) => ({
                  amount: item.amount,
                  name: await notifications.creditTypeName(appId, item.id),
                })),
              ),
            },
          });
        }
      } else if (pmt.subscriptionId) {
        // A subscription charge: the first one, or a renewal.
        let sub = await findSubscriptionByProviderId(appId, pmt.subscriptionId, db);

        // STRIPE SENDS THE INVOICE BEFORE THE SUBSCRIPTION. For a checkout,
        // `invoice.payment_succeeded` is emitted — and delivered — ahead of
        // `customer.subscription.created`, so the first the stack hears of a
        // new subscription is its first invoice, at which point no row names
        // that provider subscription yet. Left alone, the charge is accounted
        // but the first-charge marker is never claimed, the next renewal is
        // mistaken for the first charge and gets no receipt, and no period is
        // recorded until the subscription event lands. So bind the invoice to
        // the row this user already has — but ONLY if that row holds no other
        // live provider subscription (one that is over may be replaced): overwriting one would take the id the
        // superseded-subscription guard in `subscription.created` needs in
        // order to cancel it, and that guard is what stops double billing.
        if (!sub) {
          const current = await subscriptionService.getSubscription(appId, userId);
          if (current.detachedProviderSubscriptionId === pmt.subscriptionId) {
            logger.info({ appId, userId, subscriptionId: pmt.subscriptionId }, 'Invoice of a subscription the row was taken off; the row stays as it is');
          } else if (await isOver(pmt.subscriptionId, billingProvider)) {
            logger.info({ appId, userId, subscriptionId: pmt.subscriptionId }, 'Invoice of a subscription that has ended; the row stays as it is');
          } else if (!current.providerSubscriptionId || current.status === 'cancelled') {
            // What the row says of an earlier plan that ended is not said of
            // this one, which has just been paid for.
            const standing = givesPaidTier(current);
            await subscriptionService.createOrUpdate(appId, userId, {
              tier: standing ? current.tier : 'free',
              status: standing ? current.status : 'active',
              billingCycle: current.billingCycle ?? undefined,
              cancelAtPeriodEnd: current.cancelAtPeriodEnd,
              providerSubscriptionId: pmt.subscriptionId,
              providerCustomerId: pmt.customerId ?? current.providerCustomerId ?? undefined,
              currentPeriodStart: pmt.periodStart ? new Date(pmt.periodStart) : undefined,
              currentPeriodEnd: pmt.periodEnd ? new Date(pmt.periodEnd) : undefined,
            });
            sub = await findSubscriptionByProviderId(appId, pmt.subscriptionId, db);
            logger.info(
              { appId, userId, subscriptionId: pmt.subscriptionId, billingReason: pmt.billingReason },
              'Invoice arrived before its subscription; bound it to the user\'s row',
            );
          } else {
            logger.warn(
              { appId, userId, invoiceSubscriptionId: pmt.subscriptionId, rowSubscriptionId: current.providerSubscriptionId },
              'Invoice names a provider subscription the user\'s row does not hold; leaving the row to subscription.created',
            );
          }
        }

        if (sub) {
          // The credits of the period this payment covers. The plan is the one
          // it was paid for: the row may name another by now, and then the
          // subscription's own event settles the difference.
          const present = pmt.settlesPlanChange ? await billingProvider?.readSubscription?.(pmt.subscriptionId) : null;
          const covered = present
            ? { start: present.currentPeriodStart, end: present.currentPeriodEnd, productId: present.items[0]?.productId }
            : { start: pmt.periodStart, end: pmt.periodEnd, productId: pmt.billedProductId };
          if (covered.start && covered.end) {
            const start = new Date(covered.start);
            const end = new Date(covered.end);
            const paidTier = (await tierOfProduct(appId, covered.productId, db)) ?? sub.tier;
            await creditService.settlePlanCredits(appId, sub.userId, {
              subscriptionId: pmt.subscriptionId, tier: paidTier, billingCycle: cycleOf(start, end),
              start, end, at: new Date(event.occurredAt), paid: true,
              credits: (await getTierCreditConfig(appId, paidTier, db))?.credits ?? [],
            });
          }

          // The period the invoice covers, from its line items. A renewal is
          // exactly the event that moves the period end, so it is written here
          // rather than waiting for a `subscription.updated` that may or may
          // not follow.
          // Only the period, and only forward: an invoice says nothing about
          // the plan or a cancellation, and a late one is about the past.
          if (pmt.periodEnd) {
            await subscriptionService.movePeriod(appId, sub.userId, pmt.subscriptionId, {
              start: pmt.periodStart ? new Date(pmt.periodStart) : undefined,
              end: new Date(pmt.periodEnd),
            });
          }

          // A renewal payment is the moment the period end moves, so it is the
          // moment the licence has to be re-issued — a container holding the
          // old key would otherwise lock its own customer out at the very
          // moment they paid.
          const renewedPeriodEnd = pmt.periodEnd ? new Date(pmt.periodEnd) : sub.currentPeriodEnd;

          if (licensable(sub.tier, sub.status)) {
            await licenseService.issueForSubscription({
              appId,
              userId: sub.userId,
              plan: sub.tier,
              currentPeriodEnd: renewedPeriodEnd ?? null,
            });
          }

          // The renewal receipt. Keyed on the charge for the same reason the
          // credit grant is: one payment, one mail, however many events the
          // provider chooses to send about it.
          // The provider bills the first period the moment the subscription is
          // created, and that payment is not a renewal — `subscription.started`
          // has already said the same thing better.
          //
          // Which charge is the first one is RECORDED, not guessed. Claiming
          // the marker in the same statement that reads it means the first
          // payment to arrive wins even if two are delivered at once, and a
          // subscription that lies dormant for a year still recognises its own
          // opening charge — neither of which a time window can promise.
          const claimed = await db
            .update(subscriptions)
            .set({ initialChargeSeen: true, updatedAt: new Date() })
            .where(and(eq(subscriptions.id, sub.id), eq(subscriptions.initialChargeSeen, false)))
            .returning({ id: subscriptions.id });
          const isInitialCharge = claimed.length > 0;

          if (sub.tier !== 'free' && !isInitialCharge) {
            await notifications.notify({
              key: 'subscription.renewed',
              appId,
              userId: sub.userId,
              dedupeKey: `renewal_${pmt.transactionId}`,
              vars: {
                planName: await notifications.planDisplayName(appId, sub.tier),
                amount: majorUnits(pmt.amount),
                currency: pmt.currency,
                billingCycle: sub.billingCycle ?? 'monthly',
                ...dateVars('periodEnd', renewedPeriodEnd ?? null),
              },
            });
          }
        }
      }

      // Record financial transaction
      const amount = pmt.amount !== '0' ? (parseInt(pmt.amount, 10) / 100).toFixed(2) : '0.00';
      const currency = pmt.currency;
      const description = checkoutType === 'credits'
        ? 'Credit pack purchase'
        : checkoutType === 'one_time' ? 'One-time purchase' : 'Subscription payment';

      await db.insert(financialTransactions).values({
        appId,
        userId,
        type: checkoutType === 'credits' ? 'credit_purchase' : checkoutType === 'one_time' ? 'one_time_purchase' : 'subscription_payment',
        description,
        amountValue: amount,
        amountCurrency: currency,
        status: 'completed',
        providerReference: pmt.transactionId,
        providerData: event.data,
      });

      logger.info({ appId, userId, transactionId: pmt.transactionId }, 'Payment succeeded from webhook');
      break;
    }

    case 'payment.failed': {
      const pmt = event.normalized as NormalizedPaymentData | undefined;
      if (!pmt) {
        logger.warn({ eventId: event.eventId }, 'Missing normalized payment data');
        return;
      }

      const userId = pmt.metadata?.user_id
        ?? (pmt.subscriptionId ? await findUserByProviderSubId(appId, pmt.subscriptionId, db) : null);

      if (userId) {
        const amount = pmt.amount !== '0' ? (parseInt(pmt.amount, 10) / 100).toFixed(2) : '0.00';

        await db.insert(financialTransactions).values({
          appId,
          userId,
          type: 'payment_failed',
          description: 'Payment failed',
          amountValue: amount,
          amountCurrency: pmt.currency,
          status: 'failed',
          providerReference: pmt.transactionId,
          providerData: event.data,
        });

        // The one mail in the catalogue that is not a courtesy: without it the
        // customer finds out their subscription lapsed by it lapsing. It is
        // worth going and finding the user id when the payload omits it.
        const current = await subscriptionService.getSubscription(appId, userId);
        await notifications.notify({
          key: 'payment.failed',
          appId,
          userId,
          dedupeKey: `failed_${pmt.transactionId}`,
          vars: {
            planName: await notifications.planDisplayName(appId, current.tier),
            amount,
            currency: pmt.currency,
            ...dateVars('attemptedAt', new Date()),
          },
        });
      } else {
        logger.warn(
          { appId, transactionId: pmt.transactionId },
          'Payment failed for an unidentifiable user, so nobody could be told',
        );
      }

      logger.warn({ appId, transactionId: pmt.transactionId }, 'Payment failed from webhook');
      break;
    }

    case 'payment.refunded':
    case 'payment.disputed': {
      const pmt = event.normalized as NormalizedPaymentData | undefined;
      if (!pmt) {
        logger.warn({ eventId: event.eventId }, 'Missing normalized payment data');
        return;
      }

      // MONEY THAT WENT BACK TAKES WITH IT WHAT IT PAID FOR.
      //
      // A refunded or charged-back subscription charge used to leave the plan
      // active, the credits granted and the licence valid: a customer could
      // subscribe, take the licence, and charge back. Now a FULL refund, or a
      // chargeback the bank has already taken the money for, withdraws the
      // entitlement — the credit pack is clawed back (down to zero; what was
      // spent is spent), or the subscription is ended at the provider and
      // here and the licence expires at once. A partial refund, and an
      // inquiry the bank has not acted on, are recorded and nothing more.
      //
      // Whose payment it was is settled before this runs: by the checkout's
      // metadata, or by what the stack recorded about it (charge-owner.ts).
      const isDispute = event.eventType === 'payment.disputed';
      const userId = pmt.metadata?.user_id;
      if (!userId) throw new Error('A payment that came back reached its handler without an owner');
      const amount = majorUnits(pmt.amount);
      const kind = isDispute ? 'Dispute' : 'Refund';

      // Delivered again after a failure further down, the event is in the books
      // already. Another refund of the same payment carries other data.
      const type = isDispute ? 'dispute' : 'refund';
      const [booked] = await db
        .select({ id: financialTransactions.id })
        .from(financialTransactions)
        .where(and(
          eq(financialTransactions.appId, appId),
          eq(financialTransactions.type, type),
          eq(financialTransactions.providerReference, pmt.transactionId),
          eq(financialTransactions.providerData, event.data),
        ))
        .limit(1);
      if (!booked) await db.insert(financialTransactions).values({
        appId,
        userId,
        type,
        description: isDispute
          ? `Payment disputed (${pmt.disputeStatus ?? 'open'})`
          : (pmt.refundedInFull ? 'Payment refunded' : 'Payment partially refunded'),
        amountValue: amount,
        amountCurrency: pmt.currency,
        status: isDispute ? (pmt.disputeStatus ?? 'open') : 'completed',
        providerReference: pmt.transactionId,
        providerData: event.data,
      });

      const withdraw = isDispute
        ? pmt.disputeStatus === 'open' || pmt.disputeStatus === 'lost'
        : pmt.refundedInFull === true;

      if (!withdraw) {
        logger.info(
          { appId, userId, transactionId: pmt.transactionId, amount, disputeStatus: pmt.disputeStatus, refundedInFull: pmt.refundedInFull },
          isDispute && pmt.disputeStatus === 'won'
            ? 'Dispute won; nothing withdrawn, and nothing restored automatically'
            : `${kind} recorded; entitlements left in place`,
        );
        break;
      }

      const reason = `${isDispute ? 'Chargeback' : 'Refund'} of ${pmt.transactionId} (${event.eventId})`;

      if (pmt.checkoutType === 'one_time') {
        // A tier bought once, refunded or charged back: the grant is revoked
        // and the row falls back to what the customer still holds (S10).
        const tier = pmt.metadata?.tier_key;
        const live = await db
          .select({ id: entitlementGrants.id, tier: entitlementGrants.tier, externalId: entitlementGrants.externalId })
          .from(entitlementGrants)
          .where(and(
            eq(entitlementGrants.appId, appId),
            eq(entitlementGrants.userId, userId),
            eq(entitlementGrants.source, 'one_time'),
            eq(entitlementGrants.status, 'active'),
          ));
        const grant = live.find((g) => g.externalId === pmt.transactionId) ?? live.find((g) => g.tier === tier);
        if (!grant) {
          logger.warn({ appId, userId, transactionId: pmt.transactionId, tier }, 'A one-time purchase came back but no active grant matches it');
          break;
        }
        await db
          .update(entitlementGrants)
          .set({ status: 'revoked', revokedAt: new Date(), revokeReason: reason.slice(0, 255), updatedAt: new Date() })
          .where(eq(entitlementGrants.id, grant.id));
        const current = await subscriptionService.getSubscription(appId, userId);
        if (!hasLiveProviderSubscription(current) && current.tier === grant.tier) {
          await subscriptionService.createOrUpdate(appId, userId, await rowAfterTheEnd(userId, { customerId: current.providerCustomerId }));
          await notifications.notify({
            key: 'subscription.ended',
            appId,
            userId,
            dedupeKey: event.eventId,
            vars: { planName: await notifications.planDisplayName(appId, grant.tier) },
          });
        }
        subscriptionService.notifyChanged(appId, userId);
        logger.warn({ appId, userId, transactionId: pmt.transactionId, tier: grant.tier }, 'One-time purchase came back; the tier it unlocked is withdrawn');
        break;
      }

      if (pmt.checkoutType === 'credits') {
        const withdrawn: Array<{ id: string; asked: number; taken: number }> = [];
        // What the ledger says this payment granted; the checkout's metadata
        // for a payment booked under another reference.
        const granted = await creditService.creditsBoughtWith(appId, userId, pmt.transactionId);
        const items = perCreditType(granted.length > 0 ? granted : parseCreditsMetadata(pmt.metadata?.credits, event.eventId, logger));
        if (items.length === 0) {
          logger.error({ appId, userId, transactionId: pmt.transactionId }, 'A credit purchase came back and no record says how many credits it granted; withdraw them by hand');
        }
        for (const item of items) {
          const taken = await creditService.revokeBoughtCredits(
            appId, userId, item.id, item.amount, reason, pmt.transactionId,
            `refund_${pmt.transactionId}_${item.id}`,
          );
          withdrawn.push({ id: item.id, asked: item.amount, taken });
        }
        logger.warn({ appId, userId, transactionId: pmt.transactionId, withdrawn }, 'Credit purchase came back; bought credits withdrawn');
        break;
      }

      if (!pmt.subscriptionId && pmt.checkoutType !== 'subscription') {
        logger.error(
          { appId, userId, transactionId: pmt.transactionId, customerId: pmt.customerId },
          `${kind} of a payment the stack has no record of; the money is recorded, nothing was withdrawn`,
        );
        break;
      }

      // A subscription charge. Only the subscription that charge belongs to
      // is ended — a refund on a superseded subscription must not end the
      // live one that replaced it, nor a plan the operator granted since.
      const current = await subscriptionService.getSubscription(appId, userId);
      if (pmt.subscriptionId && current.providerSubscriptionId !== pmt.subscriptionId && (current.providerSubscriptionId || current.cancelledAt)) {
        logger.warn(
          { appId, userId, refundedSubscriptionId: pmt.subscriptionId, liveSubscriptionId: current.providerSubscriptionId },
          'Refunded charge belongs to a subscription the user no longer holds; the plan they have now is untouched',
        );
        break;
      }

      if (current.providerSubscriptionId && billingProvider && current.status !== 'cancelled') {
        try {
          await billingProvider.cancelSubscription(current.providerSubscriptionId, 'immediately');
        } catch (err) {
          // The provider may already have ended it (a chargeback usually
          // does). Anything else would leave a subscription that goes on
          // charging without a plan: the event fails and is delivered again.
          if (!(await isOver(current.providerSubscriptionId, billingProvider))) throw err;
          logger.warn({ err, appId, userId, subscriptionId: current.providerSubscriptionId }, 'Could not cancel the provider subscription after the charge came back');
        }
      }

      const endedTier = current.tier;
      await subscriptionService.createOrUpdate(appId, userId, await rowAfterTheEnd(userId, {
        subscriptionId: current.providerSubscriptionId,
        customerId: current.providerCustomerId,
      }));
      await licenseService.withdraw(appId, userId, reason);

      if (endedTier !== 'free') {
        await notifications.notify({
          key: 'subscription.ended',
          appId,
          userId,
          dedupeKey: event.eventId,
          vars: { planName: await notifications.planDisplayName(appId, endedTier) },
        });
      }

      logger.warn(
        { appId, userId, transactionId: pmt.transactionId, subscriptionId: current.providerSubscriptionId, tier: endedTier, amount },
        `Subscription charge came back (${isDispute ? 'chargeback' : 'full refund'}); plan ended and licence withdrawn`,
      );
      break;
    }

    default:
      logger.info({ eventType: event.eventType }, 'Unhandled webhook event type');
  }
}

/**
 * A TIER BOUGHT ONCE (order S10).
 *
 * The grant first — it is the purchase, idempotent on the provider's handle,
 * so a redelivered event grants once. Then a subscription that is still
 * running ENDS, immediately: the customer has just paid for the plan for
 * good. The unused share of its last paid invoice goes back to the card
 * (order S23) — not to the customer's balance, which no later invoice would
 * ever spend — and only once the subscription really ended, or the customer
 * would be refunded while still being charged. A store subscription cannot
 * be ended here: it keeps running, and the confirmation says to cancel it in
 * the store. The row is detached from that subscription exactly as an
 * operator's change to a priceless tier detaches it, so the provider's later
 * events for it cannot write the row back. The row then shows the lifetime
 * tier — apps that read only `/subscription` see it too — and the
 * confirmation carries the contract documents (S22).
 *
 * No licence: the stack never issues one without an expiry (license-service).
 */
async function fulfillOneTimePurchase(input: {
  event: WebhookEvent;
  pmt: NormalizedPaymentData;
  appId: string;
  userId: string;
  db: PaygateDb;
  creditService: CreditService;
  subscriptionService: SubscriptionService;
  licenseService: LicenseService;
  notifications: NotificationService;
  logger: Logger;
  billingProvider?: BillingProvider;
  entitlements?: Pick<EntitlementService, 'liveGrants'>;
}): Promise<void> {
  const { event, pmt, appId, userId, db, creditService, subscriptionService, licenseService, notifications, logger, billingProvider, entitlements } = input;
  const tier = pmt.items ? await tierBoughtOnce(appId, pmt.items, db) : pmt.metadata?.tier_key;
  if (!tier) {
    logger.error({ eventId: event.eventId, appId, userId, transactionId: pmt.transactionId, items: pmt.items }, 'A one-time purchase names no tier that is sold once; nothing was unlocked');
    return;
  }

  const granted = await db
    .insert(entitlementGrants)
    .values({
      appId,
      userId,
      source: 'one_time',
      tier,
      kind: 'lifetime',
      status: 'active',
      externalId: pmt.transactionId,
      amountValue: majorUnits(pmt.amount),
      amountCurrency: pmt.currency,
    })
    .onConflictDoNothing({ target: [entitlementGrants.source, entitlementGrants.externalId] })
    .returning({ id: entitlementGrants.id });
  if (granted.length === 0) {
    logger.info({ appId, userId, transactionId: pmt.transactionId }, 'One-time purchase already granted');
    return;
  }

  const current = await subscriptionService.getSubscription(appId, userId);
  const ending = hasLiveProviderSubscription(current) ? current.providerSubscriptionId! : null;
  let refundVars: Record<string, unknown> = {};
  if (ending && billingProvider) {
    // The share left unused NOW, before the period facts go with the row.
    const share = refundableShareNow(current, await licenseService.getCurrent(appId, userId), new Date());
    let ended = false;
    try {
      // No proration: Stripe would credit the rest to the customer's balance.
      await billingProvider.cancelSubscription(ending, 'immediately');
      ended = true;
      logger.info({ appId, userId, subscriptionId: ending, tier }, 'Running subscription ended by a one-time purchase');
    } catch (err) {
      logger.error({ err, appId, userId, subscriptionId: ending }, 'A one-time purchase could not end the running subscription; it must be cancelled by hand, and its unused term refunded');
    }
    if (ended) await licenseService.withdraw(appId, userId, `Subscription ended by a one-time purchase of ${tier}`);
    if (ended && share > 0 && billingProvider.refundUnusedTerm) {
      try {
        const refund = await billingProvider.refundUnusedTerm(ending, share, `One-time purchase of ${tier}: unused ${(share * 100).toFixed(1)}% of the term`);
        if (refund) {
          refundVars = { refundAmount: majorUnits(String(refund.amount)), refundCurrency: refund.currency };
          logger.info({ appId, userId, subscriptionId: ending, share, refund }, 'Refunded the unused term of a subscription a one-time purchase ended');
        }
      } catch (err) {
        logger.error({ err, appId, userId, subscriptionId: ending, share }, 'COULD NOT REFUND the unused term of a subscription a one-time purchase ended; refund it by hand');
      }
    }
  }
  // A store subscription keeps running (S23): say so, and where it ends.
  let storeVars: Record<string, unknown> = {};
  const storeSub = entitlements?.liveGrants
    ? (await entitlements.liveGrants(appId, userId)).find((g) => g.kind === 'subscription' && (g.source === 'apple' || g.source === 'google'))
    : undefined;
  if (storeSub) {
    storeVars = {
      storeName: storeDisplayName(storeSub.source),
      ...(storeSub.expiresAt ? { storeUntilIso: new Date(storeSub.expiresAt).toISOString() } : {}),
    };
  }

  await subscriptionService.createOrUpdate(appId, userId, {
    tier,
    status: 'active',
    providerCustomerId: pmt.customerId ?? current.providerCustomerId ?? undefined,
    // The detachment marker `rowDetachedFrom` reads (tier-change.ts).
    cancelledAt: ending ? new Date() : undefined,
    ...(ending ? { detachedProviderSubscriptionId: ending } : {}),
  });

  const tierConfig = await getTierCreditConfig(appId, tier, db);
  if (tierConfig) await creditService.handleTierChange(appId, userId, tierConfig, 'monthly', pmt.transactionId);

  await notifications.notify({
    key: 'purchase.lifetime',
    appId,
    userId,
    dedupeKey: `lifetime_${pmt.transactionId}`,
    contract: { kind: 'payment' },
    vars: {
      planName: await notifications.planDisplayName(appId, tier),
      amount: majorUnits(pmt.amount),
      currency: pmt.currency,
      ...refundVars,
      ...storeVars,
    },
  });
  logger.info({ appId, userId, tier, transactionId: pmt.transactionId }, 'Tier unlocked for good by a one-time purchase');
}

/**
 * The seller's invoice footer on a provider customer, best-effort.
 *
 * Never throws: an invoice footer the stack could not write is a defect to
 * log, and a webhook that failed over it would be retried and reprocessed
 * for a customer whose subscription was otherwise recorded perfectly well.
 */
async function ensureInvoiceDefaults(
  billingProvider: BillingProvider | undefined,
  customerId: string,
  logger: Logger,
  locale?: string,
): Promise<void> {
  if (!billingProvider?.ensureCustomerInvoiceDefaults || !customerId) return;
  try {
    await billingProvider.ensureCustomerInvoiceDefaults(customerId, { locale });
  } catch (err) {
    logger.warn({ err, customerId }, 'Could not put the legal invoice footer on the provider customer');
  }
}

/**
 * Cancel the provider subscription a `subscription.created` is about to
 * displace.
 *
 * The subscriptions table is unique on (appId, userId), so a second live
 * subscription for the same user does not produce a second row — it produces
 * an overwritten one, and the id it overwrote is gone. Read it first, and if
 * it is a real, different id, end that subscription at the provider before the
 * only record of it disappears.
 *
 * `immediately` rather than `end_of_period`: the customer is already paying
 * for the new plan from now, so leaving the old one to run out its period is
 * precisely the double charge being prevented. Stripe's proration on the final
 * invoice is what makes that fair.
 *
 * Never throws. A cancel that fails leaves the customer double-billed, which
 * is bad; a webhook that fails leaves them paying for a subscription the stack
 * does not know about at all, which is worse. The error is logged with BOTH
 * ids so it can be finished by hand.
 */
async function cancelSupersededSubscription(
  appId: string,
  userId: string,
  incomingSubscriptionId: string,
  db: PaygateDb,
  billingProvider: BillingProvider | undefined,
  logger: Logger,
): Promise<void> {
  const rows = await db
    .select({ providerSubscriptionId: subscriptions.providerSubscriptionId })
    .from(subscriptions)
    .where(and(eq(subscriptions.appId, appId), eq(subscriptions.userId, userId)))
    .limit(1);

  const previous = rows[0]?.providerSubscriptionId;
  if (!previous || previous === incomingSubscriptionId) return;

  if (!billingProvider) {
    logger.error(
      { appId, userId, oldSubscriptionId: previous, newSubscriptionId: incomingSubscriptionId },
      'DOUBLE BILLING: a second provider subscription replaced an existing one, but no billing provider was available to cancel the old one — it is still billing and must be cancelled by hand',
    );
    return;
  }

  logger.warn(
    { appId, userId, oldSubscriptionId: previous, newSubscriptionId: incomingSubscriptionId },
    'DOUBLE BILLING AVERTED: a new provider subscription arrived for a user who already had a different one — cancelling the old one immediately',
  );

  try {
    await billingProvider.cancelSubscription(previous, 'immediately');
    logger.warn(
      { appId, userId, oldSubscriptionId: previous, newSubscriptionId: incomingSubscriptionId },
      'Superseded provider subscription cancelled',
    );
  } catch (err) {
    logger.error(
      { err, appId, userId, oldSubscriptionId: previous, newSubscriptionId: incomingSubscriptionId },
      'DOUBLE BILLING: failed to cancel the superseded provider subscription — the customer is being billed for BOTH and it must be cancelled by hand',
    );
  }
}

/** The `credits` array a credit-pack checkout stamps into its metadata. */
/** One amount per credit type: the grants of a payment are keyed by the payment and the type. */
function perCreditType(items: Array<{ id: string; amount: number }>): Array<{ id: string; amount: number }> {
  const amounts = new Map<string, number>();
  for (const { id, amount } of items) amounts.set(id, (amounts.get(id) ?? 0) + amount);
  return [...amounts].map(([id, amount]) => ({ id, amount }));
}

function parseCreditsMetadata(
  json: string | undefined,
  eventId: string,
  logger: Logger,
): Array<{ id: string; amount: number }> {
  if (!json) return [];
  try {
    const items = JSON.parse(json) as Array<{ id?: unknown; amount?: unknown }>;
    return items.filter(
      (i): i is { id: string; amount: number } => typeof i.id === 'string' && typeof i.amount === 'number' && i.amount > 0,
    );
  } catch {
    logger.warn({ eventId }, 'Failed to parse credits from metadata');
    return [];
  }
}

async function findUserByProviderSubId(
  appId: string,
  providerSubId: string,
  db: PaygateDb,
): Promise<string | null> {
  const result = await db
    .select({ userId: subscriptions.userId })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.appId, appId),
        eq(subscriptions.providerSubscriptionId, providerSubId),
      ),
    )
    .limit(1);

  return result.length > 0 ? result[0].userId : null;
}

async function findSubscriptionByProviderId(
  appId: string,
  providerSubId: string,
  db: PaygateDb,
): Promise<{
  userId: string;
  tier: string;
  status: string;
  billingCycle: string | null;
  // Carried so a renewal payment that reports no period_end of its own can
  // still re-issue against the period the subscription already knows about.
  currentPeriodEnd: Date | null;
  // Carried so the FIRST charge on a brand-new subscription is not announced
  // as a renewal on top of the "your plan is active" mail. The row id is what
  // lets that be claimed atomically rather than inferred from createdAt.
  createdAt: Date;
  id: string;
} | null> {
  const result = await db
    .select({
      userId: subscriptions.userId,
      tier: subscriptions.tier,
      status: subscriptions.status,
      billingCycle: subscriptions.billingCycle,
      currentPeriodEnd: subscriptions.currentPeriodEnd,
      createdAt: subscriptions.createdAt,
      id: subscriptions.id,
    })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.appId, appId),
        eq(subscriptions.providerSubscriptionId, providerSubId),
      ),
    )
    .limit(1);

  return result.length > 0 ? result[0] : null;
}

/** A billing period is a month or a year; anything clearly longer than a quarter is a year. */
function cycleOf(start: Date, end: Date): 'monthly' | 'yearly' {
  return end.getTime() - start.getTime() > 100 * 86_400_000 ? 'yearly' : 'monthly';
}

/** The tier of this app a provider product stands for. */
async function tierOfProduct(appId: string, productId: string | undefined, db: PaygateDb): Promise<string | null> {
  if (!productId) return null;
  const [config] = await db
    .select({ tier: billingConfig.configKey })
    .from(billingConfig)
    .where(and(eq(billingConfig.appId, appId), eq(billingConfig.configType, 'tier'), eq(billingConfig.providerProductId, productId)))
    .limit(1);
  return config?.tier ?? null;
}

/**
 * The tier a subscription is on: the one its product stands for. A product
 * the app no longer lists (it was replaced since) leaves a running
 * subscription on the tier it has, and starts the tier the stack stamped on
 * the checkout. Anything else is not a tier of this app, and fails.
 */
async function tierOfSubscription(
  appId: string,
  sub: NormalizedSubscriptionData,
  row: { tier: string; providerSubscriptionId?: string | null } | null,
  db: PaygateDb,
  logger: Logger,
): Promise<string> {
  const tier = await tierOfProduct(appId, sub.items[0]?.productId, db);
  if (tier) return tier;

  const kept = row?.providerSubscriptionId === sub.subscriptionId ? row.tier
    : sub.metadataFromBrowser ? undefined : sub.metadata?.tier_key;
  if (!kept) {
    throw new Error(`Subscription ${sub.subscriptionId} is for product '${sub.items[0]?.productId ?? ''}', which is no tier of '${appId}'`);
  }
  logger.warn({ appId, subscriptionId: sub.subscriptionId, productId: sub.items[0]?.productId, tier: kept }, 'The product of a subscription is no tier of the app any more; keeping the tier it was sold as');
  return kept;
}

/** The credits of the packs among the prices that were paid. */
async function creditsOfItems(appId: string, items: Array<{ priceId: string; quantity: number }>, db: PaygateDb): Promise<Array<{ id: string; amount: number }>> {
  const packs = await db
    .select({ configData: billingConfig.configData, providerPriceIds: billingConfig.providerPriceIds })
    .from(billingConfig)
    .where(and(eq(billingConfig.appId, appId), eq(billingConfig.configType, 'credit_pack')));
  return items.flatMap((item) => {
    const pack = packs.find((p) => Object.values(priceIdsOf(p.providerPriceIds)).includes(item.priceId));
    const credits = (pack?.configData as { credits?: Array<{ id: string; amount: number }> } | undefined)?.credits ?? [];
    return credits.map((c) => ({ id: c.id, amount: c.amount * item.quantity }));
  });
}

/** The tier whose price for buying it once was paid. */
async function tierBoughtOnce(appId: string, items: Array<{ priceId: string }>, db: PaygateDb): Promise<string | undefined> {
  const tiers = await db
    .select({ configKey: billingConfig.configKey, configData: billingConfig.configData, providerPriceIds: billingConfig.providerPriceIds })
    .from(billingConfig)
    .where(and(eq(billingConfig.appId, appId), eq(billingConfig.configType, 'tier')));
  return items.map((item) => tierForPrice(tiers, item.priceId)).find((m) => m?.interval === 'once')?.row.configKey;
}

async function getTierCreditConfig(
  appId: string,
  tier: string,
  db: PaygateDb,
): Promise<{ credits: TierCredit[] } | null> {
  const configs = await db
    .select({ configData: billingConfig.configData })
    .from(billingConfig)
    .where(
      and(
        eq(billingConfig.appId, appId),
        eq(billingConfig.configKey, tier),
        eq(billingConfig.configType, 'tier'),
      ),
    )
    .limit(1);

  if (configs.length === 0) return null;

  const configData = configs[0].configData as { credits?: TierCredit[] };

  return { credits: configData.credits ?? [] };
}

function mapProviderStatus(status: string): string {
  const statusMap: Record<string, string> = {
    active: 'active',
    canceled: 'cancelled',
    paused: 'paused',
    past_due: 'past_due',
    trialing: 'trialing',
  };
  return statusMap[status] ?? status;
}
