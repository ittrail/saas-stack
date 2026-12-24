/**
 * One error type for the whole flow, carrying a machine-readable `code`.
 *
 * An app has to make three different decisions from a failed sign-in — show
 * "try again", show the IdP's own refusal ("registration is closed"), or fall
 * through to a 500 — and it cannot make them by matching on a message string.
 */
export type OidcErrorCode =
  /** The realm's discovery document could not be fetched or is not usable. */
  | 'discovery_failed'
  /** `issuer` in the discovery document is not the issuer we were configured for. */
  | 'issuer_mismatch'
  /** No `state` on the callback, or no stored transaction for it. Includes replay. */
  | 'invalid_state'
  /** The IdP sent `error=` back for a login that is in flight here, instead of a code. */
  | 'authorization_error'
  /** The token endpoint refused the exchange or the refresh. */
  | 'token_request_failed'
  /** The token response had no `id_token`, or it is not a well-formed JWS. */
  | 'invalid_id_token'
  /** No JWK in the realm's key set matches the token's `kid`/`alg`. */
  | 'unknown_signing_key'
  /** The signature does not verify against the realm's key. */
  | 'invalid_signature'
  /** `iss` is not the realm we trust. */
  | 'invalid_issuer'
  /** `aud` (or `azp`) does not name this client. */
  | 'invalid_audience'
  /** `exp` is in the past, or `iat`/`nbf` is in the future, beyond the clock skew. */
  | 'token_expired'
  /** `nonce` is absent or is not the one this client issued for this login. */
  | 'invalid_nonce'
  /** An algorithm we will not accept — `none`, or one outside the allow-list. */
  | 'unsupported_algorithm'
  /**
   * The app's own self-registration declaration is malformed — a bug in the
   * app, which will never converge on its own, so it is logged loudly.
   */
  | 'invalid_declaration'
  /**
   * The stack refused or could not be reached for `POST /api/v1/apps`. Never
   * fatal: the declaration is convergent and the next boot makes it true again.
   */
  | 'registration_failed';

export class OidcError extends Error {
  readonly code: OidcErrorCode;
  /** `error` from an OAuth error response, e.g. `access_denied`. */
  readonly oauthError?: string;
  /** `error_description` from an OAuth error response. */
  readonly oauthErrorDescription?: string;
  /** HTTP status of the failed token request, when there was one. */
  readonly status?: number;
  /** The raw body of a failed token request, for logging. */
  readonly details?: unknown;

  constructor(
    code: OidcErrorCode,
    message: string,
    extra: {
      oauthError?: string;
      oauthErrorDescription?: string;
      status?: number;
      details?: unknown;
      cause?: unknown;
    } = {},
  ) {
    super(message, { cause: extra.cause });
    this.name = 'OidcError';
    this.code = code;
    this.oauthError = extra.oauthError;
    this.oauthErrorDescription = extra.oauthErrorDescription;
    this.status = extra.status;
    this.details = extra.details;
  }
}

export function isOidcError(err: unknown): err is OidcError {
  return err instanceof OidcError;
}
