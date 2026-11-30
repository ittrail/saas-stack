import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { AuthProvider, UpdateUserInput } from '@saas-stack/shared';
import { UnauthorizedError, ValidationError } from '@saas-stack/shared';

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
        reply.send({ data: user });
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

        // A self-service email change must never inherit the previous verified
        // status — the user has not proven ownership of the new address. Force it
        // back to unverified and send a fresh verification mail. Without this, a
        // user could point `email` at an address they don't own and keep
        // `email_verified: true`, forging a trust signal other services rely on.
        let emailChanged = false;
        if (parsed.data.email !== undefined) {
          const currentUser = await authProvider.getUser(sharedRealmName, userId);
          emailChanged =
            (currentUser.email ?? '').toLowerCase() !== parsed.data.email.toLowerCase();
          if (emailChanged) {
            update.emailVerified = false;
          } else {
            // No actual change — drop it so we don't needlessly reset verification.
            delete update.email;
          }
        }

        const user = await authProvider.updateUser(sharedRealmName, userId, update);

        if (emailChanged) {
          // The address is already stored unverified (the safe state), so a mail
          // failure (e.g. SMTP not configured) must not fail the profile update.
          try {
            await authProvider.sendVerifyEmail(sharedRealmName, userId);
          } catch (err) {
            request.log.error(
              { err, userId },
              'Failed to send verification email after self-service email change',
            );
          }
        }

        reply.send({ data: user });
      },
    );
  };
}
