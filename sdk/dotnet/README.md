# `SaasStack.AspNetCore` — the stack's sign-in and self-registration, for .NET

An ASP.NET Core app gets sign-in and self-registration against the IT-Trail SaaS
Stack without writing either.

```csharp
builder.Services.AddSaasStackAuth(options =>
{
    options.Issuer         = "https://auth.example.com/realms/saas-stack"; // what the BROWSER sees
    options.InternalIssuer = "http://auth-gateway:3000/api/v1/myapp/.well-known/openid-configuration"; // discovery through the gateway
    options.AuthGatewayUrl = "http://auth-gateway:3000";                // the code exchange too
    options.ClientId       = "myapp-app";
    options.ClientSecret   = clientSecret;
    options.AppId          = "myapp";
    options.AppUrl         = "https://myapp.example.com";
});
```

That is the whole integration. Account management and billing are links.

## Install

**Not on NuGet.** `SaasStack.AspNetCore` is built from this repo; there is no
`dotnet add package SaasStack.AspNetCore` and there will not be one until it is
published. Use it one of two ways:

```xml
<!-- In-tree: the project file, by relative path (this is what example/ does). -->
<ProjectReference Include="path/to/saas-stack/sdk/dotnet/src/SaasStack.AspNetCore/SaasStack.AspNetCore.csproj" />
```

```xml
<!-- Or pack it once and reference the .nupkg from a local feed:
     dotnet pack sdk/dotnet/src/SaasStack.AspNetCore -c Release -o ./local-feed -->
<PackageReference Include="SaasStack.AspNetCore" Version="1.0.0" />
```

It targets **`net9.0`** and takes a `FrameworkReference` on
`Microsoft.AspNetCore.App`, so it needs the ASP.NET Core shared framework — a
.NET 9 SDK to build, a .NET 9 (or newer) runtime to run. Its one package
dependency is `Microsoft.AspNetCore.Authentication.OpenIdConnect` 9.0.0.

---

## What this wraps, and what it does not

**It does not implement OIDC, on purpose.** ASP.NET Core ships
`Microsoft.AspNetCore.Authentication.OpenIdConnect`, and that handler already does
discovery, PKCE, the nonce, JWKS caching, key rotation, and the seven ID-token checks
docs/sdks.md § 14.2 lists — signature, algorithm allow-list, `iss`, `aud`/`azp`,
`exp`/`iat`/`nbf`, `nonce`, `sub`. Signature verification and key rotation are exactly
the code where a subtle bug is catastrophic and invisible, and there is no version of it
this SDK could write that would be better than the one already in the framework. Four
language-specific copies of it would be four times the risk for none of the benefit.

So the split is:

| Owned by Microsoft's handler | Owned by this SDK |
|---|---|
| Discovery and its cache | The **issuer split** (`Authority` vs `MetadataAddress`) |
| PKCE `S256`, `state`, `nonce` | The discovery-document **issuer check** |
| JWKS fetch, cache, rotation | Routing the code exchange through the **auth gateway** |
| Signature, `iss`, `aud`, `exp`, `nonce`, `sub` | Claim helpers: `AppAccess`, `HasAppAccess`, `RealmRoles` |
| RP-initiated logout | `AccountUrl` / `PlanUrl` |
| The session cookie | **How long the session lasts**: it is checked with the realm, and has an end ([below](#how-long-a-session-lasts)) |
| | Convergent **self-registration** as an `IHostedService` |
| | Defaults and options validation that fail at startup, not on the first sign-in |

The escape hatch is `options.ConfigureOpenIdConnect`, which runs last and can override
what the SDK set.

---

## 1. The issuer split — read this one

Two settings, two different hosts, and conflating them is most of the pain of
integrating with this stack.

- **`Issuer`** is what the *browser* sees: `https://auth.<domain>/realms/<realm>`. It is
  the exact string every token's `iss` must equal, and the origin the user is redirected
  to. It becomes the handler's `Authority` and its `ValidIssuer`.
- **`InternalIssuer`** is where *this process* fetches discovery from. It becomes the
  handler's `MetadataAddress`. Accepts a realm URL or a complete
  `.well-known/openid-configuration` URL. Give it the auth gateway's discovery,
  `http://auth-gateway:3000/api/v1/myapp/.well-known/openid-configuration` inside the stack's network: the gateway names itself as the
  authorization endpoint, which sends every sign-in through the consent gate.
  Discovery straight at Keycloak skips the gate without an error.

Inside the stack they are always different: a container reaches Keycloak at
`http://keycloak:8080` while tokens are issued by the public hostname, and on a laptop
the public hostname may resolve to `127.0.0.1` — i.e. to the app's own container — so
fetching the advertised URL would hang or 404.

The reason one document serves both halves: **the gateway asks Keycloak over the
internal address, and Keycloak answers discovery with front-channel URLs (logout) on its
configured public hostname and back-channel URLs (token, JWKS) on the origin it was asked
over**; the gateway sets the authorization endpoint to itself. Point `InternalIssuer` at
the gateway's internal address and the browser is sent somewhere it can resolve while the
container fetches keys over an address it can reach.

Getting this wrong does not produce a clear error. It produces a sign-in that hangs on
token exchange, or a JWKS fetch that times out on a public URL the container cannot
resolve. If `InternalIssuer` is unset, it follows `AuthGatewayUrl`; with neither, sign-ins
go straight to the realm, past the consent gate and the app's own rules.

`RequireHttpsMetadata` follows the address by default — an `http://` internal address
turns it off, anything else leaves it on. Set it explicitly to override.

### The issuer check

OIDC Discovery §4.3 says the `issuer` in the document must be the issuer it was
requested for. When discovery is fetched over an internal address the request URL and
the advertised issuer legitimately differ, so nothing downstream compares them — which
makes it this SDK's job. A mismatch throws `SaasStackException` with
`Code == IssuerMismatch` rather than becoming an opaque per-token failure later.

---

## 2. Sign-in

`AddSaasStackAuth` registers two schemes:

| Constant | Scheme | What it is |
|---|---|---|
| `SaasStackDefaults.CookieScheme` | `SaasStack.Cookies` | the signed-in session |
| `SaasStackDefaults.AuthenticationScheme` | `SaasStack` | the OIDC handler |

Defaults it sets: authorization-code flow, PKCE on, nonce on, scopes
`openid profile email`, `SaveTokens` on (the access token is what PayGate wants, the ID
token is the logout hint), `MapInboundClaims` off so claims keep their protocol names
(`sub`, `email`, `app_access_<app>`), an RS/PS/ES algorithm allow-list — `none` and
`HS*` are refused, because with `HS256` accepted the client secret becomes a
token-forging key — and, on a plain-http dev origin, `SameSite=Lax` correlation and
nonce cookies so the sign-in does not die on "Correlation failed".

The three routes an app writes:

```csharp
app.MapGet("/auth/login", (string? returnTo) => Results.Challenge(
    new AuthenticationProperties { RedirectUri = returnTo ?? "/" },
    [SaasStackDefaults.AuthenticationScheme]));

// Both schemes: this app's cookie AND the realm. An IdP logout that fails
// must not leave the user still signed into the app.
app.MapGet("/auth/logout", () => Results.SignOut(
    new AuthenticationProperties { RedirectUri = "/" },
    [SaasStackDefaults.CookieScheme, SaasStackDefaults.AuthenticationScheme]));

app.MapGet("/auth/signed-out", () => Results.Redirect("/"));
```

`returnTo` comes from a link that anybody can write, and ASP.NET Core redirects to
`RedirectUri` as it stands. So the SDK reduces it to a path of your app before the
redirect, read the way a browser reads it: an address on `AppUrl`'s origin, or on the
host of the request, is taken for its path, and anything else becomes `/`. To send users
to another site after a sign-in, set `context.ReturnUri` in
`ConfigureOpenIdConnect` → `Events.OnTicketReceived`, from a list of your own. An app that
keeps the path somewhere else calls `StackUrls.SafeReturnTo(path)` itself.

RP-initiated logout sends `id_token_hint` (which lets the realm skip its confirmation
page) and `client_id` — Keycloak ignores `post_logout_redirect_uri` with neither.

### How long a session lasts

The session is a cookie that holds the signed-in user, and the stack cannot reach into
it. On its own it would go on for as long as it is used, also for a person who was
suspended, deleted or signed out everywhere. So the SDK asks:

- When the access token has ended, five minutes by the realm's default, the next request
  exchanges the refresh token. If the realm says that the session is over
  (`invalid_grant`), it is over here, and the user signs in again. Realm roles and
  `app_access_*` markers that were taken away leave the principal; new ones come with the
  next sign-in. `HttpContext.GetTokenAsync("access_token")` always gives a token that
  PayGate still takes.
- A rate limit, a timeout or an error is no answer. The session goes on, the SDK asks
  again after 30 seconds, and gives up after an hour.
- Ten hours after the sign-in a session ends, however much it was used. That is how long
  the realm keeps its own (`options.SessionLifetime`).
- A session that is not used ends with the realm's idle time, 30 minutes by default: the
  next request leads to the sign-in page. To allow longer breaks, raise the realm's SSO
  session idle time.

This costs one request to the token endpoint per active session and five minutes, shared
by all requests that arrive meanwhile. The auth gateway takes 100 requests a minute from
one address, sign-ins included: enough for about 400 people who use the app at the same
time. An app with more turns the question off and relies on the ten hours and on the
[suspension webhook](../../docs/gdpr.md#suspend-user-endpoint-optional).

`options.RefreshSession = false` turns it off. The
check goes around the `OnValidatePrincipal` you set in `ConfigureCookie`, and it needs the
tokens (`SaveTokens`, on by default). An app whose client proves itself by something other
than a secret, such as `private_key_jwt`, turns it off and checks the session itself.

### Through the auth gateway

Set `AuthGatewayUrl` and the code exchange goes to
`<gateway>/api/v1/<appId>/protocol/openid-connect/token` instead of straight to the
realm. That is what makes per-app registration control work: the gateway refuses a user
your app has never seen when `acceptNewUsers` is false, and otherwise stamps
`app_access_<appId>`. It proxies the realm's own response verbatim, so the ID token
still validates against the realm's keys and nothing else changes. Discovery is fetched
from the gateway as well, unless `InternalIssuer` names another address, and an
`InternalIssuer` at the gateway brings the code exchange along: naming the gateway once is
enough for both halves of a sign-in. JWKS and the end-session endpoint stay as the realm
answered.

A refusal there is `403` with `access_denied`: registration is closed for your app, not
a wrong password.

---

## 3. Self-registration

Deploying the app is enough. It declares itself on every start, and auth, billing,
licensing and MCP are configured from what it declares.

```csharp
// ONE configure function, used for the handler and for the declaration, so the
// redirect URI that is declared and the one that is sent are built from the same
// values. This is the whole point of FromAuthOptions; see below.
void ConfigureAuth(SaasStackAuthOptions o)
{
    o.Issuer         = "https://auth.example.com/realms/saas-stack";
    o.InternalIssuer = "http://auth-gateway:3000/api/v1/myapp/.well-known/openid-configuration";
    o.AuthGatewayUrl = "http://auth-gateway:3000";
    o.ClientId       = "myapp-app";
    o.AppId          = "myapp";
    o.AppUrl         = "https://myapp.example.com";   // the redirect URI is built from this
}

builder.Services.AddSaasStackAuth(ConfigureAuth);

var authOptions = new SaasStackAuthOptions();
ConfigureAuth(authOptions);

builder.Services.AddSaasStackRegistration(options =>
{
    options.PlatformUrl = "https://platform.saas-stack.example.com";
    options.AdminKey    = platformAdminKey;      // the operator's, from a secret store
    options.Declaration = new AppDeclaration
    {
        DisplayName = "My App",
        Billing = new BillingDeclaration
        {
            TierAfterRegistration = "free",
            Tiers =
            [
                new TierDeclaration { Key = "free", DisplayName = new Dictionary<string, string> { ["en"] = "Free" } },
                new TierDeclaration
                {
                    Key = "pro",
                    DisplayName = new Dictionary<string, string> { ["en"] = "Pro" },
                    MonthlyPrice = "9.00", AnnualPrice = "90.00", Currency = "EUR",
                },
            ],
        },
    }.FromAuthOptions(authOptions);   // derives app_id + redirect URIs from the sign-in config
});
```

**Three rules, and all three are about restraint.**

*It never blocks startup and never fails it.* `StartAsync` hands the work to a
background task and returns; every failure — including one thrown by your own
`OnRegistered` callback — is logged and swallowed. A stack that is briefly unreachable
must not stop the app from serving. The declaration is convergent, so the next restart
makes it true again.

*It declares only what the app alone knows.* `AppDeclaration` has no
`identityProviders`, no `passwordPolicy`, no `mfa` and no `registrationEnabled`. The
platform API rejects all four with `400 REALM_WIDE_SETTING`: they belong to the
operator and the *shared realm*, so an application cannot overwrite them on restart.
They are missing from the model by design, not by omission.

`Theme` and `Email.Smtp` are **not** in that group. Neither is realm-wide: in shared-realm mode the
stack stores an app's theme as attributes on that app's OWN OIDC client, and an app's
SMTP block on that app's own record, where paygate reads it to decide which relay to
submit that app's mail through. Both are modelled:

```csharp
Theme = new ThemeDeclaration { PrimaryColor = "#f59e0b", LogoUrl = "https://myapp.example.com/logo.svg" },
Email = new EmailDeclaration
{
    BrandName = "My App",
    // The app's OWN relay — the only way mail from the app's domain passes SPF and
    // DKIM, since the platform's relay is not authorised for it.
    Smtp = new SmtpDeclaration
    {
        Host = "smtp.myapp.example.com",
        From = "no-reply@myapp.example.com",   // an ADDRESS, not a display name
        User = "myapp",
        Password = smtpPassword,               // sealed by the stack; OMIT it to keep the stored one
    },
},
```

Omit a block to keep what is stored — convergence merges — which is exactly what a boot
with no SMTP password to hand should do. A `Gdpr` block that is declared replaces the
stored one, so name every address the app has. That includes `SuspendUserUrl`, where the
stack tells the app that the operator has suspended a user.

*It declares a catalogue with amounts, never a provider price id.* The stack creates the
product in the payment processor from the amount; a tier with no amount creates none,
which is how a free tier declares itself. `SaasStackRegistrationOptions.Validate()` —
which `AddSaasStackRegistration` calls for you at configuration time, so this is a
startup exception and not a 400 in a background log — rejects a `MonthlyPrice` that is
not a decimal, because a pasted `price_1Qxyz…` would otherwise be accepted as a string
and priced at nothing. It checks the whole declaration, not only the money: the app id's
shape, at least one absolute redirect URI, an MCP block with at least one scope,
`GraceMonths` in 0–60, and an `Email.Smtp` with a host and a real from-address.
`AppDeclaration` itself has no `Validate`.

The declaration is **convergent**: safe on every boot. The platform API merges the
config block, so an omitted section keeps its stored value — which is why omitting
`Licensing` is safe and setting it to an empty object is not.

**Selling to consumers** adds a few fields, each left off the wire while null:

```csharp
Billing = new BillingDeclaration
{
    TierAfterRegistration = "free",
    // Days before a renewal the reminder goes out; null keeps the stack default
    // (14 yearly, none monthly), 0 switches it off. Yearly 0–90, monthly 0–27.
    RenewalReminder = new RenewalReminderDeclaration { YearlyDays = 14, MonthlyDays = 0 },
    // Told when a user's entitlement changes, signed with the GDPR webhook secret.
    EntitlementWebhookUrl = "https://myapp.example.com/hooks/entitlement",
    Tiers =
    [
        new TierDeclaration { Key = "plus", DisplayName = new Dictionary<string, string> { ["en"] = "Plus" },
                              AnnualPrice = "49.99", OneTimePrice = "149.99" },   // once = unlocked for good
        new TierDeclaration { Key = "plus-code", DisplayName = new Dictionary<string, string> { ["en"] = "Plus (code)" },
                              AnnualPrice = "24.99", Listed = false },            // off the public price list
    ],
},
Email = new EmailDeclaration
{
    DefaultLocale = "de",   // one of StackMail.Locales: en, de, fr, es
    Templates = new Dictionary<string, EmailTemplateDeclaration>
    {
        ["subscription.started"] = new()
        {
            Subject = TemplatePart.PerLanguage(new Dictionary<string, string> { ["de"] = "Willkommen", ["en"] = "Welcome" }),
            Text = "…",     // a plain string is one text for every language
        },
    },
},
Consents = [new ConsentDeclaration { Key = "terms", Version = "3", Url = "https://myapp.example.com/terms",
                                     DocumentUrl = "https://myapp.example.com/terms-v3.pdf" }],   // https only
Stores = new StoresDeclaration
{
    Apple = new AppleStoreDeclaration
    {
        BundleId = "com.example.app", IssuerId = issuerId, KeyId = keyId,
        PrivateKey = appleP8,                 // null keeps the stored key
        Products = new Dictionary<string, StoreProductsDeclaration> { ["plus"] = new() { Yearly = "plus.yearly", Once = "plus.once" } },
    },
    Google = new GoogleStoreDeclaration
    {
        PackageName = "com.example.app",
        ServiceAccountJson = playServiceAccount,   // null keeps the stored one
        Products = new Dictionary<string, StoreProductsDeclaration> { ["plus"] = new() { Yearly = "plus_yearly" } },
    },
},
```

A mail template part is a `TemplatePart`, written by its `JsonConverter` as a JSON
string (`TemplatePart.AllLanguages`, or any plain `string` through the implicit
conversion) or a `{lang: text}` object (`TemplatePart.PerLanguage`, or a
`Dictionary<string, string>`); a language the map leaves out gets the stack's own
wording, never the app's text in another. `StackMail.TemplateKeys` lists the 19 mails
the stack ships, including `subscription.renewal_upcoming`,
`subscription.cancellation_received` and `purchase.lifetime`. `Validate()` refuses an
unknown template key, a mail language outside the four, a reminder outside its range, a
non-https `DocumentUrl`, a store without its ids, a product entry naming none of
`Monthly`/`Yearly`/`Once`, and a product for a tier the declaration does not carry. The
store secrets (`PrivateKey`, `ServiceAccountJson`, `PushToken`) are sealed by the stack
and never returned; this SDK never logs them.

`AppDeclaration.FromAuthOptions(auth)` (an extension in `AppDeclarationBuilder`)
derives `app_id`, the callback URI, the signed-out URI and the web origin from
`AppUrl`, `CallbackPath`, `SignedOutCallbackPath` and `EffectiveAppId` — the same four
values the sign-in handler joins to build the URI it actually sends. That is only true
if you hand it the same values: `AddSaasStackAuth` builds its own
`SaasStackAuthOptions` internally, so pass **one configure function** to both, as in the
snippet above. Two hand-written copies of the same settings are exactly the drift this
exists to prevent, and it throws `SaasStackException(InvalidOptions)` when `AppUrl` is
unset, because nothing else knows the app's public origin before a request exists. Registered redirect URIs are written once
at onboarding and a later domain change does not revisit them; a mismatch is Keycloak's
`Invalid parameter: redirect_uri` before your app sees anything.

### The client secret

On the **first** registration the response carries the OIDC client secret and the
platform API key. On every later (converging) call it does not — the key is issued
exactly once, so `IsFirstRegistration` is false and `ApiKey` is null. That is a normal
outcome, never an error.

**You do not have to plumb the secret through yourself.** `AddSaasStackRegistration`
registers a singleton `StackClientSecretProvider`, and the hosted service publishes the
discovered secret to it; the sign-in handler reads it at request time through the OIDC
event model, which is why the SDK can hand a secret to a handler whose options were
bound before the app existed. It is this SDK's answer to `sdk/go`'s
`Config.ClientSecretFunc` and Python's callable `client_secret` — ASP.NET Core's
`OpenIdConnectOptions.ClientSecret` is a plain `string` with no `Func<string>` overload,
so a callable option is not available. The effect is that an app runs from a **cold
start**: no `ClientSecret` configured, no restart, and a sign-in that arrives while the
registration is still in flight waits for it (`GetAsync`, bounded by
`SaasStackRegistrationOptions.Timeout`) instead of failing with `unauthorized_client`.

Inject it if you want to read it yourself:

```csharp
app.MapGet("/internal/ready", (StackClientSecretProvider secrets) =>
    Results.Ok(new { registered = secrets.HasSecret }));
```

`OnRegistered` is then only for what the app wants to do with the outcome itself —
storing the platform API key, which is issued exactly once. Do not log either value.

---

## 4. Helpers

Claims, as `ClaimsPrincipal` extensions:

```csharp
StackUser user            = User.GetStackUser();   // Subject, Email, EmailVerified, Name, …
IReadOnlyList<string> apps = User.AppAccess();      // ["admin-portal", "example"]
bool member                = User.HasAppAccess("example");
IReadOnlyList<string> roles = User.RealmRoles();    // out of Keycloak's realm_access.roles
```

`app_access_<appId>` is the stack's own marker, stamped by the auth-gateway the first
time an authorization-code exchange for that app succeeds. In shared-realm mode it —
not realm membership — is what separates *a user of this app* from *a user of the stack
who has never heard of it*. **Two cautions:**

- It is **presence, not value**. The gateway writes `"1"`; nothing reads it. Do not test
  the value for truthiness.
- **It is in the ID token** for any app registered through the stack: onboarding gives
  that app's own OIDC client a mapper for its own `app_access_<appId>`, in the ID token
  and userinfo. Your token therefore carries your access and nothing about other apps.
- **Two cases where it is still absent**, both of which fall back to the gateway
  (`GET /api/v1/<appId>/users/<userId>/attributes`): a client created before the mapper
  existed — it gains it on the app's next registration — and a user's very FIRST sign-in
  to your app, because the gateway stamps the attribute after it has proxied that token
  response, so the first ID token predates it and the next one carries it.

`MapRealmRolesToRoleClaims` (on by default) also flattens realm roles into ordinary role
claims, so `[Authorize(Roles = "…")]` and `User.IsInRole` work.

Links, from the injected `SaasStackLinks`:

```csharp
links.AccountUrl()         // password, sessions, MFA, personal data, export, deletion
links.PlanUrl()            // current plan, upgrades, invoices, credit balance
links.CancelUrl()          // …/apps/<appId>/cancel — the § 312k BGB cancellation page, no sign-in
links.DeleteAccountUrl()   // …/account/delete?app=<appId> — the stack's cross-app erasure
```

All four are also available as static `StackUrls.AccountUrl` / `StackUrls.PlanUrl` /
`StackUrls.CancelUrl(portal, appId, lang)` / `StackUrls.DeleteAccountUrl(portal, appId,
lang)` if you have the strings rather than the options.

`CancelUrl` belongs in the footer as "Verträge hier kündigen" / "Cancel contracts here":
German law asks for exactly that label on a link that is always reachable, and the page
works without a sign-in, in English, German, French and Spanish. `DeleteAccountUrl` is
what App Store rule 5.1.1(v) asks an app to offer from inside it — the stack's deletion,
which asks every app the person uses to delete first, not Keycloak's identity-only
`delete_account`; a signed-out visitor signs in first and lands back on it. Both take an
optional `lang` (`en`, `de`, `fr`, `es`); left off, the page negotiates. Both use the
same portal origin as `PlanUrl`, so the `PortalBaseUrl` caution below applies to them too.

**`PlanUrl` needs `PortalBaseUrl` set.** It is the stack portal's public origin
(`https://auth.<domain>`), and left unset it falls back to the *origin of `Issuer`*.
That fallback is right only when the portal and the realm share a hostname; where they
do not, every plan link silently points at the wrong host — there is no error, because
nothing here can tell a wrong origin from a right one. Set it explicitly unless you have
checked that they match. `AccountUrl` fills in the `referrer` pair
automatically, which is what draws the "Back to <app>" link and picks up your branding —
Keycloak silently drops `referrer_uri` unless it matches a registered redirect URI, so a
missing back-link means your `AppUrl` is not covered by what the client was onboarded
with.

---

## 5. Errors

`SaasStackException` carries a `SaasStackErrorCode`: `InvalidOptions`,
`DiscoveryFailed`, `IssuerMismatch`, `RegistrationFailed`. It covers only what this SDK
owns — the flow itself raises the handler's own exceptions, which is where a failed
sign-in is diagnosed.

Options are validated at `AddSaasStackAuth` / `AddSaasStackRegistration` time, so a
misconfiguration is a startup exception with a readable message rather than a 500 inside
a redirect the user cannot see. A blank string counts as *unset*, not as invalid,
because that is what a configuration binder produces for an unfilled key.

---

## 6. Concurrency, timeouts and caches

**Concurrency.** Everything this SDK registers is a singleton and is safe to use from
any request thread: `SaasStackAuthOptions` is read-only after `Validate`,
`SaasStackLinks` is stateless, `StackConfigurationManager` delegates to the handler's own
thread-safe configuration manager, and `StackClientSecretProvider` is published to once
(a `TaskCompletionSource` plus a `volatile` field, so reading it is lock-free). The
hosted service registers on one background task and never touches the request path.

**Timeouts.**

| Knob | Covers | Default |
|---|---|---|
| `SaasStackRegistrationOptions.Timeout` | one `POST /api/v1/apps` attempt | 30 s |
| the same value | how long a cold-start sign-in waits for the secret (`StackClientSecretProvider.WaitTimeout`) | 30 s |
| `OpenIdConnectOptions.BackchannelTimeout`, via `ConfigureOpenIdConnect` | discovery, JWKS and the code exchange | Microsoft's; this SDK does not change it |

Getting the issuer split wrong does not produce a clear error, it produces a **hang** —
a JWKS or discovery fetch to a host this container cannot reach. That request is the
handler's, so its deadline is the handler's too:

```csharp
options.ConfigureOpenIdConnect = oidc => oidc.BackchannelTimeout = TimeSpan.FromSeconds(10);
```

Waiting longer for the client secret than one registration attempt can take is waiting
for nothing, which is why `WaitTimeout` is bound to `Timeout` rather than configured
separately.

**Caches.** Discovery and the JWKS belong to the handler's `ConfigurationManager`, which
this SDK wraps but does not replace, so Microsoft's defaults apply: the document is
refetched automatically every **12 hours**, and a `RequestRefresh` (which the handler
issues when a token names an unknown signing key) is honoured at most once every
**5 minutes**. Both are settable through `ConfigureOpenIdConnect`:

```csharp
options.ConfigureOpenIdConnect = oidc =>
{
    oidc.AutomaticRefreshInterval = TimeSpan.FromHours(1);
    oidc.RefreshInterval = TimeSpan.FromMinutes(1);
};
```

The issuer check and the gateway token-endpoint override are applied to the document on
every read, so they survive a refresh.

---

## 7. The example

`example/SaasStack.Example` is a runnable minimal ASP.NET Core app: it signs in, shows
the user's claims and links to the account and plan pages.

```bash
export ASPNETCORE_URLS=http://localhost:5080
export SaasStack__AdminKey=<PLATFORM_ADMIN_KEY>        # to self-register the FIRST time
export SaasStack__AppKey=<the apiKey that registration returned>   # every boot after that; the master key can then go
export SaasStack__ClientSecret=<from the first registration>
dotnet run --project example/SaasStack.Example
```

Defaults in `appsettings.json` point at the local dev stack
(`*.saas.localtest.me:8080`). It exposes `/` (HTML) and `/me` (JSON), plus
`/auth/login`, `/auth/logout` and `/auth/signed-out`.

---

## 8. Build and test

```bash
dotnet build SaasStack.sln
dotnet test  test/SaasStack.AspNetCore.Tests
```

The tests cover the registration payload shape (including what must be *absent* from
it), the URL helpers, options validation, the claim helpers and the configuration-manager
wrapper. There are deliberately no tests re-testing Microsoft's handler.

---

## 9. Siblings

`packages/oidc` (Node), `sdk/go`, `sdk/python` and this. The *concepts* carry across all
four — `appAccess` / `AppAccess`, `hasAppAccess` / `HasAppAccess`, `accountUrl` /
`AccountUrl`, `planUrl` / `PlanUrl`, the issuer-vs-discovery split under whatever the
local spelling is, and a convergent self-registration that cannot fail startup. docs/sdks.md
§ 14.2 is the wire-level contract all four implement.

They are **not** four spellings of one API, and this one is the furthest from the other
three, because it wraps a framework handler rather than driving the flow itself. What
differs:

| | .NET | Node | Go | Python |
|---|---|---|---|---|
| Error type | `SaasStackException` with `SaasStackErrorCode` — `InvalidOptions`, `DiscoveryFailed`, `IssuerMismatch`, `RegistrationFailed` only | `OidcError.code`, 15 string codes | `*stack.Error` with `ErrorCode`, 15 string codes | `OidcError.code`, 13 string codes, plus `RegistrationError` |
| A failed sign-in | the OpenID Connect handler's own exceptions, surfaced through `OnRemoteFailure` | `authorization_error` / `token_request_failed` / … | the same codes | the same codes |
| A failed registration | `RegistrationOutcome.Error`, never thrown | `registration_failed` | `registration_failed` | `RegistrationError` |
| The client secret from a registration | `StackClientSecretProvider` (waits, bounded) | `clientSecret()` awaits | `bg.ClientSecret()` returns `""` at once | your callable, filled by `on_success` |
| Discovery URL | realm base **or** full well-known URL | either | either | either |

An operator grepping logs across services should expect
`invalid_config` (Go), `invalid_declaration` (Node) and `InvalidOptions` (.NET) to mean
the same thing, and Python to raise `ValueError` for it instead.
