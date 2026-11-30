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
