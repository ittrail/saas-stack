import crypto from 'node:crypto';
import type {
  BillingProvider,
  CreateProductInput,
  UpdateProductInput,
  ProductResult,
  CreatePriceInput,
  UpdatePriceInput,
  PriceResult,
  CheckoutInput,
  CheckoutResult,
  SubscriptionResult,
  CreateCustomerInput,
  UpdateCustomerInput,
  CustomerResult,
  WebhookEvent,
  WebhookEventType,
  NormalizedSubscriptionData,
  NormalizedPaymentData,
  ProrationMode,
  UpdateSubscriptionOptions,
  SubscriptionChangePreview,
} from '@saas-stack/shared';
import { ProviderError } from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';
import type { OrgInput, ProviderInvoice } from '../../services/org-invoices.js';
import { unusedRefundAmount } from '../../services/one-time-switch.js';
import { apiPath } from '../api-path.js';
import {
  BUILTIN_TERMS_ACCEPTANCE,
  BUILTIN_WITHDRAWAL_WAIVER,
  legalTextLanguage,
  type CheckoutLegalTexts,
  type LegalTextView,
} from '../../services/checkout-legal-texts.js';

export { legalTextLanguage };

interface StripeAdapterConfig {
  secretKey: string;
  webhookSecret: string;
  /** Collect the account's Terms-of-Service consent on every checkout. Default true. */
  checkoutTosConsent?: boolean;
  /** Stripe Tax on every checkout. Default false; needs a tax registration. */
  automaticTax?: boolean;
  /** Show the promotion-code field on the hosted page. Default false. */
  allowPromotionCodes?: boolean;
  /** Whether a declared amount includes tax. Default inclusive. */
  taxBehavior?: 'inclusive' | 'exclusive';
  /** The seller as it appears on an invoice footer. */
  legalName?: string;
  vatId?: string;
  /** The terms the consent links to when a checkout names none of its own. */
  termsUrl?: string;
  /**
   * The operator's own wording for the withdrawal notice and the terms line,
   * per kind and language, from LEGAL_DIR (order S7). Absent: the built-in.
   */
  legalTexts?: CheckoutLegalTexts;
  /**
   * The card-statement suffix an app declared (`billing.statementDescriptorSuffix`),
   * for its one-time checkouts. Its subscriptions carry it on their products.
   */
  statementDescriptorSuffixOf?: (appId: string) => Promise<string | undefined>;
}

/**
 * The Stripe API version this adapter is written against. Bump it only
 * together with a read of Stripe's changelog for moved or removed fields.
 */
const STRIPE_API_VERSION = '2025-03-31.basil';

/**
 * The locales Stripe Checkout can render. Anything else is sent as `auto`,
 * which lets Stripe pick from the browser — never an unsupported tag, which
 * Stripe answers with a 400 and no checkout at all.
 */
const STRIPE_CHECKOUT_LOCALES = new Set([
  'auto', 'bg', 'cs', 'da', 'de', 'el', 'en', 'en-GB', 'es', 'es-419', 'et', 'fi', 'fil', 'fr',
  'fr-CA', 'hr', 'hu', 'id', 'it', 'ja', 'ko', 'lt', 'lv', 'ms', 'mt', 'nb', 'nl', 'pl', 'pt',
  'pt-BR', 'ro', 'ru', 'sk', 'sl', 'sv', 'th', 'tr', 'vi', 'zh', 'zh-HK', 'zh-TW',
]);

/**
 * The language Stripe writes a customer's receipts and invoices in, from a
 * checkout tag. Stripe's own Checkout locales are the safe set; `auto` is not
 * a language, so nothing is set for it.
 */
export function stripeDocumentLocale(tag: string): string | undefined {
  const locale = stripeCheckoutLocale(tag);
  return locale && locale !== 'auto' ? locale : undefined;
}

/** The Stripe locale for a BCP 47 tag: exact, then the language alone, else auto. */
export function stripeCheckoutLocale(tag: string | undefined): string | undefined {
  if (!tag) return undefined;
  const parts = tag.trim().split(/[-_]/);
  const language = parts[0].toLowerCase();
  const region = parts[1]?.toUpperCase();
  const exact = region ? `${language}-${region}` : language;
  if (STRIPE_CHECKOUT_LOCALES.has(exact)) return exact;
  if (STRIPE_CHECKOUT_LOCALES.has(language)) return language;
  return 'auto';
}

/**
 * THE WORDS A CUSTOMER IN THE EU HAS TO READ BEFORE THEY PAY.
 *
 * Under the Consumer Rights Directive a consumer may withdraw from a distance
 * contract within 14 days, and what happens to that right when the service
 * starts at once has to be said on the page where the money changes hands, in
 * a language the customer reads. Stripe puts it above the Pay button. The
 * stack ships a wording in English, German, French and Spanish
 * (`checkout-legal-texts.ts`); the operator's reviewed wording from LEGAL_DIR
 * replaces it per kind and language. Every other language gets English rather
 * than nothing: a message the customer cannot read is a message they did not
 * agree to, but no message at all is worse.
 */
export function withdrawalWaiver(mode: 'subscription' | 'payment', tag: string | undefined): string {
  return BUILTIN_WITHDRAWAL_WAIVER[mode][legalTextLanguage(tag)];
}

export function termsAcceptanceText(url: string, tag: string | undefined): string {
  return BUILTIN_TERMS_ACCEPTANCE[legalTextLanguage(tag)].split('{url}').join(url);
}

/** Member states, for whose customers Stripe records an `eu_vat` id. */
const ORG_EU = new Set(['AT','BE','BG','CY','CZ','DE','DK','EE','ES','FI','FR','GR','HR','HU','IE','IT','LT','LU','LV','MT','NL','PL','PT','RO','SE','SI','SK']);

/** Stripe issues EUR transfer accounts in these countries only; any of them takes a SEPA transfer. */
const BANK_TRANSFER_COUNTRIES = new Set(['BE', 'DE', 'ES', 'FR', 'IE', 'NL']);
function bankTransferCountry(buyerCountry: string): string {
  const c = buyerCountry.toUpperCase();
  return BANK_TRANSFER_COUNTRIES.has(c) ? c : 'DE';
}

/**
 * The stack's three proration names in Stripe's vocabulary. `always_invoice`
 * charges (or credits) the prorated difference now; `create_prorations` puts
 * it on the next invoice; `none` forgets it.
 */
const STRIPE_PRORATION: Record<ProrationMode, 'always_invoice' | 'create_prorations' | 'none'> = {
  prorated_immediately: 'always_invoice',
  at_next_billing: 'create_prorations',
  none: 'none',
};

export class StripeAdapter implements BillingProvider {
  private readonly secretKey: string;
  private readonly webhookSecret: string;
  private readonly checkoutTosConsent: boolean;
  private readonly automaticTax: boolean;
  private readonly allowPromotionCodes: boolean;
  private readonly taxBehavior: 'inclusive' | 'exclusive';
  private readonly invoiceFooter: string;
  private readonly termsUrl: string | undefined;
  private readonly legalTexts: CheckoutLegalTexts | undefined;
  private readonly statementDescriptorSuffixOf: ((appId: string) => Promise<string | undefined>) | undefined;
  /** The account's shortened descriptor, read once per process. */
  private descriptorPrefix: Promise<string | null> | undefined;
  private readonly logger: Logger;
  private readonly baseUrl = 'https://api.stripe.com/v1';
  /** Customers whose invoice footer this process has already confirmed. */
  private readonly footeredCustomers = new Set<string>();

  constructor(config: StripeAdapterConfig, logger: Logger) {
    this.secretKey = config.secretKey;
    this.webhookSecret = config.webhookSecret;
    this.checkoutTosConsent = config.checkoutTosConsent ?? true;
    this.automaticTax = config.automaticTax ?? false;
    this.allowPromotionCodes = config.allowPromotionCodes ?? false;
    this.taxBehavior = config.taxBehavior ?? 'inclusive';
    this.invoiceFooter = [
      config.legalName?.trim(),
      config.vatId?.trim() ? `VAT ID ${config.vatId.trim()}` : '',
    ].filter(Boolean).join(' · ');
    this.termsUrl = config.termsUrl?.trim() || undefined;
    this.legalTexts = config.legalTexts;
    this.statementDescriptorSuffixOf = config.statementDescriptorSuffixOf;
    this.logger = logger;
  }

  /** `idempotencyKey`: Stripe answers a repeated request with the first one's result instead of doing it again. */
  private async request<T>(method: string, path: string, body?: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this.secretKey}`,
      // PIN the API version. Unpinned, every account is served whatever
      // Stripe has made current, and a field that moves takes the adapter
      // with it: current_period_start/end left the subscription for its items
      // in 2025-03-31.basil, which made currentPeriodEnd null and stopped
      // licences being issued at all -- with a healthy-looking subscription
      // and no error. An upgrade is now a deliberate edit here, tested, not
      // something that happens to a running stack overnight.
      'Stripe-Version': STRIPE_API_VERSION,
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    };

    this.logger.debug({ method, path }, 'Stripe API request');

    const opts: RequestInit = { method, headers };

    if (body && (method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE')) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      opts.body = this.encodeForm(body);
    }

    const response = await fetch(url, opts);

    if (!response.ok) {
      const errorBody = await response.text();
      this.logger.error({ method, path, status: response.status, errorBody }, 'Stripe API error');
      // 402: the payment was refused. Stripe words the reason for the customer.
      if (response.status === 402) {
        throw new ProviderError('stripe', stripeErrorMessage(errorBody) ?? 'The payment was refused', 402);
      }
      throw new ProviderError('stripe', `API error ${response.status}: ${errorBody}`, response.status >= 500 ? 502 : 400);
    }

    return await response.json() as T;
  }

  private encodeForm(obj: Record<string, unknown>, prefix?: string): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}[${key}]` : key;
      if (value === null || value === undefined) continue;
      if (typeof value === 'object' && !Array.isArray(value)) {
        parts.push(this.encodeForm(value as Record<string, unknown>, fullKey));
      } else if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          if (typeof value[i] === 'object') {
            parts.push(this.encodeForm(value[i] as Record<string, unknown>, `${fullKey}[${i}]`));
          } else {
            parts.push(`${encodeURIComponent(`${fullKey}[${i}]`)}=${encodeURIComponent(String(value[i]))}`);
          }
        }
      } else {
        parts.push(`${encodeURIComponent(fullKey)}=${encodeURIComponent(String(value))}`);
      }
    }
    return parts.filter(Boolean).join('&');
  }

  // ---- Products ----

  async createProduct(product: CreateProductInput): Promise<ProductResult> {
    const body: Record<string, unknown> = {
      name: product.name,
    };
    if (product.description) body.description = product.description;
    if (product.metadata) body.metadata = product.metadata;
    if (product.statementDescriptor) body.statement_descriptor = product.statementDescriptor;

    const stripeProduct = await this.request<StripeProduct>('POST', '/products', body);
    return this.mapProduct(stripeProduct);
  }

  async updateProduct(productId: string, data: UpdateProductInput): Promise<ProductResult> {
    const body: Record<string, unknown> = {};
    if (data.name !== undefined) body.name = data.name;
    if (data.description !== undefined) body.description = data.description;
    if (data.metadata !== undefined) body.metadata = data.metadata;
    // An empty value unsets it on Stripe's side.
    if (data.statementDescriptor !== undefined) body.statement_descriptor = data.statementDescriptor ?? '';

    const stripeProduct = await this.request<StripeProduct>('POST', apiPath`/products/${productId}`, body);
    return this.mapProduct(stripeProduct);
  }

  async getProduct(productId: string): Promise<ProductResult> {
    const stripeProduct = await this.request<StripeProduct>('GET', apiPath`/products/${productId}`);
    return this.mapProduct(stripeProduct);
  }

  async listProducts(): Promise<ProductResult[]> {
    const result = await this.request<{ data: StripeProduct[] }>('GET', '/products?limit=100&active=true');
    return result.data.map((p) => this.mapProduct(p));
  }

  async archiveProduct(productId: string): Promise<void> {
    await this.request('POST', apiPath`/products/${productId}`, { active: 'false' });
  }

  // ---- Prices ----

  async createPrice(productId: string, price: CreatePriceInput): Promise<PriceResult> {
    const body: Record<string, unknown> = {
      product: productId,
      unit_amount: price.amount,
      currency: price.currency.toLowerCase(),
      // Whether `unit_amount` includes tax. Set at creation and immutable
      // afterwards — which is why it is set here, on every price, rather than
      // left `unspecified` for Stripe Tax to refuse later.
      tax_behavior: this.taxBehavior,
    };

    if (price.metadata) body.metadata = price.metadata;

    if (price.type === 'recurring' && price.billingPeriod) {
      body.recurring = {
        interval: price.billingPeriod === 'monthly' ? 'month' : 'year',
      };
    }

    const stripePrice = await this.request<StripePrice>('POST', '/prices', body);
    return this.mapPrice(stripePrice);
  }

  async updatePrice(priceId: string, data: UpdatePriceInput): Promise<PriceResult> {
    const body: Record<string, unknown> = {};
    if (data.metadata !== undefined) body.metadata = data.metadata;
    // Stripe prices are mostly immutable; only metadata/active can be updated
    const stripePrice = await this.request<StripePrice>('POST', apiPath`/prices/${priceId}`, body);
    return this.mapPrice(stripePrice);
  }

  async listPrices(productId: string): Promise<PriceResult[]> {
    const result = await this.request<{ data: StripePrice[] }>('GET', apiPath`/prices?product=${productId}&limit=100&active=true`);
    return result.data.map((p) => this.mapPrice(p));
  }

  async archivePrice(priceId: string): Promise<void> {
    await this.request('POST', apiPath`/prices/${priceId}`, { active: 'false' });
  }

  // ---- Checkout ----

  /**
   * The form the hosted checkout is created from, as one object so it can be
   * inspected by a test without a Stripe account. `createCheckoutSession`
   * sends exactly this, with the app's own wording resolved (order S24).
   */
  checkoutSessionBody(input: CheckoutInput, legal?: LegalTextView, descriptorSuffix?: string): Record<string, unknown> {
    // One-time payments (credit packs, a tier bought once) versus subscriptions.
    const mode: 'payment' | 'subscription' =
      input.metadata?.checkout_type === 'credits' || input.metadata?.checkout_type === 'one_time'
        ? 'payment'
        : 'subscription';

    const body: Record<string, unknown> = {
      success_url: input.successUrl,
      mode,
    };

    // Encode line items
    for (let i = 0; i < input.items.length; i++) {
      (body as Record<string, string>)[`line_items[${i}][price]`] = input.items[i].priceId;
      (body as Record<string, string>)[`line_items[${i}][quantity]`] = String(input.items[i].quantity ?? 1);
    }

    if (input.cancelUrl) body.cancel_url = input.cancelUrl;
    if (input.customerId) body.customer = input.customerId;
    if (input.customerEmail && !input.customerId) body.customer_email = input.customerEmail;
    if (input.metadata) body.metadata = input.metadata;

    // ── What a seller in the EU has to collect ──────────────────────────
    //
    // The billing address, because an invoice without one is not an invoice
    // and because it is what decides which VAT applies. The VAT id, because
    // a business customer in another member state is reverse-charged only if
    // it is on the invoice. Both are Stripe's own fields, validated by Stripe,
    // and saved on the customer Stripe creates.
    body.billing_address_collection = 'required';
    body.tax_id_collection = { enabled: 'true' };

    // A RETURNING customer: let the page write the address and name it
    // collects back onto the customer record, so the second invoice is as
    // correct as the first. Stripe accepts `customer_update` only together
    // with `customer` — for a new customer it saves both unasked.
    if (input.customerId) {
      body.customer_update = { address: 'auto', name: 'auto' };
    } else if (mode === 'payment') {
      // A one-time purchase creates no customer by default, and a VAT id and
      // an invoice both need one to be saved against.
      body.customer_creation = 'always';
    }

    if (this.automaticTax) body.automatic_tax = { enabled: 'true' };
    if (this.allowPromotionCodes) body.allow_promotion_codes = 'true';

    const locale = stripeCheckoutLocale(input.locale);
    if (locale) body.locale = locale;

    // The withdrawal waiver, above the Pay button, in the customer's language.
    const customText: Record<string, unknown> = {
      submit: {
        message: legal ? legal.waiver(mode, input.locale)
          : this.legalTexts ? this.legalTexts.waiver(mode, input.locale) : withdrawalWaiver(mode, input.locale),
      },
    };

    // The terms consent: a checkbox Stripe refuses to let the customer skip,
    // labelled with a link to the document they are agreeing to — the app's
    // own terms when it declared any, the operator's otherwise.
    if (this.checkoutTosConsent) {
      body.consent_collection = { terms_of_service: 'required' };
      const termsUrl = input.termsUrl ?? this.termsUrl;
      if (termsUrl) {
        customText.terms_of_service_acceptance = {
          message: legal ? legal.termsAcceptance(termsUrl, input.locale)
            : this.legalTexts ? this.legalTexts.termsAcceptance(termsUrl, input.locale) : termsAcceptanceText(termsUrl, input.locale),
        };
      }
    }
    body.custom_text = customText;

    if (mode === 'payment') {
      // Propagate metadata to the payment intent so invoice webhooks carry it
      body.payment_intent_data = {
        metadata: input.metadata,
        // "OPERATOR* DEMOAPP" on the card statement, not just the account's name.
        ...(descriptorSuffix ? { statement_descriptor_suffix: descriptorSuffix } : {}),
      };
      // A one-time purchase produces no invoice on its own. It has to: a
      // customer who bought credits is owed a receipt that names the seller.
      body.invoice_creation = {
        enabled: 'true',
        ...(this.invoiceFooter ? { invoice_data: { footer: this.invoiceFooter } } : {}),
      };
    } else {
      // Propagate metadata to the subscription so subscription/invoice webhooks carry it
      body.subscription_data = { metadata: input.metadata };
    }

    return body;
  }

  async createCheckoutSession(input: CheckoutInput): Promise<CheckoutResult> {
    const legal = this.legalTexts ? await this.legalTexts.forApp(input.metadata?.app_id) : undefined;
    const appId = input.metadata?.app_id;
    const suffix = appId && this.statementDescriptorSuffixOf
      ? await this.statementDescriptorSuffixOf(appId).catch((err) => {
        this.logger.warn({ err, appId }, "Could not read the app's statement descriptor suffix; the charge carries the account's alone");
        return undefined;
      })
      : undefined;
    const body = this.checkoutSessionBody(input, legal, suffix);

    // A RETURNING customer's receipts, invoices and portal follow the
    // language of the checkout they are about to see. A new customer gets it
    // when the webhook first names them (ensureCustomerInvoiceDefaults).
    if (input.customerId && input.locale) {
      await this.setPreferredLocale(input.customerId, input.locale).catch((err) => {
        this.logger.warn({ err, customerId: input.customerId }, 'Could not set the Stripe customer\'s preferred language');
      });
    }

    let session: StripeCheckoutSession;
    try {
      session = await this.request<StripeCheckoutSession>('POST', '/checkout/sessions', body);
    } catch (err) {
      // The one refusal an operator can fix in a minute and would otherwise
      // spend an hour finding: the terms consent needs a Terms-of-Service URL
      // on the Stripe account, and Stripe says so only in the raw error body,
      // which never reaches the caller.
      if (
        this.checkoutTosConsent &&
        err instanceof ProviderError &&
        /terms[ _]of[ _]service/i.test(err.message) &&
        /dashboard|public|business|settings|url/i.test(err.message)
      ) {
        this.logger.error(
          { stripeError: err.message.slice(0, 500), termsUrlKnown: Boolean(input.termsUrl ?? this.termsUrl) },
          'Stripe refused the checkout: STRIPE_CHECKOUT_TOS_CONSENT=true asks for a terms consent, no terms URL reached the session, and the Stripe account has no Terms of Service URL of its own. Fix any one: have the app declare `terms`/`consents` (the checkout links to it), set BRAND_TERMS_URL on paygate, set a Terms of service URL under Dashboard → Settings → Business → Public details (test and live mode separately), or set STRIPE_CHECKOUT_TOS_CONSENT=false to sell without the consent',
        );
      }
      throw err;
    }

    return {
      checkoutId: session.id,
      checkoutUrl: session.url ?? '',
      expiresAt: session.expires_at ? new Date(session.expires_at * 1000).toISOString() : undefined,
    };
  }

  // ---- Subscriptions ----

  async getSubscription(subscriptionId: string): Promise<SubscriptionResult> {
    const stripeSub = await this.request<StripeSubscription>('GET', apiPath`/subscriptions/${subscriptionId}?expand[]=items.data.price.product`);
    return this.mapSubscription(stripeSub);
  }

  async readSubscription(subscriptionId: string): Promise<NormalizedSubscriptionData | null> {
    try {
      return this.normalizeSubscriptionData(await this.request<Record<string, unknown>>('GET', apiPath`/subscriptions/${subscriptionId}`));
    } catch (err) {
      if (err instanceof ProviderError && err.message.includes('API error 404')) return null;
      throw err;
    }
  }

  async cancelSubscription(
    subscriptionId: string,
    effective: 'immediately' | 'end_of_period',
    opts: { prorate?: boolean } = {},
  ): Promise<SubscriptionResult> {
    if (effective === 'immediately') {
      // With `prorate`, Stripe credits the unused rest of the period on a
      // final invoice now, which lands on the customer's balance.
      const stripeSub = await this.request<StripeSubscription>(
        'DELETE',
        apiPath`/subscriptions/${subscriptionId}`,
        opts.prorate ? { prorate: 'true', invoice_now: 'true' } : undefined,
      );
      return this.mapSubscription(stripeSub);
    }
    // Cancel at period end
    const stripeSub = await this.request<StripeSubscription>('POST', apiPath`/subscriptions/${subscriptionId}`, {
      cancel_at_period_end: 'true',
    });
    return this.mapSubscription(stripeSub);
  }

  async subscriptionNoticeFacts(subscriptionId: string): Promise<{ country: string | null; startDate: string; currentPeriodStart: string; currentPeriodEnd: string }> {
    const s = await this.request<StripeSubscription & { start_date?: number; customer: string | StripeCustomer }>(
      'GET',
      apiPath`/subscriptions/${subscriptionId}?expand[]=customer`,
    );
    const period = subscriptionPeriod(s);
    const customer = typeof s.customer === 'object' ? (s.customer as StripeCustomer) : null;
    const iso = (t?: number) => new Date((t ?? 0) * 1000).toISOString();
    return {
      country: customer?.address?.country ?? null,
      startDate: iso(s.start_date ?? s.created),
      currentPeriodStart: iso(period.start),
      currentPeriodEnd: iso(period.end),
    };
  }

  async cancelSubscriptionAt(subscriptionId: string, at: Date): Promise<SubscriptionResult> {
    // No proration from Stripe: the stack refunds the unused rest itself when
    // the subscription ends, to the card, not as a balance.
    const stripeSub = await this.request<StripeSubscription>('POST', apiPath`/subscriptions/${subscriptionId}`, {
      cancel_at: String(Math.floor(at.getTime() / 1000)),
      proration_behavior: 'none',
    });
    return this.mapSubscription(stripeSub);
  }

  async clearScheduledCancel(subscriptionId: string): Promise<SubscriptionResult> {
    const stripeSub = await this.request<StripeSubscription>('POST', apiPath`/subscriptions/${subscriptionId}`, {
      cancel_at: '',
      cancel_at_period_end: 'false',
    });
    return this.mapSubscription(stripeSub);
  }

  /** The subscription's last invoice and the payment that paid it — what a refund of its unused term goes against. */
  private async lastPaidInvoice(subscriptionId: string) {
    const s = await this.request<{ latest_invoice?: { id: string; amount_paid?: number; currency?: string; payments?: { data?: Array<{ payment?: { payment_intent?: string | { id: string } } }> } } | null }>(
      'GET',
      apiPath`/subscriptions/${subscriptionId}?expand[]=latest_invoice.payments`,
    );
    const invoice = s.latest_invoice;
    const pi = invoice?.payments?.data?.[0]?.payment?.payment_intent;
    return { invoice, paymentIntent: typeof pi === 'string' ? pi : pi?.id };
  }

  /**
   * What `refundUnusedTerm` WOULD refund for `share`, refunding nothing — the
   * amount the plan page shows before a one-time purchase ends the
   * subscription (order S23). Minor units.
   */
  async quoteUnusedTermRefund(subscriptionId: string, share: number): Promise<{ amount: number; currency: string } | null> {
    const { invoice, paymentIntent } = await this.lastPaidInvoice(subscriptionId);
    const amount = unusedRefundAmount(invoice?.amount_paid ?? 0, share);
    if (!invoice || !paymentIntent || amount <= 0) return null;
    return { amount, currency: (invoice.currency ?? 'eur').toUpperCase() };
  }

  async refundUnusedTerm(subscriptionId: string, share: number, reason: string): Promise<{ amount: number; currency: string } | null> {
    const { invoice, paymentIntent } = await this.lastPaidInvoice(subscriptionId);
    const amount = unusedRefundAmount(invoice?.amount_paid ?? 0, share);
    if (!invoice || !paymentIntent || amount <= 0) return null;
    await this.request('POST', '/refunds', {
      payment_intent: paymentIntent,
      amount: String(amount),
      reason: 'requested_by_customer',
      metadata: { stack_reason: reason.slice(0, 450), invoice: invoice.id },
    }, `unused-term-${subscriptionId}-${invoice.id}`);
    return { amount, currency: (invoice.currency ?? 'eur').toUpperCase() };
  }

  // ---- Invoices for organisations (order S14) ----

  /**
   * A customer for the organisation, an invoice payable by transfer within
   * `daysUntilDue` days, its lines, finalized and SENT: Stripe numbers it,
   * mails it with its PDF and a hosted payment page, and computes its tax
   * like any other sale.
   */
  async createOrganisationInvoice(input: {
    organisation: OrgInput;
    lines: Array<{ description: string; quantity: number; unitAmount: number; productId?: string | null }>;
    currency: string;
    daysUntilDue: number;
    buyerReference?: string;
    metadata: Record<string, string>;
  }): Promise<ProviderInvoice> {
    const org = input.organisation;
    const country = org.address.country.toUpperCase();
    const vat = org.vatId?.replace(/\s+/g, '');
    const customer = await this.request<StripeCustomer>('POST', '/customers', {
      name: org.name,
      email: org.email,
      address: { line1: org.address.line1, line2: org.address.line2, postal_code: org.address.postalCode, city: org.address.city, country },
      ...(org.locale ? { preferred_locales: [org.locale] } : {}),
      ...(vat && ORG_EU.has(country) ? { tax_id_data: [{ type: 'eu_vat', value: vat }] } : {}),
      ...(this.invoiceFooter ? { invoice_settings: { footer: this.invoiceFooter } } : {}),
      metadata: { app_id: input.metadata.app_id ?? '', organisation: 'true' },
    });
    const invoiceBody = {
      customer: customer.id,
      collection_method: 'send_invoice',
      days_until_due: String(input.daysUntilDue),
      currency: input.currency.toLowerCase(),
      auto_advance: 'false',
      pending_invoice_items_behavior: 'exclude',
      metadata: input.metadata,
      ...(input.buyerReference ? { custom_fields: [{ name: 'Buyer reference', value: input.buyerReference.slice(0, 140) }] } : {}),
      ...(this.automaticTax ? { automatic_tax: { enabled: 'true' } } : {}),
      ...(this.invoiceFooter ? { footer: this.invoiceFooter } : {}),
    };
    // Paid by transfer to the customer's own virtual IBAN at Stripe, which
    // settles the invoice by itself. An account that has not activated bank
    // transfers refuses that; the invoice then goes out with the account's
    // default payment methods rather than not at all.
    let invoice: StripeInvoice;
    if (input.currency.toUpperCase() === 'EUR') {
      try {
        invoice = await this.request<StripeInvoice>('POST', '/invoices', {
          ...invoiceBody,
          payment_settings: {
            payment_method_types: ['customer_balance'],
            payment_method_options: { customer_balance: { funding_type: 'bank_transfer', bank_transfer: { type: 'eu_bank_transfer', eu_bank_transfer: { country: bankTransferCountry(country) } } } },
          },
        });
      } catch (err) {
        this.logger.warn({ err, customer: customer.id }, 'Stripe refused bank transfer for an organisation invoice (Settings → Payment methods → Bank transfers); sending it with the default payment methods');
        invoice = await this.request<StripeInvoice>('POST', '/invoices', invoiceBody);
      }
    } else {
      invoice = await this.request<StripeInvoice>('POST', '/invoices', invoiceBody);
    }
    for (const line of input.lines) {
      await this.request('POST', '/invoiceitems', {
        customer: customer.id,
        invoice: invoice.id,
        description: line.description,
        quantity: String(line.quantity),
        currency: input.currency.toLowerCase(),
        unit_amount_decimal: String(line.unitAmount),
        tax_behavior: this.taxBehavior,
      });
    }
    await this.request('POST', apiPath`/invoices/${invoice.id}/finalize`, {});
    await this.request('POST', apiPath`/invoices/${invoice.id}/send`, {});
    return this.getOrganisationInvoice(invoice.id);
  }

  /**
   * The virtual IBAN Stripe holds for this customer (created on first ask) —
   * what the e-invoice names, so that the transfer settles the invoice. Null
   * outside EUR and when the account has no bank transfers.
   */
  async bankTransferAccount(customerId: string, currency: string, buyerCountry: string): Promise<{ iban: string; bic: string | null; accountHolderName: string | null } | null> {
    if (currency.toUpperCase() !== 'EUR') return null;
    try {
      const out = await this.request<{ bank_transfer?: { financial_addresses?: Array<{ type?: string; iban?: { iban?: string; bic?: string; account_holder_name?: string } }> } }>(
        'POST',
        apiPath`/customers/${customerId}/funding_instructions`,
        { currency: 'eur', funding_type: 'bank_transfer', bank_transfer: { type: 'eu_bank_transfer', eu_bank_transfer: { country: bankTransferCountry(buyerCountry) } } },
      );
      const iban = out.bank_transfer?.financial_addresses?.find((a) => a.type === 'iban' && a.iban?.iban)?.iban;
      return iban?.iban ? { iban: iban.iban, bic: iban.bic ?? null, accountHolderName: iban.account_holder_name ?? null } : null;
    } catch (err) {
      this.logger.warn({ err, customerId }, 'No bank-transfer account at Stripe for this customer');
      return null;
    }
  }

  async getOrganisationInvoice(invoiceId: string): Promise<ProviderInvoice> {
    const inv = await this.request<Omit<StripeInvoice, 'lines'> & {
      number?: string | null; status?: string; created?: number; due_date?: number | null;
      status_transitions?: { paid_at?: number | null };
      customer_name?: string | null; customer_email?: string | null;
      customer_address?: Record<string, string | null> | null;
      customer_tax_ids?: Array<{ type?: string; value?: string }> | null;
      lines?: { data?: Array<{ description?: string | null; quantity?: number | null; amount?: number;
        taxes?: Array<{ amount?: number; taxable_amount?: number; taxability_reason?: string | null }>;
        tax_amounts?: Array<{ amount?: number; taxable_amount?: number; taxability_reason?: string | null; inclusive?: boolean }> }> };
    }>('GET', apiPath`/invoices/${invoiceId}`);
    const customerId = typeof inv.customer === 'string' ? inv.customer : inv.customer?.id ?? null;
    return {
      id: inv.id,
      customerId,
      number: inv.number ?? null,
      status: inv.status ?? 'draft',
      currency: (inv.currency ?? 'eur').toUpperCase(),
      amountDue: inv.amount_due ?? 0,
      amountPaid: inv.amount_paid ?? 0,
      created: new Date((inv.created ?? 0) * 1000),
      dueDate: inv.due_date ? new Date(inv.due_date * 1000) : null,
      paidAt: inv.status_transitions?.paid_at ? new Date(inv.status_transitions.paid_at * 1000) : null,
      hostedInvoiceUrl: inv.hosted_invoice_url ?? null,
      pdfUrl: inv.invoice_pdf ?? null,
      customer: {
        name: inv.customer_name ?? null,
        email: inv.customer_email ?? null,
        address: inv.customer_address ?? null,
        vatId: inv.customer_tax_ids?.[0]?.value ?? null,
      },
      lines: (inv.lines?.data ?? []).map((l) => {
        const taxes = l.taxes ?? l.tax_amounts ?? [];
        const tax = taxes.reduce((sum, t) => sum + (t.amount ?? 0), 0);
        const taxable = taxes[0]?.taxable_amount;
        // An inclusive amount carries its tax; the net is what was taxed.
        const net = typeof taxable === 'number' ? taxable : (l.amount ?? 0) - (this.taxBehavior === 'inclusive' ? tax : 0);
        return {
          description: l.description ?? '',
          quantity: l.quantity ?? 1,
          net,
          tax,
          percent: net > 0 ? Math.round((tax / net) * 10_000) / 100 : 0,
          reason: taxes[0]?.taxability_reason ?? null,
        };
      }),
    };
  }

  async revertCancelSubscription(subscriptionId: string): Promise<SubscriptionResult> {
    const stripeSub = await this.request<StripeSubscription>('POST', apiPath`/subscriptions/${subscriptionId}`, {
      cancel_at_period_end: 'false',
    });
    return this.mapSubscription(stripeSub);
  }

  async pauseSubscription(subscriptionId: string): Promise<SubscriptionResult> {
    const stripeSub = await this.request<StripeSubscription>('POST', apiPath`/subscriptions/${subscriptionId}`, {
      'pause_collection[behavior]': 'void',
    });
    return this.mapSubscription(stripeSub);
  }

  /**
   * Collect payments again.
   *
   * While the collection was paused the billing periods went on and Stripe
   * voided their invoices ("no record of charges is created for these
   * periods"), and it does not raise them again on resume. If the running
   * period is one of those, nobody paid for it: a new period starts now, and
   * its invoice is paid in the same call or the call fails and nothing changes
   * (`error_if_incomplete`: "the subscription update does not go into
   * effect"). No proration: there is no paid time to give back. A period paid
   * for before the pause just goes on.
   *
   * A bank debit takes days: the new invoice stays open while its payment is
   * processing. That is a charge under way, and pausing again would not stop
   * it. If it fails in the end, Stripe reports the subscription past due, as
   * after any renewal.
   */
  async resumeSubscription(subscriptionId: string): Promise<SubscriptionResult> {
    const path = apiPath`/subscriptions/${subscriptionId}`;
    const current = await this.request<StripeSubscription>('GET', `${path}?expand[]=latest_invoice`);
    const last = latestInvoice(current);

    if (last?.status !== 'void' && last?.status !== 'uncollectible') {
      return this.mapSubscription(await this.request<StripeSubscription>('POST', path, { pause_collection: '' }));
    }

    const resumed = await this.request<StripeSubscription>('POST', path, {
      pause_collection: '',
      billing_cycle_anchor: 'now',
      proration_behavior: 'none',
      payment_behavior: 'error_if_incomplete',
      expand: ['latest_invoice'],
    });
    const invoice = latestInvoice(resumed);
    const charged = invoice && invoice.id !== last.id
      && (invoice.status === 'paid' || (invoice.status === 'open' && await this.isBeingPaid(invoice.id)));
    if (!charged) {
      // Resumed, but the period was not charged. Put the pause back rather
      // than give away a period nobody paid for.
      this.logger.error({ subscriptionId, invoiceId: invoice?.id, invoiceStatus: invoice?.status }, 'Stripe resumed a subscription without a paid invoice for the new period; pausing it again');
      await this.pauseSubscription(subscriptionId);
      throw new ProviderError('stripe', 'The new billing period was not paid; the subscription stays paused', 402);
    }
    return this.mapSubscription(resumed);
  }

  /** Whether a payment of this invoice is on its way: the bank has it and has not answered yet. */
  private async isBeingPaid(invoiceId: string): Promise<boolean> {
    const query = new URLSearchParams({ invoice: invoiceId, 'expand[]': 'data.payment.payment_intent' });
    const payments = await this.request<{ data?: Array<{ payment?: { payment_intent?: string | { status?: string } | null } | null }> }>('GET', `/invoice_payments?${query.toString()}`);
    return (payments.data ?? []).some(({ payment }) => typeof payment?.payment_intent === 'object' && payment.payment_intent?.status === 'processing');
  }

  /**
   * The account's shortened descriptor: `settings.card_payments.statement_descriptor_prefix`,
   * else the static descriptor cut to 10, which is what Stripe itself puts in
   * front of a suffix then. Read once; a failure is not cached.
   */
  async statementDescriptorPrefix(): Promise<string | null> {
    if (!this.descriptorPrefix) {
      this.descriptorPrefix = this.request<{ settings?: { card_payments?: { statement_descriptor_prefix?: string | null }; payments?: { statement_descriptor?: string | null } } }>('GET', '/account')
        .then((a) => {
          const prefix = a.settings?.card_payments?.statement_descriptor_prefix || (a.settings?.payments?.statement_descriptor ?? '').slice(0, 10);
          return prefix.trim() || null;
        })
        .catch((err) => {
          this.descriptorPrefix = undefined;
          throw err;
        });
    }
    return this.descriptorPrefix;
  }

  async updateSubscription(
    subscriptionId: string,
    newPriceId: string,
    options: UpdateSubscriptionOptions = {},
  ): Promise<SubscriptionResult> {
    // Get current subscription to find the item ID
    const current = await this.request<StripeSubscription>('GET', apiPath`/subscriptions/${subscriptionId}`);
    const itemId = current.items?.data?.[0]?.id;

    if (!itemId) {
      throw new ProviderError('stripe', 'No subscription item found to update', 400);
    }

    const stripeSub = await this.request<StripeSubscription>('POST', apiPath`/subscriptions/${subscriptionId}`, {
      'items[0][id]': itemId,
      'items[0][price]': newPriceId,
      proration_behavior: STRIPE_PRORATION[options.proration ?? 'prorated_immediately'],
      // The change is made only if what it invoices is paid. Stripe's default
      // (`allow_incomplete`) makes the change and leaves the subscription past
      // due when the card is declined.
      payment_behavior: 'error_if_incomplete',
      ...(options.prorationDate ? { proration_date: String(options.prorationDate) } : {}),
    });
    return this.mapSubscription(stripeSub);
  }

  /**
   * The invoice the change would create at once, from Stripe's own preview
   * (`POST /v1/invoices/create_preview`). It is computed for a fixed
   * `proration_date`, so `updateSubscription` with the same date charges
   * exactly this. A cheaper change has a negative total, which Stripe
   * credits to the customer's balance for the next invoices.
   */
  async previewSubscriptionChange(
    subscriptionId: string,
    newPriceId: string,
    opts: { prorationDate?: number } = {},
  ): Promise<SubscriptionChangePreview> {
    const current = await this.request<StripeSubscription>('GET', apiPath`/subscriptions/${subscriptionId}`);
    const itemId = current.items?.data?.[0]?.id;
    if (!itemId) {
      throw new ProviderError('stripe', 'No subscription item found to preview a change of', 400);
    }
    const prorationDate = opts.prorationDate ?? Math.floor(Date.now() / 1000);
    const invoice = await this.request<StripeInvoice>('POST', '/invoices/create_preview', {
      subscription: subscriptionId,
      'subscription_details[items][0][id]': itemId,
      'subscription_details[items][0][price]': newPriceId,
      'subscription_details[proration_behavior]': 'always_invoice',
      'subscription_details[proration_date]': String(prorationDate),
    });
    // The next bill comes when the latest line of this invoice ends: the
    // current period's end for a change within the same interval, the end of
    // the new full period when the interval changes (Stripe restarts the
    // billing cycle then, and this invoice carries that period).
    const ends = (invoice.lines?.data ?? []).map((l) => l.period?.end ?? 0).filter((e) => e > 0);
    const nextBillingAt = ends.length ? new Date(Math.max(...ends) * 1000).toISOString() : null;
    // What leaves the card: `amount_due`, after any balance the customer
    // has. A cheaper change shows its credit, which is the negative total.
    const total = invoice.total ?? invoice.amount_due ?? 0;
    const due = total < 0 ? total : (invoice.amount_due ?? total);
    return {
      dueNow: (due / 100).toFixed(2),
      currency: (invoice.currency ?? '').toUpperCase(),
      nextBillingAt,
      prorationDate,
    };
  }

  // ---- Customers ----

  async createCustomer(input: CreateCustomerInput): Promise<CustomerResult> {
    const body: Record<string, unknown> = {
      email: input.email,
    };
    if (input.name) body.name = input.name;
    if (input.metadata) body.metadata = input.metadata;
    if (this.invoiceFooter) body.invoice_settings = { footer: this.invoiceFooter };

    const stripeCustomer = await this.request<StripeCustomer>('POST', '/customers', body);
    return this.mapCustomer(stripeCustomer);
  }

  /**
   * The seller's legal footer on a customer Stripe created on its own.
   *
   * Checkout mints the customer, so the stack's first sight of them is the
   * webhook that follows — after the first invoice has been issued. Every
   * invoice from then on carries the footer; the FIRST one relies on the
   * account-level invoice template in the Dashboard, which docs/configuration.md
   * § 4.6 asks for. Confirmed once per customer per process.
   */
  async ensureCustomerInvoiceDefaults(customerId: string, opts: { locale?: string } = {}): Promise<void> {
    const wantLocale = opts.locale ? stripeDocumentLocale(opts.locale) : undefined;
    const needFooter = Boolean(this.invoiceFooter) && !this.footeredCustomers.has(customerId);
    if (!needFooter && !wantLocale) return;
    const customer = await this.request<StripeCustomer>('GET', apiPath`/customers/${customerId}`);
    const update: Record<string, unknown> = {};
    if (needFooter && !customer.invoice_settings?.footer) {
      update.invoice_settings = { footer: this.invoiceFooter };
    }
    // The language the checkout was in, for every receipt, invoice and portal
    // page Stripe shows this customer from now on (order S4). Only when the
    // customer has none yet: a language they chose later is not overwritten.
    if (wantLocale && !(customer.preferred_locales ?? []).length) {
      update.preferred_locales = [wantLocale];
    }
    if (Object.keys(update).length > 0) {
      await this.request('POST', apiPath`/customers/${customerId}`, update);
      this.logger.info({ customerId, footer: Boolean(update.invoice_settings), locale: wantLocale }, 'Put the legal invoice footer / language on a Stripe customer');
    }
    if (needFooter) this.footeredCustomers.add(customerId);
  }

  /** A returning customer's preferred language, overwritten: they chose this checkout's. */
  private async setPreferredLocale(customerId: string, tag: string): Promise<void> {
    const locale = stripeDocumentLocale(tag);
    if (!locale) return;
    await this.request('POST', apiPath`/customers/${customerId}`, { preferred_locales: [locale] });
  }

  /**
   * A default billing-portal configuration, if the account has none.
   *
   * Stripe answers `POST /billing_portal/sessions` with a 400 on an account
   * whose portal was never configured in the Dashboard, and a stack that has
   * just been pointed at a fresh account has no reason to know that. What is
   * created is the minimum a customer is owed: change the card, see the
   * invoices, correct the invoice address and VAT id, cancel. Plan changes
   * stay on the stack's own plan page, where the proration rules live.
   */
  async ensureBillingPortalConfiguration(): Promise<{ id: string; created: boolean }> {
    const existing = await this.request<{ data: Array<{ id: string }> }>(
      'GET',
      '/billing_portal/configurations?is_default=true&active=true&limit=1',
    );
    const found = existing.data?.[0];
    if (found) return { id: found.id, created: false };

    const created = await this.request<{ id: string }>('POST', '/billing_portal/configurations', {
      features: {
        payment_method_update: { enabled: 'true' },
        invoice_history: { enabled: 'true' },
        subscription_cancel: { enabled: 'true', mode: 'at_period_end' },
        customer_update: { enabled: 'true', allowed_updates: ['address', 'name', 'tax_id'] },
      },
    });
    this.logger.warn(
      { configurationId: created.id },
      'The Stripe account had no default billing portal configuration; created a minimal one (payment method, invoices, invoice address, cancel). Review it under Dashboard → Settings → Billing → Customer portal',
    );
    return { id: created.id, created: true };
  }

  async getCustomer(customerId: string): Promise<CustomerResult> {
    const stripeCustomer = await this.request<StripeCustomer>('GET', apiPath`/customers/${customerId}`);
    return this.mapCustomer(stripeCustomer);
  }

  /**
   * Permanently deletes the customer at Stripe -- name, address, saved
   * payment methods -- and with it cancels any subscription still on it.
   * Stripe keeps the invoices, as the tax law it answers to requires, and
   * so does the stack (`financial_transactions`; see `routes/gdpr.ts`).
   */
  async deleteCustomer(customerId: string): Promise<void> {
    await this.request<{ id: string; deleted: boolean }>('DELETE', apiPath`/customers/${customerId}`);
    this.footeredCustomers.delete(customerId);
  }

  async updateCustomer(customerId: string, data: UpdateCustomerInput): Promise<CustomerResult> {
    const body: Record<string, unknown> = {};
    if (data.name !== undefined) body.name = data.name;
    if (data.email !== undefined) body.email = data.email;
    if (data.metadata !== undefined) body.metadata = data.metadata;

    const stripeCustomer = await this.request<StripeCustomer>('POST', apiPath`/customers/${customerId}`, body);
    return this.mapCustomer(stripeCustomer);
  }

  async getCustomerPortalUrl(customerId: string, returnUrl?: string): Promise<string> {
    // Stripe requires an absolute return_url. Fail with a diagnosable error
    // rather than letting the API reject an app that has no resolvable origin.
    if (!returnUrl || !/^https?:\/\//.test(returnUrl)) {
      throw new ProviderError(
        'stripe',
        `Customer portal requires an absolute return URL, got: ${returnUrl ?? '(none)'}`,
        400,
      );
    }

    const session = await this.request<{ url: string }>('POST', '/billing_portal/sessions', {
      customer: customerId,
      return_url: returnUrl,
    });
    return session.url;
  }

  // ---- Invoices ----

  async getTransactionInvoiceUrl(transactionId: string): Promise<string> {
    const invoice = await this.request<StripeInvoice>('GET', apiPath`/invoices/${transactionId}`);
    return invoice.hosted_invoice_url ?? invoice.invoice_pdf ?? '';
  }

  // ---- Webhooks ----

  async verifyWebhookSignature(headers: Record<string, string>, body: string): Promise<boolean> {
    const signature = headers['stripe-signature'] ?? headers['Stripe-Signature'];
    if (!signature) return false;

    try {
      const parts = signature.split(',');
      let ts = '';
      const signatures: string[] = [];

      for (const part of parts) {
        const [key, value] = part.split('=');
        if (key === 't') ts = value;
        if (key === 'v1') signatures.push(value);
      }

      if (!ts || signatures.length === 0) return false;

      // Tolerance: 5 minutes
      const now = Math.floor(Date.now() / 1000);
      if (Math.abs(now - parseInt(ts, 10)) > 300) return false;

      const signedPayload = `${ts}.${body}`;
      const expectedSignature = crypto
        .createHmac('sha256', this.webhookSecret)
        .update(signedPayload)
        .digest('hex');

      return signatures.some((sig) =>
        crypto.timingSafeEqual(
          Buffer.from(sig, 'hex'),
          Buffer.from(expectedSignature, 'hex'),
        ),
      );
    } catch (err) {
      this.logger.error({ err }, 'Stripe webhook signature verification failed');
      return false;
    }
  }

  async parseWebhook(headers: Record<string, string>, body: string): Promise<WebhookEvent> {
    const isValid = await this.verifyWebhookSignature(headers, body);
    if (!isValid) {
      throw new ProviderError('stripe', 'Invalid webhook signature', 401);
    }

    const payload = JSON.parse(body) as StripeWebhookPayload;
    const eventType = this.mapEventType(payload.type, payload.data?.object);

    if (!eventType) {
      this.logger.debug({ stripeEvent: payload.type }, 'Ignoring unhandled Stripe event type');
      throw new ProviderError('stripe', `Unhandled event type: ${payload.type}`, 0);
    }

    const data = (payload.data?.object ?? {}) as Record<string, unknown>;
    const normalized = await this.normalizeWebhookData(eventType, data);

    return {
      eventId: payload.id,
      eventType,
      occurredAt: new Date(payload.created * 1000).toISOString(),
      data,
      normalized,
    };
  }

  private mapEventType(stripeEvent: string, obj?: Record<string, unknown>): WebhookEventType | null {
    // Checkout sessions: only one-time payments (credit packs) grant here.
    // Subscription-mode sessions are granted via invoice.payment_succeeded —
    // mapping both events would double-grant (distinct event ids defeat the
    // provider_event_id dedup). Unpaid/async sessions must not grant either;
    // Stripe sends checkout.session.async_payment_succeeded once they settle.
    if (
      stripeEvent === 'checkout.session.completed' ||
      stripeEvent === 'checkout.session.async_payment_succeeded'
    ) {
      const session = obj as { mode?: string; payment_status?: string } | undefined;
      if (session?.mode !== 'payment') return null;
      if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') {
        this.logger.info(
          { stripeEvent, paymentStatus: session.payment_status },
          'Ignoring checkout session that is not paid yet',
        );
        return null;
      }
      return 'payment.succeeded';
    }

    // An invoice sold to an organisation (S14) changed state.
    if (
      (stripeEvent === 'invoice.paid' || stripeEvent === 'invoice.voided' || stripeEvent === 'invoice.marked_uncollectible')
      && (obj as { metadata?: Record<string, string> } | undefined)?.metadata?.org_invoice === 'true'
    ) {
      return 'org_invoice.updated';
    }

    const eventMap: Record<string, WebhookEventType> = {
      'customer.subscription.created': 'subscription.created',
      'customer.subscription.updated': 'subscription.updated',
      'customer.subscription.deleted': 'subscription.cancelled',
      'invoice.payment_succeeded': 'payment.succeeded',
      'invoice.payment_failed': 'payment.failed',
      'charge.refunded': 'payment.refunded',
      'charge.dispute.created': 'payment.disputed',
      'charge.dispute.closed': 'payment.disputed',
    };

    return eventMap[stripeEvent] ?? null;
  }

  private async normalizeWebhookData(
    eventType: WebhookEventType,
    data: Record<string, unknown>,
  ): Promise<NormalizedSubscriptionData | NormalizedPaymentData | undefined> {
    if (eventType.startsWith('subscription.')) {
      return this.normalizeSubscriptionData(data);
    }
    if (eventType === 'payment.refunded') {
      return this.normalizeRefund(data as unknown as StripeCharge);
    }
    if (eventType === 'payment.disputed') {
      return this.normalizeDispute(data as unknown as StripeDispute);
    }
    if (eventType.startsWith('payment.')) {
      return this.normalizePaymentData(eventType, data);
    }
    return undefined;
  }

  /**
   * WHO A REFUND OR A CHARGEBACK BELONGS TO.
   *
   * A `charge` carries the checkout metadata only for a one-time payment
   * (`payment_intent_data.metadata` is copied onto it). A subscription
   * charge carries none: its app, user and subscription live on the invoice
   * it paid, under `parent.subscription_details` since basil. That version
   * also took `invoice` off the charge: which invoice a payment settled is an
   * object of its own (`/invoice_payments`). So the invoice is looked up and
   * its metadata merged in — the charge's own wins — and the customer id is
   * passed through as the last resort for the handler to map to a row. A
   * lookup that fails fails the delivery, so that Stripe sends it again.
   */
  private async chargeContext(charge: StripeCharge): Promise<{
    metadata: Record<string, string>;
    subscriptionId?: string;
    customerId?: string;
    transactionId: string;
  }> {
    let metadata: Record<string, string> = { ...(charge.metadata ?? {}) };
    let subscriptionId: string | undefined;
    const invoiceId = idOf(charge.invoice) ?? (await this.invoicePaidBy(charge));

    if (invoiceId) {
      const invoice = await this.request<StripeInvoice>('GET', apiPath`/invoices/${invoiceId}`);
      const details = invoice.parent?.subscription_details;
      metadata = { ...(invoice.metadata ?? {}), ...(details?.metadata ?? {}), ...metadata };
      subscriptionId = details?.subscription ?? undefined;
    }

    return {
      metadata,
      subscriptionId,
      customerId: typeof charge.customer === 'string' ? charge.customer : charge.customer?.id ?? undefined,
      // The reference the original payment was accounted under: the invoice
      // for anything that had one, the charge otherwise.
      transactionId: invoiceId ?? charge.id,
    };
  }

  /** The invoice a charge settled, or undefined: a payment without one has none. */
  private async invoicePaidBy(charge: StripeCharge): Promise<string | undefined> {
    const paymentIntent = idOf(charge.payment_intent);
    // The checkout's metadata on the charge itself says all there is to know.
    if (!paymentIntent || charge.metadata?.app_id) return undefined;
    const query = new URLSearchParams({ 'payment[type]': 'payment_intent', 'payment[payment_intent]': paymentIntent, limit: '1' });
    const payments = await this.request<{ data?: Array<{ invoice?: string | { id: string } | null }> }>('GET', `/invoice_payments?${query.toString()}`);
    return idOf(payments.data?.[0]?.invoice);
  }

  private async normalizeRefund(charge: StripeCharge): Promise<NormalizedPaymentData> {
    const ctx = await this.chargeContext(charge);
    const refunded = charge.amount_refunded ?? 0;
    return {
      transactionId: ctx.transactionId,
      subscriptionId: ctx.subscriptionId,
      customerId: ctx.customerId,
      amount: String(refunded),
      currency: (charge.currency ?? 'eur').toUpperCase(),
      checkoutType: ctx.metadata.checkout_type,
      metadata: ctx.metadata,
      refundedInFull: charge.refunded === true || (typeof charge.amount === 'number' && refunded >= charge.amount),
    };
  }

  private async normalizeDispute(dispute: StripeDispute): Promise<NormalizedPaymentData> {
    const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id;
    let charge: StripeCharge = typeof dispute.charge === 'object' && dispute.charge ? dispute.charge : { id: chargeId ?? '' };
    if (chargeId && typeof dispute.charge !== 'object') {
      charge = await this.request<StripeCharge>('GET', apiPath`/charges/${chargeId}`);
    }
    const ctx = await this.chargeContext(charge);
    return {
      transactionId: ctx.transactionId,
      subscriptionId: ctx.subscriptionId,
      customerId: ctx.customerId,
      amount: String(dispute.amount ?? 0),
      currency: (dispute.currency ?? charge.currency ?? 'eur').toUpperCase(),
      checkoutType: ctx.metadata.checkout_type,
      metadata: ctx.metadata,
      disputeStatus: disputeStatusOf(dispute.status),
    };
  }

  private normalizeSubscriptionData(data: Record<string, unknown>): NormalizedSubscriptionData {
    const d = data as unknown as StripeSubscription;

    const items = (d.items?.data ?? []).map((item) => {
      const price = item.price;
      return {
        priceId: price?.id ?? item.price_id ?? '',
        productId: typeof price?.product === 'string' ? price.product : (price?.product as { id: string })?.id ?? '',
        quantity: item.quantity ?? 1,
      };
    });

    // Resolve billing cycle from item price interval
    let billingCycle: 'monthly' | 'yearly' | undefined;
    const firstItem = d.items?.data?.[0];
    if (firstItem?.price?.recurring?.interval) {
      billingCycle = firstItem.price.recurring.interval === 'year' ? 'yearly' : 'monthly';
    }

    const period = subscriptionPeriod(d);

    return {
      subscriptionId: d.id,
      customerId: typeof d.customer === 'string' ? d.customer : (d.customer as { id: string })?.id ?? '',
      status: collectionPaused(d) ? 'paused' : (d.status ?? 'active'),
      billingCycle,
      items,
      currentPeriodStart: period.start ? new Date(period.start * 1000).toISOString() : undefined,
      currentPeriodEnd: period.end ? new Date(period.end * 1000).toISOString() : undefined,
      // A cancellation for a fixed moment (`cancel_at`, the German monthly
      // notice) is as much a scheduled end as one at the period end.
      cancelAtPeriodEnd: (d.cancel_at_period_end ?? false) || Boolean(d.cancel_at),
      ...(d.cancel_at ? { cancelAt: new Date(d.cancel_at * 1000).toISOString() } : {}),
      metadata: d.metadata as Record<string, string> | undefined,
    };
  }

  private normalizePaymentData(eventType: WebhookEventType, data: Record<string, unknown>): NormalizedPaymentData {
    // A paid one-time checkout session (credit packs).
    if (data.object === 'checkout.session') {
      const s = data as unknown as StripeCheckoutSession;
      return {
        // The invoice, when the session made one (`invoice_creation`), so the
        // customer's receipt link resolves; the session id otherwise.
        transactionId: s.invoice ?? s.id,
        customerId: typeof s.customer === 'string' ? s.customer : undefined,
        amount: String(s.amount_total ?? 0),
        currency: (s.currency ?? 'eur').toUpperCase(),
        checkoutType: s.metadata?.checkout_type,
        metadata: s.metadata,
      };
    }

    // invoice.payment_succeeded / invoice.payment_failed.
    //
    // WHERE THE INVOICE KEEPS ITS SUBSCRIPTION SINCE 2025-03-31.basil.
    //
    // `invoice.subscription` and the subscription's metadata left the top of
    // the object and moved under `parent.subscription_details`; the charge
    // and payment intent went to `payments`; the line items carry their
    // price under `pricing.price_details` and their period under `period`.
    // This adapter read the old fields, so on any account past basil — this
    // one is on clover — every subscription invoice normalised to no app, no
    // user, no subscription and no period: nothing accounted, no credits
    // reloaded at renewal, no licence re-issued, no renewal mail. The first
    // charge only worked because `subscription.created` covered for it.
    //
    // There is deliberately no fallback to the pre-basil fields: the webhook
    // endpoint has to be created on basil or later (docs/configuration.md § 4.7), and an
    // adapter that quietly read either shape would have hidden this defect
    // for another year.
    const inv = data as unknown as StripeInvoice;
    const details = inv.parent?.subscription_details;
    const metadata: Record<string, string> = { ...(inv.metadata ?? {}), ...(details?.metadata ?? {}) };
    // The period the invoice BILLS: the subscription's own lines that are not
    // prorations. An item somebody adds to the invoice by hand has a period of
    // its own, usually a moment, which is no billing period. A plan
    // change's invoice (`subscription_update`) also carries the credit for the
    // old price's unused time, and that line runs to the OLD period end. Taken
    // with the rest, it put a year-long Plus period on a monthly Alles row
    // (2026-10-25). An invoice of prorations only bills no period of its own;
    // the subscription event carries it.
    const lines = (inv.lines?.data ?? []).filter((l) => l.parent?.subscription_item_details && !l.parent.subscription_item_details.proration);
    const starts = lines.map((l) => l.period?.start).filter((n): n is number => typeof n === 'number');
    const ends = lines.map((l) => l.period?.end).filter((n): n is number => typeof n === 'number');
    const amount = eventType === 'payment.failed' ? (inv.amount_due ?? 0) : (inv.amount_paid ?? 0);

    return {
      transactionId: inv.id,
      subscriptionId: details?.subscription ?? undefined,
      customerId: typeof inv.customer === 'string' ? inv.customer : undefined,
      amount: String(amount),
      currency: (inv.currency ?? 'eur').toUpperCase(),
      checkoutType: metadata.checkout_type,
      metadata,
      periodStart: starts.length ? new Date(Math.min(...starts) * 1000).toISOString() : undefined,
      periodEnd: ends.length ? new Date(Math.max(...ends) * 1000).toISOString() : undefined,
      billedProductId: lines.map((l) => l.pricing?.price_details?.product).find(Boolean),
      billingReason: inv.billing_reason,
    };
  }

  // ---- Mappers ----

  private mapProduct(p: StripeProduct): ProductResult {
    return {
      productId: p.id,
      name: p.name,
      description: p.description ?? undefined,
      status: p.active ? 'active' : 'archived',
      metadata: p.metadata ?? undefined,
      createdAt: new Date(p.created * 1000).toISOString(),
    };
  }

  private mapPrice(p: StripePrice): PriceResult {
    const billingPeriod = p.recurring
      ? p.recurring.interval === 'month'
        ? 'monthly' as const
        : 'yearly' as const
      : undefined;

    return {
      priceId: p.id,
      productId: typeof p.product === 'string' ? p.product : (p.product as { id: string })?.id ?? '',
      amount: String(p.unit_amount ?? 0),
      currency: p.currency.toUpperCase(),
      type: p.recurring ? 'recurring' : 'one_time',
      billingPeriod,
      status: p.active ? 'active' : 'archived',
    };
  }

  private mapSubscription(s: StripeSubscription): SubscriptionResult {
    const statusMap: Record<string, SubscriptionResult['status']> = {
      active: 'active',
      canceled: 'cancelled',
      past_due: 'past_due',
      trialing: 'trialing',
      incomplete: 'incomplete',
      incomplete_expired: 'cancelled',
      unpaid: 'unpaid',
      paused: 'paused',
    };

    const status = collectionPaused(s) ? 'paused' : (statusMap[s.status ?? 'active'] ?? 'active');

    const period = subscriptionPeriod(s);

    return {
      subscriptionId: s.id,
      customerId: typeof s.customer === 'string' ? s.customer : (s.customer as { id: string })?.id ?? '',
      status,
      currentPeriodStart: period.start ? new Date(period.start * 1000).toISOString() : undefined,
      currentPeriodEnd: period.end ? new Date(period.end * 1000).toISOString() : undefined,
      cancelAtPeriodEnd: (s.cancel_at_period_end ?? false) || Boolean(s.cancel_at),
      items: (s.items?.data ?? []).map((item) => {
        const price = item.price;
        return {
          priceId: price?.id ?? item.price_id ?? '',
          productId: typeof price?.product === 'string' ? price.product : (price?.product as { id: string })?.id ?? '',
          quantity: item.quantity ?? 1,
        };
      }),
      createdAt: s.created ? new Date(s.created * 1000).toISOString() : new Date().toISOString(),
    };
  }

  private mapCustomer(c: StripeCustomer): CustomerResult {
    return {
      customerId: c.id,
      email: c.email ?? '',
      name: c.name ?? undefined,
      metadata: c.metadata ?? undefined,
      createdAt: new Date(c.created * 1000).toISOString(),
    };
  }
}

/** The id of a reference Stripe sends as an id or, when expanded, as the object. */
function idOf(ref: string | { id: string } | null | undefined): string | undefined {
  return (typeof ref === 'string' ? ref : ref?.id) || undefined;
}

/** `error.message` of an error answer: the sentence Stripe means for people. */
function stripeErrorMessage(body: string): string | null {
  try {
    const message = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
    return typeof message === 'string' && message ? message : null;
  } catch {
    return null;
  }
}

// ---- Stripe API Types ----

interface StripeProduct {
  id: string;
  name: string;
  description?: string;
  active: boolean;
  metadata?: Record<string, string>;
  created: number;
}

interface StripePrice {
  id: string;
  product: string | { id: string };
  unit_amount?: number;
  currency: string;
  recurring?: {
    interval: string;
    interval_count?: number;
  };
  active: boolean;
  metadata?: Record<string, string>;
}

/**
 * The billing period of a Stripe subscription.
 *
 * Stripe moved `current_period_start` / `current_period_end` off the
 * subscription and onto each subscription ITEM (API 2025-03-31.basil onward),
 * and the adapter pins no API version, so on a modern account the top-level
 * fields simply are not there. Read them off the first item when the
 * subscription does not carry them: a missing period end is not cosmetic —
 * paygate refuses to issue a licence for a subscription with no period end.
 */
function subscriptionPeriod(s: StripeSubscription): { start?: number; end?: number } {
  const item = s.items?.data?.[0];
  return {
    start: s.current_period_start ?? item?.current_period_start,
    end: s.current_period_end ?? item?.current_period_end,
  };
}

/**
 * Whether the subscription's payment collection is paused.
 *
 * Stripe leaves `status` alone when it is: "the subscription status will be
 * unchanged and will not be updated to `paused`" (API reference, update a
 * subscription, `pause_collection`). So the field is read on every object the
 * adapter is handed, whatever caused the event; an ended subscription may
 * still carry it and is ended all the same.
 */
function collectionPaused(s: StripeSubscription): boolean {
  return Boolean(s.pause_collection?.behavior) && s.status !== 'canceled' && s.status !== 'incomplete_expired';
}

/** The subscription's latest invoice, when it was expanded. */
function latestInvoice(s: StripeSubscription): { id: string; status?: string } | null {
  return s.latest_invoice && typeof s.latest_invoice === 'object' ? s.latest_invoice : null;
}

interface StripeCheckoutSession {
  id: string;
  url?: string;
  expires_at?: number;
  mode?: string;
  customer?: string | null;
  invoice?: string | null;
  amount_total?: number;
  currency?: string;
  metadata?: Record<string, string>;
}

interface StripeSubscription {
  id: string;
  customer: string | { id: string };
  status?: string;
  current_period_start?: number;
  current_period_end?: number;
  cancel_at_period_end?: boolean;
  cancel_at?: number | null;
  pause_collection?: { behavior?: string } | null;
  /** The id, or the object with `expand[]=latest_invoice`. */
  latest_invoice?: string | { id: string; status?: string } | null;
  items?: {
    data: Array<{
      id: string;
      price_id?: string;
      price?: StripePrice;
      quantity?: number;
      // Where Stripe now keeps the billing period.
      current_period_start?: number;
      current_period_end?: number;
    }>;
  };
  metadata?: Record<string, string>;
  created?: number;
}

interface StripeCustomer {
  id: string;
  email?: string;
  name?: string;
  metadata?: Record<string, string>;
  invoice_settings?: { footer?: string | null };
  preferred_locales?: string[];
  address?: { country?: string | null } | null;
  created: number;
}

/** An invoice as the API has shaped it since 2025-03-31.basil. */
interface StripeInvoice {
  id: string;
  customer?: string | { id: string } | null;
  amount_paid?: number;
  amount_due?: number;
  /** Before the customer balance; negative for a credit (a preview of a cheaper change). */
  total?: number;
  currency?: string;
  billing_reason?: string;
  metadata?: Record<string, string>;
  parent?: {
    type?: string;
    subscription_details?: {
      subscription?: string | null;
      metadata?: Record<string, string>;
    } | null;
  } | null;
  lines?: {
    data?: Array<{
      period?: { start?: number; end?: number };
      pricing?: { price_details?: { price?: string; product?: string } };
      /** Since basil: what the line comes from, and whether it is a proration. */
      parent?: {
        type?: string;
        subscription_item_details?: { proration?: boolean } | null;
        invoice_item_details?: { proration?: boolean } | null;
      } | null;
    }>;
  };
  hosted_invoice_url?: string;
  invoice_pdf?: string;
}

/**
 * Stripe's dispute statuses, folded to what the handler decides on. The
 * `warning_*` ones are early-fraud warnings and inquiries: the bank has taken
 * nothing yet, so nothing is withdrawn for them.
 */
function disputeStatusOf(status: string | undefined): NormalizedPaymentData['disputeStatus'] {
  switch (status) {
    case 'won': return 'won';
    case 'lost': return 'lost';
    case 'needs_response':
    case 'under_review': return 'open';
    case 'warning_closed': return 'closed';
    default: return 'inquiry';
  }
}

interface StripeCharge {
  id: string;
  amount?: number;
  amount_refunded?: number;
  refunded?: boolean;
  currency?: string;
  customer?: string | { id: string } | null;
  /** Only on webhook endpoints pinned to a version before 2025-03-31.basil. */
  invoice?: string | { id: string } | null;
  payment_intent?: string | { id: string } | null;
  metadata?: Record<string, string>;
}

interface StripeDispute {
  id: string;
  charge?: string | StripeCharge | null;
  amount?: number;
  currency?: string;
  status?: string;
}

interface StripeWebhookPayload {
  id: string;
  type: string;
  created: number;
  data?: {
    object?: Record<string, unknown>;
  };
}
