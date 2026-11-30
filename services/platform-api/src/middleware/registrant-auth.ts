import crypto from 'node:crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import { apiKeys } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import {
  AppError,
  UnauthorizedError,
  checkLockout,
  clearFailures,
  getKeyPrefix,
  recordFailure,
  verifyApiKey,
} from '@saas-stack/shared';
import type { LockoutConfig, RedisClient } from '@saas-stack/shared';
import type { PlatformApiConfig } from '../config.js';

/**
 * Who is declaring an app (audit F-04).
 *
 * `POST /api/v1/apps` runs from inside every app on every boot, and it used to
 * take PLATFORM_ADMIN_KEY only — so the credential that opens every app, every
 * user's password and every licence on the stack sat in every tenant's
 * container. Two credentials open the route now:
 *
 *   - `platform`: PLATFORM_ADMIN_KEY, for ANY app. The operator's first
 *     registration of an app, and the operator's own convergence runs.
 *   - `app`: the app's own `ssk_` key carrying the `register` scope, for THAT
 *     app alone. The route refuses a declaration whose `app_id` is not the
 *     key's — so the key cannot create a new app id — and the key opens
 *     nothing else on the platform API but one read about its own app: the
 *     consent status an MCP resource server checks before it honours a
 *     person's token (routes/consent.ts). A first registration issues its key
 *     with this scope, so the intended life of an app is: master key once,
 *     then its own key, and the master key leaves the app's environment.
 *     Or, better, never there: the operator RESERVES the app
 *     (`POST /api/v1/pending-apps`) and hands it the key that returns, and
 *     the app's first registration with that key completes the reservation.
 */
export type Registrant = { kind: 'platform' } | { kind: 'app'; appId: string; keyId: string };

declare module 'fastify' {
  interface FastifyRequest {
    registrant?: Registrant;
  }
}

/** The scope an app key needs to declare its own app. */
export const REGISTER_SCOPE = 'register';

const REGISTRANT_LOCKOUT_CONFIG: LockoutConfig = {
  keyPrefix: 'lockout:platform',
  maxFailures: 5,
  lockoutSeconds: 600,
  windowSeconds: 600,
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

export function createRegistrantAuth(config: PlatformApiConfig, redis: RedisClient, db: PlatformDb) {
  return async function registrantAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    let locked: boolean;
    try {
      locked = await checkLockout(redis, REGISTRANT_LOCKOUT_CONFIG, request.ip);
    } catch {
      // Fail closed, exactly as the admin-key middleware does.
      throw new AppError('Service temporarily unavailable', 503, 'SERVICE_UNAVAILABLE');
    }
    if (locked) {
      throw new UnauthorizedError('Too many failed attempts. Please try again later.');
    }

    const fail = (message: string): never => {
      recordFailure(redis, REGISTRANT_LOCKOUT_CONFIG, request.ip).catch(() => {});
      throw new UnauthorizedError(message);
    };

    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) fail('Missing or malformed Authorization header');
    const token = authHeader!.slice(7);
    if (!token) fail('Missing bearer token');

    if (timingSafeEqual(token, config.PLATFORM_ADMIN_KEY)) {
      clearFailures(redis, REGISTRANT_LOCKOUT_CONFIG, request.ip).catch(() => {});
      request.registrant = { kind: 'platform' };
      return;
    }

    if (!token.startsWith('ssk_')) fail('Invalid platform admin key');

    const rows = await db.select().from(apiKeys).where(eq(apiKeys.keyPrefix, getKeyPrefix(token)));
    let matched: (typeof rows)[number] | undefined;
    for (const row of rows) {
      if (await verifyApiKey(token, row.keyHash)) {
        matched = row;
        break;
      }
    }
    if (!matched) fail('Invalid API key');
    if (matched!.revokedAt) fail('API key has been revoked');
    if (matched!.expiresAt && new Date(matched!.expiresAt) < new Date()) fail('API key has expired');

    if (!matched!.scopes.includes(REGISTER_SCOPE)) {
      throw new AppError(
        `This API key cannot declare an app: it lacks the '${REGISTER_SCOPE}' scope. A key issued at first ` +
          'registration carries it; an older key needs one minted with it, or the platform admin key.',
        403,
        'REGISTER_SCOPE_REQUIRED',
      );
    }

    clearFailures(redis, REGISTRANT_LOCKOUT_CONFIG, request.ip).catch(() => {});
    db.update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.keyId, matched!.keyId))
      .then(() => {})
      .catch(() => {});
    request.registrant = { kind: 'app', appId: matched!.appId, keyId: matched!.keyId };
  };
}

/** The 403 an app key gets for a declaration that is not its own app's. */
export function refuseForeignApp(registrant: Registrant, declaredAppId: string): void {
  if (registrant.kind === 'app' && registrant.appId !== declaredAppId) {
    throw new AppError(
      `This API key belongs to app '${registrant.appId}' and can declare only that app; ` +
        `the declaration names '${declaredAppId}'. A new app is either reserved by the operator, which hands it its own ` +
        'key (POST /api/v1/pending-apps; Add app in the admin portal), or registered once with PLATFORM_ADMIN_KEY.',
      403,
      'APP_KEY_MISMATCH',
    );
  }
}
