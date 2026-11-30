import type { FastifyRequest, FastifyReply } from 'fastify';
import type { AuthProvider } from '@saas-stack/shared';

/**
 * In shared-realm mode every app's users live in one Keycloak realm, so realm
 * boundaries no longer isolate tenants. This preHandler enforces that any route
 * targeting a specific `:userId` may only act on a user that belongs to the
 * caller's app — determined by the `app_access_<appId>` attribute that the OIDC
 * login flow (and admin user creation) stamps on each user.
 *
 * Routes without a `:userId` param (list/create/app-level) are unaffected. In
 * per-realm mode (no shared realm) the realm itself isolates tenants, so this is
 * a no-op.
 *
 * The refusal is RETURNED, not merely sent: a hook that sends and resolves
 * `undefined` only stops the handler while every `onSend` hook is synchronous
 * (audit F-14). Returning the reply is the contract Fastify actually makes.
 */
export function createRequireUserInApp(authProvider: AuthProvider, sharedRealmEnabled: boolean) {
  return async function requireUserInApp(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | undefined> {
    if (!sharedRealmEnabled) return undefined;

    const userId = (request.params as { userId?: string })?.userId;
    if (!userId) return undefined;

    const appId = request.appId;
    const deny = () =>
      reply.status(404).send({
        error: { code: 'NOT_FOUND', message: 'User not found' },
      });

    if (!appId) return deny();

    // The app's own view carries its own marker, and nothing else's.
    const attrs = await authProvider.getUserAttributes(request.authTenantId, userId);
    if (!attrs[`app_access_${appId}`]) return deny();
    return undefined;
  };
}
