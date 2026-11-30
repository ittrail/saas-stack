import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { ValidationError } from '@saas-stack/shared';
import type { SubscriptionService } from '../services/subscription-service.js';
import type { CreditService } from '../services/credit-service.js';
import type { BillingProvider } from '@saas-stack/shared';

interface SubscriptionRouteOptions {
  subscriptionService: SubscriptionService;
  creditService: CreditService;
  billingProvider: BillingProvider;
  appUserAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  getBillingConfigRows: (appId: string) => Promise<Array<{ configKey: string; configData: unknown; providerPriceIds: unknown }>>;
}

const cancelSchema = z.object({
  effective: z.enum(['immediately', 'end_of_period']).default('end_of_period'),
});

const changeSchema = z.object({
  tier: z.string().min(1),
  billing_cycle: z.enum(['monthly', 'yearly']),
  proration: z.enum(['prorated_immediately', 'at_next_billing', 'none']).default('prorated_immediately'),
});

export async function subscriptionRoutes(
  fastify: FastifyInstance,
  options: SubscriptionRouteOptions,
): Promise<void> {
  const { subscriptionService, creditService, billingProvider, appUserAuth, getBillingConfigRows } = options;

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

  // GET /api/v1/:appId/subscription
  fastify.get<{ Params: { appId: string } }>(
    '/api/v1/:appId/subscription',

    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;
      const subscription = await subscriptionService.getSubscription(appId, userId);
      return reply.send({ data: subscription });
    },
  );

  // POST /api/v1/:appId/subscription/cancel
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/api/v1/:appId/subscription/cancel',

    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const parsed = cancelSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const subscription = await subscriptionService.cancel(
        appId,
        userId,
        parsed.data.effective,
        billingProvider,
      );
      return reply.send({ data: subscription });
    },
  );

  // POST /api/v1/:appId/subscription/change
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/api/v1/:appId/subscription/change',

    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const parsed = changeSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const configRows = await getBillingConfigRows(appId);

      const subscription = await subscriptionService.change(
        appId,
        userId,
        parsed.data.tier,
        parsed.data.billing_cycle,
        parsed.data.proration,
        billingProvider,
        configRows,
      );
      return reply.send({ data: subscription });
    },
  );

  // POST /api/v1/:appId/subscription/pause
  fastify.post<{ Params: { appId: string } }>(
    '/api/v1/:appId/subscription/pause',

    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const subscription = await subscriptionService.pause(appId, userId, billingProvider);
      return reply.send({ data: subscription });
    },
  );

  // POST /api/v1/:appId/subscription/resume
  fastify.post<{ Params: { appId: string } }>(
    '/api/v1/:appId/subscription/resume',

    async (request, reply) => {
      const { appId } = request.params;
      const userId = request.userId!;

      const subscription = await subscriptionService.resume(appId, userId, billingProvider);
      return reply.send({ data: subscription });
    },
  );
}
