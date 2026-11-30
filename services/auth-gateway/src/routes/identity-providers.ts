import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AuthProvider } from '@saas-stack/shared';
import { AppError, ValidationError } from '@saas-stack/shared';

interface RouteParams {
  appId: string;
}

interface IdpRouteParams extends RouteParams {
  alias: string;
}

export interface IdentityProviderRouteOptions {
  /**
   * In shared-realm mode an identity provider is REALM-WIDE: adding Google
   * here puts Google on the login page of every app on the stack. That is an
   * operator's decision, so an app key is refused and the platform key is
   * required. With a realm per tenant the realm is the app's own.
   */
  sharedRealm: boolean;
}

const createIdpSchema = z.object({
  type: z.string().min(1, 'Identity provider type is required'),
  clientId: z.string().min(1, 'Client ID is required'),
  clientSecret: z.string().min(1, 'Client secret is required'),
  enabled: z.boolean().optional(),
  scopes: z.array(z.string()).optional(),
});

export function identityProviderRoutes(authProvider: AuthProvider, options: IdentityProviderRouteOptions) {
  function requirePlatformInSharedRealm(request: FastifyRequest): void {
    if (options.sharedRealm && !request.platformAdmin) {
      throw new AppError(
        'Identity providers are realm-wide in shared-realm mode: one app writing them changes the ' +
          'login page of every app on the stack. They are an operator setting; use PLATFORM_ADMIN_KEY.',
        403,
        'SHARED_REALM_SETTING',
      );
    }
  }

  return async function identityProviderPlugin(fastify: FastifyInstance): Promise<void> {

    // GET /api/v1/:appId/identity-providers
    fastify.get<{ Params: RouteParams }>(
      '/api/v1/:appId/identity-providers',
      async (request: FastifyRequest<{ Params: RouteParams }>, reply: FastifyReply) => {
        const providers = await authProvider.listIdentityProviders(request.authTenantId);
        reply.send({ data: providers });
      },
    );

    // POST /api/v1/:appId/identity-providers
    fastify.post<{ Params: RouteParams }>(
      '/api/v1/:appId/identity-providers',
      async (request: FastifyRequest<{ Params: RouteParams }>, reply: FastifyReply) => {
        requirePlatformInSharedRealm(request);
        const parsed = createIdpSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', {
            errors: parsed.error.issues,
          });
        }

        await authProvider.addIdentityProvider(request.authTenantId, parsed.data);
        reply.status(201).send({ message: 'Identity provider created' });
      },
    );

    // DELETE /api/v1/:appId/identity-providers/:alias
    fastify.delete<{ Params: IdpRouteParams }>(
      '/api/v1/:appId/identity-providers/:alias',
      async (request: FastifyRequest<{ Params: IdpRouteParams }>, reply: FastifyReply) => {
        requirePlatformInSharedRealm(request);
        await authProvider.removeIdentityProvider(request.authTenantId, request.params.alias);
        reply.status(204).send();
      },
    );
  };
}
