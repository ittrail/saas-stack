---
title: App SDKs
nav_order: 8
---

# Integrating your SaaS app

### 14.1 What your SaaS app needs to do

Your SaaS app integrates exactly one thing:

1. **OIDC authentication** — and a Node app does not write that either:
   `packages/oidc` is the stack's sign-in, done correctly once ([§ 14.2](#142-sign-in-packagesoidc)). An app
   in any other language follows the same flow against the same endpoints,
   which [§ 14.2](#142-sign-in-packagesoidc) spells out at the wire level.

Everything else is a link. **Billing UI is optional**: the stack serves a
themed, localised [manage-my-plan page](authentication.md#hosted-user-surfaces)
for every app at `https://auth.<BASE_DOMAIN>/apps/<app_id>/plan`, so an app that
wants nothing more than "let my customers change their plan" links to that and
writes no billing screen at all. Embed the widget library ([Widget library](widgets.md)) or call PayGate
directly ([§ 14.4](#144-approach-b-direct-api-integration)) only when you want the plan controls *inside* your own product
— a pricing table on your marketing page, a credit balance in your header — and
note that everything you would embed is exactly what the hosted page already
renders.

**And one thing it must NOT build: account management.** Password changes,
sessions and devices, second factors, linked social accounts, personal-data
export and account deletion are all served by the stack's own themed account
console at `https://auth.<BASE_DOMAIN>/realms/<shared_realm>/account`. Link to
it — with `?referrer=<your-client-id>&referrer_uri=<your app url>` so it draws
a "Back to your app" link and picks up your branding — and you are done. See
[Account management and deletion](authentication.md#data-export-and-deletion),
including what account deletion does and does not remove.

### 14.2 Sign-in: `packages/oidc`

Use `packages/oidc` for the complete confidential-client flow: discovery,
one-shot `state`, `nonce`, PKCE and real ID-token verification against the realm
JWKS. Decoding an ID token's payload is not signature verification and is not a
substitute for this flow. The admin portal and demo app use the same package.

#### What the package does

- **Discovery**, cached, with the issuer in the document checked against the
  issuer you configured.
- **An authorization URL** carrying `state`, `nonce` *and* PKCE `S256`.
- **Callback handling**: one-shot `state` check, code exchange with the
  verifier, then real **ID-token validation** — signature against the realm's
  JWKS, `iss`, `aud`/`azp`, `exp`/`iat`/`nbf`, and the `nonce` it issued.
- **Refresh**, **RP-initiated logout**, and helpers for the claims an app
  actually reads, including the `app_access_<appId>` attributes the stack
  stamps.
- No runtime dependencies: `node:crypto` and `fetch`.

Storage of the `state`/`nonce`/verifier triple is a two-method interface, so
the package forces no session library on anyone. An app that already has a
session passes `objectStore(req.session)`; an app without one passes
`cookieStore({ secret, cookies, setCookie })`.

#### Using it from a Node app

```js
const { OidcClient, objectStore, decodeJwtPayload, isExpiring } = require('@saas-stack/oidc');

const oidc = new OidcClient({
  // What the BROWSER sees, and therefore the `iss` on every token.
  issuer: `${KEYCLOAK_PUBLIC_URL}/realms/${REALM}`,
  // The GATEWAY's discovery, over an address YOUR PROCESS can reach: the
  // internal http://auth-gateway:3000 inside the stack's network, the public
  // https://auth-gw.saas-stack.<domain> from anywhere else. It names the
  // gateway as the authorization endpoint, which sends every sign-in through
  // the consent gate and the account selector; discovery straight at Keycloak
  // skips both without an error.
  discoveryUrl: `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/.well-known/openid-configuration`,
  clientId: CLIENT_ID,
  clientSecret: () => CLIENT_SECRET,     // a getter: onboarding fills it in later
  redirectUri: `${APP_URL}/auth/callback`,
  // REQUIRED too: the code exchange goes through the gateway, not straight to
  // the realm. It refuses a user your app has never seen when `acceptNewUsers`
  // is false, refuses one who has not accepted the current terms, and
  // otherwise stamps `app_access_<appId>`. It proxies the realm's own response,
  // so the ID token still validates against the realm's keys.
  tokenEndpoint: `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/protocol/openid-connect/token`,
});

app.get('/auth/login', async (req, res) => {
  const { url } = await oidc.createAuthorizationRequest(objectStore(req.session));
  res.redirect(url);
});

app.get('/auth/callback', async (req, res) => {
  try {
    const { tokens, user } = await oidc.handleCallback(objectStore(req.session), req.query);
    // A NEW session for the person who has just signed in.
    await new Promise((done, failed) => req.session.regenerate((err) => (err ? failed(err) : done())));
    req.session.user = user;                       // sub, email, email_verified, name, …
    req.session.accessToken = tokens.access_token; // what PayGate wants
    req.session.refreshToken = tokens.refresh_token;
    req.session.idToken = tokens.id_token;         // the logout hint
    req.session.signedInAt = Date.now();
    res.redirect('/dashboard');
  } catch (err) {
    // err.code is one of: invalid_state, authorization_error, token_request_failed,
    // invalid_signature, invalid_issuer, invalid_audience, token_expired,
    // invalid_nonce, unknown_signing_key, invalid_id_token, discovery_failed.
    // On token_request_failed, err.oauthError / err.oauthErrorDescription / err.status
    // carry the gateway's or the realm's own words — `access_denied` + 403 is
    // "registration is closed for this app".
    res.status(err.code === 'invalid_state' ? 400 : 500).send('Sign-in failed');
  }
});

app.get('/auth/logout', async (req, res) => {
  const url = await oidc.logoutUrl({ postLogoutRedirectUri: APP_URL, idTokenHint: req.session.idToken });
  req.session.destroy(() => res.redirect(url));
});
```

Then ask the realm again while the session is used. It keeps the access token fresh,
which is what PayGate calls need, and it is how your app learns that a person was
suspended or deleted, or signed out everywhere: the stack cannot end a session that
lives in your app.

```js
app.use(async (req, res, next) => {
  const { user, signedInAt, accessToken, refreshToken } = req.session;
  if (!user) return next();
  let over = Date.now() - signedInAt > 10 * 3600_000;      // as long as the realm's own
  const payload = decodeJwtPayload(accessToken);           // an unverified read of a
  if (!over && payload && isExpiring(payload, 30)) {       // token you only CARRY
    try {
      const t = await oidc.refresh(refreshToken);
      req.session.accessToken = t.access_token;
      req.session.refreshToken = t.refresh_token;          // Keycloak rotates it
    } catch (err) {
      // `invalid_grant` is the realm's no. A 429, a 5xx or a timeout is no answer:
      // the session goes on, for at most an hour.
      over = err.oauthError === 'invalid_grant' || isExpiring(payload, -3600);
    }
  }
  if (over) return req.session.destroy(() => res.redirect('/auth/login'));
  next();
});
```

The .NET SDK does this by itself, because the session is its own.

#### How to actually get the package

`packages/oidc` is `"private": true` and is **not published to npm**, and
neither is `@saas-stack/widgets` — so `npm install @saas-stack/oidc` does not
work and will not start working on its own. (The same caveat applies to [§ 13.10](widgets.md#1310-serving-the-widget-bundle)
Option D, which describes an import that resolves for nothing outside this
repo.) Consume it one of these ways instead:

**In this repo** (services and packages): it is an npm workspace. `npm install`
at the root links it, and `import { OidcClient } from '@saas-stack/oidc'`
resolves.

**In a containerised app** (what `admin-portal` and `test-app` do): build it in
a stage and drop the output in as a resolved dependency. It has no runtime
dependencies, so the builder needs nothing but a compiler:

```dockerfile
FROM node:24.24-alpine AS oidc
WORKDIR /repo
COPY tsconfig.json ./
COPY packages/oidc/package.json packages/oidc/tsconfig.json ./packages/oidc/
COPY packages/oidc/src ./packages/oidc/src
RUN npm install --no-save typescript@^5.9.0 @types/node@^24.0.0 \
 && npx tsc --project packages/oidc/tsconfig.json

FROM node:24.24-alpine
WORKDIR /app
COPY your-app/package.json ./
RUN npm install --omit=dev
COPY --from=oidc /repo/packages/oidc/package.json ./node_modules/@saas-stack/oidc/package.json
COPY --from=oidc /repo/packages/oidc/dist ./node_modules/@saas-stack/oidc/dist
COPY your-app/ ./
```

The build context is the repo root, not the app directory.

**In an app outside this repo**: vendor `packages/oidc/src` into it, or publish
the package to a private registry of your own. It is a few hundred lines with
no dependencies; vendoring it is not the sin it would be for a large library.

---

#### The same flow without Node

A Node package cannot serve a Go, Python, Rust or PHP app. Use your language's
OIDC library for discovery, PKCE, nonce handling and ID-token verification; the
configuration and checks below are the wire contract those libraries need. The
Go SDK wraps `coreos/go-oidc` and `golang.org/x/oauth2`; the Python SDK wraps
Authlib; the .NET SDK wraps the ASP.NET Core OpenID Connect handler.

> **Go SDK: [`sdk/go`](https://github.com/ittrail/saas-stack/blob/main/sdk/go/README.md).** It is
> `packages/oidc`'s sibling — same API shape and the same sign-in error
> codes; the configuration and registration codes differ per SDK, and each
> README's Siblings table says how —
> and it wraps `coreos/go-oidc` and `x/oauth2` rather than reimplementing them.
> It has everything below already done: the issuer split as a first-class
> option, `state`/`nonce`/PKCE behind a storage interface, the checks go-oidc
> leaves to the relying party (`nonce`, `azp`, `sub`), the gateway token
> endpoint, `AccountURL`/`PlanURL`, and a convergent self-registration client
> for [§ 14.1](#141-what-your-saas-app-needs-to-do)'s `POST /api/v1/apps`. Read the rest of this section anyway if you
> are writing the equivalent in a language that has no SDK yet — it is the
> specification those SDKs implement.

> **.NET SDK: [`sdk/dotnet`](https://github.com/ittrail/saas-stack/blob/main/sdk/dotnet/README.md).** The
> same shape, with the loosest error contract of the four — it exposes four
> `SaasStackErrorCode` values and lets the OpenID Connect handler's own
> exceptions surface, so it shares no error strings with the others. It wraps `Microsoft.AspNetCore.Authentication.OpenIdConnect` rather
> than reimplementing it — that handler already does discovery, PKCE, the
> `nonce`, JWKS caching, key rotation and all seven ID-token checks below — and
> adds the stack-specific parts around it. `AddSaasStackAuth` configures the
> handler with the right defaults; the issuer split is `Issuer` (what the
> browser sees) versus `InternalIssuer` (what the container reaches), mapped
> onto `Authority` and `MetadataAddress`; the discovery document's `issuer` is
> checked against the configured one; the code exchange can be routed through
> the gateway; `AppAccess`/`HasAppAccess`/`RealmRoles` are `ClaimsPrincipal`
> extensions; `AccountUrl`/`PlanUrl` are there; and self-registration is a
> convergent `IHostedService` that cannot fail startup.

> **Python SDK: [`sdk/python`](https://github.com/ittrail/saas-stack/blob/main/sdk/python/README.md).** The
> same shape again, except that registration failures come back as their own
> `RegistrationError` rather than through the sign-in error type. It wraps [Authlib](https://authlib.org) rather than
> reimplementing it: `authlib.jose` does the JWS verification and key import,
> `authlib.oidc.core.CodeIDToken` does the seven ID-token checks below, and
> Authlib supplies the PKCE challenge and the `state`/`nonce` entropy. Around
> that it adds the stack's own parts — `issuer` versus `discovery_url` as a
> first-class option, a two-method transaction store that imposes no web
> framework, the gateway token endpoint, `app_access`/`has_app_access`/
> `realm_roles`, `account_url`/`plan_url`, and a convergent self-registration
> client that runs on a daemon thread and cannot fail startup. There is a
> runnable Flask example in `sdk/python/example/`.

**The endpoints.** Ask for them; do not hard-code them.

```
GET  https://auth-gw.saas-stack.<BASE_DOMAIN>/api/v1/<app_id>/.well-known/openid-configuration
```

That is the auth gateway's discovery: Keycloak's document with the
`authorization_endpoint` rewritten to the gateway, so every sign-in passes the
consent gate and the account selector. Keycloak's own discovery skips both
without an error. From that document you get `authorization_endpoint`,
`token_endpoint`, `jwks_uri` and `end_session_endpoint`; send the code exchange to
the gateway's `/api/v1/<app_id>/protocol/openid-connect/token` instead of the
`token_endpoint`, so that the gateway can check app membership and consent. Two
more things to know:

- The `issuer` in the document is the string that must appear in every token's
  `iss`. Check that it is the issuer you asked for; refuse to start if it is not.
- If your app runs in the stack's network, fetch discovery over the gateway's
  **internal** address, `http://auth-gateway:3000/api/v1/<app_id>/…`. The gateway asks
  Keycloak over its internal address, and Keycloak answers with front-channel URLs on
  its public hostname and back-channel URLs (token, JWKS) on the address it was asked
  over, so one document gives you both correctly. Asked over its public hostname, the
  gateway makes the back-channel URLs public as well. Fetching the advertised `jwks_uri` from a
  public URL your container cannot resolve is a common way to lose an afternoon.

**The redirect.** Generate three random values per login — `state`, `nonce` and
a PKCE `code_verifier` (43–128 characters from the unreserved set; 32 random
bytes, base64url, is exactly 43). Store all three, one-shot, **bound to the browser
that began the login**: in its session, or in a signed, short-lived cookie
(`HttpOnly`, `Secure`, `SameSite=Lax`, `__Host-`). A store that finds a login by its
`state` alone is not enough: the callback is a link, and whoever opens somebody
else's would be signed in to that person's account.

```
GET <authorization_endpoint>
      ?client_id=<your-client-id>
      &redirect_uri=<your registered callback>
      &response_type=code
      &scope=openid profile email
      &state=<state>
      &nonce=<nonce>
      &code_challenge=<BASE64URL(SHA256(code_verifier))>
      &code_challenge_method=S256
```

The verifier itself never leaves your process.

**The callback.** `?code=…&state=…`, or `?error=…&error_description=…`.

1. Look up the stored triple of **this browser** by `state`, before you read
   anything else on the address. None, or a `state` that does not match: refuse, and
   show nothing of what the address says. A login in flight stays as it is.
2. **Delete it** the moment it matches: a transaction that can be read twice can be
   replayed. An `?error=…` carries no code; keep the login for the callback that
   does, because the realm may send a second tab.
3. Exchange the code, sending the verifier:

```
POST <token_endpoint>          (Content-Type: application/x-www-form-urlencoded)
  grant_type=authorization_code
  code=<code>
  redirect_uri=<the same one>
  client_id=<your-client-id>
  client_secret=<your secret>      # confidential clients only
  code_verifier=<the stored verifier>
```

`<token_endpoint>` is the gateway's,
`https://auth-gw.saas-stack.<BASE_DOMAIN>/api/v1/<app_id>/protocol/openid-connect/token`,
not the realm's. The gateway refuses a person who has not accepted the terms, or whom
your app does not take in, and it stamps `app_access_<appId>`; the realm knows none of
these rules. It proxies the realm's response verbatim, so
everything below is unchanged. A refusal there is `403` with
`{"error":"access_denied","error_description":"…"}` — show the description; it
means registration is closed for your app, not that the user typed the wrong
password.

**The ID token.** This is the part hand-rolled implementations skip. Do not
base64-decode it and trust it. Verify, and reject on any failure:

| Check | What it must be |
|---|---|
| Signature | Verified against a key from `jwks_uri`, selected by the header's `kid`. Keycloak signs `RS256`. |
| Algorithm | An allow-list. Refuse `none`; refuse `HS*`, or a client secret becomes a token-forging key. |
| `iss` | Exactly the `issuer` from the discovery document. |
| `aud` | Contains your `client_id`. If it names anyone else too, `azp` must be your `client_id`. |
| `exp` | In the future (allow ~60s of skew). Reject future `iat`/`nbf` the same way. |
| `nonce` | **Equal to the nonce you generated for this login.** Not merely present. |
| `sub` | Present and non-empty. This is the user's stable id. |

Cache the JWKS. On a `kid` you do not have, refetch **once** — that is key
rotation — but rate-limit that refetch, or a flood of forged tokens becomes a
flood of requests at the realm.

**The claims you get.** `sub` (stable user id — key your records on this, never
on the email), `email`, `email_verified`, `name`, `given_name`, `family_name`,
`preferred_username`, and `locale` if the realm sets it.

**`app_access_<appId>`.** The stack's own marker, stamped on the Keycloak user
the first time an authorization-code exchange for your app succeeds through the
gateway. In shared-realm mode every app's users live in one realm, so this
attribute — not realm membership — is what distinguishes *a user of your app*
from *a user of the stack who has never heard of you*. PayGate, the hosted plan
page and the gateway's membership middleware all authorise on it. Two rules:
it is **presence, not value** (the gateway writes `"1"`; nothing reads it), and
it is **in the ID token** for any app registered through the stack. Onboarding
gives an app's own OIDC client an `oidc-usermodel-attribute-mapper` for its own
`app_access_<appId>`, into the ID token and userinfo, and converges it on every
later registration. `app_access_*` is an open set — one attribute per app — so a
single realm-level mapper could not cover it, and a per-client one is the better
answer anyway: an app's token carries ITS access and nothing about other apps.
It is still absent in two cases, and the gateway
(`GET /api/v1/<app_id>/users/<user_id>/attributes`) remains the fallback for
both: a client created before the mapper existed, which gains it on the app's
next registration, and a user's very FIRST sign-in to an app, because the
gateway stamps the attribute after it has proxied that token response.

**Refresh.** `grant_type=refresh_token`, same endpoint, same client
credentials. Keycloak returns a **new** refresh token; store it, or the next
refresh fails on a consumed one. `invalid_grant` means the session is over: end
yours rather than retrying. Nothing else means that: a `429`, a `5xx`, a timeout or
an `invalid_client` says nothing about the person.

**Logout — it has to reach the realm.** Clearing your own cookie is not a
sign-out: the realm's SSO session is still there, and the next sign-in hands
the same person straight back without a password — with Google or Microsoft,
the same account, every time, so nobody can ever switch to another one. Sign
out with an RP-initiated logout (OIDC RP-Initiated Logout 1.0):

```
GET <end_session_endpoint>
      ?id_token_hint=<the id_token you stored at sign-in>
      &client_id=<your-client-id>
      &post_logout_redirect_uri=<where to land>
      &state=<optional, echoed back>
```

1. **Destroy your own session first**, then redirect the browser there. An IdP
   logout that fails must not leave the user signed into your app.
2. **`post_logout_redirect_uri` must be registered.** It is checked against the
   client's post-logout list, which a registration converges: your
   `auth.postLogoutRedirectUris` ([§ 8.1](onboarding.md#81-register-the-app)), or — declaring none — any of your
   `redirectUris` (Keycloak's `+`). Anything else is refused with Keycloak's
   *"Invalid redirect uri"* page and the session is **not** ended. A client that
   predates this has no list at all and refuses every one until the app's next
   registration.
3. **Send `id_token_hint`.** With it Keycloak ends the session and redirects at
   once, no page in between. The hint does **not** have to be fresh: Keycloak
   26.7 accepts an ID token well past its `exp` (checked with one 100 s past
   its 300 s lifetime), and one whose session has already ended — that call
   simply redirects. So keep the ID token for as long as your own session
   lives; there is no need to refresh it for logout.
4. **`client_id` alone** (no ID token to hand) still works, but Keycloak then
   shows its own *"Do you want to log out?"* page, themed for your app, and
   ends the session and redirects only when the person presses **Logout**. With
   no SSO session left in that browser it redirects straight away. Sending both
   is fine — they must name the same client, or the call fails.
5. With neither `id_token_hint` nor `client_id`, a `post_logout_redirect_uri`
   is refused (`invalid_request`).

The four SDKs build this URL for you (`logoutUrl()` / `LogoutURL()` /
`logout_url()`), always sending `client_id` next to the hint.

**Social sign-in always asks which account.** Google and Microsoft reuse the
browser's current account silently unless told otherwise, which is the other
half of "I signed out and came back as the same person". The portal (and the
gateway's identity-provider route) creates both with `prompt=select_account`,
so their account chooser appears on every sign-in through them; the provider's
card on `/settings/identity-providers` shows the prompt and turns it on or off
([Operator pages and policy](authentication.md#operator-pages-and-policy)). Enable the account chooser there if an existing provider does not show it.

**The two links you owe your users.** Neither is something you build:

```
https://auth.<BASE_DOMAIN>/realms/<realm>/account/?referrer=<your-client-id>&referrer_uri=<your app url>
https://auth.<BASE_DOMAIN>/apps/<app_id>/plan
```

The first is the account console — password, sessions and devices, second
factors, linked identity providers, personal data, export, deletion ([Hosted user surfaces](authentication.md#hosted-user-surfaces)). The
`referrer` pair is what draws its "Back to your app" link and picks up your
branding; `referrer_uri` must match one of your client's registered redirect
URIs or Keycloak silently drops it. The second is the hosted manage-my-plan page
([Hosted user surfaces](authentication.md#hosted-user-surfaces)).

**Who keeps which rule.** The four SDKs behave the same; what is left to the app is what
only the app can do, and each README shows the code.

| Rule | Node | Go | Python | .NET |
|---|---|---|---|---|
| A login ends in the browser that began it | `cookieStore`, or a store of its session | `NewCookieStore`, or `FuncStore` over its session | `CookieTransactionStore`, or `mapping_store` over its session | the handler's correlation cookie |
| `state` before anything else on the address; one-shot; PKCE; nonce | SDK | SDK | SDK | SDK |
| After a sign-in, only a path of the app's own origin | SDK, `safeReturnTo` | SDK, `SafeReturnTo` | SDK, `safe_return_to` | SDK, `StackUrls.SafeReturnTo` |
| A new session at every sign-in | app | app | app | SDK |
| The realm is asked again when the access token has ended | app, `refresh` | app, `Refresh` | app, `refresh` | SDK, `RefreshSession` |
| The session ends ten hours after the sign-in | app | app | app | SDK, `SessionLifetime` |
| Sign-out ends the app's session first, then the realm's | app, `logoutUrl` | app, `LogoutURL` | app, `logout_url` | app, `Results.SignOut` with both schemes |

The last word on a session is the app's in all four: the stack makes no call to an app
when a realm session ends (OIDC back-channel logout). An app that has to know at once
declares a [suspension webhook](gdpr.md#suspend-user-endpoint-optional).

What a browser may read as another site is not a path of your app: `//host`, `/\host`,
the same with a control character or an encoded slash in between, an absolute address,
`javascript:`. An SDK turns each of them into `/`.

**Registered redirect URIs are written once.** They are set when your app is
onboarded and a later domain change does not revisit them, so moving `APP_URL`
without updating the client leaves every sign-in dying on Keycloak's
`Invalid parameter: redirect_uri` before your app sees anything.

### 14.3 Approach A: Widget library (recommended)

The fastest path — use the widget library for all billing UI:

```html
<!-- Pricing page -->
<saas-pricing></saas-pricing>

<!-- Credits page -->
<saas-credits></saas-credits>

<!-- Account page -->
<saas-account></saas-account>
```

Your app only needs to:
1. Set up OIDC login (get the user's JWT)
2. Include the widget bundle and call `SaasStack.init()`
3. Call PayGate's admin API from your backend for credit deductions

See [Widget library](widgets.md) for full widget documentation.

### 14.4 Approach B: Direct API integration

#### Step 1: Add OIDC authentication (same for both approaches)

Use any OIDC library for your framework. Configure it with the credentials and the
addresses from onboarding ([§ 8.3](onboarding.md#83-put-credentials-in-your-saas-app)): people are sent to the gateway, and the code is
exchanged there. A ready-made Keycloak provider that is given only the issuer goes
straight to the realm instead, and then nobody is asked for consent and a closed
registration is open.

**Next.js (next-auth) example:**

```typescript
// app/api/auth/[...nextauth]/route.ts
import NextAuth from 'next-auth'; // version 4

const handler = NextAuth({
  providers: [
    {
      id: 'saas-stack',
      name: 'My App',
      type: 'oauth',
      clientId: process.env.OIDC_CLIENT_ID!,
      clientSecret: process.env.OIDC_CLIENT_SECRET!,
      // No `wellKnown`: next-auth would take every address from that document,
      // the token endpoint too, and leave out the ones below.
      issuer: process.env.OIDC_ISSUER!,
      jwks_endpoint: `${process.env.OIDC_ISSUER}/protocol/openid-connect/certs`,
      authorization: {
        url: process.env.OIDC_AUTHORIZATION_URL!,
        params: { scope: 'openid email profile' },
      },
      token: process.env.OIDC_TOKEN_URL!,
      idToken: true,
      checks: ['pkce', 'state', 'nonce'],
      profile: (claims) => ({ id: claims.sub, name: claims.name, email: claims.email }),
    },
  ],
  callbacks: {
    async jwt({ token, account }) {
      if (account) {
        // The access token is for the PayGate calls.
        return {
          ...token,
          accessToken: account.access_token,
          refreshToken: account.refresh_token,
          expiresAt: account.expires_at,
          signedInAt: Date.now() / 1000,
        };
      }
      // Ask the realm again when the access token has ended ("Refresh" above),
      // and end the session after ten hours. An error thrown here ends it.
      const now = Date.now() / 1000;
      if (now - Number(token.signedInAt) > 10 * 3600) throw new Error('session over');
      if (now < Number(token.expiresAt) - 30) return token;
      const answer = await fetch(process.env.OIDC_TOKEN_URL!, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: String(token.refreshToken),
          client_id: process.env.OIDC_CLIENT_ID!,
          client_secret: process.env.OIDC_CLIENT_SECRET!,
        }),
      }).catch(() => undefined);
      const fresh = await answer?.json().catch(() => undefined);
      if (fresh?.access_token) {
        token.accessToken = fresh.access_token;
        token.refreshToken = fresh.refresh_token;
        token.expiresAt = now + fresh.expires_in;
      } else if (fresh?.error === 'invalid_grant' || now - Number(token.expiresAt) > 3600) {
        throw new Error('session over');
      }
      return token;
    },
  },
});

export { handler as GET, handler as POST };
```

#### Step 2: Call PayGate from your backend

```typescript
// lib/paygate.ts

const PAYGATE_URL = process.env.SAAS_STACK_PAYGATE_URL;  // e.g., https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp
const API_KEY = process.env.SAAS_STACK_API_KEY;           // e.g., ssk_test_xxxxxxxxxxxx

// Helper: call PayGate with dual-auth
async function paygateRequest(path: string, userToken: string, options?: RequestInit) {
  const response = await fetch(`${PAYGATE_URL}${path}`, {
    ...options,
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'X-User-Token': userToken,
      'Content-Type': 'application/json',
      ...options?.headers,
    },
  });
  return response.json();
}

// Get subscription status
export async function getSubscription(userToken: string) {
  return paygateRequest('/subscription', userToken);
}

// Get credit balance
export async function getCredits(userToken: string) {
  return paygateRequest('/credits', userToken);
}

// Deduct credits (credit_type_id is required). Returns the raw Response so the
// caller can distinguish HTTP 402 (insufficient credits) from success.
export async function deductCredits(
  userToken: string,
  creditTypeId: string,
  amount: number,
  reason: string,
  idempotencyKey: string,
): Promise<Response> {
  return fetch(`${PAYGATE_URL}/credits/deduct`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'X-User-Token': userToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      credit_type_id: creditTypeId,
      amount,
      reason,
      idempotency_key: idempotencyKey,
    }),
  });
}

// Create checkout session. `items` reference price IDs from your billing config.
// For subscriptions, pass metadata like { tier, billing_cycle }.
export async function createCheckout(
  userToken: string,
  type: 'subscription' | 'credits' | 'one_time',
  priceId: string,
  metadata?: Record<string, string>,
) {
  return paygateRequest('/checkout', userToken, {
    method: 'POST',
    body: JSON.stringify({
      type,
      items: [{ price_id: priceId, quantity: 1 }],
      success_url: `${process.env.APP_URL}/billing/success`,
      cancel_url: `${process.env.APP_URL}/billing/cancel`,
      metadata,
    }),
  });
}
```

#### Step 3: Use in your API routes

```typescript
// app/api/generate-image/route.ts
import { getServerSession } from 'next-auth';
import { deductCredits } from '@/lib/paygate';

export async function POST(request: Request) {
  const session = await getServerSession();
  if (!session) return Response.json({ error: 'Unauthorized' }, { status: 401 });

  // Deduct credits for this action (credit_type_id is required)
  const response = await deductCredits(
    session.accessToken,
    'basic-credits',
    5,
    'image_generation',
    `img_${crypto.randomUUID()}`
  );

  // PayGate signals insufficient credits with HTTP 402 (not a success flag)
  if (response.status === 402) {
    return Response.json({ error: 'Insufficient credits' }, { status: 402 });
  }

  // On success the body is { data: <MultiTypeBalance> }
  const { data } = await response.json();
  const remaining = data.creditTypes.find(
    (c) => c.creditTypeId === 'basic-credits'
  )?.totalBalance;

  // Credits deducted successfully — proceed with the actual work
  const image = await generateImage(request);
  return Response.json({ image, credits_remaining: remaining });
}
```

### 14.5 Integration checklist

**With widgets (recommended):**

```
□ Sign-in through packages/oidc (Node), or the 14.2 flow above in your language:
  □ discovery pointed at the AUTH-GATEWAY, not Keycloak — that is where the
    consent gate is (authentication.md, "Versioned consent"); pointing at Keycloak means nobody is ever asked
  □ state, nonce AND PKCE S256 on the authorization request
  □ the ID token verified — signature, iss, aud, exp, and the nonce you issued
□ A `terms` block in the registration payload, if your product has terms of
  its own (onboarding.md 8.2). The stack renders the page — you declare a version and a URL
□ User JWT (access_token) available in session
□ Widget bundle served as static file
□ SaasStack.init() called with paygateUrl, appId and userToken (the checkout provider follows the stack's; pass a checkout block only for Paddle's overlay)
□ <saas-pricing> on pricing page
□ <saas-credits> on credits page
□ <saas-account> on account page
□ <saas-plan-badge> + <saas-credit-balance> on dashboard
□ PayGate admin API for backend credit deductions (with idempotency keys)
□ Handle 402 (insufficient credits) gracefully in UI
□ (Paddle only) Domain submitted for Paddle approval (configuration.md 4.10.8)
```

**With direct API integration:**

```
□ Sign-in through packages/oidc (Node), or the 14.2 flow above in your language:
  □ discovery pointed at the AUTH-GATEWAY, not Keycloak — that is where the
    consent gate is (authentication.md, "Versioned consent"); pointing at Keycloak means nobody is ever asked
  □ state, nonce AND PKCE S256 on the authorization request
  □ the ID token verified — signature, iss, aud, exp, and the nonce you issued
□ A `terms` block in the registration payload, if your product has terms of
  its own (onboarding.md 8.2). The stack renders the page — you declare a version and a URL
□ User JWT (access_token) stored in session for PayGate calls
□ PayGate helper created with API key + user token forwarding
□ Subscription check on login / dashboard load
□ Credit balance displayed in UI
□ Credit deduction before paid actions (with idempotency keys)
□ Checkout flow for a first subscription: redirect to the checkoutUrl PayGate returns (Stripe), or Paddle.js with a client-side token (configuration.md 4.10.5)
□ Plan changes through POST /subscription/change, never a second checkout
□ Checkout flow for credit pack purchase
□ Handle 402 (insufficient credits) gracefully in UI
□ Billing portal link for users to manage payment methods
□ (Paddle only) Domain submitted for Paddle approval (configuration.md 4.10.8)
```

No Keycloak SDK. No webhook handlers. No hand-rolled sign-in. No terms page.
Your app is done.

---
