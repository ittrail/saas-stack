/**
 * THE CATALOGUE AS DECLARED: one card per product variant.
 *
 * The pricing widget used to put one global monthly/yearly toggle over every
 * tier, with a fixed "Save ~17%" beside it, and show the yearly view as a
 * per-month figure with no unit in the headline and the amount actually
 * billed in small print. That misstated what Demo App sells — a tier sold only
 * by the year, a tier sold both ways at a 30 % saving, the same tier once —
 * and the operator asked for the variants as declared:
 *
 *   no price                 → a free card
 *   annual only              → "49,99 € / Jahr", no switch
 *   monthly only             → "5,99 € / Monat", no switch
 *   monthly + annual         → one card with its OWN switch; the yearly side
 *                              shows the billed amount big, "≈ 4,17 € / Monat"
 *                              small, and the saving computed for that tier
 *   + oneTimePrice           → an extra card "<Tier> einmalig"
 *
 * Pure functions plus the HTML fragments both `<saas-pricing>` and
 * `<saas-pricing-card>` render, so the two cannot drift apart.
 */
import type { BillingConfigItem } from './store';
import { t } from './i18n';
import { configCurrency, escapeHtml, formatMoney } from './util';

/** The widget's word for a billing cycle. The billing API says `yearly`. */
export type Cycle = 'monthly' | 'annual';

export interface TierPrices {
  monthly: string | null;
  annual: string | null;
  once: string | null;
}

export type CardKind = 'free' | 'subscription' | 'once';

export interface CatalogueCard {
  tier: BillingConfigItem;
  /** The tier's position in the sorted catalogue: upgrades, downgrades and lifetime cover are by tier. */
  tierIdx: number;
  kind: CardKind;
  prices: TierPrices;
  /** The cycles a subscription card is sold on, monthly first. Empty for free and once cards. */
  cycles: Cycle[];
}

/**
 * A price is declared when it is a non-empty string — the same test PayGate
 * applies when it creates the provider's prices, so a card exists exactly
 * when something can be bought for it.
 */
function declared(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function tierPrices(configData: Record<string, unknown> | null | undefined): TierPrices {
  const data = configData || {};
  return {
    monthly: declared(data.monthlyPrice),
    annual: declared(data.annualPrice),
    once: declared(data.oneTimePrice),
  };
}

/** Whole cents, or null for anything that is not a positive amount. */
function cents(value: string | null | undefined): number | null {
  const n = Number.parseFloat(String(value ?? ''));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

/**
 * What a year saves against twelve months, in whole percent, rounded DOWN:
 * `1 − annual / (12 × monthly)`. Zero when either price is missing or the
 * year saves nothing.
 *
 * Computed in integer cents: in floating point 1 − 96/120 is 0.19999…, and
 * rounding that down would advertise 19 % for a saving of exactly 20 %.
 */
export function savingPercent(monthly: string | null | undefined, annual: string | null | undefined): number {
  const m = cents(monthly);
  const a = cents(annual);
  if (m === null || a === null) return 0;
  const twelve = 12 * m;
  if (a >= twelve) return 0;
  return Math.floor(((twelve - a) * 100) / twelve);
}

/**
 * The cards for an already-sorted catalogue. A tier's cards sit together: its
 * subscription (or free) card first, then its one-time card.
 */
export function catalogueCards(sortedTiers: BillingConfigItem[]): CatalogueCard[] {
  const cards: CatalogueCard[] = [];
  sortedTiers.forEach((tier, tierIdx) => {
    const prices = tierPrices(tier.config_data as Record<string, unknown>);
    const cycles: Cycle[] = [];
    if (prices.monthly) cycles.push('monthly');
    if (prices.annual) cycles.push('annual');
    if (cycles.length > 0) {
      cards.push({ tier, tierIdx, kind: 'subscription', prices, cycles });
    } else if (!prices.once) {
      // Free means NO price at all. A tier sold only by the year used to read
      // "Free" here, with no Buy button, because it had no monthly price.
      cards.push({ tier, tierIdx, kind: 'free', prices, cycles });
    }
    if (prices.once) cards.push({ tier, tierIdx, kind: 'once', prices, cycles: [] });
  });
  return cards;
}

export interface PriceText {
  /** The headline amount, already formatted (not escaped). */
  amount: string;
  /** What the amount is per: "/ Jahr", "/ Monat", "einmalig" — or empty for free. */
  unit: string;
  /** The small line under it. */
  sub: string;
}

/**
 * What a card says its price is, for the cycle it shows. `cycle` is read only
 * for a subscription card, and only from the cycles it is sold on.
 */
export function priceText(card: CatalogueCard, cycle: Cycle, locale: string): PriceText {
  // The currency the tier is actually sold in, never a hardcoded euro sign.
  const currency = configCurrency(card.tier.config_data);
  const { prices } = card;
  if (card.kind === 'free') {
    return { amount: t('pricing.free'), unit: '', sub: t('pricing.forever') };
  }
  if (card.kind === 'once') {
    return { amount: formatMoney(prices.once, currency, locale), unit: t('pricing.unitOnce'), sub: t('pricing.onceSub') };
  }
  const shown = card.cycles.includes(cycle) ? cycle : card.cycles[0];
  if (shown === 'annual') {
    const perMonth = Number.parseFloat(prices.annual ?? '') / 12;
    return {
      amount: formatMoney(prices.annual, currency, locale),
      unit: t('pricing.unitYear'),
      sub: Number.isFinite(perMonth) ? t('pricing.perMonthApprox', { price: formatMoney(perMonth, currency, locale) }) : '',
    };
  }
  return { amount: formatMoney(prices.monthly, currency, locale), unit: t('pricing.unitMonth'), sub: t('pricing.billedMonthly') };
}

/** The cycle a subscription card shows when nothing else decided it. */
export function defaultCycle(card: CatalogueCard): Cycle {
  return card.cycles[0] ?? 'monthly';
}

// ── HTML fragments ─────────────────────────────────────────────────────
//
// The `part` names are a public styling contract (docs/widgets.md): an app's
// stylesheet reaches into the shadow DOM through them, and renaming one
// silently drops that app's styling.

/** The price, its unit and the line under it. */
export function priceHtml(text: PriceText, cycleClass: string): string {
  return `
        <div class="price" part="price"><span class="price-amount price-${cycleClass}">${escapeHtml(text.amount)}</span>${
    text.unit ? `<span class="price-unit" part="price-unit">${escapeHtml(text.unit)}</span>` : ''
  }</div>
        <div class="price-sub" part="price-sub">${text.sub ? escapeHtml(text.sub) : '&nbsp;'}</div>`;
}

/** The tier's declared features, in the reader's language. */
export function featuresHtml(tier: BillingConfigItem, locale: string): string {
  const features = ((tier.config_data || {}).features || []) as Array<Record<string, string>>;
  return `<ul class="features" part="features">${features
    .map((f) => `<li>${escapeHtml(f[locale] || f['en'] || '')}</li>`)
    .join('')}</ul>`;
}

/**
 * The row above the price. A tier sold both ways gets its switch and its own
 * saving; a tier sold one way says which; free and once cards keep the row
 * empty so the prices of a row of cards stay level.
 *
 * `interactive` false renders the switch as a plain label of the shown cycle
 * (`<saas-pricing-card>`, whose cycle is its `billing-cycle` attribute).
 */
export function cycleRowHtml(card: CatalogueCard, shown: Cycle, interactive = true): string {
  if (card.kind !== 'subscription') return '<div class="cycle-row" aria-hidden="true"></div>';
  const label = (c: Cycle) => t(c === 'annual' ? 'toggle.annual' : 'toggle.monthly');
  if (card.cycles.length < 2 || !interactive) {
    const only = card.cycles.length < 2 ? card.cycles[0] : shown;
    return `<div class="cycle-row"><span class="cycle-fixed">${escapeHtml(label(only))}</span></div>`;
  }
  const key = escapeHtml(card.tier.config_key);
  const saving = savingPercent(card.prices.monthly, card.prices.annual);
  const option = (c: Cycle) =>
    `<button type="button" class="cycle-opt${c === shown ? ' active' : ''}" data-tier="${key}" data-set-cycle="${c}" aria-pressed="${c === shown}">${escapeHtml(label(c))}</button>`;
  return `<div class="cycle-row">
          <div class="cycle-switch" part="cycle-switch" role="group" aria-label="${escapeHtml(t('plan.billingCycle'))}">${option('monthly')}${option('annual')}</div>
          ${saving > 0 ? `<span class="save-badge" part="saving" data-testid="saving">${escapeHtml(t('pricing.save', { percent: String(saving) }))}</span>` : ''}
        </div>`;
}

/** The card's title: a one-time card of a tier that is also subscribed to says so. */
export function cardTitle(card: CatalogueCard, name: string): string {
  const alsoSubscribed = Boolean(card.prices.monthly || card.prices.annual);
  return card.kind === 'once' && alsoSubscribed ? t('pricing.onceTitle', { plan: name }) : name;
}
