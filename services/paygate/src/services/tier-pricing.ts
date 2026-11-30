/**
 * What a tier can be bought as, decided in one place.
 *
 * Three questions used to be answered ad hoc wherever they came up, and each
 * place answered them a little differently:
 *
 * - **Is this tier free?** The pricing widget said "no monthly price, so
 *   free", which turned a plan sold only by the year into a free plan with no
 *   Buy button. A tier is free only when it has NO price at all — monthly,
 *   yearly or one-time.
 * - **Which cycle is it sold on?** A tier with only a yearly price is bought,
 *   changed onto, upgraded and downgraded yearly, whatever cycle the caller
 *   asked for. The caller's choice is honoured only where it is a real choice.
 * - **Is it on the public price list?** `listed: false` keeps a tier off the
 *   catalogue and the widgets (a promotion sold with the app's own codes); it
 *   is still sold through the app-key checkout.
 */

export type RecurringCycle = 'monthly' | 'yearly';

/** The provider price ids a tier row holds, keyed `monthly`, `yearly`, `once`. */
export function priceIdsOf(providerPriceIds: unknown): Record<string, string> {
  if (!providerPriceIds || typeof providerPriceIds !== 'object' || Array.isArray(providerPriceIds)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(providerPriceIds as Record<string, unknown>)) {
    if (typeof value === 'string' && value !== '') out[key] = value;
  }
  return out;
}

/** The declared amounts on a tier's `config_data`. */
export function declaredAmounts(configData: unknown): { monthly?: string; yearly?: string; once?: string } {
  const data = (configData && typeof configData === 'object' ? configData : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v : undefined);
  return { monthly: str(data.monthlyPrice), yearly: str(data.annualPrice), once: str(data.oneTimePrice) };
}

/** Free = no price of any kind, declared or at the provider. */
export function isPricelessTier(configData: unknown, providerPriceIds: unknown): boolean {
  const ids = priceIdsOf(providerPriceIds);
  const amounts = declaredAmounts(configData);
  return !ids.monthly && !ids.yearly && !ids.once && !amounts.monthly && !amounts.yearly && !amounts.once;
}

/** The recurring cycles a tier can actually be billed on. */
export function recurringCycles(providerPriceIds: unknown): RecurringCycle[] {
  const ids = priceIdsOf(providerPriceIds);
  const cycles: RecurringCycle[] = [];
  if (ids.monthly) cycles.push('monthly');
  if (ids.yearly) cycles.push('yearly');
  return cycles;
}

/**
 * The cycle a purchase or a change onto this tier runs on.
 *
 * A tier sold ONLY by the year runs yearly whatever was requested: its
 * pricing card shows the annual price in the monthly view too, and every
 * button on it buys or changes onto the yearly price. Every other case keeps
 * the request, so asking for a yearly price a monthly-only tier does not have
 * is still refused by the caller rather than quietly sold monthly.
 */
export function tierCycle(providerPriceIds: unknown, requested: RecurringCycle): RecurringCycle {
  const cycles = recurringCycles(providerPriceIds);
  if (cycles.length === 1 && cycles[0] === 'yearly') return 'yearly';
  return requested;
}

/** A tier with a yearly price and no monthly one. */
export function isAnnualOnlyTier(providerPriceIds: unknown): boolean {
  const cycles = recurringCycles(providerPriceIds);
  return cycles.length === 1 && cycles[0] === 'yearly';
}

/** Whether the tier is on the public catalogue. Absent means listed. */
export function isListedTier(configData: unknown): boolean {
  const data = (configData && typeof configData === 'object' ? configData : {}) as Record<string, unknown>;
  return data.listed !== false;
}

/** The tier a provider price id belongs to, among an app's tier rows. */
export function tierForPrice<T extends { configKey: string; providerPriceIds: unknown }>(
  rows: T[],
  priceId: string,
): { row: T; interval: 'monthly' | 'yearly' | 'once' } | null {
  for (const row of rows) {
    const ids = priceIdsOf(row.providerPriceIds);
    for (const interval of ['monthly', 'yearly', 'once'] as const) {
      if (ids[interval] === priceId) return { row, interval };
    }
    // Rows written before `yearly` was the key some callers said `annual`.
    if (ids.annual === priceId) return { row, interval: 'yearly' };
  }
  return null;
}

/**
 * The rank of a tier: its position in the app's declared list, later is
 * higher. The declaration is the only place an app states the order of its
 * plans (free before paid, cheap before dear), and it is stamped on every
 * row as `sortOrder` by convergence. A row without one ranks lowest.
 */
export function tierRankOf(configData: unknown): number {
  const data = (configData && typeof configData === 'object' ? configData : {}) as Record<string, unknown>;
  return typeof data.sortOrder === 'number' ? data.sortOrder : -1;
}
