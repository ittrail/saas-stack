import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { AuthProvider, UpdateUserInput, UserResult } from '@saas-stack/shared';
import { AppError, UnauthorizedError, ValidationError } from '@saas-stack/shared';

interface ProfileRouteOptions {
  authProvider: AuthProvider;
  sharedRealmName: string;
  keycloakBaseUrl: string;
  keycloakPublicUrl?: string;
}

const updateProfileSchema = z.object({
  email: z.string().email('Invalid email address').optional(),
  firstName: z.string().max(255).optional(),
  lastName: z.string().max(255).optional(),
});

/**
 * The person's own profile, without the account's attributes.
 *
 * This route addresses the realm and not an app, and any client's access token
 * opens it. The attribute map is the realm's: every app's private keys, which
 * products the person uses, and the operator's record of a suspension. An app
 * reads its own through `/api/v1/:appId/users/:userId/attributes`.
 */
function ownProfile({ attributes: _attributes, ...profile }: UserResult): Omit<UserResult, 'attributes'> {
  return profile;
}

let jwksFunction: ReturnType<typeof createRemoteJWKSet> | null = null;

export function profileRoutes(options: ProfileRouteOptions) {
  const { authProvider, sharedRealmName, keycloakBaseUrl, keycloakPublicUrl } = options;
  const issuerBaseUrl = keycloakPublicUrl || keycloakBaseUrl;

  function getJwks() {
    if (!jwksFunction) {
      jwksFunction = createRemoteJWKSet(
        new URL(`${keycloakBaseUrl}/realms/${sharedRealmName}/protocol/openid-connect/certs`),
      );
    }
    return jwksFunction;
  }

  async function extractUserId(request: FastifyRequest): Promise<string> {
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedError('Missing or invalid Authorization header');
    }

    const token = authHeader.slice(7);
    if (!token) {
      throw new UnauthorizedError('Empty token');
    }

    try {
      const { payload } = await jwtVerify(token, getJwks(), {
        algorithms: ['RS256'],
        issuer: `${issuerBaseUrl}/realms/${sharedRealmName}`,
      });

      // Only Keycloak *access* tokens may drive profile changes.
      if ((payload.typ as string | undefined) !== 'Bearer') {
        throw new UnauthorizedError('Invalid token type (expected an access token)');
      }

      if (!payload.sub) {
        throw new UnauthorizedError('Token missing sub claim');
      }

      return payload.sub;
    } catch (err) {
      if (err instanceof UnauthorizedError) throw err;
      throw new UnauthorizedError('Invalid or expired token');
    }
  }

  return async function profilePlugin(fastify: FastifyInstance): Promise<void> {

    // GET /public/v1/me — get own profile
    fastify.get(
      '/public/v1/me',
      async (request: FastifyRequest, reply: FastifyReply) => {
        const userId = await extractUserId(request);
        const user = await authProvider.getUser(sharedRealmName, userId);
        reply.send({ data: ownProfile(user) });
      },
    );

    // PATCH /public/v1/me — update own profile
    fastify.patch(
      '/public/v1/me',
      async (request: FastifyRequest, reply: FastifyReply) => {
        const userId = await extractUserId(request);

        const parsed = updateProfileSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', {
            errors: parsed.error.issues,
          });
        }

        const update: UpdateUserInput = { ...parsed.data };

        // The address is the login name of the whole stack, and this route
        // takes an access token of ANY client in the shared realm. If it
        // changed the address, an app holding a user's token could point the
        // account at a mailbox of its own, ask for a password reset there and
        // take over the identity every other app signs in with. So it never
        // changes the address: that happens in the account console, where
        // Keycloak confirms the new address before it takes effect. The current
        // address (in any case) is accepted and dropped, so forms that send the
        // whole profile keep working.
        if (parsed.data.email !== undefined) {
          const currentUser = await authProvider.getUser(sharedRealmName, userId);
          if ((currentUser.email ?? '').toLowerCase() !== parsed.data.email.toLowerCase()) {
            throw new AppError(
              'The e-mail address is changed in the account console, where the new address is confirmed first',
              403,
              'EMAIL_CHANGE_NOT_ALLOWED',
              { accountConsoleUrl: `${issuerBaseUrl}/realms/${sharedRealmName}/account` },
            );
          }
          delete update.email;
        }

        const user = await authProvider.updateUser(sharedRealmName, userId, update);
        reply.send({ data: ownProfile(user) });
      },
    );
  };
}
