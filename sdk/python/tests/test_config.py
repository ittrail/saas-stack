"""What the client refuses to be built with."""

from __future__ import annotations

import pytest

from saas_stack_oidc import OidcClientConfig

BASE = {
    "issuer": "https://auth.example.test/realms/saas-stack",
    "client_id": "demo-app",
    "redirect_uri": "https://demo.example.test/auth/callback",
}


def config(**overrides) -> OidcClientConfig:
    return OidcClientConfig(**{**BASE, **overrides})


@pytest.mark.parametrize("field", ["issuer", "client_id", "redirect_uri"])
def test_the_three_required_fields(field: str) -> None:
    with pytest.raises(ValueError, match=field):
        config(**{field: ""})


def test_a_trailing_slash_on_the_issuer_is_normalised() -> None:
    assert config(issuer=BASE["issuer"] + "/").issuer == BASE["issuer"]


@pytest.mark.parametrize(
    "field,value",
    [
        ("issuer", "auth.example.test/realms/x"),
        ("redirect_uri", "/auth/callback"),
        ("discovery_url", "keycloak:8080/realms/x"),
        ("token_endpoint", "ftp://nope/"),
        ("jwks_uri", "not a url"),
    ],
)
def test_urls_must_be_absolute_http(field: str, value: str) -> None:
    with pytest.raises(ValueError, match="absolute http"):
        config(**{field: value})


def test_scope_must_request_an_id_token() -> None:
    with pytest.raises(ValueError, match="openid"):
        config(scope="profile email")


@pytest.mark.parametrize("alg", ["none", "HS256", "HS512"])
def test_forging_algorithms_are_refused(alg: str) -> None:
    """`none` accepts anything; an HS* alg makes the client secret a signing key."""
    with pytest.raises(ValueError, match="refusing"):
        config(id_token_algorithms=("RS256", alg))


def test_an_empty_algorithm_list_is_refused() -> None:
    with pytest.raises(ValueError, match="id_token_algorithms"):
        config(id_token_algorithms=())


def test_defaults_are_the_stack_defaults() -> None:
    cfg = config()
    assert cfg.scope == "openid profile email"
    assert cfg.clock_tolerance_seconds == 60
    assert cfg.discovery_url is None
    assert "RS256" in cfg.id_token_algorithms
    assert not any(a.startswith("HS") or a == "none" for a in cfg.id_token_algorithms)


@pytest.mark.parametrize("field,value", [("clock_tolerance_seconds", -1), ("timeout_seconds", 0)])
def test_nonsense_timings_are_refused(field: str, value: float) -> None:
    with pytest.raises(ValueError, match=field):
        config(**{field: value})
