import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { ValidationError } from '@saas-stack/shared';
import type { CreditService } from '../services/credit-service.js';
import type { SubscriptionService } from '../services/subscription-service.js';

interface CreditRouteOptions {
  creditService: CreditService;
  subscriptionService: SubscriptionService;
  appUserAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

const deductSchema = z.object({
  credit_type_id: z.string().min(1, 'credit_type_id is required'),
  amount: z.number().int().positive('Amount must be a positive integer'),
  reason: z.string().min(1, 'Reason is required').max(255),
  idempotency_key: z.string().max(255).optional(),
});

const historyQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  per_page: z.coerce.number().int().positive().max(100).default(20),
  type: z.string().optional(),
  credit_type_id: z.string().optional(),
  start_date: z.string().datetime().optional(),
  end_date: z.string().datetime().optional(),
});

export async function creditRoutes(
  fastify: FastifyInstance,
  options: CreditRouteOptions,
): Promise<void> {
  const { creditService, subscriptionService, appUserAuth } = options;

  // Auth hook: run before ensureSubscription so request.userId is set
  fastify.addHook('preHandler', appUserAuth);

  // Auto-init hook: ensure subscription exists on any authenticated request
  fastify.addHook('preHandler', async (request) => {
    const appId = (request.params as { appId?: string })?.appId;
    const userId = request.userId;
    if (appId && userId) {
      await subscriptionService.ensureSubscription(appId, userId, creditService);
    }
  });

  // GET /api/v1/:appId/credits
  fastify.get<{ Params: { appId: string } }>(
    '/api/v1/:appId/credits',

    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const balance = await creditService.getBalance(appId, userId);
      return reply.send({ data: balance });
    },
  );

  // POST /api/v1/:appId/credits/deduct
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/api/v1/:appId/credits/deduct',

    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const parsed = deductSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const balance = await creditService.deductCredits(
        appId,
        userId,
        parsed.data.credit_type_id,
        parsed.data.amount,
        parsed.data.reason,
        parsed.data.idempotency_key,
      );
      return reply.send({ data: balance });
    },
  );

  // GET /api/v1/:appId/credits/history
  fastify.get<{ Params: { appId: string }; Querystring: Record<string, string> }>(
    '/api/v1/:appId/credits/history',

    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const parsed = historyQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters', { issues: parsed.error.issues });
      }

      const result = await creditService.getHistory(appId, userId, {
        page: parsed.data.page,
        perPage: parsed.data.per_page,
        type: parsed.data.type,
        creditTypeId: parsed.data.credit_type_id,
        startDate: parsed.data.start_date,
        endDate: parsed.data.end_date,
      });

      return reply.send({
        data: result.items,
        pagination: {
          page: result.page,
          perPage: result.perPage,
          total: result.total,
          totalPages: result.totalPages,
        },
      });
    },
  );
}
