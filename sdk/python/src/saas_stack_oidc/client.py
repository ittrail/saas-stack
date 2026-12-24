"""The stack's OIDC sign-in for Python apps.

**None of the cryptography here is ours.** Signature verification, key import
and ID-token claim validation are Authlib's (``authlib.jose`` +
``authlib.oidc.core.CodeIDToken``); PKCE and the random values are Authlib's
(``create_s256_code_challenge``, ``generate_token``). Four language-specific
copies of a JWS verifier is exactly the code nobody should be maintaining, and
a bug in it is both catastrophic and invisible.

What *is* ours is the stack-specific part around it: the issuer-vs-discovery
split, the one-shot transaction store, the gateway token endpoint, the error
taxonomy, and a JWKS cache with a rate-limited refetch on key rotation.
"""

from __future__ import annotations

import hmac
import re
import threading
import time
import warnings
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlencode, urlparse

import requests

from .claims import read_user
from .errors import OidcError, OidcErrorCode
from .store import TransactionStore
from .types import (
    AuthorizationRequest,
    IdTokenClaims,
    LoginResult,
    LoginTransaction,
    OidcMetadata,
    TokenSet,
)
from .urls import safe_return_to

with warnings.catch_warnings():
    # Authlib 1.x prints a deprecation notice pointing at `joserfc`; the module
    # is supported until 2.0 and is what carries `CodeIDToken`. Silenced here so
    # importing this SDK does not spray a warning the app cannot act on. See
    # README, "What is wrapped".
    #
    # `authlib.deprecate` installs a global `simplefilter("always", …)` for its
    # own category when it is first imported, which would land AHEAD of a plain
    # `simplefilter("ignore")` written before it. So it is imported first, on
    # purpose, and the ignore is registered for its category afterwards.
    import authlib.deprecate

    warnings.simplefilter("ignore", authlib.deprecate.AuthlibDeprecationWarning)
    from authlib.jose import JsonWebKey, JsonWebToken, KeySet
    from authlib.jose import errors as jose_errors
    from authlib.oidc.core import CodeIDToken

import joserfc.errors as joserfc_errors
from authlib.common.security import generate_token
from authlib.oauth2.rfc7636 import create_s256_code_challenge

# Authlib 1.8 straddles two error hierarchies: `authlib.jose`'s JWS/JWT decode
# still raises `authlib.jose.errors.*`, while `authlib.oidc.core`'s claim
# validation has already moved to `joserfc.errors.*` — and the two `JoseError`
# base classes are unrelated. Catching only one silently lets the other escape
# untranslated, which is how a rejected `nonce` reached the caller as a raw
# joserfc exception instead of `OidcError('invalid_nonce')`. So both are caught,
# and the translation below dispatches on the exception's NAME, which is the one
# thing the two hierarchies agree on.
_JOSE_ERRORS: tuple[type[BaseException], ...] = (jose_errors.JoseError, joserfc_errors.JoseError)

#: "No key in this set matches the token." Authlib raises a bare `ValueError`
#: for it; joserfc has named errors. Either way it is the shape of key rotation,
#: and the only failure worth refetching the JWKS for.
_KEY_LOOKUP_ERRORS = frozenset({"ValueError", "MissingKeyError", "InvalidKeyIdError", "KeyMismatchError"})

DEFAULT_SCOPE = "openid profile email"
DEFAULT_CACHE_TTL_SECONDS = 60 * 60
DEFAULT_CLOCK_TOLERANCE_SECONDS = 60
#: Never refetch a key set more than once per this interval on an unknown kid.
JWKS_MIN_REFETCH_SECONDS = 30
DEFAULT_TIMEOUT_SECONDS = 10.0
WELL_KNOWN_PATH = "/.well-known/openid-configuration"

#: The algorithms an ID token may be signed with.
#:
#: An allow-list, not a filter: ``none`` would make every token valid, and any
#: ``HS*`` would turn the client secret into a token-FORGING key, because the
#: verifier's key and the signer's key are then the same shared string.
DEFAULT_ID_TOKEN_ALGORITHMS: tuple[str, ...] = (
    "RS256",
    "RS384",
    "RS512",
    "PS256",
    "PS384",
    "PS512",
    "ES256",
    "ES384",
    "ES512",
    "EdDSA",
)

#: The fallback when neither hierarchy sets an attribute: both quote the claim
#: name in the message, on either side of the word ("Missing 'nonce' claim" in
#: `authlib.jose`, "Missing claim: 'nonce'" in joserfc), so the quotes are what
#: is matched rather than the wording around them.
_CLAIM_IN_MESSAGE_RE = re.compile(r"'([^']+)'")


@dataclass
class OidcClientConfig:
    """How this app talks to the realm.

    The two URL fields are the whole reason this dataclass exists rather than a
    pile of keyword arguments; see :attr:`discovery_url`.
    """

    #: The issuer as the **browser** sees it — ``https://auth.<domain>/realms/<realm>``.
    #: This is the exact string that must appear in ``iss``, and the origin the
    #: user is redirected to.
    issuer: str
    client_id: str
    redirect_uri: str

    #: Where to **fetch** discovery from: the auth gateway's,
    #: ``<gateway>/api/v1/<app_id>/.well-known/openid-configuration``, over an address
    #: this process can reach. The gateway names itself as the authorization endpoint,
    #: which is where the stack asks for consent, offers the account selector and knows
    #: the app. Discovery straight at Keycloak skips all of it without an error.
    #:
    #: Inside the stack it usually is not: a container reaches Keycloak at
    #: ``http://keycloak:8080`` while tokens are issued by the public hostname,
    #: and on a laptop the public hostname may resolve to 127.0.0.1 — i.e. to the
    #: app's own container — so fetching the advertised URL would hang or 404.
    #:
    #: Keycloak answers discovery with **front-channel** URLs (authorization,
    #: logout) on its configured public hostname and **back-channel** URLs
    #: (token, JWKS) on the origin it was asked over, and the gateway asks it over the
    #: internal one. So with ``http://auth-gateway:3000/…`` every URL comes out right
    #: from one document. Getting this wrong is most of the pain of integrating
    #: with the stack.
    #:
    #: Accepts either the realm base (``http://keycloak:8080/realms/saas-stack``)
    #: or a complete ``.well-known/openid-configuration`` URL; the suffix is
    #: appended when it is missing, the same way ``sdk/go`` and ``sdk/dotnet``
    #: accept both. The document's ``issuer`` is still checked against
    #: :attr:`issuer`, so this cannot be used to trust another realm by accident.
    #:
    #: Default: ``{issuer}/.well-known/openid-configuration``, which is the realm
    #: without the gateway.
    discovery_url: str | None = None

    #: The client secret, or a callable returning it.
    #:
    #: A callable is allowed because an app that self-registers learns its secret
    #: during bootstrap, after this object is constructed — a captured string
    #: would be the empty one forever. Omit for a public client: PKCE then
    #: carries the whole proof.
    client_secret: str | Callable[[], str] | None = None

    scope: str = DEFAULT_SCOPE

    #: Send the code exchange somewhere other than the realm's token endpoint.
    #:
    #: The stack's auth-gateway proxies
    #: ``POST /api/v1/<app_id>/protocol/openid-connect/token`` so it can enforce
    #: per-app registration and stamp ``app_access_<app_id>``. An app that wants
    #: that behaviour points here; the response is the realm's own, so the ID
    #: token still validates against the realm's keys. A refusal is ``403`` with
    #: ``access_denied`` — "registration is closed for this app", not a bad password.
    #:
    #: Default: the gateway's, when :attr:`discovery_url` is the gateway's, so that
    #: both halves of a sign-in pass the app's rules; otherwise the one discovery names.
    token_endpoint: str | None = None

    #: Override the JWKS URL. Normally taken from discovery.
    jwks_uri: str | None = None

    #: Seconds of tolerance on ``exp``/``iat``/``nbf``.
    clock_tolerance_seconds: float = DEFAULT_CLOCK_TOLERANCE_SECONDS
    #: How long a discovery document and key set are reused.
    cache_ttl_seconds: float = DEFAULT_CACHE_TTL_SECONDS
    #: HTTP timeout for every back-channel call. Never ``None``: a hung token
    #: request is a hung request thread.
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS
    id_token_algorithms: tuple[str, ...] = DEFAULT_ID_TOKEN_ALGORITHMS
    #: Injected for tests, or to give the SDK your own retry/proxy policy.
    session: requests.Session | None = field(default=None, repr=False)

    def __post_init__(self) -> None:
        for name in ("issuer", "client_id", "redirect_uri"):
            value = getattr(self, name)
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"OidcClientConfig: `{name}` is required")
        self.issuer = self.issuer.rstrip("/")
        for name in ("issuer", "redirect_uri", "discovery_url", "token_endpoint", "jwks_uri"):
            value = getattr(self, name)
            if value is None:
                continue
            parsed = urlparse(value)
            if parsed.scheme not in ("http", "https") or not parsed.netloc:
                raise ValueError(f"OidcClientConfig: `{name}` must be an absolute http(s) URL, got {value!r}")
        if "openid" not in self.scope.split():
            raise ValueError("OidcClientConfig: `scope` must contain `openid`, or there is no ID token to verify")
        if not self.id_token_algorithms:
            raise ValueError("OidcClientConfig: `id_token_algorithms` must not be empty")
        for alg in self.id_token_algorithms:
            if alg == "none" or alg.startswith("HS"):
                raise ValueError(
                    f"OidcClientConfig: refusing `{alg}` in `id_token_algorithms` — "
                    "`none` accepts anything and a shared-secret alg makes the client secret a forging key"
                )
        if self.clock_tolerance_seconds < 0:
            raise ValueError("OidcClientConfig: `clock_tolerance_seconds` must not be negative")
        if self.timeout_seconds <= 0:
            raise ValueError("OidcClientConfig: `timeout_seconds` must be positive")


class OidcClient:
    """Sign-in against one realm, for one client.

    Thread-safe and meant to be built once per process: the discovery document
    and the key set are cached on it.
    """

    def __init__(self, config: OidcClientConfig) -> None:
        self._cfg = config
        self._http = config.session or requests.Session()
        self._jwt = JsonWebToken(list(config.id_token_algorithms))

        self._lock = threading.Lock()
        self._metadata: OidcMetadata | None = None
        self._metadata_expires_at = 0.0
        self._jwks: KeySet | None = None
        self._jwks_expires_at = 0.0
        self._jwks_last_forced_at = 0.0

    # ── Identity ──────────────────────────────────────────────────────────────

    @property
    def issuer(self) -> str:
        return self._cfg.issuer

    @property
    def client_id(self) -> str:
        return self._cfg.client_id

    @property
    def config(self) -> OidcClientConfig:
        return self._cfg

    # ── Discovery ─────────────────────────────────────────────────────────────

    def metadata(self) -> OidcMetadata:
        """The realm's discovery document, fetched once and cached."""
        with self._lock:
            if self._metadata is not None and self._metadata_expires_at > time.time():
                return self._metadata

        # A realm base and a complete well-known URL are both accepted, because
        # both are what people have: this SDK's own examples show the full URL,
        # while the Go and .NET SDKs take a realm base. Guessing wrong produced
        # a 404 on a URL nobody had typed.
        base = (self._cfg.discovery_url or self._cfg.issuer).rstrip("/")
        url = base if base.endswith(WELL_KNOWN_PATH) else base + WELL_KNOWN_PATH
        doc = self._get_json(url, "discovery")

        # OIDC Discovery §4.3: the issuer in the document MUST match the issuer
        # it was requested for. Getting this wrong is not cosmetic — `iss` is
        # validated against it, so a mismatch would either reject every real
        # token or accept one from the wrong realm.
        if doc.get("issuer") != self._cfg.issuer:
            raise OidcError(
                "issuer_mismatch",
                f"discovery at {url} advertises issuer `{doc.get('issuer')}`, "
                f"but this client is configured for `{self._cfg.issuer}`",
            )
        for required in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
            if not isinstance(doc.get(required), str):
                raise OidcError("discovery_failed", f"discovery document has no `{required}`")

        with self._lock:
            self._metadata = doc
            self._metadata_expires_at = time.time() + self._cfg.cache_ttl_seconds
        return doc

    def _key_set(self, force: bool = False) -> KeySet:
        now = time.time()
        with self._lock:
            cached = self._jwks
            if cached is not None and not force and self._jwks_expires_at > now:
                return cached
            if force and cached is not None:
                # A token naming a kid we do not have is the normal signal that
                # the realm rotated its keys, and the next sign-in must not have
                # to wait out the cache TTL for that. But it is also exactly what
                # a flood of forged tokens looks like, so it is the FORCED
                # refetches that are rate-limited: a rotation is picked up at
                # once, and a burst of nonsense costs the realm one request per
                # interval.
                if now - self._jwks_last_forced_at < JWKS_MIN_REFETCH_SECONDS:
                    return cached
                self._jwks_last_forced_at = now

        uri = self._cfg.jwks_uri or str(self.metadata()["jwks_uri"])
        body = self._get_json(uri, "JWKS")
        if not isinstance(body.get("keys"), list):
            raise OidcError("discovery_failed", f"JWKS at {uri} has no `keys` array")
        try:
            key_set = JsonWebKey.import_key_set(body)
        except Exception as exc:  # any malformed key set is the same failure
            raise OidcError("discovery_failed", f"JWKS at {uri} could not be parsed: {exc}") from exc

        with self._lock:
            self._jwks = key_set
            self._jwks_expires_at = time.time() + self._cfg.cache_ttl_seconds
        return key_set

    def _get_json(self, url: str, what: str) -> dict[str, Any]:
        try:
            response = self._http.get(url, headers={"accept": "application/json"}, timeout=self._cfg.timeout_seconds)
        except requests.RequestException as exc:
            raise OidcError("discovery_failed", f"{what} at {url} failed: {exc}") from exc
        if not response.ok:
            raise OidcError(
                "discovery_failed", f"{what} at {url} returned {response.status_code}", status=response.status_code
            )
        try:
            doc = response.json()
        except ValueError as exc:
            raise OidcError("discovery_failed", f"{what} at {url} is not JSON") from exc
        if not isinstance(doc, dict):
            raise OidcError("discovery_failed", f"{what} at {url} is not a JSON object")
        return doc

    # ── Sign-in ───────────────────────────────────────────────────────────────

    def create_authorization_request(
        self,
        store: TransactionStore,
        *,
        return_to: str | None = None,
        scope: str | None = None,
        prompt: str | None = None,
        login_hint: str | None = None,
        ui_locales: str | None = None,
        max_age: int | None = None,
        extra_params: Mapping[str, str] | None = None,
    ) -> AuthorizationRequest:
        """Mint ``state``, ``nonce`` and a PKCE verifier, store the transaction,
        and return the URL to send the browser to.

        All three are required, and each answers a different attack: ``state``
        binds the callback to this browser (CSRF), ``nonce`` binds the ID **token**
        to this login (replay of a token issued elsewhere), and PKCE binds the
        **code** to this client instance (an authorization code stolen out of a
        redirect, a proxy log or a referer header is useless without the
        verifier, which never leaves this process).

        ``return_to`` is the page of this app to go to after the sign-in, handed
        back on the callback. Anything that is not a path of the app (or an
        address on the redirect URI's origin) becomes ``/``:
        :func:`~saas_stack_oidc.urls.safe_return_to`.
        """
        if not hasattr(store, "put"):
            raise TypeError(
                "create_authorization_request needs the store of ONE browser: mapping_store(session), "
                "a CookieTransactionStore or memory_store.for_browser(session_id)"
            )
        meta = self.metadata()

        methods = meta.get("code_challenge_methods_supported")
        if isinstance(methods, list) and "S256" not in methods:
            raise OidcError(
                "discovery_failed",
                f"the realm at {self._cfg.issuer} does not advertise S256 PKCE support "
                f"({', '.join(str(m) for m in methods) or 'none'})",
            )

        state = generate_token(32)
        nonce = generate_token(32)
        # RFC 7636 §4.1: 43-128 characters from the unreserved set.
        # `generate_token(48)` is 48 such characters.
        code_verifier = generate_token(48)
        code_challenge = create_s256_code_challenge(code_verifier)

        if return_to is not None:
            redirect = urlparse(self._cfg.redirect_uri)
            return_to = safe_return_to(return_to, f"{redirect.scheme}://{redirect.netloc}")
        transaction = LoginTransaction(state=state, nonce=nonce, code_verifier=code_verifier, return_to=return_to)
        store.put(state, transaction)

        params: dict[str, str] = {
            "client_id": self._cfg.client_id,
            "redirect_uri": self._cfg.redirect_uri,
            "response_type": "code",
            "scope": scope or self._cfg.scope,
            "state": state,
            "nonce": nonce,
            "code_challenge": code_challenge,
            "code_challenge_method": "S256",
        }
        if prompt:
            params["prompt"] = prompt
        if login_hint:
            params["login_hint"] = login_hint
        if ui_locales:
            params["ui_locales"] = ui_locales
        if max_age is not None:
            params["max_age"] = str(max_age)
        params.update(extra_params or {})

        endpoint = str(meta["authorization_endpoint"])
        separator = "&" if "?" in endpoint else "?"
        return AuthorizationRequest(
            url=f"{endpoint}{separator}{urlencode(params)}",
            state=state,
            nonce=nonce,
            transaction=transaction,
        )

    def handle_callback(self, store: TransactionStore, query: Mapping[str, Any]) -> LoginResult:
        """Finish a sign-in.

        Checks ``state``, exchanges the code with the verifier, and **validates**
        the ID token — signature against the realm's JWKS, then ``iss``, ``aud``,
        ``exp``/``iat``/``nbf`` and the ``nonce`` this client issued. Every one of
        those is a rejection, not a warning.

        ``query`` is anything mapping-like: ``request.args`` (Flask),
        ``request.query_params`` (FastAPI/Starlette), or a plain dict.
        """

        def get(key: str) -> str | None:
            value = query.get(key)
            if isinstance(value, (list, tuple)):
                value = value[0] if value else None
            return value if isinstance(value, str) else None

        state = get("state")
        if not state:
            raise OidcError("invalid_state", "the callback carried no `state`")

        # Consume the transaction FIRST, so a code can never be redeemed twice.
        transaction = store.take(state)

        # Before anything else is read: the redirect URI is a public address, and
        # everything on it may come from a link somebody else wrote. A callback
        # that belongs to no login of this browser gets none of its words passed on.
        if transaction is None or not hmac.compare_digest(transaction.state.encode(), state.encode()):
            raise OidcError("invalid_state", "no login is in flight for this `state` (expired, replayed, or forged)")

        auth_error = get("error")
        if auth_error:
            # An error carries no code, so there is nothing in it to replay, and the
            # same login may still succeed: a verification mail continues it in a
            # second tab, and the realm then sends the FIRST tab back with an error.
            # So it goes back, for the callback that carries the code.
            store.put(state, transaction)
            raise OidcError(
                "authorization_error",
                f"the identity provider refused the request: {auth_error}",
                oauth_error=auth_error,
                oauth_error_description=get("error_description"),
            )

        code = get("code")
        if not code:
            raise OidcError("invalid_state", "the callback carried no `code`")

        tokens = self._exchange(
            {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": self._cfg.redirect_uri,
                "code_verifier": transaction.code_verifier,
            }
        )
        if not tokens.id_token:
            raise OidcError(
                "invalid_id_token", "the token response carried no `id_token` (is `openid` in the scope?)"
            )

        claims = self.verify_id_token(tokens.id_token, nonce=transaction.nonce)
        return LoginResult(tokens=tokens, claims=claims, user=read_user(claims), transaction=transaction)

    def verify_id_token(self, id_token: str, *, nonce: str | None = None) -> IdTokenClaims:
        """Validate an ID token the way a relying party must.

        The seven checks — signature, algorithm, ``iss``, ``aud``/``azp``,
        ``exp``/``iat``/``nbf``, ``nonce``, ``sub`` — are Authlib's
        ``CodeIDToken``, driven by the options built here. This method's job is
        to hand Authlib the right key set and the right expectations, and to
        translate its refusals into :class:`~saas_stack_oidc.errors.OidcError`.
        """
        claims_options = {
            "iss": {"essential": True, "value": self._cfg.issuer},
            "aud": {"essential": True, "values": [self._cfg.client_id]},
        }
        claims_params = {"client_id": self._cfg.client_id, "nonce": nonce}

        def decode(key_set: KeySet):
            return self._jwt.decode(
                id_token, key_set, claims_cls=CodeIDToken, claims_options=claims_options, claims_params=claims_params
            )

        try:
            claims = decode(self._key_set())
        except (*_JOSE_ERRORS, ValueError) as exc:
            if not _is_key_lookup_failure(exc):
                raise _translate(exc) from exc
            # No key in the set matches this token's `kid` — the shape of key
            # rotation. Refetch once (rate-limited inside `_key_set`) and retry.
            try:
                claims = decode(self._key_set(force=True))
            except (*_JOSE_ERRORS, ValueError) as retry_exc:
                if _is_key_lookup_failure(retry_exc):
                    raise OidcError(
                        "unknown_signing_key",
                        f"no key in the realm's JWKS matches this ID token: {retry_exc}",
                    ) from retry_exc
                raise _translate(retry_exc) from retry_exc

        try:
            claims.validate(leeway=int(self._cfg.clock_tolerance_seconds))
        except _JOSE_ERRORS as exc:
            raise _translate(exc) from exc

        # `nonce` is what makes the token THIS login's rather than a replayed
        # one. Authlib checks it only when one was passed, and only for equality
        # — so the "a nonce was requested and the realm sent none back" case is
        # covered by CodeIDToken's MissingClaimError, and this belt-and-braces
        # check catches a future refactor that stops passing claims_params.
        if nonce is not None and claims.get("nonce") != nonce:
            raise OidcError("invalid_nonce", "the ID token `nonce` is not the one this login issued")
        if not claims.get("sub"):
            raise OidcError("invalid_id_token", "ID token has no `sub`")

        return dict(claims)

    # ── Tokens ────────────────────────────────────────────────────────────────

    def refresh(self, refresh_token: str) -> TokenSet:
        """Swap a refresh token for a fresh access token.

        The realm may hand back a **new** refresh token (Keycloak does by
        default) — store what comes back, or the next refresh fails on a consumed
        token. A ``4xx`` with ``invalid_grant`` means the session is over: end
        yours rather than retrying.
        """
        return self._exchange({"grant_type": "refresh_token", "refresh_token": refresh_token})

    def _token_endpoint(self) -> str:
        if self._cfg.token_endpoint:
            return self._cfg.token_endpoint
        base = (self._cfg.discovery_url or "").rstrip("/").removesuffix(WELL_KNOWN_PATH)
        if re.search(r"/api/v1/[^/]+$", base):
            return base + "/protocol/openid-connect/token"
        return str(self.metadata()["token_endpoint"])

    def _exchange(self, body: dict[str, str]) -> TokenSet:
        endpoint = self._token_endpoint()
        data = {"client_id": self._cfg.client_id, **body}
        secret = self._resolve_secret()
        if secret:
            data["client_secret"] = secret

        try:
            response = self._http.post(
                endpoint,
                data=data,
                headers={
                    "content-type": "application/x-www-form-urlencoded",
                    "accept": "application/json",
                },
                timeout=self._cfg.timeout_seconds,
            )
        except requests.RequestException as exc:
            raise OidcError("token_request_failed", f"token request to {endpoint} failed: {exc}") from exc

        try:
            payload = response.json()
        except ValueError:
            payload = {}
        if not isinstance(payload, dict):
            payload = {}

        if not response.ok or not isinstance(payload.get("access_token"), str):
            oauth_error = payload.get("error") if isinstance(payload.get("error"), str) else None
            description = (
                payload.get("error_description") if isinstance(payload.get("error_description"), str) else None
            )
            raise OidcError(
                "token_request_failed",
                f"token endpoint returned {response.status_code}" + (f": {oauth_error}" if oauth_error else ""),
                status=response.status_code,
                oauth_error=oauth_error,
                oauth_error_description=description,
                details=payload or response.text[:400],
            )
        return TokenSet.from_response(payload)

    def _resolve_secret(self) -> str | None:
        secret = self._cfg.client_secret
        if callable(secret):
            secret = secret()
        return secret or None

    # ── Logout ────────────────────────────────────────────────────────────────

    def logout_url(
        self,
        *,
        post_logout_redirect_uri: str | None = None,
        id_token_hint: str | None = None,
        state: str | None = None,
    ) -> str:
        """RP-initiated logout (OIDC RP-Initiated Logout 1.0 §2).

        ``id_token_hint`` is the specification's way to say **which** session to
        end and is what lets the realm skip the "are you sure" page;
        ``client_id`` is Keycloak's accepted alternative when the ID token is
        already gone. Always sending ``client_id`` keeps the redirect working
        after a session that was destroyed without keeping the ID token — with
        neither, Keycloak ignores ``post_logout_redirect_uri`` entirely.

        Destroy your own session first: an IdP logout that fails must not leave
        the user signed into your app.
        """
        meta = self.metadata()
        endpoint = str(meta.get("end_session_endpoint") or f"{self._cfg.issuer}/protocol/openid-connect/logout")
        params: dict[str, str] = {}
        if id_token_hint:
            params["id_token_hint"] = id_token_hint
        params["client_id"] = self._cfg.client_id
        if post_logout_redirect_uri:
            params["post_logout_redirect_uri"] = post_logout_redirect_uri
        if state:
            params["state"] = state
        separator = "&" if "?" in endpoint else "?"
        return f"{endpoint}{separator}{urlencode(params)}"

    # ── Stack links ───────────────────────────────────────────────────────────

    def account_url(self, **kwargs: Any) -> str:
        """:func:`saas_stack_oidc.urls.account_url` for this client's realm.

        Defaults ``referrer`` to this client id, which is what makes the account
        console draw its "Back to <app>" link and pick up the app's branding.
        """
        from .urls import account_url as _account_url

        kwargs.setdefault("referrer", self._cfg.client_id)
        return _account_url(self._cfg.issuer, **kwargs)


def _is_key_lookup_failure(exc: BaseException) -> bool:
    """Whether this refusal means "no matching key", rather than "bad token"."""
    return type(exc).__name__ in _KEY_LOOKUP_ERRORS


def _claim_of(exc: BaseException) -> str | None:
    """The claim a validation error is about, from either hierarchy.

    joserfc names it ``claim``; ``authlib.jose`` names it ``claim_name`` on
    ``InvalidClaimError`` and does not set it at all on ``MissingClaimError``,
    where the claim survives only inside the message.
    """
    for attribute in ("claim", "claim_name"):
        value = getattr(exc, attribute, None)
        if isinstance(value, str) and value:
            return value
    match = _CLAIM_IN_MESSAGE_RE.search(f"{getattr(exc, 'description', '') or ''} {exc}")
    return match.group(1) if match else None


def _translate(exc: BaseException) -> OidcError:
    """Map a JOSE refusal onto the shared error taxonomy.

    Dispatches on the exception's class NAME rather than its type, because
    Authlib 1.8 raises from two unrelated hierarchies (`authlib.jose` for the
    decode, `joserfc` for the claims) that agree on names and nothing else.
    """
    name = type(exc).__name__
    if name == "BadSignatureError":
        return OidcError("invalid_signature", "the ID token is not signed by the realm")
    if name in ("UnsupportedAlgorithmError", "MissingAlgorithmError", "ConflictAlgorithmError"):
        return OidcError("unsupported_algorithm", f"the ID token uses an algorithm we refuse: {exc}")
    if name == "ExpiredTokenError":
        return OidcError("token_expired", "the ID token is expired")
    if name in ("DecodeError", "InvalidPayloadError", "InvalidHeaderValueError", "UnsupportedHeaderError"):
        return OidcError("invalid_id_token", f"the ID token is not a well-formed JWS: {exc}")

    code: OidcErrorCode = {
        "iss": "invalid_issuer",
        "aud": "invalid_audience",
        "azp": "invalid_audience",
        "nonce": "invalid_nonce",
        "exp": "token_expired",
        "iat": "token_expired",
        "nbf": "token_expired",
    }.get(_claim_of(exc) or "", "invalid_id_token")  # type: ignore[assignment]
    return OidcError(code, f"ID token rejected: {getattr(exc, 'description', None) or exc}")


__all__ = [
    "DEFAULT_ID_TOKEN_ALGORITHMS",
    "DEFAULT_SCOPE",
    "OidcClient",
    "OidcClientConfig",
]
