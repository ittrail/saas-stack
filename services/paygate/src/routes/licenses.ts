import { z } from 'zod';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { NotFoundError, ValidationError, checkRateLimit } from '@saas-stack/shared';
import type { Logger, RateLimitConfig, RedisClient } from '@saas-stack/shared';
import type { LicenseService } from '../services/license-service.js';
import { requirePlatformKey } from './platform-key.js';
import { CLUSTER_ID_PATTERN, releaseTargetProblem } from '../services/license-binding.js';

interface LicenseRouteOptions {
  licenseService: LicenseService;
  appAdminAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  redis: RedisClient;
  logger: Logger;
  /** Issuing a licence by hand needs THIS key; an app key never mints one. */
  platformAdminKey: string;
  now?: () => Date;
}

const issueSchema = z.object({
  plan: z.string().min(1).max(64),
  expiresAt: z.string().optional(),
});

/** An operator's licence ends, in the future, within three years. */
const MAX_OPERATOR_LICENSE_MS = 3 * 366 * 86_400_000;

export function operatorLicenseExpiry(raw: string | undefined, now: Date): Date {
  if (!raw) throw new ValidationError('expiresAt is required: a licence is never issued without an end');
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) throw new ValidationError(`expiresAt '${raw}' is not a date`);
  if (at.getTime() <= now.getTime()) throw new ValidationError('expiresAt must be in the future');
  if (at.getTime() - now.getTime() > MAX_OPERATOR_LICENSE_MS) {
    throw new ValidationError('expiresAt is more than three years away; issue a shorter licence and renew it');
  }
  return at;
}

const releaseSchema = z.object({
  by: z.enum(['holder', 'operator']),
  /** The installation the licence moves to. Required for a holder (releaseTargetProblem). */
  cluster_id: z.string().optional(),
});

const renewSchema = z.object({
  license: z.string().min(1).max(8192),
  /** The installation asking. Optional: an older instance sends none. */
  cluster_id: z.string().regex(CLUSTER_ID_PATTERN).optional(),
});

// Tighter than the service-wide limit: this route verifies a signature and
// makes a cross-service call, and a legitimate installation checks in daily.
const RENEW_RATE_LIMIT: RateLimitConfig = {
  keyPrefix: 'rl:paygate:license-renew',
  maxRequests: 10,
  windowSeconds: 60,
};

/**
 * Fetching a licence, two ways.
 *
 * A running instance collects its own current licence rather than waiting for
 * a human to paste one out of an email — which is what makes a renewal reach a
 * container that would otherwise keep the expired key and lock its own
 * customer out.
 *
 * `POST /api/v1/licenses/renew` is the one customers use. **The licence
 * authenticates itself**: a customer running the software on their own
 * hardware is not a registered app on this stack — no app id, no API key, and
 * certainly not the platform admin key, which can act on every app here and
 * must never leave it. The only credential they hold is the licence, so that
 * is the credential.
 *
 * `GET /api/v1/:appId/users/:userId/license` is for OUR OWN registered apps,
 * which do hold an app API key, and is authenticated exactly like paygate's
 * other per-user admin routes.
 */
export async function licenseRoutes(
  fastify: FastifyInstance,
  options: LicenseRouteOptions,
): Promise<void> {
  const { licenseService, appAdminAuth, redis, logger } = options;
  const now = options.now ?? (() => new Date());

  // Same guard as the admin plugin, for the same reason: user_id is a uuid
  // column, and a non-uuid reaching postgres comes back as INTERNAL_ERROR,
  // which reads like a fault in the stack rather than a bad request.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  fastify.addHook('preHandler', async (request) => {
    const userId = (request.params as { userId?: string } | undefined)?.userId;
    if (userId !== undefined && !UUID_RE.test(userId)) {
      throw new ValidationError(`Invalid user id '${userId}': expected a uuid`);
    }
  });

  // POST /api/v1/licenses/renew — the licence is the credential.
  //
  // No API key, and deliberately so. An EXPIRED licence still verifies here,
  // which is the whole point: a signature does not care about expiry, and
  // expiry is exactly when a renewal needs collecting. Replay buys nothing —
  // whoever holds a licence gets back the licence they already hold — and
  // nothing about the holder is returned beyond what the licence already says.
  fastify.post(
    '/api/v1/licenses/renew',
    async (request, reply) => {
      let limit;
      try {
        limit = await checkRateLimit(redis, RENEW_RATE_LIMIT, request.ip);
      } catch (err) {
        // Fail closed, as everywhere else here: an unverifiable rate limit is
        // not a reason to allow unmetered signature checks.
        logger.error({ err }, 'Rate limiter unavailable for licence renewal, failing closed');
        return reply.status(503).send({
          error: 'SERVICE_UNAVAILABLE',
          message: 'Service temporarily unavailable',
        });
      }
      if (!limit.allowed) {
        return reply.status(429).send({ error: 'RATE_LIMITED', message: 'Too many requests' });
      }

      const parsed = renewSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const result = await licenseService.renewFromLicense(parsed.data.license, parsed.data.cluster_id);

      if (result.status === 'invalid') {
        return reply.status(401).send({ error: 'UNAUTHORIZED', message: result.reason });
      }

      if (result.status === 'bound_elsewhere') {
        return reply.status(409).send({
          error: 'LICENSE_BOUND',
          message:
            'This licence is bound to another installation. Its holder can move it to this one in the account portal.',
        });
      }

      if (result.status === 'no_current_license') {
        // 404, not 403: the caller's licence was genuine, there simply is no
        // newer one. An installation reads this as "keep what you have and
        // let it run out", never as "your key is bad".
        return reply.status(404).send({ error: 'NOT_FOUND', message: result.reason });
      }

      return reply.send({
        data: {
          license: result.license.license,
          holder: result.license.holder,
          plan: result.license.plan,
          entitlements: result.license.entitlements,
          issued_at: result.license.issuedAt,
          expires_at: result.license.expiresAt,
          grace_until: result.license.graceUntil,
        },
      });
    },
  );

  // POST /api/v1/:appId/users/:userId/license — the operator issues one by hand.
  //
  // For a licence no subscription pays for: the operator's own hosted
  // instance, a partner, a pilot. Same signing key, same record, same mail to
  // the holder, and the holder's instance renews it through /licenses/renew
  // like any other until it runs out. ONLY the platform admin key: an app key
  // is held by the app itself, and an app that could mint its own licence
  // would need no licence at all. The plan must be one the app lists under
  // `licensing.plans`, and the licence always ends.
  fastify.post<{ Params: { appId: string; userId: string } }>(
    '/api/v1/:appId/users/:userId/license',
    { preHandler: requirePlatformKey(options.platformAdminKey) },
    async (request, reply) => {
      const { appId, userId } = request.params;
      const parsed = issueSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }
      const expiresAt = operatorLicenseExpiry(parsed.data.expiresAt, now());
      const license = await licenseService.issueByOperator({ appId, userId, plan: parsed.data.plan, expiresAt });
      if (!license) {
        throw new ValidationError(`Plan '${parsed.data.plan}' is not licensed by app '${appId}' (licensing.plans)`);
      }
      logger.info({ appId, userId, plan: license.plan, expiresAt: license.expiresAt }, 'Licence issued by the operator');
      return reply.status(201).send({
        data: {
          license: license.license,
          holder: license.holder,
          plan: license.plan,
          entitlements: license.entitlements,
          issued_at: license.issuedAt,
          expires_at: license.expiresAt,
          grace_until: license.graceUntil,
          delivered_to: license.deliveredTo,
        },
      });
    },
  );

  // POST /api/v1/:appId/users/:userId/license/release — move the binding.
  //
  // The admin portal holds the platform key for both the holder's page and the
  // operator's; `by` says which of them is asking, and only a holder is held
  // to the once-a-week limit. `cluster_id` names the installation the licence
  // moves to. A holder must name one: an open release would let any copy of
  // an old key win the race to bind it. The operator may leave it out, and the
  // next installation that renews takes the licence (on purpose).
  fastify.post<{ Params: { appId: string; userId: string } }>(
    '/api/v1/:appId/users/:userId/license/release',
    { preHandler: requirePlatformKey(options.platformAdminKey) },
    async (request, reply) => {
      const { appId, userId } = request.params;
      const parsed = releaseSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }
      const { by, cluster_id: target } = parsed.data;
      const problem = releaseTargetProblem(by, target);
      if (problem) throw new ValidationError(problem);
      const result = await licenseService.release(appId, userId, by, target);
      switch (result.status) {
        case 'no_license':
          throw new NotFoundError('License', `${appId}/${userId}`);
        case 'too_soon':
          return reply.status(409).send({
            error: 'RELEASE_TOO_SOON',
            message: 'A licence can be released once every seven days.',
            next_allowed_at: result.nextAllowedAt,
          });
        case 'target_required':
          // The early check above normally catches this; the service enforces it too.
          throw new ValidationError(releaseTargetProblem(by, target) ?? 'cluster_id is required for a holder release');
        case 'release_conflict':
          return reply.status(409).send({
            error: 'RELEASE_CONFLICT',
            message: 'The licence was moved by another request at the same time; try again.',
          });
        case 'already_bound_there':
          return reply.status(409).send({
            error: 'ALREADY_BOUND_THERE',
            message: 'The licence is already bound to that installation; nothing changed.',
          });
        case 'not_bound':
          return reply.send({ data: { released: false } });
        case 'released':
          return reply.send({
            data: { released: true, previous_cluster_id: result.previousClusterId, cluster_id: result.clusterId },
          });
      }
    },
  );

  // GET /api/v1/:appId/users/:userId/license
  fastify.get<{ Params: { appId: string; userId: string } }>(
    '/api/v1/:appId/users/:userId/license',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId, userId } = request.params;
      const license = await licenseService.getCurrent(appId, userId);

      if (!license) throw new NotFoundError('License', `${appId}/${userId}`);

      return reply.send({
        data: {
          license: license.license,
          holder: license.holder,
          plan: license.plan,
          entitlements: license.entitlements,
          issued_at: license.issuedAt,
          expires_at: license.expiresAt,
          grace_until: license.graceUntil,
          delivered_at: license.deliveredAt,
          cluster_id: license.clusterId,
          cluster_bound_at: license.clusterBoundAt,
        },
      });
    },
  );
}
