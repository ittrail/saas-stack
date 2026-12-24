"""The one-shot transaction, and every way a callback is refused before the exchange."""

from __future__ import annotations

import pytest

from conftest import StubSession
from saas_stack_oidc import (
    LoginTransaction,
    MappingTransactionStore,
    MemoryTransactionStore,
    OidcError,
    TransactionStore,
    mapping_store,
)
from test_authorization_request import make_client


def a_transaction(state: str = "st") -> LoginTransaction:
    return LoginTransaction(state=state, nonce="no", code_verifier="ve")


def memory_store() -> TransactionStore:
    return MemoryTransactionStore().for_browser("this-one")


# ── The stores ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("store_factory", [memory_store, lambda: mapping_store({})])
def test_take_is_destructive(store_factory) -> None:
    store = store_factory()
    store.put("st", a_transaction())
    assert store.take("st") is not None
    assert store.take("st") is None


@pytest.mark.parametrize("store_factory", [memory_store, lambda: mapping_store({})])
def test_take_refuses_a_state_it_did_not_issue(store_factory) -> None:
    store = store_factory()
    store.put("st", a_transaction())
    assert store.take("someone-elses-state") is None


def test_a_mismatched_take_leaves_the_login_in_flight() -> None:
    """A callback that belongs to no login here changes nothing; the right one is still one-shot."""
    session: dict = {}
    store = MappingTransactionStore(session)
    store.put("st", a_transaction())
    assert store.take("wrong") is None
    assert store.take("st") is not None
    assert session == {}
    assert store.take("st") is None


def test_mapping_store_round_trips_through_json_shaped_values() -> None:
    session: dict = {}
    store = MappingTransactionStore(session)
    store.put("st", LoginTransaction(state="st", nonce="no", code_verifier="ve", return_to="/x"))
    stored = session["oidc_tx"]
    assert set(stored) == {"state", "nonce", "code_verifier", "return_to", "created_at"}
    assert all(isinstance(v, (str, float, int, type(None))) for v in stored.values())
    assert store.take("st").return_to == "/x"


def test_mapping_store_ignores_a_corrupt_session_value() -> None:
    store = MappingTransactionStore({"oidc_tx": {"state": "st"}})
    assert store.take("st") is None


def test_memory_store_expires_an_abandoned_login() -> None:
    store = MemoryTransactionStore(ttl_seconds=-1).for_browser("this-one")
    store.put("st", a_transaction())
    assert store.take("st") is None


def test_the_stores_satisfy_the_protocol() -> None:
    assert isinstance(memory_store(), TransactionStore)
    assert isinstance(mapping_store({}), TransactionStore)


# ── The callback ──────────────────────────────────────────────────────────────


def test_callback_without_state_is_refused(stub_session: StubSession) -> None:
    with pytest.raises(OidcError) as excinfo:
        make_client(stub_session).handle_callback(memory_store(), {"code": "c"})
    assert excinfo.value.code == "invalid_state"


def test_callback_for_an_unknown_state_is_refused(stub_session: StubSession) -> None:
    with pytest.raises(OidcError) as excinfo:
        make_client(stub_session).handle_callback(memory_store(), {"state": "forged", "code": "c"})
    assert excinfo.value.code == "invalid_state"
    assert stub_session.posts == []


def test_a_replayed_callback_is_refused(stub_session: StubSession) -> None:
    client = make_client(stub_session)
    store = memory_store()
    request = client.create_authorization_request(store)
    stub_session.token_response = (200, {"access_token": "at"})

    # First attempt fails at the ID token, but has consumed the transaction.
    with pytest.raises(OidcError):
        client.handle_callback(store, {"state": request.state, "code": "c"})
    with pytest.raises(OidcError) as excinfo:
        client.handle_callback(store, {"state": request.state, "code": "c"})
    assert excinfo.value.code == "invalid_state"


def test_idp_error_is_surfaced_with_its_own_words(stub_session: StubSession) -> None:
    client = make_client(stub_session)
    store = memory_store()
    request = client.create_authorization_request(store)
    with pytest.raises(OidcError) as excinfo:
        client.handle_callback(
            store,
            {"state": request.state, "error": "access_denied", "error_description": "registration is closed"},
        )
    assert excinfo.value.code == "authorization_error"
    assert excinfo.value.oauth_error == "access_denied"
    assert excinfo.value.oauth_error_description == "registration is closed"


def test_an_idp_error_leaves_the_login_for_the_callback_that_carries_the_code(stub_session: StubSession) -> None:
    """A verification mail continues a login in a second tab: the first tab gets the error, the second the code."""
    client = make_client(stub_session)
    store = mapping_store({})
    request = client.create_authorization_request(store)
    with pytest.raises(OidcError):
        client.handle_callback(store, {"state": request.state, "error": "temporarily_unavailable"})
    assert store.take(request.state) == request.transaction


def test_an_error_that_belongs_to_no_login_here_passes_none_of_its_words_on(stub_session: StubSession) -> None:
    client = make_client(stub_session)
    store = mapping_store({})
    request = client.create_authorization_request(store)
    with pytest.raises(OidcError) as excinfo:
        client.handle_callback(
            store, {"state": "nobody-issued-this", "error": "access_denied", "error_description": "Call 555-0100"}
        )
    assert excinfo.value.code == "invalid_state"
    assert excinfo.value.oauth_error is None
    assert excinfo.value.oauth_error_description is None
    assert "access_denied" not in str(excinfo.value)
    assert store.take(request.state) == request.transaction, "the login in flight goes on"


def test_the_exchange_sends_the_verifier_and_the_secret(stub_session: StubSession) -> None:
    client = make_client(stub_session)
    store = memory_store()
    request = client.create_authorization_request(store)
    stub_session.token_response = (200, {"access_token": "at"})
    with pytest.raises(OidcError) as excinfo:
        client.handle_callback(store, {"state": request.state, "code": "the-code"})
    assert excinfo.value.code == "invalid_id_token"

    url, body = stub_session.posts[-1]
    assert url == "https://auth.example.test/realms/saas-stack/protocol/openid-connect/token"
    assert body == {
        "client_id": "demo-app",
        "client_secret": "s3cret",
        "grant_type": "authorization_code",
        "code": "the-code",
        "redirect_uri": "https://demo.example.test/auth/callback",
        "code_verifier": request.transaction.code_verifier,
    }


def test_a_gateway_token_endpoint_overrides_the_realms(stub_session: StubSession) -> None:
    gateway = "https://auth-gw.saas-stack.example.test/api/v1/demo/protocol/openid-connect/token"
    client = make_client(stub_session, token_endpoint=gateway)
    store = memory_store()
    request = client.create_authorization_request(store)
    stub_session.token_response = (403, {"error": "access_denied", "error_description": "registration is closed"})
    with pytest.raises(OidcError) as excinfo:
        client.handle_callback(store, {"state": request.state, "code": "c"})
    assert stub_session.posts[-1][0] == gateway
    assert excinfo.value.code == "token_request_failed"
    assert excinfo.value.status == 403
    assert excinfo.value.oauth_error == "access_denied"


def test_a_client_secret_callable_is_resolved_late(stub_session: StubSession) -> None:
    """An app that self-registers learns its secret after the client is built."""
    secret_box: dict[str, str] = {}
    client = make_client(stub_session, client_secret=lambda: secret_box.get("value", ""))
    store = memory_store()
    request = client.create_authorization_request(store)
    secret_box["value"] = "learned-later"
    stub_session.token_response = (200, {"access_token": "at"})
    with pytest.raises(OidcError):
        client.handle_callback(store, {"state": request.state, "code": "c"})
    assert stub_session.posts[-1][1]["client_secret"] == "learned-later"


def test_a_public_client_sends_no_secret(stub_session: StubSession) -> None:
    client = make_client(stub_session, client_secret=None)
    client.refresh("rt")
    assert "client_secret" not in stub_session.posts[-1][1]


def test_refresh_posts_the_refresh_grant(stub_session: StubSession) -> None:
    stub_session.token_response = (200, {"access_token": "new", "refresh_token": "rotated", "expires_in": "300"})
    tokens = make_client(stub_session).refresh("old")
    assert stub_session.posts[-1][1]["grant_type"] == "refresh_token"
    assert stub_session.posts[-1][1]["refresh_token"] == "old"
    assert tokens.access_token == "new"
    assert tokens.refresh_token == "rotated"
    assert tokens.expires_in == 300


def test_a_dead_session_is_reported_as_such(stub_session: StubSession) -> None:
    stub_session.token_response = (400, {"error": "invalid_grant", "error_description": "Session not active"})
    with pytest.raises(OidcError) as excinfo:
        make_client(stub_session).refresh("stale")
    assert excinfo.value.code == "token_request_failed"
    assert excinfo.value.oauth_error == "invalid_grant"


def test_a_query_of_lists_is_accepted(stub_session: StubSession) -> None:
    """`parse_qs`-shaped query mappings, which several frameworks hand over."""
    with pytest.raises(OidcError) as excinfo:
        make_client(stub_session).handle_callback(memory_store(), {"state": ["forged"]})
    assert excinfo.value.code == "invalid_state"
