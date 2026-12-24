import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AuthProvider, UpdateUserInput } from '@saas-stack/shared';
import { AppError, ValidationError } from '@saas-stack/shared';
import { meansSuspendedToo } from './internal.js';
import type { MailLimit } from '../middleware/mail-limit.js';

interface RouteParams {
  appId: string;
}

interface UserRouteParams extends RouteParams {
  userId: string;
}

export interface UserRouteOptions {
  /**
   * Whether every app's users live in one realm. That is what makes a user
   * a SHARED identity, and it is the only mode in which an app key is held
   * back from the operations below; with a realm per tenant the realm is the
   * app's own and an app key may do all of them.
   */
  sharedRealm: boolean;
  /** How many mails an app key can have sent. Unset: not counted. */
  mailLimit?: MailLimit;
}

const createUserSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters').optional(),
  firstName: z.string().max(255).optional(),
  lastName: z.string().max(255).optional(),
  emailVerified: z.boolean().optional(),
  enabled: z.boolean().optional(),
  attributes: z.record(z.string(), z.string()).optional(),
});

const updateUserSchema = z.object({
  email: z.string().email('Invalid email address').optional(),
  firstName: z.string().max(255).optional(),
  lastName: z.string().max(255).optional(),
  emailVerified: z.boolean().optional(),
  enabled: z.boolean().optional(),
  attributes: z.record(z.string(), z.string()).optional(),
});

const listUsersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().optional(),
  email: z.string().optional(),
  enabled: z
    .string()
    .optional()
    .transform((val) => {
      if (val === 'true') return true;
      if (val === 'false') return false;
      return undefined;
    }),
  sortBy: z.string().optional(),
  sortOrder: z.enum(['asc', 'desc']).optional(),
});

const setPasswordSchema = z.object({
  password: z.string().min(8, 'Password must be at least 8 characters'),
  temporary: z.boolean().default(false),
});

/**
 * THE SPLIT (audit F-02).
 *
 * In shared-realm mode a Keycloak user is one identity for every app on the
 * stack. Membership — the `app_access_<app>` marker — only says that a person
 * has signed into an app once, so an app key that could set that person's
 * password, change their address, disable the account or delete it would be
 * holding destructive control over an identity that belongs to every other
 * product they use. Those operations are the PLATFORM's: they need
 * PLATFORM_ADMIN_KEY. An app key keeps everything that stays inside the app —
 * the profile names, its own attributes, its listing, a reset-password mail
 * that only the account's owner can act on — and its DELETE means "leave
 * this app".
 *
 * CREATING is the same split. An app key opens an account for an address, and
 * the address's owner takes it over: it starts unverified, enabled and without
 * a password, and the reset-password mail lets them choose one. A password the
 * app chose, or a verified flag it set, would be an identity in every other
 * product for somebody who never asked for one.
 */
class SharedIdentityError extends AppError {
  constructor(what: string, instead = 'Use PLATFORM_ADMIN_KEY, or the operator directory.') {
    super(
      `${what} belongs to the platform, not to an app: in shared-realm mode the user is one ` +
        `identity for every app on the stack. ${instead}`,
      403,
      'SHARED_IDENTITY',
    );
    this.name = 'SharedIdentityError';
  }
}

const CREATE_INSTEAD =
  'Leave out `password`, `emailVerified` and `enabled`, then call reset-password: the person chooses a password by mail.';

export function userRoutes(authProvider: AuthProvider, options: UserRouteOptions) {
  const { sharedRealm, mailLimit } = options;

  /** Refuse an app key what the platform alone may do. No-op for the platform key and outside shared-realm mode. */
  function requirePlatform(request: FastifyRequest, what: string, instead?: string): void {
    if (sharedRealm && !request.platformAdmin) throw new SharedIdentityError(what, instead);
  }

  return async function userPlugin(fastify: FastifyInstance): Promise<void> {

    // POST /api/v1/:appId/users - Create user
    fastify.post<{ Params: RouteParams }>(
      '/api/v1/:appId/users',
      async (request: FastifyRequest<{ Params: RouteParams }>, reply: FastifyReply) => {
        const parsed = createUserSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', {
            errors: parsed.error.issues,
          });
        }

        // What a new account has anyway may be said, as forms do.
        const { password, emailVerified, enabled } = parsed.data;
        if (password !== undefined) requirePlatform(request, 'The password', CREATE_INSTEAD);
        if (emailVerified === true) requirePlatform(request, 'The email-verified flag', CREATE_INSTEAD);
        if (enabled === false) requirePlatform(request, 'Enabling or disabling the account', CREATE_INSTEAD);

        // `attributes` may not carry a membership marker; the provider drops
        // any it is handed and stamps this app's own (audit F-01).
        const user = await authProvider.createUser(request.authTenantId, parsed.data);
        reply.status(201).send({ data: user });
      },
    );

    // GET /api/v1/:appId/users - List users
    fastify.get<{ Params: RouteParams }>(
      '/api/v1/:appId/users',
      async (request: FastifyRequest<{ Params: RouteParams }>, reply: FastifyReply) => {
        const parsed = listUsersQuerySchema.safeParse(request.query);
        if (!parsed.success) {
          throw new ValidationError('Invalid query parameters', {
            errors: parsed.error.issues,
          });
        }

        const result = await authProvider.listUsers(request.authTenantId, parsed.data);
        reply.send({ data: result.items, pagination: result.pagination });
      },
    );

    // GET /api/v1/:appId/users/:userId - Get user
    fastify.get<{ Params: UserRouteParams }>(
      '/api/v1/:appId/users/:userId',
      async (request: FastifyRequest<{ Params: UserRouteParams }>, reply: FastifyReply) => {
        const user = await authProvider.getUser(request.authTenantId, request.params.userId);
        reply.send({ data: user });
      },
    );

    // PATCH /api/v1/:appId/users/:userId - Update user
    fastify.patch<{ Params: UserRouteParams }>(
      '/api/v1/:appId/users/:userId',
      async (request: FastifyRequest<{ Params: UserRouteParams }>, reply: FastifyReply) => {
        const parsed = updateUserSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', {
            errors: parsed.error.issues,
          });
        }

        const update: UpdateUserInput = { ...parsed.data };
        if (update.email !== undefined) requirePlatform(request, 'The email address');
        if (update.emailVerified !== undefined) requirePlatform(request, 'The email-verified flag');
        if (update.enabled !== undefined) requirePlatform(request, 'Enabling or disabling the account');

        // An administrative address change is no more proof of ownership than
        // a self-service one: the new address starts unverified and gets a
        // verification mail, unless the caller asserted the flag itself.
        let emailChanged = false;
        if (update.email !== undefined) {
          const current = await authProvider.getUser(request.authTenantId, request.params.userId);
          emailChanged = (current.email ?? '').toLowerCase() !== update.email.toLowerCase();
          if (!emailChanged) {
            delete update.email;
          } else if (update.emailVerified === undefined) {
            update.emailVerified = false;
          }
        }
        if (emailChanged && update.emailVerified === false) await mailLimit?.(request);

        const user = await authProvider.updateUser(
          request.authTenantId,
          request.params.userId,
          update,
        );

        if (emailChanged && user.emailVerified === false) {
          try {
            await authProvider.sendVerifyEmail(request.authTenantId, request.params.userId);
          } catch (err) {
            request.log.error({ err, userId: request.params.userId }, 'Failed to send verification email after an address change');
          }
        }

        reply.send({ data: user });
      },
    );

    // DELETE /api/v1/:appId/users/:userId - Delete the identity (platform), or leave the app (app key)
    fastify.delete<{ Params: UserRouteParams }>(
      '/api/v1/:appId/users/:userId',
      async (request: FastifyRequest<{ Params: UserRouteParams }>, reply: FastifyReply) => {
        if (sharedRealm && !request.platformAdmin) {
          if (!authProvider.leaveApp) throw new SharedIdentityError('Deleting the account');
          await authProvider.leaveApp(request.authTenantId, request.params.userId);
          reply.status(204).send();
          return;
        }
        await authProvider.deleteUser(request.authTenantId, request.params.userId, meansSuspendedToo(request.query));
        reply.status(204).send();
      },
    );

    // POST /api/v1/:appId/users/:userId/reset-password
    fastify.post<{ Params: UserRouteParams }>(
      '/api/v1/:appId/users/:userId/reset-password',
      async (request: FastifyRequest<{ Params: UserRouteParams }>, reply: FastifyReply) => {
        await mailLimit?.(request);
        await authProvider.resetPassword(request.authTenantId, request.params.userId);
        reply.send({ message: 'Password reset email sent' });
      },
    );

    // PUT /api/v1/:appId/users/:userId/set-password
    fastify.put<{ Params: UserRouteParams }>(
      '/api/v1/:appId/users/:userId/set-password',
      async (request: FastifyRequest<{ Params: UserRouteParams }>, reply: FastifyReply) => {
        requirePlatform(request, 'Setting the password');
        const parsed = setPasswordSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid request body', {
            errors: parsed.error.issues,
          });
        }

        await authProvider.setPassword(
          request.authTenantId,
          request.params.userId,
          parsed.data.password,
          parsed.data.temporary,
        );
        reply.send({ message: 'Password updated' });
      },
    );

    // POST /api/v1/:appId/users/:userId/enable
    fastify.post<{ Params: UserRouteParams }>(
      '/api/v1/:appId/users/:userId/enable',
      async (request: FastifyRequest<{ Params: UserRouteParams }>, reply: FastifyReply) => {
        requirePlatform(request, 'Enabling the account');
        const user = await authProvider.updateUser(
          request.authTenantId,
          request.params.userId,
          { enabled: true },
        );
        reply.send({ data: user });
      },
    );

    // POST /api/v1/:appId/users/:userId/disable
    fastify.post<{ Params: UserRouteParams }>(
      '/api/v1/:appId/users/:userId/disable',
      async (request: FastifyRequest<{ Params: UserRouteParams }>, reply: FastifyReply) => {
        requirePlatform(request, 'Disabling the account');
        const user = await authProvider.updateUser(
          request.authTenantId,
          request.params.userId,
          { enabled: false },
        );
        reply.send({ data: user });
      },
    );
  };
}
