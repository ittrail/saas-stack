import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { eq, and, desc, gte, lte, sql } from 'drizzle-orm';
import { financialTransactions } from '@saas-stack/db';
import { ValidationError } from '@saas-stack/shared';
import type { PaygateDb } from '@saas-stack/db';

interface TransactionRouteOptions {
  db: PaygateDb;
  appAdminAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

const transactionQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  per_page: z.coerce.number().int().positive().max(100).default(20),
  user_id: z.string().uuid().optional(),
  type: z.string().optional(),
  status: z.string().optional(),
  start_date: z.string().datetime().optional(),
  end_date: z.string().datetime().optional(),
});

export async function transactionRoutes(
  fastify: FastifyInstance,
  options: TransactionRouteOptions,
): Promise<void> {
  const { db, appAdminAuth } = options;

  // GET /api/v1/:appId/transactions
  fastify.get<{ Params: { appId: string }; Querystring: Record<string, string> }>(
    '/api/v1/:appId/transactions',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId } = request.params;

      const parsed = transactionQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters', { issues: parsed.error.issues });
      }

      const { page, per_page, user_id, type, status, start_date, end_date } = parsed.data;
      const offset = (page - 1) * per_page;

      const conditions = [eq(financialTransactions.appId, appId)];

      if (user_id) {
        conditions.push(eq(financialTransactions.userId, user_id));
      }
      if (type) {
        conditions.push(eq(financialTransactions.type, type));
      }
      if (status) {
        conditions.push(eq(financialTransactions.status, status));
      }
      if (start_date) {
        conditions.push(gte(financialTransactions.createdAt, new Date(start_date)));
      }
      if (end_date) {
        conditions.push(lte(financialTransactions.createdAt, new Date(end_date)));
      }

      const whereClause = and(...conditions);

      const [items, countResult] = await Promise.all([
        db
          .select()
          .from(financialTransactions)
          .where(whereClause)
          .orderBy(desc(financialTransactions.createdAt))
          .limit(per_page)
          .offset(offset),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(financialTransactions)
          .where(whereClause),
      ]);

      const total = countResult[0]?.count ?? 0;

      const data = items.map((row) => ({
        id: row.id,
        app_id: row.appId,
        user_id: row.userId,
        type: row.type,
        description: row.description,
        amount: {
          value: row.amountValue,
          currency: row.amountCurrency,
        },
        credits_affected: row.creditsAffected,
        status: row.status,
        provider_reference: row.providerReference,
        provider_data: row.providerData,
        created_at: row.createdAt.toISOString(),
      }));

      return reply.send({
        data,
        pagination: {
          page,
          perPage: per_page,
          total,
          totalPages: Math.ceil(total / per_page),
        },
      });
    },
  );
}
