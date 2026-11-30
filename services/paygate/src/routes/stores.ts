import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, ValidationError } from '@saas-stack/shared';
import type { StoreService } from '../services/store-service.js';

/**
 * Store purchases (orders S16–S18): the app reports them — with its key for a
 * user, or with the user's own token from the app itself — and the stores
 * notify.
 */

const appleSchema = z.object({
  signedTransaction: z.string().min(20).max(20_000).optional(),
  transactionId: z.string().min(1).max(100).optional(),
  restore: z.boolean().optional(),
}).strict().refine((b) => Boolean(b.signedTransaction || b.transactionId), 'send signedTransaction or transactionId');

const googleSchema = z.object({
  purchaseToken: z.string().min(10).max(2000),
  productId: z.string().min(1).max(200),
}).strict();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Auth = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

export async function storeRoutes(
  fastify: FastifyInstance,
  options: { stores: StoreService; appAdminAuth: Auth; publicAuth: Auth },
): Promise<void> {
  const { stores, appAdminAuth, publicAuth } = options;

  fastify.addHook('preHandler', async (request) => {
    const userId = (request.params as { userId?: string } | undefined)?.userId;
    if (userId !== undefined && !UUID_RE.test(userId)) throw new ValidationError(`Invalid user id '${userId}': expected a uuid`);
  });

  const apple = async (appId: string, userId: string, body: unknown) => {
    const parsed = appleSchema.safeParse(body);
    if (!parsed.success) throw new ValidationError('Invalid App Store report', { issues: parsed.error.issues });
    return stores.reportApple(appId, userId, parsed.data);
  };
  const google = async (appId: string, userId: string, body: unknown) => {
    const parsed = googleSchema.safeParse(body);
    if (!parsed.success) throw new ValidationError('Invalid Google Play report', { issues: parsed.error.issues });
    return stores.reportGoogle(appId, userId, parsed.data);
  };

  // The app reports, for a user, with its key.
  fastify.post<{ Params: { appId: string; userId: string }; Body: unknown }>(
    '/api/v1/:appId/users/:userId/stores/apple/transactions',
    { preHandler: appAdminAuth },
    async (request, reply) => reply.status(201).send({ data: await apple(request.params.appId, request.params.userId, request.body) }),
  );
  fastify.post<{ Params: { appId: string; userId: string }; Body: unknown }>(
    '/api/v1/:appId/users/:userId/stores/google/purchases',
    { preHandler: appAdminAuth },
    async (request, reply) => reply.status(201).send({ data: await google(request.params.appId, request.params.userId, request.body) }),
  );

  // The app reports from the device, with the signed-in user's own token.
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/public/v1/:appId/stores/apple/transactions',
    { preHandler: publicAuth },
    async (request, reply) => reply.status(201).send({ data: await apple(request.params.appId, request.userId!, request.body) }),
  );
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/public/v1/:appId/stores/google/purchases',
    { preHandler: publicAuth },
    async (request, reply) => reply.status(201).send({ data: await google(request.params.appId, request.userId!, request.body) }),
  );

  // App Store Server Notifications V2 — the URL to enter in App Store Connect.
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/webhooks/apple/:appId',
    async (request, reply) => {
      const signedPayload = (request.body as { signedPayload?: unknown } | undefined)?.signedPayload;
      if (typeof signedPayload !== 'string') throw new ValidationError('An App Store notification carries signedPayload');
      return reply.send({ data: await stores.appleNotification(request.params.appId, signedPayload) });
    },
  );

  // Google Play real-time developer notifications — the Pub/Sub push endpoint.
  fastify.post<{ Params: { appId: string }; Querystring: { token?: string }; Body: unknown }>(
    '/webhooks/google/:appId',
    async (request, reply) => {
      try {
        const result = await stores.googleNotification(request.params.appId, request.body, {
          authorization: request.headers.authorization,
          token: request.query.token,
        });
        return reply.send({ data: result });
      } catch (err) {
        // Pub/Sub retries anything but 2xx; a notification for a purchase the
        // stack cannot resolve is acknowledged, an authentication failure is not.
        if (err instanceof AppError && (err.statusCode === 401 || err.statusCode === 409)) throw err;
        if (err instanceof AppError && err.statusCode < 500) return reply.send({ data: { handled: false, reason: err.message } });
        throw err;
      }
    },
  );
}
