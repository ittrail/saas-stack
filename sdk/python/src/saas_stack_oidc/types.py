"""The value objects the sign-in flow passes around.

Deliberately the same shapes ``@saas-stack/oidc`` uses, in Python spelling
(``snake_case`` fields), so the two SDKs read as siblings.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

#: A discovery document, as fetched. Kept as a plain mapping — the stack reads
#: five keys out of it and Keycloak sends fifty.
OidcMetadata = dict[str, Any]

#: The claims of a validated ID token. Everything beyond the OIDC standard set
#: is realm configuration, so this stays a mapping and is read through
#: :func:`saas_stack_oidc.claims.read_user` / :func:`~saas_stack_oidc.claims.app_access`.
IdTokenClaims = dict[str, Any]


@dataclass(frozen=True, slots=True)
class TokenSet:
    """What the token endpoint gives back.

    ``raw`` keeps the whole response, because Keycloak sends fields
    (``session_state``, ``refresh_expires_in``, ``not-before-policy``) that no
    typed subset should have to chase.
    """

    access_token: str
    token_type: str | None = None
    expires_in: int | None = None
    refresh_token: str | None = None
    refresh_expires_in: int | None = None
    id_token: str | None = None
    scope: str | None = None
    session_state: str | None = None
    raw: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_response(cls, payload: dict[str, Any]) -> TokenSet:
        def opt_int(key: str) -> int | None:
            value = payload.get(key)
            return int(value) if isinstance(value, (int, float, str)) and str(value).isdigit() else None

        def opt_str(key: str) -> str | None:
            value = payload.get(key)
            return value if isinstance(value, str) else None

        return cls(
            access_token=str(payload["access_token"]),
            token_type=opt_str("token_type"),
            expires_in=opt_int("expires_in"),
            refresh_token=opt_str("refresh_token"),
            refresh_expires_in=opt_int("refresh_expires_in"),
            id_token=opt_str("id_token"),
            scope=opt_str("scope"),
            session_state=opt_str("session_state"),
            raw=dict(payload),
        )


@dataclass(frozen=True, slots=True)
class StackUser:
    """The identity fields an app actually puts in its session."""

    sub: str
    email: str | None = None
    email_verified: bool | None = None
    name: str | None = None
    given_name: str | None = None
    family_name: str | None = None
    preferred_username: str | None = None

    def as_dict(self) -> dict[str, Any]:
        """A JSON-safe mapping, for dropping straight into a session cookie."""
        return {
            "sub": self.sub,
            "email": self.email,
            "email_verified": self.email_verified,
            "name": self.name,
            "given_name": self.given_name,
            "family_name": self.family_name,
            "preferred_username": self.preferred_username,
        }


@dataclass(frozen=True, slots=True)
class LoginTransaction:
    """The one-shot secret triple of a login.

    Created before the redirect to the IdP and consumed exactly once on the
    callback; nothing in it may outlive that round trip.
    """

    #: CSRF binding: echoed by the IdP, compared on return.
    state: str
    #: Replay binding: goes into the ID token, compared on return.
    nonce: str
    #: PKCE: only its S256 hash went to the IdP.
    code_verifier: str
    #: Where the app wanted the user after sign-in: always a path of the app. The SDK never redirects.
    return_to: str | None = None
    #: Epoch seconds, so a store can expire an abandoned login.
    created_at: float = field(default_factory=time.time)

    def as_dict(self) -> dict[str, Any]:
        """Serialise for a session that can only hold JSON (a Flask cookie)."""
        return {
            "state": self.state,
            "nonce": self.nonce,
            "code_verifier": self.code_verifier,
            "return_to": self.return_to,
            "created_at": self.created_at,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> LoginTransaction:
        return cls(
            state=str(data["state"]),
            nonce=str(data["nonce"]),
            code_verifier=str(data["code_verifier"]),
            return_to=data.get("return_to"),
            created_at=float(data.get("created_at", 0.0)),
        )


@dataclass(frozen=True, slots=True)
class AuthorizationRequest:
    """What :meth:`~saas_stack_oidc.client.OidcClient.create_authorization_request` hands back."""

    #: Send the browser here.
    url: str
    state: str
    nonce: str
    transaction: LoginTransaction


@dataclass(frozen=True, slots=True)
class LoginResult:
    """What a completed sign-in hands back."""

    tokens: TokenSet
    #: The ID token's claims, after signature, iss, aud, exp and nonce checks.
    claims: IdTokenClaims
    #: The session-shaped subset of those claims.
    user: StackUser
    #: The transaction that was consumed — carries the app's ``return_to``.
    transaction: LoginTransaction
