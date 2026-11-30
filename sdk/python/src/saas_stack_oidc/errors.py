"""One error type for the whole flow, carrying a machine-readable ``code``.

An app has to make three different decisions from a failed sign-in — show
"try again", show the IdP's own refusal ("registration is closed"), or fall
through to a 500 — and it cannot make them by matching on a message string.

The codes are the same strings ``@saas-stack/oidc`` uses, so the two SDKs can
share a runbook.
"""

from __future__ import annotations

from typing import Any, Literal

OidcErrorCode = Literal[
    # The realm's discovery document could not be fetched or is not usable.
    "discovery_failed",
    # `issuer` in the discovery document is not the issuer we were configured for.
    "issuer_mismatch",
    # No `state` on the callback, or no stored transaction for it. Includes replay.
    "invalid_state",
    # The IdP sent `error=` back to the redirect URI instead of a code.
    "authorization_error",
    # The token endpoint refused the exchange or the refresh.
    "token_request_failed",
    # The token response had no `id_token`, or it is not a well-formed JWS.
    "invalid_id_token",
    # No JWK in the realm's key set matches the token's `kid`/`alg`.
    "unknown_signing_key",
    # The signature does not verify against the realm's key.
    "invalid_signature",
    # `iss` is not the realm we trust.
    "invalid_issuer",
    # `aud` (or `azp`) does not name this client.
    "invalid_audience",
    # `exp` is in the past, or `iat`/`nbf` is in the future, beyond the clock skew.
    "token_expired",
    # `nonce` is absent or is not the one this client issued for this login.
    "invalid_nonce",
    # An algorithm we will not accept — `none`, or one outside the allow-list.
    "unsupported_algorithm",
]

OIDC_ERROR_CODES: frozenset[str] = frozenset(
    [
        "discovery_failed",
        "issuer_mismatch",
        "invalid_state",
        "authorization_error",
        "token_request_failed",
        "invalid_id_token",
        "unknown_signing_key",
        "invalid_signature",
        "invalid_issuer",
        "invalid_audience",
        "token_expired",
        "invalid_nonce",
        "unsupported_algorithm",
    ]
)


class OidcError(Exception):
    """A sign-in failure, with a stable ``code`` an app can branch on."""

    def __init__(
        self,
        code: OidcErrorCode,
        message: str,
        *,
        oauth_error: str | None = None,
        oauth_error_description: str | None = None,
        status: int | None = None,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.code: OidcErrorCode = code
        #: ``error`` from an OAuth error response, e.g. ``access_denied``.
        self.oauth_error = oauth_error
        #: ``error_description`` from an OAuth error response.
        self.oauth_error_description = oauth_error_description
        #: HTTP status of the failed request, when there was one.
        self.status = status
        #: The raw body of a failed request, for logging.
        self.details = details

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"OidcError(code={self.code!r}, message={str(self)!r})"


class RegistrationError(Exception):
    """Self-registration against the platform API failed.

    Separate from :class:`OidcError` on purpose: registration is a deploy-time
    declaration, not a user-facing sign-in, and the only correct reaction to it
    is a log line. See :func:`saas_stack_oidc.registration.register_in_background`.
    """

    def __init__(self, message: str, *, status: int | None = None, details: Any = None) -> None:
        super().__init__(message)
        self.status = status
        self.details = details
