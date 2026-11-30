"""A stub transport, so the tests exercise this SDK and not the network.

These tests cover the parts this SDK OWNS: the transaction lifecycle, the
authorization request it builds, the declaration it serialises, the URLs it
composes and the config it refuses. Authlib's JWS verification is Authlib's to
test, and re-testing it here would only prove that a second copy of it exists.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import pytest
import requests

ISSUER = "https://auth.example.test/realms/saas-stack"
CLIENT_ID = "demo-app"
REDIRECT_URI = "https://demo.example.test/auth/callback"

DISCOVERY: dict[str, Any] = {
    "issuer": ISSUER,
    "authorization_endpoint": f"{ISSUER}/protocol/openid-connect/auth",
    "token_endpoint": f"{ISSUER}/protocol/openid-connect/token",
    "jwks_uri": f"{ISSUER}/protocol/openid-connect/certs",
    "end_session_endpoint": f"{ISSUER}/protocol/openid-connect/logout",
    "code_challenge_methods_supported": ["plain", "S256"],
}


def _response(status: int, payload: Any) -> requests.Response:
    response = requests.Response()
    response.status_code = status
    response._content = json.dumps(payload).encode()
    response.headers["content-type"] = "application/json"
    response.url = "stub://"
    return response


class StubSession:
    """Records requests and replays canned answers."""

    def __init__(self, discovery: dict[str, Any] | None = None) -> None:
        self.discovery = DISCOVERY if discovery is None else discovery
        self.gets: list[str] = []
        self.posts: list[tuple[str, dict[str, Any]]] = []
        #: Set to control what the token endpoint answers.
        self.token_response: tuple[int, Any] = (200, {"access_token": "at", "id_token": "it"})
        self.get_hook: Callable[[str], requests.Response | None] | None = None

    def get(self, url: str, **_: Any) -> requests.Response:
        self.gets.append(url)
        if self.get_hook is not None:
            hooked = self.get_hook(url)
            if hooked is not None:
                return hooked
        if url.endswith("/.well-known/openid-configuration"):
            return _response(200, self.discovery)
        if url.endswith("/certs"):
            return _response(200, {"keys": []})
        return _response(404, {"error": "not_found"})

    def post(self, url: str, **kwargs: Any) -> requests.Response:
        self.posts.append((url, kwargs.get("data") or kwargs.get("json") or {}))
        status, payload = self.token_response
        return _response(status, payload)


@pytest.fixture
def stub_session() -> StubSession:
    return StubSession()
