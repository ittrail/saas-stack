import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { eq, and, or, desc, inArray, sql, type SQL } from 'drizzle-orm';
import { subscriptions, financialTransactions, billingConfig } from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import { ValidationError } from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';
import { createPlatformKeyGuard } from '../middleware/platform-key.js';
import type { GatewayDirectory } from '../services/gateway-directory.js';
import {
  classifyQuery,
  summarise,
  tierPriceIndex,
  type ProviderView,
  type RevenueGroup,
} from '../services/subscription-overview.js';

/**
 * THE OPERATOR'S VIEW ACROSS EVERY APP.
 *
 * Everything else under `/api/v1` is scoped to one app, and stays so: an
 * app's `ssk_` key opens its own users and its own ledger and no other
 * app's. These two listings span the stack, and the only credential that
 * opens them is the stack's own PLATFORM_ADMIN_KEY -- the same door the
 * gateway's `/internal/users` uses for the user directory. They exist for
 * the admin portal's Subscriptions and Transactions pages (docs/authentication.md, "Operator pages and policy");
 * an app has no business calling them.
 */
interface PlatformAdminRouteOptions {
  db: PaygateDb;
  platformAdminKey: string;
  directory: GatewayDirectory;
  provider: ProviderView;
  logger: Logger;
}

const APP_ID = z.string().regex(/^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/, 'app_id must be a lowercase app id');

const subscriptionsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  per_page: z.coerce.number().int().positive().max(100).default(25),
  app_id: APP_ID.optional(),
  status: z.string().max(20).optional(),
  tier: z.string().max(50).optional(),
  /** A user id, a provider subscription/customer id, or an address or name the gateway resolves. */
  q: z.string().max(200).optional(),
});

const transactionsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  per_page: z.coerce.number().int().positive().max(100).default(25),
  app_id: APP_ID.optional(),
  user_id: z.string().uuid().optional(),
  type: z.string().max(30).optional(),
  status: z.string().max(20).optional(),
  q: z.string().max(200).optional(),
});

export function platformAdminRoutes(options: PlatformAdminRouteOptions) {
  const { db, platformAdminKey, directory, provider, logger } = options;
  const requirePlatformKey = createPlatformKeyGuard(platformAdminKey);

  /**
   * What `q` narrows a listing to, as user ids -- or `null` for "everyone",
   * or an empty list for "nobody matched". A provider id is matched on the
   * row itself and needs no gateway round trip.
   */
  async function userIdsFor(q: string | undefined): Promise<{ userIds: string[] | null; providerId?: string }> {
    const query = classifyQuery(q);
    switch (query.kind) {
      case 'none':
        return { userIds: null };
      case 'user_id':
        return { userIds: [query.value] };
      case 'provider_id':
        return { userIds: null, providerId: query.value };
      case 'search':
        return { userIds: await directory.searchUserIds(query.value) };
    }
  }

  return async function (fastify: FastifyInstance): Promise<void> {
    fastify.addHook('preHandler', requirePlatformKey);

    // GET /api/v1/admin/subscriptions
    fastify.get<{ Querystring: Record<string, string> }>('/api/v1/admin/subscriptions', async (request, reply) => {
      const parsed = subscriptionsQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters', { issues: parsed.error.issues });
      }
      const { page, per_page, app_id, status, tier, q } = parsed.data;

      const conditions: SQL[] = [];
      if (app_id) conditions.push(eq(subscriptions.appId, app_id));
      if (status) conditions.push(eq(subscriptions.status, status));
      if (tier) conditions.push(eq(subscriptions.tier, tier));

      const scope = await userIdsFor(q);
      if (scope.providerId) {
        conditions.push(
          or(
            eq(subscriptions.providerSubscriptionId, scope.providerId),
            eq(subscriptions.providerCustomerId, scope.providerId),
            eq(subscriptions.detachedProviderSubscriptionId, scope.providerId),
          )!,
        );
      }
      if (scope.userIds !== null) {
        if (scope.userIds.length === 0) {
          return reply.send({
            data: [],
            pagination: { page, perPage: per_page, total: 0, totalPages: 0 },
            summary: [],
            provider,
          });
        }
        conditions.push(inArray(subscriptions.userId, scope.userIds));
      }
      const where = conditions.length > 0 ? and(...conditions) : undefined;
      const offset = (page - 1) * per_page;

      const [rows, countResult, groups, priceRows] = await Promise.all([
        db
          .select()
          .from(subscriptions)
          .where(where)
          .orderBy(desc(subscriptions.updatedAt))
          .limit(per_page)
          .offset(offset),
        db.select({ count: sql<number>`count(*)::int` }).from(subscriptions).where(where),
        // The summary is over EVERYTHING the filter matched, never over the
        // page on screen: a total that changed when the operator turned a
        // page would be a total of nothing.
        db
          .select({
            appId: subscriptions.appId,
            tier: subscriptions.tier,
            billingCycle: subscriptions.billingCycle,
            status: subscriptions.status,
            hasProvider: sql<boolean>`(${subscriptions.providerSubscriptionId} is not null)`,
            cancelAtPeriodEnd: sql<boolean>`coalesce(${subscriptions.cancelAtPeriodEnd}, false)`,
            count: sql<number>`count(*)::int`,
          })
          .from(subscriptions)
          .where(where)
          .groupBy(
            subscriptions.appId,
            subscriptions.tier,
            subscriptions.billingCycle,
            subscriptions.status,
            sql`(${subscriptions.providerSubscriptionId} is not null)`,
            sql`coalesce(${subscriptions.cancelAtPeriodEnd}, false)`,
          ),
        db
          .select({ appId: billingConfig.appId, configKey: billingConfig.configKey, configData: billingConfig.configData })
          .from(billingConfig)
          .where(eq(billingConfig.configType, 'tier')),
      ]);

      const total = countResult[0]?.count ?? 0;
      const users = await directory.usersById(rows.map((r) => r.userId));

      const data = rows.map((row) => ({
        id: row.id,
        appId: row.appId,
        userId: row.userId,
        user: users.get(row.userId) ?? null,
        tier: row.tier,
        status: row.status,
        billingCycle: row.billingCycle,
        currentPeriodStart: row.currentPeriodStart?.toISOString() ?? null,
        currentPeriodEnd: row.currentPeriodEnd?.toISOString() ?? null,
        cancelAtPeriodEnd: row.cancelAtPeriodEnd ?? false,
        providerSubscriptionId: row.providerSubscriptionId,
        providerCustomerId: row.providerCustomerId,
        detachedProviderSubscriptionId: row.detachedProviderSubscriptionId,
        cancelledAt: row.cancelledAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      }));

      logger.debug({ total, page, filters: { app_id, status, tier, q: Boolean(q) } }, 'Cross-app subscription listing');

      return reply.send({
        data,
        pagination: { page, perPage: per_page, total, totalPages: Math.ceil(total / per_page) },
        summary: summarise(groups as RevenueGroup[], tierPriceIndex(priceRows)),
        provider,
      });
    });

    // GET /api/v1/admin/transactions
    //
    // The per-app ledger (`GET /api/v1/:appId/transactions`, docs/paygate-api.md § 12.8) with the
    // app filter made optional and the platform key made mandatory. Same row
    // shape, so the portal renders both with one function.
    fastify.get<{ Querystring: Record<string, string> }>('/api/v1/admin/transactions', async (request, reply) => {
      const parsed = transactionsQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters', { issues: parsed.error.issues });
      }
      const { page, per_page, app_id, user_id, type, status, q } = parsed.data;

      const conditions: SQL[] = [];
      if (app_id) conditions.push(eq(financialTransactions.appId, app_id));
      if (user_id) conditions.push(eq(financialTransactions.userId, user_id));
      if (type) conditions.push(eq(financialTransactions.type, type));
      if (status) conditions.push(eq(financialTransactions.status, status));

      const scope = await userIdsFor(q);
      if (scope.providerId) conditions.push(eq(financialTransactions.providerReference, scope.providerId));
      if (scope.userIds !== null) {
        if (scope.userIds.length === 0) {
          return reply.send({ data: [], pagination: { page, perPage: per_page, total: 0, totalPages: 0 }, provider });
        }
        conditions.push(inArray(financialTransactions.userId, scope.userIds));
      }
      const where = conditions.length > 0 ? and(...conditions) : undefined;
      const offset = (page - 1) * per_page;

      const [rows, countResult] = await Promise.all([
        db
          .select()
          .from(financialTransactions)
          .where(where)
          .orderBy(desc(financialTransactions.createdAt))
          .limit(per_page)
          .offset(offset),
        db.select({ count: sql<number>`count(*)::int` }).from(financialTransactions).where(where),
      ]);
      const total = countResult[0]?.count ?? 0;
      const users = await directory.usersById(rows.map((r) => r.userId));

      const data = rows.map((row) => ({
        id: row.id,
        app_id: row.appId,
        user_id: row.userId,
        user: users.get(row.userId) ?? null,
        type: row.type,
        description: row.description,
        amount: { value: row.amountValue, currency: row.amountCurrency },
        credits_affected: row.creditsAffected,
        status: row.status,
        provider_reference: row.providerReference,
        created_at: row.createdAt.toISOString(),
      }));

      return reply.send({
        data,
        pagination: { page, perPage: per_page, total, totalPages: Math.ceil(total / per_page) },
        provider,
      });
    });
  };
}
