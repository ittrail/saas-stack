---
title: Platform API
nav_order: 15
---

# Platform API

**Base URL:** `https://platform.saas-stack.{domain}/api/v1`
**Auth:** `Authorization: Bearer {PLATFORM_ADMIN_KEY}` (all endpoints)

### 10.1 Health & Info

---

#### `GET /api/v1/health`

Check health of all stack services. Behind `adminAuth` (Bearer `PLATFORM_ADMIN_KEY`). Returns `200` when every dependency is healthy and `503` when any is down; the top-level `status` is `healthy` or `degraded` accordingly.

```bash
curl https://platform.saas-stack.${BASE_DOMAIN}/api/v1/health \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

**Response `200` (healthy) / `503` (degraded):**

```json
{
  "status": "healthy",
  "service": "platform-api",
  "timestamp": "2026-02-07T10:00:00.000Z",
  "checks": {
    "postgres": { "status": "healthy", "latencyMs": 3 },
    "redis": { "status": "healthy", "latencyMs": 1 },
    "authGateway": { "status": "healthy", "latencyMs": 12 },
    "paygate": { "status": "healthy", "latencyMs": 9 },
    "licensing": { "status": "healthy", "latencyMs": 2, "detail": "ok" }
  }
}
```

Each check is `{ "status": "healthy" | "unhealthy", "latencyMs": number, "error"?: string }`.
`licensing` adds `detail`: whether the stack can open its own licence signing keys.
`not_configured` is healthy (a stack that sells no licences needs no keys); keys that
exist and cannot be opened (`unreadable`) make it unhealthy.

---

#### `GET /api/v1/providers`

List active and available provider adapters.

```bash
curl https://platform.saas-stack.${BASE_DOMAIN}/api/v1/providers \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

**Response `200`:**

```json
{
  "auth": {
    "active": "keycloak",
    "available": ["keycloak"]
  },
  "billing": {
    "active": "paddle",
    "available": ["paddle"]
  }
}
```

---

### 10.2 App Management

---

#### `POST /api/v1/apps`

Onboard a new SaaS application. Creates the auth tenant, billing products, and returns all credentials.

See Section 8.1 for a full example request and response.

**What happens internally:**

1. Ensures the shared Keycloak realm exists (created idempotently on first app registration)
2. Registers an OIDC client for the app within the shared realm — or converges
   the existing one: redirect URIs, web origins, and where RP-initiated logout
   may land (`auth.postLogoutRedirectUris`, Keycloak's `+` — the redirect URIs —
   when none are declared)
3. Social logins are **not** part of it: identity providers are realm-wide and
   the operator's ([Operator pages and policy](authentication.md#operator-pages-and-policy)); a declaration naming them is `400 REALM_WIDE_SETTING`
4. Creates Paddle products and prices for all tiers and credit packs
5. Stores billing configuration in PayGate database
6. Stores the app row — **merging** the declared config over what is already
   there, and reviving the app if it was soft deleted (see
   `DELETE /api/v1/apps/{app_id}` below)
7. Issues an API key, but only if the app has no key rows at all
8. Mints the app's licence signing key if it has none, and puts its public
   halves in the `licensing` block of the response. **This step alone is
   non-fatal**: if it fails the registration still stands and the key is minted
   at first issuance
9. Returns OIDC credentials + PayGate API key + `licensing`

---

#### `GET /api/v1/apps`

List all registered apps.

```bash
curl https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

**Response `200`:**

```json
{
  "apps": [
    {
      "appId": "myapp",
      "displayName": "My Awesome SaaS",
      "domain": "myapp.example.com",
      "status": "active",
      "config": { "auth": { }, "billing": { }, "theme": { }, "gdpr": { } },
      "authTenantId": "myapp",
      "createdAt": "2026-02-07T10:00:00Z",
      "updatedAt": "2026-02-07T10:00:00Z"
    }
  ]
}
```

---

#### `GET /api/v1/apps/{app_id}`

Get the stored record for a specific app. Returns the app row and its persisted `config` object (auth, billing, theme, and gdpr blocks as supplied at onboarding) — no computed billing stats or usage counts.

**Secrets come back redacted**, here and in the list: `gdpr.webhookSecret` reads
as `"__redacted__gdpr_webhook_secret__"`, each `auth.identityProviders[].clientSecret`
as `"__redacted__idp_client_secret__"`, and `email.smtp.password` as
`"__redacted__"`. The URLs, hosts and client ids around them survive, so the record
can be debugged. Writing a redacted record straight back — `PATCH` with the `gdpr`
block, or a `POST /api/v1/apps` that echoes the markers — **keeps the stored
secrets**; so does a `gdpr` block that omits `webhookSecret`. A marker with nothing
stored behind it is refused (`400`, `gdpr.webhookSecret`), never stored.

```bash
curl https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps/myapp \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

**Response `200`:**

```json
{
  "appId": "myapp",
  "displayName": "My Awesome SaaS",
  "domain": "myapp.example.com",
  "status": "active",
  "config": { "auth": { }, "billing": { }, "theme": { }, "gdpr": { } },
  "authTenantId": "myapp",
  "createdAt": "2026-02-07T10:00:00Z",
  "updatedAt": "2026-02-07T10:00:00Z"
}
```

---

#### `PATCH /api/v1/apps/{app_id}`

Update an app's stored record. Supports partial updates. Everything is optional,
and it accepts exactly this and nothing else:

| Field | What it does |
|---|---|
| `display_name`, `domain` | The columns of the same name. |
| `config` | The free-form escape hatch, **shallow-merged** into the existing `config` (top-level keys are replaced, not deep-merged). |
| `gdpr`, `licensing`, `email` | The registration blocks of the same name, validated with the **same shapes** `POST /api/v1/apps` validates, merged into `config` under their own key. `email`'s SMTP password goes through the same sealing a registration does, so re-sending the redaction marker keeps the stored credential. |

**An unknown top-level key is a `400` that names it.** The endpoint either
applies the supplied block or refuses it; it never reports success after
silently discarding an unknown field. The `gdpr` shape is the one taught by
[the GDPR integration guide](gdpr.md).

**`auth`, `theme`, `mcp`, `terms` and `billing` are refused here too, with a
`400` that says where to send them.** Each is a declaration about something
outside this database — Keycloak clients, realm attributes and client scopes; a
payment provider's product catalogue; a consent document that can refuse the call
outright when a version is reused for different text. Storing one in `config`
without making the remote call would leave the record claiming a state the stack
is not in, which is the same lie. `POST /api/v1/apps` is convergent and is the
call an app already makes on every boot, so send them there.

`POST /api/v1/apps` is strict in the same way: a misspelled or unknown key at
any depth is a `400` that names its full path.

```bash
# Example: rename the app, merge a custom config flag, converge the GDPR block
curl -X PATCH https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps/myapp \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "display_name": "My Renamed SaaS",
    "domain": "app.myapp.example.com",
    "config": { "featureFlags": { "betaCredits": true } },
    "gdpr": {
      "deleteUserUrl": "https://myapp.example.com/api/gdpr/delete-user",
      "exportUserDataUrl": "https://myapp.example.com/api/gdpr/export-user",
      "webhookSecret": "a-random-string-of-at-least-32-characters"
    }
  }'
```

A block the call does not mention keeps whatever it had — the same merge
semantics convergence uses. `npm run test:app-lifecycle` proves all of it.

**Response `200`:**

```json
{
  "appId": "myapp",
  "displayName": "My Renamed SaaS",
  "domain": "app.myapp.example.com",
  "status": "active",
  "config": { "featureFlags": { "betaCredits": true } },
  "createdAt": "2026-02-07T10:00:00Z",
  "updatedAt": "2026-02-07T10:05:00Z"
}
```

---

#### `DELETE /api/v1/apps/{app_id}`

Deactivate an app (soft delete, the default) or remove it (`?hard=true`).
Answers `204 No Content` on success; there is no response body.

```bash
# Soft delete -- reversible, see below
curl -X DELETE https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps/myapp \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"

# Hard delete (permanent): the app row, its API keys, the consent documents it
# declared and every acceptance recorded against them, then the realm client
# and the billing config. The platform's own consent records stay.
# REFUSED with 409 if the app holds a licence signing key -- see below.
curl -X DELETE "https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps/myapp?hard=true" \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"

# Hard delete an app that has a signing key: burning the key, on the record.
curl -X DELETE "https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps/myapp?hard=true&purge_licensing=true" \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

> **`?hard=true` on its own is not enough for almost any real app.**
> Registration mints a per-app licence signing key ([Offline licence issuance](licensing.md)), so every app
> onboarded since licensing shipped has one. A hard delete destroys it and it
> cannot be regenerated — a new key is a *different* key, and every licence the
> app ever sold was signed by the old one. Licences already issued still
> **verify** (the app certificate travels inside the licence and checks against
> the root, which survives); what is lost forever is the ability to **renew or
> re-issue** under that key.
>
> So the call refuses rather than warning: **`409 Conflict`, nothing deleted**,
> with a message naming the escape hatch. Re-send with
> `&purge_licensing=true` to say you meant it — the destruction is then logged
> with the public key, on the record as a deliberate act. There is deliberately
> no way to do it by accident. If you only want the app to stop working,
> **soft delete instead**: it keeps the key.

**What a soft delete actually stops.** It marks the app row, and:

- the app's Keycloak OIDC client is **disabled**, so nobody can complete a
  sign-in — including a client talking to Keycloak directly, past the gateway;
- the Auth Gateway refuses the app's `auth`, `token`, `introspect` and
  `userinfo` flows (`certs`, `.well-known` and `logout` still answer:
  publishing verification metadata grants nobody access, and signing out of a
  deleted app is something a user should still be able to do);
- PayGate refuses the app's API keys **and** its user tokens, so nothing more
  can be sold, changed or spent under it.

The realm, the users and their credentials all survive.

**Undoing a soft delete: re-register the app.** That is the only way to do it,
and there is no `PATCH status=active` that does it instead. `POST /api/v1/apps`
with the same `app_id` finds the soft-deleted row and **revives** it
(`orchestrator.ts:187-192,296-300`): `status` returns to `active`, `deletedAt`
is cleared, the OIDC client is re-enabled, and the declaration converges as
usual. The gateway logs `App was soft deleted; re-registration revives it`.

Re-registration explicitly clears the deletion marker as well as converging
the declaration, so the app becomes visible and usable again.

Two consequences worth knowing:

- A revived app does **not** get a new API key, because it still has its old
  ones. A key is issued only when the app has **zero** key rows ([§ 10.3](#103-api-key-management)) — so
  an app whose keys were all revoked *does* get one back on revival, while one
  that simply kept its keys keeps them. Store the key from the first
  registration; revival will not hand you another.
- An app that self-registers on every boot revives **itself** the moment it is
  redeployed or restarted. If you soft delete an app to take it out of service,
  stop the app as well, or its next boot puts it straight back.

> **There is no automatic purge.** A soft-deleted app's data is kept
> **indefinitely** until someone hard deletes it. Include that retention in
> your data-lifecycle policy.

---

### 10.3 API Key Management

---

#### `POST /api/v1/pending-apps`

Reserve an app id and issue its key, **without registering anything**: no
Keycloak client, no billing, no licence key. The app makes its own first
registration with the key (`POST /api/v1/apps`, `Authorization: Bearer ssk_…`,
the reserved `app_id`), which completes it. The admin portal's *Add app* on
`/apps` calls this. Platform key only.

```bash
curl -X POST https://platform.saas-stack.${BASE_DOMAIN}/api/v1/pending-apps \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}" \
  -H "Content-Type: application/json" \
  -d '{ "display_name": "Demoapp Print" }'
```

| Field | Required | |
|---|---|---|
| `display_name` | yes | 1–255 characters |
| `app_id` | no | Derived from the name otherwise: lowercased, `ä ö ü ß` → `ae oe ue ss`, other accents dropped, everything else → `-`, at most 50 characters. A name that leaves fewer than two characters, or `platform`, is a `400` asking for an explicit id. |
| `scopes` | no | Default `auth, billing, credits, register`. `register` is always added: without it the key could not make the registration it exists for. |
| `key_name` | no | Default `Default API Key` |
| `expires_at` | no | ISO date-time in the future; never expires otherwise |

**Response `201`:** `{appId, displayName, status: "pending", apiKey, keyId,
prefix, name, scopes, expiresAt?, createdAt}`. `apiKey` is returned only here.
An id that any row holds, a soft-deleted app's included, is `409
APP_ID_TAKEN` (re-registering a soft-deleted app revives it; that is a
different act).

**Pending, in the rest of the stack.** paygate and the auth-gateway refuse
every key of an app whose status is not `active`, and the consent gate refuses
its sign-ins, so a pending app's key opens nothing but its own first
registration. That registration issues **no** second key (the app already
holds one); with the platform key instead, the same holds. `DELETE
/api/v1/apps/{app_id}` on a pending app removes it outright, keys and all,
whatever `hard` says: there is nothing to keep. Pending apps never expire on
their own; they are listed with their status and deleted by hand.

---

#### `POST /api/v1/apps/{app_id}/api-keys`

Generate a new API key for a SaaS app.

```bash
curl -X POST https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps/myapp/api-keys \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "production-backend",
    "scopes": ["app_admin", "billing", "credits"],
    "expires_at": "2027-02-07T00:00:00Z"
  }'
```

**Response `201`:**

```json
{
  "keyId": "key_abc123",
  "apiKey": "ssk_test_xxxxxxxxxxxxxxxxxxxx",
  "prefix": "ssk_test_",
  "name": "production-backend",
  "scopes": ["app_admin", "billing", "credits"],
  "expiresAt": "2027-02-07T00:00:00Z"
}
```

> **Important:** The `apiKey` value is only returned once. Store it immediately in a secure location (e.g., your SaaS app's `.env` file or a secrets manager). If the request omits `expires_at`, the `expiresAt` field is absent (the key never expires).

**Scopes (enforced).** API keys carry coarse scopes; the services reject a key that lacks the scope required by the endpoint. Issue least-privilege keys:

| Scope | Grants |
|---|---|
| `app_admin` | Auth Gateway user management **within the app** (create/update users, reset-password mail, the app's own attributes, leave-app). In shared-realm mode it does **not** grant creating a user with a password or a verified address, `set-password`, an email change, enable/disable or deleting the identity — those are the platform's ([§ 11.2](auth-gateway-api.md#112-user-management)). |
| `auth` | Carried by the default onboarding key; auth-scoped marker (Auth Gateway management endpoints are gated specifically by `app_admin`) |
| `billing` | PayGate billing-admin routes **and** user billing routes |
| `credits` | PayGate user credit routes (deduct, balance, history) |
| `register` | `POST /api/v1/apps` for the key's **own** `app_id` only ([§ 8.0](onboarding.md#80-what-an-app-may-declare)) — the credential an app converges itself with after its first registration |

The scopes are an enum; anything else — `*` included — is a `400`. A key for an app the platform does not have, or has soft-deleted, is a `404`. The default key created during onboarding has `["auth", "billing", "credits", "register"]` — enough for checkout/credits and to re-register on every boot, but **not** user management (add `app_admin` for that). `PLATFORM_ADMIN_KEY` opens everything.

---

#### `GET /api/v1/apps/{app_id}/api-keys`

List all API keys for an app. Key values are masked.

```bash
curl https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps/myapp/api-keys \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

---

#### `DELETE /api/v1/apps/{app_id}/api-keys/{key_id}`

Revoke an API key immediately. Any requests using this key will be rejected.

```bash
curl -X DELETE https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps/myapp/api-keys/key_abc123 \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

---

### 10.4 GDPR — User Data Export & Deletion

**Auth Type:** Platform Admin (Bearer `PLATFORM_ADMIN_KEY`)

These endpoints fulfil GDPR data-subject requests. Both fetch the user's identity from the Auth Gateway and (if the app configured a `gdpr` block at onboarding) call the app's own signed webhook — requests carry `X-Signature` and `X-Timestamp` headers. `X-Signature` is `sha256=` followed by the HMAC-SHA256, keyed with `gdpr.webhookSecret`, of the string `` `${timestamp}.${body}` `` — **the timestamp and a literal `.` prefix the body, so signing the body alone produces a different digest and every request fails verification**. `X-Timestamp` is the Unix timestamp in seconds that went into that string. See [`gdpr.md`](gdpr.md) for a verification example.

---

#### `POST /api/v1/apps/{app_id}/users/{user_id}/export`

Export all data held for a user (GDPR Art. 20). The request is placed through one app — which has to hold the user — and **spans every app the person is a member of** (the `app_access_*` markers, read from the realm-wide directory). For each app: its own exported data via its `gdpr.exportUserDataUrl`, signed with that app's own secret, and everything **PayGate** holds for it — subscriptions, credit balances, gifted credits, the credit ledger, invoices (`financialTransactions`), licences and mail history. Plus the Auth Gateway **identity** and the consent records, which are not any app's. Licence keys are included deliberately: the customer paid for the artefact, and a portability export that withheld it would be portability in name only. `apps[]` carries every app's halves, the requesting app first; `appData` and `billing` at the top level are the requesting app's. If a source cannot be collected the others are still returned and `warning` names what is missing (`warnings` carries them individually, per app).

An app's webhook URL is checked before it is called: http(s) only, a public address (loopback, private, link-local, CGNAT and their IPv6 spellings are refused), the connection pinned to the address that was checked, and **no redirect followed** — a `3xx` from the app is a failed call. `GDPR_WEBHOOK_ALLOW_PRIVATE=true` lifts the address rule for a laptop stack, where every `*.localtest.me` name is `127.0.0.1`; never on a stack that faces the internet.

```bash
curl -X POST https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps/myapp/users/550e8400.../export \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

**Response `200`:**

```json
{
  "appId": "myapp",
  "userId": "550e8400-e29b-41d4-a716-446655440000",
  "exportedAt": "2026-02-07T10:00:00.000Z",
  "identity": { "userId": "550e8400-...", "email": "max@example.com" },
  "appData": { "projects": [] },
  "billing": {
    "subscriptions": [{ "tier": "pro", "status": "active", "…": "…" }],
    "creditBalances": [],
    "giftedCredits": [],
    "creditTransactions": [],
    "financialTransactions": [{ "amountValue": "9.99", "amountCurrency": "EUR", "…": "…" }],
    "licenses": [{ "holder": "Max Muster", "licenseKey": "…", "…": "…" }],
    "mailDeliveries": [],
    "customerSettings": [],
    "entitlementGrants": [],
    "checkoutOrders": [],
    "cancellationRequests": [],
    "appWebhookOutbox": []
  },
  "warning": "GDPR export endpoint not configured for this app"
}
```

The `warning` field is present only when one of the three sources could not be
collected; `billing` is `null` when PayGate was the one that failed.

---

#### `POST /api/v1/apps/{app_id}/users/{user_id}/delete`

Delete a user (GDPR Art. 17). The order is placed through one app — which has to hold the user, or any app when the account carries no membership at all — and, like the export, **spans every app the person is a member of**, in steps that stop at the first failure: every member app's delete webhook (each signed with that app's own secret; an app with none configured is reported as `not_configured` and skipped), then **PayGate's erasure** of everything the billing database holds, then the consent records, then the Keycloak identity. **The other apps are asked as well**: an account carries no marker of an app it has left, or that it reached without passing the consent gate. Every app that declares a `deleteUserUrl` gets the user id, with an empty `email`, and PayGate erases for every app record there is, soft-deleted apps included. A soft-deleted app is asked only if the account carries its marker, and gets the id alone as well. None of these answers stops the erasure; `unconfirmed` names the apps that did not confirm. If any app refuses, or PayGate cannot erase, the identity is **not** deleted (`502`, with `details.apps[]` saying which apps did succeed) — the Keycloak identity is what makes the remaining rows findable by the person they describe, so destroying it first would leave personal data nobody could locate again. Every step is idempotent, so the order is simply given again once the failing endpoint answers. What is erased, what is anonymised and what is retained under statutory bookkeeping obligation is in [Hosted user surfaces](authentication.md#hosted-user-surfaces).

```bash
curl -X POST https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps/myapp/users/550e8400.../delete \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

A [suspended](#104a-suspending-a-user) account answers `409 USER_SUSPENDED` before anything is erased: with
the account the suspension would be gone, and the person could register again at once. That also
holds for the person's own order on the account page. To erase it all the same, send
`{"evenIfSuspended": true}` as the body.

**Response `200`:**

```json
{
  "appId": "myapp",
  "userId": "550e8400-e29b-41d4-a716-446655440000",
  "deletedAt": "2026-02-07T10:00:00.000Z",
  "appDeletion": "success",
  "billingErasure": {
    "licensesDeleted": 1,
    "subscriptionsDeleted": 1,
    "creditBalancesDeleted": 2,
    "giftedCreditsDeleted": 0,
    "creditTransactionsAnonymised": 4,
    "financialTransactionsAnonymised": 3,
    "mailDeliveriesAnonymised": 5,
    "webhookPayloadsRedacted": 6,
    "entitlementGrantsDeleted": 1,
    "checkoutOrdersDeleted": 0,
    "checkoutOrdersAnonymised": 1,
    "cancellationRequestsAnonymised": 0,
    "providerCancellations": [{ "subscriptionId": "sub_…", "cancelled": true }],
    "providerCustomerDeletions": [{ "customerId": "cus_…", "deleted": true }],
    "storeSubscriptions": [{ "store": "apple", "productId": "pro_monthly" }],
    "retained": { "financialTransactions": "…", "…": "…" }
  },
  "keycloakDeletion": "success"
}
```

`storeSubscriptions` names what the App Store or Google Play goes on charging for: nobody
but the person can end it, in the store.

`appDeletion` and `billingErasure` are the requesting app's; `apps[]` carries the same two for every app the person belonged to, the requesting app first (`appDeletion` is `success`, `not_configured`, or `unknown_app` for a marker naming an app the platform no longer has), and `otherApps[]` for every other app on the platform (`app_deleted` for a soft-deleted one that was not asked). An app that was asked and did not confirm without stopping the erasure reads `held` (it answered `409`: it keeps the data for now on purpose), `failed:<status>` or `unreachable`, and `unconfirmed` lists it: **it may still hold data under this user id**, so [give the order again](#an-app-that-has-not-confirmed). `billingErasure` is PayGate's own report — counts per table, the outcome of ending every provider subscription the rows named (the live one and the one an operator's plan change detached the row from; one the provider had already ended reads `cancelled: true, alreadyEnded: true`), the outcome of deleting the provider's customer object afterwards (`deleted: false` with a reason when the provider offers no delete, as a merchant of record does not, or refused it — the id is in the log too, so the operator can finish it in the provider's dashboard), and a `retained` block naming what was kept and under what obligation. `keycloakDeletion` is `success` on a `200`, or `already_deleted` on a repeat: an identity that will not delete is a `502 GDPR_IDENTITY_DELETION_FAILED`, never a `200` with a footnote — by then every app and PayGate have erased their halves, so the response carries them and the order is given again. Once the identity is gone and no app is open any more, the route answers `404`.

> **A `200` means the erasure finished; anything less is a `502`.** The error
> code names the failed step (`GDPR_APP_DELETION_FAILED`,
> `GDPR_BILLING_ERASURE_FAILED`, `GDPR_CONSENT_ERASURE_FAILED`,
> `GDPR_OPEN_APPS_NOT_RECORDED`, `GDPR_IDENTITY_DELETION_FAILED`) and `details.apps[]`
> says what succeeded. One answer is no failure: `409 GDPR_APP_DELETION_HELD`, an app of
> the person holds the deletion back for now, and the identity stays until it lets go.
> Give the order again once the failing endpoint answers: every step is
> idempotent, and the integration guide requires an app to answer `200` for a
> user it has already deleted.

##### An app that has not confirmed

The apps in `unconfirmed` stay on a list, by user id alone, and the same call can be given
again although the identity is gone. It then asks **only the apps still open**, erases their
PayGate rows once more, and answers `200` with `"keycloakDeletion": "already_deleted"`, an
empty `apps[]`, the asked apps in `otherApps[]` and whoever is still open in `unconfirmed`.
`appDeletion` is `not_asked` when the app in the URL was not among them; any app id will do.
An app leaves the list when it confirms, or when it is hard-deleted.

#### `GET /api/v1/erasures/open`

Which apps still have to confirm an erasure, the oldest first. Also the only place that shows
the ones left by a person who deleted their own account.

```json
{ "open": [{ "userId": "550e8400-e29b-41d4-a716-446655440000", "appId": "other", "since": "2026-12-23T10:00:00.000Z" }] }
```

---

### 10.4a Suspending a user

**Auth Type:** Platform Admin (Bearer `PLATFORM_ADMIN_KEY`). Shared-realm mode
only. Design and reasons: [`operations.md#suspending-a-user`](operations.md#suspending-a-user).

#### `POST /api/v1/users/{user_id}/suspend`

Body: `{"actor": "<the acting operator's email>", "reason": "<optional, at most 500 characters>"}`.

1. **The Keycloak half** (auth-gateway `POST /internal/users/{id}/suspend`):
   `enabled=false` and three attributes in the realm-wide namespace, where no
   app's view reaches them — `suspended_at` (ISO 8601), `suspended_by` (the
   actor) and `suspension_reason` (absent when none was given) — written
   **first**; then every Keycloak session is logged out and every consent and
   offline token revoked. Refused with `403` before anything changes for an
   account holding the `super-admin` role or named by
   `BOOTSTRAP_SUPER_ADMIN_EMAIL` (`PROTECTED_ACCOUNT`) and for the actor's own
   account (`SELF_SUSPENSION`).
2. **Every app** that declared `gdpr.suspendUserUrl` is told — the webhook
   below. That includes the ones the account carries no membership marker of: a
   sign-in that did not pass the consent gate leaves none, and the app may hold
   an account all the same. Such an app gets the user id, with an empty `email`.

**Failure is the opposite of erasure's, on purpose.** The Keycloak half
**stands** whatever an app answers — it fails closed against the abuser — and
the answer is a `200` that says per app what happened. **Suspending again is
idempotent and re-sends every webhook: that is the retry.** A repeat keeps
`suspended_at` and `suspended_by`; a non-empty new reason replaces the stored
one. Only the disable itself failing is an error (`502`, and no app is told).

**Response `200`:**

```json
{
  "userId": "550e8400-e29b-41d4-a716-446655440000",
  "email": "max@example.com",
  "suspended": true,
  "suspension": { "at": "2026-09-28T10:00:00.000Z", "by": "ops@example.com", "reason": "phishing page" },
  "keycloak": { "enabled": false, "sessionsEnded": 2, "consentsRevoked": ["a-dcr-client-id"], "warnings": [] },
  "apps": [
    { "appId": "myapp", "outcome": "confirmed", "status": 200, "member": true },
    { "appId": "other", "outcome": "failed", "status": 500, "message": "Suspension webhook of app 'other' answered 500", "member": false }
  ],
  "unconfirmed": ["other"]
}
```

`apps[].outcome` is `confirmed` (any `2xx`), `not_configured` (the app declares
no `suspendUserUrl` and is not told), `failed` (another status, a refused URL
or a redirect), `unreachable`, or `unknown_app` (a marker naming an app the
platform no longer has). `member` says whether the account carries the app's
membership marker. `unconfirmed` lists the apps to retry.
`keycloak.warnings` names a logout or a revocation that did not complete, or
that the platform's apps could not be listed — the disable stands regardless.

#### `POST /api/v1/users/{user_id}/unsuspend`

Body: `{"actor": "<the acting operator's email>"}`. `enabled=true`, the three
attributes removed, and the same apps told with `"suspended": false`. The same
response shape, with `"suspended": false` and `"suspension": null`.

#### The webhook an app receives

```
POST <gdpr.suspendUserUrl>
Content-Type: application/json
X-Timestamp: <unix seconds>
X-Signature: sha256=<hex HMAC-SHA256(gdpr.webhookSecret, "<X-Timestamp>.<body>")>

{"userId":"<keycloak uuid>","email":"<email>","suspended":true,"reason":"<string, may be empty>"}
```

Byte for byte the GDPR webhooks' signing scheme ([§ 10.4](#104-gdpr--user-data-export--deletion)), with the same address
rules: public addresses only, the connection pinned, no redirect followed. On
unsuspend `"suspended"` is `false` and `"reason"` is `""`. Any `2xx` is a
confirmation; the platform waits 15 s. **Answer `200` for a user you do not
know** — the retry depends on it, and your app is asked about people who never
used it. Find the person by `userId`; `email` and `reason` are empty when the account carries no
membership of your app. What an app does with it is its own business:
end the person's sessions and API tokens, take their content offline, and
reverse that on `"suspended": false`.

---

### 10.5 Licensing

The stack signs offline-verifiable licences for the apps it hosts. The trust
model, the app-side setup and the entitlement configuration are in
[Offline licence issuance](licensing.md); these are the endpoints.

No endpoint returns a private key in the clear — not a root's and not an app's.
One endpoint returns a root's key still **encrypted**, and only against the
licence root password presented in the request body: the platform admin key
already opens every other door here, and on its own it must not be enough to
walk off with the key that mints every licence this stack will ever issue.

---

#### `GET /api/v1/licensing/root-public-key`

The stack's root public key. This is the value that gets baked into each app's
build as a trusted root.

```bash
curl https://platform.saas-stack.${BASE_DOMAIN}/api/v1/licensing/root-public-key   -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

**Response `200`:**

```json
{
  "algorithm": "ed25519",
  "encoding": "base64",
  "public_key": "K6vRTQN095g2HphCUO1nJooOfZQCt8xCjG5Z6Dr3T3I=",
  "root_id": "3f2a...",
  "source": "generated"
}
```

`source` is `env` when the root comes from `LICENSE_ROOT_PRIVATE_KEY`, or
`generated` when the stack made it at first bootstrap and keeps it, encrypted,
in `platform_db`.

This is the **active** root only. What an app actually bakes in is the whole
list — see the next endpoint.

---

#### `GET /api/v1/licensing/trusted-public-keys`

Every non-revoked root, active first. **This is the list an app bakes in.**

```bash
curl https://platform.saas-stack.${BASE_DOMAIN}/api/v1/licensing/trusted-public-keys \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

**Response `200`:**

```json
{
  "algorithm": "ed25519",
  "encoding": "base64",
  "public_keys": ["K6vRTQN095g2HphCUO1nJooOfZQCt8xCjG5Z6Dr3T3I=", "…"],
  "roots": [{ "root_id": "3f2a…", "label": "root-01", "active": true, "…": "…" }]
}
```

The Admin Dashboard offers the same as a file: **Settings → Licensing Roots →
Download all trusted public keys**.

---

#### `GET /api/v1/licensing/roots`

Every root, public halves only. Each entry carries its whole lifecycle, which
is more than the Admin Dashboard's badge shows:

| Field | |
|---|---|
| `root_id`, `label`, `public_key` | `label` is optional and is `null` when none was given |
| `source` | `env` for a root supplied through `LICENSE_ROOT_PRIVATE_KEY`, `generated` otherwise |
| `active` | the column |
| `signing` | whether it signs **right now**. Not the same question as `active`: while `LICENSE_ROOT_PRIVATE_KEY` is set, that root signs and no stored root does, whatever the column says |
| `has_stored_key` | whether the encrypted private half is in `platform_db`. False for an `env` root — which is why it cannot be exported or activated from here |
| `exported_to` | the path the encrypted backup file was written to, or `null`. **This is how you find your off-database backup**; see [Offline licence issuance](licensing.md). `null` does not prove no file exists, only that none was recorded |
| `created_at`, `activated_at`, `retired_at`, `revoked_at` | when the root was made, when it last **started** signing, when it last **stopped** because another was activated, and when it was revoked. `activated_at` and `retired_at` move each time you rotate: activating a root sets its `activated_at` and clears its `retired_at`, and stamps `retired_at` on the one it replaced |

The response also carries `key_access`, which answers a different question from
the list: whether the sealed private halves can still be **opened**. Listing
roots needs no password — the rows are public material. A `200` with a full
list therefore does not prove that the stack can sign. Read `key_access.status`,
not the length of the array.

The Admin Dashboard renders all of this under **Settings → Licensing Roots**,
including the lifecycle dates and **Exported to**.

---

#### `POST /api/v1/licensing/roots`

Creates one more root, **inactive**. Optional body `{ "label": "…" }`.

The slow path, deliberately: a root created now is trusted by nobody until its
public key ships in the next release of every app. Rotation normally means
activating one of the roots generated at bootstrap, which every shipped binary
already trusts.

---

#### `POST /api/v1/licensing/roots/{root_id}/activate`

Makes that root the signer. Every licence issued from then on is signed with
it; everything already issued keeps verifying, because an app trusts the whole
list.

Refused while `LICENSE_ROOT_PRIVATE_KEY` is set — that root signs regardless,
and recording an activation the env var would override would be a lie.

---

#### `POST /api/v1/licensing/roots/{root_id}/revoke`

Marks the root unusable **for signing**.

It does **not** invalidate a single licence already signed by it. Those are
verified offline, against the root list baked into a shipped binary, and there
is nowhere to send a revocation. Revocation is an issuing control, never a
recall. The active root cannot be revoked: activate another one first, so the
stack is never left unable to issue.

**Response `200`:**

```json
{
  "root": { "root_id": "3f2a…", "revoked_at": "2026-08-31T09:00:00.000Z", "…": "…" },
  "note": "Revoked for signing only. Licences already signed by this root keep verifying wherever it is baked into a shipped binary; there is nowhere to send a revocation."
}
```

The `note` is part of the response on purpose and is meant to be **shown to
whoever asked for the revocation**, not logged and discarded. "Revoked" reads
like a recall in every other system a person has used, and a tool that relays
this response without the note invites somebody to tell a customer their licence
has stopped working when it has not.

---

#### `POST /api/v1/licensing/roots/{root_id}/export`

Returns that root's **encrypted** private key, for backup.

```bash
curl -X POST https://platform.saas-stack.${BASE_DOMAIN}/api/v1/licensing/roots/3f2a…/export \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"password":"<LICENSE_ROOT_PASSWORD>"}'
```

The password is **required** and is verified by opening the stored envelope
with it — the stack keeps no copy of the password, so the key itself is the
only thing it can be checked against. A wrong one gets a `401` and nothing
else. What comes back is the same ciphertext that is in the column; the
password is never in the response.

---

#### `GET /api/v1/apps/{app_id}/license-key`

The app's signing certificate and public key, as minted at registration.

```bash
curl https://platform.saas-stack.${BASE_DOMAIN}/api/v1/apps/myapp/license-key   -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

**Response `200`:**

```json
{
  "app_id": "myapp",
  "public_key": "ffM0jd/cDyZFwCiJ036NpGegphOB1PDoLcKkJSUnX9A=",
  "cert_payload": "eyJhcHBfaWQiOiJteWFwcCIsInB1YmtleSI6...",
  "cert_sig": "b1HgsecO70YQp8iN01Hnb-Yw-35LGao3jpUWtGdEQTHX...",
  "issued_at": "2026-08-30T12:00:00.000Z",
  "expires_at": "2036-08-27T12:00:00.000Z",
  "root_public_key": "K6vRTQN095g2HphCUO1nJooOfZQCt8xCjG5Z6Dr3T3I="
}
```

`cert_payload` and `cert_sig` are the first two segments of every licence this
app issues. A `404` means the app has no key yet — it will be minted at its next
registration call, or at the first licence issued for it.

---

#### `POST /internal/licenses/issue`

Signs one licence. PayGate calls this when a subscription is paid or renewed;
it is documented because an operator may need to mint one by hand.

```bash
curl -X POST https://platform.saas-stack.${BASE_DOMAIN}/internal/licenses/issue   -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"   -H "Content-Type: application/json"   -d '{
    "app_id": "myapp",
    "holder_id": "550e8400-e29b-41d4-a716-446655440000",
    "holder": "ACME GmbH",
    "plan": "team",
    "expires_at": "2027-08-30T12:00:00.000Z",
    "grace_until": "2027-11-30T12:00:00.000Z",
    "entitlements": { "max_custom_domains": 25 }
  }'
```

**Response `200`:**

```json
{
  "license": "eyJhcHBfaWQiOiJteWFwcCIsInB1Ymtl....Du9CAWgT-jj5JrdClsTU_lWydYm8fL5gy3hL-vMnDmknfGqn4MpavTjOuFqd8ySJjctepB6WeW4UgUQZE5p5BQ",
  "issued_at": "2026-08-30T12:00:00.000Z",
  "expires_at": "2027-08-30T12:00:00.000Z",
  "grace_until": "2027-11-30T12:00:00.000Z",
  "entitlements": { "max_custom_domains": 25 }
}
```

`entitlements` is optional and may be omitted or empty — both mean *unlimited*
to the verifier. `grace_until` must not be earlier than `expires_at`. Issuing
by hand does **not** record the licence in PayGate, so it will not be returned
by the fetch endpoints and the next renewal replaces it.

`holder_id` is the stack's own id for the holder — the user id the subscription
is keyed on. It is carried in the signed payload because it is what lets a
licence identify its own subscription at
[`POST /api/v1/licenses/renew`](paygate-api.md#post-apiv1licensesrenew), where the licence is
the caller's only credential. Omit it and that licence can never be renewed
automatically.

---

#### `POST /internal/licenses/verify`

Verifies a licence this stack issued, against its own roots. PayGate calls it
from the renewal endpoint; it is the reason no key material has to exist
anywhere but here.

```bash
curl -X POST https://platform.saas-stack.${BASE_DOMAIN}/internal/licenses/verify \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"license": "eyJhcHBfaWQiOiJteWFwcCIsInB1Ymtl....Du9CAWgT"}'
```

**Response `200`:**

```json
{
  "valid": true,
  "cert_payload": { "app_id": "myapp", "pubkey": "…", "issued_at": "…", "expires_at": "…" },
  "lic_payload": { "app_id": "myapp", "holder_id": "550e8400-…", "plan": "team", "…": "…" }
}
```

A licence that does not verify is also a `200`, with `{"valid": false,
"reason": "…"}` — the request was well-formed, the licence was not.

**Expiry is not checked.** A signature does not care about it, and an expired
licence is exactly the one a renewal needs to present. Whether the holder is
still entitled to a new one is the subscription's question, not the
signature's.

---
