import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, or, sql } from 'drizzle-orm';
import {
  subscriptions,
  creditBalances,
  giftedCredits,
  creditTransactions,
  financialTransactions,
  licenses,
  mailDeliveries,
  webhookEvents,
} from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import type { BillingProvider, Logger } from '@saas-stack/shared';

/**
 * WHAT PAYGATE HOLDS ABOUT A PERSON, AND WHAT IT DOES WITH IT ON ARTICLE 17.
 *
 * Platform API owns the GDPR routes an operator calls; it does not own this
 * data and cannot reach it — paygate_db is a separate database behind a
 * separate least-privilege role. So the erasure and the export live here, and
 * platform-api calls them. Before this existed, an Article 17 erasure called
 * the app's webhook, deleted the Keycloak user, and touched NOT ONE PayGate
 * row. The survivors included a full name (`licenses.holder`), two email
 * addresses (`licenses.delivered_to`, `mail_deliveries.recipient`) and raw
 * provider payloads in the clear, while the README called the route "the
 * complete erasure".
 *
 * THE RULE, and it is one rule rather than a table of exceptions:
 *
 *   The stack stops holding anything that IDENTIFIES the person. A `user_id`
 *   on a row that is retained stays, because once the Keycloak identity is
 *   gone that UUID resolves to nobody — that is what makes the retained rows
 *   anonymous, and it is exactly what the README always claimed was true of
 *   everything. Names, email addresses, free text about the person and raw
 *   provider payloads are what was actually left behind, and they are what
 *   goes.
 *
 * ROW BY ROW:
 *
 * | Table | What happens | Why |
 * |---|---|---|
 * | `licenses` | DELETED | Holds a full name, a delivery address, and a signed blob carrying the name. Nothing statutory: a licence is a stateless artefact its holder already has, and the row only exists so the stack can hand it over again. |
 * | `subscriptions` | DELETED | Carries the provider's customer and subscription ids — direct handles on the provider's own records about the person. Deleting is also what stops the app being billed for somebody who no longer exists. Before the row goes, every subscription it names — the live one and the one a plan change detached it from — is ended at the provider; after everything else, the provider's customer object is deleted where the provider allows it (Stripe does; a merchant of record does not). |
 * | `credit_balances`, `gifted_credits` | DELETED | Operational entitlement state, and a gift's `description` is free text a human wrote about a customer. |
 * | `credit_transactions` | KEPT, `reason` cleared | The ledger that has to reconcile with the money. It carries no name or address; `reason` is free text and is the one field that could. |
 * | `financial_transactions` | KEPT, `provider_data` redacted | ACCOUNTING RECORDS. Retained under statutory bookkeeping obligation (Art. 17(3)(b) — seven years under Austrian §132 BAO / §212 UGB, and the equivalent everywhere else this ships). The amounts, the dates and the provider reference are the record; the raw `provider_data` blob is the provider's own copy of a name, an email and a billing address, and is not part of it. |
 * | `mail_deliveries` | KEPT, `recipient` and `subject` cleared | The row is a CLAIM, not a log: it is inserted before the SMTP conversation and its unique tuple is what stops a retried webhook mailing the same person twice. Deleting it would re-arm that. What it does not need to keep is the address it went to. Those two are the only personal fields it has -- what is left is an app id, a user id, a template key, a dedupe key, which template layer rendered it and two timestamps. |
 * | `webhook_events` | KEPT, `payload` replaced | See below. |
 *
 * WEBHOOK_EVENTS, WHICH THE STACK DOES NOT OWN. Each row is the provider's
 * verbatim event, and providers put the customer's name, email and billing
 * address in them. The row itself is the replay ledger — `provider_event_id`
 * is unique and processing is skipped when it is already `processed` — so
 * deleting rows would re-open the stack to reprocessing an event a provider
 * retries months later. The row stays; the PAYLOAD is replaced with a
 * redaction marker. Nothing reads a payload after processing.
 *
 * These rows are not keyed by user, so they are found by CONTENT: every
 * identifier that belongs to this person — the stack's own user id, and the
 * provider's customer, subscription and transaction references taken from
 * their own rows before those are deleted. A provider id is a random opaque
 * string; a false positive is not a realistic concern, and the failure mode of
 * a miss (a payload left behind) is worse than the failure mode of a hit (one
 * extra payload redacted).
 *
 * IDEMPOTENT THROUGHOUT. Every statement is a DELETE or an UPDATE over a
 * predicate, so a second call finds nothing to do and reports zeroes. An
 * erasure that cannot be retried is an erasure that fails halfway and stays
 * failed.
 */

interface GdprRouteOptions {
  db: PaygateDb;
  billingProvider: BillingProvider;
  platformAdminKey: string;
  logger: Logger;
}

/** What replaces a provider payload once the subject has been erased. */
function redactionMarker(): Record<string, unknown> {
  return {
    erased: true,
    erased_at: new Date().toISOString(),
    note:
      'The provider payload held personal data about a subject who exercised GDPR Art. 17. ' +
      'The row is kept because it is the replay ledger; the payload is not.',
  };
}

function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/** The statuses under which a provider subscription goes on charging. */
const LIVE_STATUSES = new Set(['active', 'trialing', 'past_due']);
/** What the provider says about a subscription that is over. */
const OVER = new Set(['cancelled', 'canceled', 'expired']);

interface ProviderCancellation {
  subscriptionId: string;
  cancelled: boolean;
  /** The provider had already ended it; there was nothing left to cancel. */
  alreadyEnded?: boolean;
  error?: string;
}

interface ProviderCustomerDeletion {
  customerId: string;
  deleted: boolean;
  error?: string;
}

export function gdprInternalRoutes(options: GdprRouteOptions) {
  const { db, billingProvider, platformAdminKey, logger } = options;

  /**
   * End a provider subscription now. One the provider has already ended --
   * a detached subscription whose period ran out before the erasure -- is
   * done, not failed: the cancel is refused, the read says it is over.
   */
  async function endAtProvider(subscriptionId: string, appId: string, userId: string): Promise<ProviderCancellation> {
    try {
      await billingProvider.cancelSubscription(subscriptionId, 'immediately');
      return { subscriptionId, cancelled: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        const current = await billingProvider.getSubscription(subscriptionId);
        if (OVER.has(current.status)) return { subscriptionId, cancelled: true, alreadyEnded: true };
      } catch {
        // The provider does not know it either; the first error is the one to report.
      }
      logger.error(
        { err, appId, userId, providerSubscriptionId: subscriptionId },
        'GDPR erasure could not cancel the provider subscription; cancel it by hand',
      );
      return { subscriptionId, cancelled: false, error: message };
    }
  }

  /** Delete the provider's customer object, or say why it stays. */
  async function deleteAtProvider(customerId: string, appId: string, userId: string): Promise<ProviderCustomerDeletion> {
    if (!billingProvider.deleteCustomer) {
      logger.warn(
        { appId, userId, providerCustomerId: customerId },
        'GDPR erasure: this billing provider keeps its own customer records and offers no delete; the customer object stays at the provider',
      );
      return {
        customerId,
        deleted: false,
        error: 'this billing provider keeps its own customer records; remove the customer in its dashboard',
      };
    }
    try {
      await billingProvider.deleteCustomer(customerId);
      return { customerId, deleted: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(
        { err, appId, userId, providerCustomerId: customerId },
        'GDPR erasure could not delete the provider customer object; delete it by hand',
      );
      return { customerId, deleted: false, error: message };
    }
  }

  function verifyAdminKey(request: FastifyRequest, reply: FastifyReply): boolean {
    const authHeader = request.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      reply.status(401).send({ error: 'UNAUTHORIZED', message: 'Missing authorization header' });
      return false;
    }
    if (!timingSafeEqual(authHeader.slice(7), platformAdminKey)) {
      reply.status(403).send({ error: 'FORBIDDEN', message: 'Invalid admin key' });
      return false;
    }
    return true;
  }

  return async function (fastify: FastifyInstance): Promise<void> {
    fastify.addHook('preHandler', async (request, reply) => {
      if (!verifyAdminKey(request, reply)) return reply;
    });

    /**
     * GET /internal/apps/:appId/users/:userId/data — everything paygate holds
     * about this person, for Article 20.
     *
     * The export used to return the Keycloak identity and whatever the app
     * chose to hand over, and nothing else, while the README called it "all
     * data held for a user". Everything below was held and none of it was
     * exported.
     *
     * Licence KEYS are included deliberately: the licence is the customer's
     * own property, they paid for it, and a portability export that withheld
     * the artefact would be portability in name only.
     */
    fastify.get<{ Params: { appId: string; userId: string } }>(
      '/internal/apps/:appId/users/:userId/data',
      async (request, reply) => {
        const { appId, userId } = request.params;
        const scope = and(eq(subscriptions.appId, appId), eq(subscriptions.userId, userId));

        const [
          subs,
          balances,
          gifts,
          creditTxns,
          finTxns,
          licenceRows,
          mails,
        ] = await Promise.all([
          db.select().from(subscriptions).where(scope),
          db
            .select()
            .from(creditBalances)
            .where(and(eq(creditBalances.appId, appId), eq(creditBalances.userId, userId))),
          db
            .select()
            .from(giftedCredits)
            .where(and(eq(giftedCredits.appId, appId), eq(giftedCredits.userId, userId))),
          db
            .select()
            .from(creditTransactions)
            .where(and(eq(creditTransactions.appId, appId), eq(creditTransactions.userId, userId))),
          db
            .select()
            .from(financialTransactions)
            .where(
              and(eq(financialTransactions.appId, appId), eq(financialTransactions.userId, userId)),
            ),
          db
            .select()
            .from(licenses)
            .where(and(eq(licenses.appId, appId), eq(licenses.userId, userId))),
          db
            .select()
            .from(mailDeliveries)
            .where(and(eq(mailDeliveries.appId, appId), eq(mailDeliveries.userId, userId))),
        ]);

        return reply.send({
          appId,
          userId,
          exportedAt: new Date().toISOString(),
          subscriptions: subs,
          creditBalances: balances,
          giftedCredits: gifts,
          creditTransactions: creditTxns,
          // Invoices, in the stack's own words: what was charged, when, in what
          // currency, and the provider's reference for it.
          financialTransactions: finTxns,
          licenses: licenceRows,
          mailDeliveries: mails,
        });
      },
    );

    /**
     * POST /internal/apps/:appId/users/:userId/erase — Article 17, over
     * everything paygate holds. Safe to call twice.
     */
    fastify.post<{ Params: { appId: string; userId: string } }>(
      '/internal/apps/:appId/users/:userId/erase',
      async (request, reply) => {
        const { appId, userId } = request.params;

        // Read the identifiers BEFORE anything is deleted: they are the only
        // way to find this person's rows in `webhook_events`, which carries no
        // user id at all.
        const [subs, finTxns] = await Promise.all([
          db
            .select()
            .from(subscriptions)
            .where(and(eq(subscriptions.appId, appId), eq(subscriptions.userId, userId))),
          db
            .select({ providerReference: financialTransactions.providerReference })
            .from(financialTransactions)
            .where(
              and(eq(financialTransactions.appId, appId), eq(financialTransactions.userId, userId)),
            ),
        ]);

        const providerHandles = new Set<string>([userId]);
        for (const sub of subs) {
          if (sub.providerSubscriptionId) providerHandles.add(sub.providerSubscriptionId);
          // The subscription an operator's plan change took the row off: the
          // provider's events still name it, and so may a payload here.
          if (sub.detachedProviderSubscriptionId) providerHandles.add(sub.detachedProviderSubscriptionId);
          if (sub.providerCustomerId) providerHandles.add(sub.providerCustomerId);
        }
        for (const txn of finTxns) {
          if (txn.providerReference) providerHandles.add(txn.providerReference);
        }

        // A live subscription at the provider goes on charging a card whatever
        // this database says, so cancelling it is part of erasing — not a
        // courtesy. That includes the subscription a plan change onto a
        // priceless tier DETACHED the row from with "paid period runs out":
        // it runs on at the provider until then, and the row used to have
        // forgotten it. Best effort and REPORTED either way: failing the
        // erasure because a provider was down would leave the personal data
        // in place, which is the worse of the two outcomes, but an operator
        // has to be told to finish the cancellation by hand.
        const toEnd = new Set<string>();
        for (const sub of subs) {
          if (sub.providerSubscriptionId && LIVE_STATUSES.has(sub.status)) toEnd.add(sub.providerSubscriptionId);
          if (sub.detachedProviderSubscriptionId) toEnd.add(sub.detachedProviderSubscriptionId);
        }
        const providerCancellations: ProviderCancellation[] = [];
        for (const subscriptionId of toEnd) {
          providerCancellations.push(await endAtProvider(subscriptionId, appId, userId));
        }
        const providerCustomerIds = new Set(
          subs.map((s) => s.providerCustomerId).filter((id): id is string => Boolean(id)),
        );

        const erasedAt = new Date();
        const marker = redactionMarker();

        const result = await db.transaction(async (tx) => {
          const deletedLicenses = await tx
            .delete(licenses)
            .where(and(eq(licenses.appId, appId), eq(licenses.userId, userId)))
            .returning({ id: licenses.id });

          const deletedSubscriptions = await tx
            .delete(subscriptions)
            .where(and(eq(subscriptions.appId, appId), eq(subscriptions.userId, userId)))
            .returning({ id: subscriptions.id });

          const deletedBalances = await tx
            .delete(creditBalances)
            .where(and(eq(creditBalances.appId, appId), eq(creditBalances.userId, userId)))
            .returning({ creditTypeId: creditBalances.creditTypeId });

          const deletedGifts = await tx
            .delete(giftedCredits)
            .where(and(eq(giftedCredits.appId, appId), eq(giftedCredits.userId, userId)))
            .returning({ id: giftedCredits.id });

          // KEPT — the ledger has to reconcile with the money. Only the free
          // text a human could have written a name into is cleared.
          const anonymisedCreditTxns = await tx
            .update(creditTransactions)
            .set({ reason: null })
            .where(
              and(eq(creditTransactions.appId, appId), eq(creditTransactions.userId, userId)),
            )
            .returning({ id: creditTransactions.id });

          // KEPT — statutory bookkeeping retention. The provider's raw blob is
          // not part of the accounting record and is not retained with it.
          const anonymisedFinTxns = await tx
            .update(financialTransactions)
            .set({ providerData: marker })
            .where(
              and(
                eq(financialTransactions.appId, appId),
                eq(financialTransactions.userId, userId),
              ),
            )
            .returning({ id: financialTransactions.id });

          // KEPT as a dedupe claim, stripped of the address it went to.
          const anonymisedMails = await tx
            .update(mailDeliveries)
            .set({ recipient: null, subject: null })
            .where(and(eq(mailDeliveries.appId, appId), eq(mailDeliveries.userId, userId)))
            .returning({ id: mailDeliveries.id });

          // KEPT as the replay ledger, stripped of the provider's payload.
          // Matched on content because the table has no user column; every
          // handle is checked against the payload's JSON text.
          // `position()` rather than LIKE: a handle is an opaque provider
          // string and must be matched literally, not as a pattern whose `%`
          // or `_` would quietly widen the match.
          const redactedWebhooks = await tx
            .update(webhookEvents)
            .set({ payload: marker })
            .where(
              and(
                eq(webhookEvents.appId, appId),
                or(
                  ...[...providerHandles].map(
                    (handle) => sql`position(${handle} in ${webhookEvents.payload}::text) > 0`,
                  ),
                )!,
              ),
            )
            .returning({ id: webhookEvents.id });

          return {
            licensesDeleted: deletedLicenses.length,
            subscriptionsDeleted: deletedSubscriptions.length,
            creditBalancesDeleted: deletedBalances.length,
            giftedCreditsDeleted: deletedGifts.length,
            creditTransactionsAnonymised: anonymisedCreditTxns.length,
            financialTransactionsAnonymised: anonymisedFinTxns.length,
            mailDeliveriesAnonymised: anonymisedMails.length,
            webhookPayloadsRedacted: redactedWebhooks.length,
          };
        });

        // LAST: the provider's customer object -- the name, the address, the
        // saved card -- which is the provider's copy of exactly what was
        // just erased here. Stripe's delete also ends whatever subscription
        // the customer still had, which is the backstop for a cancellation
        // above that failed. After the rows, deliberately: the stack must
        // not be left holding a customer id for an object that is gone, and
        // an erasure that failed at the provider is reported and logged with
        // the id so the operator can finish it in the provider's dashboard.
        const providerCustomerDeletions: ProviderCustomerDeletion[] = [];
        for (const customerId of providerCustomerIds) {
          providerCustomerDeletions.push(await deleteAtProvider(customerId, appId, userId));
        }

        logger.warn(
          { appId, userId, ...result, providerCancellations, providerCustomerDeletions },
          'Erased the billing data held for a user (GDPR Art. 17)',
        );

        return reply.send({
          appId,
          userId,
          erasedAt: erasedAt.toISOString(),
          ...result,
          providerCancellations,
          providerCustomerDeletions,
          retained: {
            financialTransactions:
              'Accounting records are retained under statutory bookkeeping obligation ' +
              '(GDPR Art. 17(3)(b)) with the provider payload redacted. They carry no name, ' +
              'address or email — only amounts, dates and the provider reference.',
            creditTransactions:
              'The credit ledger is retained so it reconciles with the accounting records. ' +
              'It carries no name, address or email.',
            mailDeliveries:
              'Delivery rows are retained WITHOUT the recipient address: the row is the claim ' +
              'that stops a retried webhook mailing the same person twice.',
            webhookEvents:
              'Provider event rows are retained WITHOUT their payloads: the row is the replay ' +
              'ledger that stops a retried event being processed a second time.',
          },
        });
      },
    );
  };
}
