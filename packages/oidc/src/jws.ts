/**
 * JWS verification against a realm's JWKS, on `node:crypto` alone.
 *
 * This is the step both hand-rolled implementations in this repo skipped: they
 * base64-decoded the ID token's payload and trusted it. That is survivable for
 * a confidential client reading a token it just fetched over TLS from the
 * endpoint in its own configuration — but it is not verification, and the
 * moment a token arrives from anywhere else (a front-channel response, a
 * proxy, a copy-paste into a test) nothing stands between the app and a
 * forged `sub`.
 */
import { createPublicKey, createVerify, verify as cryptoVerify, constants } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { OidcError } from './errors.js';
import type { Jwk } from './types.js';

export interface JwsHeader {
  alg: string;
  kid?: string;
  typ?: string;
  [key: string]: unknown;
}

export interface DecodedJws {
  header: JwsHeader;
  payload: Record<string, unknown>;
  /** The exact `header.payload` bytes the signature covers. */
  signingInput: string;
  signature: Buffer;
}

/**
 * The algorithms this package will verify.
 *
 * `none` is absent deliberately, and so is every HMAC (`HS*`) algorithm: with
 * an `HS256` token an attacker who knows the client secret — which for a
 * public client is nothing at all — can mint a token that "verifies". The
 * realm signs with RS256 by default; the rest are here so a realm that has
 * been moved to PS256 or ES256 keeps working.
 */
const SUPPORTED = new Set(['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512']);

const DIGEST: Record<string, string> = {
  RS256: 'sha256', RS384: 'sha384', RS512: 'sha512',
  PS256: 'sha256', PS384: 'sha384', PS512: 'sha512',
  ES256: 'sha256', ES384: 'sha384', ES512: 'sha512',
};

function b64uToBuffer(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

/** Decode without verifying. Only ever a step towards verifying, or a debug read. */
export function decodeJws(token: string): DecodedJws {
  if (typeof token !== 'string') {
    throw new OidcError('invalid_id_token', 'ID token is not a string');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new OidcError('invalid_id_token', `expected a three-part JWS, got ${parts.length} part(s)`);
  }
  let header: JwsHeader;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(b64uToBuffer(parts[0]!).toString('utf8')) as JwsHeader;
  } catch (cause) {
    throw new OidcError('invalid_id_token', 'ID token header is not JSON', { cause });
  }
  try {
    payload = JSON.parse(b64uToBuffer(parts[1]!).toString('utf8')) as Record<string, unknown>;
  } catch (cause) {
    throw new OidcError('invalid_id_token', 'ID token payload is not JSON', { cause });
  }
  if (!header || typeof header.alg !== 'string') {
    throw new OidcError('invalid_id_token', 'ID token header has no `alg`');
  }
  return {
    header,
    payload,
    signingInput: `${parts[0]}.${parts[1]}`,
    signature: b64uToBuffer(parts[2]!),
  };
}

/**
 * Read a JWT's payload without verifying anything.
 *
 * The one legitimate use is asking an ACCESS token — a token this app is only
 * carrying, never trusting — how long it has left, which is what both apps'
 * refresh middleware does. Never make an authorisation decision on this.
 */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    return decodeJws(token).payload;
  } catch {
    return null;
  }
}

function jwkToKey(jwk: Jwk): KeyObject {
  try {
    return createPublicKey({ key: jwk as never, format: 'jwk' });
  } catch (cause) {
    throw new OidcError('unknown_signing_key', `JWK ${jwk.kid ?? '(no kid)'} could not be read as a public key`, { cause });
  }
}

/**
 * Pick the key the token names.
 *
 * A `kid` match is the normal path. Without a `kid` — some realms omit it on a
 * single-key JWKS — fall back to the only key that could have signed it, and
 * refuse rather than guess when there is more than one candidate.
 */
export function selectJwk(jwks: Jwk[], header: JwsHeader): Jwk | undefined {
  const family = header.alg.slice(0, 2); // RS/PS -> RSA, ES -> EC
  const wantKty = family === 'ES' ? 'EC' : 'RSA';
  const candidates = jwks.filter(
    (k) => k.kty === wantKty && (k.use === undefined || k.use === 'sig') && (k.alg === undefined || k.alg === header.alg),
  );
  if (header.kid) return candidates.find((k) => k.kid === header.kid);
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** Verify a JWS against one JWK. Returns false on a bad signature; throws only on a bad key or algorithm. */
export function verifyJwsWithJwk(decoded: DecodedJws, jwk: Jwk): boolean {
  const alg = decoded.header.alg;
  if (!SUPPORTED.has(alg)) {
    throw new OidcError('unsupported_algorithm', `ID token is signed with \`${alg}\`, which this client does not accept`);
  }
  const key = jwkToKey(jwk);
  const digest = DIGEST[alg]!;
  const data = Buffer.from(decoded.signingInput, 'ascii');

  if (alg.startsWith('PS')) {
    return cryptoVerify(
      digest,
      data,
      { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
      decoded.signature,
    );
  }
  if (alg.startsWith('ES')) {
    // JWS carries the raw r||s pair; node's default is DER.
    return cryptoVerify(digest, data, { key, dsaEncoding: 'ieee-p1363' }, decoded.signature);
  }
  const verifier = createVerify(digest);
  verifier.update(data);
  verifier.end();
  return verifier.verify(key, decoded.signature);
}
