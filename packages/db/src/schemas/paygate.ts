import { pgTable, varchar, text, integer, boolean, decimal, timestamp, uuid, index, unique, uniqueIndex, check, primaryKey, jsonb, customType } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const subscriptions = pgTable(
  'subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    userId: uuid('user_id').notNull(),
    tier: varchar('tier', { length: 50 }).notNull(),
    status: varchar('status', { length: 20 }).notNull(),
    billingCycle: varchar('billing_cycle', { length: 10 }),
    currentPeriodStart: timestamp('current_period_start', { withTimezone: true }),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').default(false),
    providerSubscriptionId: varchar('provider_subscription_id', { length: 255 }),
    providerCustomerId: varchar('provider_customer_id', { length: 255 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    // The provider subscription an operator's plan change took this row OFF
    // (tier-change.ts). The row no longer follows its events, but it may run
    // on at the provider until the paid period ends, and an Art. 17 erasure
    // has to be able to end it and delete the customer object behind it --
    // which it cannot do from a row that has forgotten the id.
    detachedProviderSubscriptionId: varchar('detached_provider_subscription_id', { length: 255 }),
    // Set by the first payment we see for this subscription. The provider
    // gives no ordered signal for "this charge is the first one", so the
    // stack records the fact itself rather than guessing from a time window.
    initialChargeSeen: boolean('initial_charge_seen').notNull().default(false),
    // S11: the moment a German annual subscription cancelled with one month's
    // notice after its first term really ends. Set when the cancellation is
    // made, read when the provider ends it, to refund the rest pro rata.
    deNoticeEnd: timestamp('de_notice_end', { withTimezone: true }),
  },
  (table) => [
    unique('uq_subscriptions_app_user').on(table.appId, table.userId),
    index('idx_subscriptions_app_user').on(table.appId, table.userId),
    index('idx_subscriptions_provider').on(table.providerSubscriptionId),
  ],
);

export interface PlanPeriod {
  /** The provider subscription. */
  subscription: string;
  tier: string;
  cycle: 'monthly' | 'yearly';
  /** When the billing period began (ISO 8601, like the two below). */
  start: string;
  /** `granted` is meant to last from here … */
  from: string;
  /** … to here, the end of the billing period. */
  until: string;
  granted: number;
  /** Credits of a plan given back that had been spent; taken off the next ones. */
  owed: number;
}

export const creditBalances = pgTable(
  'credit_balances',
  {
    appId: varchar('app_id', { length: 50 }).notNull(),
    userId: uuid('user_id').notNull(),
    creditTypeId: varchar('credit_type_id', { length: 50 }).notNull(),
    tierBalance: integer('tier_balance').notNull().default(0),
    boughtBalance: integer('bought_balance').notNull().default(0),
    lastRefreshAt: timestamp('last_refresh_at', { withTimezone: true }),
    // What a plan has granted for the running billing period, so that a
    // period's credits come once and a plan change settles the difference
    // (credit-service.ts, settlePlanCredits). Added by migrations/007.
    planPeriod: jsonb('plan_period').$type<PlanPeriod>(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.appId, table.userId, table.creditTypeId] }),
    check('positive_tier_balance', sql`${table.tierBalance} >= 0`),
    check('positive_bought_balance', sql`${table.boughtBalance} >= 0`),
  ],
);

export const giftedCredits = pgTable(
  'gifted_credits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    userId: uuid('user_id').notNull(),
    creditTypeId: varchar('credit_type_id', { length: 50 }).notNull(),
    originalAmount: integer('original_amount').notNull(),
    remaining: integer('remaining').notNull(),
    description: text('description').notNull(),
    reason: varchar('reason', { length: 50 }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    giftedBy: varchar('gifted_by', { length: 255 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_gifted_app_user_type').on(table.appId, table.userId, table.creditTypeId),
    index('idx_gifted_expires').on(table.expiresAt),
    check('positive_remaining', sql`${table.remaining} >= 0`),
    check('positive_original_amount', sql`${table.originalAmount} > 0`),
  ],
);

export const creditTransactions = pgTable(
  'credit_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    userId: uuid('user_id').notNull(),
    creditTypeId: varchar('credit_type_id', { length: 50 }),
    balanceCategory: varchar('balance_category', { length: 20 }),
    type: varchar('type', { length: 30 }).notNull(),
    amount: integer('amount').notNull(),
    balanceAfter: integer('balance_after').notNull(),
    reason: varchar('reason', { length: 255 }),
    idempotencyKey: varchar('idempotency_key', { length: 255 }),
    providerReference: varchar('provider_reference', { length: 255 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_credit_txns_key').on(table.appId, table.userId, table.type, table.idempotencyKey, table.balanceCategory),
    index('idx_credit_txns_app_user').on(table.appId, table.userId),
    index('idx_credit_txns_created').on(table.createdAt),
  ],
);

export const financialTransactions = pgTable(
  'financial_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    userId: uuid('user_id').notNull(),
    type: varchar('type', { length: 30 }).notNull(),
    description: varchar('description', { length: 255 }),
    amountValue: decimal('amount_value', { precision: 10, scale: 2 }).notNull(),
    amountCurrency: varchar('amount_currency', { length: 3 }).notNull().default('EUR'),
    creditsAffected: integer('credits_affected'),
    status: varchar('status', { length: 20 }).notNull(),
    providerReference: varchar('provider_reference', { length: 255 }),
    providerData: jsonb('provider_data'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_fin_txns_app').on(table.appId),
    index('idx_fin_txns_app_user').on(table.appId, table.userId),
    index('idx_fin_txns_created').on(table.createdAt),
  ],
);

export const billingConfig = pgTable(
  'billing_config',
  {
    appId: varchar('app_id', { length: 50 }).notNull(),
    configType: varchar('config_type', { length: 20 }).notNull(),
    configKey: varchar('config_key', { length: 50 }).notNull(),
    displayName: jsonb('display_name'),
    billingName: varchar('billing_name', { length: 255 }),
    configData: jsonb('config_data').notNull(),
    providerProductId: varchar('provider_product_id', { length: 255 }),
    providerPriceIds: jsonb('provider_price_ids'),
    active: boolean('active').default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.appId, table.configType, table.configKey] }),
  ],
);

export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    provider: varchar('provider', { length: 30 }).notNull(),
    eventType: varchar('event_type', { length: 100 }).notNull(),
    providerEventId: varchar('provider_event_id', { length: 255 }),
    payload: jsonb('payload').notNull(),
    status: varchar('status', { length: 20 }).notNull().default('received'),
    errorMessage: text('error_message'),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('uq_webhook_events_provider_event').on(table.providerEventId),
    index('idx_webhook_events_app').on(table.appId),
    index('idx_webhook_events_status').on(table.status),
  ],
);

/**
 * The licence currently in force for one app/user pair.
 *
 * Issuance follows the subscription, so the row lives beside the subscription
 * rather than in platform_db: renewal overwrites it in place, which is what
 * makes the fetch endpoint able to answer "what is my licence *now*" without
 * the caller knowing anything about billing periods.
 *
 * `deliveredAt` is null when the licence was issued but not mailed — no SMTP
 * relay configured, or delivery failed. It is deliberately not a lie: the
 * licence is still fetchable.
 */
export const licenses = pgTable(
  'licenses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    userId: uuid('user_id').notNull(),
    holder: varchar('holder', { length: 255 }).notNull(),
    plan: varchar('plan', { length: 50 }).notNull(),
    licenseKey: text('license_key').notNull(),
    /** Mirror of the signed payload's entitlements, for admin surfaces. */
    entitlements: jsonb('entitlements').notNull().default({}),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    graceUntil: timestamp('grace_until', { withTimezone: true }).notNull(),
    deliveredTo: varchar('delivered_to', { length: 255 }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    /** The installation the licence is bound to: set by its first renewal with a cluster id. */
    clusterId: varchar('cluster_id', { length: 26 }),
    clusterBoundAt: timestamp('cluster_bound_at', { withTimezone: true }),
    /** The installation the last release freed; it may not bind again until the next release. */
    previousClusterId: varchar('previous_cluster_id', { length: 26 }),
    clusterReleasedAt: timestamp('cluster_released_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('uq_licenses_app_user').on(table.appId, table.userId),
    index('idx_licenses_app_user').on(table.appId, table.userId),
    index('idx_licenses_expires').on(table.expiresAt),
  ],
);

/**
 * One row per transactional mail the stack decided to send.
 *
 * A claim as much as a log: the row is inserted BEFORE the SMTP conversation
 * and the dedupe tuple is unique, so a webhook the provider retries and an
 * hourly reminder sweep cannot mail the same customer twice. A failed send
 * removes its own claim — a relay outage must not permanently suppress a mail
 * telling somebody their payment failed.
 */
export const mailDeliveries = pgTable(
  'mail_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    userId: uuid('user_id').notNull(),
    templateKey: varchar('template_key', { length: 60 }).notNull(),
    /** What makes "the same mail" the same: a provider event id, or a deadline. */
    dedupeKey: varchar('dedupe_key', { length: 255 }).notNull(),
    recipient: varchar('recipient', { length: 255 }),
    subject: text('subject'),
    /**
     * Which layer produced the template: 'app', 'defaults' or 'builtin'.
     * Written on the successful update, so it is only ever set on a 'sent' row.
     */
    origin: varchar('origin', { length: 20 }),
    /**
     * 'claimed' or 'sent', and nothing else. A row is inserted as 'claimed'
     * before the SMTP conversation and updated to 'sent' after it; a send that
     * FAILS deletes its own row rather than marking it, because the row is a
     * dedupe claim and leaving it behind would permanently suppress the retry.
     *
     * There is deliberately no `error_message` column. It existed, was declared
     * in two schemas, and was never written by anything -- the only code path
     * that has an error to record is the one that deletes the row. The failure
     * is in the paygate log instead ('Transactional mail could not be
     * delivered'), with the template key, the app, the user and which transport
     * failed.
     */
    status: varchar('status', { length: 24 }).notNull().default('claimed'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    /** The contract documents (key, version, sha256) that went out with the mail (order S22). */
    documents: jsonb('documents'),
  },
  (table) => [
    unique('uq_mail_deliveries_dedupe').on(table.appId, table.userId, table.templateKey, table.dedupeKey),
    index('idx_mail_deliveries_app_user').on(table.appId, table.userId),
    index('idx_mail_deliveries_created').on(table.createdAt),
  ],
);

/**
 * The language a customer chose at a checkout, per app.
 *
 * Step one of the order the stack picks a mail's language in (the Keycloak
 * `locale` attribute, the app's `email.defaultLocale` and English follow). It
 * lives here rather than on the subscription row because a customer who has
 * never paid has no row worth writing, and because the row is rewritten
 * wholesale by every provider event. Added by migrations/001.
 */
export const customerSettings = pgTable(
  'customer_settings',
  {
    appId: varchar('app_id', { length: 50 }).notNull(),
    userId: uuid('user_id').notNull(),
    locale: varchar('locale', { length: 35 }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.appId, table.userId] })],
);

/**
 * Entitlements that are not a Stripe subscription: a one-time purchase that
 * unlocks a tier for good, an App Store or a Google Play purchase.
 *
 * The Stripe subscription stays in `subscriptions`; `EntitlementService`
 * merges both into the one answer an app asks for. `external_id` is the
 * provider's handle — the invoice (or checkout session) of a one-time
 * purchase, Apple's originalTransactionId, Google's purchase token — and is
 * unique per source, which is what makes a re-reported purchase idempotent.
 */
export const entitlementGrants = pgTable(
  'entitlement_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    userId: uuid('user_id').notNull(),
    /** one_time | apple | google */
    source: varchar('source', { length: 20 }).notNull(),
    tier: varchar('tier', { length: 50 }).notNull(),
    /** lifetime | subscription */
    kind: varchar('kind', { length: 20 }).notNull(),
    /** active | grace | billing_retry | expired | revoked */
    status: varchar('status', { length: 20 }).notNull(),
    billingCycle: varchar('billing_cycle', { length: 10 }),
    productId: varchar('product_id', { length: 255 }),
    externalId: text('external_id').notNull(),
    latestTransactionId: varchar('latest_transaction_id', { length: 255 }),
    /** purchased | family_shared (Apple's inAppOwnershipType) */
    ownership: varchar('ownership', { length: 20 }),
    /** Whose share of a family's purchase this is, as Apple names the member. */
    memberId: varchar('member_id', { length: 255 }),
    environment: varchar('environment', { length: 20 }),
    autoRenew: boolean('auto_renew'),
    /** Null for a lifetime grant. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** Google refunds a purchase not acknowledged within three days. */
    acknowledged: boolean('acknowledged').notNull().default(true),
    amountValue: decimal('amount_value', { precision: 10, scale: 2 }),
    amountCurrency: varchar('amount_currency', { length: 3 }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokeReason: varchar('revoke_reason', { length: 255 }),
    /** When the store signed or answered the state this row holds; an older one is not applied. */
    stateAt: timestamp('state_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('uq_entitlement_grants_source_external').on(table.source, table.externalId),
    index('idx_entitlement_grants_app_user').on(table.appId, table.userId),
    index('idx_entitlement_grants_ack').on(table.source, table.acknowledged),
  ],
);

/**
 * Every submission of the public cancellation page (§ 312k BGB) — the proof
 * that a cancellation was received, when, and what was done about it.
 */
export const cancellationRequests = pgTable(
  'cancellation_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    name: varchar('name', { length: 255 }).notNull(),
    email: varchar('email', { length: 320 }).notNull(),
    /** ordinary | extraordinary */
    kind: varchar('kind', { length: 20 }).notNull(),
    reason: text('reason'),
    contractRef: varchar('contract_ref', { length: 255 }),
    locale: varchar('locale', { length: 10 }),
    userId: uuid('user_id'),
    /** cancelled | already_cancelled | store_managed | not_found | failed */
    outcome: varchar('outcome', { length: 30 }).notNull(),
    details: jsonb('details').notNull().default({}),
  },
  (table) => [
    index('idx_cancellation_requests_app').on(table.appId, table.receivedAt),
    index('idx_cancellation_requests_user').on(table.userId),
  ],
);

/** Entitlement-change webhooks to apps, retried by the sweep. */
export const appWebhookOutbox = pgTable(
  'app_webhook_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    userId: uuid('user_id'),
    event: varchar('event', { length: 60 }).notNull(),
    payload: jsonb('payload').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    gaveUpAt: timestamp('gave_up_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_app_webhook_outbox_due').on(table.deliveredAt, table.gaveUpAt, table.nextAttemptAt),
  ],
);

/** An invoice sold to an organisation, paid by bank transfer, and its status. */
export const orgInvoices = pgTable(
  'org_invoices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    providerInvoiceId: varchar('provider_invoice_id', { length: 255 }).notNull(),
    providerCustomerId: varchar('provider_customer_id', { length: 255 }),
    status: varchar('status', { length: 30 }).notNull(),
    organisation: jsonb('organisation').notNull(),
    buyerReference: varchar('buyer_reference', { length: 255 }),
    amountDue: decimal('amount_due', { precision: 12, scale: 2 }),
    amountPaid: decimal('amount_paid', { precision: 12, scale: 2 }),
    currency: varchar('currency', { length: 3 }),
    dueDate: timestamp('due_date', { withTimezone: true }),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    hostedInvoiceUrl: text('hosted_invoice_url'),
    pdfUrl: text('pdf_url'),
    number: varchar('number', { length: 100 }),
    metadata: jsonb('metadata').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('uq_org_invoices_provider').on(table.providerInvoiceId),
    index('idx_org_invoices_app').on(table.appId, table.createdAt),
  ],
);

/**
 * The stack's order page in front of the payment page (order S21): Stripe
 * cannot label a subscription's button with the obligation to pay, so the
 * contract is concluded on the stack's page, whose button can. One row per
 * checkout: what was offered, and when "order with obligation to pay" was
 * pressed. Added by migrations/002.
 */
export const checkoutOrders = pgTable(
  'checkout_orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: varchar('app_id', { length: 50 }).notNull(),
    userId: uuid('user_id').notNull(),
    /** subscription | one_time | credits | change (a running subscription onto another tier or cycle) */
    kind: varchar('kind', { length: 20 }).notNull(),
    tier: varchar('tier', { length: 50 }),
    creditPack: varchar('credit_pack', { length: 50 }),
    billingCycle: varchar('billing_cycle', { length: 10 }),
    amountValue: decimal('amount_value', { precision: 10, scale: 2 }),
    amountCurrency: varchar('amount_currency', { length: 3 }),
    locale: varchar('locale', { length: 35 }),
    termsUrl: text('terms_url'),
    providerSessionId: varchar('provider_session_id', { length: 255 }).notNull(),
    providerSessionUrl: text('provider_session_url').notNull(),
    cancelUrl: text('cancel_url'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    confirmedIpHash: varchar('confirmed_ip_hash', { length: 64 }),
    // A change (005-change-orders.sql): the provider's preview, frozen when
    // the order was made. For it, providerSessionId is the subscription being
    // changed and providerSessionUrl where the customer goes afterwards.
    previousTier: varchar('previous_tier', { length: 50 }),
    previousCycle: varchar('previous_cycle', { length: 10 }),
    prorationDate: timestamp('proration_date', { withTimezone: true }),
    dueNow: decimal('due_now', { precision: 10, scale: 2 }),
    nextBillingAt: timestamp('next_billing_at', { withTimezone: true }),
    failure: text('failure'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_checkout_orders_app_user').on(table.appId, table.userId),
    index('idx_checkout_orders_session').on(table.providerSessionId),
  ],
);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

/**
 * One version of an app's contract document, fetched once from the app's
 * `documentUrl` and kept, so every confirmation of that version attaches the
 * same bytes (order S22). Added by migrations/003; the PDF set from a text,
 * Markdown or HTML original by migrations/004 (order S25).
 */
export const legalDocumentArchive = pgTable(
  'legal_document_archive',
  {
    appId: varchar('app_id', { length: 50 }).notNull(),
    docKey: varchar('doc_key', { length: 64 }).notNull(),
    version: varchar('version', { length: 64 }).notNull(),
    sourceUrl: text('source_url').notNull(),
    contentType: varchar('content_type', { length: 100 }).notNull(),
    filename: varchar('filename', { length: 255 }).notNull(),
    content: bytea('content').notNull(),
    sha256: varchar('sha256', { length: 64 }).notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
    // Order S25: the PDF set from a text, Markdown or HTML original — what
    // the confirmation attaches. NULL when the original is a PDF itself.
    pdf: bytea('pdf'),
    pdfSha256: varchar('pdf_sha256', { length: 64 }),
    pdfRenderedAt: timestamp('pdf_rendered_at', { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.appId, table.docKey, table.version] })],
);
