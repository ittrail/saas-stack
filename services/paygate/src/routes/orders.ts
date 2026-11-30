import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { NotFoundError, ValidationError } from '@saas-stack/shared';
import type { CheckoutOrderService } from '../services/checkout-orders.js';
import { requirePlatformKey } from './platform-key.js';

/**
 * The order page's two calls (order S21), made by the admin portal with the
 * platform key: what the order is, and "order with obligation to pay" was
 * pressed — which answers with the provider's payment page to go to.
 */
export function orderRoutes(options: { orders: CheckoutOrderService; platformAdminKey: string }) {
  const { orders, platformAdminKey } = options;

  return async function (fastify: FastifyInstance): Promise<void> {
    fastify.addHook('preHandler', requirePlatformKey(platformAdminKey));

    fastify.get<{ Params: { orderId: string } }>('/internal/orders/:orderId', async (request, reply) => {
      const view = await orders.view(request.params.orderId);
      if (!view) throw new NotFoundError('Order', request.params.orderId);
      return reply.send({ data: view });
    });

    fastify.post<{ Params: { orderId: string }; Body: unknown }>('/internal/orders/:orderId/confirm', async (request, reply) => {
      const parsed = z.object({ clientIp: z.string().max(100).optional() }).safeParse(request.body ?? {});
      if (!parsed.success) throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      const result = await orders.confirm(request.params.orderId, parsed.data.clientIp);
      if (!result) throw new NotFoundError('Order', request.params.orderId);
      return reply.send({ data: result });
    });
  };
}
