"""Prove that onboarding converges: the same call twice, with a change.

Self-registration is only useful if the SECOND call does something. This
registers an app, then re-registers it with a different redirect URI, a
post-logout redirect URI, an extra MCP scope and a renamed tier, and checks the
stack followed each time — in Keycloak, not just in the app record.

Run against a local stack (see docs/install.md, "4. Or run locally without TLS").
It leaves an app called convtest behind; delete it with
DELETE /api/v1/apps/convtest when you are done.

Nothing secret lives in this file. The platform key and the Keycloak
service-account secret come from the environment, falling back to the dev
stack's gitignored docker_compose_pkg_dev/.env exactly as the TypeScript e2e
suites do — an explicit environment variable always wins.
"""
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ENV_FILE = os.path.join(HERE, "..", "docker_compose_pkg_dev", ".env")


def env_file_defaults():
    out = {}
    try:
        with open(ENV_FILE, encoding="utf-8") as fh:
            for line in fh:
                m = re.match(r"^\s*([A-Z0-9_]+)\s*=\s*(.*)$", line)
                if m:
                    out[m.group(1)] = m.group(2).strip().strip("\"'")
    except OSError:
        pass  # not there — every value must then come from the environment
    return out


FILE_ENV = env_file_defaults()


def setting(name, fallback=None):
    value = os.environ.get(name) or FILE_ENV.get(name) or fallback
    if not value:
        sys.exit("%s is not set (environment or docker_compose_pkg_dev/.env)" % name)
    return value


PLATFORM = setting("PLATFORM_API_URL", "http://platform.saas-stack.saas.localtest.me:8080")
KEY = setting("PLATFORM_ADMIN_KEY")
KC_SVC_CLIENT_ID = setting("KEYCLOAK_SVC_CLIENT_ID", "saas-stack-svc")
KC_SVC_CLIENT_SECRET = setting("KEYCLOAK_SVC_CLIENT_SECRET")
APP = "convtest"
NET = setting("COMPOSE_NETWORK", "docker_compose_pkg_dev_default")

passed = failed = 0


def check(name, ok, detail=""):
    global passed, failed
    if ok:
        passed += 1
        print("  ok   " + name)
    else:
        failed += 1
        print("  FAIL " + name + "  " + str(detail)[:160])


def curl(args, data=None):
    p = subprocess.run(["curl", "-sS", "-m", "90"] + args, input=data, capture_output=True)
    return p.stdout.decode("utf-8", "replace")


def register(redirect, scopes, tier_name, post_logout=None):
    auth = {"redirectUris": [redirect],
            "webOrigins": ["http://conv.localtest.me:9099"]}
    if post_logout:
        auth["postLogoutRedirectUris"] = post_logout
    body = {
        "app_id": APP,
        "display_name": "Convergence Test",
        "domain": "conv.localtest.me",
        "auth": auth,
        "billing": {
            "provider": "paddle",
            "tierAfterRegistration": "free",
            "tiers": [{"key": "free", "displayName": {"en": tier_name},
                       "credits": [], "features": [{"en": "basic"}]}],
        },
        "mcp": {
            "resourceUrl": "http://conv.localtest.me:9099/mcp",
            "scopes": [{"name": s, "displayName": {"en": s}} for s in scopes],
            "dcr": {"enabled": True, "maxClients": 25, "consentRequired": True},
        },
    }
    out = curl(["-X", "POST", PLATFORM + "/api/v1/apps",
                "-H", "Authorization: Bearer " + KEY,
                "-H", "Content-Type: application/json",
                "--data-binary", "@-", "-w", "\n@@%{http_code}"],
               json.dumps(body).encode())
    txt, _, code = out.rpartition("@@")
    try:
        return int(code), json.loads(txt)
    except Exception:
        return int(code), {"raw": txt[:200]}


def kc(path):
    """Query Keycloak's admin API from inside the compose network.

    The service-account secret travels in the throwaway container's
    environment, never on a command line where `ps` or a shell history could
    pick it up.
    """
    script = (
        'T=$(curl -sS -X POST http://keycloak:8080/realms/master/protocol/openid-connect/token '
        '-d grant_type=client_credentials -d "client_id=$KC_CLIENT_ID" '
        '-d "client_secret=$KC_CLIENT_SECRET" '
        "| sed -n 's/.*\"access_token\":\"\\([^\"]*\\)\".*/\\1/p'); "
        'curl -sS -H "Authorization: Bearer $T" "http://keycloak:8080/admin' + path + '"'
    )
    return subprocess.run(
        ["docker", "run", "--rm", "--network", NET,
         "-e", "KC_CLIENT_ID", "-e", "KC_CLIENT_SECRET",
         "--entrypoint", "sh", "curlimages/curl:latest", "-c", script],
        capture_output=True,
        env={**os.environ, "KC_CLIENT_ID": KC_SVC_CLIENT_ID, "KC_CLIENT_SECRET": KC_SVC_CLIENT_SECRET},
    ).stdout.decode("utf-8", "replace")


def post_logout_uris():
    """The client's `post.logout.redirect.uris` attribute, as Keycloak holds it."""
    try:
        found = json.loads(kc("/realms/saas-stack/clients?clientId=" + APP + "-app"))
        return (found[0].get("attributes") or {}).get("post.logout.redirect.uris")
    except Exception as err:  # noqa: BLE001 - reported as a failed check
        return "unreadable: %s" % err


print("== first registration ==")
code, first = register("http://conv.localtest.me:9099/cb", ["convtest:a:read"], "Free")
check("created (201)", code == 201, (code, first))
check("returned an API key", bool(first.get("apiKey")), first.get("apiKey"))
check("no post-logout list declared: Keycloak's '+' (the redirect URIs)",
      post_logout_uris() == "+", post_logout_uris())

print("== second registration, changed ==")
code, second = register("http://conv.localtest.me:9099/callback",
                        ["convtest:a:read", "convtest:a:write"], "Free plan",
                        post_logout=["http://conv.localtest.me:9099/signed-out"])
check("converged, not refused", code == 201, (code, second))
check("no new API key issued", not second.get("apiKey"),
      "a restart must not rotate the app's credential")

print("== did the stack actually follow? ==")
clients = kc("/realms/saas-stack/clients?clientId=" + APP + "-app")
check("redirect URI updated", "/callback" in clients,
      "still the old URI" if "/cb" in clients else clients[:120])
check("post-logout redirect URI converged", post_logout_uris() == "http://conv.localtest.me:9099/signed-out",
      post_logout_uris())

scopes = kc("/realms/saas-stack/client-scopes")
check("first scope present", "convtest:a:read" in scopes)
check("scope added on the second run", "convtest:a:write" in scopes,
      "convergence did not add the new scope")

app = curl(["-H", "Authorization: Bearer " + KEY, PLATFORM + "/api/v1/apps/" + APP])
check("app record shows the new tier name", "Free plan" in app, app[:160])
check("app record shows both scopes", "convtest:a:write" in app, app[:160])

print()
print("== convergence: %d passed, %d failed" % (passed, failed))
raise SystemExit(0 if failed == 0 else 1)
