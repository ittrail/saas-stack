import { createSign, generateKeyPairSync } from 'node:crypto';
import type { Jwk, OidcMetadata } from '../src/types.js';

export const ISSUER = 'https://auth.test.local/realms/saas-stack';
export const CLIENT_ID = 'test-app-app';
export const REDIRECT_URI = 'https://app.test.local/auth/callback';

/** The realm's key, and an attacker's key of exactly the same shape. */
export function makeKeyPair(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk: Jwk = { ...publicKey.export({ format: 'jwk' }), kty: 'RSA', kid, use: 'sig', alg: 'RS256' };
  return { privateKey, jwk };
}

function b64u(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

/** Sign an RS256 JWT. `kid` is what goes in the header, which is not always the key's. */
export function signJwt(
  privateKey: import('node:crypto').KeyObject,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): string {
  const h = b64u({ alg: 'RS256', typ: 'JWT', ...header });
  const p = b64u(claims);
  const signer = createSign('sha256');
  signer.update(`${h}.${p}`);
  signer.end();
  return `${h}.${p}.${signer.sign(privateKey).toString('base64url')}`;
}

export function baseClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISSUER,
    sub: 'user-123',
    aud: CLIENT_ID,
    exp: now + 300,
    iat: now,
    email: 'someone@example.test',
    email_verified: true,
    name: 'Some One',
    given_name: 'Some',
    family_name: 'One',
    preferred_username: 'someone',
    ...over,
  };
}

export const metadata: OidcMetadata = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
  token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
  jwks_uri: `${ISSUER}/protocol/openid-connect/certs`,
  end_session_endpoint: `${ISSUER}/protocol/openid-connect/logout`,
  code_challenge_methods_supported: ['plain', 'S256'],
};

export interface FakeRealm {
  fetch: typeof globalThis.fetch;
  /** Every form-encoded body the token endpoint received. */
  tokenRequests: URLSearchParams[];
  jwksFetches: number;
  /** What the token endpoint answers with next. */
  tokenResponse: { status: number; body: Record<string, unknown> };
  keys: Jwk[];
}

/**
 * A realm made of three canned HTTP responses. No network, no container: the
 * point of these tests is the checks, and a check that only runs against a live
 * Keycloak is a check nobody runs.
 */
export function fakeRealm(opts: { keys: Jwk[]; metadata?: OidcMetadata }): FakeRealm {
  const realm: FakeRealm = {
    tokenRequests: [],
    jwksFetches: 0,
    tokenResponse: { status: 200, body: {} },
    keys: opts.keys,
    fetch: null as never,
  };
  const meta = opts.metadata ?? metadata;

  realm.fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('.well-known/openid-configuration')) {
      return new Response(JSON.stringify(meta), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === meta.jwks_uri) {
      realm.jwksFetches += 1;
      return new Response(JSON.stringify({ keys: realm.keys }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === meta.token_endpoint) {
      realm.tokenRequests.push(new URLSearchParams(String(init?.body ?? '')));
      return new Response(JSON.stringify(realm.tokenResponse.body), {
        status: realm.tokenResponse.status,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;

  return realm;
}
