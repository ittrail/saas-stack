import { AppError } from '@saas-stack/shared';

/**
 * NO SECOND SUBSCRIPTION THROUGH A CHECKOUT.
 *
 * A checkout always creates a NEW subscription at the provider. For a customer
 * who already pays for one that is a second subscription beside the first:
 * the customer pays twice, and the superseded-subscription guard in the
 * webhook handler only cancels the old one after the new one has been paid
 * for. The widget has never offered it — it changes the plan in place — but
 * the app-key checkout did, and an app that sells from its own pages reached
 * it for every returning customer.
 *
 * So every checkout of a subscription first asks this, and a customer with a
 * live paid subscription is answered `409 already_subscribed` with the link to
 * the plan page, deep-linked to the change they were trying to make. The plan
 * page confirms it there and the provider prorates it, as it always has.
 */

/** Statuses after which a provider subscription is no longer billing. */
const OVER = new Set(['cancelled', 'canceled', 'expired', 'incomplete_expired']);

export interface SubscriptionView {
  tier: string;
  status: string;
  providerSubscriptionId: string | null | undefined;
}

/** A provider subscription that is not over — including one set to end, one past due and a paused one. */
export function hasLiveProviderSubscription(sub: SubscriptionView): boolean {
  return Boolean(sub.providerSubscriptionId) && !OVER.has(sub.status);
}

/**
 * Statuses in which the customer HAS what the subscription sells. `past_due`
 * is one of them: the provider is still retrying the payment. A paused
 * subscription is not (nobody pays for it until it is resumed), nor is one
 * whose first payment never went through (`incomplete`) or whose retries are
 * used up (`unpaid`).
 */
const GIVES_ITS_TIER = new Set(['active', 'trialing', 'past_due']);

/** A provider subscription that unlocks its tier now. Narrower than `hasLiveProviderSubscription`. */
export function givesPaidTier(sub: SubscriptionView): boolean {
  return Boolean(sub.providerSubscriptionId) && GIVES_ITS_TIER.has(sub.status);
}

/**
 * The hosted plan page, optionally pre-selecting a change.
 *
 * `?tier=&cycle=` is read by the page and handed to the pricing widget, which
 * shows the change for the customer to confirm. Nothing is changed by opening
 * the link.
 */
export function planPageUrl(
  portalUrl: string | undefined,
  appId: string,
  preselect: { tier?: string; cycle?: 'monthly' | 'yearly' } = {},
): string | undefined {
  if (!portalUrl) return undefined;
  const base = `${portalUrl.replace(/\/$/, '')}/apps/${encodeURIComponent(appId)}/plan`;
  const params = new URLSearchParams();
  if (preselect.tier) params.set('tier', preselect.tier);
  if (preselect.cycle) params.set('cycle', preselect.cycle);
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

/**
 * The stack's public cancellation page for one app (order S6, § 312k BGB):
 * no sign-in, in four languages. Every renewal reminder links it.
 */
export function cancelPageUrl(portalUrl: string | undefined, appId: string): string | undefined {
  if (!portalUrl) return undefined;
  return `${portalUrl.replace(/\/$/, '')}/apps/${encodeURIComponent(appId)}/cancel`;
}

/**
 * Where a customer who already pays is sent to make the change they tried to
 * buy. The order step for exactly that change, when the stack has one: the
 * order page with "Zahlungspflichtig bestellen" (2026-10-25). Otherwise it is
 * the plan page with the change preselected, as before.
 */
export function changeUrl(
  orderStepUrl: string | null | undefined,
  portalUrl: string | undefined,
  appId: string,
  wanted: { tier: string; cycle: 'monthly' | 'yearly' },
): string | undefined {
  if (orderStepUrl) return `${orderStepUrl}?${new URLSearchParams({ tier: wanted.tier, cycle: wanted.cycle }).toString()}`;
  return planPageUrl(portalUrl, appId, wanted);
}

/** The refusal itself. Lowercase code: it is what apps match on (order S2). */
export class AlreadySubscribedError extends AppError {
  constructor(details: { manageUrl?: string; tier: string; source: string; storeName?: string }) {
    super(
      details.source === 'stripe'
        ? `This customer already has a paid subscription (${details.tier}); change it on the plan page instead of starting a second one.`
        : `This customer already has a paid subscription (${details.tier}) through ${details.storeName ?? details.source}; it is managed there.`,
      409,
      'already_subscribed',
      details,
    );
  }
}
