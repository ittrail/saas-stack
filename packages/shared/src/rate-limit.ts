import crypto from 'node:crypto';

import type { RedisClient } from './redis.js';

export interface RateLimitConfig {
  /** Redis key prefix, e.g. "rl:auth-gw" */
  keyPrefix: string;
  /** Maximum requests allowed in the window */
  maxRequests: number;
  /** Window duration in seconds */
  windowSeconds: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
}

export interface LockoutConfig {
  /** Redis key prefix, e.g. "lockout:auth-gw" */
  keyPrefix: string;
  /** Number of failures before lockout */
  maxFailures: number;
  /** Lockout duration in seconds */
  lockoutSeconds: number;
  /** Window in seconds to track failures */
  windowSeconds: number;
}

/**
 * Fixed-window rate limiter using Redis INCR + EXPIRE.
 *
 * Throws when Redis is unavailable; every caller answers that with a 503
 * rather than letting the request through (fail closed, SECURITY_AUDIT M-2).
 */
export async function checkRateLimit(
  redis: RedisClient,
  config: RateLimitConfig,
  identifier: string,
): Promise<RateLimitResult> {
  const key = `${config.keyPrefix}:${identifier}`;
  // Atomic INCR + first-request EXPIRE so the window key always gets a TTL.
  const count = await redis.incrementWithExpiry(key, config.windowSeconds);

  const remaining = Math.max(0, config.maxRequests - count);

  return {
    allowed: count <= config.maxRequests,
    limit: config.maxRequests,
    remaining,
  };
}

/** A budget other than that of the address: who shares it, and how large it is. */
export interface RateLimitBucket {
  identifier: string;
  maxRequests: number;
}

export interface RateLimitHookOptions<Request = LimitedRequest> {
  redis: RedisClient;
  config: RateLimitConfig;
  /** PLATFORM_ADMIN_KEY: calls that carry it are not counted. */
  platformAdminKey: string;
  logger: { error(fields: unknown, message: string): void };
  /** The budget a request is counted in, when it is not the one of its address. */
  bucketFor?: (request: Request) => Promise<RateLimitBucket | null>;
}

/** What the hook reads of a Fastify request, and what it uses of the reply. */
interface LimitedRequest {
  url: string;
  ip: string;
  headers: { authorization?: string };
}
interface LimitedReply {
  header(name: string, value: unknown): unknown;
  status(code: number): { send(payload: unknown): unknown };
}

/**
 * The per-address limit in front of every route of a service (a Fastify
 * `onRequest` hook).
 *
 * The stack's own calls are not counted. The admin portal and the services
 * call each other with the platform key, from one container address, on behalf
 * of every visitor and operator at once: in one shared budget, a single visitor
 * of the portal's public pages used up what all others needed. The portal
 * limits its visitors itself. A wrong key is counted like any other request.
 */
export function createRateLimitHook<Request extends LimitedRequest = LimitedRequest>(
  { redis, config, platformAdminKey, logger, bucketFor }: RateLimitHookOptions<Request>,
) {
  const digest = (value: string): Buffer => crypto.createHash('sha256').update(value).digest();
  const own = platformAdminKey ? digest(`Bearer ${platformAdminKey}`) : null;

  return async (request: Request, reply: LimitedReply): Promise<unknown> => {
    if (request.url === '/health') return undefined;
    const { authorization } = request.headers;
    if (own && authorization && crypto.timingSafeEqual(digest(authorization), own)) return undefined;
    let result;
    try {
      const bucket = await bucketFor?.(request);
      result = bucket
        ? await checkRateLimit(redis, { ...config, maxRequests: bucket.maxRequests }, bucket.identifier)
        : await checkRateLimit(redis, config, request.ip);
    } catch (err) {
      // Fail closed: without Redis there is no rate limiting or lockout, so
      // refuse traffic instead of silently dropping brute-force protection.
      logger.error({ err }, 'Rate limiter unavailable (Redis down?), failing closed');
      return reply.status(503).send({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable' },
      });
    }
    reply.header('X-RateLimit-Limit', result.limit);
    reply.header('X-RateLimit-Remaining', result.remaining);
    if (!result.allowed) {
      // Returned, so the handler is skipped in every Fastify configuration,
      // not only while every onSend hook is synchronous (audit F-14).
      return reply.status(429).send({
        error: { code: 'RATE_LIMITED', message: 'Too many requests' },
      });
    }
    return undefined;
  };
}

/**
 * Check if an identifier (IP/key) is currently locked out.
 */
export async function checkLockout(
  redis: RedisClient,
  config: LockoutConfig,
  identifier: string,
): Promise<boolean> {
  const lockKey = `${config.keyPrefix}:lock:${identifier}`;
  const locked = await redis.get(lockKey);
  return locked !== null;
}

/**
 * Record a failed attempt. Returns true if the identifier is now locked out.
 */
export async function recordFailure(
  redis: RedisClient,
  config: LockoutConfig,
  identifier: string,
): Promise<boolean> {
  const failKey = `${config.keyPrefix}:fail:${identifier}`;
  // Atomic INCR + first-failure EXPIRE so the failure key always gets a TTL.
  const count = await redis.incrementWithExpiry(failKey, config.windowSeconds);

  if (count >= config.maxFailures) {
    // Lock the identifier
    const lockKey = `${config.keyPrefix}:lock:${identifier}`;
    await redis.set(lockKey, '1', config.lockoutSeconds);
    // Reset failure counter
    await redis.del(failKey);
    return true;
  }

  return false;
}

/**
 * Clear failure counter on successful auth.
 */
export async function clearFailures(
  redis: RedisClient,
  config: LockoutConfig,
  identifier: string,
): Promise<void> {
  const failKey = `${config.keyPrefix}:fail:${identifier}`;
  await redis.del(failKey);
}
