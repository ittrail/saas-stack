import crypto from 'node:crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, isNull, lt, or } from 'drizzle-orm';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { apiKeys, apps } from '@saas-stack/db';
import { hashApiKey, UnauthorizedError, checkLockout, recordFailure, clearFailures } from '@saas-stack/shared';
import { forgetKeyOwner, rememberKeyOwner } from '../rate-limits.js';
import type { PlatformDb } from '@saas-stack/db';
import type { RedisClient, Logger, LockoutConfig } from '@saas-stack/shared';

declare module 'fastify' {
  interface FastifyRequest {
    appId: string;
    userId?: string;
    apiKeyRecord?: {
      keyId: string;
      appId: string;
      scopes: string[];
    };
  }
}

interface AuthMiddlewareOptions {
  platformDb: PlatformDb;
  redis: RedisClient;
  logger: Logger;
  platformAdminKey?: string;
  /** Expected `iss` of user JWTs (e.g. https://auth.example.com/realms/saas-stack). */
  expectedIssuer?: string;
  /**
   * The stack's own first-party web client (the admin portal). A token minted
   * for it is accepted for any app — see STACK_PORTAL_CLIENT_ID in config.ts.
   * Empty (the default) means only `<appId>-app` tokens are accepted.
   */
  stackPortalClientId?: string;
}

/**
 * Post-verification claim checks: only Keycloak *access* tokens (typ Bearer)
 * that were issued to this app's own OIDC client (`azp === <appId>-app`) are
 * accepted — in shared-realm mode the signature alone doesn't isolate tenants.
 *
 * The one exception is the stack's own portal client, which serves the hosted
 * manage-my-plan page for every app and therefore cannot hold a per-app token.
 * It is still the user's own token: `userId` is taken from `sub` regardless, so
 * widening this does not widen WHOSE billing a caller can reach, only which
 * client may ask on that user's behalf.
 */
function assertAppAccessToken(
  payload: Record<string, unknown>,
  appId: string,
  stackPortalClientId?: string,
): void {
  if ((payload.typ as string | undefined) !== 'Bearer') {
    throw new UnauthorizedError('Invalid token type (expected an access token)');
  }
  const azp = payload.azp as string | undefined;
  if (azp === `${appId}-app`) return;
  if (stackPortalClientId && azp === stackPortalClientId) return;
  throw new UnauthorizedError('Token was not issued for this app');
}

const PAYGATE_LOCKOUT_CONFIG: LockoutConfig = {
  keyPrefix: 'lockout:paygate',
  maxFailures: 10,
  lockoutSeconds: 300, // 5 minutes
  windowSeconds: 600,  // 10-minute tracking window
};

function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/** Never the id of a stored key: those are uuids. */
const PLATFORM_ADMIN_KEY_ID = 'platform-admin';

/** Whether `appAdminAuth` let the request in on the platform admin key rather than on the app's own. */
export function isPlatformAdmin(request: FastifyRequest): boolean {
  return request.apiKeyRecord?.keyId === PLATFORM_ADMIN_KEY_ID;
}

/** Whether an API key's scopes grant the required capability ('*' = all). */
function hasScope(scopes: string[], required: string): boolean {
  return scopes.includes('*') || scopes.includes(required);
}

/**
 * REFUSE ANYTHING BILLABLE FOR AN APP THAT IS NOT LIVE.
 *
 * A soft-deleted app used to keep billing: nothing outside platform_db's own
 * `apps` table looked at `deleted_at` at all, so its widget could still open a
 * checkout, change a plan and spend credits. `status` was checked in ONE place
 * — the API-key lookup — and the JWT path never checked anything.
 *
 * So the check lives in one function that both paths call, and it reads
 * `deleted_at` as well as `status`: they are set together, and a guard that
 * trusts only one of two columns is how the first one got missed.
 */
function assertLive(app: { status: string; deletedAt: Date | null } | undefined): void {
  if (!app || app.deletedAt !== null || app.status !== 'active') {
    throw new UnauthorizedError('App not found or inactive');
  }
}

async function assertAppBillable(platformDb: PlatformDb, appId: string): Promise<void> {
  const rows = await platformDb
    .select({ status: apps.status, deletedAt: apps.deletedAt })
    .from(apps)
    .where(eq(apps.appId, appId))
    .limit(1);

  assertLive(rows[0]);
}

/** How often `last_used_at` of a key in use is written. */
const LAST_USED_EVERY_MS = 300_000;

async function validateApiKey(
  authorization: string | undefined,
  platformDb: PlatformDb,
  redis: RedisClient,
  logger: Logger,
): Promise<{ keyId: string; appId: string; scopes: string[] }> {
  if (!authorization) {
    throw new UnauthorizedError('Missing Authorization header');
  }

  const token = authorization.startsWith('Bearer ')
    ? authorization.slice(7)
    : authorization;

  if (!token) {
    throw new UnauthorizedError('Invalid Authorization header format');
  }

  const keyHash = await hashApiKey(token);
  try {
    const keyRecord = await lookUpKey(keyHash, platformDb, logger);
    await rememberKeyOwner(redis, keyHash, keyRecord.appId);
    return keyRecord;
  } catch (err) {
    if (err instanceof UnauthorizedError) await forgetKeyOwner(redis, keyHash);
    throw err;
  }
}

async function lookUpKey(
  keyHash: string,
  platformDb: PlatformDb,
  logger: Logger,
): Promise<{ keyId: string; appId: string; scopes: string[] }> {
  // One lookup by the unique hash, on every call: a key is worth what this
  // table says NOW. A remembered answer let a key work on after it had been
  // revoked, and it saved nothing, since the app's state is read anyway.
  const [keyRecord] = await platformDb
    .select({
      keyId: apiKeys.keyId,
      appId: apiKeys.appId,
      scopes: apiKeys.scopes,
      expiresAt: apiKeys.expiresAt,
      appStatus: apps.status,
      appDeletedAt: apps.deletedAt,
    })
    .from(apiKeys)
    .innerJoin(apps, eq(apps.appId, apiKeys.appId))
    .where(and(eq(apiKeys.keyHash, keyHash), isNull(apiKeys.revokedAt)))
    .limit(1);

  if (!keyRecord) {
    throw new UnauthorizedError('Invalid API key');
  }
  if (keyRecord.expiresAt && keyRecord.expiresAt < new Date()) {
    throw new UnauthorizedError('API key has expired');
  }
  assertLive({ status: keyRecord.appStatus, deletedAt: keyRecord.appDeletedAt });

  // In the background, and at most every five minutes per key.
  platformDb
    .update(apiKeys)
    .set({ lastUsedAt: new Date() })
    .where(and(
      eq(apiKeys.keyId, keyRecord.keyId),
      or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, new Date(Date.now() - LAST_USED_EVERY_MS))),
    ))
    .then(() => {})
    .catch((err) => logger.error({ err }, 'Failed to update API key last_used_at'));

  return { keyId: keyRecord.keyId, appId: keyRecord.appId, scopes: keyRecord.scopes };
}

// JWKS cache by issuer
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

async function getJWKS(
  appId: string,
  platformDb: PlatformDb,
  redis: RedisClient,
  _logger: Logger,
): Promise<ReturnType<typeof createRemoteJWKSet>> {
  // Check if we already have a cached JWKS function
  const cacheKey = `jwks_uri:${appId}`;
  let jwksUri = await redis.get(cacheKey);

  if (!jwksUri) {
    // Look up the app's auth tenant to derive JWKS URI
    const appResults = await platformDb
      .select({ authTenantId: apps.authTenantId, config: apps.config })
      .from(apps)
      .where(eq(apps.appId, appId))
      .limit(1);

    if (appResults.length === 0 || !appResults[0].authTenantId) {
      throw new UnauthorizedError('App has no auth configuration');
    }

    const appConfig = appResults[0].config as Record<string, unknown>;
    const authBaseUrl = (appConfig.authBaseUrl as string) ?? process.env.AUTH_GATEWAY_URL ?? 'http://localhost:3000';
    jwksUri = `${authBaseUrl}/api/v1/${appResults[0].authTenantId}/protocol/openid-connect/certs`;

    // Cache the URI for 1 hour
    await redis.set(cacheKey, jwksUri, 3600);
  }

  if (!jwksCache.has(jwksUri)) {
    const jwksUrl = new URL(jwksUri);
    jwksCache.set(jwksUri, createRemoteJWKSet(jwksUrl));
  }

  return jwksCache.get(jwksUri)!;
}

export function createAppAdminAuth(options: AuthMiddlewareOptions) {
  const { platformDb, redis, logger, platformAdminKey } = options;

  return async function appAdminAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    // Check lockout before processing
    let locked: boolean;
    try {
      locked = await checkLockout(redis, PAYGATE_LOCKOUT_CONFIG, request.ip);
    } catch (err) {
      // Fail closed: lockout state is unknown without Redis — brute-force
      // protection must not silently disable during an outage.
      logger.error({ err }, 'Lockout check unavailable (Redis down?), failing closed');
      reply.status(503).send({
        error: 'SERVICE_UNAVAILABLE',
        message: 'Service temporarily unavailable',
      });
      return;
    }
    if (locked) {
      reply.status(401).send({
        error: 'UNAUTHORIZED',
        message: 'Too many failed attempts. Please try again later.',
      });
      return;
    }

    try {
      // PLATFORM_ADMIN_KEY bypass: allows the admin portal to manage any app
      const authorization = request.headers.authorization;
      if (platformAdminKey && authorization?.startsWith('Bearer ')) {
        const token = authorization.slice(7);
        if (token && timingSafeEqual(token, platformAdminKey)) {
          const appId = (request.params as { appId?: string })?.appId;
          if (!appId) {
            throw new UnauthorizedError('Platform admin key requires appId in route params');
          }
          request.appId = appId;
          request.apiKeyRecord = { keyId: PLATFORM_ADMIN_KEY_ID, appId, scopes: ['*'] };
          return;
        }
      }

      const keyRecord = await validateApiKey(
        authorization,
        platformDb,
        redis,
        logger,
      );

      // Tenant isolation: the API key must belong to the app named in the route.
      const routeAppId = (request.params as { appId?: string })?.appId;
      if (routeAppId && routeAppId !== keyRecord.appId) {
        reply.status(403).send({
          error: 'FORBIDDEN',
          message: 'API key is not authorized for this app',
        });
        return;
      }

      // Billing-admin operations require the 'billing' scope (or '*').
      if (!hasScope(keyRecord.scopes, 'billing')) {
        reply.status(403).send({
          error: 'FORBIDDEN',
          message: "API key is missing the required scope: 'billing'",
        });
        return;
      }

      request.appId = keyRecord.appId;
      request.apiKeyRecord = keyRecord;

      // Clear failure counter on success
      clearFailures(redis, PAYGATE_LOCKOUT_CONFIG, request.ip).catch(() => {});
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        // Record failure for lockout tracking
        recordFailure(redis, PAYGATE_LOCKOUT_CONFIG, request.ip).catch(() => {});
        reply.status(err.statusCode).send({
          error: err.code,
          message: err.message,
        });
        return;
      }
      throw err;
    }
  };
}

export function createAppUserAuth(options: AuthMiddlewareOptions) {
  const { platformDb, redis, logger, expectedIssuer } = options;

  return async function appUserAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    // Check lockout before processing
    let locked: boolean;
    try {
      locked = await checkLockout(redis, PAYGATE_LOCKOUT_CONFIG, request.ip);
    } catch (err) {
      // Fail closed: lockout state is unknown without Redis — brute-force
      // protection must not silently disable during an outage.
      logger.error({ err }, 'Lockout check unavailable (Redis down?), failing closed');
      reply.status(503).send({
        error: 'SERVICE_UNAVAILABLE',
        message: 'Service temporarily unavailable',
      });
      return;
    }
    if (locked) {
      reply.status(401).send({
        error: 'UNAUTHORIZED',
        message: 'Too many failed attempts. Please try again later.',
      });
      return;
    }

    try {
      // Validate API key
      const keyRecord = await validateApiKey(
        request.headers.authorization,
        platformDb,
        redis,
        logger,
      );

      // Tenant isolation: the API key must belong to the app named in the route.
      const routeAppId = (request.params as { appId?: string })?.appId;
      if (routeAppId && routeAppId !== keyRecord.appId) {
        reply.status(403).send({
          error: 'FORBIDDEN',
          message: 'API key is not authorized for this app',
        });
        return;
      }

      // User billing operations require a billing-capable scope.
      if (!hasScope(keyRecord.scopes, 'billing') && !hasScope(keyRecord.scopes, 'credits')) {
        reply.status(403).send({
          error: 'FORBIDDEN',
          message: "API key is missing a required scope ('billing' or 'credits')",
        });
        return;
      }

      request.appId = keyRecord.appId;
      request.apiKeyRecord = keyRecord;

      // Validate user JWT
      const userToken = request.headers['x-user-token'] as string | undefined;
      if (!userToken) {
        throw new UnauthorizedError('Missing X-User-Token header');
      }

      const jwks = await getJWKS(keyRecord.appId, platformDb, redis, logger);

      const { payload } = await jwtVerify(userToken, jwks, {
        algorithms: ['RS256'],
        ...(expectedIssuer ? { issuer: expectedIssuer } : {}),
      });

      assertAppAccessToken(payload, keyRecord.appId);

      if (!payload.sub) {
        throw new UnauthorizedError('JWT missing sub claim');
      }

      request.userId = payload.sub;

      // Clear failure counter on success
      clearFailures(redis, PAYGATE_LOCKOUT_CONFIG, request.ip).catch(() => {});
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        // Record failure for lockout tracking
        recordFailure(redis, PAYGATE_LOCKOUT_CONFIG, request.ip).catch(() => {});
        reply.status(err.statusCode).send({
          error: err.code,
          message: err.message,
        });
        return;
      }
      // jose verification errors
      if (isTokenVerificationError(err)) {
        reply.status(401).send({
          error: 'UNAUTHORIZED',
          message: 'Invalid user token',
        });
        return;
      }
      throw err;
    }
  };
}

/**
 * Whether `err` says the user token did not verify -- expired, wrong
 * issuer, bad signature, no matching key -- as opposed to something failing
 * on this side. jose's errors carry an `ERR_JW*` code; the message alone is
 * not enough, since an expired token reads `"exp" claim timestamp check
 * failed` and used to fall through to a 500.
 */
export function isTokenVerificationError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && code.startsWith('ERR_JW')) return true;
  return err.message.includes('JWT') || err.message.includes('JWS') || err.message.includes('JWK');
}

export function createPublicAuth(options: AuthMiddlewareOptions) {
  const { platformDb, redis, logger, expectedIssuer, stackPortalClientId } = options;

  return async function publicAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const appId = (request.params as { appId?: string })?.appId;
      if (!appId) {
        throw new UnauthorizedError('Missing appId parameter');
      }

      // Extract JWT from Authorization: Bearer <token>
      const authorization = request.headers.authorization;
      if (!authorization || !authorization.startsWith('Bearer ')) {
        throw new UnauthorizedError('Missing or invalid Authorization header');
      }

      const token = authorization.slice(7);
      if (!token) {
        throw new UnauthorizedError('Missing bearer token');
      }

      // Before anything else: an app the platform has withdrawn sells nothing.
      // This path carries no API key at all, so it used to reach checkout,
      // plan changes and credit spend for a soft-deleted app with a token that
      // was minted before the deletion and is still perfectly valid.
      await assertAppBillable(platformDb, appId);

      const jwks = await getJWKS(appId, platformDb, redis, logger);

      const { payload } = await jwtVerify(token, jwks, {
        algorithms: ['RS256'],
        ...(expectedIssuer ? { issuer: expectedIssuer } : {}),
      });

      assertAppAccessToken(payload, appId, stackPortalClientId);

      if (!payload.sub) {
        throw new UnauthorizedError('JWT missing sub claim');
      }

      request.appId = appId;
      request.userId = payload.sub;
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        reply.status(err.statusCode).send({
          error: err.code,
          message: err.message,
        });
        return;
      }
      if (isTokenVerificationError(err)) {
        reply.status(401).send({
          error: 'UNAUTHORIZED',
          message: 'Invalid token',
        });
        return;
      }
      throw err;
    }
  };
}
