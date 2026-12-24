"""A whole SaaS-Stack app, in one file.

It self-registers on boot, signs a user in, shows the claims it actually
verified, and links to the two stack-hosted pages it therefore does not build.
That is the entire integration.

    pip install ./sdk/python flask
    PLATFORM_ADMIN_KEY=... python sdk/python/example/app.py

Against the dev stack (`docker_compose_pkg_dev`) the admin key is the only thing
it needs; everything else defaults to `saas.localtest.me:8080` and the key is
read from `docker_compose_pkg_dev/.env` if it is not in the environment.

Then open http://localhost:5001.
"""

from __future__ import annotations

import logging
import os
import re
import secrets
import sys
import threading
import time
from pathlib import Path

from flask import Flask, redirect, render_template_string, request, session

from saas_stack_oidc import (
    AppRegistration,
    Billing,
    OidcClient,
    OidcClientConfig,
    OidcError,
    RegistrationResult,
    Tier,
    account_url,
    app_access,
    decode_jwt_payload,
    has_app_access,
    is_expiring,
    mapping_store,
    plan_url,
    realm_roles,
    register_in_background,
)

logging.basicConfig(level=logging.INFO, format="%(levelname)-5s %(name)s: %(message)s")
log = logging.getLogger("example")

# ── Configuration ────────────────────────────────────────────────────────────

BASE_DOMAIN = os.environ.get("BASE_DOMAIN", "saas.localtest.me")
STACK_PORT = os.environ.get("STACK_PORT", "8080")
REALM = os.environ.get("SHARED_REALM", "saas-stack")


def host(subdomain: str) -> str:
    return f"http://{subdomain}.{BASE_DOMAIN}:{STACK_PORT}"


APP_ID = os.environ.get("EXAMPLE_APP_ID", "python-sdk-example")
APP_PORT = int(os.environ.get("EXAMPLE_PORT", "5001"))
APP_URL = os.environ.get("EXAMPLE_APP_URL", f"http://localhost:{APP_PORT}")

KEYCLOAK_PUBLIC_URL = os.environ.get("KEYCLOAK_PUBLIC_URL", host("auth"))
ISSUER = f"{KEYCLOAK_PUBLIC_URL}/realms/{REALM}"

PLATFORM_URL = os.environ.get("PLATFORM_URL", host("platform.saas-stack"))
# The issuer split: ISSUER is what the browser sees, this is what the process reaches.
# On a laptop the public hostname does; in a container it is `http://auth-gateway:3000`.
AUTH_GATEWAY_URL = os.environ.get("AUTH_GATEWAY_URL", host("auth-gw.saas-stack"))
PORTAL_BASE_URL = os.environ.get("PORTAL_BASE_URL", host("auth"))


def admin_key() -> str | None:
    """The dev stack's `.env` is gitignored and holds the key; an explicit
    environment variable always wins.

    The first boot registers with the operator's PLATFORM_ADMIN_KEY; the
    result carries the app's own api_key (register scope), which every later
    boot uses instead -- set SAAS_STACK_APP_KEY and the master key is not
    looked for at all."""
    if os.environ.get("SAAS_STACK_APP_KEY"):
        return None
    from_env = os.environ.get("PLATFORM_ADMIN_KEY")
    if from_env:
        return from_env
    env_file = Path(__file__).resolve().parents[3] / "docker_compose_pkg_dev" / ".env"
    try:
        for line in env_file.read_text(encoding="utf-8").splitlines():
            match = re.match(r"^\s*PLATFORM_ADMIN_KEY\s*=\s*(.*)$", line)
            if match:
                return match.group(1).strip().strip("\"'")
    except OSError:
        pass
    sys.exit("PLATFORM_ADMIN_KEY is not set (and not in docker_compose_pkg_dev/.env)")


# ── 1. Self-registration ─────────────────────────────────────────────────────
#
# Declared from what this process is actually configured with, so the
# declaration cannot drift from what the app does. Only what this app alone
# knows: identity, the redirect URI the callback route below is really mounted
# at, and a tier catalogue with AMOUNTS.

DECLARATION = AppRegistration(
    app_id=APP_ID,
    display_name="Python SDK Example",
    redirect_uris=[f"{APP_URL}/auth/callback"],
    web_origins=[APP_URL],
    billing=Billing(
        tier_after_registration="free",
        tiers=[
            Tier(key="free", display_name={"en": "Free"}, features=[{"en": "One project"}]),
            Tier(
                key="pro",
                display_name={"en": "Pro", "de": "Pro"},
                monthly_price="19.00",
                annual_price="190.00",
                currency="EUR",
                featured=True,
                features=[{"en": "Unlimited projects"}, {"en": "Priority support"}],
            ),
        ],
    ),
)

#: Filled in by the registration, on a background thread, after this module has
#: finished importing. That is exactly why `client_secret` below is a callable.
CREDENTIALS: dict[str, str] = {}
_registered = threading.Event()


def _learned(result: RegistrationResult) -> None:
    if result.client_id:
        CREDENTIALS["client_id"] = result.client_id
    if result.client_secret:
        CREDENTIALS["client_secret"] = result.client_secret
    if result.api_key:
        # Issued on FIRST registration only. Persist it on the boot that
        # produced it; a later boot legitimately gets none.
        log.info("stack issued this app's API key: %s…", result.api_key[:16])
    _registered.set()


register_in_background(
    PLATFORM_URL, admin_key(), DECLARATION, app_key=os.environ.get("SAAS_STACK_APP_KEY"), on_success=_learned
)

# ── 2. Sign-in ───────────────────────────────────────────────────────────────

oidc = OidcClient(
    OidcClientConfig(
        issuer=ISSUER,
        # The gateway's discovery: its authorization endpoint is the gateway, so
        # every sign-in passes the consent gate.
        discovery_url=f"{AUTH_GATEWAY_URL}/api/v1/{APP_ID}/.well-known/openid-configuration",
        client_id=f"{APP_ID}-app",
        client_secret=lambda: CREDENTIALS.get("client_secret", ""),
        redirect_uri=f"{APP_URL}/auth/callback",
        # Through the gateway, so it enforces per-app registration and stamps
        # `app_access_<app_id>`. It proxies the realm's response, so the ID token
        # still validates against the realm's keys.
        token_endpoint=f"{AUTH_GATEWAY_URL}/api/v1/{APP_ID}/protocol/openid-connect/token",
    )
)

app = Flask(__name__)
app.secret_key = os.environ.get("FLASK_SECRET", secrets.token_hex(32))

# Flask's default session is a 4 KB cookie, and a Keycloak token set is bigger
# than that. So the cookie holds one id and this holds the rest. It is a demo
# store: single process, never expired. A real app uses its framework's
# server-side session — which is also what `mapping_store` is designed for, and
# the LOGIN TRANSACTION below does stay in the cookie, because it is 200 bytes.
SIGNED_IN: dict[str, dict] = {}


def me() -> dict:
    """What is known about the signed-in person, or nothing once the session is over.

    The stack cannot end a session that lives here, so the app asks: with the refresh
    token, whenever the access token has ended. `invalid_grant` is the realm's answer
    for a session that is over, after a sign-out elsewhere, a suspension or a deletion.
    Anything else is no answer, and the session goes on.
    """
    sid = session.get("sid", "")
    state = SIGNED_IN.get(sid)
    if state is None:
        return {}
    over = time.time() - state["signed_in_at"] > 10 * 3600
    payload = decode_jwt_payload(state["access_token"])  # an unverified read of a token this app only carries
    if not over and payload and is_expiring(payload, 30):
        try:
            tokens = oidc.refresh(state["refresh_token"])
            state["access_token"] = tokens.access_token
            state["refresh_token"] = tokens.refresh_token  # Keycloak rotates it
        except OidcError as err:
            over = err.oauth_error == "invalid_grant" or is_expiring(payload, -3600)
    if over:
        SIGNED_IN.pop(sid, None)
        return {}
    return state


@app.get("/")
def index() -> str:
    state = me()
    claims = state.get("claims")
    access = decode_jwt_payload(state.get("access_token")) or {}
    return render_template_string(
        PAGE,
        user=state.get("user"),
        claims=claims or {},
        apps=app_access(claims),
        roles=realm_roles(claims),
        mine=has_app_access(claims, APP_ID),
        expiring=is_expiring(access, 30) if access else None,
        app_id=APP_ID,
        account=account_url(ISSUER, referrer=oidc.client_id, referrer_uri=f"{APP_URL}/auth/callback"),
        plan=plan_url(PORTAL_BASE_URL, APP_ID),
        registered=_registered.is_set(),
    )


@app.get("/auth/login")
def login():
    request_ = oidc.create_authorization_request(mapping_store(session), return_to=request.args.get("returnTo", "/"))
    return redirect(request_.url)


@app.get("/auth/callback")
def callback():
    try:
        result = oidc.handle_callback(mapping_store(session), request.args)
    except OidcError as err:
        log.warning("sign-in failed: %s — %s", err.code, err)
        detail = err.oauth_error_description or str(err)
        status = 400 if err.code in ("invalid_state", "authorization_error") else 500
        return render_template_string(FAILED, code=err.code, detail=detail), status

    # A new id for the person who has just signed in; what was there before goes.
    SIGNED_IN.pop(session.get("sid", ""), None)
    session.clear()
    sid = secrets.token_urlsafe(24)
    session["sid"] = sid
    SIGNED_IN[sid] = {
        "user": result.user.as_dict(),
        "claims": result.claims,
        "access_token": result.tokens.access_token,  # what PayGate wants
        "refresh_token": result.tokens.refresh_token,
        "id_token": result.tokens.id_token,  # the logout hint
        "signed_in_at": time.time(),
    }
    log.info("signed in %s (%s)", result.user.email, result.user.sub)
    return redirect(result.transaction.return_to or "/")  # always a path of this app


@app.get("/auth/logout")
def logout():
    url = oidc.logout_url(post_logout_redirect_uri=APP_URL, id_token_hint=me().get("id_token"))
    # Ours first: an IdP logout that fails must not leave the user signed in here.
    SIGNED_IN.pop(session.get("sid", ""), None)
    session.clear()
    return redirect(url)


PAGE = """
<!doctype html><meta charset=utf-8><title>Python SDK Example</title>
<style>
 body{background:#14110d;color:#e8e2d6;font:15px/1.6 ui-sans-serif,system-ui;margin:0;padding:3rem 1.5rem}
 main{max-width:44rem;margin:0 auto} h1{color:#f0b429;font-size:1.5rem;margin:0 0 .25rem}
 p.sub{color:#98917f;margin:0 0 2rem}
 a{color:#f0b429} dl{display:grid;grid-template-columns:11rem 1fr;gap:.35rem 1rem;margin:0}
 dt{color:#98917f} dd{margin:0;word-break:break-all}
 .btn{display:inline-block;background:#f0b429;color:#14110d;padding:.5rem 1rem;border-radius:.3rem;
      text-decoration:none;font-weight:600;margin:.25rem .5rem .25rem 0}
 .card{border:1px solid #332d22;border-radius:.5rem;padding:1.25rem;margin:1.25rem 0}
 pre{background:#0d0b08;padding:1rem;border-radius:.4rem;overflow:auto;font-size:12px}
</style>
<main>
<h1>Python SDK Example</h1>
<p class=sub>app <code>{{ app_id }}</code> — {{ "registered with the stack" if registered
   else "registration in flight (the app is serving anyway)" }}</p>

{% if user %}
  <div class=card>
    <dl>
      <dt>sub</dt><dd>{{ user.sub }}</dd>
      <dt>email</dt><dd>{{ user.email }} {{ "(verified)" if user.email_verified }}</dd>
      <dt>name</dt><dd>{{ user.name }}</dd>
      <dt>username</dt><dd>{{ user.preferred_username }}</dd>
      <dt>app_access</dt>
      <dd>{{ apps or "— none in this ID token (a first sign-in, or a client that predates the mapper)" }}</dd>
      <dt>a user of this app</dt><dd>{{ mine }}</dd>
      <dt>realm roles</dt><dd>{{ roles|join(", ") }}</dd>
      <dt>access token</dt><dd>{{ "expiring soon" if expiring else "fresh" }}</dd>
    </dl>
  </div>
  <a class=btn href="{{ account }}">Manage my account</a>
  <a class=btn href="{{ plan }}">Manage my plan</a>
  <a class=btn href="/auth/logout">Sign out</a>
  <p>Neither of the first two is a screen this app builds.</p>
  <details><summary>The claims this SDK verified</summary><pre>{{ claims|tojson(indent=2) }}</pre></details>
{% else %}
  <p>Not signed in.</p>
  <a class=btn href="/auth/login">Sign in with the stack</a>
{% endif %}
</main>
"""

FAILED = """
<!doctype html><meta charset=utf-8><title>Sign-in failed</title>
<body style="background:#14110d;color:#e8e2d6;font:15px/1.6 system-ui;padding:3rem">
<h1 style="color:#f0b429">Sign-in failed</h1>
<p><code>{{ code }}</code></p><p>{{ detail }}</p><p><a style="color:#f0b429" href="/">Back</a></p>
"""


if __name__ == "__main__":
    log.info("app     %s", APP_URL)
    log.info("issuer  %s", ISSUER)
    log.info("stack   %s", PLATFORM_URL)
    app.run(port=APP_PORT, debug=False)
