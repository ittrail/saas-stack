# `sdk/go` — the IT-Trail SaaS Stack SDK for Go

Sign-in and self-registration, so a Go app writes neither.

```go
import stack "github.com/ittrail/saas-stack/sdk/go"
```

It is the sibling of `packages/oidc` (Node), `sdk/python` and `sdk/dotnet`: the
same concepts under each language's own spelling — the issuer split, the
one-shot transaction store, `AppAccess`, `AccountURL`/`PlanURL`, and a
convergent self-registration that cannot fail startup. The wire-level flow all
four implement is the repository's docs/sdks.md § 14.2. They are **not** four spellings of one
API, and the differences that would bite you are listed under
[Siblings](#siblings) rather than papered over.

## Install

```sh
go get github.com/ittrail/saas-stack/sdk/go
```

Requires **Go 1.25.13 or newer** (`go.mod`); on an older toolchain with
`GOTOOLCHAIN=auto` the go command fetches it for you, and with
`GOTOOLCHAIN=local` it refuses the module outright. Two dependencies, both the
ones this package exists not to reimplement: `github.com/coreos/go-oidc/v3` and
`golang.org/x/oauth2`.

## What this wraps, and what it writes

**It does not reimplement OIDC.** Discovery, JWKS caching, key rotation and
signature verification are [`github.com/coreos/go-oidc/v3`](https://github.com/coreos/go-oidc);
the authorization request, the code exchange, PKCE and the refresh are
[`golang.org/x/oauth2`](https://pkg.go.dev/golang.org/x/oauth2). Those are
exactly the places where a subtle bug is catastrophic and invisible, and there
is no version of "ours" that beats the one the whole Go ecosystem runs. Four
language-specific copies of JWS verification is four times the blast radius for
none of the benefit.

What this package writes is the stack-specific part around them:

| | |
|---|---|
| **The issuer split** | `Config.Issuer` (what the browser sees) vs `Config.DiscoveryURL` (what your process can reach). A first-class option, because getting it wrong is most of the pain of integrating here. |
| **state / nonce / PKCE** | Minted, stored one-shot, and **checked** — behind a two-method interface, so no session library is imposed. |
| **The checks go-oidc leaves to you** | `nonce`, `azp` on a multi-audience token, and a non-empty `sub`. |
| **The gateway token endpoint** | `Config.TokenEndpoint`, which is what makes per-app registration control and the `app_access_<appId>` stamp work. |
| **Self-registration** | A convergent `POST /api/v1/apps` client that is safe on every boot and never blocks or fails startup. |
| **The links you owe your users** | `AccountURL`, `PlanURL`, `CancelURL` and `DeleteAccountURL`. None is a page you build. |
| **One error taxonomy** | `stack.CodeOf(err)` — the sign-in codes are the same strings the Node and Python SDKs use; the registration ones are not. See [Errors](#errors). |

## Sign-in

```go
client, err := stack.New(stack.Config{
    // What the BROWSER sees, and therefore the `iss` on every token.
    Issuer: keycloakPublicURL + "/realms/" + realm,

    // The GATEWAY's discovery, over an address YOUR PROCESS can reach: the
    // internal http://auth-gateway:3000 inside the stack's network, the public
    // https://auth-gw.saas-stack.<domain> from anywhere else. It names the
    // gateway as the authorization endpoint, which sends every sign-in through
    // the consent gate; discovery straight at Keycloak skips it without an
    // error. See "The issuer split" below.
    DiscoveryURL: gatewayURL + "/api/v1/" + appID + "/.well-known/openid-configuration",

    ClientID:     appID + "-app",
    ClientSecret: clientSecret,
    RedirectURI:  appURL + "/auth/callback",

    // REQUIRED too: the code exchange goes through the gateway, not straight
    // to the realm. It refuses a user your app has never seen when
    // `acceptNewUsers` is false, refuses one who has not accepted the current
    // terms, and otherwise stamps `app_access_<appId>`. It proxies the realm's
    // own response, so the ID token still validates against the realm's keys.
    TokenEndpoint: gatewayURL + "/api/v1/" + appID + "/protocol/openid-connect/token",
})
```

`stack.New` makes **no network call**: discovery happens on first use, so an
app can start while the realm is still coming up. A failed discovery is not
cached, either — unlike a `sync.Once` around `oidc.NewProvider`, which caches
the failure for the life of the process.

```go
// Where a login waits between the redirect and the callback: a signed cookie of the
// browser that began it. With a session of your own, see "Where the transaction lives".
logins, err := stack.NewCookieStore(os.Getenv("SESSION_SECRET")) // 32 characters or more

func login(w http.ResponseWriter, r *http.Request) {
    req, err := client.CreateAuthorizationRequest(r.Context(), logins.For(w, r), &stack.AuthOptions{ReturnTo: "/dashboard"})
    if err != nil { /* … */ }
    http.Redirect(w, r, req.URL, http.StatusFound)
}

func callback(w http.ResponseWriter, r *http.Request) {
    result, err := client.HandleCallback(r.Context(), logins.For(w, r), r.URL.Query())
    if err != nil {
        switch stack.CodeOf(err) {
        case stack.CodeInvalidState:
            http.Error(w, "This sign-in link is stale. Start again.", 400)
        case stack.CodeAuthorizationError, stack.CodeTokenRequestFailed:
            // The IdP's or the gateway's own words. `access_denied` + 403 from
            // the gateway means registration is closed for your app — not that
            // the user typed the wrong password.
            e, _ := stack.AsError(err)
            http.Error(w, e.OAuthErrorDescription, 403)
        default:
            http.Error(w, "Sign-in failed", 500)
        }
        return
    }
    session := newSession(w, r)                       // a NEW id: see "The session"
    session.User = result.User                        // sub, email, name, …
    session.AccessToken = result.Tokens.AccessToken   // what PayGate wants
    session.RefreshToken = result.Tokens.RefreshToken
    session.IDToken = result.Tokens.IDToken           // the logout hint
    session.SignedInAt = time.Now()                   // see "The session"
    http.Redirect(w, r, result.Transaction.ReturnTo, http.StatusFound) // a path of your app
}

func logout(w http.ResponseWriter, r *http.Request) {
    url, _ := client.LogoutURL(r.Context(), stack.LogoutOptions{
        PostLogoutRedirectURI: appURL + "/",
        IDTokenHint:           session.IDToken,
    })
    destroySession(w, r)   // yours FIRST: an IdP logout that fails must not
    http.Redirect(w, r, url, http.StatusFound)  // leave the user signed in here
}
```

`HandleCallback` consumes the transaction, checks `state`, exchanges the code
with the PKCE verifier, and validates the ID token: signature against the
realm's JWKS, the signing-algorithm allow-list, `iss`, `aud`, `azp`, `exp` /
`nbf`, `nonce` and `sub`. Every one of those is a rejection, not a warning.
`ReturnTo` comes back on `result.Transaction`; the SDK never redirects to it
itself.

`ReturnTo` may come from the request (`/auth/login?next=/invoices`). A link like
that can be written by anybody, so `CreateAuthorizationRequest` keeps it only when
it is a path of your app, read the way a browser reads it; an address on your
redirect URI's origin is taken for its path, and anything else becomes `/`. An app
that keeps the path somewhere else calls `stack.SafeReturnTo(path)` itself.

### Where the transaction lives

`state`, `nonce` and the PKCE verifier are one-shot secrets that must survive
the round trip to the IdP and no longer. And they belong to **the browser that
began the login**: the callback is a link, and a link can be sent to somebody
else. If it finished there, that person would be working in the account of
whoever began it. `TransactionStore` is two methods, and every store that comes
with the SDK holds the logins of one browser:

```go
// A session you already have — the Go answer to the Node SDK's objectStore(req.session).
store := stack.FuncStore(
    func(context.Context) (stack.Transaction, bool, error) { return sess.Tx, sess.HasTx, nil },
    func(_ context.Context, tx *stack.Transaction) error   { sess.Set(tx); return nil },
)

// No session: a signed cookie per login.
logins, err := stack.NewCookieStore(os.Getenv("SESSION_SECRET")) // the same on every replica
store := logins.For(w, r)
```

`CookieStore` needs no memory and works across replicas. Its cookies are
`HttpOnly`, `Secure`, `SameSite=Lax`, end with the callback or after ten minutes,
and carry the `__Host-` prefix, so no other host of your domain can set one. Over
plain http, in development, set `logins.Insecure = true`. Call `For` at the login
and at the callback, before anything is written to `w`.

`MemoryStore` is for tests and for an app of one instance. It has to be told which
browser it is serving: `memory.ForBrowser(sessionID)`.

`Take` is destructive and must stay that way: a transaction that can be read
twice is a transaction that can be replayed. A callback whose `state` is not one of
this browser's logins is `CodeInvalidState`, whatever else it carries, and leaves the
logins in flight as they are. A store of your own, over Redis or a table, needs a key
for the browser from a cookie, never the `state` alone.

### The session

What the callback gives you goes into **your** session, and three rules make it a safe one:

- **A new session id at every sign-in.** An id that was in the browser before may have
  been put there by somebody who knows it.
- **Keep the tokens on the server.** A session library that puts the whole session into
  the cookie hands them to the browser.
- **Ask the realm again, and have an end.** The stack cannot reach into your session: a
  person who was suspended or deleted, or who signed out everywhere, stays signed in to
  your app until it asks. So exchange the refresh token when the access token has ended.
  The answer `invalid_grant` means the session is over; end yours. A `429`, a timeout or a
  `5xx` is no answer; keep the session and ask again. And whatever happens, end it after
  ten hours, which is how long the realm keeps its own.

```go
// stillSignedIn is asked at the start of every request.
func stillSignedIn(ctx context.Context, s *Session) bool {
    if time.Since(s.SignedInAt) > 10*time.Hour {
        return false
    }
    payload, err := stack.DecodeJWTPayload(s.AccessToken) // an UNVERIFIED read of a
    if err != nil || !stack.IsExpiring(payload, 30*time.Second) { // token you only CARRY
        return true
    }
    t, err := client.Refresh(ctx, s.RefreshToken)
    if e, _ := stack.AsError(err); e != nil && e.OAuthError == "invalid_grant" {
        return false
    }
    if err != nil {
        return !stack.IsExpiring(payload, -time.Hour) // no answer, for at most an hour
    }
    s.AccessToken, s.RefreshToken = t.AccessToken, t.RefreshToken // rotated
    return true
}
```

This costs one request to the token endpoint per active session and five minutes (the
realm's default lifetime of an access token), and nothing for a session that is not used.

`DecodeJWTPayload` verifies nothing and must never be used on a token that
arrived from a user. It exists for the one honest case above.

## The issuer split

The public issuer your app advertises and the URL your process can actually
reach are **two settings**, and on this stack they are almost never the same
string.

The gateway asks Keycloak for its document over the internal address. Keycloak
answers with **front-channel** URLs (logout) on its configured public hostname and
**back-channel** URLs (token, JWKS) on the origin it was asked over, and the gateway
sets the authorization endpoint to itself. That is exactly what you want: point
`DiscoveryURL` at the gateway's internal address and one document gives both halves
correctly — the browser is sent to a hostname it can resolve, and your process
fetches keys over a hostname it can reach.

Here is the answer from inside the stack's network, so you can see both halves in one
document:

```
$ curl http://auth-gateway:3000/api/v1/<app>/.well-known/openid-configuration
{
  "issuer":                 "https://auth.example.com/realms/saas-stack",                             ← public
  "authorization_endpoint": "https://auth-gw.saas-stack.example.com/api/v1/<app>/protocol/…/auth",    ← the gateway (browser)
  "end_session_endpoint":   "https://auth.example.com/realms/saas-stack/protocol/…/logout",           ← public (browser)
  "token_endpoint":         "http://keycloak:8080/realms/saas-stack/protocol/…/token",                ← internal (you)
  "jwks_uri":               "http://keycloak:8080/realms/saas-stack/protocol/…/certs"                 ← internal (you)
}
```

Asked over the gateway's public hostname, as an app on another server has to, the
token and JWKS URLs are public too.

`DiscoveryURL` takes either the realm base or the full well-known URL. Whatever
you pass, the `issuer` in the document is still checked against `Config.Issuer`,
so this cannot be used to trust a different realm by accident — a mismatch is
`CodeIssuerMismatch` and the client refuses to work.

Always set `DiscoveryURL`. Without it the client asks the realm itself, and a sign-in
that goes straight to the realm passes neither the consent gate nor the app's own
rules, such as a closed registration; nothing fails, so nobody notices. The code is
exchanged at the gateway that `DiscoveryURL` names, unless `TokenEndpoint` says
otherwise.

## Self-registration

Deploying the app is enough: it announces itself on every start, and auth,
billing, MCP, licensing and mail are configured from what it declares. Nobody
opens the admin portal to wire up a new instance.

```go
registrar, _ := stack.NewRegistrar(stack.RegistrarConfig{
    BaseURL:  platformURL,          // https://platform.saas-stack.<domain>
    // The FIRST registration is the operator's: PLATFORM_ADMIN_KEY creates
    // the app and the result carries the app's own APIKey, which has the
    // `register` scope. From then on the app runs on that key alone -- it can
    // declare this app and nothing else -- and the master key leaves its
    // environment. When both are set the app key is used.
    AppKey:   os.Getenv("SAAS_STACK_APP_KEY"),
    AdminKey: os.Getenv("PLATFORM_ADMIN_KEY"),
})

bg := registrar.RegisterInBackground(ctx, stack.Registration{
    AppID:       "my-app",
    DisplayName: "My App",
    Auth: stack.AuthDeclaration{
        // Built from the same value the login handler redirects with, so a
        // declared URI and a used URI cannot disagree.
        RedirectURIs: []string{appURL + "/auth/callback"},
        WebOrigins:   []string{appURL},
    },
    Billing: &stack.BillingDeclaration{
        TierAfterRegistration: "free",
        Tiers: []stack.Tier{
            {Key: "free", DisplayName: map[string]string{"en": "Free"}},
            {Key: "pro",  DisplayName: map[string]string{"en": "Pro"},
             MonthlyPrice: "9.00", AnnualPrice: "90.00", Currency: "EUR", Featured: true},
        },
    },
})

// The secret is learned from the registration AFTER the client is built, so it
// is read through a getter rather than captured.
client, _ := stack.New(stack.Config{ /* … */ ClientSecretFunc: bg.ClientSecret })
```

Three properties, all deliberate:

- **Convergent.** Safe — and intended — on every boot. The stack creates what
  is missing and brings what exists in line with the declaration, so a redeploy
  with a new callback URL updates the realm client instead of doing nothing.
- **Never blocks, never fails startup.** `RegisterInBackground` returns
  immediately; a failure is logged and the app serves anyway. `bg.ClientSecret`
  is safe to call before the answer arrives (it returns `""`), which is what
  makes it usable as `ClientSecretFunc` from the first line of `main`.
- **It declares only what the app alone knows.** Identity providers, password
  policy, MFA and realm registration are realm-wide settings shared with every
  other app on the stack; an app that declared them would overwrite an
  operator's choice on every restart, and every sibling app's with it. The
  stack's API accepts those fields — **this SDK gives you nowhere to put
  them**, which is the point.

Two more blocks an app may own:

```go
Theme: &stack.ThemeDeclaration{PrimaryColor: "#f59e0b", LogoURL: appURL + "/logo.svg"},
GDPR: &stack.GDPRDeclaration{
    DeleteUserURL:     appURL + "/internal/gdpr/delete",
    ExportUserDataURL: appURL + "/internal/gdpr/export",
    SuspendUserURL:    appURL + "/internal/gdpr/suspend", // optional
    WebhookSecret:     os.Getenv("GDPR_WEBHOOK_SECRET"), // at least 32 characters
},
```

`Theme` is per-app, not realm-wide: in shared-realm mode the stack stores it as
attributes on this app's OWN OIDC client, so one app's colours are not another
app's. `GDPR` is where the stack calls this app to delete or export a user's
data, and to tell it that the operator has suspended a user
([docs/gdpr.md](../../docs/gdpr.md#suspend-user-endpoint-optional)). The stack
ends only the realm's sessions, so set `SuspendUserURL` if the app keeps
sessions, tokens or public content of its own. A block that is left out stays as
it is stored; a `GDPR` block that is declared replaces the stored one, so name
every address the app has.

And the money rule: a tier declares an **amount** (`"9.00"`), never a
hand-made provider price id. The stack creates the product in whatever
processor it uses; a tier with no amount creates none, which is how a free or
not-yet-priced plan says so. `Registration.Validate` refuses anything in a
price field that is not a decimal number, because a deploy must not be able to
change what a customer is charged by naming someone else's price object.

### Selling to consumers: one-time prices, unlisted tiers, reminders, stores

```go
yearly, monthly, unlisted := 14, 0, false
reg.Billing = &stack.BillingDeclaration{
    TierAfterRegistration: "free",
    // Days before a renewal the reminder goes out; nil keeps the stack default
    // (14 yearly, none monthly), 0 switches it off. Yearly 0–90, monthly 0–27.
    RenewalReminder:       &stack.RenewalReminder{YearlyDays: &yearly, MonthlyDays: &monthly},
    // Told when a user's entitlement changes, signed with GDPR.WebhookSecret.
    EntitlementWebhookURL: appURL + "/hooks/entitlement",
    Tiers: []stack.Tier{
        {Key: "free", DisplayName: map[string]string{"en": "Free"}},
        {Key: "plus", DisplayName: map[string]string{"en": "Plus"},
         AnnualPrice: "49.99", OneTimePrice: "149.99"},   // once = unlocked for good
        {Key: "plus-code", DisplayName: map[string]string{"en": "Plus (code)"},
         AnnualPrice: "24.99", Listed: &unlisted},        // off the public price list
    },
}
reg.Email = &stack.EmailDeclaration{
    DefaultLocale: "de",   // one of stack.MailLocales: en, de, fr, es
    Templates: map[string]stack.MailTemplate{
        "subscription.started": {
            Subject: stack.PerLanguage(map[string]string{"de": "Willkommen", "en": "Welcome"}),
            Text:    stack.AllLanguages("…"),
        },
    },
}
reg.Consents = []stack.ConsentDeclaration{{
    Key: "terms", Version: "3", URL: appURL + "/terms",
    DocumentURL: appURL + "/terms-v3.pdf",   // https only; attached to the purchase confirmation
}}
reg.Stores = &stack.StoresDeclaration{
    Apple: &stack.AppleStoreDeclaration{
        BundleID: "com.example.app", IssuerID: issuerID, KeyID: keyID,
        PrivateKey: os.Getenv("APPLE_P8"),   // empty keeps the stored key
        Products:   map[string]stack.StoreProducts{"plus": {Yearly: "plus.yearly", Once: "plus.once"}},
    },
    Google: &stack.GoogleStoreDeclaration{
        PackageName:        "com.example.app",
        ServiceAccountJSON: os.Getenv("PLAY_SERVICE_ACCOUNT"),   // empty keeps the stored one
        Products:           map[string]stack.StoreProducts{"plus": {Yearly: "plus_yearly"}},
    },
}
```

A mail template part is a `stack.TemplatePart`: `AllLanguages` goes on the
wire as a JSON string, `PerLanguage` as a `{lang: text}` object, and a
language left out of the map gets the stack's own wording, never the app's
text in another. `stack.MailTemplateKeys` lists the 19 mails the stack ships,
including `subscription.renewal_upcoming`, `subscription.cancellation_received`
and `purchase.lifetime`. `Validate` refuses a mail language outside the four, a
reminder outside its range, a non-https consent document, a store without its
ids, a product entry naming none of `Monthly`/`Yearly`/`Once`, and a product
for a tier the declaration does not carry. The store secrets (`PrivateKey`,
`ServiceAccountJSON`, `PushToken`) are sealed by the stack, never returned, and
redacted by the store types' `String` — this SDK never logs them.

### What comes back

```go
bg.ClientSecret()  // "" until the stack answers — safe from the first line of main
bg.APIKey()        // the platform API key, FIRST registration only
res, err := bg.Wait(ctx)  // block, if you would rather
```

`ClientSecret` never blocks: it returns `""` while the registration is in
flight, which is what makes it usable as `ClientSecretFunc` before the answer
arrives. (The Node SDK's equivalent *awaits* instead — see
[Siblings](#siblings).)

`APIKey` is issued on the **first** registration only. The stack issues a key
when the app has no key rows at all and a converging registration answers with
none, because rotating an app's credential because a container restarted would
be a poor surprise. So `bg.APIKey()` is `""` on every boot after the first, and
that is success — store the key the one time you are given it.

## Claims helpers

```go
result.User                       // sub, email, email_verified, name, given_name, family_name, preferred_username
result.Claims.AppAccess()         // ["my-app", …]
result.Claims.HasAppAccess("my-app")
result.Claims.RealmRoles()
stack.ClientRoles(result.Claims.Raw, "my-app-app")
```

`app_access_<appId>` is the stack's own marker, stamped on the Keycloak user by
the auth-gateway the first time an authorization-code exchange for that app
succeeds. In shared-realm mode every app's users live in one realm, so this
attribute — not realm membership — separates *a user of your app* from *a user
of the stack who has never heard of you*. Two rules:

- It is **presence, not value**. The gateway writes `"1"`; nothing reads it.
- **It is in the ID token** for any app registered through the stack.
  Onboarding gives that app's own OIDC client a mapper for its own
  `app_access_<appId>`, in the ID token and userinfo. The claim your app sees is
  its OWN access and nothing about other apps, which is the isolation a shared
  claim could not give you.
- **Two cases where it is still absent**, and both fall back to the gateway:
  a client created before the mapper existed (it gains it on the app's next
  registration), and a user's very FIRST sign-in to your app — the gateway
  stamps the attribute after it has proxied that token response, so the first ID
  token predates the attribute and the next one carries it. The fallback is
  `GET /api/v1/<appId>/users/<userId>/attributes`; pass that map to the
  package-level `stack.AppAccess` / `stack.HasAppAccess`, which is why they take
  a loose map rather than `Claims`.

## The links you owe your users

```go
client.AccountURL(stack.AccountURLOptions{})              // referrer defaults to this client
stack.PlanURL(portalBaseURL, appID, stack.PlanURLOptions{})
stack.CancelURL(portalBaseURL, appID, stack.CancelURLOptions{})                 // …/apps/<appId>/cancel[?lang=de]
stack.DeleteAccountURL(portalBaseURL, stack.DeleteAccountURLOptions{AppID: appID}) // …/account/delete?app=<appId>
```

The first is Keycloak's account console — password, sessions and devices,
second factors, linked identity providers, personal data, export, deletion. The
`referrer` pair is what draws its "Back to your app" link and picks up your
branding; `referrer_uri` must match one of your client's registered redirect
URIs or Keycloak silently drops it. The second is the stack's hosted
manage-my-plan page.

`CancelURL` is the stack's public cancellation page (§ 312k BGB): no sign-in,
in English, German, French and Spanish. Put it in the footer as "Verträge hier
kündigen" / "Cancel contracts here". `DeleteAccountURL` goes straight to the
stack's account deletion (App Store rule 5.1.1(v)) — the cross-app erasure,
not Keycloak's identity-only `delete_account`; a signed-out visitor signs in
first and lands back on it. `Lang` (`en`, `de`, `fr`, `es`) is optional on
both; left out, the page negotiates. None of the four is a screen you build.

## Errors

One type, `*stack.Error`, with a machine-readable `Code`. Decide on the code,
never on the message:

```
invalid_config  discovery_failed  issuer_mismatch  invalid_state
authorization_error  token_request_failed  invalid_id_token
unknown_signing_key  invalid_signature  invalid_issuer  invalid_audience
token_expired  invalid_nonce  unsupported_algorithm  registration_failed
```

`stack.CodeOf(err)` reads it through `errors.As`; `stack.AsError(err)` gets you
`OAuthError`, `OAuthErrorDescription`, `Status` and `Details` when the realm or
the gateway said something worth showing.

The **sign-in** codes — `discovery_failed` through `unsupported_algorithm` — are
the same strings in `packages/oidc` and `sdk/python`, so one runbook covers all
three. The ends of that list are not: `invalid_config` is this SDK's alone (the
Node SDK spells a bad declaration `invalid_declaration` and a bad client config
is a `TypeError`; Python raises `ValueError`), and Python routes registration
failures through a separate `RegistrationError` rather than through
`registration_failed`. A log-scraper that matches codes across services needs
both spellings.

## Concurrency, timeouts and caches

**Concurrency.** `Client` is safe for concurrent use and is meant to be built
once per process: discovery is fetched on first use and cached on it behind a
mutex. `Registrar` holds no mutable state, and `BackgroundRegistration` is
guarded by an `RWMutex`, so `ClientSecret`, `APIKey`, `Result` and `Wait` may be
called from any goroutine at any time. `MemoryStore` is mutex-guarded but
process-local — a login started on one replica cannot be finished on another;
`FuncStore` is exactly as safe as the session you back it with.

**Timeouts.**

| Knob | Covers | Default |
|---|---|---|
| `Config.HTTPClient` | discovery, JWKS, token exchange and refresh | `http.DefaultClient` — **no timeout at all** |
| `RegistrarConfig.Timeout` | one `POST /api/v1/apps` attempt | 30 s |
| `RegistrarConfig.HTTPClient` | the same request, at the transport level | `http.DefaultClient` |
| the `ctx` you pass | every call, as usual in Go | yours |

The one to set is `Config.HTTPClient`. Getting the issuer split wrong does not
produce an error, it produces a **hang** — a discovery or JWKS fetch to a
hostname this container cannot reach — and `http.DefaultClient` will wait on it
for as long as the kernel does. Give the client a deadline:

```go
client, _ := stack.New(stack.Config{ /* … */ HTTPClient: &http.Client{Timeout: 10 * time.Second} })
```

or pass a `context.WithTimeout` into every call, which bounds the same thing per
request. `RegistrarConfig.Timeout` already does this for registration, which is
why the background registrar always settles.

**Caches.**

| What | Lifetime |
|---|---|
| The discovery document | fetched once per `Client`, on first use, and kept for the life of the process |
| The JWKS | go-oidc's `RemoteKeySet`: cached, and refetched when a token names a `kid` it does not hold |

A **failed** discovery is not cached, so an app may start before the realm is
up. There is no TTL on the successful one: a realm that moves its endpoints
needs a restart, while a realm that rotates its **keys** does not, because the
key set refetches itself on an unknown `kid`. (`packages/oidc` and `sdk/python`
expire both after an hour instead — the practical difference is only the
endpoints, not the keys.)

## The example

`example/` is a whole app in one file: it registers itself, signs a user in,
shows the claims, and links to the account and plan pages.

```sh
cd sdk/go/example
STACK_APP_ID=go-sdk-example \
STACK_APP_URL=http://localhost:8099 \
STACK_ISSUER=http://auth.saas.localtest.me:8080/realms/saas-stack \
PLATFORM_URL=http://platform.saas-stack.saas.localtest.me:8080 \
PLATFORM_ADMIN_KEY=$(grep '^PLATFORM_ADMIN_KEY=' ../../../docker_compose_pkg_dev/.env | cut -d= -f2) \
AUTH_GATEWAY_URL=http://auth-gw.saas-stack.saas.localtest.me:8080 \
go run .
```

Run it **inside** the compose network instead and the gateway is named by its
internal address — from a container, `*.saas.localtest.me` resolves to the container
itself. Discovery and the code exchange both follow `AUTH_GATEWAY_URL`:

```sh
docker run --rm --network docker_compose_pkg_dev_default -p 8099:8099 \
  -v "$PWD/..":/src -w /src/example -e HOME=/tmp \
  -e STACK_APP_URL=http://localhost:8099 -e LISTEN=0.0.0.0:8099 \
  -e STACK_ISSUER=http://auth.saas.localtest.me:8080/realms/saas-stack \
  -e PLATFORM_URL=http://platform-api:3002 -e PLATFORM_ADMIN_KEY=… \
  -e AUTH_GATEWAY_URL=http://auth-gateway:3000 \
  golang:1.25-alpine go run .
```

## Tests

```sh
cd sdk/go && go build ./... && go vet ./... && go test ./...
```

The tests cover the parts this SDK **owns**: config validation, the
issuer-split URL mapping, state/nonce/PKCE generation and the one-shot store,
the callback's refusals, the registration payload shape and its money rule, the
claims helpers and the URL helpers. There are deliberately no tests that merely
re-test go-oidc.

## Siblings

`packages/oidc` (Node), `sdk/python` and `sdk/dotnet` do the same job in their
languages, and docs/sdks.md § 14.2 is the wire-level contract all four implement. What
is genuinely the same: the issuer split as a first-class option, `state`/
`nonce`/PKCE behind a store you supply, the ID-token checks, the gateway token
endpoint, `AppAccess`/`HasAppAccess`/`RealmRoles`, `AccountURL`/`PlanURL`, and a
convergent self-registration that never blocks or fails startup.

What is not:

| | Go | Node | Python | .NET |
|---|---|---|---|---|
| Config validation error | `invalid_config` | `invalid_declaration` (registrar) / `TypeError` (client) | `ValueError` | `SaasStackErrorCode.InvalidOptions` |
| Registration failure | `registration_failed` | `registration_failed` | `RegistrationError`, a separate type | `RegistrationOutcome.Error`, not an exception |
| Secret from a background registration | `bg.ClientSecret()` returns `""` at once | `clientSecret()` **awaits** the registration | your callable, filled by `on_success` | `StackClientSecretProvider.GetAsync` waits, bounded |
| Discovery URL | realm base **or** full well-known URL | either (suffix appended) | either (suffix appended) | either (suffix appended) |
| Back-channel timeout | your `http.Client` (none by default) | `timeoutMs`, 10 s | `timeout_seconds`, 10 s | the handler's `BackchannelTimeout` |
