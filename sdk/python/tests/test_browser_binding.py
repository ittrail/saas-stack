"""A login belongs to the browser that began it.

The callback is a link, and a link can be opened by somebody else. If it finished
there, that person would be working in the account of the one who began the login.
So every store holds the logins of one browser.
"""

from __future__ import annotations

import base64
import json
import time

import pytest

from conftest import StubSession
from saas_stack_oidc import (
    CookieTransactionStore,
    LoginTransaction,
    MemoryTransactionStore,
    OidcError,
    TransactionStore,
)
from test_authorization_request import make_client

SECRET = "a-made-up-secret-of-32-characters"


class Browser:
    """Keeps what ``Set-Cookie`` says, and hands out a store for each request it makes."""

    def __init__(self, **options) -> None:
        self.options = {"secret": SECRET, **options}
        self.jar: dict[str, str] = {}
        self.answers: list[dict] = []

    def apply(self, store: CookieTransactionStore) -> None:
        for cookie in store.cookies:
            self.answers.append(cookie)
            if cookie["max_age"]:
                self.jar[cookie["key"]] = cookie["value"]
            else:
                self.jar.pop(cookie["key"], None)

    def store(self) -> CookieTransactionStore:
        return CookieTransactionStore(cookies={"theme": "dark", **self.jar}, **self.options)

    def put(self, login: LoginTransaction) -> None:
        store = self.store()
        store.put(login.state, login)
        self.apply(store)

    def take(self, state: str) -> LoginTransaction | None:
        store = self.store()
        login = store.take(state)
        self.apply(store)
        return login


def a_login(letter: str = "a", **over) -> LoginTransaction:
    """Its state is one as this package mints them: 32 letters and digits."""
    return LoginTransaction(state=letter * 32, nonce="n1", code_verifier="v1", **over)


def refusal(client, store: TransactionStore, state: str) -> str:
    with pytest.raises(OidcError) as excinfo:
        client.handle_callback(store, {"state": state, "code": "the-code"})
    return excinfo.value.code


def test_with_a_cookie_the_callback_finds_nothing_in_another_browser(stub_session: StubSession) -> None:
    client, mine, other = make_client(stub_session), Browser(), Browser()
    other.put(a_login("o"))
    begun = mine.store()
    request = client.create_authorization_request(begun, return_to="/invoices")
    mine.apply(begun)

    assert refusal(client, other.store(), request.state) == "invalid_state"
    assert stub_session.posts == [], "the code is not even redeemed"
    # Where it began, the code is redeemed (the stub's answer has no ID token), once.
    stub_session.token_response = (200, {"access_token": "at"})
    finished = mine.store()
    assert refusal(client, finished, request.state) == "invalid_id_token"
    mine.apply(finished)
    assert mine.jar == {}, "nothing of the login is left"
    assert refusal(client, mine.store(), request.state) == "invalid_state"
    assert len(stub_session.posts) == 1


def test_with_the_memory_store_the_callback_finds_nothing_in_another_browser(stub_session: StubSession) -> None:
    client, logins = make_client(stub_session), MemoryTransactionStore()
    request = client.create_authorization_request(logins.for_browser("session-1"))
    assert refusal(client, logins.for_browser("session-2"), request.state) == "invalid_state"
    assert stub_session.posts == []
    assert logins.for_browser("session-1").take(request.state) == request.transaction


def test_the_memory_store_holds_no_login_without_knowing_the_browser(stub_session: StubSession) -> None:
    for browser_id in ("", None):
        with pytest.raises(ValueError):
            MemoryTransactionStore().for_browser(browser_id)
    with pytest.raises(TypeError, match="for_browser"):
        make_client(stub_session).create_authorization_request(MemoryTransactionStore())


def test_the_login_cookie_is_for_this_host_only_short_lived_and_out_of_reach_of_scripts() -> None:
    mine = Browser()
    mine.put(a_login())
    cookie = mine.answers[0]
    assert cookie["key"].startswith("__Host-"), "no other host of the domain can set it"
    assert {k: cookie[k] for k in ("path", "secure", "httponly", "samesite")} == {
        "path": "/",
        "secure": True,
        "httponly": True,
        "samesite": "Lax",
    }
    assert 0 < cookie["max_age"] <= 600

    plain = Browser(secure=False)
    plain.put(a_login())
    assert not plain.answers[0]["secure"], "a browser would drop either over plain http"
    assert not plain.answers[0]["key"].startswith("__Host-")


def test_a_login_cookie_that_this_app_did_not_write_is_no_login() -> None:
    mine = Browser()
    mine.put(a_login())
    [(name, value)] = mine.jar.items()
    payload, mac = value.split(".")
    forged = base64.urlsafe_b64encode(json.dumps(a_login(return_to="/admin").as_dict()).encode()).decode().rstrip("=")

    def taken(cookie: str, secret: str = SECRET, state: str = "a" * 32) -> LoginTransaction | None:
        return CookieTransactionStore(secret, {name: cookie}).take(state)

    for cookie in (
        f"{forged}.{mac}",
        payload,
        f"{payload}.",
        f"{payload}.{mac}x",
        f".{mac}",
        "",
        ".",
        "x",
        "\u00e4.\u00e4",
    ):
        assert taken(cookie) is None, cookie
    assert taken(value, secret="another-secret-of-more-than-32-chars") is None
    # The same cookie name, for a state that only begins alike.
    assert taken(value, state="a" * 31 + "b") is None
    assert taken(value).nonce == "n1"


def test_an_abandoned_login_ends_after_ten_minutes_also_when_the_browser_keeps_the_cookie() -> None:
    for age, found in ((9 * 60, True), (11 * 60, False)):
        mine = Browser()
        mine.put(a_login(created_at=time.time() - age))
        mine.jar[mine.answers[0]["key"]] = mine.answers[0]["value"]
        assert (mine.take("a" * 32) is not None) is found


def test_logins_of_several_tabs_fit_side_by_side_and_stay_small() -> None:
    mine = Browser()
    for age, letter in zip(range(10, 5, -1), "abcde", strict=True):
        mine.put(a_login(letter, created_at=time.time() - age, return_to="/" + "\u00e4" * 2000))
    assert len(mine.jar) == 3, "the newest three"
    assert sum(len(k) + len(v) for k, v in mine.jar.items()) < 8192, "well within what a server takes as headers"
    assert mine.take("a" * 32) is None
    newest = mine.take("e" * 32)
    assert newest is not None
    assert newest.return_to is None, "a path too long for a cookie is left out, the login still works"


def test_a_state_from_the_outside_never_reaches_a_header() -> None:
    mine = Browser()
    for state in ("", "x", "a" * 31 + ";", "a" * 32 + "\r\nSet-Cookie: a=b", "a" * 32 + "\n"):
        assert mine.take(state) is None
    assert mine.answers == []


def test_the_cookie_store_wants_a_real_secret() -> None:
    for secret in ("", "changeme", None):
        with pytest.raises(ValueError, match="32 characters"):
            CookieTransactionStore(secret, {})
