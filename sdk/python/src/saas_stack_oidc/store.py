"""Where the login transaction lives between the redirect and the callback.

Kept to two methods on purpose, behind a :class:`typing.Protocol`, so this SDK
imposes no web framework and no session library. A Flask app passes
``mapping_store(flask.session)``; a Django app passes ``mapping_store(request.session)``;
an app with no session at all passes a :class:`CookieTransactionStore`.

A store holds the logins of ONE browser, the one whose request is being answered.
The callback is a link that anybody can be sent, so a login that could be finished
in another browser would sign its visitor in to somebody else's account. A store of
your own over Redis or a table needs a key for the browser as well, from a cookie,
never the ``state`` alone.

``take`` MUST be destructive. A transaction that can be read twice is a
transaction that can be replayed.
"""

from __future__ import annotations

import base64
import hmac
import json
import re
import threading
import time
from collections.abc import Mapping, MutableMapping
from dataclasses import replace
from typing import Any, Protocol, runtime_checkable

from .types import LoginTransaction

DEFAULT_TTL_SECONDS = 10 * 60


@runtime_checkable
class TransactionStore(Protocol):
    """The two methods the client needs from wherever you keep a login."""

    def put(self, state: str, transaction: LoginTransaction) -> None: ...

    def take(self, state: str) -> LoginTransaction | None: ...


class MappingTransactionStore:
    """Keep the login transaction on a mapping the app already has.

    In practice that is the framework's session: ``flask.session``,
    ``request.session``, or any ``MutableMapping``. The transaction is stored as
    a plain dict so a cookie-backed session (which can only hold JSON) works
    unchanged.

    Only one login can be in flight per session at a time, which is what a
    browser actually does. ``take`` refuses a transaction whose state does not
    match, so a callback carrying someone else's ``state`` finds nothing.
    """

    def __init__(self, container: MutableMapping[str, Any], key: str = "oidc_tx") -> None:
        self._container = container
        self._key = key

    def put(self, state: str, transaction: LoginTransaction) -> None:
        del state  # a mapping store holds one login; `state` is inside the value
        self._container[self._key] = transaction.as_dict()

    def take(self, state: str) -> LoginTransaction | None:
        raw = self._container.get(self._key)
        if not isinstance(raw, dict):
            return None
        try:
            transaction = LoginTransaction.from_dict(raw)
        except (KeyError, TypeError, ValueError):
            return None
        if transaction.state != state:
            return None
        # One-shot: gone the moment it is asked for.
        self._container.pop(self._key, None)
        return transaction


def mapping_store(container: MutableMapping[str, Any], key: str = "oidc_tx") -> MappingTransactionStore:
    """Shorthand for :class:`MappingTransactionStore`, mirroring Node's ``objectStore``."""
    return MappingTransactionStore(container, key)


#: How many logins one browser may have in flight in cookies; each request carries them all.
_MAX_COOKIES = 3
#: The longest login cookie. Three of them stay well below what a server takes as headers.
_MAX_COOKIE_LENGTH = 2048
#: What the client mints as ``state``. Anything else never gets near a header.
_STATE = re.compile(r"[A-Za-z0-9]{32}")


class CookieTransactionStore:
    """Keep a login in the browser that began it, for an app with no session.

    One cookie per login, signed, ``HttpOnly``, ``Secure``, ``SameSite=Lax``, gone
    after the callback or after ten minutes, and with the ``__Host-`` prefix, so
    that no other host of the domain can set one. A callback that is opened in
    another browser finds nothing. It needs no memory and works across replicas.

    Make one for each request, at the login and at the callback, and put its
    :attr:`cookies` on the response, whether the call succeeded or not. They are
    the arguments of ``set_cookie`` in Flask, Django and Starlette::

        store = CookieTransactionStore(SECRET, request.cookies)
        response = redirect(oidc.create_authorization_request(store).url)
        for cookie in store.cookies:
            response.set_cookie(**cookie)

    ``secret`` is at least 32 random characters, the same on every replica and
    across restarts. The app's session secret will do: the key is derived from it
    for this purpose alone. ``secure=False`` is for an app reached over plain http
    in development, where a browser drops a ``Secure`` cookie.

    The cookie is signed, not encrypted: it holds nothing the browser's owner may
    not see. A person who keeps a copy of the cookie can send it again; the realm
    takes each code once.
    """

    def __init__(self, secret: str, cookies: Mapping[str, str], secure: bool = True) -> None:
        if not isinstance(secret, str) or len(secret) < 32:
            raise ValueError("the secret of a CookieTransactionStore must be at least 32 characters")
        self._key = hmac.digest(secret.encode(), b"saas-stack login cookie", "sha256")
        self._secure = secure
        self._prefix = "__Host-oidc_login_" if secure else "oidc_login_"
        self._jar = {name: value for name, value in cookies.items() if name.startswith(self._prefix)}
        self._written: dict[str, dict[str, Any]] = {}

    @property
    def cookies(self) -> list[dict[str, Any]]:
        """What to put on the response: ``response.set_cookie(**cookie)`` for each."""
        return list(self._written.values())

    def put(self, state: str, transaction: LoginTransaction) -> None:
        if not _STATE.fullmatch(state):
            raise ValueError("not a `state` of this package")
        name = self._name(state)
        others = [(login.created_at, other) for other, value in self._jar.items() if (login := self._open(value))]
        others = sorted((entry for entry in others if entry[1] != name), reverse=True)
        for _, other in others[_MAX_COOKIES - 1 :]:
            self._write(other, "", 0)

        value = self._seal(transaction)
        if len(value) > _MAX_COOKIE_LENGTH:
            # The person signs in all the same, and lands on the start page.
            value = self._seal(replace(transaction, return_to=None))
        self._write(name, value, max(1, int(transaction.created_at + DEFAULT_TTL_SECONDS - time.time())))

    def take(self, state: str) -> LoginTransaction | None:
        if not _STATE.fullmatch(state):
            return None
        name = self._name(state)
        transaction = self._open(self._jar.get(name, ""))
        if transaction is None or transaction.state != state:
            return None
        self._write(name, "", 0)
        return transaction

    def _name(self, state: str) -> str:
        return self._prefix + state[:22]

    def _write(self, name: str, value: str, max_age: int) -> None:
        if max_age:
            self._jar[name] = value
        else:
            self._jar.pop(name, None)
        self._written[name] = {
            "key": name,
            "value": value,
            "max_age": max_age,
            "path": "/",
            "secure": self._secure,
            "httponly": True,
            "samesite": "Lax",
        }

    def _seal(self, transaction: LoginTransaction) -> str:
        payload = _b64encode(json.dumps(transaction.as_dict()).encode())
        return f"{payload}.{self._sign(payload)}"

    def _open(self, cookie: str) -> LoginTransaction | None:
        payload, _, mac = cookie.partition(".")
        if not hmac.compare_digest(mac.encode(), self._sign(payload).encode()):
            return None
        transaction = LoginTransaction.from_dict(json.loads(base64.urlsafe_b64decode(payload + "==")))
        return transaction if time.time() - transaction.created_at <= DEFAULT_TTL_SECONDS else None

    def _sign(self, payload: str) -> str:
        return _b64encode(hmac.digest(self._key, payload.encode(), "sha256"))


def _b64encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


class MemoryTransactionStore:
    """Logins in this process's memory, for tests and for an app of one instance.

    A login started on one replica cannot be completed on another.

    It is no :class:`TransactionStore` itself, because a login belongs to the
    browser that began it: :meth:`for_browser` gives the store of one browser. An
    app with no session at all uses :class:`CookieTransactionStore` instead.
    """

    def __init__(self, ttl_seconds: float = DEFAULT_TTL_SECONDS) -> None:
        self._ttl = ttl_seconds
        self._entries: dict[tuple[str, str], LoginTransaction] = {}
        self._lock = threading.Lock()

    def for_browser(self, browser_id: str) -> TransactionStore:
        """The logins of one browser.

        ``browser_id`` is what tells this browser from every other one: the id of
        its session, or a random value in a cookie of its own. Never something a
        link can carry.
        """
        if not isinstance(browser_id, str) or not browser_id:
            raise ValueError("MemoryTransactionStore.for_browser needs the id of the browser's session")
        return _LoginsOfOneBrowser(self, browser_id)

    def _put(self, key: tuple[str, str], transaction: LoginTransaction) -> None:
        cutoff = time.time() - self._ttl
        with self._lock:
            for old, abandoned in list(self._entries.items()):
                if abandoned.created_at < cutoff:
                    del self._entries[old]
            self._entries[key] = transaction

    def _take(self, key: tuple[str, str]) -> LoginTransaction | None:
        with self._lock:
            transaction = self._entries.pop(key, None)
        if transaction is None or time.time() - transaction.created_at > self._ttl:
            return None
        return transaction


class _LoginsOfOneBrowser:
    def __init__(self, store: MemoryTransactionStore, browser_id: str) -> None:
        self._store = store
        self._browser_id = browser_id

    def put(self, state: str, transaction: LoginTransaction) -> None:
        self._store._put((self._browser_id, state), transaction)

    def take(self, state: str) -> LoginTransaction | None:
        return self._store._take((self._browser_id, state))
