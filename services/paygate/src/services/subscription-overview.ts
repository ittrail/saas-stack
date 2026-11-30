/**
 * The decisions behind the operator's cross-app subscriptions table, without
 * the database or the gateway.
 *
 * Until this existed the stack had no listing of subscriptions at all: the
 * answers were per person (the directory's row) or per app (an app's user
 * list, two clicks deep), and "how many paying customers are there, and what
 * do they pay a month" was a psql session. What is decided here: which
 * provider the operator is looking at and whether it is in test or live mode
 * (the Stripe dashboard link differs), what a free-text query means, and what
 * a row is worth a month.
 */

export type ProviderMode = 'test' | 'live';

export interface ProviderView {
  name: 'stripe' | 'paddle';
  mode: ProviderMode;
}

/**
 * Test or live, from what the process was configured with.
 *
 * Stripe puts the mode in the key itself (`sk_test_…`, `sk_live_…`, and the
 * restricted `rk_…` keys the same way); Paddle names an environment. The
 * portal turns this into a dashboard URL, and a link that opened the live
 * dashboard for a sandbox subscription would say "no such subscription" to
 * an operator who then goes looking for a data problem.
 */
export function providerMode(
  provider: 'stripe' | 'paddle',
  config: { stripeSecretKey?: string; paddleEnvironment?: string },
): ProviderMode {
  if (provider === 'stripe') {
    return /^(sk|rk)_live_/.test(config.stripeSecretKey ?? '') ? 'live' : 'test';
  }
  return config.paddleEnvironment === 'production' ? 'live' : 'test';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What an operator typed into the search box, classified. */
export type QueryKind =
  | { kind: 'user_id'; value: string }
  | { kind: 'provider_id'; value: string }
  | { kind: 'search'; value: string }
  | { kind: 'none' };

/**
 * A uuid is the stack's own user id; a provider handle is recognised by its
 * prefix (Stripe's `sub_`/`cus_`, Paddle's `sub_`/`ctm_`); everything else
 * is a person — an address or a name — and is resolved through the gateway's
 * directory, because PayGate deliberately stores no address of anybody.
 */
export function classifyQuery(raw: string | undefined): QueryKind {
  const value = (raw ?? '').trim();
  if (!value) return { kind: 'none' };
  if (UUID_RE.test(value)) return { kind: 'user_id', value: value.toLowerCase() };
  if (/^(sub|cus|ctm)_[A-Za-z0-9]+$/.test(value)) return { kind: 'provider_id', value };
  return { kind: 'search', value };
}

export interface TierPrice {
  monthly?: number;
  annual?: number;
  currency: string;
}

/** `<appId>/<tier>` → what the app declared for it, as numbers. */
export function tierPriceIndex(
  rows: Array<{ appId: string; configKey: string; configData: unknown }>,
): Map<string, TierPrice> {
  const out = new Map<string, TierPrice>();
  for (const row of rows) {
    const data = (row.configData ?? {}) as { monthlyPrice?: string; annualPrice?: string; currency?: string };
    const monthly = Number.parseFloat(data.monthlyPrice ?? '');
    const annual = Number.parseFloat(data.annualPrice ?? '');
    out.set(`${row.appId}/${row.configKey}`, {
      monthly: Number.isFinite(monthly) ? monthly : undefined,
      annual: Number.isFinite(annual) ? annual : undefined,
      currency: (data.currency ?? 'EUR').toUpperCase(),
    });
  }
  return out;
}

/** The statuses under which a provider goes on charging. */
const LIVE = new Set(['active', 'trialing', 'past_due']);

export interface RevenueRow {
  appId: string;
  tier: string;
  billingCycle: string | null;
  status: string;
  /** Whether a provider subscription stands behind the row. A granted plan has none and pays nothing. */
  hasProvider: boolean;
}

/**
 * What one row is worth a month, in the tier's currency.
 *
 * "MRR-ish", and honestly so: it is the declared price, not what the
 * provider invoiced after tax, coupons and proration. A yearly plan counts a
 * twelfth of its annual price; a plan on a tier the app does not price, or
 * a row with no provider subscription behind it, counts nothing; a paused
 * or cancelled plan counts nothing.
 */
export function monthlyRevenueOf(row: RevenueRow, price: TierPrice | undefined): number {
  if (!price || !row.hasProvider || !LIVE.has(row.status)) return 0;
  if (row.billingCycle === 'yearly') return price.annual !== undefined ? price.annual / 12 : 0;
  return price.monthly ?? 0;
}

export interface AppSummary {
  appId: string;
  /** Every row the filter matched, whatever its state. */
  subscriptions: number;
  /** Rows a provider is still charging for. */
  live: number;
  /** Rows scheduled to end at the period end. */
  cancelling: number;
  paused: number;
  /** Rounded to cents. */
  mrr: number;
  currency: string;
}

export interface RevenueGroup extends RevenueRow {
  cancelAtPeriodEnd: boolean;
  count: number;
}

/** Per app, from grouped counts — never from a page of rows. */
export function summarise(groups: RevenueGroup[], prices: Map<string, TierPrice>): AppSummary[] {
  const byApp = new Map<string, AppSummary>();
  for (const g of groups) {
    const price = prices.get(`${g.appId}/${g.tier}`);
    const entry = byApp.get(g.appId) ?? {
      appId: g.appId,
      subscriptions: 0,
      live: 0,
      cancelling: 0,
      paused: 0,
      mrr: 0,
      currency: price?.currency ?? 'EUR',
    };
    entry.subscriptions += g.count;
    if (g.hasProvider && LIVE.has(g.status)) entry.live += g.count;
    if (g.cancelAtPeriodEnd && LIVE.has(g.status)) entry.cancelling += g.count;
    if (g.status === 'paused') entry.paused += g.count;
    // A cancelling plan still pays until the period ends, so it stays in.
    entry.mrr += monthlyRevenueOf(g, price) * g.count;
    if (price?.currency && entry.currency === 'EUR' && price.currency !== 'EUR') entry.currency = price.currency;
    byApp.set(g.appId, entry);
  }
  return [...byApp.values()]
    .map((s) => ({ ...s, mrr: Math.round(s.mrr * 100) / 100 }))
    .sort((a, b) => a.appId.localeCompare(b.appId));
}
