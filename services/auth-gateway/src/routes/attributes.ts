import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AuthProvider } from '@saas-stack/shared';
import { ValidationError } from '@saas-stack/shared';

interface AttributeRouteParams {
  appId: string;
  userId: string;
}

const patchAttributesSchema = z.record(z.string(), z.string());

export function attributeRoutes(authProvider: AuthProvider) {
  return async function attributePlugin(fastify: FastifyInstance): Promise<void> {

    // GET /api/v1/:appId/users/:userId/attributes
    fastify.get<{ Params: AttributeRouteParams }>(
      '/api/v1/:appId/users/:userId/attributes',
      async (request: FastifyRequest<{ Params: AttributeRouteParams }>, reply: FastifyReply) => {
        const attributes = await authProvider.getUserAttributes(
          request.authTenantId,
          request.params.userId,
        );
        reply.send({ data: attributes });
      },
    );

    // PATCH /api/v1/:appId/users/:userId/attributes
    fastify.patch<{ Params: AttributeRouteParams }>(
      '/api/v1/:appId/users/:userId/attributes',
      async (request: FastifyRequest<{ Params: AttributeRouteParams }>, reply: FastifyReply) => {
        const parsed = patchAttributesSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid request body: expected an object with string keys and string values', {
            errors: parsed.error.issues,
          });
        }

        // App admins may not set access markers directly (would be a cross-app grant);
        // membership is managed by the login flow and user creation.
        const cleaned: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed.data)) {
          if (key.startsWith('app_access_')) continue;
          cleaned[key] = value;
        }

        await authProvider.setUserAttributes(
          request.authTenantId,
          request.params.userId,
          cleaned,
        );

        const attributes = await authProvider.getUserAttributes(
          request.authTenantId,
          request.params.userId,
        );
        reply.send({ data: attributes });
      },
    );
  };
}
