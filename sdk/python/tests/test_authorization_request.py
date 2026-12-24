"""state / nonce / PKCE: generated correctly, stored once, checked on return."""

from __future__ import annotations

import base64
import hashlib
from urllib.parse import parse_qs, urlparse

import pytest

from conftest import CLIENT_ID, DISCOVERY, ISSUER, REDIRECT_URI, StubSession
from saas_stack_oidc import OidcClient, OidcClientConfig, OidcError, mapping_store, safe_return_to

#: Paths of the app; the same list stands in every SDK's tests.
HERE = ["/", "/dashboard", "/a/b?x=1&next=https%3A%2F%2Fexample.org#top", "/search?q=a b", "/x//y", "/k\u00e4se"]
#: Read as a browser reads an address, each of these is or may become another site.
ELSEWHERE = [
    "",
    "dashboard",
    "example.org",
    "https://example.org/",
    "//example.org/",
    "/\\example.org/",
    "/\\/example.org/",
    "\\\\example.org/",
    "/a\\b",
    "/\t/example.org/",
    "\t//example.org/",
    "/\n/example.org/",
    "/\r\n/example.org/",
    "/\0/example.org/",
    "/\x85/example.org/",
    " //example.org/",
    "/dashboard\n",
    "/%2F/example.org/",
    "/%2fexample.org/",
    "/%5Cexample.org/",
    "javascript:alert(1)",
    "https://demo.example.test.example.org/",
    "https://demo.example.test@example.org/",
    "https://demo.example.test//example.org/",
    "https://demo.example.test/\\example.org/",
    "/" + "x" * 2048,
]


def make_client(session: StubSession, **overrides) -> OidcClient:
    kwargs = {
        "issuer": ISSUER,
        "client_id": CLIENT_ID,
        "redirect_uri": REDIRECT_URI,
        "client_secret": "s3cret",
        "session": session,
    }
    kwargs.update(overrides)
    return OidcClient(OidcClientConfig(**kwargs))


def params_of(url: str) -> dict[str, str]:
    return {k: v[0] for k, v in parse_qs(urlparse(url).query).items()}


def test_authorization_url_carries_state_nonce_and_s256_pkce(stub_session: StubSession) -> None:
    client = make_client(stub_session)
    store = mapping_store({})

    request = client.create_authorization_request(store, return_to="/dashboard")
    query = params_of(request.url)

    assert request.url.startswith(DISCOVERY["authorization_endpoint"])
    assert query["client_id"] == CLIENT_ID
    assert query["redirect_uri"] == REDIRECT_URI
    assert query["response_type"] == "code"
    assert query["scope"] == "openid profile email"
    assert query["code_challenge_method"] == "S256"
    assert query["state"] == request.state
    assert query["nonce"] == request.nonce
    # The verifier is the one thing that must NOT be in the URL.
    assert "code_verifier" not in query
    assert request.transaction.code_verifier not in request.url
    assert request.transaction.return_to == "/dashboard"


def test_return_to_is_a_path_of_this_app_whatever_the_login_was_started_with(stub_session: StubSession) -> None:
    client = make_client(stub_session)

    def comes_back(return_to: str | None) -> str | None:
        request = client.create_authorization_request(mapping_store({}), return_to=return_to)
        return request.transaction.return_to

    for path in HERE:
        assert comes_back(path) == path
    for other in ELSEWHERE:
        assert comes_back(other) == "/", repr(other)
    # The app's own origin is its path.
    assert comes_back("https://demo.example.test/settings?tab=2") == "/settings?tab=2"
    assert comes_back(None) is None


def test_safe_return_to_knows_a_path_of_the_app_from_everything_else() -> None:
    for path in HERE:
        assert safe_return_to(path) == path
    for other in [*ELSEWHERE, None, 1, ["/x"], "https://demo.example.test/x"]:
        assert safe_return_to(other) == "/", repr(other)


def test_code_challenge_is_the_sha256_of_the_verifier(stub_session: StubSession) -> None:
    request = make_client(stub_session).create_authorization_request(mapping_store({}))
    expected = (
        base64.urlsafe_b64encode(hashlib.sha256(request.transaction.code_verifier.encode("ascii")).digest())
        .rstrip(b"=")
        .decode()
    )
    assert params_of(request.url)["code_challenge"] == expected


def test_verifier_length_is_within_rfc7636(stub_session: StubSession) -> None:
    request = make_client(stub_session).create_authorization_request(mapping_store({}))
    assert 43 <= len(request.transaction.code_verifier) <= 128


def test_every_login_gets_fresh_secrets(stub_session: StubSession) -> None:
    client = make_client(stub_session)
    store = mapping_store({})
    first = client.create_authorization_request(store)
    second = client.create_authorization_request(store)
    assert first.state != second.state
    assert first.nonce != second.nonce
    assert first.transaction.code_verifier != second.transaction.code_verifier


def test_optional_parameters_reach_the_url(stub_session: StubSession) -> None:
    request = make_client(stub_session).create_authorization_request(
        mapping_store({}),
        prompt="login",
        login_hint="ada@example.test",
        ui_locales="de",
        max_age=300,
        extra_params={"kc_idp_hint": "google"},
    )
    query = params_of(request.url)
    assert query["prompt"] == "login"
    assert query["login_hint"] == "ada@example.test"
    assert query["ui_locales"] == "de"
    assert query["max_age"] == "300"
    assert query["kc_idp_hint"] == "google"


def test_realm_without_s256_is_refused(stub_session: StubSession) -> None:
    stub_session.discovery = {**DISCOVERY, "code_challenge_methods_supported": ["plain"]}
    with pytest.raises(OidcError) as excinfo:
        make_client(stub_session).create_authorization_request(mapping_store({}))
    assert excinfo.value.code == "discovery_failed"


def test_discovery_issuer_must_match_the_configured_issuer(stub_session: StubSession) -> None:
    stub_session.discovery = {**DISCOVERY, "issuer": "https://auth.example.test/realms/somewhere-else"}
    with pytest.raises(OidcError) as excinfo:
        make_client(stub_session).metadata()
    assert excinfo.value.code == "issuer_mismatch"


def test_discovery_is_fetched_from_discovery_url_but_iss_stays_public(stub_session: StubSession) -> None:
    """The issuer split: fetch internally, advertise publicly."""
    internal = "http://keycloak:8080/realms/saas-stack/.well-known/openid-configuration"
    client = make_client(stub_session, discovery_url=internal)
    client.metadata()
    assert stub_session.gets == [internal]
    assert client.issuer == ISSUER


def test_discovery_url_takes_a_realm_base_or_a_full_well_known_url(stub_session: StubSession) -> None:
    """The Go and .NET SDKs accept both spellings; so does this one."""
    base = "http://keycloak:8080/realms/saas-stack"
    make_client(stub_session, discovery_url=base).metadata()
    make_client(stub_session, discovery_url=base + "/.well-known/openid-configuration").metadata()
    assert stub_session.gets == [
        base + "/.well-known/openid-configuration",
        base + "/.well-known/openid-configuration",
    ]


def test_discovery_is_cached(stub_session: StubSession) -> None:
    client = make_client(stub_session)
    client.metadata()
    client.metadata()
    assert len(stub_session.gets) == 1


def test_discovery_must_carry_the_endpoints(stub_session: StubSession) -> None:
    stub_session.discovery = {"issuer": ISSUER, "authorization_endpoint": "x"}
    with pytest.raises(OidcError) as excinfo:
        make_client(stub_session).metadata()
    assert excinfo.value.code == "discovery_failed"


def test_logout_url_always_names_the_client(stub_session: StubSession) -> None:
    url = make_client(stub_session).logout_url(
        post_logout_redirect_uri="https://demo.example.test/", id_token_hint="the-id-token"
    )
    query = params_of(url)
    assert url.startswith(DISCOVERY["end_session_endpoint"])
    assert query["client_id"] == CLIENT_ID
    assert query["id_token_hint"] == "the-id-token"
    assert query["post_logout_redirect_uri"] == "https://demo.example.test/"


@pytest.mark.parametrize(
    ("config", "expected"),
    [
        (
            {"discovery_url": "http://auth-gateway:3000/api/v1/myapp/.well-known/openid-configuration"},
            "http://auth-gateway:3000/api/v1/myapp/protocol/openid-connect/token",
        ),
        (
            {"discovery_url": "http://auth-gateway:3000/api/v1/myapp/"},
            "http://auth-gateway:3000/api/v1/myapp/protocol/openid-connect/token",
        ),
        (
            {"discovery_url": "http://auth-gateway:3000/api/v1/myapp", "token_endpoint": "https://t.test/x"},
            "https://t.test/x",
        ),
        ({"discovery_url": "http://keycloak:8080/realms/saas-stack"}, None),
        ({}, None),
    ],
)
def test_a_client_that_asks_the_gateway_for_its_addresses_sends_the_code_there_too(
    stub_session: StubSession, config: dict[str, str], expected: str | None
) -> None:
    """That is where the app's rules for a sign-in are checked."""
    client = make_client(stub_session, **config)
    assert client._token_endpoint() == (expected or client.metadata()["token_endpoint"])
