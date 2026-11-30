"""The helpers: the stack's own claims, and the two links an app owes its users."""

from __future__ import annotations

import base64
import json
import time
from urllib.parse import parse_qs, urlparse

import pytest

from saas_stack_oidc import (
    account_url,
    app_access,
    cancel_url,
    client_roles,
    decode_jwt_payload,
    delete_account_url,
    has_app_access,
    is_expiring,
    plan_url,
    read_user,
    realm_roles,
)

CLAIMS = {
    "sub": "d3e2-…",
    "email": "ada@example.test",
    "email_verified": True,
    "name": "Ada Lovelace",
    "given_name": "Ada",
    "family_name": "Lovelace",
    "preferred_username": "ada",
    "acr": "1",
    "realm_access": {"roles": ["default-roles-saas-stack", "offline_access", 7]},
    "resource_access": {"demo-app": {"roles": ["editor"]}},
    "app_access_demo": "1",
    "app_access_example": "1",
}


def test_read_user_takes_the_identity_claims_and_nothing_else() -> None:
    user = read_user(CLAIMS)
    assert user.sub == "d3e2-…"
    assert user.email == "ada@example.test"
    assert user.preferred_username == "ada"
    assert set(user.as_dict()) == {
        "sub",
        "email",
        "email_verified",
        "name",
        "given_name",
        "family_name",
        "preferred_username",
    }


def test_app_access_is_sorted_app_ids() -> None:
    assert app_access(CLAIMS) == ["demo", "example"]
    assert app_access({}) == []
    assert app_access(None) == []


def test_app_access_is_presence_not_value() -> None:
    """The gateway writes the string "1"; nothing reads it. "0" and "" still mean access."""
    attributes = {"app_access_demo": "0", "app_access_other": "", "app_access_gone": None}
    assert app_access(attributes) == ["demo", "other"]
    assert has_app_access(attributes, "demo") is True
    assert has_app_access(attributes, "other") is True
    assert has_app_access(attributes, "gone") is False
    assert has_app_access(attributes, "never-heard-of-it") is False
    assert has_app_access(None, "demo") is False


def test_app_access_ignores_a_bare_prefix() -> None:
    assert app_access({"app_access_": "1"}) == []


def test_realm_and_client_roles_are_the_strings_only() -> None:
    assert realm_roles(CLAIMS) == ["default-roles-saas-stack", "offline_access"]
    assert client_roles(CLAIMS, "demo-app") == ["editor"]
    assert client_roles(CLAIMS, "some-other-app") == []
    assert realm_roles({}) == []
    assert realm_roles({"realm_access": "nonsense"}) == []


@pytest.mark.parametrize(
    "exp,expected",
    [(time.time() + 3600, False), (time.time() + 10, True), (time.time() - 10, True)],
)
def test_is_expiring(exp: float, expected: bool) -> None:
    assert is_expiring({"exp": exp}, 30) is expected


def test_is_expiring_says_no_when_it_cannot_tell() -> None:
    assert is_expiring(None) is False
    assert is_expiring({}) is False
    assert is_expiring({"exp": "soon"}) is False


def test_decode_jwt_payload_reads_an_unverified_payload() -> None:
    payload = base64.urlsafe_b64encode(json.dumps({"exp": 42}).encode()).rstrip(b"=").decode()
    assert decode_jwt_payload(f"aGVhZGVy.{payload}.c2ln") == {"exp": 42}


NOT_A_PAYLOAD = "a." + base64.urlsafe_b64encode(b"[1]").decode()


@pytest.mark.parametrize("token", [None, "", "not-a-jwt", "a.!!!.c", NOT_A_PAYLOAD])
def test_decode_jwt_payload_returns_none_rather_than_raising(token: str | None) -> None:
    assert decode_jwt_payload(token) is None


# ── URLs ──────────────────────────────────────────────────────────────────────

ISSUER = "https://auth.example.test/realms/saas-stack"


def test_account_url_without_options() -> None:
    assert account_url(ISSUER) == f"{ISSUER}/account/"
    assert account_url(ISSUER + "/") == f"{ISSUER}/account/"


def test_account_url_carries_the_referrer_pair_and_locale() -> None:
    url = account_url(ISSUER, referrer="demo-app", referrer_uri="https://demo.example.test/", locale="de")
    assert url.startswith(f"{ISSUER}/account/?")
    assert parse_qs(urlparse(url).query) == {
        "referrer": ["demo-app"],
        "referrer_uri": ["https://demo.example.test/"],
        "kc_locale": ["de"],
    }


def test_plan_url() -> None:
    assert plan_url("https://auth.example.test", "demo") == "https://auth.example.test/apps/demo/plan"
    assert plan_url("https://auth.example.test/", "demo") == "https://auth.example.test/apps/demo/plan"
    assert plan_url("https://auth.example.test", "demo", locale="de").endswith("/apps/demo/plan?locale=de")


def test_plan_url_escapes_the_app_id() -> None:
    assert plan_url("https://auth.example.test", "a/b?c") == "https://auth.example.test/apps/a%2Fb%3Fc/plan"


def test_the_cancellation_page_and_the_account_deletion_are_links_too() -> None:
    assert cancel_url("https://auth.example.test/", "demo") == "https://auth.example.test/apps/demo/cancel"
    assert (
        cancel_url("https://auth.example.test", "a b", lang="de")
        == "https://auth.example.test/apps/a%20b/cancel?lang=de"
    )
    assert delete_account_url("https://auth.example.test/") == "https://auth.example.test/account/delete"
    assert (
        delete_account_url("https://auth.example.test", app_id="demo", lang="fr")
        == "https://auth.example.test/account/delete?app=demo&lang=fr"
    )
    assert (
        delete_account_url("https://auth.example.test", lang="es")
        == "https://auth.example.test/account/delete?lang=es"
    )


def test_client_account_url_defaults_the_referrer_to_the_client_id() -> None:
    from conftest import StubSession
    from test_authorization_request import make_client

    url = make_client(StubSession()).account_url(referrer_uri="https://demo.example.test/")
    assert parse_qs(urlparse(url).query)["referrer"] == ["demo-app"]
