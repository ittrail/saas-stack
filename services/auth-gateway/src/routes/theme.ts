import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { AuthProvider } from '@saas-stack/shared';
import { ValidationError, themeDeclarationSchema } from '@saas-stack/shared';

interface RouteParams {
  appId: string;
}

// The one theme schema, shared with the registration path and the internal
// tenant route, so a colour that is refused here is refused everywhere.
const themeSchema = themeDeclarationSchema;

export function themeRoutes(authProvider: AuthProvider) {
  return async function themePlugin(fastify: FastifyInstance): Promise<void> {

    // PUT /api/v1/:appId/theme
    fastify.put<{ Params: RouteParams }>(
      '/api/v1/:appId/theme',
      async (request: FastifyRequest<{ Params: RouteParams }>, reply: FastifyReply) => {
        const parsed = themeSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', {
            errors: parsed.error.issues,
          });
        }

        await authProvider.setTheme(request.authTenantId, parsed.data);
        reply.send({ message: 'Theme updated' });
      },
    );

    // GET /api/v1/:appId/theme
    fastify.get<{ Params: RouteParams }>(
      '/api/v1/:appId/theme',
      async (request: FastifyRequest<{ Params: RouteParams }>, reply: FastifyReply) => {
        const theme = await authProvider.getTheme(request.authTenantId);
        reply.send({ data: theme });
      },
    );
  };
}
