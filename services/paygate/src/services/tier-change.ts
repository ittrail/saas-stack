import { AppError, NotFoundError } from '@saas-stack/shared';
import { priceIdsOf, tierCycle } from './tier-pricing.js';

/**
 * The decision behind a tier change, without the database or the provider.
 *
 * `SubscriptionService.change()` used to refuse any tier that carries no
 * provider price — `NotFoundError('Price')` — which made three things an
 * operator has to do impossible from anywhere on the stack: move a customer
 * back to free after a refund, grant the house `admin`/`unlimited` tier, and
 * downgrade somebody from the user directory. A plan nobody pays for has no
 * price to put on the provider subscription; what it has instead is the END
 * of that subscription, and a row that stops belonging to it.
 */

export type Effective = 'end_of_period' | 'immediately';

export interface TierChangeOptions {
  /**
   * Whether a tier WITHOUT a provider price may be the target. Only the
   * operator's route says yes: from a customer's own plan page a move to
   * free is a cancellation, which the page already offers, and letting a
   * user-scoped call write a paid-for period away would be self-harm the
   * stack invited.
   */
  allowPriceless?: boolean;
  /** When the provider subscription ends. The default keeps the period the customer has paid for. */
  effective?: Effective;
  /**
   * The moment the provider prorates for, in Unix seconds: the one an order
   * step's preview was computed for (checkout-orders.ts), so the change
   * charges what the customer was shown.
   */
  prorationDate?: number;
}

/** The slice of a subscription row the decision reads. */
export interface RowView {
  tier: string;
  status: string;
  providerSubscriptionId: string | null | undefined;
  providerCustomerId: string | null | undefined;
  cancelAtPeriodEnd: boolean;
  cancelledAt?: Date | string | null;
  detachedProviderSubscriptionId?: string | null;
}

export interface TierConfigView {
  configKey: string;
  providerPriceIds: unknown;
}

/** What `createOrUpdate` is handed for a priceless change. */
export interface DetachedRow {
  tier: string;
  status: 'active';
  billingCycle: undefined;
  currentPeriodStart: undefined;
  currentPeriodEnd: undefined;
  cancelAtPeriodEnd: false;
  providerSubscriptionId: undefined;
  providerCustomerId: string | undefined;
  /** Set when the row bears any trace of a provider subscription, still running or not — the detachment marker `rowDetachedFrom` reads. */
  cancelledAt: Date | undefined;
  /**
   * The provider subscription the row was taken off, kept for the erasure:
   * with "paid period runs out" it goes on at the provider until then, and
   * an Art. 17 request in the meantime has to be able to end it. Kept for
   * an immediate end too — the provider's events for it still name it, and
   * the erasure's payload redaction finds them by exactly this handle.
   */
  detachedProviderSubscriptionId: string | undefined;
}

export type TierChangePlan =
  /** `billingCycle` is the one the change runs on: a tier sold only yearly is changed onto yearly. */
  | { kind: 'priced'; priceId: string; billingCycle: 'monthly' | 'yearly' }
  | { kind: 'priceless'; cancelProvider: Effective | null; row: DetachedRow };

const OVER = new Set(['cancelled', 'canceled', 'expired', 'incomplete_expired']);

export function planTierChange(
  sub: RowView,
  tierConfig: TierConfigView,
  billingCycle: 'monthly' | 'yearly',
  options: TierChangeOptions,
): TierChangePlan {
  const priceIds = priceIdsOf(tierConfig.providerPriceIds);
  const hasRecurringPrice = Boolean(priceIds.monthly || priceIds.yearly);

  const live = Boolean(sub.providerSubscriptionId) && !OVER.has(sub.status);

  // A tier sold only as a one-time purchase cannot be the target of a
  // subscription change: there is no recurring price to put on it.
  if (!hasRecurringPrice && priceIds.once) {
    throw new AppError(
      `Tier '${tierConfig.configKey}' is sold as a one-time purchase, not a subscription: buy it with a checkout of interval 'once'.`,
      409,
      'ONE_TIME_TIER',
    );
  }

  if (hasRecurringPrice) {
    // A tier sold only by the year is changed onto yearly whatever cycle was
    // asked for (and only-monthly likewise): the caller's choice is a choice
    // only where the tier offers one.
    const cycle = tierCycle(priceIds, billingCycle);
    const priceId = priceIds[cycle];
    if (!priceId) throw new NotFoundError('Price', `${tierConfig.configKey}/${billingCycle}`);
    // A change is an update of the subscription the customer already pays
    // through. With none to update there was nothing to call at the provider
    // and the row was simply written -- which let a free user set themselves
    // onto a paid tier with their own token. A paid plan starts with a
    // checkout; the operator grants a plan through a tier without a price.
    if (!live) {
      throw new AppError(
        'There is no active subscription to change: a paid plan starts with a checkout on the plan page. ' +
          'To grant a plan without payment, use a tier that has no price.',
        409,
        'NO_SUBSCRIPTION_TO_CHANGE',
      );
    }
    // The provider prorates a change against the invoice of the running
    // period and takes for granted that it is paid: the unused part of the old
    // price is credited either way. So a change waits until it IS paid -- a
    // paused subscription is resumed first, an open payment settled first.
    if (sub.status === 'paused') {
      throw new AppError('This subscription is paused. Resume it before changing the plan.', 409, 'SUBSCRIPTION_PAUSED');
    }
    if (sub.status !== 'active' && sub.status !== 'trialing') {
      throw new AppError(
        'The last payment for this subscription is still open. Settle it (or update the payment method) before changing the plan.',
        409,
        'PAYMENT_OUTSTANDING',
      );
    }
    return { kind: 'priced', priceId, billingCycle: cycle };
  }

  if (!options.allowPriceless) {
    throw new NotFoundError('Price', `${tierConfig.configKey}/${billingCycle}`);
  }

  const cancelProvider: Effective | null = live ? (options.effective ?? 'end_of_period') : null;

  return {
    kind: 'priceless',
    cancelProvider,
    row: {
      tier: tierConfig.configKey,
      status: 'active',
      billingCycle: undefined,
      currentPeriodStart: undefined,
      currentPeriodEnd: undefined,
      cancelAtPeriodEnd: false,
      providerSubscriptionId: undefined,
      providerCustomerId: sub.providerCustomerId ?? undefined,
      cancelledAt: cancelProvider || sub.providerSubscriptionId || sub.cancelledAt || sub.detachedProviderSubscriptionId || sub.providerCustomerId
        ? new Date()
        : undefined,
      detachedProviderSubscriptionId: sub.providerSubscriptionId ?? undefined,
    },
  };
}

/**
 * Whether a provider event about `providerSubscriptionId` no longer describes
 * this row.
 *
 * After an operator moves a customer off their provider subscription, the
 * provider goes on emitting events for it — `updated` with
 * cancel_at_period_end, `deleted` when the period runs out — and each of
 * those used to be applied to the row as if the customer were still on it,
 * which put the operator's decision straight back. A row is detached when it
 * belongs to a DIFFERENT subscription, or to none while carrying the
 * detachment marker. A row that never held a subscription is not detached:
 * a new customer's first events have to attach.
 */
export function rowDetachedFrom(
  row: { providerSubscriptionId?: string | null; cancelledAt?: Date | string | null } | undefined,
  providerSubscriptionId: string,
): boolean {
  if (!row) return false;
  if (row.providerSubscriptionId) return row.providerSubscriptionId !== providerSubscriptionId;
  return Boolean(row.cancelledAt);
}
