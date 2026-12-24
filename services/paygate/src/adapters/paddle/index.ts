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
} from '@saas-stack/shared';
import { ProviderError } from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';
import { apiPath } from '../api-path.js';

interface PaddleAdapterConfig {
  apiKey: string;
  webhookSecret: string;
  environment: 'sandbox' | 'production';
}

/**
 * The stack's three proration names in Paddle's vocabulary. All three change
 * the plan now; they differ in when the prorated difference is billed.
 */
const PADDLE_PRORATION: Record<ProrationMode, string> = {
  prorated_immediately: 'prorated_immediately',
  at_next_billing: 'prorated_next_billing_period',
  none: 'do_not_bill',
};

export class PaddleAdapter implements BillingProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly webhookSecret: string;
  private readonly logger: Logger;

  constructor(config: PaddleAdapterConfig, logger: Logger) {
    this.apiKey = config.apiKey;
    this.webhookSecret = config.webhookSecret;
    this.logger = logger;
    this.baseUrl =
      config.environment === 'production'
        ? 'https://api.paddle.com'
        : 'https://sandbox-api.paddle.com';
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };

    this.logger.debug({ method, path }, 'Paddle API request');

    const response = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
      const errorBody = await response.text();
      this.logger.error({ method, path, status: response.status, errorBody }, 'Paddle API error');
      throw new ProviderError('paddle', `API error ${response.status}: ${errorBody}`, response.status >= 500 ? 502 : 400);
    }

    const json = await response.json() as { data: T };
    return json.data;
  }

  // ---- Products ----

  async createProduct(product: CreateProductInput): Promise<ProductResult> {
    const paddleProduct = await this.request<PaddleProduct>('POST', '/products', {
      name: product.name,
      description: product.description,
      tax_category: product.taxCategory ?? 'standard',
      custom_data: product.metadata,
    });
    return this.mapProduct(paddleProduct);
  }

  async updateProduct(productId: string, data: UpdateProductInput): Promise<ProductResult> {
    const body: Record<string, unknown> = {};
    if (data.name !== undefined) body.name = data.name;
    if (data.description !== undefined) body.description = data.description;
    if (data.metadata !== undefined) body.custom_data = data.metadata;

    const paddleProduct = await this.request<PaddleProduct>('PATCH', apiPath`/products/${productId}`, body);
    return this.mapProduct(paddleProduct);
  }

  async getProduct(productId: string): Promise<ProductResult> {
    const paddleProduct = await this.request<PaddleProduct>('GET', apiPath`/products/${productId}`);
    return this.mapProduct(paddleProduct);
  }

  async listProducts(): Promise<ProductResult[]> {
    const result = await this.request<PaddleProduct[]>('GET', '/products');
    return result.map((p) => this.mapProduct(p));
  }

  async archiveProduct(productId: string): Promise<void> {
    await this.request('PATCH', apiPath`/products/${productId}`, { status: 'archived' });
  }

  // ---- Prices ----

  async createPrice(productId: string, price: CreatePriceInput): Promise<PriceResult> {
    const body: Record<string, unknown> = {
      product_id: productId,
      description: `Price for ${productId}`,
      unit_price: {
        amount: price.amount,
        currency_code: price.currency,
      },
      quantity: { minimum: 1, maximum: 1 },
      custom_data: price.metadata,
    };

    if (price.type === 'recurring' && price.billingPeriod) {
      body.billing_cycle = {
        interval: price.billingPeriod === 'monthly' ? 'month' : 'year',
        frequency: 1,
      };
    }

    const paddlePrice = await this.request<PaddlePrice>('POST', '/prices', body);
    return this.mapPrice(paddlePrice);
  }

  async updatePrice(priceId: string, data: UpdatePriceInput): Promise<PriceResult> {
    const body: Record<string, unknown> = {};
    if (data.description !== undefined) body.description = data.description;
    if (data.metadata !== undefined) body.custom_data = data.metadata;

    const paddlePrice = await this.request<PaddlePrice>('PATCH', apiPath`/prices/${priceId}`, body);
    return this.mapPrice(paddlePrice);
  }

  async listPrices(productId: string): Promise<PriceResult[]> {
    const result = await this.request<PaddlePrice[]>('GET', apiPath`/prices?product_id=${productId}`);
    return result.map((p) => this.mapPrice(p));
  }

  async archivePrice(priceId: string): Promise<void> {
    await this.request('PATCH', apiPath`/prices/${priceId}`, { status: 'archived' });
  }

  // ---- Checkout (Paddle uses transactions) ----

  /**
   * Paddle is MERCHANT OF RECORD. Its own checkout collects the billing
   * address and the VAT id (it needs both to calculate and remit the tax it
   * is liable for), presents its own terms and the digital-goods withdrawal
   * acknowledgement, and issues the invoice in Paddle's name with Paddle's
   * VAT id. Every one of the Stripe compliance fields therefore has no
   * counterpart on a Paddle transaction — `locale` included: Paddle.js picks
   * the language in the browser. `termsUrl` and `locale` are accepted and
   * deliberately unused here.
   */
  async createCheckoutSession(input: CheckoutInput): Promise<CheckoutResult> {
    const body: Record<string, unknown> = {
      items: input.items.map((item) => ({
        price_id: item.priceId,
        quantity: item.quantity ?? 1,
      })),
      checkout: {
        url: input.successUrl,
      },
      custom_data: input.metadata,
    };

    if (input.customerId) {
      body.customer_id = input.customerId;
    } else if (input.customerEmail) {
      body.customer = { email: input.customerEmail };
    }

    const transaction = await this.request<PaddleTransaction>('POST', '/transactions', body);
    return {
      checkoutId: transaction.id,
      checkoutUrl: transaction.checkout?.url ?? '',
      expiresAt: transaction.checkout?.expires_at,
    };
  }

  // ---- Subscriptions ----

  async getSubscription(subscriptionId: string): Promise<SubscriptionResult> {
    const paddleSub = await this.request<PaddleSubscription>('GET', apiPath`/subscriptions/${subscriptionId}`);
    return this.mapSubscription(paddleSub);
  }

  async readSubscription(subscriptionId: string): Promise<NormalizedSubscriptionData | null> {
    try {
      return this.normalizeSubscriptionData(await this.request<Record<string, unknown>>('GET', apiPath`/subscriptions/${subscriptionId}`));
    } catch (err) {
      if (err instanceof ProviderError && err.message.includes('API error 404')) return null;
      throw err;
    }
  }

  async cancelSubscription(subscriptionId: string, effective: 'immediately' | 'end_of_period'): Promise<SubscriptionResult> {
    const body = {
      effective_from: effective === 'immediately' ? 'immediately' : 'next_billing_period',
    };
    const paddleSub = await this.request<PaddleSubscription>('POST', apiPath`/subscriptions/${subscriptionId}/cancel`, body);
    return this.mapSubscription(paddleSub);
  }

  async revertCancelSubscription(subscriptionId: string): Promise<SubscriptionResult> {
    // Paddle: set scheduled_change to null to remove a pending cancellation
    const paddleSub = await this.request<PaddleSubscription>('PATCH', apiPath`/subscriptions/${subscriptionId}`, {
      scheduled_change: null,
    });
    return this.mapSubscription(paddleSub);
  }

  async pauseSubscription(subscriptionId: string): Promise<SubscriptionResult> {
    const paddleSub = await this.request<PaddleSubscription>('POST', apiPath`/subscriptions/${subscriptionId}/pause`, {});
    return this.mapSubscription(paddleSub);
  }

  async resumeSubscription(subscriptionId: string): Promise<SubscriptionResult> {
    const paddleSub = await this.request<PaddleSubscription>('POST', apiPath`/subscriptions/${subscriptionId}/resume`, {
      effective_from: 'immediately',
    });
    return this.mapSubscription(paddleSub);
  }

  async updateSubscription(
    subscriptionId: string,
    newPriceId: string,
    options: UpdateSubscriptionOptions = {},
  ): Promise<SubscriptionResult> {
    const paddleSub = await this.request<PaddleSubscription>('PATCH', apiPath`/subscriptions/${subscriptionId}`, {
      items: [
        {
          price_id: newPriceId,
          quantity: 1,
        },
      ],
      proration_billing_mode: PADDLE_PRORATION[options.proration ?? 'prorated_immediately'],
    });
    return this.mapSubscription(paddleSub);
  }

  // ---- Customers ----

  async createCustomer(input: CreateCustomerInput): Promise<CustomerResult> {
    const paddleCustomer = await this.request<PaddleCustomer>('POST', '/customers', {
      email: input.email,
      name: input.name,
      custom_data: input.metadata,
    });
    return this.mapCustomer(paddleCustomer);
  }

  async getCustomer(customerId: string): Promise<CustomerResult> {
    const paddleCustomer = await this.request<PaddleCustomer>('GET', apiPath`/customers/${customerId}`);
    return this.mapCustomer(paddleCustomer);
  }

  async updateCustomer(customerId: string, data: UpdateCustomerInput): Promise<CustomerResult> {
    const body: Record<string, unknown> = {};
    if (data.name !== undefined) body.name = data.name;
    if (data.email !== undefined) body.email = data.email;
    if (data.metadata !== undefined) body.custom_data = data.metadata;

    const paddleCustomer = await this.request<PaddleCustomer>('PATCH', apiPath`/customers/${customerId}`, body);
    return this.mapCustomer(paddleCustomer);
  }

  async getCustomerPortalUrl(customerId: string, _returnUrl?: string): Promise<string> {
    const result = await this.request<{ urls: { portal: string } }>('GET', apiPath`/customers/${customerId}/portal-sessions`);
    return result.urls.portal;
  }

  // ---- Invoices ----

  async getTransactionInvoiceUrl(transactionId: string): Promise<string> {
    const result = await this.request<{ url: string }>('GET', apiPath`/transactions/${transactionId}/invoice`);
    return result.url;
  }

  // ---- Webhooks ----

  async verifyWebhookSignature(headers: Record<string, string>, body: string): Promise<boolean> {
    const signature = headers['paddle-signature'] ?? headers['Paddle-Signature'];
    if (!signature) {
      return false;
    }

    try {
      const parts = signature.split(';');
      let ts = '';
      let h1 = '';

      for (const part of parts) {
        const [key, value] = part.split('=');
        if (key === 'ts') ts = value;
        if (key === 'h1') h1 = value;
      }

      if (!ts || !h1) {
        return false;
      }

      // Replay window: reject webhooks whose signed timestamp is stale
      // (Paddle recommends ~5 seconds; we allow 5 minutes for clock skew).
      const tsNum = parseInt(ts, 10);
      const now = Math.floor(Date.now() / 1000);
      if (!Number.isFinite(tsNum) || Math.abs(now - tsNum) > 300) {
        this.logger.warn({ ts }, 'Paddle webhook timestamp outside replay window');
        return false;
      }

      const signedPayload = `${ts}:${body}`;
      const expectedSignature = crypto
        .createHmac('sha256', this.webhookSecret)
        .update(signedPayload)
        .digest('hex');

      return crypto.timingSafeEqual(
        Buffer.from(h1, 'hex'),
        Buffer.from(expectedSignature, 'hex'),
      );
    } catch (err) {
      this.logger.error({ err }, 'Webhook signature verification failed');
      return false;
    }
  }

  async parseWebhook(headers: Record<string, string>, body: string): Promise<WebhookEvent> {
    const isValid = await this.verifyWebhookSignature(headers, body);
    if (!isValid) {
      throw new ProviderError('paddle', 'Invalid webhook signature', 401);
    }

    const payload = JSON.parse(body) as PaddleWebhookPayload;
    const eventType = this.mapEventType(payload.event_type, payload.data as Record<string, unknown> | undefined);

    if (!eventType) {
      this.logger.debug({ paddleEvent: payload.event_type }, 'Ignoring unhandled Paddle event type');
      throw new ProviderError('paddle', `Unhandled event type: ${payload.event_type}`, 0);
    }

    const data = payload.data as Record<string, unknown>;
    const normalized = this.normalizeWebhookData(eventType, data);

    return {
      eventId: payload.event_id,
      eventType,
      occurredAt: payload.occurred_at,
      data,
      normalized,
    };
  }

  private normalizeWebhookData(
    eventType: WebhookEventType,
    data: Record<string, unknown>,
  ): NormalizedSubscriptionData | NormalizedPaymentData | undefined {
    if (eventType.startsWith('subscription.')) {
      return this.normalizeSubscriptionData(data);
    }
    if (eventType.startsWith('payment.')) {
      return this.normalizePaymentData(eventType, data);
    }
    return undefined;
  }

  private normalizeSubscriptionData(data: Record<string, unknown>): NormalizedSubscriptionData {
    const d = data as {
      id: string;
      customer_id: string;
      status: string;
      billing_cycle?: { interval: string };
      items?: Array<{
        price_id?: string;
        product_id?: string;
        price?: { id: string; product_id?: string; product?: { id: string }; billing_cycle?: { interval: string } };
        product?: { id: string };
        quantity: number;
      }>;
      current_billing_period?: { starts_at: string; ends_at: string };
      scheduled_change?: { action: string };
      custom_data?: Record<string, string>;
    };

    // Resolve billing cycle from top-level or item-level
    let billingCycle: 'monthly' | 'yearly' | undefined;
    if (d.billing_cycle?.interval) {
      billingCycle = d.billing_cycle.interval === 'year' ? 'yearly' : 'monthly';
    } else if (d.items?.[0]?.price?.billing_cycle?.interval) {
      billingCycle = d.items[0].price.billing_cycle.interval === 'year' ? 'yearly' : 'monthly';
    }

    return {
      subscriptionId: d.id,
      customerId: d.customer_id,
      status: d.status,
      billingCycle,
      items: (d.items ?? []).map((item) => ({
        priceId: item.price?.id ?? item.price_id ?? '',
        productId: item.product?.id ?? item.price?.product_id ?? item.price?.product?.id ?? item.product_id ?? '',
        quantity: item.quantity,
      })),
      currentPeriodStart: d.current_billing_period?.starts_at,
      currentPeriodEnd: d.current_billing_period?.ends_at,
      cancelAtPeriodEnd: d.scheduled_change?.action === 'cancel',
      metadata: d.custom_data,
      // Paddle.js opens a checkout with any custom data it is given.
      metadataFromBrowser: true,
    };
  }

  private normalizePaymentData(eventType: WebhookEventType, data: Record<string, unknown>): NormalizedPaymentData {
    if (eventType === 'payment.refunded' || eventType === 'payment.disputed') {
      // An adjustment names the transaction, subscription and customer it
      // acts on, and whether it is the whole amount or part of it. It
      // carries no custom_data of its own; the handler resolves the user
      // through the subscription or the customer.
      const d = data as unknown as PaddleAdjustment;
      return {
        transactionId: d.transaction_id ?? d.id,
        subscriptionId: d.subscription_id ?? undefined,
        customerId: d.customer_id ?? undefined,
        amount: d.totals?.total ?? '0',
        currency: d.currency_code ?? 'EUR',
        metadata: {},
        // A credit is no money given back: Paddle keeps it on the customer's
        // balance for the next payment, as it does after a cheaper plan.
        refundedInFull: d.type === 'full' && d.action !== 'credit',
        disputeStatus:
          d.action === 'chargeback' ? 'open'
          : d.action === 'chargeback_reverse' ? 'won'
          : d.action === 'chargeback_warning' ? 'inquiry'
          : undefined,
      };
    }

    const d = data as {
      id: string;
      subscription_id?: string;
      customer_id?: string;
      details?: { totals?: { total: string; currency_code: string } };
      custom_data?: Record<string, string>;
      origin?: string;
      billing_period?: { starts_at?: string; ends_at?: string } | null;
      items?: Array<{ price?: { id?: string; product_id?: string }; quantity?: number }>;
    };
    // A change, an extra charge or a new card is no billing period of its own.
    const covers = ['subscription_update', 'subscription_charge', 'subscription_payment_method_change'].includes(d.origin ?? '')
      ? undefined
      : d.billing_period;

    return {
      transactionId: d.id,
      subscriptionId: d.subscription_id,
      customerId: d.customer_id,
      items: (d.items ?? []).map((i) => ({ priceId: i.price?.id ?? '', quantity: i.quantity ?? 1 })),
      periodStart: covers?.starts_at,
      periodEnd: covers?.ends_at,
      billedProductId: covers ? d.items?.map((i) => i.price?.product_id).find(Boolean) : undefined,
      billingReason: d.origin,
      settlesPlanChange: d.origin === 'subscription_update',
      amount: d.details?.totals?.total ?? '0',
      currency: d.details?.totals?.currency_code ?? 'EUR',
      checkoutType: d.custom_data?.checkout_type,
      metadata: d.custom_data,
    };
  }

  private mapEventType(paddleEvent: string, obj?: Record<string, unknown>): WebhookEventType | null {
    // An adjustment is a refund, a credit, or a chargeback; only its `action`
    // says which, and a chargeback is money the bank took, not money given.
    // Most refunds are only requests when they are created (`pending_approval`)
    // and count from the update that approves them; everything else is final
    // when it is created.
    if (paddleEvent === 'adjustment.created' || paddleEvent === 'adjustment.updated') {
      const { action = '', status } = (obj ?? {}) as { action?: string; status?: string };
      const updated = paddleEvent === 'adjustment.updated';
      if (action === 'refund') return status === 'approved' || (!updated && !status) ? 'payment.refunded' : null;
      if (updated) return null;
      if (action.startsWith('chargeback')) return 'payment.disputed';
      return action === 'credit' ? 'payment.refunded' : null;
    }

    const eventMap: Record<string, WebhookEventType> = {
      'subscription.created': 'subscription.created',
      'subscription.activated': 'subscription.updated',
      'subscription.updated': 'subscription.updated',
      'subscription.canceled': 'subscription.cancelled',
      'subscription.paused': 'subscription.paused',
      'subscription.resumed': 'subscription.resumed',
      'transaction.completed': 'payment.succeeded',
      'transaction.payment_failed': 'payment.failed',
    };

    return eventMap[paddleEvent] ?? null;
  }

  // ---- Mappers ----

  private mapProduct(p: PaddleProduct): ProductResult {
    return {
      productId: p.id,
      name: p.name,
      description: p.description ?? undefined,
      status: p.status,
      metadata: p.custom_data ?? undefined,
      createdAt: p.created_at,
    };
  }

  private mapPrice(p: PaddlePrice): PriceResult {
    const billingPeriod = p.billing_cycle
      ? p.billing_cycle.interval === 'month'
        ? 'monthly' as const
        : 'yearly' as const
      : undefined;

    return {
      priceId: p.id,
      productId: p.product_id,
      amount: p.unit_price.amount,
      currency: p.unit_price.currency_code,
      type: p.billing_cycle ? 'recurring' : 'one_time',
      billingPeriod,
      status: p.status,
    };
  }

  private mapSubscription(s: PaddleSubscription): SubscriptionResult {
    const statusMap: Record<string, SubscriptionResult['status']> = {
      active: 'active',
      canceled: 'cancelled',
      paused: 'paused',
      past_due: 'past_due',
      trialing: 'trialing',
    };

    return {
      subscriptionId: s.id,
      customerId: s.customer_id,
      status: statusMap[s.status] ?? 'active',
      currentPeriodStart: s.current_billing_period?.starts_at,
      currentPeriodEnd: s.current_billing_period?.ends_at,
      cancelAtPeriodEnd: s.scheduled_change?.action === 'cancel',
      items: (s.items ?? []).map((item) => ({
        priceId: item.price?.id ?? item.price_id ?? '',
        productId: item.product?.id ?? item.product_id ?? '',
        quantity: item.quantity,
      })),
      createdAt: s.created_at,
    };
  }

  private mapCustomer(c: PaddleCustomer): CustomerResult {
    return {
      customerId: c.id,
      email: c.email,
      name: c.name ?? undefined,
      metadata: c.custom_data ?? undefined,
      createdAt: c.created_at,
    };
  }
}

// ---- Paddle API Types ----

interface PaddleProduct {
  id: string;
  name: string;
  description?: string;
  status: string;
  custom_data?: Record<string, string>;
  created_at: string;
}

interface PaddlePrice {
  id: string;
  product_id: string;
  description?: string;
  unit_price: {
    amount: string;
    currency_code: string;
  };
  billing_cycle?: {
    interval: string;
    frequency: number;
  };
  status: string;
  custom_data?: Record<string, string>;
}

interface PaddleTransaction {
  id: string;
  status: string;
  checkout?: {
    url: string;
    expires_at?: string;
  };
}

interface PaddleSubscription {
  id: string;
  customer_id: string;
  status: string;
  current_billing_period?: {
    starts_at: string;
    ends_at: string;
  };
  scheduled_change?: {
    action: string;
    effective_at?: string;
  };
  items: Array<{
    price_id?: string;
    product_id?: string;
    price?: { id: string };
    product?: { id: string };
    quantity: number;
  }>;
  created_at: string;
}

interface PaddleCustomer {
  id: string;
  email: string;
  name?: string;
  custom_data?: Record<string, string>;
  created_at: string;
}

/** A refund, credit or chargeback against a transaction (`adjustment.created`). */
interface PaddleAdjustment {
  id: string;
  action?: 'refund' | 'credit' | 'chargeback' | 'chargeback_reverse' | 'chargeback_warning' | 'credit_reverse' | string;
  type?: 'full' | 'partial' | string;
  transaction_id?: string;
  subscription_id?: string | null;
  customer_id?: string | null;
  currency_code?: string;
  totals?: { total?: string };
}

interface PaddleWebhookPayload {
  event_id: string;
  event_type: string;
  occurred_at: string;
  data: unknown;
}
