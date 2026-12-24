import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { AppError, ValidationError, NotFoundError } from '@saas-stack/shared';
import type { BillingProvider } from '@saas-stack/shared';
import type { SubscriptionService } from '../services/subscription-service.js';
import type { CustomerSettingsService } from '../services/customer-settings.js';
import type { CheckoutOrderService } from '../services/checkout-orders.js';
import { sanitizeCheckoutMetadata, resolveGrantedCredits, type CreditPackResolver } from './checkout-utils.js';
import { isListedTier, tierForPrice } from '../services/tier-pricing.js';
import { pageUrl } from './return-url.js';
import { AlreadySubscribedError, changeUrl, hasLiveProviderSubscription, planPageUrl } from '../services/purchase-guard.js';
import type { EntitlementService } from '../services/entitlement-service.js';
import { storeDisplayName } from '../services/store-links.js';

type BillingRows = (appId: string) => Promise<Array<{ configKey: string; configData: unknown; providerPriceIds: unknown }>>;

/**
 * What a checkout of `type: subscription` is buying, checked before the
 * provider is asked.
 *
 * - exactly one price, and it is a RECURRING price of one of this app's tiers:
 *   a price id from another app on the same provider account used to be
 *   accepted, and the webhook, finding no tier for its product, fell back to
 *   `pro`;
 * - from a browser, a LISTED tier: an unlisted one is sold through the
 *   app-key checkout only (`403 TIER_NOT_LISTED`);
 * - no live paid subscription already: a customer who pays changes the plan
 *   on the plan page (`409 already_subscribed`, purchase-guard.ts).
 */
export async function resolveSubscriptionPurchase(opts: {
  appId: string;
  userId: string;
  items: Array<{ price_id: string }>;
  browser: boolean;
  getBillingConfigRows: BillingRows;
  subscriptionService: SubscriptionService;
  portalUrl?: string;
  /** The stack's order step for this app, when it has one (checkout-orders.ts `orderStepUrl`). */
  orderStepUrl?: string | null;
  entitlements?: EntitlementService;
}): Promise<{ tier: string; cycle: 'monthly' | 'yearly' }> {
  const { appId, userId, items, browser } = opts;
  if (items.length !== 1) {
    throw new ValidationError('A subscription checkout carries exactly one tier price');
  }
  const match = tierForPrice(await opts.getBillingConfigRows(appId), items[0].price_id);
  if (!match || match.interval === 'once') {
    throw new ValidationError(`Price '${items[0].price_id}' is not a subscription price of any tier of '${appId}'`);
  }
  if (browser && !isListedTier(match.row.configData)) {
    throw new AppError(
      `Tier '${match.row.configKey}' is not on the public price list; it is sold through the app only.`,
      403,
      'TIER_NOT_LISTED',
    );
  }
  const existing = await opts.subscriptionService.getSubscription(appId, userId);
  if (hasLiveProviderSubscription(existing)) {
    throw new AlreadySubscribedError({
      manageUrl: changeUrl(opts.orderStepUrl, opts.portalUrl, appId, { tier: match.row.configKey, cycle: match.interval }),
      tier: existing.tier,
      source: 'stripe',
    });
  }
  if (opts.entitlements) {
    await assertNoStoreSubscription(opts.entitlements, appId, userId);
    // A tier (or a higher one) already bought for good needs no subscription.
    await assertNotEntitled(opts.entitlements, appId, userId, match.row.configKey, opts.portalUrl);
  }
  return { tier: match.row.configKey, cycle: match.interval };
}

/**
 * Order S18: a live App Store or Google Play subscription and a Stripe
 * checkout exclude each other — the customer would pay twice, through two
 * stores that know nothing of each other. The answer names the store's page.
 */
export async function assertNoStoreSubscription(entitlements: EntitlementService, appId: string, userId: string): Promise<void> {
  const store = (await entitlements.liveGrants(appId, userId)).find((g) => g.kind === 'subscription' && (g.source === 'apple' || g.source === 'google'));
  if (store) {
    const view = await entitlements.get(appId, userId);
    const source = view.sources.find((s) => s.source === store.source);
    throw new AlreadySubscribedError({
      manageUrl: source?.manageUrl ?? undefined,
      tier: store.tier,
      source: store.source,
      storeName: storeDisplayName(store.source),
    });
  }
}

/** The refusal of a one-time purchase that would buy nothing new. */
export class AlreadyEntitledError extends AppError {
  constructor(details: { tier: string; manageUrl?: string }) {
    super(
      `This customer has already unlocked ${details.tier} for good; buying it again would buy nothing.`,
      409,
      'already_entitled',
      details,
    );
  }
}

/**
 * What a ONE-TIME purchase of a tier is buying (order S10): exactly one
 * price, the tier's `once` price; from a browser, a listed tier; and not a
 * tier the customer already holds for good (or a higher one). A running
 * subscription is no reason to refuse: buying the tier once ENDS it, and the
 * unused rest of its last invoice goes back to the card (order S23).
 */
export async function resolveOneTimePurchase(opts: {
  appId: string;
  userId: string;
  items: Array<{ price_id: string }>;
  browser: boolean;
  getBillingConfigRows: BillingRows;
  entitlements?: EntitlementService;
  portalUrl?: string;
}): Promise<{ tier: string }> {
  const { appId, userId, items, browser } = opts;
  if (items.length !== 1) throw new ValidationError('A one-time purchase carries exactly one tier price');
  const match = tierForPrice(await opts.getBillingConfigRows(appId), items[0].price_id);
  if (!match || match.interval !== 'once') {
    throw new ValidationError(`Price '${items[0].price_id}' is not a one-time price of any tier of '${appId}'`);
  }
  if (browser && !isListedTier(match.row.configData)) {
    throw new AppError(`Tier '${match.row.configKey}' is not on the public price list; it is sold through the app only.`, 403, 'TIER_NOT_LISTED');
  }
  if (opts.entitlements) await assertNotEntitled(opts.entitlements, appId, userId, match.row.configKey, opts.portalUrl);
  return { tier: match.row.configKey };
}

export async function assertNotEntitled(entitlements: EntitlementService, appId: string, userId: string, tier: string, portalUrl?: string): Promise<void> {
  const target = await entitlements.rankOf(appId, tier);
  const lifetimes = (await entitlements.liveGrants(appId, userId)).filter((g) => g.kind === 'lifetime');
  for (const grant of lifetimes) {
    if (grant.tier === tier || (await entitlements.rankOf(appId, grant.tier)) >= target) {
      throw new AlreadyEntitledError({ tier: grant.tier, manageUrl: planPageUrl(portalUrl, appId) });
    }
  }
}

interface CheckoutRouteOptions {
  billingProvider: BillingProvider;
  subscriptionService: SubscriptionService;
  appUserAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  resolveCreditPackByPrice: CreditPackResolver;
  resolveAppReturnUrl: (appId: string) => Promise<string | undefined>;
  /** The document the checkout's terms consent links to, per app. */
  resolveAppTermsUrl: (appId: string) => Promise<string | undefined>;
  getBillingConfigRows: BillingRows;
  customerSettings: CustomerSettingsService;
  portalUrl?: string;
  orders: CheckoutOrderService;
  entitlements: EntitlementService;
}

/**
 * A BCP 47 tag as a browser reports it. Validated here so the provider never
 * sees junk; the adapter maps it to what the hosted page can render.
 */
export const checkoutLocaleSchema = z
  .string()
  .regex(/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/, 'locale must be a BCP 47 tag such as de or en-GB')
  .max(35)
  .optional();

const checkoutSchema = z.object({
  type: z.enum(['subscription', 'credits', 'one_time']),
  items: z.array(
    z.object({
      price_id: z.string().min(1),
      quantity: z.number().int().positive().default(1),
    }),
  ).min(1),
  // Accepted and ignored, so callers that still send it keep working: the
  // provider customer is always the caller's own (see the route).
  customer_id: z.string().optional(),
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

export async function checkoutRoutes(
  fastify: FastifyInstance,
  options: CheckoutRouteOptions,
): Promise<void> {
  const {
    billingProvider,
    subscriptionService,
    appUserAuth,
    resolveCreditPackByPrice,
    resolveAppReturnUrl,
    resolveAppTermsUrl,
    getBillingConfigRows,
    customerSettings,
    portalUrl,
    orders,
    entitlements,
  } = options;

  // POST /api/v1/:appId/checkout
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/api/v1/:appId/checkout',
    { preHandler: appUserAuth },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const parsed = checkoutSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const { type, items, customer_email, success_url, cancel_url, locale, metadata } = parsed.data;

      // Build custom_data. Reserved keys are stripped from client metadata and
      // set server-side so the client cannot influence fulfillment.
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

      // The app is calling (its key plus the user's token), so an unlisted
      // tier may be sold here; everything else is checked as in the browser.
      let purchase: { tier: string; cycle?: 'monthly' | 'yearly' } | undefined;
      if (type === 'subscription') {
        purchase = await resolveSubscriptionPurchase({
          appId, userId, items, browser: false, getBillingConfigRows, subscriptionService, portalUrl, entitlements,
          orderStepUrl: orders.orderStepUrl(appId, billingProvider),
        });
        customData.tier_key = purchase.tier;
        customData.billing_cycle = purchase.cycle!;
      } else if (type === 'one_time') {
        purchase = await resolveOneTimePurchase({ appId, userId, items, browser: false, getBillingConfigRows, entitlements, portalUrl });
        customData.tier_key = purchase.tier;
      }
      if (locale) customData.locale = locale;
      await customerSettings.rememberLocale(appId, userId, locale);
      const termsUrl = await resolveAppTermsUrl(appId);

      // The provider customer is the CALLER's own, looked up from the user the
      // token names, as on the browser checkout and the billing portal. A
      // `customer_id` from the body would have let an app (or anyone holding
      // its key) start a checkout against another person's customer: their
      // saved card offered, their name and invoices shown, the charge on
      // their account. A caller with no customer gets a new one, prefilled
      // with `customer_email`.
      const existing = await subscriptionService.getSubscription(appId, userId);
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

      const checkoutResult = await orders.wrap({
        appId, userId,
        kind: type === 'subscription' ? 'subscription' : type === 'credits' ? 'credits' : 'one_time',
        tier: purchase?.tier, billingCycle: purchase?.cycle, priceId: items[0]?.price_id,
        locale, termsUrl, cancelUrl: cancel_url,
      }, session);

      return reply.status(201).send({ data: checkoutResult });
    },
  );

  // POST /api/v1/:appId/billing-portal
  //
  // The provider customer is the CALLER's own, always, looked up from the
  // user the token names. The body carries nothing: a `customer_id` a caller
  // could choose would be a way to open a portal session against somebody
  // else's billing account, because a Stripe customer belongs to the account,
  // not to an app.
  fastify.post<{ Params: { appId: string } }>(
    '/api/v1/:appId/billing-portal',
    { preHandler: appUserAuth },
    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const returnUrl = await resolveAppReturnUrl(appId);

      const subscription = await subscriptionService.getSubscription(appId, userId);
      if (!subscription.providerCustomerId) {
        throw new NotFoundError('Customer', `${appId}/${userId}`);
      }

      const portalUrl = await billingProvider.getCustomerPortalUrl(
        subscription.providerCustomerId,
        returnUrl,
      );
      return reply.send({ data: { portal_url: portalUrl } });
    },
  );
}
