import crypto from 'node:crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import { apiKeys, apps } from '@saas-stack/db';
import { AppError, UnauthorizedError, ForbiddenError, verifyApiKey, getKeyPrefix, checkLockout, recordFailure, clearFailures } from '@saas-stack/shared';
import type { PlatformDb } from '@saas-stack/db';
import type { Logger, RedisClient, LockoutConfig } from '@saas-stack/shared';

declare module 'fastify' {
  interface FastifyRequest {
    appId: string;
    authTenantId: string;
    apiKeyScopes: string[];
    /**
     * True when the caller presented PLATFORM_ADMIN_KEY. The one thing an app
     * key can never be, and what the routes that act on a SHARED identity —
     * its password, its address, its enabled flag, its existence — check
     * (audit F-02). Scopes cannot say this: an app key could be minted with
     * any scope, and none of them may reach past the app.
     */
    platformAdmin: boolean;
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

const AUTH_GW_LOCKOUT_CONFIG: LockoutConfig = {
  keyPrefix: 'lockout:auth-gw',
  maxFailures: 10,
  lockoutSeconds: 300, // 5 minutes
  windowSeconds: 600,  // 10-minute tracking window
};

export function createAuthMiddleware(db: PlatformDb, logger: Logger, platformAdminKey: string, redis: RedisClient) {
  return async function authMiddleware(
    request: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    // Check lockout before processing
    let locked: boolean;
    try {
      locked = await checkLockout(redis, AUTH_GW_LOCKOUT_CONFIG, request.ip);
    } catch (err) {
      // Fail closed: lockout state is unknown without Redis — brute-force
      // protection must not silently disable during an outage.
      logger.error({ err }, 'Lockout check unavailable (Redis down?), failing closed');
      throw new AppError('Service temporarily unavailable', 503, 'SERVICE_UNAVAILABLE');
    }
    if (locked) {
      throw new UnauthorizedError('Too many failed attempts. Please try again later.');
    }

    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedError('Missing or invalid Authorization header');
    }

    const apiKey = authHeader.slice(7);
    if (!apiKey) {
      throw new UnauthorizedError('Empty API key');
    }

    // PLATFORM_ADMIN_KEY bypass: allows the admin portal to manage any app
    if (timingSafeEqual(apiKey, platformAdminKey)) {
      const appId = (request.params as { appId?: string })?.appId;
      if (!appId) {
        throw new UnauthorizedError('Platform admin key requires appId in route params');
      }

      const appRows = await db.select().from(apps).where(eq(apps.appId, appId));
      if (appRows.length === 0) {
        throw new UnauthorizedError('App not found');
      }
      const app = appRows[0];
      if (app.status !== 'active') {
        throw new ForbiddenError('App is not active');
      }
      if (!app.authTenantId) {
        throw new ForbiddenError('App does not have an auth tenant configured');
      }

      request.appId = appId;
      request.authTenantId = app.authTenantId;
      request.apiKeyScopes = ['*'];
      request.platformAdmin = true;
      return;
    }

    try {
      const prefix = getKeyPrefix(apiKey);

      // Look up API key by prefix
      const keyRows = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.keyPrefix, prefix));

      if (keyRows.length === 0) {
        throw new UnauthorizedError('Invalid API key');
      }

      // Verify the full hash for each matching prefix
      let matchedKey: typeof keyRows[0] | null = null;
      for (const row of keyRows) {
        const valid = await verifyApiKey(apiKey, row.keyHash);
        if (valid) {
          matchedKey = row;
          break;
        }
      }

      if (!matchedKey) {
        throw new UnauthorizedError('Invalid API key');
      }

      // Check if key is revoked
      if (matchedKey.revokedAt) {
        throw new UnauthorizedError('API key has been revoked');
      }

      // Check expiry
      if (matchedKey.expiresAt && new Date(matchedKey.expiresAt) < new Date()) {
        throw new UnauthorizedError('API key has expired');
      }

      // Check scopes: require 'app_admin' scope for management endpoints
      const requiredScope = 'app_admin';
      if (!matchedKey.scopes.includes(requiredScope) && !matchedKey.scopes.includes('*')) {
        throw new ForbiddenError(`API key missing required scope: ${requiredScope}`);
      }

      // The key names its app; the URL names an app. They have to agree.
      // Acting on the key's app while the URL said another was not
      // exploitable — the key's app is what was used — but a call that
      // silently operates on a different app than it addressed is a call
      // whose author believes something false.
      const urlAppId = (request.params as { appId?: string })?.appId;
      if (urlAppId && urlAppId !== matchedKey.appId) {
        throw new ForbiddenError(`This API key belongs to app '${matchedKey.appId}', not '${urlAppId}'`);
      }

      // Resolve appId to get authTenantId
      const appRows = await db
        .select()
        .from(apps)
        .where(eq(apps.appId, matchedKey.appId));

      if (appRows.length === 0) {
        throw new UnauthorizedError('App not found for this API key');
      }

      const app = appRows[0];
      if (app.status !== 'active') {
        throw new ForbiddenError('App is not active');
      }

      if (!app.authTenantId) {
        throw new ForbiddenError('App does not have an auth tenant configured');
      }

      // Update last used timestamp (fire and forget)
      db.update(apiKeys)
        .set({ lastUsedAt: new Date() })
        .where(eq(apiKeys.keyId, matchedKey.keyId))
        .then(() => {})
        .catch((err) => logger.error({ err }, 'Failed to update API key lastUsedAt'));

      // Clear failure counter on success
      clearFailures(redis, AUTH_GW_LOCKOUT_CONFIG, request.ip).catch(() => {});

      // Attach to request
      request.appId = matchedKey.appId;
      request.authTenantId = app.authTenantId;
      request.apiKeyScopes = matchedKey.scopes;
      request.platformAdmin = false;
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        // Record failure for lockout tracking
        recordFailure(redis, AUTH_GW_LOCKOUT_CONFIG, request.ip).catch(() => {});
      }
      throw err;
    }
  };
}
