export interface Money {
  amount: string;
  currency: string;
}

export interface CreateProductInput {
  name: string;
  description?: string;
  taxCategory?: string;
  metadata?: Record<string, string>;
  /** The whole card-statement text for this product's subscription charges (statement-descriptor.ts). */
  statementDescriptor?: string;
}

export interface UpdateProductInput {
  name?: string;
  description?: string;
  metadata?: Record<string, string>;
  /** As on create; null removes it, and the account's default applies again. */
  statementDescriptor?: string | null;
}

export interface ProductResult {
  productId: string;
  name: string;
  description?: string;
  status: string;
  metadata?: Record<string, string>;
  createdAt: string;
}

export interface CreatePriceInput {
  amount: string;
  currency: string;
  billingPeriod?: 'monthly' | 'yearly';
  type: 'recurring' | 'one_time';
  metadata?: Record<string, string>;
}

export interface UpdatePriceInput {
  description?: string;
  metadata?: Record<string, string>;
}

export interface PriceResult {
  priceId: string;
  productId: string;
  amount: string;
  currency: string;
  type: 'recurring' | 'one_time';
  billingPeriod?: 'monthly' | 'yearly';
  status: string;
}

export interface CheckoutInput {
  customerId?: string;
  customerEmail?: string;
  items: Array<{
    priceId: string;
    quantity?: number;
  }>;
  successUrl: string;
  cancelUrl?: string;
  metadata?: Record<string, string>;
  /**
   * BCP 47 tag the customer's browser reported (`de`, `de-AT`, `en-GB`).
   * Drives the language of the hosted page AND of the legal wording the stack
   * puts on it (the withdrawal waiver, the terms consent). Unset lets the
   * provider pick from the browser.
   */
  locale?: string;
  /**
   * The document the customer is agreeing to. Resolved by paygate from the
   * app's declared consents, with the operator's default as the fallback;
   * shown as a link beside the consent checkbox where the provider allows one.
   */
  termsUrl?: string;
}

/**
 * How a plan change settles the difference between the old price and the new.
 *
 * The stack's three names, mapped per provider by the adapter. NONE of them
 * defers the change itself: the customer is on the new plan the moment the
 * call returns. What differs is WHEN the prorated difference is billed —
 * now, on the next invoice, or never.
 */
export type ProrationMode = 'prorated_immediately' | 'at_next_billing' | 'none';

export interface UpdateSubscriptionOptions {
  /** Defaults to `prorated_immediately` in every adapter. */
  proration?: ProrationMode;
  /**
   * The moment the proration is computed for, in Unix seconds. A change the
   * customer ordered from a preview is made with the preview's moment, so
   * the amount charged is the amount the order page showed.
   */
  prorationDate?: number;
}

/**
 * What a change of a running subscription to another price costs, before it
 * is made (the order step for a plan change). Amounts are in major units, as
 * strings, in the subscription's currency.
 */
export interface SubscriptionChangePreview {
  /**
   * What the change invoices at once: the new price for the rest of the
   * period less the unused part of the old one. NEGATIVE when the change is
   * cheaper: that much is credited to the customer's next invoices.
   */
  dueNow: string;
  currency: string;
  /** When the subscription bills next after the change, ISO 8601. */
  nextBillingAt: string | null;
  /** The moment the preview was computed for; the change must use the same. */
  prorationDate: number;
}

export interface CheckoutResult {
  checkoutId: string;
  checkoutUrl: string;
  expiresAt?: string;
}

export interface SubscriptionResult {
  subscriptionId: string;
  customerId: string;
  /** `incomplete`: the first payment never went through. `unpaid`: the provider gave up collecting. */
  status: 'active' | 'cancelled' | 'paused' | 'past_due' | 'trialing' | 'incomplete' | 'unpaid';
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd: boolean;
  items: Array<{
    priceId: string;
    productId: string;
    quantity: number;
  }>;
  createdAt: string;
}

export interface OneTimeChargeInput {
  customerId: string;
  priceId: string;
  quantity?: number;
}

export interface ChargeResult {
  chargeId: string;
  status: string;
  amount: Money;
}

export interface CreateCustomerInput {
  email: string;
  name?: string;
  metadata?: Record<string, string>;
}

export interface UpdateCustomerInput {
  name?: string;
  email?: string;
  metadata?: Record<string, string>;
}

export interface CustomerResult {
  customerId: string;
  email: string;
  name?: string;
  metadata?: Record<string, string>;
  createdAt: string;
}

export interface NormalizedSubscriptionData {
  subscriptionId: string;
  customerId: string;
  status: string;
  billingCycle?: 'monthly' | 'yearly';
  items: Array<{ priceId: string; productId: string; quantity: number }>;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd?: boolean;
  /** A cancellation scheduled for a moment before the period end (S11). */
  cancelAt?: string;
  metadata?: Record<string, string>;
  /** The metadata can be set in the browser that opened the checkout (Paddle.js): it says who, never what. */
  metadataFromBrowser?: boolean;
}

export interface NormalizedPaymentData {
  transactionId: string;
  subscriptionId?: string;
  customerId?: string;
  amount: string;
  currency: string;
  checkoutType?: string;
  metadata?: Record<string, string>;
  /**
   * What was paid for, when the event lists it. It then decides what is
   * unlocked, whatever the metadata says.
   */
  items?: Array<{ priceId: string; quantity: number }>;
  /** The billing period the payment covers, when the provider says (ISO 8601). */
  periodStart?: string;
  periodEnd?: string;
  /** The product whose period the payment covers, when the provider says. */
  billedProductId?: string;
  /** Why the provider raised it: first charge, renewal, plan change, manual. */
  billingReason?: string;
  /**
   * The payment settles a plan change and does not say whether a new billing
   * period began with it (Paddle). The subscription has to be read for that.
   */
  settlesPlanChange?: boolean;
  /**
   * `payment.refunded` only: whether the whole charge came back. A partial
   * refund records money and withdraws nothing; a full one withdraws what the
   * charge paid for. Unknown is treated as partial.
   */
  refundedInFull?: boolean;
  /**
   * `payment.disputed` only. `open` is a chargeback the bank has taken the
   * money for; `inquiry` is an early warning with nothing taken yet; `won`,
   * `lost` and `closed` are how it ended.
   */
  disputeStatus?: 'open' | 'inquiry' | 'won' | 'lost' | 'closed';
}

export type WebhookEventType =
  | 'subscription.created'
  | 'subscription.updated'
  | 'subscription.cancelled'
  | 'subscription.paused'
  | 'subscription.resumed'
  | 'payment.succeeded'
  | 'payment.failed'
  | 'payment.refunded'
  | 'payment.disputed'
  /** An invoice sold to an organisation was paid, voided or written off (S14). */
  | 'org_invoice.updated';

export interface WebhookEvent {
  eventId: string;
  eventType: WebhookEventType;
  occurredAt: string;
  data: Record<string, unknown>;
  normalized?: NormalizedSubscriptionData | NormalizedPaymentData;
}

export interface BillingProvider {
  createProduct(product: CreateProductInput): Promise<ProductResult>;
  updateProduct(productId: string, data: UpdateProductInput): Promise<ProductResult>;
  getProduct(productId: string): Promise<ProductResult>;
  listProducts(): Promise<ProductResult[]>;
  archiveProduct(productId: string): Promise<void>;

  createPrice(productId: string, price: CreatePriceInput): Promise<PriceResult>;
  updatePrice(priceId: string, data: UpdatePriceInput): Promise<PriceResult>;
  listPrices(productId: string): Promise<PriceResult[]>;
  archivePrice(priceId: string): Promise<void>;

  createCheckoutSession(input: CheckoutInput): Promise<CheckoutResult>;

  getSubscription(subscriptionId: string): Promise<SubscriptionResult>;
  /**
   * The subscription as it stands now, in the shape a webhook event carries;
   * null when the provider does not know it. Neither Stripe nor Paddle
   * promises to deliver events in order, so an event is taken as the news THAT
   * something changed, and what it changed to is read.
   */
  readSubscription?(subscriptionId: string): Promise<NormalizedSubscriptionData | null>;
  /**
   * `prorate` (immediately only): credit the unused part of the period to the
   * customer — what a one-time purchase that replaces a running subscription
   * owes them (order S10). A provider that cannot ignores it.
   */
  cancelSubscription(subscriptionId: string, effective: 'immediately' | 'end_of_period', opts?: { prorate?: boolean }): Promise<SubscriptionResult>;
  revertCancelSubscription(subscriptionId: string): Promise<SubscriptionResult>;
  pauseSubscription(subscriptionId: string): Promise<SubscriptionResult>;
  resumeSubscription(subscriptionId: string): Promise<SubscriptionResult>;
  updateSubscription(
    subscriptionId: string,
    newPriceId: string,
    options?: UpdateSubscriptionOptions,
  ): Promise<SubscriptionResult>;
  /**
   * The account's shortened card-statement descriptor ("OPERATOR"), which an
   * app's suffix is appended to (statement-descriptor.ts). Optional, and null
   * when the account has none: a provider without one simply names no app.
   */
  statementDescriptorPrefix?(): Promise<string | null>;
  /**
   * What `updateSubscription(subscriptionId, newPriceId)` with immediate
   * proration would invoice, without making the change. Optional: a provider
   * without it gets no order step for plan changes, and its stack keeps
   * changing plans in place.
   */
  previewSubscriptionChange?(
    subscriptionId: string,
    newPriceId: string,
    opts?: { prorationDate?: number },
  ): Promise<SubscriptionChangePreview>;

  createCustomer(input: CreateCustomerInput): Promise<CustomerResult>;
  getCustomer(customerId: string): Promise<CustomerResult>;
  updateCustomer(customerId: string, data: UpdateCustomerInput): Promise<CustomerResult>;

  /**
   * Delete the provider's customer object -- the name, the address, the
   * payment method it holds -- as the last step of an Art. 17 erasure.
   * Stripe's `DELETE /v1/customers/:id` does this and cancels whatever
   * subscriptions the customer still has. Optional: a merchant of record
   * (Paddle) keeps its own customer records for its own invoices and offers
   * no delete, and an erasure then reports that the object stays.
   */
  deleteCustomer?(customerId: string): Promise<void>;

  /**
   * Put the seller's legal footer (legal name, VAT id) on a customer that the
   * provider created behind the stack's back — Stripe Checkout mints the
   * customer itself, so the first place the stack sees them is a webhook.
   * Idempotent and best-effort; a provider that is merchant of record
   * (Paddle) writes its own invoices and leaves this undefined.
   *
   * `locale` is the checkout's language: the customer's receipts, invoices
   * and portal follow it from then on, unless they already have one.
   */
  ensureCustomerInvoiceDefaults?(customerId: string, opts?: { locale?: string }): Promise<void>;

  /**
   * Order S11 (German monthly notice after the first term). What decides it:
   * the customer's billing country and the subscription's start and current
   * period. Optional: a provider without it simply never applies the rule.
   */
  subscriptionNoticeFacts?(subscriptionId: string): Promise<{
    country: string | null;
    startDate: string;
    currentPeriodStart: string;
    currentPeriodEnd: string;
  }>;
  /** End the subscription at `at`, with no proration of its own (the stack refunds). */
  cancelSubscriptionAt?(subscriptionId: string, at: Date): Promise<SubscriptionResult>;
  /** Withdraw a cancellation scheduled with `cancelSubscriptionAt`. */
  clearScheduledCancel?(subscriptionId: string): Promise<SubscriptionResult>;
  /**
   * Refund `share` (0–1) of what the subscription's latest invoice took.
   * Returns what was refunded, in minor units.
   */
  refundUnusedTerm?(subscriptionId: string, share: number, reason: string): Promise<{ amount: number; currency: string } | null>;
  /** What `refundUnusedTerm` would refund for `share`, refunding nothing (order S23). Minor units. */
  quoteUnusedTermRefund?(subscriptionId: string, share: number): Promise<{ amount: number; currency: string } | null>;

  /**
   * Make sure the provider's self-service billing portal is configured at
   * all: Stripe refuses to open a portal session on an account that has no
   * default portal configuration. Creates a minimal one (payment method,
   * invoices, cancel, invoice address) when none exists. Returns what it
   * found or made, or null for a provider with nothing to configure.
   */
  ensureBillingPortalConfiguration?(): Promise<{ id: string; created: boolean } | null>;

  /**
   * `returnUrl` must be absolute — Stripe rejects a relative return_url.
   * Paddle derives the return target from its own dashboard config and ignores it.
   */
  getCustomerPortalUrl(customerId: string, returnUrl?: string): Promise<string>;

  getTransactionInvoiceUrl(transactionId: string): Promise<string>;

  parseWebhook(headers: Record<string, string>, body: string): Promise<WebhookEvent>;
  verifyWebhookSignature(headers: Record<string, string>, body: string): Promise<boolean>;
}
