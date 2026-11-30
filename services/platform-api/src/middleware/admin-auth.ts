import crypto from 'node:crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { AppError, UnauthorizedError, checkLockout, recordFailure, clearFailures } from '@saas-stack/shared';
import type { RedisClient, LockoutConfig } from '@saas-stack/shared';
import type { PlatformApiConfig } from '../config.js';

const PLATFORM_LOCKOUT_CONFIG: LockoutConfig = {
  keyPrefix: 'lockout:platform',
  maxFailures: 5,
  lockoutSeconds: 600, // 10 minutes (stricter — admin key is more sensitive)
  windowSeconds: 600,  // 10-minute tracking window
};

export function createAdminAuthMiddleware(config: PlatformApiConfig, redis: RedisClient) {
  return async function adminAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    // Check lockout before processing
    let locked: boolean;
    try {
      locked = await checkLockout(redis, PLATFORM_LOCKOUT_CONFIG, request.ip);
    } catch {
      // Fail closed: lockout state is unknown without Redis — admin-key
      // brute-force protection must not silently disable during an outage.
      throw new AppError('Service temporarily unavailable', 503, 'SERVICE_UNAVAILABLE');
    }
    if (locked) {
      throw new UnauthorizedError('Too many failed attempts. Please try again later.');
    }

    const authHeader = request.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      recordFailure(redis, PLATFORM_LOCKOUT_CONFIG, request.ip).catch(() => {});
      throw new UnauthorizedError('Missing or malformed Authorization header');
    }

    const token = authHeader.slice(7);

    if (!token) {
      recordFailure(redis, PLATFORM_LOCKOUT_CONFIG, request.ip).catch(() => {});
      throw new UnauthorizedError('Missing bearer token');
    }

    const tokenBuffer = Buffer.from(token);
    const adminKeyBuffer = Buffer.from(config.PLATFORM_ADMIN_KEY);

    if (tokenBuffer.length !== adminKeyBuffer.length) {
      recordFailure(redis, PLATFORM_LOCKOUT_CONFIG, request.ip).catch(() => {});
      throw new UnauthorizedError('Invalid platform admin key');
    }

    const isValid = crypto.timingSafeEqual(tokenBuffer, adminKeyBuffer);

    if (!isValid) {
      recordFailure(redis, PLATFORM_LOCKOUT_CONFIG, request.ip).catch(() => {});
      throw new UnauthorizedError('Invalid platform admin key');
    }

    // Clear failure counter on success
    clearFailures(redis, PLATFORM_LOCKOUT_CONFIG, request.ip).catch(() => {});
  };
}
