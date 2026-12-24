/** The subset of an OIDC discovery document this package uses. */
export interface OidcMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
  userinfo_endpoint?: string;
  code_challenge_methods_supported?: string[];
  id_token_signing_alg_values_supported?: string[];
  [key: string]: unknown;
}

/** A JSON Web Key, as it appears in a realm's JWKS. */
export interface Jwk {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
  [key: string]: unknown;
}

/** What the token endpoint gives back. */
export interface TokenSet {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_expires_in?: number;
  id_token?: string;
  scope?: string;
  session_state?: string;
  [key: string]: unknown;
}

/**
 * The claims of a validated ID token.
 *
 * Everything beyond the OIDC standard set is realm configuration, so it is
 * typed loosely and read through {@link readUser} / {@link appAccess}.
 */
export interface IdTokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat: number;
  auth_time?: number;
  nonce?: string;
  azp?: string;
  nbf?: number;
  at_hash?: string;
  sid?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  given_name?: string;
  family_name?: string;
  preferred_username?: string;
  locale?: string;
  [claim: string]: unknown;
}

/**
 * The identity fields an app actually puts in its session. Deliberately the
 * same shape both hand-rolled implementations built by hand, so a refactor
 * onto this package does not change a single template.
 */
export interface StackUser {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  given_name?: string;
  family_name?: string;
  preferred_username?: string;
}

/**
 * The one-shot secret triple of a login. It is created before the redirect to
 * the IdP and consumed exactly once on the callback; nothing in it may outlive
 * that round trip.
 */
export interface LoginTransaction {
  /** CSRF binding: echoed by the IdP, compared on return. */
  state: string;
  /** Replay binding: goes into the ID token, compared on return. */
  nonce: string;
  /** PKCE: only its S256 hash went to the IdP. */
  codeVerifier: string;
  /** Where the app wanted the user after sign-in: always a path of the app. The package never redirects. */
  returnTo?: string;
  /** Epoch ms, so a store can expire an abandoned login. */
  createdAt: number;
}

/**
 * Where the login transaction lives between the redirect and the callback.
 *
 * A store holds the logins of ONE browser, the one whose request is being
 * answered. The callback is a link that anybody can be sent, so a login that
 * could be finished in another browser would sign its visitor in to somebody
 * else's account.
 *
 * Kept to two methods on purpose: an app that already has a session (both of
 * this repo's do) passes {@link objectStore}(req.session) and adds no
 * dependency, and an app with no session at all passes {@link cookieStore}. A
 * store of your own over Redis or a table needs a key for the browser as well,
 * from a cookie, never the `state` alone.
 *
 * `take` MUST be destructive. A transaction that can be read twice is a
 * transaction that can be replayed.
 */
export interface TransactionStore {
  put(state: string, tx: LoginTransaction): void | Promise<void>;
  take(state: string): LoginTransaction | undefined | Promise<LoginTransaction | undefined>;
}

/** What a completed sign-in hands back. */
export interface LoginResult {
  tokens: TokenSet;
  /** The ID token's claims, after signature, iss, aud, exp and nonce checks. */
  claims: IdTokenClaims;
  /** The session-shaped subset of those claims. */
  user: StackUser;
  /** The transaction that was consumed — carries the app's `returnTo`. */
  transaction: LoginTransaction;
}

export interface AuthorizationRequest {
  /** Send the browser here. */
  url: string;
  state: string;
  nonce: string;
  transaction: LoginTransaction;
}
