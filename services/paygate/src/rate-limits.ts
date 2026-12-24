import { hashApiKey } from '@saas-stack/shared';
import type { RateLimitBucket, RateLimitConfig, RedisClient } from '@saas-stack/shared';

/** What one address may ask in a minute: a browser, or whoever has shown nothing yet. */
export const ADDRESS_LIMIT: RateLimitConfig = { keyPrefix: 'rl:paygate', maxRequests: 100, windowSeconds: 60 };

/** What one app's server may ask in a minute: it asks for all its users, from one address. */
export const APP_LIMIT = 600;

/**
 * What one address may deliver as a payment provider or a store. They come
 * from few addresses, for every app at once, and in bursts when many
 * subscriptions renew together; a refused event is delivered again later, by
 * each of them, for days.
 */
export const PROVIDER_LIMIT = 3000;

const OWNER_SECONDS = 300;
const ownerKey = (keyHash: string): string => `rl:paygate:key:${keyHash}`;

/**
 * Whose key it was when it last passed the check. It chooses the bucket a call
 * is counted in and nothing else: whether the key is good is decided from the
 * key table, on every call.
 */
export async function rememberKeyOwner(redis: RedisClient, keyHash: string, appId: string): Promise<void> {
  await redis.set(ownerKey(keyHash), appId, OWNER_SECONDS);
}

export async function forgetKeyOwner(redis: RedisClient, keyHash: string): Promise<void> {
  await redis.del(ownerKey(keyHash));
}

/** The bucket of a request that is not counted by its address; null for all others. */
export function paygateBucket(redis: RedisClient) {
  return async (request: {
    ip: string;
    headers: { authorization?: string };
    /** Of the route that will answer, never read from the address that was sent. */
    routeOptions?: { url?: string };
  }): Promise<RateLimitBucket | null> => {
    if (request.routeOptions?.url?.startsWith('/webhooks/')) {
      return { identifier: `provider:${request.ip}`, maxRequests: PROVIDER_LIMIT };
    }
    const { authorization } = request.headers;
    if (!authorization?.startsWith('Bearer ssk_')) return null;
    const appId = await redis.get(ownerKey(await hashApiKey(authorization.slice('Bearer '.length))));
    return appId ? { identifier: `app:${appId}`, maxRequests: APP_LIMIT } : null;
  };
}
