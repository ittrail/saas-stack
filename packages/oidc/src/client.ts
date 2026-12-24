import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { OidcError } from './errors.js';
import { decodeJws, selectJwk, verifyJwsWithJwk } from './jws.js';
import { readUser } from './claims.js';
import { safeReturnTo } from './urls.js';
import type {
  AuthorizationRequest,
  IdTokenClaims,
  Jwk,
  LoginResult,
  LoginTransaction,
  OidcMetadata,
  TokenSet,
  TransactionStore,
} from './types.js';

export interface OidcClientConfig {
  /**
   * The issuer as the BROWSER sees it — `https://auth.<domain>/realms/<realm>`.
   * This is the exact string that must appear in `iss`, and the origin the user
   * is redirected to.
   */
  issuer: string;
  /**
   * Where to FETCH discovery from: the auth gateway's,
   * `<gateway>/api/v1/<appId>/.well-known/openid-configuration`. It names the
   * gateway as the authorization endpoint, which is where the stack asks for
   * consent, offers the account selector and knows the app. Discovery straight
   * at Keycloak skips all of it without an error.
   *
   * Use an address this process can reach. Inside the stack that is not the
   * public one: a container reaches Keycloak at `http://keycloak:8080` while
   * tokens are issued by the public hostname, and on a laptop the public
   * hostname resolves to 127.0.0.1 — i.e. to the app's own container — so
   * fetching the advertised URL would hang or 404. Keycloak answers discovery
   * with front-channel URLs (authorization, logout) on its configured hostname
   * and back-channel URLs (token, JWKS) on the origin it was asked over, and the
   * gateway asks it over the internal one: with `http://auth-gateway:3000/…`
   * every URL comes out right.
   *
   * Accepts either the realm base (`http://keycloak:8080/realms/saas-stack`) or
   * a complete `.well-known/openid-configuration` URL; the suffix is appended
   * when it is missing, the same way `sdk/go` and `sdk/dotnet` accept both. The
   * `issuer` in the document is still checked against {@link issuer}, so this
   * cannot be used to trust a different realm by accident.
   *
   * Default: `${issuer}/.well-known/openid-configuration`, which is the realm
   * without the gateway.
   */
  discoveryUrl?: string;
  clientId: string;
  /**
   * The client secret. A function is allowed because this repo's apps learn
   * theirs during bootstrap, after the client object is constructed — a
   * captured string would be the empty one forever.
   *
   * Omit for a public client: PKCE then carries the whole proof.
   */
  clientSecret?: string | (() => string | Promise<string>);
  redirectUri: string;
  /** Default `openid profile email`. */
  scope?: string;
  /**
   * Send the code exchange somewhere other than the realm's token endpoint.
   *
   * The stack's auth-gateway proxies `POST /api/v1/:appId/protocol/openid-connect/token`
   * so it can enforce per-app registration and stamp `app_access_<appId>`. An
   * app that wants that behaviour points here; the response is the realm's own,
   * so the ID token still validates against the realm's keys.
   *
   * Default: the gateway's, when {@link discoveryUrl} is the gateway's
   * (`…/api/v1/<appId>/.well-known/openid-configuration`), so that both halves
   * of a sign-in pass the app's rules; otherwise the one discovery names.
   */
  tokenEndpoint?: string;
  /** Override the JWKS URL. Normally taken from discovery. */
  jwksUri?: string;
  /** Seconds of tolerance on `exp`/`iat`/`nbf`. Default 60. */
  clockToleranceSec?: number;
  /** How long a discovery document and key set are reused. Default 1 hour. */
  cacheTtlMs?: number;
  /**
   * How long one back-channel request may take: discovery, JWKS, and the token
   * endpoint on an exchange or a refresh. Default 10 000 ms.
   *
   * It is a bound on the failure the issuer split produces. Point
   * {@link discoveryUrl} at a host this process cannot reach and the request
   * does not fail, it HANGS — and without a deadline it hangs holding whatever
   * request started the sign-in. `fetch` has no timeout of its own, so this is
   * the only thing that ends it.
   */
  timeoutMs?: number;
  /** Injected for tests. Default: global `fetch`. */
  fetch?: typeof globalThis.fetch;
}

const DEFAULT_SCOPE = 'openid profile email';
const WELL_KNOWN_PATH = '/.well-known/openid-configuration';
const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000;
const DEFAULT_CLOCK_TOLERANCE = 60;
/**
 * A deadline on every back-channel call. `fetch` has none, and the failure the
 * issuer split produces is a hang rather than an error.
 */
const DEFAULT_TIMEOUT_MS = 10_000;
/** Never refetch a key set more than once per this interval on an unknown kid. */
const JWKS_MIN_REFETCH_MS = 30 * 1000;

/**
 * The discovery URL to fetch, from a realm base or an already-complete one.
 *
 * Both are accepted because both are what people have: the stack's own docs
 * show the full well-known URL, while `sdk/go` and `sdk/dotnet` take a realm
 * base. Guessing wrong used to produce a 404 on a URL nobody had typed.
 */
function discoveryUrlFor(issuer: string, discoveryUrl?: string): string {
  const base = (discoveryUrl?.trim() || issuer).replace(/\/+$/, '');
  return base.endsWith(WELL_KNOWN_PATH) ? base : base + WELL_KNOWN_PATH;
}

/** The gateway's token endpoint, when that is where discovery is asked for. */
function gatewayTokenEndpoint(discoveryUrl?: string): string | undefined {
  if (!discoveryUrl) return undefined;
  const base = discoveryUrlFor('', discoveryUrl).slice(0, -WELL_KNOWN_PATH.length);
  return /\/api\/v1\/[^/]+$/.test(base) ? `${base}/protocol/openid-connect/token` : undefined;
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function randomToken(bytes = 32): string {
  return b64url(randomBytes(bytes));
}

/** Constant-time string compare that does not leak length through an early return. */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  // Hash first so the compare is always over equal-length buffers; the lengths
  // themselves are not secret, but this keeps the branch out of the compare.
  const ah = createHash('sha256').update(ab).digest();
  const bh = createHash('sha256').update(bb).digest();
  return timingSafeEqual(ah, bh);
}

export class OidcClient {
  private readonly cfg: Required<
    Pick<OidcClientConfig, 'issuer' | 'clientId' | 'redirectUri' | 'scope' | 'clockToleranceSec' | 'cacheTtlMs' | 'timeoutMs'>
  > &
    OidcClientConfig;
  private readonly http: typeof globalThis.fetch;

  private metadataCache?: { value: OidcMetadata; expiresAt: number };
  private metadataInFlight?: Promise<OidcMetadata>;
  private jwksCache?: { keys: Jwk[]; expiresAt: number };
  private jwksInFlight?: Promise<Jwk[]>;
  private jwksLastForcedAt = 0;

  constructor(config: OidcClientConfig) {
    if (!config.issuer) throw new TypeError('OidcClient: `issuer` is required');
    if (!config.clientId) throw new TypeError('OidcClient: `clientId` is required');
    if (!config.redirectUri) throw new TypeError('OidcClient: `redirectUri` is required');
    this.cfg = {
      ...config,
      issuer: config.issuer.replace(/\/$/, ''),
      scope: config.scope ?? DEFAULT_SCOPE,
      clockToleranceSec: config.clockToleranceSec ?? DEFAULT_CLOCK_TOLERANCE,
      cacheTtlMs: config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    };
    this.http = config.fetch ?? globalThis.fetch;
  }

  get issuer(): string {
    return this.cfg.issuer;
  }

  get clientId(): string {
    return this.cfg.clientId;
  }

  // ── Discovery ─────────────────────────────────────────────────────────────

  /** The realm's discovery document, fetched once and cached. */
  async metadata(): Promise<OidcMetadata> {
    const now = Date.now();
    if (this.metadataCache && this.metadataCache.expiresAt > now) return this.metadataCache.value;
    if (this.metadataInFlight) return this.metadataInFlight;

    const url = discoveryUrlFor(this.cfg.issuer, this.cfg.discoveryUrl);
    this.metadataInFlight = (async () => {
      let doc: OidcMetadata;
      try {
        const res = await this.http(url, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(this.cfg.timeoutMs),
        });
        if (!res.ok) {
          throw new OidcError('discovery_failed', `discovery at ${url} returned ${res.status}`, { status: res.status });
        }
        doc = (await res.json()) as OidcMetadata;
      } catch (cause) {
        if (cause instanceof OidcError) throw cause;
        throw new OidcError('discovery_failed', `discovery at ${url} failed: ${(cause as Error).message}`, { cause });
      }
      // OIDC Discovery §4.3: the issuer in the document MUST match the issuer
      // it was requested for. Getting this wrong is not cosmetic — `iss` is
      // validated against it, so a mismatch here would either reject every real
      // token or accept one from the wrong realm.
      if (doc.issuer !== this.cfg.issuer) {
        throw new OidcError(
          'issuer_mismatch',
          `discovery at ${url} advertises issuer \`${doc.issuer}\`, but this client is configured for \`${this.cfg.issuer}\``,
        );
      }
      for (const required of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
        if (typeof doc[required] !== 'string') {
          throw new OidcError('discovery_failed', `discovery document has no \`${required}\``);
        }
      }
      this.metadataCache = { value: doc, expiresAt: Date.now() + this.cfg.cacheTtlMs };
      return doc;
    })().finally(() => {
      this.metadataInFlight = undefined;
    });
    return this.metadataInFlight;
  }

  private async jwks(force = false): Promise<Jwk[]> {
    const now = Date.now();
    if (!force && this.jwksCache && this.jwksCache.expiresAt > now) return this.jwksCache.keys;
    if (force && this.jwksCache) {
      // A token naming a kid we do not have is the normal signal that the realm
      // rotated its keys, and the next sign-in must not have to wait out the
      // cache TTL for that. But it is also exactly what a flood of forged
      // tokens looks like, so it is the FORCED refetches that are rate-limited,
      // not gated on the last ordinary one: a rotation is picked up at once,
      // and a burst of nonsense costs the realm one request per interval.
      if (now - this.jwksLastForcedAt < JWKS_MIN_REFETCH_MS) return this.jwksCache.keys;
      this.jwksLastForcedAt = now;
    }
    if (this.jwksInFlight) return this.jwksInFlight;

    this.jwksInFlight = (async () => {
      const uri = this.cfg.jwksUri ?? (await this.metadata()).jwks_uri;
      let keys: Jwk[];
      try {
        const res = await this.http(uri, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(this.cfg.timeoutMs),
        });
        if (!res.ok) throw new OidcError('discovery_failed', `JWKS at ${uri} returned ${res.status}`, { status: res.status });
        const body = (await res.json()) as { keys?: Jwk[] };
        if (!Array.isArray(body.keys)) throw new OidcError('discovery_failed', `JWKS at ${uri} has no \`keys\` array`);
        keys = body.keys;
      } catch (cause) {
        if (cause instanceof OidcError) throw cause;
        throw new OidcError('discovery_failed', `JWKS fetch failed: ${(cause as Error).message}`, { cause });
      }
      this.jwksCache = { keys, expiresAt: Date.now() + this.cfg.cacheTtlMs };
      return keys;
    })().finally(() => {
      this.jwksInFlight = undefined;
    });
    return this.jwksInFlight;
  }

  // ── Sign-in ───────────────────────────────────────────────────────────────

  /**
   * Mint `state`, `nonce` and a PKCE verifier, hand the transaction to the
   * store and return the URL to send the browser to.
   *
   * All three are required, and each answers a different attack: `state` binds
   * the callback to this browser (CSRF), `nonce` binds the ID TOKEN to this
   * login (replay of a token issued elsewhere), and PKCE binds the CODE to this
   * client instance (an authorization code stolen out of a redirect, a proxy
   * log or a referer header is useless without the verifier, which never left
   * this process).
   */
  async createAuthorizationRequest(
    store: TransactionStore,
    opts: {
      /**
       * The page of this app to go to after the sign-in, handed back on the
       * callback. Anything that is not a path of the app (or an address on
       * the redirect URI's origin) becomes `/`: {@link safeReturnTo}.
       */
      returnTo?: string;
      scope?: string;
      prompt?: string;
      loginHint?: string;
      uiLocales?: string;
      maxAge?: number;
      /** Anything else the realm accepts, e.g. `kc_idp_hint`. */
      extraParams?: Record<string, string>;
    } = {},
  ): Promise<AuthorizationRequest> {
    if (typeof store?.put !== 'function') {
      throw new TypeError(
        'createAuthorizationRequest needs the store of ONE browser: objectStore(req.session), cookieStore({ … }) or memoryStore.forBrowser(sessionId)',
      );
    }
    const meta = await this.metadata();

    const state = randomToken();
    const nonce = randomToken();
    // RFC 7636 §4.1: 43–128 chars from the unreserved set. 32 random bytes
    // base64url-encoded is 43.
    const codeVerifier = randomToken(32);
    const codeChallenge = b64url(createHash('sha256').update(codeVerifier, 'ascii').digest());

    const methods = meta.code_challenge_methods_supported;
    if (Array.isArray(methods) && !methods.includes('S256')) {
      throw new OidcError(
        'discovery_failed',
        `the realm at ${this.cfg.issuer} does not advertise S256 PKCE support (${methods.join(', ') || 'none'})`,
      );
    }

    const returnTo =
      opts.returnTo === undefined ? undefined : safeReturnTo(opts.returnTo, new URL(this.cfg.redirectUri).origin);
    const tx: LoginTransaction = { state, nonce, codeVerifier, returnTo, createdAt: Date.now() };
    await store.put(state, tx);

    const params = new URLSearchParams({
      client_id: this.cfg.clientId,
      redirect_uri: this.cfg.redirectUri,
      response_type: 'code',
      scope: opts.scope ?? this.cfg.scope,
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    if (opts.prompt) params.set('prompt', opts.prompt);
    if (opts.loginHint) params.set('login_hint', opts.loginHint);
    if (opts.uiLocales) params.set('ui_locales', opts.uiLocales);
    if (typeof opts.maxAge === 'number') params.set('max_age', String(opts.maxAge));
    for (const [k, v] of Object.entries(opts.extraParams ?? {})) params.set(k, v);

    const sep = meta.authorization_endpoint.includes('?') ? '&' : '?';
    return { url: `${meta.authorization_endpoint}${sep}${params}`, state, nonce, transaction: tx };
  }

  /**
   * Finish a sign-in: check `state`, exchange the code with the verifier, and
   * VALIDATE the ID token — signature against the realm's JWKS, then `iss`,
   * `aud`, `exp`/`iat`/`nbf` and the `nonce` this client issued.
   *
   * Every one of those is a rejection, not a warning.
   */
  async handleCallback(
    store: TransactionStore,
    query: Record<string, unknown> | URLSearchParams,
  ): Promise<LoginResult> {
    const get = (k: string): string | undefined => {
      const v = query instanceof URLSearchParams ? query.get(k) : (query as Record<string, unknown>)[k];
      return typeof v === 'string' ? v : undefined;
    };

    const state = get('state');
    if (!state) {
      throw new OidcError('invalid_state', 'the callback carried no `state`');
    }

    // Consume the transaction FIRST, so a code can never be redeemed twice.
    const tx = await store.take(state);

    // Before anything else is read: the redirect URI is a public address, and
    // everything on it may come from a link somebody else wrote. A callback
    // that belongs to no login of this browser gets none of its words passed on.
    if (!tx) {
      throw new OidcError('invalid_state', 'no login is in flight for this `state` (expired, replayed, or forged)');
    }
    if (!safeEqual(tx.state, state)) {
      throw new OidcError('invalid_state', '`state` does not match the login this browser started');
    }

    const authError = get('error');
    if (authError) {
      // An error carries no code, so there is nothing in it to replay — and
      // the same login may still succeed elsewhere: a verification mail
      // continues it in a second tab, and Keycloak then sends the FIRST tab
      // back with `temporarily_unavailable`. Burning the transaction here made
      // the second tab's good callback fail as well (2026-10-25), so it goes
      // back, for the callback that carries the code.
      await store.put(state, tx);
      throw new OidcError('authorization_error', `the identity provider refused the request: ${authError}`, {
        oauthError: authError,
        oauthErrorDescription: get('error_description'),
      });
    }

    const code = get('code');
    if (!code) {
      throw new OidcError('invalid_state', 'the callback carried no `code`');
    }

    const tokens = await this.exchange({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.cfg.redirectUri,
      code_verifier: tx.codeVerifier,
    });

    if (!tokens.id_token) {
      throw new OidcError('invalid_id_token', 'the token response carried no `id_token` (is `openid` in the scope?)');
    }

    const claims = await this.verifyIdToken(tokens.id_token, { nonce: tx.nonce });
    return { tokens, claims, user: readUser(claims), transaction: tx };
  }

  /**
   * Validate an ID token the way a relying party must.
   *
   * Order matters only for the error you get; every check has to pass.
   */
  async verifyIdToken(idToken: string, opts: { nonce?: string } = {}): Promise<IdTokenClaims> {
    const decoded = decodeJws(idToken);

    // 1. Signature. Without this nothing below means anything.
    let keys = await this.jwks();
    let jwk = selectJwk(keys, decoded.header);
    if (!jwk) {
      keys = await this.jwks(true); // the realm may have rotated
      jwk = selectJwk(keys, decoded.header);
    }
    if (!jwk) {
      throw new OidcError(
        'unknown_signing_key',
        `no key in the realm's JWKS matches kid=${decoded.header.kid ?? '(none)'} alg=${decoded.header.alg}`,
      );
    }
    if (!verifyJwsWithJwk(decoded, jwk)) {
      throw new OidcError('invalid_signature', 'the ID token is not signed by the realm');
    }

    const claims = decoded.payload as unknown as IdTokenClaims;

    // 2. Issuer.
    if (claims.iss !== this.cfg.issuer) {
      throw new OidcError('invalid_issuer', `ID token \`iss\` is \`${claims.iss}\`, expected \`${this.cfg.issuer}\``);
    }

    // 3. Audience. OIDC Core §3.1.3.7: `aud` must contain this client, and when
    // it names anyone else, `azp` must be this client.
    const aud = Array.isArray(claims.aud) ? claims.aud : claims.aud === undefined ? [] : [claims.aud];
    if (!aud.includes(this.cfg.clientId)) {
      throw new OidcError('invalid_audience', `ID token \`aud\` (${aud.join(', ') || 'absent'}) does not name \`${this.cfg.clientId}\``);
    }
    if (aud.length > 1 && claims.azp !== this.cfg.clientId) {
      throw new OidcError(
        'invalid_audience',
        `ID token has multiple audiences and \`azp\` is \`${claims.azp ?? 'absent'}\`, not \`${this.cfg.clientId}\``,
      );
    }

    // 4. Time. `exp` is the one that matters; `iat`/`nbf` in the future mean a
    // clock is wrong or the token was minted for later use.
    const now = Math.floor(Date.now() / 1000);
    const skew = this.cfg.clockToleranceSec;
    if (typeof claims.exp !== 'number') {
      throw new OidcError('invalid_id_token', 'ID token has no `exp`');
    }
    if (claims.exp + skew <= now) {
      throw new OidcError('token_expired', `ID token expired at ${new Date(claims.exp * 1000).toISOString()}`);
    }
    if (typeof claims.iat === 'number' && claims.iat - skew > now) {
      throw new OidcError('token_expired', 'ID token `iat` is in the future');
    }
    if (typeof claims.nbf === 'number' && claims.nbf - skew > now) {
      throw new OidcError('token_expired', 'ID token is not valid yet (`nbf`)');
    }
    if (typeof claims.sub !== 'string' || !claims.sub) {
      throw new OidcError('invalid_id_token', 'ID token has no `sub`');
    }

    // 5. Nonce. This is what makes the token THIS login's rather than a
    // replayed one, and it is the check neither hand-rolled implementation had
    // anything to compare against, because neither ever sent a nonce.
    if (opts.nonce !== undefined) {
      if (typeof claims.nonce !== 'string' || !claims.nonce) {
        throw new OidcError('invalid_nonce', 'a `nonce` was sent but the ID token carries none');
      }
      if (!safeEqual(claims.nonce, opts.nonce)) {
        throw new OidcError('invalid_nonce', 'the ID token `nonce` is not the one this login issued');
      }
    }

    return claims;
  }

  // ── Tokens ────────────────────────────────────────────────────────────────

  /**
   * Swap a refresh token for a fresh access token.
   *
   * The realm may hand back a NEW refresh token (Keycloak does by default) —
   * store what comes back, or the next refresh fails on a consumed token.
   */
  async refresh(refreshToken: string): Promise<TokenSet> {
    return this.exchange({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  private async exchange(body: Record<string, string>): Promise<TokenSet> {
    const meta = await this.metadata();
    const endpoint = this.cfg.tokenEndpoint ?? gatewayTokenEndpoint(this.cfg.discoveryUrl) ?? meta.token_endpoint;
    const params = new URLSearchParams({ client_id: this.cfg.clientId, ...body });
    const secret = await this.resolveSecret();
    if (secret) params.set('client_secret', secret);

    let res: Response;
    try {
      res = await this.http(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: params.toString(),
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
    } catch (cause) {
      throw new OidcError('token_request_failed', `token request to ${endpoint} failed: ${(cause as Error).message}`, { cause });
    }

    const text = await res.text();
    let payload: Record<string, unknown> = {};
    try {
      payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // Left empty; the raw text goes into `details` below.
    }

    if (!res.ok || typeof payload.access_token !== 'string') {
      throw new OidcError(
        'token_request_failed',
        `token endpoint returned ${res.status}${payload.error ? `: ${String(payload.error)}` : ''}`,
        {
          status: res.status,
          oauthError: typeof payload.error === 'string' ? payload.error : undefined,
          oauthErrorDescription: typeof payload.error_description === 'string' ? payload.error_description : undefined,
          details: Object.keys(payload).length ? payload : text,
        },
      );
    }
    return payload as unknown as TokenSet;
  }

  private async resolveSecret(): Promise<string | undefined> {
    const s = this.cfg.clientSecret;
    if (!s) return undefined;
    const value = typeof s === 'function' ? await s() : s;
    return value || undefined;
  }

  // ── Logout ────────────────────────────────────────────────────────────────

  /**
   * RP-initiated logout (OIDC RP-Initiated Logout 1.0 §2).
   *
   * `idTokenHint` is the specification's way to say WHICH session to end and is
   * what lets the realm skip the "are you sure" page -- an expired one is
   * accepted; `clientId` is Keycloak's accepted alternative when the ID token
   * is already gone, at the price of that page. With neither, Keycloak refuses
   * `post_logout_redirect_uri`. The URI itself must be on the client's
   * post-logout list: the app's declared `auth.postLogoutRedirectUris`, or any
   * of its redirect URIs when it declares none (docs/sdks.md § 14.2).
   */
  async logoutUrl(opts: { postLogoutRedirectUri?: string; idTokenHint?: string; state?: string } = {}): Promise<string> {
    const meta = await this.metadata();
    const endpoint = meta.end_session_endpoint ?? `${this.cfg.issuer}/protocol/openid-connect/logout`;
    const params = new URLSearchParams();
    if (opts.idTokenHint) params.set('id_token_hint', opts.idTokenHint);
    // Keycloak wants client_id when there is no id_token_hint, and tolerates
    // both. Always sending it keeps the redirect working after a session that
    // was destroyed without keeping the ID token.
    params.set('client_id', this.cfg.clientId);
    if (opts.postLogoutRedirectUri) params.set('post_logout_redirect_uri', opts.postLogoutRedirectUri);
    if (opts.state) params.set('state', opts.state);
    const sep = endpoint.includes('?') ? '&' : '?';
    return `${endpoint}${sep}${params}`;
  }
}
