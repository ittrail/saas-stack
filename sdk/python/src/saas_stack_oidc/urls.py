"""The stack-hosted surfaces an app links to instead of building.

None is authentication, but they are the reason an app can stop at
authentication: once a user is signed in, "manage my account", "manage my
plan", "cancel my contract" and "delete my account" are links, not screens.
"""

from __future__ import annotations

import re
from urllib.parse import quote, urlencode

#: Longer than any page's own address; the path travels in a session or a cookie.
_MAX_RETURN_TO = 2048
_OWN_PATH = re.compile(r"/(?!/|%2f|%5c)[^\\\x00-\x1f\x7f-\x9f]*", re.IGNORECASE)


def safe_return_to(return_to: object, app_origin: str | None = None) -> str:
    """Where to go after a sign-in: a path on the app's own origin, or ``/``.

    A login is started by a link that anybody can write, so the path is read the
    way a browser reads it: a browser takes ``\\`` for ``/``, drops tabs and line
    breaks, and goes to another site for ``//host``. An encoded slash at the start
    is refused as well, because a proxy may decode it.

    :meth:`~saas_stack_oidc.client.OidcClient.create_authorization_request`
    applies this to ``return_to``. An app that keeps the path somewhere else
    applies it itself. An absolute address on ``app_origin`` is taken for its path.
    """
    if not isinstance(return_to, str):
        return "/"
    path = return_to.removeprefix(app_origin) if app_origin and return_to.startswith(f"{app_origin}/") else return_to
    return path if len(path) <= _MAX_RETURN_TO and _OWN_PATH.fullmatch(path) else "/"


def account_url(
    issuer: str,
    *,
    referrer: str | None = None,
    referrer_uri: str | None = None,
    locale: str | None = None,
) -> str:
    """Keycloak's Account Console for a realm.

    Password, sessions and devices, second factors, linked identity providers,
    personal data, data export and account deletion. No app builds any of it.

    :param issuer: the realm issuer, ``https://auth.<domain>/realms/<realm>``.
    :param referrer: the client id of the app sending the user. Keycloak's own
        convention: the Account Console renders a "Back to <app>" link from it,
        and the stack's ``saas-stack`` account theme reads it to brand the page for
        that app (``GET /branding/<clientId>``).
    :param referrer_uri: where "Back to <app>" goes. Keycloak **drops** this
        unless it matches one of that client's registered redirect URIs — a
        silently missing back-link is almost always a redirect URI that does not
        cover it.
    :param locale: e.g. ``de``. Left off, the console follows the user's own
        preference.
    """
    base = f"{issuer.rstrip('/')}/account/"
    params: list[tuple[str, str]] = []
    if referrer:
        params.append(("referrer", referrer))
    if referrer_uri:
        params.append(("referrer_uri", referrer_uri))
    if locale:
        params.append(("kc_locale", locale))
    return f"{base}?{urlencode(params)}" if params else base


def plan_url(portal_base_url: str, app_id: str, *, locale: str | None = None) -> str:
    """The stack's hosted manage-my-plan page for one app.

    Current plan, the plans it could move to, the change, the cancel, invoices
    and credit balance.

    :param portal_base_url: the stack portal's public origin, ``https://auth.<domain>``.
    """
    base = f"{portal_base_url.rstrip('/')}/apps/{quote(app_id, safe='')}/plan"
    return f"{base}?{urlencode([('locale', locale)])}" if locale else base


def cancel_url(portal_base_url: str, app_id: str, *, lang: str | None = None) -> str:
    """The stack's public cancellation page for one app (§ 312k BGB).

    No sign-in, in English, German, French and Spanish. Put it in the app's
    footer as "Verträge hier kündigen" / "Cancel contracts here" — German law
    asks for exactly that label on a button or link that is always reachable.

    :param portal_base_url: the stack portal's public origin, ``https://auth.<domain>``.
    :param lang: ``en``, ``de``, ``fr`` or ``es``; left off, the page negotiates.
    """
    base = f"{portal_base_url.rstrip('/')}/apps/{quote(app_id, safe='')}/cancel"
    return f"{base}?{urlencode([('lang', lang)])}" if lang else base


def delete_account_url(portal_base_url: str, *, app_id: str | None = None, lang: str | None = None) -> str:
    """Straight to deleting the account (App Store rule 5.1.1(v)).

    It is the stack's own deletion page, not Keycloak's ``delete_account``
    action: the stack's deletion is the cross-app erasure — every app the
    person uses is asked to delete first, billing records are erased, then the
    identity — where Keycloak's would delete the sign-in alone and leave the
    data behind. A signed-out visitor signs in first and lands back on it.

    :param portal_base_url: the stack portal's public origin, ``https://auth.<domain>``.
    :param app_id: the app sending the person, which the page names and returns to.
    :param lang: ``en``, ``de``, ``fr`` or ``es``; left off, the page negotiates.
    """
    base = f"{portal_base_url.rstrip('/')}/account/delete"
    params = [(key, value) for key, value in (("app", app_id), ("lang", lang)) if value]
    return f"{base}?{urlencode(params)}" if params else base


__all__ = ["account_url", "cancel_url", "delete_account_url", "plan_url"]
