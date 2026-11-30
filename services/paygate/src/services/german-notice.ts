/**
 * ORDER S11 — § 309 Nr. 9 BGB: a German consumer's annual subscription may,
 * after its first term, be cancelled with at most one month's notice.
 *
 * When the operator switches it on (`STRIPE_DE_MONTHLY_NOTICE=true`, after
 * legal review) an ordinary cancellation of a YEARLY subscription whose
 * customer's billing address is in Germany and which is past its first term
 * does not wait for the end of the paid year: it ends one month from the
 * cancellation (or at the end of the year, if that is sooner), and the unused
 * rest of the year is refunded pro rata when it ends. Everything else is
 * cancelled to the end of the period, as before.
 */

export interface NoticeFacts {
  /** ISO 3166-1 alpha-2 of the customer's billing address, if known. */
  country: string | null;
  /** When the subscription first started. */
  startDate: Date;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
}

/** One calendar month after `from`, clamped to the last day of a shorter month. */
export function addOneMonth(from: Date): Date {
  const d = new Date(from.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 1);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/**
 * When a cancellation made `now` takes effect under the German rule, or null
 * when the rule does not apply (then the subscription ends with its period).
 */
export function germanNoticeEnd(facts: NoticeFacts, billingCycle: string | null, now: Date): Date | null {
  if (billingCycle !== 'yearly') return null;
  if ((facts.country ?? '').toUpperCase() !== 'DE') return null;
  // Past the first term: the current period began after the subscription did
  // (a day's tolerance for the provider's own rounding).
  if (facts.currentPeriodStart.getTime() - facts.startDate.getTime() < 86_400_000) return null;
  const notice = addOneMonth(now);
  return notice.getTime() < facts.currentPeriodEnd.getTime() ? notice : null;
}

/** The share of a paid term not used when it ends early: (end of term − ended) / term. */
export function unusedShare(periodStart: Date, periodEnd: Date, endedAt: Date): number {
  const term = periodEnd.getTime() - periodStart.getTime();
  if (term <= 0) return 0;
  const unused = periodEnd.getTime() - endedAt.getTime();
  return Math.min(1, Math.max(0, unused / term));
}
