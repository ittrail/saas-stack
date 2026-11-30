import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ValidationError } from '@saas-stack/shared';
import type { CancellationService } from '../services/cancellation-service.js';
import { requirePlatformKey } from './platform-key.js';

/**
 * POST /internal/apps/:appId/cancellations — the "jetzt kündigen" button.
 *
 * Called by the admin portal's public cancellation page (order S6) with the
 * platform key, never by a browser: the page is public, this is not. The
 * answer carries the outcome for the portal's log and the request id; the
 * page shows the same confirmation whatever it says.
 */

const cancellationSchema = z.object({
  name: z.string().trim().min(1).max(255),
  email: z.string().trim().email().max(320),
  kind: z.enum(['ordinary', 'extraordinary']),
  reason: z.string().max(4000).optional(),
  contractRef: z.string().max(255).optional(),
  locale: z.string().max(35).optional(),
}).strict().refine(
  (v) => v.kind !== 'extraordinary' || Boolean(v.reason?.trim()),
  { message: 'an extraordinary cancellation states its reason', path: ['reason'] },
);

export function cancellationRoutes(options: { cancellations: CancellationService; platformAdminKey: string }) {
  const { cancellations, platformAdminKey } = options;

  return async function (fastify: FastifyInstance): Promise<void> {
    fastify.addHook('preHandler', requirePlatformKey(platformAdminKey));

    fastify.post<{ Params: { appId: string }; Body: unknown }>(
      '/internal/apps/:appId/cancellations',
      async (request, reply) => {
        const parsed = cancellationSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid cancellation', { issues: parsed.error.issues });
        }
        const result = await cancellations.cancel(request.params.appId, parsed.data);
        return reply.status(201).send({ data: result });
      },
    );
  };
}
