import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { eq, desc, sql } from 'drizzle-orm';
import { webhookEvents } from '@saas-stack/db';
import { AppError, ValidationError } from '@saas-stack/shared';
import type { PaygateDb } from '@saas-stack/db';
import type { CreditService } from '../services/credit-service.js';
import type { SubscriptionService } from '../services/subscription-service.js';
import { dateVars, type NotificationService } from '../services/notification-service.js';
import type { BillingProvider } from '@saas-stack/shared';
import { checkoutLocaleSchema } from './checkout.js';
import { assertReturnUrlAllowed, pageUrl } from './return-url.js';
import type { CustomerSettingsService } from '../services/customer-settings.js';
import type { CheckoutOrderService } from '../services/checkout-orders.js';
import type { EntitlementService } from '../services/entitlement-service.js';
import type { LicenseService } from '../services/license-service.js';
import { quoteOneTimeSwitch } from '../services/one-time-switch.js';
import { assertNoStoreSubscription, assertNotEntitled } from './checkout.js';
import { isListedTier, priceIdsOf, tierCycle } from '../services/tier-pricing.js';
import { planTierChange } from '../services/tier-change.js';
import { AlreadySubscribedError, changeUrl, hasLiveProviderSubscription, planPageUrl } from '../services/purchase-guard.js';

interface AdminRouteOptions {
  creditService: CreditService;
  subscriptionService: SubscriptionService;
  billingProvider: BillingProvider;
  appAdminAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  getBillingConfigRows: (appId: string) => Promise<Array<{ configKey: string; configData: unknown; providerPriceIds: unknown }>>;
  db: PaygateDb;
  /** Where the portal returns to when the caller names nowhere. */
  resolveAppReturnUrl: (appId: string) => Promise<string | undefined>;
  /** The origins a caller may name as `return_url`. See `return-url.ts`. */
  resolveAppAllowedOrigins: (appId: string) => Promise<string[]>;
  /** The document the checkout's terms consent links to, per app. */
  resolveAppTermsUrl: (appId: string) => Promise<string | undefined>;
  /** For the mail an operator's tier change owes the customer; the provider sends no event for a plan it does not price. */
  notifications: NotificationService;
  /** Remembers the checkout's language, which the customer's mail is written in. */
  customerSettings: CustomerSettingsService;
  /** The stack portal's public origin — where the hosted plan page lives. */
  portalUrl?: string;
  /** The order page in front of the payment page (order S21). */
  orders: CheckoutOrderService;
  /** Everything a customer has unlocked, from every source (order S8). */
  entitlements: EntitlementService;
  /** Whether a licence was issued for the running term (one-time-switch.ts). */
  licences: Pick<LicenseService, 'getCurrent'>;
}

const addCreditsSchema = z.object({
  credit_type_id: z.string().min(1, 'credit_type_id is required'),
  amount: z.number().int().positive('Amount must be a positive integer'),
  reason: z.string().min(1).max(255),
  provider_reference: z.string().max(255).optional(),
});

// A server-side app sells a plan by NAME, never by provider price id. Which
// processor the stack uses, and what it called the price, is the stack's
// business: an app that had to send a price id would break the moment the
// stack switched providers.
const tierCheckoutSchema = z.object({
  tier: z.string().min(1, 'tier is required'),
  // Omitted means monthly — except for a tier sold only by the year, which is
  // always sold yearly (`tierCycle`). `once` buys the tier for good (S10).
  interval: z.enum(['monthly', 'yearly', 'once']).optional(),
  success_url: pageUrl,
  cancel_url: pageUrl.optional(),
  customer_email: z.string().email().optional(),
  locale: checkoutLocaleSchema,
});

const changeOrderSchema = z.object({
  tier: z.string().min(1, 'tier is required').max(50),
  interval: z.enum(['monthly', 'yearly']),
  locale: checkoutLocaleSchema,
});

const tierPortalSchema = z.object({
  return_url: z.string().url().optional(),
});

const deductCreditsSchema = z.object({
  credit_type_id: z.string().min(1, 'credit_type_id is required'),
  amount: z.number().int().positive('Amount must be a positive integer'),
  reason: z.string().min(1).max(255),
  idempotency_key: z.string().max(255).optional(),
});

const giftCreditsSchema = z.object({
  credit_type_id: z.string().min(1, 'credit_type_id is required'),
  amount: z.number().int().positive('Amount must be a positive integer'),
  description: z.string().min(1, 'Description is required'),
  reason: z.string().min(1, 'Reason is required'),
  expires_at: z.string().datetime().nullable().optional(),
  gifted_by: z.string().max(255).optional(),
});

const cancelSchema = z.object({
  effective: z.enum(['immediately', 'end_of_period']).default('end_of_period'),
});

const changeSchema = z.object({
  tier: z.string().min(1),
  billing_cycle: z.enum(['monthly', 'yearly']),
  proration: z.enum(['prorated_immediately', 'at_next_billing', 'none']).default('prorated_immediately'),
  // Only read when the target tier has NO provider price (free, the house
  // `admin` tier): when the provider subscription that used to pay for the
  // plan ends. The default keeps the period the customer has paid for.
  effective: z.enum(['end_of_period', 'immediately']).default('end_of_period'),
});

const historyQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  per_page: z.coerce.number().int().positive().max(100).default(20),
  type: z.string().optional(),
  credit_type_id: z.string().optional(),
  start_date: z.string().datetime().optional(),
  end_date: z.string().datetime().optional(),
});

const webhookQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  per_page: z.coerce.number().int().positive().max(100).default(20),
});

export async function adminRoutes(
  fastify: FastifyInstance,
  options: AdminRouteOptions,
): Promise<void> {
  const {
    creditService, subscriptionService, billingProvider, appAdminAuth, getBillingConfigRows, db,
    resolveAppReturnUrl, resolveAppAllowedOrigins, resolveAppTermsUrl, notifications,
    customerSettings, portalUrl, orders, entitlements, licences,
  } = options;

  // Every route in this plugin addresses a user by id, and subscriptions.user_id
  // is a uuid column. A non-uuid used to travel all the way to postgres and come
  // back as INTERNAL_ERROR, which tells the caller nothing and reads like a fault
  // in the stack rather than a bad request. One hook, because ten copies of the
  // same check is how one of them ends up missing.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  fastify.addHook('preHandler', async (request) => {
    const userId = (request.params as { userId?: string } | undefined)?.userId;
    if (userId !== undefined && !UUID_RE.test(userId)) {
      throw new ValidationError(`Invalid user id '${userId}': expected a uuid`);
    }
  });

  // GET /api/v1/:appId/users/:userId/subscription
  fastify.get<{ Params: { appId: string; userId: string } }>(
    '/api/v1/:appId/users/:userId/subscription',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;
      const subscription = await subscriptionService.getSubscription(appId, userId);
      return reply.send({ data: subscription });
    },
  );

  // GET /api/v1/:appId/users/:userId/entitlement — the one query an app
  // needs (order S8): the winning tier from every source, with where the
  // customer manages it and whether they ever paid.
  fastify.get<{ Params: { appId: string; userId: string } }>(
    '/api/v1/:appId/users/:userId/entitlement',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;
      return reply.send({ data: await entitlements.get(appId, userId) });
    },
  );

  // GET /api/v1/:appId/users/:userId/one-time-quote — for an app with its own
  // purchase screen: what buying once would end and refund (order S23).
  fastify.get<{ Params: { appId: string; userId: string } }>(
    '/api/v1/:appId/users/:userId/one-time-quote',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;
      return reply.send({ data: await quoteOneTimeSwitch({ subscriptionService, entitlements, billingProvider, licences }, appId, userId) });
    },
  );

  // GET /api/v1/:appId/users/:userId/credits
  fastify.get<{ Params: { appId: string; userId: string } }>(
    '/api/v1/:appId/users/:userId/credits',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;
      const balance = await creditService.getBalance(appId, userId);
      return reply.send({ data: balance });
    },
  );

  // GET /api/v1/:appId/users/:userId/credits/history
  fastify.get<{ Params: { appId: string; userId: string }; Querystring: Record<string, string> }>(
    '/api/v1/:appId/users/:userId/credits/history',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;

      const parsed = historyQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters', { issues: parsed.error.issues });
      }

      const result = await creditService.getHistory(appId, userId, {
        page: parsed.data.page,
        perPage: parsed.data.per_page,
        type: parsed.data.type,
        creditTypeId: parsed.data.credit_type_id,
        startDate: parsed.data.start_date,
        endDate: parsed.data.end_date,
      });

      return reply.send({
        data: result.items,
        pagination: {
          page: result.page,
          perPage: result.perPage,
          total: result.total,
          totalPages: result.totalPages,
        },
      });
    },
  );

  // POST /api/v1/:appId/users/:userId/credits/add
  fastify.post<{ Params: { appId: string; userId: string }; Body: unknown }>(
    '/api/v1/:appId/users/:userId/credits/add',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;

      const parsed = addCreditsSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const balance = await creditService.addBoughtCredits(
        appId,
        userId,
        parsed.data.credit_type_id,
        parsed.data.amount,
        parsed.data.reason,
        parsed.data.provider_reference,
      );
      return reply.send({ data: balance });
    },
  );

  // POST /api/v1/:appId/users/:userId/credits/deduct
  fastify.post<{ Params: { appId: string; userId: string }; Body: unknown }>(
    '/api/v1/:appId/users/:userId/credits/deduct',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;

      const parsed = deductCreditsSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const balance = await creditService.deductCredits(
        appId,
        userId,
        parsed.data.credit_type_id,
        parsed.data.amount,
        parsed.data.reason,
        parsed.data.idempotency_key,
      );
      return reply.send({ data: balance });
    },
  );

  // POST /api/v1/:appId/users/:userId/credits/gift
  fastify.post<{ Params: { appId: string; userId: string }; Body: unknown }>(
    '/api/v1/:appId/users/:userId/credits/gift',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;

      const parsed = giftCreditsSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const result = await creditService.addGiftedCredits(
        appId,
        userId,
        parsed.data.credit_type_id,
        parsed.data.amount,
        parsed.data.description,
        parsed.data.reason,
        parsed.data.expires_at ? new Date(parsed.data.expires_at) : null,
        parsed.data.gifted_by,
      );
      return reply.status(201).send({ data: result });
    },
  );

  // POST /api/v1/:appId/users/:userId/subscription/cancel
  fastify.post<{ Params: { appId: string; userId: string }; Body: unknown }>(
    '/api/v1/:appId/users/:userId/subscription/cancel',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;

      const parsed = cancelSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const subscription = await subscriptionService.cancel(
        appId,
        userId,
        parsed.data.effective,
        billingProvider,
      );
      return reply.send({ data: subscription });
    },
  );

  // The three operations a customer has on the plan page and the operator
  // had nowhere: withdraw a scheduled cancellation, pause, resume. Each is the
  // same service call the user-scoped route makes.
  for (const [leaf, call] of [
    ['revert-cancel', (appId: string, userId: string) => subscriptionService.revertCancel(appId, userId, billingProvider)],
    ['pause', (appId: string, userId: string) => subscriptionService.pause(appId, userId, billingProvider, { byOperator: true })],
    ['resume', (appId: string, userId: string) => subscriptionService.resume(appId, userId, billingProvider, { byOperator: true })],
  ] as const) {
    // POST /api/v1/:appId/users/:userId/subscription/{revert-cancel,pause,resume}
    fastify.post<{ Params: { appId: string; userId: string } }>(
      `/api/v1/:appId/users/:userId/subscription/${leaf}`,
      { preHandler: appAdminAuth },
      async (request, reply) => {
        const { appId, userId } = request.params;
        const subscription = await call(appId, userId);
        return reply.send({ data: subscription });
      },
    );
  }

  // POST /api/v1/:appId/users/:userId/subscription/change
  fastify.post<{ Params: { appId: string; userId: string }; Body: unknown }>(
    '/api/v1/:appId/users/:userId/subscription/change',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;

      const parsed = changeSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const configRows = await getBillingConfigRows(appId);

      const before = await subscriptionService.getSubscription(appId, userId);
      const subscription = await subscriptionService.change(
        appId,
        userId,
        parsed.data.tier,
        parsed.data.billing_cycle,
        parsed.data.proration,
        billingProvider,
        configRows,
        // The operator may hand out a plan nobody pays for; a customer's own
        // route may not (subscriptions.ts leaves the default in place).
        { allowPriceless: true, effective: parsed.data.effective },
      );

      // A change onto a PRICED tier is mailed by the provider's `updated`
      // event, as every change is. A change onto a tier the provider does not
      // price produces no such event -- the subscription there simply ends --
      // so the customer is told here: the plan has ended, or will end on the
      // date they have paid up to.
      if (before.providerSubscriptionId && !subscription.providerSubscriptionId && before.tier !== subscription.tier) {
        const ended = parsed.data.effective === 'immediately';
        await notifications.notify({
          key: ended ? 'subscription.ended' : 'subscription.downgraded',
          appId,
          userId,
          dedupeKey: `admin-change:${before.providerSubscriptionId}:${subscription.tier}:${subscription.updatedAt}`,
          vars: {
            planName: await notifications.planDisplayName(appId, subscription.tier),
            previousPlanName: await notifications.planDisplayName(appId, before.tier),
            billingCycle: before.billingCycle === 'yearly' ? 'yearly' : 'monthly',
            ...dateVars('periodEnd', before.currentPeriodEnd ? new Date(before.currentPeriodEnd) : null),
          },
        });
      }
      return reply.send({ data: subscription });
    },
  );

  // GET /api/v1/:appId/webhook-events
  fastify.get<{ Params: { appId: string }; Querystring: Record<string, string> }>(
    '/api/v1/:appId/webhook-events',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId } = request.params;

      const parsed = webhookQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters', { issues: parsed.error.issues });
      }

      const { page, per_page } = parsed.data;
      const offset = (page - 1) * per_page;

      const whereClause = eq(webhookEvents.appId, appId);

      const [items, countResult] = await Promise.all([
        db
          .select()
          .from(webhookEvents)
          .where(whereClause)
          .orderBy(desc(webhookEvents.createdAt))
          .limit(per_page)
          .offset(offset),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(webhookEvents)
          .where(whereClause),
      ]);

      const data = items.map((row) => ({
        id: row.id,
        app_id: row.appId,
        provider: row.provider,
        event_type: row.eventType,
        provider_event_id: row.providerEventId,
        payload: row.payload,
        status: row.status,
        error_message: row.errorMessage,
        processed_at: row.processedAt?.toISOString() ?? null,
        created_at: row.createdAt.toISOString(),
      }));

      return reply.send({
        data,
        pagination: {
          page,
          perPage: per_page,
          total: countResult[0]?.count ?? 0,
          totalPages: Math.ceil((countResult[0]?.count ?? 0) / per_page),
        },
      });
    },
  );

  // POST /api/v1/:appId/users/:userId/checkout
  //
  // The app-authenticated counterpart to POST /api/v1/:appId/checkout. That one
  // is for a browser holding a user token and a price id; this one is for a
  // server-side app that knows only its own tier keys and acts for a user with
  // its API key -- the same shape as the subscription lookup above.
  fastify.post<{ Params: { appId: string; userId: string }; Body: unknown }>(
    '/api/v1/:appId/users/:userId/checkout',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;

      const parsed = tierCheckoutSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }
      const { tier, interval, success_url, cancel_url, customer_email, locale } = parsed.data;

      const rows = await getBillingConfigRows(appId);
      const row = rows.find((r) => r.configKey === tier);
      if (!row) {
        throw new ValidationError(`Unknown tier '${tier}' for app '${appId}'`);
      }
      const priceIds = priceIdsOf(row.providerPriceIds);

      // ── A tier bought ONCE (order S10) ──────────────────────────────────
      if (interval === 'once') {
        if (!priceIds.once) {
          throw new ValidationError(`Tier '${tier}' has no one-time price; declare oneTimePrice for it before selling it once`);
        }
        await assertNotEntitled(entitlements, appId, userId, tier, portalUrl);
        const current = await subscriptionService.getSubscription(appId, userId);
        await customerSettings.rememberLocale(appId, userId, locale);
        const termsUrl = await resolveAppTermsUrl(appId);
        const session = await billingProvider.createCheckoutSession({
          customerId: current.providerCustomerId ?? undefined,
          customerEmail: customer_email,
          items: [{ priceId: priceIds.once, quantity: 1 }],
          successUrl: success_url,
          cancelUrl: cancel_url,
          locale,
          termsUrl,
          metadata: {
            app_id: appId,
            user_id: userId,
            checkout_type: 'one_time',
            tier_key: tier,
            ...(locale ? { locale } : {}),
          },
        });
        const once = await orders.wrap({ appId, userId, kind: 'one_time', tier, locale, termsUrl, cancelUrl: cancel_url }, session);
        return reply.status(201).send({ data: { ...once, interval: 'once' } });
      }

      // A tier sold only by the year is sold yearly whatever was asked for.
      const cycle = tierCycle(priceIds, interval ?? 'monthly');
      const priceId = priceIds[cycle];
      if (!priceId) {
        // A tier declared without an amount has no product in the provider, so
        // there is nothing to sell. Say which, rather than handing the caller a
        // provider error about a missing price.
        throw new ValidationError(
          `Tier '${tier}' has no ${cycle} price; declare an amount for it before selling it`,
        );
      }

      // Reuse the provider customer this user already has, for the same
      // reason the browser route does: one person, one customer, one card.
      const existing = await subscriptionService.getSubscription(appId, userId);

      // A checkout is always a NEW subscription. A customer already paying
      // for one changes it on the plan page — confirmed there, prorated by
      // the provider — instead of paying twice (purchase-guard.ts).
      if (hasLiveProviderSubscription(existing)) {
        throw new AlreadySubscribedError({
          manageUrl: changeUrl(orders.orderStepUrl(appId, billingProvider), portalUrl, appId, { tier, cycle }),
          tier: existing.tier,
          source: 'stripe',
        });
      }

      // Order S18: a store subscription and a Stripe one exclude each other;
      // and a tier already bought for good needs no subscription (S10).
      await assertNoStoreSubscription(entitlements, appId, userId);
      await assertNotEntitled(entitlements, appId, userId, tier, portalUrl);

      await customerSettings.rememberLocale(appId, userId, locale);
      const termsUrl = await resolveAppTermsUrl(appId);

      const session = await billingProvider.createCheckoutSession({
        customerId: existing.providerCustomerId ?? undefined,
        customerEmail: customer_email,
        items: [{ priceId, quantity: 1 }],
        successUrl: success_url,
        cancelUrl: cancel_url,
        locale,
        termsUrl,
        // Set server-side, exactly as the user-token route does, so the calling
        // app cannot influence what the webhook later fulfills.
        metadata: {
          app_id: appId,
          user_id: userId,
          checkout_type: 'subscription',
          tier_key: tier,
          billing_cycle: cycle,
          ...(locale ? { locale } : {}),
        },
      });

      // The stack's order page with the "order with obligation to pay"
      // button, in front of the provider's page (checkout-orders.ts).
      const checkoutResult = await orders.wrap(
        { appId, userId, kind: 'subscription', tier, billingCycle: cycle, locale, termsUrl, cancelUrl: cancel_url },
        session,
      );
      return reply.status(201).send({ data: { ...checkoutResult, interval: cycle } });
    },
  );

  // POST /api/v1/:appId/users/:userId/change-order
  //
  // A PLAN CHANGE IS AN ORDER (2026-10-25). A customer who already pays and
  // moves to another tier or cycle takes on a new obligation to pay, so the
  // change is handed out as the order page: what is bought, what the
  // provider's preview says it charges today, "Zahlungspflichtig bestellen".
  // It is made only when that button is pressed (checkout-orders.ts). The
  // portal's order step (/apps/<appId>/order) asks for it when the checkout
  // above answers already_subscribed.
  fastify.post<{ Params: { appId: string; userId: string }; Body: unknown }>(
    '/api/v1/:appId/users/:userId/change-order',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;
      const parsed = changeOrderSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }
      const { tier, interval, locale } = parsed.data;

      if (!orders.enabled || !billingProvider.previewSubscriptionChange) {
        throw new AppError('Plan changes are made on the plan page on this stack.', 409, 'ORDER_STEP_UNAVAILABLE');
      }
      const rows = await getBillingConfigRows(appId);
      const row = rows.find((r) => r.configKey === tier);
      if (!row) {
        throw new ValidationError(`Unknown tier '${tier}' for app '${appId}'`);
      }
      if (!isListedTier(row.configData)) {
        throw new AppError(`Tier '${tier}' is not on the public price list; it is sold through the app only.`, 403, 'TIER_NOT_LISTED');
      }

      const sub = await subscriptionService.getSubscription(appId, userId);
      if (!hasLiveProviderSubscription(sub) || !sub.providerSubscriptionId) {
        throw new AppError('There is no running subscription to change; the plan is bought with a checkout.', 409, 'NOT_SUBSCRIBED');
      }
      const plan = planTierChange(sub, row, interval, {});
      if (plan.kind === 'priceless') {
        throw new AppError(`Tier '${tier}' has no price: moving onto it is a cancellation.`, 409, 'PRICELESS_TIER');
      }
      const currentCycle = sub.billingCycle === 'yearly' || sub.billingCycle === 'annual' ? 'yearly' : 'monthly';
      if (sub.tier === tier && plan.billingCycle === currentCycle) {
        throw new AppError(`The customer is on '${tier}' ${currentCycle} already.`, 409, 'ALREADY_ON_PLAN');
      }

      await customerSettings.rememberLocale(appId, userId, locale);
      const order = await orders.createChange({
        appId,
        userId,
        tier,
        billingCycle: plan.billingCycle,
        previousTier: sub.tier,
        previousCycle: sub.billingCycle ?? null,
        subscriptionId: sub.providerSubscriptionId,
        priceId: plan.priceId,
        locale,
        termsUrl: await resolveAppTermsUrl(appId),
        doneUrl: `${planPageUrl(portalUrl, appId)}?changed=1`,
      }, billingProvider);
      return reply.status(201).send({ data: { ...order, interval: plan.billingCycle } });
    },
  );

  // POST /api/v1/:appId/users/:userId/billing-portal
  //
  // A session at the provider's portal for one of the app's users — the
  // payment method, the invoices, the invoice address, cancellation. The
  // caller may say where the portal returns to, but only on an origin the app
  // declared or on the stack's own: the hosted plan page uses exactly this
  // route, with the platform key, to send the customer back to itself.
  fastify.post<{ Params: { appId: string; userId: string }; Body: unknown }>(
    '/api/v1/:appId/users/:userId/billing-portal',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;

      const parsed = tierPortalSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const subscription = await subscriptionService.getSubscription(appId, userId);
      if (!subscription.providerCustomerId) {
        // Not an error worth raising: a user who has never paid simply has no
        // portal. The app shows its plans instead.
        return reply.send({ data: { portal_url: null } });
      }

      const returnUrl = parsed.data.return_url
        ? assertReturnUrlAllowed(parsed.data.return_url, await resolveAppAllowedOrigins(appId))
        : await resolveAppReturnUrl(appId);

      const portalUrl = await billingProvider.getCustomerPortalUrl(
        subscription.providerCustomerId,
        returnUrl,
      );
      return reply.send({ data: { portal_url: portalUrl } });
    },
  );
}
