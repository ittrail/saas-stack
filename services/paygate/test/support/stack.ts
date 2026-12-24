import crypto from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { billingConfig } from '@saas-stack/db';
import type { BillingProvider, Logger } from '@saas-stack/shared';
import { StripeAdapter } from '../../src/adapters/stripe/index.js';
import { PaddleAdapter } from '../../src/adapters/paddle/index.js';
import { webhookRoutes } from '../../src/routes/webhooks.js';
import { CreditService } from '../../src/services/credit-service.js';
import { EntitlementService } from '../../src/services/entitlement-service.js';
import { SubscriptionService } from '../../src/services/subscription-service.js';
import { createTestDatabase, type TestDatabase } from './database.js';

/**
 * PayGate's own services on a real database, behind the real webhook route,
 * with a provider that exists only in the test: every request the adapter
 * makes is answered by `provider.reply`, and nothing leaves the process.
 */

export const APP = 'testapp';
export const USER = '00000000-0000-4000-8000-000000000001';

export interface ProviderCall { method: string; path: string; query: URLSearchParams; form: URLSearchParams; json: unknown; headers: Record<string, string> }
export type Reply = (call: ProviderCall) => unknown;

/** An answer other than 200. */
export class HttpAnswer {
  constructor(readonly status: number, readonly body: unknown = {}) {}
}

export interface LogLine { level: string; message: string; fields: unknown }

export function recordingLogger(): { logger: Logger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const at = (level: string) => (fields: unknown, message?: string) => {
    lines.push({ level, message: typeof fields === 'string' ? fields : (message ?? ''), fields });
  };
  const logger = { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error'), child: () => logger } as unknown as Logger;
  return { logger, lines };
}

/** Tiers as a registration writes them: free, basic, pro, with one credit type. */
const TIERS = [
  { key: 'free', configData: { sortOrder: 0, listed: true } },
  { key: 'basic', product: 'prod_basic', prices: { monthly: 'price_basic_m', yearly: 'price_basic_y' }, configData: { sortOrder: 1, listed: true, monthlyPrice: '10.00', annualPrice: '100.00', currency: 'EUR', credits: [{ id: 'render', addOnSubscription: 50, monthlyReload: 100, monthlyCap: 200, annualReload: 1200, annualCap: 1200 }] } },
  { key: 'pro', product: 'prod_pro', prices: { monthly: 'price_pro_m', yearly: 'price_pro_y' }, configData: { sortOrder: 2, listed: true, monthlyPrice: '30.00', annualPrice: '300.00', currency: 'EUR', credits: [{ id: 'render', addOnSubscription: 50, monthlyReload: 300, monthlyCap: 600, annualReload: 3600, annualCap: 3600 }] } },
  { key: 'lifetime', product: 'prod_life', prices: { once: 'price_life' }, configData: { sortOrder: 3, listed: true, oneTimePrice: '149.00', currency: 'EUR' } },
];

export interface TestStack {
  database: TestDatabase;
  db: TestDatabase['db'];
  billing: BillingProvider;
  subscriptions: SubscriptionService;
  credits: CreditService;
  entitlements: EntitlementService;
  app: FastifyInstance;
  provider: { reply: Reply; calls: ProviderCall[] };
  /** `current` is what the customer holds; a withdrawal ends it. */
  licences: { issued: Array<{ userId: string; plan: string; currentPeriodEnd: Date | null }>; withdrawn: string[]; current: { plan: string; expiresAt: string; graceUntil: string } | null };
  mails: Array<Record<string, unknown>>;
  log: LogLine[];
  /** Deliver a provider event through the real route, signed. */
  deliver(event: Record<string, unknown>, path?: string): Promise<{ status: number; body: unknown }>;
  /** Deliver a Stripe event about a subscription that is, when it is asked about, what the event says. */
  report(type: string, subscription: Record<string, unknown>, over?: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
  tierRows(): Promise<Array<{ configKey: string; configData: unknown; providerPriceIds: unknown }>>;
  close(): Promise<void>;
}

export async function startTestStack(kind: 'stripe' | 'paddle' = 'stripe'): Promise<TestStack> {
  const database = await createTestDatabase();
  const { db } = database;
  const { logger, lines } = recordingLogger();

  const provider: TestStack['provider'] = { reply: () => ({}), calls: [] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const raw = typeof init?.body === 'string' ? init.body : '';
    let json: unknown;
    try { json = raw ? JSON.parse(raw) : undefined; } catch { /* a form */ }
    const call: ProviderCall = {
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname.replace(/^\/v1/, ''),
      query: url.searchParams,
      form: new URLSearchParams(json === undefined ? raw : ''),
      json,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    provider.calls.push(call);
    const answer = await provider.reply(call);
    const status = answer instanceof HttpAnswer ? answer.status : 200;
    const body = answer instanceof HttpAnswer ? answer.body : kind === 'paddle' ? { data: answer } : answer;
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const billing: BillingProvider = kind === 'stripe'
    ? new StripeAdapter({ secretKey: 'sk_test_x', webhookSecret: 'whsec_x' }, logger)
    : new PaddleAdapter({ apiKey: 'k', webhookSecret: 'whsec_x', environment: 'sandbox' }, logger);

  await db.insert(billingConfig).values([
    ...TIERS.map((t) => ({
      appId: APP, configType: 'tier', configKey: t.key, displayName: { en: t.key }, configData: t.configData,
      providerProductId: t.product ?? null, providerPriceIds: t.prices ?? null,
    })),
    { appId: APP, configType: 'credit_type', configKey: 'render', displayName: { en: 'Render' }, configData: {} },
    { appId: APP, configType: 'credit_pack', configKey: 'small', displayName: { en: 'Small pack' }, configData: { price: '5.00', currency: 'EUR', credits: [{ id: 'render', amount: 500 }] }, providerProductId: 'prod_pack', providerPriceIds: { once: 'price_pack' } },
    { appId: APP, configType: 'settings', configKey: 'defaults', configData: { tierAfterRegistration: 'free' } },
  ]);

  const subscriptions = new SubscriptionService(db, logger);
  const credits = new CreditService(db, logger);
  const entitlements = new EntitlementService(db, subscriptions, { portalUrl: 'https://auth.example.test' }, logger);
  const licences: TestStack['licences'] = { issued: [], withdrawn: [], current: null };
  const licenseService = {
    issueForSubscription: async (i: { userId: string; plan: string; currentPeriodEnd: Date | null }) => { licences.issued.push(i); return null; },
    withdraw: async (_appId: string, _userId: string, reason: string) => { licences.withdrawn.push(reason); licences.current = null; return true; },
    getCurrent: async () => licences.current,
  };
  const mails: Array<Record<string, unknown>> = [];
  const notifications = {
    notify: async (m: Record<string, unknown>) => { mails.push(m); return 'sent'; },
    planDisplayName: async (_appId: string, tier: string) => tier,
    creditTypeName: async (_appId: string, id: string) => id,
    tierRank: async (_appId: string, tier: string) => TIERS.findIndex((t) => t.key === tier),
  };

  const app = Fastify();
  await app.register(webhookRoutes, {
    db, billingProvider: billing, creditService: credits, subscriptionService: subscriptions,
    licenseService: licenseService as never, notifications: notifications as never, logger, entitlements,
  });

  const stack: TestStack = {
    database, db, billing, subscriptions, credits, entitlements, app, provider, licences, mails, log: lines,
    async deliver(event, path = `/webhooks/${kind}`) {
      const body = JSON.stringify(event);
      const t = Math.floor(Date.now() / 1000);
      const mac = (payload: string) => crypto.createHmac('sha256', 'whsec_x').update(payload).digest('hex');
      const headers = kind === 'stripe'
        ? { 'stripe-signature': `t=${t},v1=${mac(`${t}.${body}`)}` }
        : { 'paddle-signature': `ts=${t};h1=${mac(`${t}:${body}`)}` };
      const res = await app.inject({ method: 'POST', url: path, headers: { ...headers, 'content-type': 'application/json' }, payload: body });
      return { status: res.statusCode, body: res.json() as unknown };
    },
    report(type, subscription, over) {
      provider.reply = () => subscription;
      return stack.deliver(stripeEvent(type, subscription, over));
    },
    async tierRows() {
      return (await db.select().from(billingConfig)).filter((r) => r.configType === 'tier');
    },
    async close() {
      globalThis.fetch = realFetch;
      await app.close();
      await database.close();
    },
  };
  return stack;
}

// ---- Stripe's objects, as the API has shaped them since 2025-03-31.basil ----

export const DAY = 86_400;
let sequence = 0;
export const nextId = (prefix: string): string => `${prefix}_${String(++sequence).padStart(4, '0')}`;

export function stripeSubscription(over: Record<string, unknown> = {}, item: Record<string, unknown> = {}): Record<string, unknown> {
  const start = Math.floor(Date.now() / 1000) - 10 * DAY;
  const tier = (item.tier as string | undefined) ?? 'basic';
  const interval = (item.interval as string | undefined) ?? 'month';
  return {
    id: 'sub_1', object: 'subscription', customer: 'cus_1', status: 'active', cancel_at_period_end: false, cancel_at: null,
    pause_collection: null, created: start,
    metadata: { app_id: APP, user_id: USER, checkout_type: 'subscription', tier_key: tier },
    items: { data: [{
      id: 'si_1', quantity: 1,
      current_period_start: (item.start as number | undefined) ?? start,
      current_period_end: (item.end as number | undefined) ?? start + 30 * DAY,
      price: { id: `price_${tier}_${interval === 'year' ? 'y' : 'm'}`, product: `prod_${tier}`, currency: 'eur', active: true, recurring: { interval } },
    }] },
    ...over,
  };
}

export function stripeEvent(type: string, object: Record<string, unknown>, over: Record<string, unknown> = {}): Record<string, unknown> {
  const { previous_attributes, ...rest } = over;
  return {
    id: nextId('evt'), object: 'event', type, created: Math.floor(Date.now() / 1000),
    data: { object, ...(previous_attributes ? { previous_attributes } : {}) },
    ...rest,
  };
}

/** A paid invoice of a subscription. `lines` default to one that bills the whole period. */
export function stripeInvoice(over: Record<string, unknown> = {}, lines?: Array<Record<string, unknown>>): Record<string, unknown> {
  const start = Math.floor(Date.now() / 1000) - 10 * DAY;
  return {
    id: nextId('in'), object: 'invoice', customer: 'cus_1', amount_paid: 1000, amount_due: 1000, currency: 'eur', status: 'paid',
    billing_reason: 'subscription_cycle', metadata: {},
    parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1', metadata: { app_id: APP, user_id: USER, checkout_type: 'subscription', tier_key: 'basic' } } },
    lines: { data: lines ?? [invoiceLine({ start, end: start + 30 * DAY })] },
    ...over,
  };
}

export function invoiceLine(input: { start: number; end: number; amount?: number; tier?: string; interval?: 'month' | 'year'; proration?: boolean }): Record<string, unknown> {
  const tier = input.tier ?? 'basic';
  return {
    amount: input.amount ?? 1000,
    period: { start: input.start, end: input.end },
    pricing: { type: 'price_details', price_details: { price: `price_${tier}_${input.interval === 'year' ? 'y' : 'm'}`, product: `prod_${tier}` } },
    parent: { type: 'subscription_item_details', subscription_item_details: { proration: input.proration ?? false, subscription: 'sub_1' } },
  };
}
