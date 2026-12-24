import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { eq, and, desc, sql } from 'drizzle-orm';
import { billingConfig, financialTransactions } from '@saas-stack/db';
import { AppError, ValidationError } from '@saas-stack/shared';
import type { PaygateDb } from '@saas-stack/db';
import type { BillingProvider } from '@saas-stack/shared';
import type { SubscriptionService } from '../services/subscription-service.js';
import type { CreditService } from '../services/credit-service.js';
import { sanitizeCheckoutMetadata, resolveGrantedCredits, type CreditPackResolver } from './checkout-utils.js';
import { checkoutLocaleSchema, resolveOneTimePurchase, resolveSubscriptionPurchase } from './checkout.js';
import type { EntitlementService } from '../services/entitlement-service.js';
import type { LicenseService } from '../services/license-service.js';
import { quoteOneTimeSwitch } from '../services/one-time-switch.js';
import { assertReturnUrlAllowed, pageUrl } from './return-url.js';
import type { CustomerSettingsService } from '../services/customer-settings.js';
import type { CheckoutOrderService } from '../services/checkout-orders.js';
import { isListedTier } from '../services/tier-pricing.js';

interface PublicRouteOptions {
  db: PaygateDb;
  subscriptionService: SubscriptionService;
  creditService: CreditService;
  billingProvider: BillingProvider;
  publicAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  resolveCreditPackByPrice: CreditPackResolver;
  /**
   * Where the provider's billing portal sends the customer back to when the
   * caller names nowhere. Derived per app in index.ts so one tenant's customer
   * never lands on another tenant's site.
   */
  resolveAppReturnUrl: (appId: string) => Promise<string | undefined>;
  /**
   * The origins a caller MAY name as `return_url`: the app's own, and the
   * stack's. A return URL a caller could choose freely is an open redirect
   * wearing a billing costume — see `return-url.ts`.
   */
  resolveAppAllowedOrigins: (appId: string) => Promise<string[]>;
  /** The document the checkout's terms consent links to, per app. */
  resolveAppTermsUrl: (appId: string) => Promise<string | undefined>;
  getBillingConfigRows: (appId: string) => Promise<Array<{ configKey: string; configData: unknown; providerPriceIds: unknown }>>;
  /**
   * Which provider the stack is on (`stripe`, `paddle`). Published with the
   * billing config so an embedding page can default its checkout provider
   * from the stack instead of hardcoding one that may not be the stack's.
   */
  providerName: string;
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

const checkoutSchema = z.object({
  // one_time: a tier bought once (order S10), by its `once` price.
  type: z.enum(['subscription', 'credits', 'one_time']),
  items: z.array(
    z.object({
      price_id: z.string().min(1),
      quantity: z.number().int().positive().default(1),
    }),
  ).min(1),
  customer_email: z.string().email().optional(),
  success_url: pageUrl,
  cancel_url: pageUrl.optional(),
  locale: checkoutLocaleSchema,
  metadata: z.record(z.string(), z.string()).optional(),
  credits: z.array(z.object({
    id: z.string().min(1),
    amount: z.number().int().min(1),
  })).optional(),
});

const cancelSchema = z.object({
  effective: z.enum(['immediately', 'end_of_period']).default('end_of_period'),
});

/**
 * The same plan swap as in `routes/subscriptions.ts`, minus `proration`: how
 * the difference is settled is what the change costs, and the caller here is
 * the customer. A change from the browser is always prorated and settled at
 * once; an app's backend may choose otherwise with its key.
 */
const changeSchema = z.object({
  tier: z.string().min(1),
  billing_cycle: z.enum(['monthly', 'yearly']),
});

const paginationSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  per_page: z.coerce.number().int().positive().max(100).default(20),
});

const billingPortalSchema = z.object({
  return_url: z.string().url().optional(),
});

export async function publicRoutes(
  fastify: FastifyInstance,
  options: PublicRouteOptions,
): Promise<void> {
  const {
    db, subscriptionService, creditService, billingProvider, publicAuth,
    resolveCreditPackByPrice, getBillingConfigRows, resolveAppReturnUrl,
    resolveAppAllowedOrigins, resolveAppTermsUrl, providerName, customerSettings, portalUrl, orders,
    entitlements, licences,
  } = options;

  // ── Public (no auth) ──────────────────────────────────────────────────

  // GET /public/v1/:appId/billing/config
  fastify.get<{ Params: { appId: string } }>(
    '/public/v1/:appId/billing/config',
    async (request, reply) => {
      const { appId } = request.params;

      const configs = await db
        .select()
        .from(billingConfig)
        .where(eq(billingConfig.appId, appId));

      // An unlisted tier is not on the public price list and never reaches a
      // widget; a customer on one sees its name through the entitlement.
      const items = configs.filter((row) => row.configType !== 'tier' || isListedTier(row.configData)).map((row) => ({
        config_type: row.configType,
        config_key: row.configKey,
        display_name: row.displayName,
        billing_name: row.billingName,
        config_data: row.configData,
        provider_price_ids: row.providerPriceIds,
        active: row.active,
      }));

      // The provider's NAME, not a credential: it is already visible in
      // every checkout URL the stack hands a browser. `orderUrl` is where the
      // widget's buy and change buttons go when the stack has an order step.
      const orderUrl = orders.orderStepUrl(appId, billingProvider);
      return reply.send({ data: items, provider: providerName, ...(orderUrl ? { orderUrl } : {}) });
    },
  );

  // ── Authenticated (JWT only) ──────────────────────────────────────────

  // Helper preHandler chain: publicAuth + ensureSubscription
  const authAndEnsureSub = [
    publicAuth,
    async (request: FastifyRequest) => {
      const appId = (request.params as { appId?: string })?.appId;
      const userId = request.userId;
      if (appId && userId) {
        await subscriptionService.ensureSubscription(appId, userId, creditService);
      }
    },
  ];

  // GET /public/v1/:appId/entitlement — everything this customer has
  // unlocked, from every source (order S8). What the plan page renders a
  // lifetime purchase, a store subscription and an unlisted tier from.
  fastify.get<{ Params: { appId: string } }>(
    '/public/v1/:appId/entitlement',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      return reply.send({ data: await entitlements.get(request.params.appId, request.userId!) });
    },
  );

  // GET /public/v1/:appId/one-time-quote — what buying a tier once would do
  // to what runs now (order S23): a Stripe subscription ends and this much of
  // it goes back to the card; a store subscription keeps running. Shown
  // BEFORE the customer confirms. Read-only.
  fastify.get<{ Params: { appId: string } }>(
    '/public/v1/:appId/one-time-quote',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      return reply.send({
        data: await quoteOneTimeSwitch({ subscriptionService, entitlements, billingProvider, licences }, request.params.appId, request.userId!),
      });
    },
  );

  // GET /public/v1/:appId/subscription
  fastify.get<{ Params: { appId: string } }>(
    '/public/v1/:appId/subscription',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;
      const subscription = await subscriptionService.getSubscription(appId, userId);
      return reply.send({ data: subscription });
    },
  );

  // GET /public/v1/:appId/credits
  fastify.get<{ Params: { appId: string } }>(
    '/public/v1/:appId/credits',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;
      const balance = await creditService.getBalance(appId, userId);
      return reply.send({ data: balance });
    },
  );

  // POST /public/v1/:appId/checkout
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/public/v1/:appId/checkout',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const parsed = checkoutSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const { type, items, customer_email, success_url, cancel_url, locale, metadata } = parsed.data;

      const origins = await resolveAppAllowedOrigins(appId);
      assertReturnUrlAllowed(success_url, origins, 'success_url');
      if (cancel_url) assertReturnUrlAllowed(cancel_url, origins, 'cancel_url');

      // Reserved keys are stripped from client metadata and set server-side.
      const customData: Record<string, string> = {
        ...sanitizeCheckoutMetadata(metadata),
        app_id: appId,
        user_id: userId,
        checkout_type: type,
      };

      // Credit purchases: derive granted amounts server-side from the configured
      // credit pack for each purchased price — the client's `credits` are ignored.
      if (type === 'credits') {
        const grantedCredits = await resolveGrantedCredits(appId, items, resolveCreditPackByPrice);
        customData.credits = JSON.stringify(grantedCredits);
      }

      // A subscription is bought by naming one of THIS app's tier prices, and
      // only a listed one: a browser may not sell itself the unlisted tier an
      // app hands out with its own codes, nor a price of another app on the
      // same provider account (whose product the webhook would not recognise).
      // A customer who already pays is sent to change the plan instead.
      let purchase: { tier: string; cycle?: 'monthly' | 'yearly' } | undefined;
      if (type === 'one_time') {
        purchase = await resolveOneTimePurchase({ appId, userId, items, browser: true, getBillingConfigRows, entitlements, portalUrl });
        customData.tier_key = purchase.tier;
      }
      if (type === 'subscription') {
        purchase = await resolveSubscriptionPurchase({
          entitlements,
          appId, userId, items, browser: true,
          getBillingConfigRows, subscriptionService, portalUrl,
          orderStepUrl: orders.orderStepUrl(appId, billingProvider),
        });
        customData.tier_key = purchase.tier;
        customData.billing_cycle = purchase.cycle!;
      }
      if (locale) customData.locale = locale;
      await customerSettings.rememberLocale(appId, userId, locale);

      // Reuse the provider customer this user already has. Passing `undefined`
      // makes Stripe mint a NEW customer for every checkout, so one person who
      // buys twice becomes two customers carrying the same email, with no
      // shared payment methods, no shared invoice history, and nothing tying
      // the second purchase to the first. The provider ignores `customerEmail`
      // when a customer id is given, which is the correct precedence: the
      // stored id is server-derived, the email is a client prefill hint.
      const existing = await subscriptionService.getSubscription(appId, userId);

      const termsUrl = await resolveAppTermsUrl(appId);
      const session = await billingProvider.createCheckoutSession({
        customerId: existing.providerCustomerId ?? undefined,
        customerEmail: customer_email,
        items: items.map((item) => ({
          priceId: item.price_id,
          quantity: item.quantity,
        })),
        successUrl: success_url,
        cancelUrl: cancel_url,
        locale,
        termsUrl,
        metadata: customData,
      });

      // The stack's order page, with the button that names the obligation to
      // pay, in front of the provider's page (checkout-orders.ts).
      const checkoutResult = await orders.wrap({
        appId, userId,
        kind: type === 'subscription' ? 'subscription' : type === 'one_time' ? 'one_time' : 'credits',
        tier: purchase?.tier, billingCycle: purchase?.cycle, priceId: items[0]?.price_id,
        locale, termsUrl, cancelUrl: cancel_url,
      }, session);

      return reply.status(201).send({ data: checkoutResult });
    },
  );

  // POST /public/v1/:appId/subscription/cancel
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/public/v1/:appId/subscription/cancel',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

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

  // POST /public/v1/:appId/subscription/change
  //
  // The swap a customer on a paid plan actually wants. Without it the only
  // route a browser can reach is `/checkout`, which starts a SECOND
  // subscription beside the first and bills both forever; the correct
  // operation — updating the existing provider subscription in place, with
  // proration — existed only behind `appUserAuth`, which needs an API key and
  // is therefore unreachable from a browser by construction.
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/public/v1/:appId/subscription/change',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const parsed = changeSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const configRows = await getBillingConfigRows(appId);

      // An unlisted tier is sold through the app only; the plan page offers
      // no change onto it, and neither does this route (a customer already
      // ON one may still move off it).
      const target = configRows.find((r) => r.configKey === parsed.data.tier);
      if (target && !isListedTier(target.configData)) {
        throw new AppError(
          `Tier '${parsed.data.tier}' is not on the public price list; it is sold through the app only.`,
          403,
          'TIER_NOT_LISTED',
        );
      }

      const subscription = await subscriptionService.change(
        appId,
        userId,
        parsed.data.tier,
        parsed.data.billing_cycle,
        'prorated_immediately',
        billingProvider,
        configRows,
      );
      return reply.send({ data: subscription });
    },
  );

  // POST /public/v1/:appId/subscription/pause
  fastify.post<{ Params: { appId: string } }>(
    '/public/v1/:appId/subscription/pause',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const subscription = await subscriptionService.pause(appId, userId, billingProvider);
      return reply.send({ data: subscription });
    },
  );

  // POST /public/v1/:appId/subscription/resume
  fastify.post<{ Params: { appId: string } }>(
    '/public/v1/:appId/subscription/resume',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const subscription = await subscriptionService.resume(appId, userId, billingProvider);
      return reply.send({ data: subscription });
    },
  );

  // POST /public/v1/:appId/subscription/revert-cancel
  fastify.post<{ Params: { appId: string } }>(
    '/public/v1/:appId/subscription/revert-cancel',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const subscription = await subscriptionService.revertCancel(
        appId,
        userId,
        billingProvider,
      );
      return reply.send({ data: subscription });
    },
  );

  // POST /public/v1/:appId/billing-portal
  //
  // The payment method. Until now the ONLY way to reach the provider's own
  // billing portal was `/api/v1/:appId/billing-portal` (an app API key, so
  // unreachable from a browser) or the admin route (the platform key). A page
  // that lets a customer change their plan but not the card the plan is
  // charged to is a page they will have to leave, so this is the same
  // operation with the same auth as everything else here: the user's token.
  //
  // The provider customer is looked up from the caller's OWN subscription — a
  // `customer_id` accepted from the client would let anyone open a portal
  // session against somebody else's billing account. The body's one optional
  // field is `return_url`, and it is accepted only on an origin the app
  // declared or the stack's own; anything else is a 400, because a return URL
  // a caller could choose freely is an open redirect. Omitted, the customer
  // returns to the app's own origin.
  //
  // A user who has never paid has no portal. That is `portal_url: null` and a
  // 200, not a 404: "not a customer yet" is a state to render, not an error.
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/public/v1/:appId/billing-portal',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const parsed = billingPortalSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const subscription = await subscriptionService.getSubscription(appId, userId);
      if (!subscription.providerCustomerId) {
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

  // GET /public/v1/:appId/credits/history
  fastify.get<{ Params: { appId: string }; Querystring: Record<string, string> }>(
    '/public/v1/:appId/credits/history',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const parsed = paginationSchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters', { issues: parsed.error.issues });
      }

      const result = await creditService.getHistory(appId, userId, {
        page: parsed.data.page,
        perPage: parsed.data.per_page,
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

  // GET /public/v1/:appId/invoices
  fastify.get<{ Params: { appId: string }; Querystring: Record<string, string> }>(
    '/public/v1/:appId/invoices',
    { preHandler: authAndEnsureSub },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const parsed = paginationSchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters', { issues: parsed.error.issues });
      }

      const { page, per_page } = parsed.data;
      const offset = (page - 1) * per_page;

      const conditions = [
        eq(financialTransactions.appId, appId),
        eq(financialTransactions.userId, userId),
      ];
      const whereClause = and(...conditions);

      const [items, countResult] = await Promise.all([
        db
          .select()
          .from(financialTransactions)
          .where(whereClause)
          .orderBy(desc(financialTransactions.createdAt))
          .limit(per_page)
          .offset(offset),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(financialTransactions)
          .where(whereClause),
      ]);

      const total = countResult[0]?.count ?? 0;

      const data = items.map((row) => ({
        id: row.id,
        type: row.type,
        description: row.description,
        amount: {
          value: row.amountValue,
          currency: row.amountCurrency,
        },
        credits_affected: row.creditsAffected,
        status: row.status,
        provider_reference: row.providerReference,
        created_at: row.createdAt.toISOString(),
      }));

      return reply.send({
        data,
        pagination: {
          page,
          perPage: per_page,
          total,
          totalPages: Math.ceil(total / per_page),
        },
      });
    },
  );

  // GET /public/v1/:appId/invoices/:invoiceId/pdf
  fastify.get<{ Params: { appId: string; invoiceId: string } }>(
    '/public/v1/:appId/invoices/:invoiceId/pdf',
    { preHandler: [publicAuth] },
    async (request, reply) => {
      const { appId, invoiceId } = request.params;
      const userId = request.userId!;

      // Look up the financial transaction and verify ownership
      const rows = await db
        .select({
          providerReference: financialTransactions.providerReference,
          userId: financialTransactions.userId,
        })
        .from(financialTransactions)
        .where(
          and(
            eq(financialTransactions.id, invoiceId),
            eq(financialTransactions.appId, appId),
            eq(financialTransactions.userId, userId),
          ),
        )
        .limit(1);

      if (rows.length === 0 || !rows[0].providerReference) {
        return reply.status(404).send({ error: 'Invoice not found' });
      }

      const invoiceUrl = await billingProvider.getTransactionInvoiceUrl(rows[0].providerReference);
      return reply.send({ data: { url: invoiceUrl } });
    },
  );
}
