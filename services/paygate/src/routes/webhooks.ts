import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and } from 'drizzle-orm';
import { webhookEvents, subscriptions, billingConfig, financialTransactions, entitlementGrants } from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import { ProviderError } from '@saas-stack/shared';
import type { BillingProvider, WebhookEvent, NormalizedSubscriptionData, NormalizedPaymentData, Logger } from '@saas-stack/shared';
import type { CreditService } from '../services/credit-service.js';
import type { SubscriptionService } from '../services/subscription-service.js';
import type { LicenseService } from '../services/license-service.js';
import type { NotificationService } from '../services/notification-service.js';
import { dateVars } from '../services/notification-service.js';
import { rowDetachedFrom } from '../services/tier-change.js';
import type { EntitlementService } from '../services/entitlement-service.js';
import { hasLiveProviderSubscription } from '../services/purchase-guard.js';
import { unusedShare } from '../services/german-notice.js';
import { unusedShareNow } from '../services/one-time-switch.js';
import { storeDisplayName } from '../services/store-links.js';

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
      logger.error({ err, provider }, 'Webhook signature verification failed');
      return reply.status(401).send({ error: 'Invalid webhook signature' });
    }

    // Resolve appId: URL param, else the normalized metadata every checkout
    // the stack creates carries.
    const normalizedAppId = (event.normalized as { metadata?: Record<string, string> } | undefined)?.metadata?.app_id;
    const appId = urlAppId || normalizedAppId;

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

    // Process the event
    try {
      await processWebhookEvent(event, appId, db, creditService, subscriptionService, licenseService, notifications, logger, billingProvider, entitlements);

      // Mark as processed
      await db
        .update(webhookEvents)
        .set({
          status: 'processed',
          processedAt: new Date(),
        })
        .where(eq(webhookEvents.id, eventRowId));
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
  event: WebhookEvent,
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
   * is refunded: their best remaining grant, else `free` (order S10).
   */
  entitlements?: EntitlementService,
): Promise<void> {
  /** The tier a row falls back to when what paid for its tier is gone. */
  const fallbackTier = async (userId: string): Promise<string | null> =>
    entitlements ? entitlements.bestGrantTier(appId, userId) : null;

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

      const tier = await resolveTierFromNormalized(appId, sub, db, logger);
      const billingCycle = sub.billingCycle;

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
        );
      }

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

      const newTier = await resolveTierFromNormalized(appId, sub, db, logger);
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

      // If tier changed, apply new tier's credit config
      if (oldSub.tier !== newTier) {
        const tierConfig = await getTierCreditConfig(appId, newTier, db);
        if (tierConfig) {
          await creditService.handleTierChange(
            appId, userId, tierConfig,
            billingCycle === 'yearly' ? 'yearly' : 'monthly',
          );
        }
      }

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
      const endedTier = current.tier;
      // A customer who also bought a tier for good (or holds one through a
      // store) keeps it: the row falls back to that, not to free.
      const kept = await fallbackTier(userId);

      // Order S11: ended early under the German monthly notice — the unused
      // rest of the paid year goes back to the card, pro rata.
      let refundVars: Record<string, unknown> = {};
      if (current.deNoticeEnd && current.currentPeriodStart && current.currentPeriodEnd && billingProvider?.refundUnusedTerm) {
        const share = unusedShare(new Date(current.currentPeriodStart), new Date(current.currentPeriodEnd), new Date(current.deNoticeEnd));
        try {
          const refund = await billingProvider.refundUnusedTerm(subId, share, `German monthly notice: unused ${(share * 100).toFixed(1)}% of the term`);
          if (refund) {
            refundVars = { refundAmount: majorUnits(String(refund.amount)), refundCurrency: refund.currency };
            logger.info({ appId, userId, subscriptionId: subId, share, refund }, 'Refunded the unused rest of a German annual subscription ended with monthly notice');
          }
        } catch (err) {
          logger.error({ err, appId, userId, subscriptionId: subId, share }, 'COULD NOT REFUND the unused rest of a German annual subscription; refund it by hand');
        }
      }

      await subscriptionService.createOrUpdate(appId, userId, {
        tier: kept ?? 'free',
        status: kept ? 'active' : 'cancelled',
        cancelledAt: new Date(),
        providerSubscriptionId: subId,
      });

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

    case 'subscription.paused': {
      const sub = event.normalized as NormalizedSubscriptionData | undefined;
      const subId = sub?.subscriptionId ?? (event.data as { id?: string }).id;
      if (!subId) return;

      const userId = sub?.metadata?.user_id ?? await findUserByProviderSubId(appId, subId, db);
      if (!userId) return;

      await db
        .update(subscriptions)
        .set({ status: 'paused', updatedAt: new Date() })
        .where(
          and(
            eq(subscriptions.appId, appId),
            eq(subscriptions.userId, userId),
          ),
        );

      subscriptionService.notifyChanged(appId, userId);
      logger.info({ appId, userId }, 'Subscription paused from webhook');
      break;
    }

    case 'subscription.resumed': {
      const sub = event.normalized as NormalizedSubscriptionData | undefined;
      const subId = sub?.subscriptionId ?? (event.data as { id?: string }).id;
      if (!subId) return;

      const userId = sub?.metadata?.user_id ?? await findUserByProviderSubId(appId, subId, db);
      if (!userId) return;

      await db
        .update(subscriptions)
        .set({ status: 'active', updatedAt: new Date() })
        .where(
          and(
            eq(subscriptions.appId, appId),
            eq(subscriptions.userId, userId),
          ),
        );

      subscriptionService.notifyChanged(appId, userId);
      logger.info({ appId, userId }, 'Subscription resumed from webhook');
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
          event, pmt, appId, userId, db, creditService, subscriptionService, notifications, logger, billingProvider, entitlements,
        });
      } else if (checkoutType === 'credits') {
        // Credit pack purchase: the granted amounts were derived server-side
        // at checkout and travel as a JSON array in the metadata.
        for (const item of parseCreditsMetadata(pmt.metadata?.credits, event.eventId, logger)) {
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
        // live provider subscription: overwriting one would take the id the
        // superseded-subscription guard in `subscription.created` needs in
        // order to cancel it, and that guard is what stops double billing.
        if (!sub) {
          const current = await subscriptionService.getSubscription(appId, userId);
          if (!current.providerSubscriptionId || current.providerSubscriptionId === pmt.subscriptionId) {
            await subscriptionService.createOrUpdate(appId, userId, {
              tier: current.tier,
              status: current.status,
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
          const tierConfig = await getTierCreditConfig(appId, sub.tier, db);
          const billingCycle = sub.billingCycle ?? 'monthly';

          if (tierConfig?.credits) {
            for (const credit of tierConfig.credits) {
              const isYearly = billingCycle === 'yearly';
              const reload = isYearly ? (credit.annualReload ?? 0) : (credit.monthlyReload ?? 0);
              const cap = isYearly ? (credit.annualCap ?? reload) : (credit.monthlyCap ?? reload);

              if (reload > 0) {
                await creditService.reloadTierCredits(appId, sub.userId, credit.id, reload, cap);
                logger.info({ appId, userId: sub.userId, creditTypeId: credit.id, reload, cap }, 'Reloaded tier credits');
              }
            }
          }

          // The period the invoice covers, from its line items. A renewal is
          // exactly the event that moves the period end, so it is written here
          // rather than waiting for a `subscription.updated` that may or may
          // not follow.
          if (pmt.periodStart || pmt.periodEnd) {
            await subscriptionService.createOrUpdate(appId, sub.userId, {
              tier: sub.tier,
              status: sub.status,
              billingCycle: sub.billingCycle ?? undefined,
              providerSubscriptionId: pmt.subscriptionId,
              providerCustomerId: pmt.customerId ?? undefined,
              currentPeriodStart: pmt.periodStart ? new Date(pmt.periodStart) : undefined,
              currentPeriodEnd: pmt.periodEnd ? new Date(pmt.periodEnd) : undefined,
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
      // Refund and chargeback events carry no checkout metadata of their
      // own, so the adapter resolves the user through the charge's invoice or
      // customer before this runs; the fallbacks here are the same lookups
      // every other handler has.
      const isDispute = event.eventType === 'payment.disputed';
      const userId =
        pmt.metadata?.user_id
        ?? (pmt.subscriptionId ? await findUserByProviderSubId(appId, pmt.subscriptionId, db) : null)
        ?? (pmt.customerId ? await findUserByProviderCustomerId(appId, pmt.customerId, db) : null);
      const amount = majorUnits(pmt.amount);
      const kind = isDispute ? 'Dispute' : 'Refund';

      if (!userId) {
        logger.warn(
          { eventId: event.eventId, transactionId: pmt.transactionId, subscriptionId: pmt.subscriptionId, customerId: pmt.customerId },
          `${kind} for an unidentifiable user; recorded nothing`,
        );
        break;
      }

      await db.insert(financialTransactions).values({
        appId,
        userId,
        type: isDispute ? 'dispute' : 'refund',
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
          const kept = await fallbackTier(userId);
          await subscriptionService.createOrUpdate(appId, userId, {
            tier: kept ?? 'free',
            status: kept ? 'active' : 'cancelled',
            cancelledAt: new Date(),
            providerCustomerId: current.providerCustomerId ?? undefined,
          });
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
        for (const item of parseCreditsMetadata(pmt.metadata?.credits, event.eventId, logger)) {
          const taken = await creditService.revokeBoughtCredits(
            appId, userId, item.id, item.amount, reason, pmt.transactionId,
            `refund_${pmt.transactionId}_${item.id}`,
          );
          withdrawn.push({ id: item.id, asked: item.amount, taken });
        }
        logger.warn({ appId, userId, transactionId: pmt.transactionId, withdrawn }, 'Credit purchase came back; bought credits withdrawn');
        break;
      }

      // A subscription charge. Only the subscription that charge belongs to
      // is ended — a refund on a superseded subscription must not end the
      // live one that replaced it.
      const current = await subscriptionService.getSubscription(appId, userId);
      if (pmt.subscriptionId && current.providerSubscriptionId && current.providerSubscriptionId !== pmt.subscriptionId) {
        logger.warn(
          { appId, userId, refundedSubscriptionId: pmt.subscriptionId, liveSubscriptionId: current.providerSubscriptionId },
          'Refunded charge belongs to a subscription the user no longer holds; the live one is untouched',
        );
        break;
      }

      if (current.providerSubscriptionId && billingProvider && current.status !== 'cancelled') {
        try {
          await billingProvider.cancelSubscription(current.providerSubscriptionId, 'immediately');
        } catch (err) {
          // The provider may already have ended it (a chargeback usually
          // does). Logged, not fatal: the local withdrawal still happens.
          logger.warn({ err, appId, userId, subscriptionId: current.providerSubscriptionId }, 'Could not cancel the provider subscription after the charge came back');
        }
      }

      const endedTier = current.tier;
      const kept = await fallbackTier(userId);
      await subscriptionService.createOrUpdate(appId, userId, {
        tier: kept ?? 'free',
        status: kept ? 'active' : 'cancelled',
        cancelledAt: new Date(),
        providerSubscriptionId: current.providerSubscriptionId ?? undefined,
        providerCustomerId: current.providerCustomerId ?? undefined,
      });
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
  notifications: NotificationService;
  logger: Logger;
  billingProvider?: BillingProvider;
  entitlements?: Pick<EntitlementService, 'liveGrants'>;
}): Promise<void> {
  const { event, pmt, appId, userId, db, creditService, subscriptionService, notifications, logger, billingProvider, entitlements } = input;
  const tier = pmt.metadata?.tier_key;
  if (!tier) {
    logger.error({ eventId: event.eventId, appId, userId }, 'A one-time purchase carries no tier_key; nothing could be unlocked');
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
    const share = unusedShareNow(current, new Date());
    let ended = false;
    try {
      // No proration: Stripe would credit the rest to the customer's balance.
      await billingProvider.cancelSubscription(ending, 'immediately');
      ended = true;
      logger.info({ appId, userId, subscriptionId: ending, tier }, 'Running subscription ended by a one-time purchase');
    } catch (err) {
      logger.error({ err, appId, userId, subscriptionId: ending }, 'A one-time purchase could not end the running subscription; it must be cancelled by hand, and its unused term refunded');
    }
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
  if (tierConfig) await creditService.handleTierChange(appId, userId, tierConfig, 'monthly');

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

async function findUserByProviderCustomerId(
  appId: string,
  providerCustomerId: string,
  db: PaygateDb,
): Promise<string | null> {
  const result = await db
    .select({ userId: subscriptions.userId })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.appId, appId),
        eq(subscriptions.providerCustomerId, providerCustomerId),
      ),
    )
    .limit(1);

  return result.length > 0 ? result[0].userId : null;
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

async function resolveTierFromNormalized(
  appId: string,
  sub: NormalizedSubscriptionData,
  db: PaygateDb,
  logger: Logger,
): Promise<string> {
  if (sub.items.length > 0) {
    const productId = sub.items[0].productId;

    if (productId) {
      const configs = await db
        .select({
          configKey: billingConfig.configKey,
          providerProductId: billingConfig.providerProductId,
        })
        .from(billingConfig)
        .where(
          and(
            eq(billingConfig.appId, appId),
            eq(billingConfig.configType, 'tier'),
            eq(billingConfig.providerProductId, productId),
          ),
        )
        .limit(1);

      if (configs.length > 0) {
        return configs[0].configKey;
      }
    }
  }

  logger.warn({ appId }, 'Could not resolve tier from subscription data, defaulting to "pro"');
  return 'pro';
}

async function getTierCreditConfig(
  appId: string,
  tier: string,
  db: PaygateDb,
): Promise<{ credits: Array<{ id: string; addOnSubscription?: number; monthlyReload?: number; monthlyCap?: number; annualReload?: number; annualCap?: number }> } | null> {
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

  const configData = configs[0].configData as {
    credits?: Array<{ id: string; addOnSubscription?: number; monthlyReload?: number; monthlyCap?: number; annualReload?: number; annualCap?: number }>;
  };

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
