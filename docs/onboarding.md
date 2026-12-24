---
title: App onboarding
nav_order: 5
---

# App onboarding

## Onboarding Your First SaaS App

Once your stack is running (sandbox or production), you onboard a SaaS app with
a single API call — and the intended way to make that call is **from the app
itself, on every boot**. Deploying a new SaaS app should be enough to have auth,
billing and MCP ready; the only thing an operator does here is enable
registration for the realm.

That works because onboarding is **convergent**. `POST /api/v1/apps` does not
refuse an app that already exists: it makes the declaration true and leaves
everything else alone. Run it once or a thousand times and you land in the same
place, so an app can safely re-declare itself after every deploy — a new
callback URL, a renamed tier or an added MCP scope is picked up on the next
restart instead of needing someone in the admin portal.

### 8.0 What an app may declare

Selling to consumers — annual-only, unlisted and one-time tiers, the renewal
reminder, the entitlement webhook, mail languages, the contract document, the
app's own checkout wording (`legal`), the App Store and Google Play — is in
`paygate-api.md`, with the routes
an app calls and the links it puts in its footer (`cancelUrl`,
`deleteAccountUrl`).

> **An app declares what only it can know. The stack owns what spans apps.**

| Declared by the app | Owned by the stack |
|---|---|
| `app_id`, `display_name`, `domain` | identity providers |
| OIDC redirect URIs, web origins and post-logout redirect URIs | password policy |
| billing tiers, credit types, `tierAfterRegistration` | MFA |
| GDPR endpoints | realm self-registration |
| the `mcp` block | Keycloak's own SMTP relay and email theme |
| the `email` block — its own mail wording, **and its own SMTP server** | the stack's relay, used by every app that declares none |

The right-hand column is absent from the declaration by design. Those settings
are realm-wide and shared between apps, so an app that declared them would
overwrite an operator's choice — and every other app's — on each restart.

Three consequences are worth knowing before you wire this up:

- **The API key is issued only on first registration.** A converging call
  returns the app without one. Rotating an app's credential because a container
  restarted would be a poor surprise, and the app already holds the key it was
  given.
- **An app declares the amounts; the stack owns the provider objects.** A tier
  carries `monthlyPrice`, `annualPrice` and `currency`, and PayGate creates the
  product and prices in the payment provider from them. What comes back —
  `provider_product_id` and `provider_price_ids` — belongs to the stack:
  convergence reuses an existing product rather than creating a second one, and
  never overwrites those ids. A tier with no amount creates no payment product
  at all, so free and internal tiers cost nothing to declare.

  There is no way to hand the stack a price id you created by hand. An app that
  already sells through its own checkout keeps doing that and simply declares
  its tiers without amounts, which registers the catalogue for tier resolution
  without putting PayGate in the payment path.

  Once a tier has an amount, the app sells it **by name** through
  [`POST /api/v1/{app_id}/users/{user_id}/checkout`](paygate-api.md#post-apiv1app_idusersuser_idcheckout)
  — it never handles a price id, so a later change of payment provider on the
  stack costs the app nothing.

  **Changing the amount on a tier that already exists does not change what
  customers are charged.** Convergence reuses the stored `provider_product_id`
  and rewrites only the displayed amounts; the `provider_price_ids` still point
  at the prices created the first time round, and a Stripe or Paddle price is
  immutable. Re-declaring `pro` at 39.99 gives you a pricing table saying 39.99
  and a checkout still taking 29.99. The stack will not re-price it for you —
  a new provider price does not migrate the subscriptions already on the old
  one, so it would quietly split one tier's customers into two cohorts paying
  different amounts. What it does instead is refuse to let it happen silently:
  the registration response carries a `billing.warnings[]` entry with
  `code: "PRICE_CHANGE_NOT_APPLIED"`, the old amount, the new one and the
  product id, and paygate logs the same thing at `error`. Act on it by changing
  the price in the provider and updating the stored price ids, or by declaring
  a **new tier key** and retiring the old one. Credit packs behave identically.
- **An omitted tier is not deleted.** Convergence adds and updates; it never
  removes a tier customers might be holding.
- **The order of `tiers` is the order the plans are shown in**, and an optional
  `"featured": true` on one of them is the plan the pricing table leads with.
  Convergence stores both as `config_data.sortOrder` and
  `config_data.featured`, so re-declaring the array in a different order
  re-orders every pricing table.

**Two credentials open `POST /api/v1/apps`, and an app's life uses them in
order.** The **first** registration is the operator's: it is made with
`PLATFORM_ADMIN_KEY` — a master credential that can act on any app in the stack
— and it is the one that creates the app and hands back the app's own
`apiKey`. That key carries the `register` scope, so from its second boot the
app converges itself with **its own key**: it can declare that one `app_id`
and no other (a different `app_id` is `403 APP_KEY_MISMATCH`, so it cannot
create apps), and it opens nothing else on the platform API. All four SDK
registrars take either credential and use the app key when both are set.
Once the app holds its key, **drop `PLATFORM_ADMIN_KEY` from the app's
environment**: a compromised app container then yields one app, not every
user's password, every client secret and every licence on the stack. Neither
key belongs in an image.

**Or keep the platform key out of the app entirely: reserve the app first.**
On the admin portal's `/apps`, *Add app* takes a name and returns the app's
own key at once (`POST /api/v1/pending-apps`, [§ 10.3](platform-api.md#103-api-key-management)). The app is **pending**
until its first `POST /api/v1/apps` with that key, which is a first
registration in every respect (client, billing, licence key; rollback on
failure) and turns it `active`. Until then paygate and the gateway refuse the
key, so it can do nothing but that registration. A pending app that is no
longer wanted is deleted from its page, keys and all.

The SDK registrars (`sdk/go`, `sdk/python`, `sdk/dotnet`) are worked examples of an
app that declares itself on every start. `scripts/convergence-probe.py` checks
convergence against a running development stack.

### 8.1 Register the app

Everything below is per app. `auth.passwordPolicy`, `auth.mfa`,
`auth.identityProviders` and `auth.registrationEnabled` are deliberately absent:
they are realm-wide operator settings, not application declarations. A payload
carrying any of them is refused with `400 REALM_WIDE_SETTING` naming the key.
Configure them through the portal's [sign-in policy](authentication.md#operator-pages-and-policy).
A realm created by a registration starts with self-registration open; afterwards
it is operator-controlled.

<!-- {% raw %} -->
```bash
curl -X POST https://platform.sandbox.example.com/api/v1/apps \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "app_id": "myapp",
    "display_name": "My Awesome SaaS",
    "domain": "myapp.example.com",
    "theme": {
      "primaryColor": "#4F46E5",
      "secondaryColor": "#FFFFFF",
      "backgroundColor": "#F9FAFB",
      "logoUrl": "https://myapp.example.com/logo.png",
      "faviconUrl": "https://myapp.example.com/favicon.ico",
      "displayName": "My Awesome SaaS",
      "supportEmail": "support@myapp.example.com"
    },
    "auth": {
      "redirectUris": ["https://myapp.example.com/callback", "http://localhost:3000/callback"],
      "webOrigins": ["https://myapp.example.com", "http://localhost:3000"],
      "postLogoutRedirectUris": ["https://myapp.example.com/signed-out"],
      "initiateLoginUri": "https://myapp.example.com/login"
    },
    "gdpr": {
      "deleteUserUrl": "https://myapp.example.com/api/gdpr/delete",
      "exportUserDataUrl": "https://myapp.example.com/api/gdpr/export",
      "suspendUserUrl": "https://myapp.example.com/api/gdpr/suspend",
      "webhookSecret": "a-shared-secret-at-least-32-characters"
    },
    "terms": {
      "version": "2026-09-01",
      "url": "https://myapp.example.com/terms",
      "title": { "en": "My SaaS Terms of Service", "de": "Nutzungsbedingungen" }
    },
    "email": {
      "brandName": "My SaaS App",
      "supportEmail": "help@myapp.example.com",
      "replyTo": "support@myapp.example.com",
      "templates": {
        "payment.failed": {
          "subject": "{{holderName}}, we couldn't take your payment"
        }
      }
    },
    "billing": {
      "provider": "paddle",
      "tierAfterRegistration": "free",
      "creditTypes": [
        { "id": "basic-credits", "displayName": { "en": "Basic Credit", "de": "Basis-Guthaben" } }
      ],
      "tiers": [
        {
          "key": "free",
          "displayName": { "en": "Free / Pay as you go", "de": "Kostenlos" },
          "credits": [{ "id": "basic-credits", "addOnSubscription": 50 }],
          "features": [{ "en": "5 projects", "de": "5 Projekte" }, { "en": "50 credits", "de": "50 Guthaben" }]
        },
        {
          "key": "basic",
          "displayName": { "en": "Basic", "de": "Basis" },
          "billingName": "Basic",
          "monthlyPrice": "9.99",
          "currency": "EUR",
          "credits": [{ "id": "basic-credits", "monthlyReload": 500, "monthlyCap": 700 }],
          "features": [{ "en": "500 credits/month", "de": "500 Guthaben/Monat" }]
        },
        {
          "key": "pro",
          "displayName": { "en": "Pro", "de": "Pro" },
          "billingName": "Pro",
          "monthlyPrice": "29.99",
          "annualPrice": "299.99",
          "currency": "EUR",
          "credits": [{ "id": "basic-credits", "monthlyReload": 2000, "monthlyCap": 4500, "annualReload": 26000, "annualCap": 30000 }],
          "features": [{ "en": "2000 credits/month", "de": "2000 Guthaben/Monat" }]
        }
      ],
      "creditPacks": [
        { "key": "credits-100", "displayName": { "en": "100 Credits" }, "billingName": "100 Credits", "credits": [{ "id": "basic-credits", "amount": 100 }], "price": "4.99", "currency": "EUR" },
        { "key": "credits-500", "displayName": { "en": "500 Credits" }, "billingName": "500 Credits", "credits": [{ "id": "basic-credits", "amount": 500 }], "price": "19.99", "currency": "EUR" },
        { "key": "credits-1000", "displayName": { "en": "1000 Credits" }, "billingName": "1000 Credits", "credits": [{ "id": "basic-credits", "amount": 1000 }], "price": "34.99", "currency": "EUR" }
      ]
    }
  }'
```
<!-- {% endraw %} -->

**`auth.postLogoutRedirectUris`** (optional) lists where your app may send the
browser after signing somebody out — the `post_logout_redirect_uri` of an
RP-initiated logout ([§ 14.2](sdks.md#142-sign-in-packagesoidc)). Absolute `http(s)` URLs, `*` allowed at the end
the way Keycloak allows it in redirect URIs. **Omitted or empty, the client
accepts any of its `redirectUris`** (Keycloak's `+`), so logout works for every
app without declaring anything; declare the list when the page you land on
after a logout is not one of your callbacks. Every registration writes it, so
it is what the app declares **now**: dropping the field returns the client to
`+`. It cannot go through `PATCH` — like the rest of `auth`, it changes
Keycloak.

**`auth.initiateLoginUri`** (optional) is where your app starts a sign-in of
its own accord — OpenID Connect Core § 4's `initiate_login_uri`: a plain `GET`
that sends the browser into your usual sign-in. The consent gate uses it when a
login comes back to a flow that no longer exists: Keycloak keeps a login form
alive for 30 minutes and then restarts it with the ORIGINAL `state`, and the
gate parks a flow for an hour, so a tab left open long enough returns to
nothing. With this address the gate answers `303` to it, your app starts a
fresh sign-in, and the probe finishes it from the Keycloak session the login
just created — the person types nothing twice, and the account selector is
skipped for that one sign-in. Without it they get the gate's error page with
a link to `domain`. It is kept on the app record only (never in Keycloak) and
is ignored for MCP sign-ins, which only the MCP client can restart. Your own
state cookie should outlive the gate's hour, or the restart is what saves
the sign-in rather than the flow.

### 8.2 Save the response

The response contains everything your SaaS app needs. `apiKey` appears **only on
the first registration** — a converging call ([App onboarding](#onboarding-your-first-saas-app)) returns the same document
without it, because the app already holds its key. It is issued with the scopes
`auth, billing, credits, register`; `register` is what lets the app make this
very call on every later boot without the platform admin key ([§ 8.0](#80-what-an-app-may-declare)):

```json
{
  "appId": "myapp",
  "displayName": "My Awesome SaaS",
  "domain": "myapp.example.com",
  "status": "active",
  "apiKey": "ssk_test_xxxxxxxxxxxxxxxxxxxx",
  "auth": {
    "tenantId": "myapp",
    "displayName": "My Awesome SaaS",
    "enabled": true,
    "client": {
      "clientId": "myapp-app",
      "name": "My Awesome SaaS Application",
      "secret": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "redirectUris": ["https://myapp.example.com/callback", "http://localhost:3000/callback", "https://auth-gw.saas-stack.example.com/api/v1/_gate/return"],
      "postLogoutRedirectUris": ["https://myapp.example.com/signed-out"],
      "enabled": true
    }
  },
  "billing": {
    "appId": "myapp",
    "products_created": 6,
    "tiers": [
      { "key": "free", "provider_product_id": "", "provider_price_ids": {} },
      { "key": "basic", "provider_product_id": "pro_...", "provider_price_ids": { "monthly": "pri_..." } },
      { "key": "pro", "provider_product_id": "pro_...", "provider_price_ids": { "monthly": "pri_...", "yearly": "pri_..." } }
    ],
    "creditPacks": [
      { "key": "credits-100", "provider_product_id": "pro_...", "provider_price_ids": { "one_time": "pri_..." } }
    ]
  },
  "licensing": {
    "publicKey": "MCowBQYDK2VwAyEA…",
    "certExpiresAt": "2027-02-07T10:00:00.000Z",
    "rootPublicKey": "MCowBQYDK2VwAyEA…"
  },
  "createdAt": "2026-02-07T10:00:00Z"
}
```

> **Only `apiKey` is once-only.** The raw API key is returned as the top-level
> `apiKey` on the **first** registration and never again — store it immediately.
> The OIDC client secret, `auth.client.secret`, is different: it comes back on
> **every** registration, converging calls included, because convergence reads
> the client out of Keycloak and Keycloak returns its secret. That is not an
> accident to be worked around — all four SDK registrars depend on it, which is
> how `clientSecret()` (Node), `bg.ClientSecret()` (Go) and
> `StackClientSecretProvider.GetAsync` (.NET) can hand a restarted app its
> secret without anyone having stored it ([§ 14.2](sdks.md#142-sign-in-packagesoidc)).

**The `licensing` block.** Registration also mints this app's licence signing
key, and the response carries the **public** halves of it ([Offline licence issuance](licensing.md)). Nothing
private is in there and nothing private ever can be: `publicKey` is the app's
own verification key, `rootPublicKey` is the root that signed the app's
certificate, and `certExpiresAt` is when that certificate needs re-issuing.
`rootPublicKey` is the value you bake into a build so it can verify licences
offline.

Two things about it:

- **The key is minted once and never re-minted.** A converging call returns the
  same `licensing` block it returned the first time. Re-minting would invalidate
  every licence already issued under the old key, and this is a call an app
  makes on every boot.
- **`licensing` can be absent, and the registration still succeeded.** If
  minting fails, the failure is logged
  (`Failed to mint the app licence signing key; registration stands…`) and the
  registration is **not** rolled back — an app left without an API key because
  its signing key could not be minted would be the worse outcome. The key is
  minted on the app's first licence issuance instead. So do not treat a missing
  `licensing` block as a failed registration; treat it as "check the
  platform-api log, and expect the key at first issuance".

**The `consents` list — every document your app needs accepted.** Your app's
own; the **platform** terms come first, are the operator's, and no app
can declare them ([Versioned consent](authentication.md#versioned-consent)). Declaring this block is the entire integration: the
stack hosts the page, themed for your app, in the sign-in path, in twenty-two
locales, with one checkbox and one link per document. Your app renders nothing,
links nothing and stores nothing.

```json
"consents": [
  { "key": "terms", "version": "2026-09-01", "url": "https://myapp.example.com/terms",
    "title": { "en": "Terms of Service", "de": "Nutzungsbedingungen" } },
  { "key": "dpa", "version": "2026-08-14", "url": "https://myapp.example.com/dpa",
    "title": { "en": "Data Processing Agreement" } },
  { "key": "marketing", "version": "1", "url": "https://myapp.example.com/marketing",
    "title": { "en": "Product news by email" }, "required": false }
]
```

| Field | Required | What it does |
|---|---|---|
| `key` | yes | The document's identity **inside your app** — `terms`, `dpa`, `marketing`. Lowercase letters, digits, `-` and `_`, up to 64 characters, unique within the list. `(app, key, version)` is what a consent record names, so raising one document's version re-asks that document and nothing else. A key is for ever: changing it does not rename a document, it declares a new one and asks everybody again. |
| `version` | yes | Opaque — a date, a semver, anything. **Raising it asks every user again** for that document, and does not invalidate a single record of what they accepted before. |
| `url` | yes | Where the document lives. Rendered as the link on the gate. Never fetched by the stack; a terms page must not depend on your server being up at the moment somebody signs in. |
| `title` | no | `locale -> heading`, shown above the link. Falls back to your app's display name for the `terms` key, and to the key itself for any other — so declare a title for anything past `terms`. |
| `required` | no, default **`true`** | `false` shows the document, does not block on it, and records the answer either way. That is what a marketing or analytics consent needs: the **refusal** is a row, because "asked and said no" is a materially different fact from "never asked". |

**Order is the presentation order.** The platform's document is always first —
it is stack-owned and no payload can move it — and yours follow in the order
you wrote them.

**`terms` is the one-document shorthand, and it is fully supported.** It is
exactly `consents: [{ "key": "terms", …, "required": true }]`. An app with one
document should send it and needs to know none of the above:

```json
"terms": {
  "version": "2026-09-01",
  "url": "https://myapp.example.com/terms",
  "title": { "en": "My SaaS Terms of Service", "de": "Nutzungsbedingungen" }
}
```

Send one form or the other. A payload carrying **both** is refused with
`CONSENT_DECLARATION_AMBIGUOUS`: they are two spellings of one thing, and a
payload that sends both believes something about the precedence between them.

The states differ exactly as `email.smtp`'s do, and none of them ever deletes a
consent record:

```json
// omitted               -- keep whatever is stored. Convergence merges; it
//                          does not delete what was not mentioned.
"consents": [ ... ]   // exactly these documents, in this order. A key you
//                          DROP from the list stops being asked; every record
//                          against it stays, exportable and auditable.
"consents": []        // this app asks for nothing of its own. Your users are
"consents": null      // asked for the PLATFORM document alone, even on a
"terms": null         // stack that configures a default app document.
```

**A version cannot be edited.** Re-declaring a `(key, version)` you have
already used, with different `url` or `title`, is refused:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "The \"dpa\" document is already recorded for this app at version \"2026-08-14\" with different content. Raise its version rather than editing a document users have already accepted …",
    "details": { "code": "TERMS_VERSION_IMMUTABLE", "key": "dpa", "version": "2026-08-14", "storedUrl": "…", "declaredUrl": "…" }
  }
}
```

Handle `TERMS_VERSION_IMMUTABLE` by raising the version named by `key` and
`version` rather than changing an already-accepted document.

It is a refusal and not a warning because registration is **convergent and runs
on every boot**: a warning would scroll past on the first deploy of a changed
document and never be seen again, while every consent already recorded names
that version and would quietly stop meaning what it said. Re-declaring the
identical block is idempotent and returns `201` as usual, so an app may boot as
often as it likes.

**There is nothing else to do.** No endpoint to expose, no webhook, no
checkbox, no page. If your app finds itself rendering a terms screen, something
has gone wrong with the integration — see [Versioned consent](authentication.md#versioned-consent).

### 8.3 Put credentials in your SaaS app

```bash
# Your SaaS app's .env file
OIDC_ISSUER=https://auth.${BASE_DOMAIN}/realms/saas-stack            # what tokens say in `iss`; nobody is sent there
OIDC_AUTHORIZATION_URL=https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/protocol/openid-connect/auth
OIDC_TOKEN_URL=https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/protocol/openid-connect/token
OIDC_CLIENT_ID=myapp-app
OIDC_CLIENT_SECRET=a1b2c3d4-e5f6-7890-abcd-ef1234567890
SAAS_STACK_PAYGATE_URL=https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp
SAAS_STACK_API_KEY=ssk_test_xxxxxxxxxxxxxxxxxxxx
```

Send users to the gateway's two addresses, never to the ones Keycloak's own discovery
names: the consent gate and your app's rules, such as a closed registration, are checked
at the gateway, and a sign-in past it fails nowhere ([OIDC client configuration](sdks.md#142-sign-in-packagesoidc)).
The SDKs take them from the gateway's discovery,
`https://auth-gw.saas-stack.${BASE_DOMAIN}/api/v1/myapp/.well-known/openid-configuration`.

That's it. Your SaaS app now has auth and billing.

> **Note on Paddle products/prices:** The Platform API orchestrator automatically creates Paddle products and prices via the PayGate internal API. You do **not** need to manually create products in the Paddle dashboard — the `billing.tiers` and `billing.creditPacks` in the onboarding request are used to auto-provision everything in Paddle's sandbox (or production) environment. Price IDs are stored in the `billing_config` table and returned in the response.

### 8.4 Test App (Demo)

The `docker_compose_pkg_dev/` directory includes a ready-to-run test application that demonstrates the full integration using the `@saas-stack/widgets` library. It performs the complete onboarding flow automatically on startup:

1. Waits for Platform API to be healthy
2. On its first start, calls `POST /api/v1/apps` to register itself (creates the OIDC client in the shared realm and the payment products and prices)
3. On every later start, updates its domain and creates a new API key with the platform key

It takes shortcuts a real app must not: it holds the platform key, and it mints a key on
every start. A real app declares itself on every start with its own app key, as described
in [§ 8.0](#80-what-an-app-may-declare).

The test app uses `<saas-pricing>`, `<saas-credits>`, `<saas-account>`, `<saas-plan-badge>`, and `<saas-credit-balance>` widgets for all billing UI — serving as a reference implementation of the widget-based integration approach (see [Widgets](widgets.md)).

**Running the test app:**

```bash
cd docker_compose_pkg_dev
docker compose -f docker-compose.yml -f compose.build.yaml -f docker-compose.local-http.yml up -d --build
# Watch bootstrap logs:
docker compose logs -f test-app
```

The three files build the images from the checkout and serve plain HTTP on port 8080
([Development](development.md#local-stack)).

**What to expect in the logs:**

```
[bootstrap] Starting full-stack bootstrap...
[bootstrap] Platform API is up (status: 200)
[bootstrap] Keycloak is up
[bootstrap] Registering app with platform-api...
[bootstrap] App registered. API key: ssk_test_xxxxxxxx...
[bootstrap] Client secret: xxxxxxxx...
[bootstrap] Bootstrap complete!
```

**Testing the full flow:**

1. Visit `http://test-app.saas-stack.saas.localtest.me:8080/` (`https://test-app.saas-stack.${BASE_DOMAIN}/` behind TLS)
2. Click "Get Started" → register a new account and accept the terms on the consent page
3. Go to Pricing → click "Subscribe to Basic"
4. Complete checkout with the provider's test card `4242 4242 4242 4242`, any future expiry, any CVV
5. After webhook processes: Dashboard shows "Basic" tier + 500 credits
6. Click "Use 5 Credits" → real credit deduction via PayGate
7. Go to Credits → "Buy 100 Credits" → Paddle checkout → credits added after webhook

**Paddle webhook URL:** Configure your Paddle sandbox webhook to point to `https://paygate.saas-stack.${BASE_DOMAIN}/webhooks/paddle` (no app ID — it's resolved from the checkout payload automatically).

---

## Authentication Model

IT-Trail SaaS Stack uses a **dual-auth model** with three authentication levels.

### 9.1 Authentication levels

| Level | Who | Header(s) | Used For |
|---|---|---|---|
| **Platform Admin** | Stack operator (you) | `Authorization: Bearer {PLATFORM_ADMIN_KEY}` | App management, stack configuration |
| **App Admin** | SaaS app backend (server-to-server) | `Authorization: Bearer {app_api_key}` | User management, billing config, analytics |
| **App + User** | SaaS app on behalf of a logged-in user | `Authorization: Bearer {app_api_key}` + `X-User-Token: {jwt}` | Credits, checkout, subscription (user-facing) |

### 9.2 How dual-auth works

For user-facing operations (checking credits, creating checkouts, deducting credits), the stack requires **both** the app's API key and the user's JWT token:

```bash
# Example: deduct credits for the logged-in user
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/credits/deduct \
  -H "Authorization: Bearer ssk_live_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9..." \
  -H "Content-Type: application/json" \
  -d '{ "credit_type_id": "basic-credits", "amount": 5, "reason": "image_generation", "idempotency_key": "req_abc123" }'
```

**Why?** The `Authorization` header proves which app is calling. The `X-User-Token` header cryptographically proves which user the action is for — the stack verifies the JWT signature against the auth provider's JWKS and extracts the `user_id` from the `sub` claim. This prevents a compromised backend from acting on arbitrary users.

### 9.3 When X-User-Token is NOT required

Admin endpoints that target users by ID (for support dashboards, admin tools) only need the API key:

```bash
# Example: admin adds bonus credits to a specific user
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../credits/add \
  -H "Authorization: Bearer ssk_live_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{ "credit_type_id": "basic-credits", "amount": 100, "reason": "support_compensation" }'
```

### 9.4 API key format

| Prefix | Environment |
|---|---|
| `ssk_test_` | Sandbox stack |
| `ssk_live_` | Production stack |

---
