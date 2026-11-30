"""Where the login transaction lives between the redirect and the callback.

Kept to two methods on purpose, behind a :class:`typing.Protocol`, so this SDK
imposes no web framework and no session library. A Flask app passes
``mapping_store(flask.session)``; a Django app passes ``mapping_store(request.session)``;
an app with no session at all passes :class:`MemoryTransactionStore` or its own
two methods.

``take`` MUST be destructive. A transaction that can be read twice is a
transaction that can be replayed.
"""

from __future__ import annotations

import threading
import time
from collections.abc import MutableMapping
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
        # One-shot: gone whether or not it matched, so a replayed callback finds
        # an empty slot even if the first attempt failed.
        raw = self._container.pop(self._key, None)
        if not isinstance(raw, dict):
            return None
        try:
            transaction = LoginTransaction.from_dict(raw)
        except (KeyError, TypeError, ValueError):
            return None
        if transaction.state != state:
            return None
        return transaction


def mapping_store(container: MutableMapping[str, Any], key: str = "oidc_tx") -> MappingTransactionStore:
    """Shorthand for :class:`MappingTransactionStore`, mirroring Node's ``objectStore``."""
    return MappingTransactionStore(container, key)


class MemoryTransactionStore:
    """A process-local store, for tests and for single-instance apps with no session.

    Not for a multi-replica deployment: a login started on one replica cannot be
    completed on another.
    """

    def __init__(self, ttl_seconds: float = DEFAULT_TTL_SECONDS) -> None:
        self._ttl = ttl_seconds
        self._entries: dict[str, LoginTransaction] = {}
        self._lock = threading.Lock()

    def put(self, state: str, transaction: LoginTransaction) -> None:
        with self._lock:
            self._sweep()
            self._entries[state] = transaction

    def take(self, state: str) -> LoginTransaction | None:
        with self._lock:
            transaction = self._entries.pop(state, None)
        if transaction is None:
            return None
        if time.time() - transaction.created_at > self._ttl:
            return None
        return transaction

    def _sweep(self) -> None:
        cutoff = time.time() - self._ttl
        for state, transaction in list(self._entries.items()):
            if transaction.created_at < cutoff:
                del self._entries[state]
