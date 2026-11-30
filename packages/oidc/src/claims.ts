import type { IdTokenClaims, StackUser } from './types.js';

/**
 * The identity fields an app puts in its session.
 *
 * Nothing clever — but it is the fifth place in this repo that wrote out the
 * same seven-line object literal, and the two that wrote it from an UNVERIFIED
 * payload are gone now.
 */
export function readUser(claims: IdTokenClaims): StackUser {
  return {
    sub: claims.sub,
    email: claims.email,
    email_verified: claims.email_verified,
    name: claims.name,
    given_name: claims.given_name,
    family_name: claims.family_name,
    preferred_username: claims.preferred_username,
  };
}

const APP_ACCESS_PREFIX = 'app_access_';

/**
 * The apps this user has ever signed into.
 *
 * `app_access_<appId>` is the stack's own marker, stamped on the Keycloak user
 * by the auth-gateway the first time an authorization-code exchange for that
 * app succeeds (`services/auth-gateway/src/routes/oidc.ts`). In shared-realm
 * mode every app's users live in one realm, so this attribute — not realm
 * membership — is what separates "a user of this app" from "a user of the
 * stack who has never heard of this app". PayGate, the hosted plan page and
 * the gateway's own membership middleware all authorise on it.
 *
 * Two cautions, both of which have bitten inside this repo:
 *
 * - It is presence, not value. The gateway writes the string `"1"`; nothing
 *   reads it. Do not test for truthiness of the value.
 * - It IS in the ID token for any app registered through the stack: onboarding
 *   puts an `oidc-usermodel-attribute-mapper` for that app's own
 *   `app_access_<appId>` on the app's own OIDC client, into the ID token and
 *   userinfo. The claim an app sees is its OWN access and nothing about other
 *   apps. Two cases still have none, and the gateway
 *   (`GET /api/v1/:appId/users/:userId/attributes`) is the fallback for both —
 *   pass its result here, which is why this takes a loose record: a client
 *   created before the mapper existed (it gains it on the app's next
 *   registration), and a user's very FIRST sign-in to an app, because the
 *   gateway stamps the attribute after it has proxied that token response.
 */
export function appAccess(source: Record<string, unknown> | null | undefined): string[] {
  if (!source) return [];
  const apps = new Set<string>();
  for (const key of Object.keys(source)) {
    if (key.startsWith(APP_ACCESS_PREFIX) && source[key] !== undefined && source[key] !== null) {
      apps.add(key.slice(APP_ACCESS_PREFIX.length));
    }
  }
  return [...apps].sort();
}

/** Whether this user has ever signed into `appId`. Presence, not value. */
export function hasAppAccess(source: Record<string, unknown> | null | undefined, appId: string): boolean {
  if (!source) return false;
  const v = source[`${APP_ACCESS_PREFIX}${appId}`];
  return v !== undefined && v !== null;
}

/** The realm roles on a token, from either the realm or a client's block. */
export function realmRoles(claims: IdTokenClaims | Record<string, unknown>): string[] {
  const access = (claims as Record<string, unknown>).realm_access as { roles?: unknown } | undefined;
  return Array.isArray(access?.roles) ? (access.roles as unknown[]).filter((r): r is string => typeof r === 'string') : [];
}

/** Whether an access token is within `skewSeconds` of expiry (or already past it). */
export function isExpiring(claims: { exp?: unknown } | null | undefined, skewSeconds = 30): boolean {
  const exp = claims?.exp;
  if (typeof exp !== 'number') return false;
  return exp - Math.floor(Date.now() / 1000) <= skewSeconds;
}
