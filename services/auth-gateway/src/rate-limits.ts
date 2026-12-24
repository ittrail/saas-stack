import type { RateLimitBucket, RateLimitConfig } from '@saas-stack/shared';

/** What one address may ask in a minute. */
export const ADDRESS_LIMIT: RateLimitConfig = { keyPrefix: 'rl:auth-gw', maxRequests: 100, windowSeconds: 60 };

/**
 * How many token requests one address may send in a minute. An app's server
 * redeems the codes and refreshes the tokens of all its people from one
 * address, so this is what a whole app needs, not one browser.
 */
export const TOKEN_LIMIT = 600;

const TOKEN_ROUTE = '/api/v1/:appId/protocol/openid-connect/token';

/**
 * The bucket of a request that is not counted with the others of its address.
 *
 * By address and not by app: nobody has shown yet who they are, so a budget in
 * an app's name could be used up by anybody.
 */
export async function gatewayBucket(request: {
  ip: string;
  /** Of the route that will answer, never read from the address that was sent. */
  routeOptions?: { url?: string };
}): Promise<RateLimitBucket | null> {
  return request.routeOptions?.url === TOKEN_ROUTE ? { identifier: `token:${request.ip}`, maxRequests: TOKEN_LIMIT } : null;
}
