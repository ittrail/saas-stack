# `@saas-stack/oidc` — the stack's sign-in and self-registration, for Node

A Node app on the IT-Trail SaaS Stack should write neither sign-in nor
onboarding. This package is both, with **no runtime dependencies**: discovery,
PKCE and JWS verification are `node:crypto` and `fetch`.

```ts
import {
  OidcClient, Registrar, objectStore, isOidcError, decodeJwtPayload, isExpiring,
} from '@saas-stack/oidc';
```

- **Sign-in** — discovery with the issuer checked, an authorization URL carrying
  `state`, `nonce` *and* PKCE `S256`, one-shot callback handling, real ID-token
  validation, refresh, and RP-initiated logout.
- **Self-registration** — a convergent `POST /api/v1/apps` that is safe to call
  on every boot, never blocks startup, and declares only what the app itself
  owns.

It is the sibling of [`sdk/go`](../../sdk/go/README.md),
[`sdk/python`](../../sdk/python/README.md) and
[`sdk/dotnet`](../../sdk/dotnet/README.md). The wire-level flow all four
implement is [docs/sdks.md § 14.2](../../docs/sdks.md#142-sign-in-packagesoidc); where the
four differ, "[Siblings](#siblings)" at the bottom says so rather than pretending
they do not.

## What this writes, and what it does not

It is deliberately small, and everything in it is stack-specific:

| | |
|---|---|
| **The issuer split** | `issuer` (what the browser sees) vs `discoveryUrl` (what this process can reach). A first-class option, because getting it wrong is most of the pain of integrating here. |
| **state / nonce / PKCE** | Minted, stored one-shot, and **checked** — behind a two-method store, so no session library is imposed. |
| **ID-token validation** | Signature against the realm's JWKS, an RS/PS/ES allow-list, `iss`, `aud`, `azp`, `exp`/`nbf`, `nonce` and a non-empty `sub`. Every one is a rejection, not a warning. |
| **The gateway token endpoint** | `tokenEndpoint`, which is what makes per-app registration control and the `app_access_<appId>` stamp work. |
| **Self-registration** | A convergent `POST /api/v1/apps` client that is safe on every boot and never blocks or fails startup. |
| **The two links you owe your users** | `accountUrl` and `planUrl`. Neither is a page you build. |
| **One error taxonomy** | `OidcError.code`. |

There is no JWS library under it, because there is no dependency at all: RS/PS/ES
verification is `crypto.verify` over the key material in the realm's JWKS. That
is the one place a subtle bug would be catastrophic and invisible, so it is also
the most heavily tested part of `test/oidc.test.ts` — including a token signed by
an attacker's key of exactly the realm key's shape.

## Install

`packages/oidc` is `"private": true` and is **not published to npm**, so
`npm install @saas-stack/oidc` does not work and will not start working on its
own. Requires **Node 24.22.1+** (the repo's engine floor: older versions have a flaw in
the Brotli decoder that `fetch` uses).

- **In this repo**: it is an npm workspace. `npm install` at the root links it
  and `import { OidcClient } from '@saas-stack/oidc'` resolves.
- **In a containerised app**: build it in a stage
  (`npx tsc --project packages/oidc/tsconfig.json`) and copy
  `packages/oidc/package.json` plus `packages/oidc/dist` into
  `node_modules/@saas-stack/oidc`. The build emits `.d.ts` beside the `.js`, and
  the package's `exports["."].types` points at `./dist/index.d.ts`, so a
  TypeScript consumer of that copy gets types. `admin-portal/Dockerfile` builds
  it that way.
- **Outside this repo**: vendor `src/`, or publish to a private registry. It is
  a few hundred lines with no dependencies.

## Sign-in

```ts
const oidc = new OidcClient({
  // What the BROWSER sees, and therefore the `iss` on every token.
  issuer: `${KEYCLOAK_PUBLIC_URL}/realms/${REALM}`,

  // The GATEWAY's discovery, over an address YOUR PROCESS can reach: the
  // internal http://auth-gateway:3000 inside the stack's network, the public
  // https://auth-gw.saas-stack.<domain> from anywhere else. It names the
  // gateway as the authorization endpoint, which sends every sign-in through
  // the consent gate and the account selector; discovery straight at Keycloak
  // skips both without an error. See "The issuer split" below.
  discoveryUrl: `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/.well-known/openid-configuration`,

  clientId: `${APP_ID}-app`,
  clientSecret: registration.clientSecret, // a function is allowed; see below
  redirectUri: `${APP_URL}/auth/callback`,

  // REQUIRED too: the code exchange goes through the gateway, not straight to
  // the realm. It refuses a user your app has never seen when `acceptNewUsers`
  // is false, refuses one who has not accepted the current terms, and
  // otherwise stamps `app_access_<appId>`. It proxies the realm's own response,
  // so the ID token still validates against the realm's keys.
  tokenEndpoint: `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/protocol/openid-connect/token`,
});
```

The constructor makes **no network call**: discovery happens on first use, so an
app can start while the realm is still coming up, and a failed discovery is not
cached.

```ts
app.get('/auth/login', async (req, res) => {
  const { url } = await oidc.createAuthorizationRequest(objectStore(req.session), {
    returnTo: '/dashboard',
  });
  res.redirect(url);
});

app.get('/auth/callback', async (req, res) => {
  try {
    const result = await oidc.handleCallback(objectStore(req.session), req.query);
    req.session.user = result.user;                       // sub, email, name, …
    req.session.accessToken = result.tokens.access_token; // what PayGate wants
    req.session.refreshToken = result.tokens.refresh_token;
    req.session.idToken = result.tokens.id_token;         // the logout hint
    res.redirect(result.transaction.returnTo ?? '/');
  } catch (err) {
    if (!isOidcError(err)) throw err;
    // Decide on the CODE, never on the message.
    if (err.code === 'invalid_state') return res.status(400).send('This sign-in link is stale. Start again.');
    if (err.code === 'token_request_failed') {
      // `access_denied` + 403 from the gateway means registration is closed for
      // your app — not that the user typed the wrong password.
      return res.status(403).send(err.oauthErrorDescription ?? 'Sign-in refused');
    }
    return res.status(500).send('Sign-in failed');
  }
});

app.get('/auth/logout', async (req, res) => {
  const url = await oidc.logoutUrl({ postLogoutRedirectUri: `${APP_URL}/`, idTokenHint: req.session.idToken });
  req.session.destroy(() => res.redirect(url)); // yours FIRST: an IdP logout that
});                                             // fails must not leave the user in
```

The logout target must be on your client's post-logout list — declare it as
`auth.postLogoutRedirectUris` when registering, or use one of your
`redirectUris`, which the stack allows when you declare none. Keycloak refuses
anything else and then ends nothing.

`handleCallback` consumes the transaction, checks `state`, exchanges the code
with the PKCE verifier, and validates the ID token. `returnTo` comes back on
`result.transaction`; the package never redirects to it, because only your app
knows what a safe destination looks like.

Keeping the access token fresh, which is what PayGate calls need:

```ts
const payload = decodeJwtPayload(req.session.accessToken); // an UNVERIFIED read of a
if (isExpiring(payload, 30)) {                             // token you only CARRY
  const t = await oidc.refresh(req.session.refreshToken);
  req.session.accessToken = t.access_token;
  req.session.refreshToken = t.refresh_token;              // Keycloak rotates it
}
```

`decodeJwtPayload` verifies nothing and must never be used on a token that
arrived from a user. It exists for the one honest case above.

### Where the transaction lives

`state`, `nonce` and the PKCE verifier are one-shot secrets that must survive the
round trip to the IdP and no longer. `TransactionStore` is two methods, so you
back it with whatever you already have:

```ts
objectStore(req.session)          // a session you already have
new MemoryTransactionStore()      // tests, and single-replica apps with no session
```

`take` is destructive and must stay that way: a transaction that can be read
twice is a transaction that can be replayed. Both built-in stores consume the
slot even when the state does not match, so a replayed callback finds nothing
even if the first attempt failed. `MemoryTransactionStore` is process-local — a
login started on one replica cannot be finished on another.

## The issuer split

The public issuer your app advertises and the URL your process can actually
reach are **two settings**, and on this stack they are almost never the same
string.

The gateway asks Keycloak for its document over the internal address. Keycloak
answers with **front-channel** URLs (logout) on its configured public hostname and
**back-channel** URLs (token, JWKS) on the origin it was asked over, and the gateway
sets the authorization endpoint to itself. That is exactly what you want: point
`discoveryUrl` at the gateway's internal address and one document gives both halves
correctly — the browser is sent to a hostname it can resolve, and your process
fetches keys over a hostname it can reach. Here is the answer from inside the stack's
network:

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

`discoveryUrl` takes **either the realm base or the full well-known URL** — the
suffix is appended when it is missing, as in `sdk/go` and `sdk/dotnet`. Whatever
you pass, the `issuer` in the document is still checked against `issuer`, so this
cannot be used to trust a different realm by accident: a mismatch is
`issuer_mismatch` and the client refuses to work.

Getting this wrong does not produce a clear error, it produces a **hang** — a
JWKS fetch to a host this container cannot reach. `timeoutMs` (below) is what
turns that into an error.

Omit `discoveryUrl` only when your app reaches Keycloak on the same URL the
browser does.

## Self-registration

Deploying the app is enough: it announces itself on every start, and auth,
billing, MCP, licensing and mail are configured from what it declares. Nobody
opens the admin portal to wire up a new instance.

```ts
const registrar = new Registrar({
  platformUrl: PLATFORM_URL,             // https://platform.saas-stack.<domain>
  // The FIRST registration is the operator's: PLATFORM_ADMIN_KEY creates the
  // app and the response carries the app's own `apiKey`, which has the
  // `register` scope. From then on the app runs on that key alone -- it can
  // declare this app and nothing else -- and the master key leaves its
  // environment. When both are set the app key is used.
  appKey: process.env.SAAS_STACK_APP_KEY,
  adminKey: process.env.PLATFORM_ADMIN_KEY,
});

const registration = registrar.registerInBackground({
  appId: 'my-app',
  displayName: 'My App',
  auth: {
    // Built from the same value the login route redirects with, so a declared
    // URI and a used URI cannot disagree.
    redirectUris: [`${APP_URL}/auth/callback`],
    webOrigins: [APP_URL],
  },
  billing: {
    tierAfterRegistration: 'free',
    tiers: [
      { key: 'free', displayName: { en: 'Free' } },
      { key: 'pro', displayName: { en: 'Pro' }, monthlyPrice: '9.00', annualPrice: '90.00', currency: 'EUR', featured: true },
    ],
  },
});

// The secret is learned from the registration AFTER the client is built, so it
// is passed as a function rather than captured.
const oidc = new OidcClient({ /* … */ clientSecret: registration.clientSecret });
```

Three properties, all deliberate:

- **Convergent.** Safe — and intended — on every boot. The stack creates what is
  missing and brings what exists in line with the declaration, so a redeploy with
  a new callback URL updates the realm client instead of doing nothing. An
  omitted block keeps its stored value, which is why `omitUnset` drops unset keys
  rather than sending `null`: an app that sent `null` for `licensing` would erase
  its own entitlements on its next restart.
- **Never blocks, never fails startup.** `registerInBackground` returns
  immediately and `done` never rejects; a failure — including a malformed
  declaration, which will never converge on its own — is logged and the app
  serves anyway.
- **It declares only what the app alone knows.** Identity providers, password
  policy, MFA and realm registration are realm-wide settings shared with every
  other app; an app that declared them would overwrite an operator's choice on
  every restart. The stack's API accepts those fields — **`AppRegistration` gives
  you nowhere to put them**, and because it is an interface, TypeScript's
  excess-property check rejects an object literal that tries. (`email.smtp` is
  *not* one of these: an app's mail server is stored on that app's own record.)

And the money rule: a tier declares an **amount** (`'9.00'`), never a hand-made
provider price id. `Amount` is `` `${number}` ``, so `'price_1Qxyz'` does not
type-check, and it is refused again at runtime for values that never met the
compiler.

`registration.clientSecret()` **awaits** the in-flight registration rather than
returning `''` early, so a sign-in arriving during a cold start waits for the
secret instead of failing with `unauthorized_client`. The attempt has its own
timeout, so it always settles.

`registration.apiKey()` is the platform API key, and it is issued on the **first**
registration only: a converging call answers with no `apiKey` at all, because the
key is not reissued. `undefined` there means "already registered", never an
error — store the key the one time you are given it.

## Helpers

```ts
readUser(result.claims)                       // sub, email, email_verified, name, …
appAccess(result.claims)                      // ['my-app', …]
hasAppAccess(result.claims, 'my-app')         // presence, NOT value
realmRoles(result.claims)                     // out of realm_access.roles

accountUrl(issuer, { referrer: CLIENT_ID, referrerUri: APP_URL })
planUrl(PORTAL_BASE_URL, APP_ID)
```

`app_access_<appId>` is the stack's own marker, stamped on the Keycloak user by
the auth-gateway the first time an authorization-code exchange for that app
succeeds. In shared-realm mode every app's users live in one realm, so this
attribute — not realm membership — separates *a user of your app* from *a user of
the stack who has never heard of you*. Three rules:

- It is **presence, not value**. The gateway writes `"1"`; nothing reads it.
- **It is in the ID token** for any app registered through the stack: onboarding
  gives that app's own OIDC client a mapper for its own `app_access_<appId>`, in
  the ID token and userinfo. Your token carries your access and nothing about
  other apps.
- **Two cases where it is still absent**, and both fall back to the gateway: a
  client created before the mapper existed (it gains it on the app's next
  registration), and a user's very FIRST sign-in to your app — the gateway stamps
  the attribute after it has proxied that token response, so the first ID token
  predates it and the next one carries it. The fallback is
  `GET /api/v1/<appId>/users/<userId>/attributes`; pass that map to `appAccess` /
  `hasAppAccess`, which is why they take a loose record.

`accountUrl`'s `referrerUri` must match one of the client's registered redirect
URIs or Keycloak silently drops it, and the "Back to <app>" link never appears.

## Concurrency, timeouts and caches

**Concurrency.** One `OidcClient` per process is the intended shape: the
discovery document and the key set are cached on it. Concurrent calls are safe
and are *coalesced* — a second `metadata()` while the first is in flight awaits
the same promise rather than making a second request. The cached state lives in
the instance, so a `worker_threads` worker has its own client and its own caches;
nothing here is shared across threads or replicas. `Registrar` holds no mutable
state; a `BackgroundRegistration` settles once and can be read from anywhere.

**Timeouts.**

| Knob | Covers | Default |
|---|---|---|
| `OidcClientConfig.timeoutMs` | discovery, JWKS, and the token endpoint on an exchange or a refresh | 10 000 ms |
| `RegistrarConfig.timeoutMs` | one `POST /api/v1/apps` attempt | 30 000 ms |

`fetch` has no timeout of its own, and the failure the issuer split produces is a
hang rather than an error — a discovery or JWKS request to a hostname this
container cannot reach. Both knobs are `AbortSignal.timeout`, so the request ends
as `discovery_failed` / `token_request_failed` / `registration_failed` instead of
holding the request that started the sign-in. Lower `timeoutMs` if your realm is
on the same network; do not raise it past the patience of the browser waiting on
the callback.

**Caches.**

| What | Lifetime |
|---|---|
| The discovery document | `cacheTtlMs`, default 1 hour |
| The JWKS | `cacheTtlMs`, default 1 hour, **plus** a forced refetch when a token names a `kid` that is not in the cache |
| A forced JWKS refetch | rate-limited to once per 30 s |

A failed discovery is never cached. The forced refetch is what picks up a key
rotation without waiting out the TTL; it is rate-limited rather than gated on the
last ordinary fetch, because a flood of tokens naming unknown `kid`s looks exactly
like a rotation and must not become a flood of requests to the realm.

## Errors

One type, `OidcError`, with a machine-readable `code`. Decide on the code, never
on the message:

```
discovery_failed  issuer_mismatch  invalid_state  authorization_error
token_request_failed  invalid_id_token  unknown_signing_key  invalid_signature
invalid_issuer  invalid_audience  token_expired  invalid_nonce
unsupported_algorithm  invalid_declaration  registration_failed
```

`isOidcError(err)` narrows it; `oauthError`, `oauthErrorDescription`, `status` and
`details` carry the realm's or the gateway's own words when there are any.

## The example

`example/server.ts` is a whole app in one file: it registers itself from a cold
start — no client id, no client secret, no app in the stack — signs a user in,
shows the claims, and links to the account and plan pages.

```sh
PLATFORM_ADMIN_KEY=$(grep '^PLATFORM_ADMIN_KEY=' docker_compose_pkg_dev/.env | cut -d= -f2) \
  npx tsx packages/oidc/example/server.ts
```

## Tests

```sh
npx tsx --test packages/oidc/test/*.test.ts
npm run --workspace=packages/oidc typecheck   # types, tests and example
```

The tests cover the parts this package **owns**: the authorization request it
builds, the one-shot transaction lifecycle, every ID-token rejection (including a
token signed by a well-formed attacker key), the callback's refusals, the
registration payload shape and its money rule, the claim helpers and the URL
helpers. `typecheck` compiles the tests as well as `src`, because two of the
registrar's rules — no realm-wide fields, no provider price id — are enforced by
TYPES, and the `@ts-expect-error` directives that assert them only run there.

## Siblings

`sdk/go`, `sdk/python` and `sdk/dotnet` do the same job in their languages, and
the same *concepts* carry over: the issuer split, the one-shot transaction store,
`appAccess`/`hasAppAccess`/`realmRoles`, `accountUrl`/`planUrl`, and a convergent
self-registration that cannot fail startup. docs/sdks.md § 14.2 is the wire-level
contract all four implement.

They are **not** four spellings of one API. What actually differs:

| | Node | Go | Python | .NET |
|---|---|---|---|---|
| Config validation error | `invalid_declaration` (registrar) / `TypeError` (client) | `invalid_config` | `ValueError` | `SaasStackErrorCode.InvalidOptions` |
| Registration failure | `OidcError('registration_failed')` | `*stack.Error` `registration_failed` | `RegistrationError` (a separate type, not `OidcError`) | `RegistrationOutcome` with `Error`, not an exception |
| Client secret from a background registration | `clientSecret()` **awaits** the registration | `bg.ClientSecret()` returns `""` immediately | your callable, filled by `on_success` | `StackClientSecretProvider.GetAsync` waits, bounded by `Timeout` |
| Theme / GDPR blocks | not modelled | `ThemeDeclaration`, `GDPRDeclaration` | not modelled | `ThemeDeclaration` |
| Back-channel timeout | `timeoutMs`, 10 s | your own `http.Client` (`http.DefaultClient` has none) | `timeout_seconds`, 10 s | the handler's `BackchannelTimeout` |

`invalid_config` does not exist here and `invalid_declaration` does not exist in
Go or Python, so a log-scraper that matches on codes needs both spellings. The
sign-in codes — everything from `discovery_failed` to `unsupported_algorithm` —
*are* the same strings in Node, Go and Python; .NET reports the flow's failures as
the OpenID Connect handler's own exceptions and keeps `SaasStackErrorCode` for
what the SDK itself owns.
