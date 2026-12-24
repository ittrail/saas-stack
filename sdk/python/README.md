# `saas-stack-oidc` — the stack's sign-in and self-registration, for Python

A Python app on the IT-Trail SaaS Stack should write neither sign-in nor
onboarding. This package is both:

- **Sign-in** — discovery with the issuer checked, an authorization URL carrying
  `state`, `nonce` *and* PKCE `S256`, one-shot callback handling, real ID-token
  validation, refresh, and RP-initiated logout.
- **Self-registration** — a convergent `POST /api/v1/apps` that is safe to call
  on every boot, never blocks startup, and declares only what the app itself
  owns.

It is the Python sibling of [`packages/oidc`](../../packages/oidc) (Node), and
of [`sdk/go`](../go/README.md) and [`sdk/dotnet`](../dotnet/README.md). The API
mirrors the Node one closely in Python spelling, and the **sign-in** error codes
are the same strings, so the two share a runbook — but the four SDKs are not one
API in four dialects, and ["Siblings"](#siblings) at the bottom says where they
part. The wire-level flow all four implement is
[docs/sdks.md § 14.2](../../docs/sdks.md#142-sign-in-packagesoidc).

## What is wrapped, and what is ours

**None of the cryptography here is ours, and that is the point.** Signature
verification, JWKS key import and key selection, and ID-token claim validation
are [Authlib](https://authlib.org)'s — `authlib.jose.JsonWebToken` plus
`authlib.oidc.core.CodeIDToken`, which is a spec implementation of the ID-token
checks. PKCE (`create_s256_code_challenge`) and the CSPRNG behind `state` and
`nonce` (`generate_token`) are Authlib's too. Four language-specific copies of a
JWS verifier is exactly the code nobody should be maintaining: a bug in it is
both catastrophic and invisible.

| Concern | Whose code |
|---|---|
| JWS signature verification, RSA/EC key import | Authlib (→ `cryptography`) |
| ID-token claims: `iss`, `aud`, `azp`, `exp`, `iat`, `nbf`, `nonce`, `sub` | Authlib `CodeIDToken` |
| PKCE `S256` challenge, `state`/`nonce` entropy | Authlib |
| HTTP | `requests` |
| The issuer-vs-discovery split | ours |
| The one-shot transaction store, and its framework independence | ours |
| The error taxonomy (`OidcError.code`) | ours |
| JWKS cache + rate-limited refetch on rotation | ours (Authlib has no cache) |
| The gateway token endpoint, `app_access_*`, `account_url`/`plan_url`/`cancel_url`/`delete_account_url` | ours |
| The self-registration declaration | ours |

Two notes on the dependency, both of which the SDK absorbs so callers never see
them. Authlib 1.x prints a deprecation notice for `authlib.jose`, pointing at
`joserfc`; the module is supported until Authlib 2.0 and is what carries
`CodeIDToken`, so the SDK silences that warning at its own import site and pins
`authlib>=1.6,<2`. And Authlib 1.8 is mid-migration, so it raises from **two
unrelated error hierarchies** — `authlib.jose.errors` for the decode,
`joserfc.errors` for the claim validation, with `JoseError` base classes that
share no ancestor. `client.py` catches both and maps them by exception name; a
first cut caught only the first, and a rejected `nonce` escaped as a raw joserfc
exception straight past the caller's `except OidcError` (found in a real sign-in
against the dev stack, now pinned by `tests/test_error_translation.py`). The
eventual migration to `joserfc` is a change to `client.py` and nothing else — no
caller sees an Authlib type.

## Install

Not published to PyPI. Vendor it, or install from the repo:

```bash
pip install ./sdk/python              # or -e for development
```

Requires Python 3.10+.

## Sign-in

```python
from flask import Flask, redirect, request, session, url_for
from saas_stack_oidc import OidcClient, OidcClientConfig, OidcError, mapping_store

oidc = OidcClient(
    OidcClientConfig(
        # What the BROWSER sees, and therefore the `iss` on every token.
        issuer=f"{KEYCLOAK_PUBLIC_URL}/realms/{REALM}",
        # The GATEWAY's discovery, over an address YOUR CONTAINER can reach. It
        # names the gateway as the authorization endpoint, which sends every
        # sign-in through the consent gate. See "The issuer split" below.
        discovery_url=f"{AUTH_GATEWAY_URL}/api/v1/{APP_ID}/.well-known/openid-configuration",
        client_id=CLIENT_ID,
        client_secret=lambda: CLIENT_SECRET,  # a callable: onboarding fills it in later
        redirect_uri=f"{APP_URL}/auth/callback",
        # REQUIRED too: the code exchange goes through the gateway, not straight to
        # the realm. It refuses a user your app has never seen when `acceptNewUsers`
        # is false, refuses one who has not accepted the current terms, and
        # otherwise stamps `app_access_<app_id>`. It proxies the realm's own
        # response, so the ID token still validates against the realm's keys.
        token_endpoint=f"{AUTH_GATEWAY_URL}/api/v1/{APP_ID}/protocol/openid-connect/token",
    )
)


@app.get("/auth/login")
def login():
    request_ = oidc.create_authorization_request(mapping_store(session), return_to="/dashboard")
    return redirect(request_.url)


@app.get("/auth/callback")
def callback():
    try:
        result = oidc.handle_callback(mapping_store(session), request.args)
    except OidcError as err:
        # err.code is one of: invalid_state, authorization_error, token_request_failed,
        # invalid_signature, invalid_issuer, invalid_audience, token_expired,
        # invalid_nonce, unknown_signing_key, invalid_id_token, discovery_failed,
        # issuer_mismatch, unsupported_algorithm.
        # On token_request_failed, err.oauth_error / err.oauth_error_description /
        # err.status carry the gateway's or the realm's own words — `access_denied`
        # with 403 is "registration is closed for this app", not a wrong password.
        return "Sign-in failed", 400 if err.code == "invalid_state" else 500
    session.clear()  # nothing from before the sign-in stays; see "The session"
    session["user"] = result.user.as_dict()
    session["access_token"] = result.tokens.access_token  # what PayGate wants
    session["refresh_token"] = result.tokens.refresh_token
    session["id_token"] = result.tokens.id_token  # the logout hint
    session["signed_in_at"] = time.time()
    return redirect(result.transaction.return_to or "/")


@app.get("/auth/logout")
def logout():
    url = oidc.logout_url(post_logout_redirect_uri=APP_URL, id_token_hint=session.get("id_token"))
    session.clear()  # destroy yours first: an IdP logout that fails must
    return redirect(url)  # not leave the user signed into your app
```

`create_authorization_request` mints `state`, `nonce` and a PKCE verifier and
hands the triple to your store. Each answers a different attack: `state` binds
the callback to this browser (CSRF), `nonce` binds the ID **token** to this login
(replay of a token issued elsewhere), and PKCE binds the **code** to this client
instance (a code stolen out of a redirect, a proxy log or a referer header is
useless without the verifier, which never leaves the process).

`return_to` may come from the request (`/auth/login?next=/invoices`). A link like that
can be written by anybody, so `create_authorization_request` keeps it only when it is a
path of your app, read the way a browser reads it; an address on your redirect URI's
origin is taken for its path, and anything else becomes `/`. An app that keeps the path
somewhere else calls `safe_return_to(path)` itself.

## The issuer split

**This is most of the pain of integrating with the stack, so it is a first-class
option rather than a footnote.**

`issuer` is what the *browser* sees and the exact string that must appear in
`iss`. `discovery_url` is where *your process* can actually fetch the discovery
document. Inside the stack they differ: a container reaches Keycloak at
`http://keycloak:8080` while tokens are issued by the public hostname, and on a
laptop the public hostname may resolve to `127.0.0.1` — that is, to the app's own
container — so fetching the advertised URL hangs or 404s.

Point `discovery_url` at the auth gateway's discovery,
`http://auth-gateway:3000/api/v1/<app_id>/.well-known/openid-configuration` inside the
stack's network. The gateway asks Keycloak over the internal address and sets the
authorization endpoint to itself, which sends every sign-in through the consent gate;
Keycloak answers with front-channel URLs (logout) on its public hostname and
back-channel URLs (token, JWKS) on the origin it was asked over. So one document
gives you both halves correctly, and `issuer` stays public. The client refuses to start if the document's `issuer` is not the one it
was configured for (`issuer_mismatch`) — a mismatch would otherwise either reject
every real token or accept one from the wrong realm.

`discovery_url` takes **either the realm base or the full well-known URL** — the
suffix is appended when it is missing, as in `sdk/go` and `sdk/dotnet`. Always set it.
Without it the client asks the realm itself, and a sign-in that goes straight to the
realm passes neither the consent gate nor the app's own rules, such as a closed
registration; nothing fails, so nobody notices. The code is exchanged at the gateway
that `discovery_url` names, unless `token_endpoint` says otherwise.

Getting it wrong does not produce a clear error, it produces a **hang**: a
discovery or JWKS fetch to a host this container cannot reach.
`timeout_seconds` (below) is what turns that into an `OidcError`.

## Storage: no framework is imposed

The `state`/`nonce`/verifier triple belongs to **the browser that began the login**:
the callback is a link, and a link can be sent to somebody else. If it finished there,
that person would be working in the account of whoever began it. The triple lives
behind a two-method `typing.Protocol`, so this package forces no web framework and no
session library on anyone, and every store that comes with it holds the logins of one
browser:

```python
mapping_store(session)  # Flask, Django, or any MutableMapping
mapping_store(request.session)  # Starlette / FastAPI SessionMiddleware

# No session: a signed cookie per login. The secret has 32 characters or more and is
# the same on every replica.
store = CookieTransactionStore(SECRET, request.cookies)
response = redirect(oidc.create_authorization_request(store).url)
for cookie in store.cookies:  # at the login and at the callback, failed or not
    response.set_cookie(**cookie)  # Flask, Django and Starlette take the same names
```

`CookieTransactionStore` needs no memory and works across replicas. Its cookies are
`HttpOnly`, `Secure`, `SameSite=Lax`, end with the callback or after ten minutes, and
carry the `__Host-` prefix, so no other host of your domain can set one. Over plain
http, in development, pass `secure=False`.

`MemoryTransactionStore` is for tests and for an app of one instance. It has to be told
which browser it is serving: `logins.for_browser(session_id)`.

`MappingTransactionStore` stores the transaction as a plain JSON-safe dict, so a
cookie-backed session works unchanged. Roll your own by implementing `put` and
`take`: make `take` **destructive**, because a transaction that can be read twice is a
transaction that can be replayed, and key it by the browser, from a cookie, never by the
`state` alone.

### The session

What the callback gives you goes into **your** session, and three rules make it a safe one:

- **A new session at every sign-in**: `session.clear()` where the session is the cookie
  (Flask), `request.session.cycle_key()` after it in Django, your library's own call
  otherwise. An id that was in the browser before may have been put there by somebody
  who knows it.
- **Keep the tokens on the server.** Flask's default session is a cookie that is signed
  and not encrypted: the tokens in the example above can be read in the browser, and
  they are larger than a cookie may be. Use a server-side session (Flask-Session,
  Django's database or cache session), or keep an id in the cookie and the rest in a
  store of yours, as `example/app.py` does.
- **Ask the realm again, and have an end.** The stack cannot reach into your session: a
  person who was suspended or deleted, or who signed out everywhere, stays signed in to
  your app until it asks. So exchange the refresh token when the access token has ended.
  The answer `invalid_grant` means the session is over; end yours. A `429`, a timeout or a
  `5xx` is no answer; keep the session and ask again. And whatever happens, end it after
  ten hours, which is how long the realm keeps its own.

```python
from saas_stack_oidc import decode_jwt_payload, is_expiring


def still_signed_in(session) -> bool:
    """Asked at the start of every request."""
    if time.time() - session["signed_in_at"] > 10 * 3600:
        return False
    payload = decode_jwt_payload(session["access_token"])  # an UNVERIFIED read of a
    if not payload or not is_expiring(payload, 30):  # token you only CARRY
        return True
    try:
        tokens = oidc.refresh(session["refresh_token"])
    except OidcError as err:
        # No answer is no refusal, for at most an hour.
        return err.oauth_error != "invalid_grant" and not is_expiring(payload, -3600)
    session["access_token"] = tokens.access_token  # fresh, for the PayGate calls
    session["refresh_token"] = tokens.refresh_token  # Keycloak rotates it
    return True
```

This costs one request to the token endpoint per active session and five minutes (the
realm's default lifetime of an access token), and nothing for a session that is not used.

## Self-registration

Deploying the app is enough. It announces itself on every start, and auth,
billing, MCP, licensing and mail are configured from what it declares.

```python
from saas_stack_oidc import (
    AppRegistration,
    Billing,
    Tier,
    Mcp,
    McpScope,
    DynamicClientRegistration,
    register_in_background,
)

declaration = AppRegistration(
    app_id="demo",
    display_name="Demo",
    domain="demo.example.com",
    # Built the same way the callback route is mounted, so a declared URI and a
    # used URI cannot disagree.
    redirect_uris=[f"{APP_URL}/auth/callback"],
    web_origins=[APP_URL],
    billing=Billing(
        tier_after_registration="free",
        tiers=[
            Tier(key="free", display_name={"en": "Free"}, features=[{"en": "1 project"}]),
            Tier(
                key="pro",
                display_name={"en": "Pro"},
                monthly_price="19.00",
                annual_price="190.00",
                currency="EUR",
                featured=True,
            ),
        ],
    ),
    mcp=Mcp(
        resource_url=f"{APP_URL}/mcp",
        scopes=[McpScope(name="demo:read", display_name={"en": "View your projects"})],
        dcr=DynamicClientRegistration(
            enabled=True,
            max_clients=500,
            consent_required=True,
            # Loopback and the MCP client vendors (claude.ai, chatgpt.com,
            # vscode.dev, ...) are trusted already. Name a host only for a
            # client whose redirect URI lives somewhere else.
            # trusted_hosts=["agent.demo.example.com"],
        ),
    ),
)

register_in_background(
    PLATFORM_URL,
    # The FIRST registration is the operator's: PLATFORM_ADMIN_KEY creates the
    # app and the result carries the app's own api_key, which has the
    # `register` scope. From then on the app runs on that key alone (app_key=)
    # -- it can declare this app and nothing else -- and the master key leaves
    # its environment. When both are given the app key is used.
    PLATFORM_ADMIN_KEY,
    declaration,
    app_key=SAAS_STACK_APP_KEY,
    on_success=lambda r: secrets.update(r.client_id, r.client_secret),
)
```

Three rules, and the API enforces all three:

**It is convergent.** Call it on every boot. The stack adds and updates what the
declaration mentions and leaves alone what it does not, so unset blocks are
*omitted* from the payload rather than sent as `null` — an app that sent `null`
for `licensing` would erase its own entitlements on its next restart.

**It never blocks startup.** `register_in_background` runs on a daemon thread and
swallows everything: a stack that is briefly unreachable must not stop the app
from serving, and the next restart makes the same declaration true again. A
malformed declaration is logged at `error`, because that one will never converge
on its own. Use `register()` directly only where a failure genuinely should be
fatal — a one-shot CLI, say.

**It declares only what the app alone knows.** Identity providers, password
policy, MFA and realm registration are realm-**wide** settings shared with every
other app on the stack; an app that declared them would overwrite an operator's
choice on each restart, and every other app's with it. There is deliberately no
field for them on `AppRegistration`. And a tier carries an **amount**
(`monthly_price="19.00"`) and a currency, never a provider price id — the stack
creates the product in whatever processor it runs; a deploy must not be able to
change what a customer is charged. A tier with no amount is free and creates no
product.

An app's transactional mail is part of what it alone knows, and includes its own
relay:

```python
from saas_stack_oidc import Email, MailTemplate, Smtp

email = Email(
    brand_name="Demo",
    support_email="support@demo.example.com",
    # The app's OWN server. Mail claiming to come from the app's domain passes
    # SPF and DKIM only from a relay authorised for it, which the platform's is
    # not. `from_address` is an ADDRESS, not a display name.
    smtp=Smtp(
        host="smtp.demo.example.com",
        from_address="no-reply@demo.example.com",
        password=SMTP_PASSWORD,
    ),
    templates={"payment.failed": MailTemplate(subject="We could not take your payment")},
)

declaration = AppRegistration(app_id="demo", display_name="Demo", redirect_uris=[...], email=email)
```

Omit `password` when re-declaring and the stack keeps the sealed one it stored —
which is what a boot with no secret to hand should do. `smtp` is per-app, not the
operator's shared relay: the stack stores it on this app's own record.

A template part is a `TemplatePart` — one `str` for every language, or a
`{language: text}` mapping with languages from `MAIL_LOCALES` (`en`, `de`, `fr`,
`es`); a language the mapping leaves out gets the stack's own wording, never the
app's text in another. `default_locale` is the app's own mail language, used when
neither the checkout nor the account names one. `MAIL_TEMPLATE_KEYS` lists the 16
mails the stack ships, including `subscription.renewal_upcoming`,
`subscription.cancellation_received` and `purchase.lifetime`:

```python
Email(
    default_locale="de",
    templates={
        "subscription.started": MailTemplate(
            subject={"de": "Willkommen", "en": "Welcome"},  # goes out as a JSON object
            text="…",  # goes out as a JSON string
        ),
    },
)
```

Selling to consumers adds a few fields, each omitted from the payload while unset:

```python
from saas_stack_oidc import AppleStore, GoogleStore, RenewalReminder, StoreProducts, Stores

Billing(
    tier_after_registration="free",
    # Days before a renewal the reminder goes out; None keeps the stack default
    # (14 yearly, none monthly), 0 switches it off. Yearly 0-90, monthly 0-27.
    renewal_reminder=RenewalReminder(yearly_days=14, monthly_days=0),
    # Told when a user's entitlement changes, signed with the GDPR webhook secret.
    entitlement_webhook_url=f"{APP_URL}/hooks/entitlement",
    tiers=[
        Tier(key="free", display_name={"en": "Free"}),
        Tier(key="plus", display_name={"en": "Plus"}, annual_price="49.99", one_time_price="149.99"),
        Tier(key="plus-code", display_name={"en": "Plus (code)"}, annual_price="24.99", listed=False),
    ],
)
Consent(key="terms", version="3", url=f"{APP_URL}/terms", document_url=f"{APP_URL}/terms-v3.pdf")  # https only
Stores(
    apple=AppleStore(
        bundle_id="com.example.app",
        issuer_id=ISSUER_ID,
        key_id=KEY_ID,
        private_key=APPLE_P8,  # omit to keep the stored key
        products={"plus": StoreProducts(yearly="plus.yearly", once="plus.once")},
    ),
    google=GoogleStore(
        package_name="com.example.app",
        service_account_json=PLAY_SERVICE_ACCOUNT,  # omit to keep the stored one
        products={"plus": StoreProducts(yearly="plus_yearly")},
    ),
)  # AppRegistration(..., stores=...)
```

`one_time_price` follows the amount rule of the other prices; `listed=False` keeps
a tier off the public price list. `to_payload()` refuses a mail language outside
the four, a reminder outside its range, a non-https consent document, a store
without its ids, a product entry naming none of `monthly`/`yearly`/`once`, and a
product for a tier the declaration's `billing` does not carry. The store secrets
(`private_key`, `service_account_json`, `push_token`) are sealed by the stack,
never returned, and kept out of the dataclasses' `repr` — this SDK never logs them.

`RegistrationResult.api_key` is populated on **first** registration only —
rotating an app's credential because a container restarted would be a poor
surprise. On every later boot it is `None`, and that is success.

## Helpers

```python
from saas_stack_oidc import (
    account_url,
    app_access,
    cancel_url,
    delete_account_url,
    has_app_access,
    plan_url,
    realm_roles,
)

app_access(claims_or_attributes)  # ["demo", "example"]
has_app_access(claims_or_attributes, "demo")  # presence, NOT value
realm_roles(claims)  # ["offline_access", …]

# The links you owe your users; none is something you build.
account_url(issuer, referrer=CLIENT_ID, referrer_uri=APP_URL)  # or oidc.account_url(...)
plan_url(PORTAL_BASE_URL, APP_ID)
cancel_url(PORTAL_BASE_URL, APP_ID)  # …/apps/<app_id>/cancel[?lang=de]
delete_account_url(PORTAL_BASE_URL, app_id=APP_ID)  # …/account/delete?app=<app_id>
```

`cancel_url` is the stack's public cancellation page (§ 312k BGB): no sign-in, in
English, German, French and Spanish — put it in the footer as "Verträge hier
kündigen" / "Cancel contracts here". `delete_account_url` goes straight to the
stack's account deletion (App Store rule 5.1.1(v)), the cross-app erasure rather
than Keycloak's identity-only `delete_account`; a signed-out visitor signs in first
and lands back on it. Both take an optional `lang` (`en`, `de`, `fr`, `es`); left
off, the page negotiates.

`app_access_<app_id>` is the stack's own marker, stamped on the Keycloak user by
the auth-gateway the first time an authorization-code exchange for that app
succeeds. In shared-realm mode every app's users live in one realm, so this
attribute — not realm membership — is what separates *a user of this app* from *a
user of the stack who has never heard of this app*. Two cautions: it is
**presence, not value** (the gateway writes `"1"`; nothing reads it), and it is
**in the ID token** for any app registered through the stack — onboarding gives
that app's own OIDC client a mapper for its own `app_access_<app_id>`, in the ID
token and userinfo, so your token carries your access and nothing about other
apps. It is still absent in two cases, and both fall back to the gateway: a
client created before the mapper existed (it gains it on the app's next
registration), and a user's very FIRST sign-in to your app, because the gateway
stamps the attribute after it has proxied that token response. The fallback is
`GET /api/v1/<app_id>/users/<user_id>/attributes`; pass the result to
`app_access`, which is why it takes a loose mapping.

`account_url`'s `referrer_uri` must match one of the client's registered redirect
URIs or Keycloak silently drops it, and the "Back to <app>" link never appears.

## Concurrency, timeouts and caches

**Concurrency.** `OidcClient` is thread-safe and meant to be built once per
process: the discovery document and the key set are cached on it behind a
`threading.Lock`, so a WSGI server with a thread pool shares one client and one
cache. `register_in_background` runs on a daemon thread and swallows everything;
`RegistrationResult` is a frozen dataclass, so the object handed to `on_success`
can be read from anywhere. `MemoryTransactionStore` is process-local — a login
started on one worker cannot be finished on another, which is what
`mapping_store(session)` and `CookieTransactionStore` are for. Nothing here is fork-safe by itself: build the
client after the fork (or accept that each worker warms its own cache), and give
each worker its own `requests.Session`.

**Timeouts.**

| Knob | Covers | Default |
|---|---|---|
| `OidcClientConfig.timeout_seconds` | discovery, JWKS, the token endpoint on an exchange or a refresh | 10 s |
| `register(..., timeout_seconds=…)` / `register_in_background(..., timeout_seconds=…)` | one `POST /api/v1/apps` attempt | 30 s |

Neither is ever `None`: a hung token request is a hung request thread, and the
issuer split's failure mode is precisely a request that hangs rather than one
that fails. Both are refused at construction time if they are not positive.

**Caches.**

| What | Lifetime |
|---|---|
| The discovery document | `cache_ttl_seconds`, default 1 hour |
| The key set | `cache_ttl_seconds`, default 1 hour, **plus** a forced refetch when a token names a `kid` the cache does not hold |
| A forced refetch | rate-limited to once per 30 s |

A failed discovery is never cached, so the app may start before the realm is up.
The forced refetch is what picks up a key rotation without waiting out the TTL;
it is rate-limited rather than gated on the last ordinary fetch, because a flood
of tokens naming unknown `kid`s looks exactly like a rotation and must not become
a flood of requests to the realm.

## Example

[`example/`](example/) is a ~200-line Flask app that self-registers, signs a user
in, shows the verified claims and links to the account console and the plan page.

```bash
pip install ./sdk/python flask
python sdk/python/example/app.py        # http://localhost:5001
```

Against the local dev stack it needs nothing but `PLATFORM_ADMIN_KEY` from
`docker_compose_pkg_dev/.env`; it registers itself and reads back its own client
credentials.

## Tests

```bash
pip install -e "./sdk/python[dev]"
pytest sdk/python
ruff check sdk/python && ruff format --check sdk/python
```

The tests cover the parts this SDK **owns**: the authorization request it builds
(including that the PKCE challenge really is the SHA-256 of a verifier that never
reaches the URL), the one-shot transaction lifecycle, the callback refusals, the
registration payload shape and its guard rails, the URL helpers, the claim
helpers and the config validation. There are deliberately no tests that re-test
Authlib's JWS verification: a second implementation of it is exactly what this
package exists to avoid.

## Not done

- **Async.** Everything here is synchronous `requests`. An `httpx`-based
  `AsyncOidcClient` is a mechanical addition — the verification half is
  CPU-bound and unchanged — but it is not written.
- **Back-channel logout** (the realm calling the app to end a session).

## Siblings

`packages/oidc` (Node), `sdk/go` and `sdk/dotnet` do the same job in their
languages, and docs/sdks.md § 14.2 is the wire-level contract all four implement. What
is genuinely the same: the issuer split as a first-class option,
`state`/`nonce`/PKCE behind a store you supply, the ID-token checks, the gateway
token endpoint, `app_access`/`has_app_access`/`realm_roles`,
`account_url`/`plan_url`, and a convergent self-registration that never blocks or
fails startup. The sign-in error codes — `discovery_failed` through
`unsupported_algorithm` — are the same strings here, in Node and in Go.

What is not:

| | Python | Node | Go | .NET |
|---|---|---|---|---|
| Config validation error | `ValueError` | `invalid_declaration` (registrar) / `TypeError` (client) | `invalid_config` | `SaasStackErrorCode.InvalidOptions` |
| Registration failure | `RegistrationError` — a separate type, **not** an `OidcError`, and so not caught by `except OidcError` | `OidcError('registration_failed')` | `*stack.Error` `registration_failed` | `RegistrationOutcome.Error`, not an exception |
| Secret from a background registration | your callable, filled by `on_success` | `clientSecret()` **awaits** the registration | `bg.ClientSecret()` returns `""` at once | `StackClientSecretProvider.GetAsync` waits, bounded |
| Back-channel timeout | `timeout_seconds`, 10 s | `timeoutMs`, 10 s | your own `http.Client` (none by default) | the handler's `BackchannelTimeout` |

The one to watch is the second row: a `try/except OidcError` around a
registration call catches nothing here, because registration is a deploy-time
declaration rather than a user-facing sign-in and is a different exception type
on purpose.
