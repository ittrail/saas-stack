---
title: Auth Gateway API
nav_order: 16
---

# Auth Gateway API

**Base URL:** `https://auth-gw.saas-stack.{domain}/api/v1`
**Auth:** `Authorization: Bearer {app_api_key}` (all management endpoints)
**Limits:** one address may send 100 requests a minute, and 600 more to the token route,
which an app's server asks for all its users. Above that the answer is `429 RATE_LIMITED`.

### 11.1 OIDC Endpoints (Proxied)

These are standard OpenID Connect endpoints. Your SaaS app's OIDC library uses these automatically — you don't call them manually.

| Endpoint | Description |
|---|---|
| `GET /api/v1/{app_id}/.well-known/openid-configuration` | OIDC discovery document |
| `GET /api/v1/{app_id}/protocol/openid-connect/auth` | Authorization (login redirect) |
| `POST /api/v1/{app_id}/protocol/openid-connect/token` | Token exchange |
| `POST /api/v1/{app_id}/protocol/openid-connect/token/introspect` | Token introspection |
| `GET /api/v1/{app_id}/protocol/openid-connect/userinfo` | Get user info from token |
| `GET /api/v1/{app_id}/protocol/openid-connect/certs` | JWKS (public keys) |
| `POST /api/v1/{app_id}/protocol/openid-connect/logout` | Logout |

> **Point your OIDC library at the GATEWAY'S discovery document**, not at
> Keycloak's. The document this gateway serves is Keycloak's with one field
> changed: `authorization_endpoint` names the gateway, which is where the
> **consent gate** lives ([Versioned consent](authentication.md#versioned-consent)). Everything else — `token_endpoint`,
> `jwks_uri`, `issuer` — is Keycloak's own answer, so the back-channel calls
> still go straight to Keycloak and the proxy is not in their path.
>
> Pointing directly at the auth provider means **your users are not asked to
> accept any terms**: the browser never passes the gate. Send discovery and the
> authorization-code exchange through the gateway for the documented behavior.

---

### 11.2 User Management

**Auth Type:** `app_admin`

> **In shared-realm mode a user is one identity for every app on the stack**,
> and membership — the `app_access_<app_id>` marker — only says the person has
> signed into this app once. So an app's key acts **within its app** and no
> further:
>
> | With an app's `ssk_` key | With `PLATFORM_ADMIN_KEY` |
> |---|---|
> | Create (without a password, unverified, enabled), list, get; update `firstName`/`lastName` and the app's own attributes; send the reset-password mail; **`DELETE` = leave this app** (the marker and the app's attributes go, the sessions only this app held end, the account stays) | Everything, plus: creating with a `password`, `emailVerified: true` or `enabled: false`; `set-password`, changing `email` (the new address starts unverified and is sent a verification mail) or `emailVerified`, `enable`/`disable`, and **`DELETE` = delete the identity** (`409 USER_SUSPENDED` for a suspended account, unless the query says `evenIfSuspended=true`) |
>
> An app key on one of the platform's operations gets `403 SHARED_IDENTITY`.
> Every attribute an app reads or writes is **its own**: the stack keeps them
> under `<app_id>.<key>` and shows the app its keys without the prefix, so
> one app never sees another app's attributes or which other products a
> person uses ([§ 11.3](#113-user-attributes)). A key on a URL naming another app is a `403`. With a
> realm per tenant none of this applies — the realm is the app's own.

---

#### `POST /api/v1/{app_id}/users`

Create a new user. The user is stamped as a member of **this** app; an
`app_access_*` key in `attributes` is dropped, never stored — membership of
another app cannot be granted here.

In shared-realm mode the account belongs to the address's owner, not to the app
that opened it. So an app's key creates it without a password and unverified; follow
it with [`reset-password`](#post-apiv1app_idusersuser_idreset-password), and the mail
lets the person choose a password. The address counts as verified once they confirm it,
which a realm that requires verified addresses asks for at the first sign-in. `password`,
`emailVerified: true` and `enabled: false` take `PLATFORM_ADMIN_KEY`; from an app key
they are `403 SHARED_IDENTITY`.

```bash
curl -X POST https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "email": "max@example.com",
    "firstName": "Max",
    "lastName": "Mustermann",
    "attributes": {
      "company": "ACME GmbH",
      "locale": "de-AT"
    }
  }'
```

**Response `201`:**

```json
{
  "data": {
    "userId": "550e8400-e29b-41d4-a716-446655440000",
    "email": "max@example.com",
    "firstName": "Max",
    "lastName": "Mustermann",
    "emailVerified": false,
    "enabled": true,
    "attributes": { "company": "ACME GmbH", "locale": "de-AT" },
    "createdAt": "2026-02-07T10:00:00Z",
    "lastLogin": null
  }
}
```

---

#### `GET /api/v1/{app_id}/users`

List users with pagination and filtering.

```bash
# List users, page 1, 20 per page
curl "https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users?page=1&perPage=20" \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"

# Search by email
curl "https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users?search=max@example.com" \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

**Query parameters:**

| Param | Type | Default | Description |
|---|---|---|---|
| `page` | integer | `1` | Page number |
| `perPage` | integer | `20` | Items per page (max 100) |
| `search` | string | — | Free-text search. **In shared-realm mode it matches the username (= the email) only**, not first or last name — see the note below |
| `email` | string | — | Exact email match |
| `enabled` | boolean | — | Filter by enabled status |
| `sortBy` | string | — | Sort field |
| `sortOrder` | string | — | `asc` or `desc` |

**Response `200`:**

```json
{
  "data": [
    {
      "userId": "550e8400-e29b-41d4-a716-446655440000",
      "email": "max@example.com",
      "firstName": "Max",
      "lastName": "Mustermann",
      "emailVerified": false,
      "enabled": true,
      "attributes": { "company": "ACME GmbH" },
      "createdAt": "2026-02-07T10:00:00Z",
      "lastLogin": null
    }
  ],
  "pagination": { "page": 1, "perPage": 20, "total": 1423, "totalPages": 72 }
}
```

> **This listing is your app's users, and only ever your app's.** In
> shared-realm mode it is filtered by the `app_access_<app_id>` marker the
> gateway stamps at first sign-in, so an `app_admin` key cannot enumerate
> another app's users.
>
> **Search behavior.** When the marker filter applies, the term is sent as a
> `username` match because Keycloak does not combine its free-text `search`
> parameter with the attribute filter. This stack sets `username = email` on
> creation and keeps the two together on update, so searching by address works
> as expected. Given-name search is available in the operator's cross-app
> [user directory](authentication.md), which has no per-app marker filter.

---

#### `GET /api/v1/{app_id}/users/{user_id}`

Get a specific user by ID.

```bash
curl https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400-e29b-41d4-a716-446655440000 \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

---

#### `PATCH /api/v1/{app_id}/users/{user_id}`

Update user details.

```bash
curl -X PATCH https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400... \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "firstName": "Maximilian",
    "attributes": { "company": "New Company GmbH" }
  }'
```

**Response `200`:** `{ "data": { ...updated user... } }` (same shape as the create response).

---

#### `DELETE /api/v1/{app_id}/users/{user_id}`

With an app's key, in shared-realm mode: the user **leaves this app** — `app_access_<app_id>` and the app's own attributes are removed, the sessions only this app held are ended and its offline tokens revoked; the identity and every other app's membership survive. With `PLATFORM_ADMIN_KEY` (or with a realm per tenant): the identity is deleted from Keycloak. Returns `204 No Content` either way. Neither touches PayGate billing data or the app's own data — the erasure a data subject is owed is `POST /api/v1/apps/{app_id}/users/{user_id}/delete` on the platform API ([§ 10.4](platform-api.md#104-gdpr--user-data-export--deletion)).

```bash
curl -X DELETE https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400... \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

---

#### `POST /api/v1/{app_id}/users/{user_id}/reset-password`

Send a password reset email to the user. An app key can have 5 mails an hour sent to one person, counted over all
apps, and 300 an hour in all; beyond that the answer is `429 MAIL_LIMIT`. `PLATFORM_ADMIN_KEY` is not counted.

```bash
curl -X POST https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../reset-password \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

---

#### `PUT /api/v1/{app_id}/users/{user_id}/set-password`

Administratively set a new password. **`PLATFORM_ADMIN_KEY` only in shared-realm mode** (`403 SHARED_IDENTITY` for an app key): the password opens every app on the stack. The same holds for `enable` and `disable` below.

```bash
curl -X PUT https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../set-password \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{ "password": "newSecurePassword456!", "temporary": true }'
```

When `temporary` is `true`, the user will be forced to change their password on next login.

---

#### `POST /api/v1/{app_id}/users/{user_id}/enable`

Re-enable a disabled user account.

```bash
curl -X POST https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../enable \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

---

#### `POST /api/v1/{app_id}/users/{user_id}/disable`

Disable a user account. The user will be unable to log in.

```bash
curl -X POST https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../disable \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

---

### 11.2b Cross-app user directory (platform admin key only)

Everything in [§ 11.2](#112-user-management) is app-scoped, and stays that way. These routes are the
one path that spans apps, and the only credential that opens them is the
stack's own `PLATFORM_ADMIN_KEY` — never an app's `ssk_…` key. They exist for
the Admin Dashboard's [user directory](authentication.md#operator-pages-and-policy).

Shared-realm mode only: with `SHARED_REALM_NAME` unset there is no cross-app
realm and they answer `400`.

| Method | Path | Does |
|---|---|---|
| `GET` | `/internal/users` | One page of the realm's users, each with `apps[]` and `registration` |
| `GET` | `/internal/users/{user_id}` | One user: identity, `apps[]`, identity-provider links, live session count |
| `POST` | `/internal/users/{user_id}/enable` | Enable the account |
| `POST` | `/internal/users/{user_id}/disable` | Disable it — no sign-in to any app |
| `POST` | `/internal/users/{user_id}/reset-password` | Mail the Keycloak `UPDATE_PASSWORD` action |
| `POST` | `/internal/users/{user_id}/verify-email` | Mail the `VERIFY_EMAIL` action again |
| `POST` | `/internal/users/{user_id}/logout` | End every session; reports how many there were |

```bash
curl "https://auth-gw.saas-stack.${BASE_DOMAIN}/internal/users?page=1&perPage=25&search=max&app=myapp" \
  -H "Authorization: Bearer $PLATFORM_ADMIN_KEY"
```

**Query parameters** (`GET /internal/users`): `page` (default 1), `perPage`
(default 25, max 100), `search` (free text — full, unless `app` is set, in
which case it matches the username/email so the app filter still applies),
`app` (restrict to one app's members, by the `app_access_<app_id>` marker),
`enabled`, and `ids` — a comma-separated list of at most 100 user ids, for a
caller that holds ids and needs to know who they are (PayGate's cross-app
listings, [§ 12.11](paygate-api.md#1211-across-every-app--platform-admin-key-only), store no address of anybody). With `ids` the other filters
are ignored, one read is made per id, and an id the realm no longer has is
simply absent from the answer.

**Response `200`:**

```json
{
  "data": [
    {
      "userId": "550e8400-e29b-41d4-a716-446655440000",
      "email": "max@example.com",
      "firstName": "Max",
      "lastName": "Mustermann",
      "enabled": true,
      "emailVerified": true,
      "createdAt": "2026-02-07T10:00:00Z",
      "apps": ["myapp", "otherapp"],
      "registration": { "method": "identity-provider", "providers": ["google"] }
    }
  ],
  "pagination": { "page": 1, "perPage": 25, "total": 1423, "totalPages": 57 }
}
```

`registration.method` is `password`, `identity-provider`, or `unknown` —
and `unknown` means the lookup failed, not that a password was used. It comes
from the account's federated identities, which is the only place Keycloak keeps
it: it is in neither `GET /users` nor `GET /users/{id}`. On a realm with **no**
identity providers configured the per-user lookup is skipped entirely, because
there is then nothing it could return.

---

### 11.2c The sign-in policy (platform admin key only)

The realm-wide security settings the admin portal's **Sign-in policy** card
reads and writes ([Operator pages and policy](authentication.md#operator-pages-and-policy)). Platform key only; shared-realm mode only (`400`
otherwise, saying so). The gateway maps the policy onto the realm's
`passwordPolicy` string, its brute-force and session fields, and the browser
flow's OTP sub-flow plus the `CONFIGURE_TOTP` required action
(`services/auth-gateway/src/adapters/keycloak/realm-policy.ts`).

| Method | Path | Does |
|---|---|---|
| `GET` | `/internal/realm/policy` | What the realm has now |
| `PUT` | `/internal/realm/policy` | Apply the blocks sent, leave the rest; answers with what the realm now has, read back |

```bash
curl -X PUT "https://auth-gw.saas-stack.${BASE_DOMAIN}/internal/realm/policy" \
  -H "Authorization: Bearer $PLATFORM_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "password": { "minLength": 12, "digits": 1, "upperCase": 1, "notUsername": true, "history": 3 },
    "mfa": "required",
    "bruteForce": { "enabled": true, "failureFactor": 5, "waitIncrementSeconds": 60, "maxFailureWaitSeconds": 900, "maxDeltaTimeSeconds": 43200, "permanentLockout": false },
    "sessions": { "idleSeconds": 1800, "maxSeconds": 36000 }
  }'
```

**Response `200`:**

```json
{
  "data": {
    "password": { "minLength": 12, "digits": 1, "upperCase": 1, "notUsername": true, "history": 3 },
    "mfa": "required",
    "bruteForce": { "enabled": true, "permanentLockout": false, "failureFactor": 5, "waitIncrementSeconds": 60, "maxFailureWaitSeconds": 900, "maxDeltaTimeSeconds": 43200 },
    "sessions": { "idleSeconds": 1800, "maxSeconds": 36000 },
    "registrationAllowed": true
  }
}
```

Every block of the `PUT` is optional and a block that is absent is not
touched. `password` terms: `minLength`, `maxLength`, `digits`, `upperCase`,
`lowerCase`, `specialChars`, `notUsername`, `notEmail`, `history`,
`expiryDays` (Keycloak's `length`, `maxLength`, `digits`, `upperCase`,
`lowerCase`, `specialChars`, `notUsername`, `notEmail`, `passwordHistory`,
`forceExpiredPasswordChange`); a term the stack does not know that the realm
already carries (`hashIterations(210000)`, a `regexPattern`) survives a save.
`mfa` is `off` (the OTP sub-flow disabled, the setup action disabled),
`optional` (Keycloak's default: asked of whoever set an authenticator up) or
`required` (sub-flow and OTP form `REQUIRED`, `CONFIGURE_TOTP` a default
action: an account without an authenticator sets one up at its next sign-in).
The numbers are bounded (`sessions.idleSeconds` ≥ 60, `bruteForce.failureFactor`
≤ 1000, …) so a typo cannot lock every account out for a year; an unknown key
is a `400`. `registrationAllowed` is read here and may be written here, but the
portal's own toggle also flips the first-broker-login flow so that social
sign-ups follow it, and is the control to use.

---

### 11.3 User Attributes

**Auth Type:** `app_admin`

In shared-realm mode every attribute an app writes is stored under
`<app_id>.<key>` and read back without the prefix, so `company` here is
`myapp.example.company` in Keycloak and invisible to every other app. What an app sees
is its own keys plus its own `app_access_<app_id>` marker — never another
app's attributes, never another app's marker. The operator's directory
([§ 11.2b](#112b-cross-app-user-directory-platform-admin-key-only)) sees the map as stored.

---

#### `GET /api/v1/{app_id}/users/{user_id}/attributes`

Get this app's attributes for a user.

```bash
curl https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../attributes \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

**Response `200`:**

```json
{
  "data": {
    "company": "ACME GmbH",
    "locale": "de-AT",
    "onboarding_completed": "true"
  }
}
```

---

#### `PATCH /api/v1/{app_id}/users/{user_id}/attributes`

Merge (add or update) this app's attributes for a user. The body is a **flat** string-to-string map (not wrapped in an `attributes` object). Attributes not included in the request are unchanged, and another app's are never touched. Any `app_access_*` key is dropped and logged (membership is stamped by the sign-in flow and by user creation, not by an app). The response returns the app's attribute map after the merge. `PATCH /api/v1/{app_id}/users/{user_id}` with an `attributes` object **replaces** the app's map instead.

```bash
curl -X PATCH https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../attributes \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{ "onboarding_completed": "true", "preferred_plan": "pro" }'
```

**Response `200`:** `{ "data": { ...full attribute map... } }`

---

### 11.4 Identity Provider Management

**Auth Type:** `app_admin` to list; **`PLATFORM_ADMIN_KEY` to add or remove in
shared-realm mode.** An identity provider is realm-wide there — adding GitHub
here puts GitHub on the login page of every app on the stack — so it is the
operator's setting ([Operator pages and policy](authentication.md#operator-pages-and-policy), [Identity providers](authentication.md#identity-providers)) and an app key gets `403
SHARED_REALM_SETTING`. With a realm per tenant the realm is the app's own and
its key may write them.

---

#### `GET /api/v1/{app_id}/identity-providers`

List configured social login providers for an app.

```bash
curl https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/identity-providers \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

**Response `200`:**

```json
{
  "data": [
    { "alias": "google", "displayName": "Google", "enabled": true, "type": "oidc" },
    { "alias": "microsoft", "displayName": "Microsoft", "enabled": true, "type": "oidc" }
  ]
}
```

---

#### `POST /api/v1/{app_id}/identity-providers`

Add a new social login provider.

```bash
curl -X POST https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/identity-providers \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "github",
    "clientId": "your-github-client-id",
    "clientSecret": "your-github-client-secret",
    "enabled": true,
    "scopes": ["user:email"]
  }'
```

**Response `201`:** `{ "message": "Identity provider created" }`

`google` and `microsoft` are created with `prompt=select_account`, so their
account chooser shows on every sign-in instead of the browser's current account
being reused silently ([§ 14.2](sdks.md#142-sign-in-packagesoidc)).

---

#### `DELETE /api/v1/{app_id}/identity-providers/{alias}`

Remove a social login provider.

```bash
curl -X DELETE https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/identity-providers/github \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

---

### 11.5 Theme / Branding

**Auth Type:** `app_admin`

---

> **Theming is part of onboarding, not polish.** Your users meet the stack's
> pages before, during and after your app's own: the sign-in, the terms, your
> CLI client's consent screen, the plan, order and cancellation pages, the
> mails. Every one of them must wear your look and speak one language before
> the app goes live. A new client or page must as well, before it reaches
> users. The list of pages, what each takes from this theme, and how to check
> them: the [branding checklist](authentication.md#branding-checklist).

#### `PUT /api/v1/{app_id}/theme`

Set or update the login page branding for your app.

```bash
curl -X PUT https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/theme \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "primaryColor": "#4F46E5",
    "secondaryColor": "#FFFFFF",
    "backgroundColor": "#F9FAFB",
    "logoUrl": "https://myapp.example.com/logo.png",
    "faviconUrl": "https://myapp.example.com/favicon.ico",
    "displayName": "My Awesome SaaS",
    "supportEmail": "support@myapp.example.com",
    "customCss": ".login-pf-page { font-family: Inter, sans-serif; }"
  }'
```

**Response `200`:** `{ "message": "Theme updated" }`

> **What the login and account pages do with these.** Colours become CSS
> custom properties. `logoUrl` and `faviconUrl` are used only when they are
> `http(s)://`, a `data:image/…` URI or a root-relative path, and only ever
> quoted — never spliced into a stylesheet. `customCss` may restyle anything
> but may not **load** anything: `@import` and every `url(…)`, `src(…)`,
> `image(…)` and `image-set(…)` are taken out before it is applied, also when
> they are written with CSS escapes (as are the legacy
> `expression()`/`behavior` vectors), so a stylesheet an app supplies
> reaches no address but the `logoUrl` and `faviconUrl` of its own theme. Put images in `logoUrl`/`faviconUrl`, not in custom CSS.

> **The gateway's own pages wear it too.** Between Keycloak's login and the
> app the person may see two pages the auth-gateway renders itself: the
> **account selector** ("Choose an account", when a stack session already
> exists) and the **consent gate** (the platform's and the app's terms, plus
> its decline and error pages). They take the colours, `logoUrl`, `faviconUrl`
> and the same `customCss`, applied last (after the stack's own styles) with
> the same stripping, plus a `<` escaped so it cannot end the `<style>`. When
> the logo does not load, the app name's first letter takes its place. The
> page language is the app's `ui_locales`, then the browser's. These hooks
> allow one stylesheet to style the login screen and these pages alike:
>
> | Hook | Where |
> |---|---|
> | `html[data-ss-page="account-selector"]`, `"consent"`, `"consent-declined"`, `"consent-error"` | which page |
> | `body.ss-page` (and `body.ss-page-<page>`) | every gateway page; Keycloak's pages never have it |
> | `html[lang]` | the page language, for `:lang()` rules |
> | `.container`, `.logo-wrap`, `.logo-circle` (`.has-logo` while the image shows), `.logo-initial`, `.logo-line`, `.app-name`, `h1`, `.subtitle`, `.powered-by`, `.legal-footer` | all pages |
> | `.account-card`, `.avatar`, `.account-info`, `.account-name`, `.account-email`, `.chevron`, `.switch-link` | account selector |
> | `#consent-form`, `.doc`, `.doc-body`, `.doc-lead`, `.doc-title`, `.doc-optional`, `.doc-meta`, `.err`, `.btn`, `.btn-accept`, `.btn-decline` | consent gate |
> | `.note`, `.link` | decline and error pages |
>
> A rule meant only for the Keycloak login screen can exclude these pages
> with `body:not(.ss-page)`.

> **Your look also on the stack's own sign-ins for you.** Two of the realm's
> clients sign your users in without being your app: the hosted plan page
> (`/apps/<app_id>/plan`, the admin portal's client) and the account console
> (`account-console`). Their login page wears **your** theme
> when the person comes from you, through the whole login — a wrong
> password, sign-up, a reset, the verification mail's link in another tab
> of the same browser:
>
> - the plan page link needs nothing extra: the portal names your app in its
>   sign-in as `referrer=<app_id>-app`, and the gateway's account selector and
>   consent pages for it wear your look too (the terms asked for stay the
>   platform's);
> - the account console needs the `referrer=<your-client-id>` you already
>   send for its "Back to your app" link ([Hosted user surfaces](authentication.md#hosted-user-surfaces)).
>
> Only a registered app's theme is used this way; any other referrer leaves
> the stack's look. Scope rules to the login page as usual
> (`html.login-pf`), nothing else is needed.

> **The plan page and the order page wear it too.** Your
> `customCss` comes last, with the same stripping as on the gateway pages.
> Page hooks:
> - `html[data-ss-portal-page="plan"]` and `html[data-ss-portal-page="order"]`;
> - `body.ss-portal-page`, `body.ss-portal-page-plan`, `body.ss-portal-page-order`.
>   These are deliberately not the gateway pages' `data-ss-page`/`.ss-page`,
>   so rules written for those do not land here unasked;
> - `body[data-order-kind="subscription"|"one_time"|"change"|"credits"]`;
> - `html[lang]`.
>
> The widgets render in shadow DOM. Style them through these, which are a
> contract from now on:
> - the custom properties `--saas-theme-*`: primary, primary-hover, bg,
>   card-bg, border, text, text-muted, text-light, white, success, font,
>   heading-font, radius;
> - the parts `::part(card)`, `card-current`, `card-featured`, `card-once`,
>   `tier-name`, `price`, `price-unit`, `price-sub`, `saving`, `cycle-switch`,
>   `features`, `button`, `button-primary`. For example:
>   `saas-pricing::part(button-primary) { border-radius: 999px }`. The
>   subscription, invoices, credits, credit-history and account widgets carry
>   `card` on their outer panels too (`saas-invoices::part(card)`).

---

#### `GET /api/v1/{app_id}/theme`

Get current theme configuration.

```bash
curl https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/theme \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

**Response `200`:** `{ "data": { ...theme fields... } }`

---

### 11.6 Self-Service Profile

**Auth Type:** User JWT only — `Authorization: Bearer {user_jwt}` (no API key). The user ID is taken from the verified token's `sub` claim; these routes always act on the caller's own account.

**Path prefix:** `/public/v1/`

---

#### `GET /public/v1/me`

Get the authenticated user's own profile.

```bash
curl https://auth-gw.saas-stack.${BASE_DOMAIN}/public/v1/me \
  -H "Authorization: Bearer eyJhbGciOiJSUzI1NiI..."
```

**Response `200`:** `{ "data": { ...user... } }`, the user shape of [§ 11.2](#112-user-management) without `attributes`: any app's token opens this route, and the attributes are the apps' own. An app reads its own with its key ([§ 11.3](#113-user-attributes)).

---

#### `PATCH /public/v1/me`

Update the authenticated user's own profile: `firstName` and/or `lastName`. `email` is accepted only when it is the current address (in any case); it is then ignored, so a form may send the whole profile.

```bash
curl -X PATCH https://auth-gw.saas-stack.${BASE_DOMAIN}/public/v1/me \
  -H "Authorization: Bearer eyJhbGciOiJSUzI1NiI..." \
  -H "Content-Type: application/json" \
  -d '{ "firstName": "Maximilian", "lastName": "Mustermann" }'
```

**Response `200`:** `{ "data": { ...updated user... } }`

> **The address is not changed here.** Any access token of the shared realm reaches this route, whichever app it was issued to, and the address is the login name of every app on the stack. A different `email` is refused with `403` and `{ "error": { "code": "EMAIL_CHANGE_NOT_ALLOWED", "details": { "accountConsoleUrl": "https://auth.${BASE_DOMAIN}/realms/<shared realm>/account" } } }`, and nothing else in the request is written. Send the user to `accountConsoleUrl`: the account console changes the address only after the new one is confirmed by mail. An operator changes it with the platform key (`PATCH /api/v1/:appId/users/:userId`).

---
