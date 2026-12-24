import { hasLiveProviderSubscription } from './purchase-guard.js';
import { unusedShare } from './german-notice.js';
import { storeDisplayName } from './store-links.js';

/**
 * BUYING A TIER ONCE WHILE A SUBSCRIPTION RUNS (order S23).
 *
 * A Stripe subscription ends at once, and the unused share of what its last
 * paid invoice took goes back to the original payment method — money, not a
 * balance credit, because after a one-time purchase no invoice comes that a
 * credit could ever be spent on. The customer is shown that amount BEFORE
 * confirming (`quoteOneTimeSwitch`), and the purchase confirmation states it.
 * A term a licence was issued for is the exception (`refundableShareNow`).
 *
 * A store subscription (App Store, Google Play) cannot be ended or refunded
 * by the stack. It keeps running to the end of its term; the page and the
 * mail say so, and that it is cancelled in the store.
 */

/** The share of a paid amount (minor units) not used: rounded down, never more than was paid. */
export function unusedRefundAmount(amountPaid: number, share: number): number {
  return Math.floor(Math.max(0, amountPaid) * Math.min(1, Math.max(0, share)));
}

export interface OneTimeSwitchQuote {
  /** A running Stripe subscription, which the purchase ends now. */
  subscription: null | {
    tier: string;
    billingCycle: string | null;
    endsNow: true;
    /** What goes back to the card, in major units; null when it cannot be said. */
    refund: { amount: string; currency: string } | null;
    /** The share of the paid term that is refunded, 0–1. */
    share: number;
  };
  /** A running store subscription, which the purchase does NOT end. */
  store: null | {
    source: 'apple' | 'google';
    storeName: string;
    tier: string;
    /** When it ends unless renewed (ISO), if the store said. */
    until: string | null;
    manageUrl: string | null;
  };
}

interface QuoteDeps {
  subscriptionService: {
    getSubscription(appId: string, userId: string): Promise<{
      tier: string;
      billingCycle?: string | null;
      providerSubscriptionId?: string | null;
      status?: string;
      currentPeriodStart?: Date | string | null;
      currentPeriodEnd?: Date | string | null;
    }>;
  };
  entitlements: {
    liveGrants(appId: string, userId: string, now?: Date): Promise<Array<{ source: string; kind: string; tier: string; expiresAt?: Date | null }>>;
    get(appId: string, userId: string): Promise<{ sources: Array<{ source: string; manageUrl?: string | null }> }>;
  };
  licences?: { getCurrent(appId: string, userId: string): Promise<TermLicence | null> };
  billingProvider?: {
    quoteUnusedTermRefund?(subscriptionId: string, share: number): Promise<{ amount: number; currency: string } | null>;
  };
}

/** The share of the running term a purchase NOW leaves unused; 0 without a known period. */
export function unusedShareNow(sub: { currentPeriodStart?: Date | string | null; currentPeriodEnd?: Date | string | null }, now: Date): number {
  if (!sub.currentPeriodStart || !sub.currentPeriodEnd) return 0;
  return unusedShare(new Date(sub.currentPeriodStart), new Date(sub.currentPeriodEnd), now);
}

type TermLicence = { plan: string; graceUntil: string };

/**
 * The share of the running term that goes back to the card. Nothing once a
 * licence has been issued for it: the customer holds a key that is verified
 * offline to the end of the term, so the term is delivered. An operator who
 * wants to refund it all the same does so at the provider.
 */
export function refundableShareNow(
  sub: Parameters<typeof unusedShareNow>[0] & { tier: string },
  licence: TermLicence | null | undefined,
  now: Date,
): number {
  return licence?.plan === sub.tier && new Date(licence.graceUntil) > now ? 0 : unusedShareNow(sub, now);
}

/** What buying once would do to what runs now. Read-only: nothing is ended or refunded. */
export async function quoteOneTimeSwitch(deps: QuoteDeps, appId: string, userId: string, now: Date = new Date()): Promise<OneTimeSwitchQuote> {
  const out: OneTimeSwitchQuote = { subscription: null, store: null };

  const sub = await deps.subscriptionService.getSubscription(appId, userId);
  if (hasLiveProviderSubscription(sub as never)) {
    const share = refundableShareNow(sub, await deps.licences?.getCurrent(appId, userId), now);
    let refund: { amount: string; currency: string } | null = null;
    if (share > 0 && deps.billingProvider?.quoteUnusedTermRefund) {
      const quoted = await deps.billingProvider.quoteUnusedTermRefund(sub.providerSubscriptionId!, share).catch(() => null);
      if (quoted && quoted.amount > 0) refund = { amount: (quoted.amount / 100).toFixed(2), currency: quoted.currency.toUpperCase() };
    }
    out.subscription = { tier: sub.tier, billingCycle: sub.billingCycle ?? null, endsNow: true, refund, share: Math.round(share * 10_000) / 10_000 };
  }

  const store = (await deps.entitlements.liveGrants(appId, userId, now))
    .find((g) => g.kind === 'subscription' && (g.source === 'apple' || g.source === 'google'));
  if (store) {
    const view = await deps.entitlements.get(appId, userId);
    out.store = {
      source: store.source as 'apple' | 'google',
      storeName: storeDisplayName(store.source),
      tier: store.tier,
      until: store.expiresAt ? new Date(store.expiresAt).toISOString() : null,
      manageUrl: view.sources.find((s) => s.source === store.source)?.manageUrl ?? null,
    };
  }
  return out;
}
