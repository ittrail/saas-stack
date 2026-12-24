import { and, eq, inArray, or } from 'drizzle-orm';
import { financialTransactions, subscriptions } from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import type { NormalizedPaymentData } from '@saas-stack/shared';

/**
 * WHOSE PAYMENT CAME BACK, FROM WHAT THE STACK ITSELF RECORDED.
 *
 * A refund or a chargeback names a transaction, a subscription and a customer,
 * but not the app: a Paddle adjustment carries no custom data, and on the
 * shared webhook URL nothing else says it. In this order:
 *
 *   1. the payment as it was accounted — the one record that also says what
 *      was bought;
 *   2. the row that holds the subscription, or was taken off it;
 *   3. the provider customer, only when exactly one row carries it. A provider
 *      may know a person as one customer in several apps, and ending the wrong
 *      app's plan is worse than asking a person to look.
 *
 * Null when nobody can be named.
 */
export interface ChargeOwner {
  appId: string;
  userId: string;
  /** What the charge paid for; absent when only the customer matched. */
  paidFor?: 'subscription' | 'credits' | 'one_time';
}

/** The app a stored event is kept under when nobody can be named for its payment. */
export const UNATTRIBUTED = 'unattributed';

const PAID_FOR: Record<string, ChargeOwner['paidFor']> = {
  subscription_payment: 'subscription',
  credit_purchase: 'credits',
  one_time_purchase: 'one_time',
};

export async function findChargeOwner(db: PaygateDb, pmt: NormalizedPaymentData): Promise<ChargeOwner | null> {
  const [accounted] = await db
    .select({ appId: financialTransactions.appId, userId: financialTransactions.userId, type: financialTransactions.type })
    .from(financialTransactions)
    .where(and(eq(financialTransactions.providerReference, pmt.transactionId), inArray(financialTransactions.type, Object.keys(PAID_FOR))))
    .limit(1);
  if (accounted) return { appId: accounted.appId, userId: accounted.userId, paidFor: PAID_FOR[accounted.type] };

  const owner = { appId: subscriptions.appId, userId: subscriptions.userId };
  if (pmt.subscriptionId) {
    const [holder] = await db
      .select(owner)
      .from(subscriptions)
      .where(or(eq(subscriptions.providerSubscriptionId, pmt.subscriptionId), eq(subscriptions.detachedProviderSubscriptionId, pmt.subscriptionId)))
      .limit(1);
    if (holder) return { ...holder, paidFor: 'subscription' };
  }

  if (pmt.customerId) {
    const holders = await db.select(owner).from(subscriptions).where(eq(subscriptions.providerCustomerId, pmt.customerId)).limit(2);
    if (holders.length === 1) return { ...holders[0], ...(pmt.subscriptionId ? { paidFor: 'subscription' as const } : {}) };
  }
  return null;
}
