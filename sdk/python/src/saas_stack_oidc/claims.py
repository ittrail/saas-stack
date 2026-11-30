"""The claims an app actually reads, including the stack's own markers."""

from __future__ import annotations

import base64
import binascii
import json
import time
from collections.abc import Mapping
from typing import Any

from .types import IdTokenClaims, StackUser

APP_ACCESS_PREFIX = "app_access_"


def read_user(claims: Mapping[str, Any]) -> StackUser:
    """The identity fields an app puts in its session.

    Nothing clever — but it is the one place that decides which claims are the
    identity, so a refactor does not change every template.
    """
    return StackUser(
        sub=str(claims.get("sub", "")),
        email=claims.get("email"),
        email_verified=claims.get("email_verified"),
        name=claims.get("name"),
        given_name=claims.get("given_name"),
        family_name=claims.get("family_name"),
        preferred_username=claims.get("preferred_username"),
    )


def app_access(source: Mapping[str, Any] | None) -> list[str]:
    """The apps this user has ever signed into.

    ``app_access_<appId>`` is the stack's own marker, stamped on the Keycloak
    user by the auth-gateway the first time an authorization-code exchange for
    that app succeeds. In shared-realm mode every app's users live in one realm,
    so this attribute — not realm membership — is what separates "a user of this
    app" from "a user of the stack who has never heard of this app". PayGate,
    the hosted plan page and the gateway's own membership middleware all
    authorise on it.

    Two cautions, both of which have bitten:

    - It is **presence, not value**. The gateway writes the string ``"1"``;
      nothing reads it. Do not test the value for truthiness.
    - It IS in the ID token for any app registered through the stack:
      onboarding puts a mapper for that app's own ``app_access_<app_id>`` on
      the app's own OIDC client, into the ID token and userinfo, so the claim
      an app sees is its OWN access and nothing about other apps. Two cases
      still have none -- a client created before the mapper existed (it gains
      it on the app's next registration), and a user's very FIRST sign-in to an
      app, because the gateway stamps the attribute after it has proxied that
      token response. For those, ask the gateway
      (``GET /api/v1/<app_id>/users/<user_id>/attributes``) and pass the result
      here — which is why this takes a loose mapping, not an ID token.
    """
    if not source:
        return []
    return sorted(
        key[len(APP_ACCESS_PREFIX) :]
        for key, value in source.items()
        if key.startswith(APP_ACCESS_PREFIX) and key != APP_ACCESS_PREFIX and value is not None
    )


def has_app_access(source: Mapping[str, Any] | None, app_id: str) -> bool:
    """Whether this user has ever signed into ``app_id``. Presence, not value."""
    if not source:
        return False
    return source.get(f"{APP_ACCESS_PREFIX}{app_id}") is not None


def realm_roles(claims: Mapping[str, Any] | None) -> list[str]:
    """The realm roles on a token, from its ``realm_access.roles`` block."""
    if not claims:
        return []
    access = claims.get("realm_access")
    if not isinstance(access, Mapping):
        return []
    roles = access.get("roles")
    if not isinstance(roles, (list, tuple)):
        return []
    return [role for role in roles if isinstance(role, str)]


def client_roles(claims: Mapping[str, Any] | None, client_id: str) -> list[str]:
    """The roles a token carries for one client, from ``resource_access``."""
    if not claims:
        return []
    access = claims.get("resource_access")
    if not isinstance(access, Mapping):
        return []
    block = access.get(client_id)
    if not isinstance(block, Mapping):
        return []
    roles = block.get("roles")
    if not isinstance(roles, (list, tuple)):
        return []
    return [role for role in roles if isinstance(role, str)]


def is_expiring(claims: Mapping[str, Any] | None, skew_seconds: float = 30.0) -> bool:
    """Whether a token is within ``skew_seconds`` of expiry (or already past it)."""
    if not claims:
        return False
    exp = claims.get("exp")
    if not isinstance(exp, (int, float)) or isinstance(exp, bool):
        return False
    return exp - time.time() <= skew_seconds


def decode_jwt_payload(token: str | None) -> dict[str, Any] | None:
    """An UNVERIFIED read of a token's payload.

    For a token you only *carry* — the access token you pass to PayGate, whose
    ``exp`` you want so you can refresh before you use it. Never for deciding
    who someone is: that is
    :meth:`~saas_stack_oidc.client.OidcClient.verify_id_token`, which checks the
    signature.

    Returns ``None`` rather than raising, because a garbage session value is a
    "sign in again", not a crash.
    """
    if not token:
        return None
    parts = token.split(".")
    if len(parts) < 2:
        return None
    segment = parts[1]
    padding = "=" * (-len(segment) % 4)
    try:
        payload = json.loads(base64.urlsafe_b64decode(segment + padding))
    except (binascii.Error, ValueError, UnicodeDecodeError):
        return None
    return payload if isinstance(payload, dict) else None


__all__ = [
    "APP_ACCESS_PREFIX",
    "IdTokenClaims",
    "app_access",
    "client_roles",
    "decode_jwt_payload",
    "has_app_access",
    "is_expiring",
    "read_user",
    "realm_roles",
]
