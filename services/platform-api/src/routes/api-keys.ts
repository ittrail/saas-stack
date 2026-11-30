import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { ValidationError } from '@saas-stack/shared';
import type { ApiKeyService } from '../services/api-key-service.js';
import type { createAdminAuthMiddleware } from '../middleware/admin-auth.js';

/**
 * The scopes a key can carry. An enum, not free text: `*` used to be
 * mintable for an app key, and a scope nobody enforces is a scope nobody
 * notices (audit F-20).
 *
 *   auth       carried by the default key; the auth-scoped marker
 *   billing    PayGate billing-admin and user billing routes
 *   credits    PayGate user credit routes
 *   app_admin  auth-gateway user management, within the app
 *   register   POST /api/v1/apps for the key's own app (F-04)
 */
export const API_KEY_SCOPES = ['auth', 'billing', 'credits', 'app_admin', 'register'] as const;

const createApiKeySchema = z.object({
  name: z.string().min(1).max(255),
  scopes: z.array(z.enum(API_KEY_SCOPES)).min(1, 'At least one scope is required'),
  expires_at: z.string().datetime().optional(),
});

export function apiKeysRoutes(
  apiKeyService: ApiKeyService,
  adminAuth: ReturnType<typeof createAdminAuthMiddleware>,
) {
  return async function (fastify: FastifyInstance): Promise<void> {
    // POST /api/v1/apps/:appId/api-keys - Generate new key
    fastify.post<{ Params: { appId: string } }>(
      '/api/v1/apps/:appId/api-keys',
      { preHandler: adminAuth },
      async (request, reply) => {
        const { appId } = request.params;

        const parsed = createApiKeySchema.safeParse(request.body);

        if (!parsed.success) {
          throw new ValidationError('Invalid API key configuration', {
            issues: parsed.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          });
        }

        const data = parsed.data;
        const expiresAt = data.expires_at ? new Date(data.expires_at) : undefined;

        const result = await apiKeyService.generateKey(
          appId,
          data.name,
          data.scopes,
          expiresAt,
        );

        reply.status(201).send(result);
      },
    );

    // GET /api/v1/apps/:appId/api-keys - List keys
    fastify.get<{ Params: { appId: string } }>(
      '/api/v1/apps/:appId/api-keys',
      { preHandler: adminAuth },
      async (request, reply) => {
        const { appId } = request.params;
        const keys = await apiKeyService.listKeys(appId);
        reply.send({ apiKeys: keys });
      },
    );

    // DELETE /api/v1/apps/:appId/api-keys/:keyId - Revoke key
    fastify.delete<{ Params: { appId: string; keyId: string } }>(
      '/api/v1/apps/:appId/api-keys/:keyId',
      { preHandler: adminAuth },
      async (request, reply) => {
        const { appId, keyId } = request.params;
        await apiKeyService.revokeKey(appId, keyId);
        reply.status(204).send();
      },
    );
  };
}
