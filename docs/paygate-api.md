---
title: PayGate API
nav_order: 17
---

# PayGate API

**Base URL:** `https://paygate.saas-stack.{domain}/api/v1`

PayGate endpoints fall into two categories:

| Category | Auth | Path Pattern |
|---|---|---|
| **User-scoped** (the user is acting) | API key + User JWT | `/api/v1/{app_id}/...` |
| **Admin** (you or your backend acting on a user) | API key only | `/api/v1/{app_id}/users/{user_id}/...` |

**Limits.** Calls with your app's API key are counted per app: 600 a minute, whichever of your
servers sends them. Everything else is counted per address, 100 a minute. Above that the
answer is `429`; `X-RateLimit-Limit` and `X-RateLimit-Remaining` say where you stand. A
revoked or expired key is refused from the next call on.

### 12.1 Subscriptions — User-Scoped

**Auth Type:** `app_user` — requires `Authorization` + `X-User-Token`

---

#### `GET /api/v1/{app_id}/subscription`

Get the current subscription for the logged-in user.

```bash
curl https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/subscription \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiI..."
```

**Response `200` (subscribed user):**

```json
{
  "data": {
    "id": "sub_abc123",
    "appId": "myapp",
    "userId": "550e8400-e29b-41d4-a716-446655440000",
    "tier": "pro",
    "status": "active",
    "billingCycle": "monthly",
    "currentPeriodStart": "2026-02-01T00:00:00Z",
    "currentPeriodEnd": "2026-03-01T00:00:00Z",
    "cancelAtPeriodEnd": false,
    "providerSubscriptionId": "sub_paddle_...",
    "providerCustomerId": "ctm_paddle_...",
    "createdAt": "2025-06-15T10:00:00Z",
    "updatedAt": "2026-02-01T00:00:00Z",
    "cancelledAt": null
  }
}
```

**Response `200` (free user, no paid subscription):** Same shape, with an empty `id`, `tier: "free"`, and null provider/period fields.

```json
{
  "data": {
    "id": "",
    "appId": "myapp",
    "userId": "550e8400-e29b-41d4-a716-446655440000",
    "tier": "free",
    "status": "active",
    "billingCycle": null,
    "currentPeriodStart": null,
    "currentPeriodEnd": null,
    "cancelAtPeriodEnd": false,
    "providerSubscriptionId": null,
    "providerCustomerId": null,
    "createdAt": "2026-02-07T10:00:00Z",
    "updatedAt": "2026-02-07T10:00:00Z",
    "cancelledAt": null
  }
}
```

---

#### `POST /api/v1/{app_id}/subscription/cancel`

Cancel the logged-in user's subscription.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/subscription/cancel \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiI..." \
  -H "Content-Type: application/json" \
  -d '{ "effective": "end_of_period" }'
```

| `effective` value | Behavior |
|---|---|
| `end_of_period` | Remains active until current period ends (recommended) |
| `immediately` | Cancelled right now |

**Response `200`:** the updated subscription record (same shape as `GET /subscription`).

```json
{
  "data": {
    "id": "sub_abc123",
    "appId": "myapp",
    "userId": "550e8400-e29b-41d4-a716-446655440000",
    "tier": "pro",
    "status": "active",
    "billingCycle": "monthly",
    "currentPeriodStart": "2026-02-01T00:00:00Z",
    "currentPeriodEnd": "2026-03-01T00:00:00Z",
    "cancelAtPeriodEnd": true,
    "providerSubscriptionId": "sub_paddle_...",
    "providerCustomerId": "ctm_paddle_...",
    "createdAt": "2025-06-15T10:00:00Z",
    "updatedAt": "2026-02-07T10:00:00Z",
    "cancelledAt": null
  }
}
```

---

#### `POST /api/v1/{app_id}/subscription/change`

Upgrade or downgrade the logged-in user's subscription.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/subscription/change \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiI..." \
  -H "Content-Type: application/json" \
  -d '{ "tier": "pro", "billing_cycle": "yearly", "proration": "prorated_immediately" }'
```

| Field | Values |
|---|---|
| `tier` | Target tier key (required) |
| `billing_cycle` | `monthly` or `yearly` (required) |
| `proration` | `prorated_immediately` (default), `at_next_billing`, or `none` |

| `proration` value | Behavior | Stripe | Paddle |
|---|---|---|---|
| `prorated_immediately` | Change now; the prorated difference is charged (or credited) **now**, on an invoice raised for it (default) | `always_invoice` | `prorated_immediately` |
| `at_next_billing` | Change now; the prorated difference is put on the **next** invoice, no invoice raised now | `create_prorations` | `prorated_next_billing_period` |
| `none` | Change now; the remainder of the current period is neither charged nor credited | `none` | `do_not_bill` |

The choice is yours, not the customer's: it decides what the change costs. Don't pass a
value on from the browser. The public route
(`POST /public/v1/{app_id}/subscription/change`), which a customer calls with their own
token, takes no `proration` and always settles the difference at once.

A tier's credits follow the plan and the period, not the number of changes. Each period
brings its reload once. A change inside a period takes back the unused share of what the
old tier brought and adds the same share of what the new one brings; credits that were
already spent are set off against the next reload. Bought credits are never touched.

None of the three defers the plan change itself — the customer is on the new tier the
moment the call returns; the values differ only in when the difference is billed.

A change that charges something now is made only when that payment succeeds. A refused
card answers `402`, and the customer stays on the plan they had. A card that insists on a
confirmation (3-D Secure) for this charge is refused as well; the customer then changes
the payment method in the billing portal and tries again.

The running period has to be paid for before it can be prorated: a paused subscription is
refused with `409 SUBSCRIPTION_PAUSED` (resume it first), one whose last payment is still
open with `409 PAYMENT_OUTSTANDING`. This holds for every route that changes a plan onto
a tier with a price.

**Response `200`:** the updated subscription record (same shape as `GET /subscription`), wrapped in `data`.

---

#### `POST /api/v1/{app_id}/subscription/pause`

Pause the logged-in user's subscription. Billing stops, and the plan's features stop with
it: while `status` is `paused` the entitlement falls back to what the customer holds
otherwise (another purchase, else the registration tier), and no licence is issued. The
same holds for `unpaid` and `incomplete`; a `past_due` subscription keeps its tier while
the provider retries the payment.

Refused with `409 NO_SUBSCRIPTION_TO_PAUSE` when no running subscription is behind the
plan: a plan the operator granted is paused and resumed by the operator only.

On Stripe the pause takes effect at once. On Paddle it takes effect at the end of the
paid period; until then the subscription stays `active`.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/subscription/pause \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiI..."
```

---

#### `POST /api/v1/{app_id}/subscription/resume`

Resume a paused subscription. A period that was paid for before the pause goes on without
a charge. Periods that began during the pause were never charged, so resuming in one of
them starts a new billing period at that moment and charges it; when that payment is
refused the call fails and the subscription stays paused. A bank debit that is still being
collected counts as a charge under way: the plan goes on, and becomes `past_due` if the debit
fails in the end.

Only a paused subscription is resumed: one that has ended is refused with
`409 NOT_PAUSED`, one that is running is answered as it is.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/subscription/resume \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiI..."
```

---

### 12.2 Credits — User-Scoped

**Auth Type:** `app_user` — requires `Authorization` + `X-User-Token`

---

#### `GET /api/v1/{app_id}/credits`

Get credit balance for the logged-in user across all credit types. Returns a breakdown per credit type with gifted, tier, and bought balances.

> **Auto-init:** On the first authenticated API call, if the user has no subscription, one is automatically created with the configured `tierAfterRegistration` tier (default: `"free"`) and initial credits are granted. No explicit init endpoint is needed.

```bash
curl https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/credits \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiI..."
```

**Response `200`:**

```json
{
  "data": {
    "appId": "myapp",
    "userId": "550e8400-e29b-41d4-a716-446655440000",
    "creditTypes": [
      {
        "creditTypeId": "basic-credits",
        "tierBalance": 450,
        "boughtBalance": 347,
        "giftedBalance": 100,
        "totalBalance": 897,
        "lastRefreshAt": "2026-02-01T00:00:00Z"
      }
    ]
  }
}
```

---

#### `POST /api/v1/{app_id}/credits/deduct`

Deduct credits from the logged-in user for a specific credit type. **This is the most frequently called endpoint** — your SaaS app calls it whenever a user performs a credit-consuming action.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/credits/deduct \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiI..." \
  -H "Content-Type: application/json" \
  -d '{
    "credit_type_id": "basic-credits",
    "amount": 5,
    "reason": "image_generation",
    "idempotency_key": "gen_img_req_abc123"
  }'
```

**Response `200`:** Returns the updated multi-type balance (same format as GET).

**Response `402` (insufficient credits):** Returned when the user doesn't have enough credits of the specified type.

**Key features:**

- **Atomic** — uses SQL `FOR UPDATE` locks to prevent race conditions
- **Idempotent** — the `idempotency_key` ensures the same deduction isn't processed twice (safe to retry). A key belongs to one customer in one app. Sent again with another amount or credit type it is answered `409`, and nothing is deducted: use one key per deduction
- **Priority** — gifted credits (earliest expiry first) → tier credits → bought credits

---

#### `GET /api/v1/{app_id}/credits/history`

Get credit transaction history for the logged-in user.

```bash
curl "https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/credits/history?page=1&per_page=20&credit_type_id=basic-credits" \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiI..."
```

**Query parameters:**

| Param | Type | Default | Description |
|---|---|---|---|
| `page` | integer | `1` | Page number |
| `per_page` | integer | `20` | Items per page (max 100) |
| `type` | string | — | Filter: `deduct`, `purchase`, `tier_reload`, `gift`, etc. |
| `credit_type_id` | string | — | Filter by credit type |
| `start_date` | datetime | — | Start date (ISO 8601) |
| `end_date` | datetime | — | End date (ISO 8601) |

**Response `200`:**

```json
{
  "data": [
    {
      "id": "txn_abc123",
      "appId": "myapp",
      "userId": "550e8400-e29b-41d4-a716-446655440000",
      "creditTypeId": "basic-credits",
      "balanceCategory": "tier",
      "type": "deduction",
      "amount": -5,
      "balanceAfter": 1542,
      "reason": "image_generation",
      "idempotencyKey": "gen_img_req_abc123",
      "providerReference": null,
      "createdAt": "2026-02-07T14:30:00Z"
    },
    {
      "id": "txn_abc122",
      "appId": "myapp",
      "userId": "550e8400-e29b-41d4-a716-446655440000",
      "creditTypeId": "basic-credits",
      "balanceCategory": "bought",
      "type": "purchase",
      "amount": 500,
      "balanceAfter": 1547,
      "reason": "Credit pack: 500 Credits",
      "idempotencyKey": null,
      "providerReference": "txn_paddle_abc",
      "createdAt": "2026-02-07T10:00:00Z"
    }
  ],
  "pagination": { "page": 1, "perPage": 20, "total": 234, "totalPages": 12 }
}
```

---

### 12.3 Checkout — User-Scoped

**Auth Type:** `app_user` — requires `Authorization` + `X-User-Token`

---

#### `POST /api/v1/{app_id}/checkout`

> Needs a user token and a `price_id`, so this is the route for a **browser**.
> A server-side app that holds only its API key and its own tier keys wants
> [`/users/{user_id}/checkout`](#post-apiv1app_idusersuser_idcheckout) instead.

Create a checkout session. Purchased prices are specified directly via `items` (each `{ price_id, quantity? }`, where `price_id` comes from your billing config and `quantity` defaults to 1). Returns a transaction/checkout ID and a checkout URL — the recommended approach is the **overlay checkout**: pass the ID to `Paddle.Checkout.open({ transactionId })`, which opens a payment popup on your page without redirecting.

**Request body:**

| Field | Required | Description |
|---|---|---|
| `type` | yes | `subscription`, `credits`, or `one_time` |
| `items` | yes | Array (min 1) of `{ price_id, quantity? }` — `price_id` from billing config; `quantity` defaults to 1 |
| `success_url` | yes | Redirect URL after successful payment, `http(s)` |
| `cancel_url` | no | Redirect URL if the user cancels, `http(s)` |
| `customer_id` | no | Ignored. The provider customer is always the caller's own, looked up from the user's subscription; a caller without one gets a new customer. |
| `customer_email` | no | Prefill the checkout email |
| `locale` | no | BCP 47 tag of the customer's browser (`de`, `de-AT`, `en-GB`). Renders Stripe's page and the legal wording on it in that language; accepted on every checkout route ([§ 4.7](configuration.md#47-what-every-checkout-session-collects-and-says)) |
| `metadata` | no | String-to-string map of custom data (reserved keys are stripped — see below) |
| `credits` | no | **Ignored** for `type: "credits"` — grants are derived server-side |

**Subscription checkout:**

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/checkout \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiI..." \
  -H "Content-Type: application/json" \
  -d '{
    "type": "subscription",
    "items": [{ "price_id": "pri_pro_monthly", "quantity": 1 }],
    "success_url": "https://myapp.example.com/billing/success",
    "cancel_url": "https://myapp.example.com/billing/cancel",
    "metadata": { "tier": "pro", "billing_cycle": "monthly" }
  }'
```

**Credit pack checkout:**

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/checkout \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiI..." \
  -H "Content-Type: application/json" \
  -d '{
    "type": "credits",
    "items": [{ "price_id": "pri_credits_500", "quantity": 1 }],
    "success_url": "https://myapp.example.com/billing/success",
    "cancel_url": "https://myapp.example.com/billing/cancel"
  }'
```

**Security — server-derived credit grants:** For `type: "credits"`, the credits granted are derived **server-side** from the credit-pack config matching each purchased `price_id` (multiplied by `quantity`). Any client-supplied `credits` array is ignored, and a `price_id` with no configured credit pack is rejected. Reserved metadata keys (`app_id`, `user_id`, `checkout_type`, `credits`, `credit_amount`, `credit_type_id`) are stripped from client `metadata` and set from authenticated context — a client cannot influence fulfillment.

**Response `201`:**

```json
{
  "data": {
    "checkoutId": "txn_xxx",
    "checkoutUrl": "https://checkout.paddle.com/xxx"
  }
}
```

**Stripe (redirect):** send the browser to `data.checkoutUrl` — Stripe's hosted Checkout page, which collects the address, the VAT id, the terms consent and the withdrawal waiver ([§ 4.7](configuration.md#47-what-every-checkout-session-collects-and-says)) and returns to your `success_url`. The widget library does exactly this.

**Paddle (overlay):** pass `data.checkoutId` (the transaction ID) to `Paddle.Checkout.open({ transactionId: checkoutId })`, which opens Paddle's overlay on your page; or redirect to `data.checkoutUrl`, which needs the Default Payment Link page to include Paddle.js (see 4.10.6).

> **Test mode:** use test card `4242 4242 4242 4242` with any future expiry date and any CVC, on either provider.

---

### 12.4 Customer Portal — User-Scoped

**Auth Type:** `app_user` — requires `Authorization` + `X-User-Token`

---

#### `POST /api/v1/{app_id}/users/{user_id}/checkout`

Sell a plan **by tier name**, authenticated with the app's API key.

This is the route for an app that runs on a server: it acts for a user with its
own credential rather than a user token, and it names the plan it sells rather
than a price in the payment provider. PayGate resolves the tier to the price it
created for it, so the calling app never learns which processor is behind the
stack — and nothing in that app changes if the stack later switches provider.

Checkout metadata (`app_id`, `user_id`, `checkout_type`, `tier_key`) is set
server-side, exactly as on the user-token route, so the caller cannot influence
what the webhook later fulfills.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/user-123/checkout   -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"   -H "Content-Type: application/json"   -d '{
    "tier": "pro",
    "interval": "monthly",
    "success_url": "https://myapp.example.com/account?upgraded=1",
    "cancel_url": "https://myapp.example.com/account"
  }'
```

`interval` is `monthly` (default) or `yearly`. A tier declared without an amount
has no product in the provider and nothing to sell, so it is refused with a
message naming the tier rather than a provider error about a missing price.

**Response `201`:**

```json
{
  "data": {
    "checkoutId": "txn_xxx",
    "checkoutUrl": "https://checkout.paddle.com/xxx"
  }
}
```

#### `POST /api/v1/{app_id}/users/{user_id}/change-order`

**A plan change as an order.** A customer with a running
subscription moves to another tier or billing cycle. PayGate takes Stripe's
invoice preview for a fixed moment and freezes it on an order. The answer is
the order page, which shows what the change charges today (or credits), and
the change is made only by its button, prorated for that same moment.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/<user-uuid>/change-order \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{ "tier": "pro", "interval": "yearly", "locale": "de" }'
```

**Response `201`:** `{ "data": { "checkoutUrl": "https://auth.<BASE_DOMAIN>/order/<id>", "orderId": "<id>", "interval": "yearly" } }`

Refusals (`409`): `NOT_SUBSCRIBED` (buy with `…/checkout` instead),
`SUBSCRIPTION_PAUSED`, `PAYMENT_OUTSTANDING`, `ALREADY_ON_PLAN`, `PRICELESS_TIER` (moving to free is a cancellation) and
`ORDER_STEP_UNAVAILABLE` (the order page is off, or the provider has no
preview). An unlisted tier gets `403 TIER_NOT_LISTED`.

The order expires after 30 minutes. A change the provider refuses, such as a
declined card for the difference, leaves the subscription as it was, and the
page says so. Most apps never call this directly: the
[order step](authentication.md#hosted-user-surfaces)
does it for them.

#### `POST /api/v1/{app_id}/users/{user_id}/billing-portal`

The same, for the portal: app API key (or the platform key) instead of a user
token. This is what the stack's hosted plan page calls for its **Payment method
& invoices** control ([Hosted user surfaces](authentication.md#hosted-user-surfaces)), which is why the return URL may be the stack's own.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/user-123/billing-portal   -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"   -H "Content-Type: application/json"   -d '{ "return_url": "https://myapp.example.com/account" }'
```

`return_url` is optional and **validated**: it must be absolute and on an origin
the app declared (`auth.webOrigins`, the origins of `auth.redirectUris`, its
domain) or on the stack's own, else the call is a `400` with
`details.code: "RETURN_URL_NOT_ALLOWED"`. Omitted, the customer returns to the
app's first web origin. See [§ 4.7](configuration.md#47-what-every-checkout-session-collects-and-says) for why.

A user who has never paid has no portal. That is answered with
`{ "data": { "portal_url": null } }` rather than a `404`, because "this person
is not a customer yet" is a normal state for an app to render, not an error.

#### `POST /api/v1/{app_id}/billing-portal`

Get a URL to the billing provider's self-service portal where the user can manage payment methods, view invoices, and update billing details. The provider customer is **always the caller's own**, looked up from the user's subscription; the request carries no body — a Stripe customer belongs to the account, not to an app, so a `customer_id` a caller could name would let one tenant open a portal session against another tenant's customer. If the user has no provider customer, the endpoint returns `404`.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/billing-portal \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "X-User-Token: eyJhbGciOiJSUzI1NiI..."
```

**Response `200`:**

```json
{
  "data": {
    "portal_url": "https://customer-portal.paddle.com/xxx"
  }
}
```

---

### 12.5 Admin Endpoints

**Auth Type:** API key only — requires `Authorization` (no user token). The key must carry the `billing` scope (or `*`) **and** belong to the same `{app_id}` in the path.

These endpoints allow your backend or admin dashboard to manage any user by ID.

---

#### `GET /api/v1/{app_id}/users/{user_id}/subscription`

Get subscription status for any user.

```bash
curl https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../subscription \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

---

#### `GET /api/v1/{app_id}/users/{user_id}/credits`

Get credit balance for any user.

```bash
curl https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../credits \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

---

#### `GET /api/v1/{app_id}/users/{user_id}/credits/history`

Get credit transaction history for any user. Same query parameters as the user-scoped version.

```bash
curl "https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../credits/history?page=1" \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

---

#### `POST /api/v1/{app_id}/users/{user_id}/credits/add`

Add bought credits to any user's balance (bonuses, refunds, support gestures). `provider_reference` is optional (e.g. link the grant to a provider transaction).

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../credits/add \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "credit_type_id": "basic-credits",
    "amount": 100,
    "reason": "support_compensation",
    "provider_reference": "txn_paddle_abc"
  }'
```

**Response `200`:** the updated multi-type balance, wrapped in `data` (same shape as `GET /credits`).

---

#### `POST /api/v1/{app_id}/users/{user_id}/credits/gift`

Gift credits to any user with a description and optional expiration.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../credits/gift \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "credit_type_id": "basic-credits",
    "amount": 50,
    "description": "Welcome bonus for new user",
    "reason": "promotion",
    "expires_at": "2026-06-01T00:00:00Z",
    "gifted_by": "admin@myapp.example.com"
  }'
```

| Field | Required | Description |
|---|---|---|
| `credit_type_id` | yes | Which credit type to gift |
| `amount` | yes | Number of credits (positive integer) |
| `description` | yes | Human-readable description shown to the user |
| `reason` | yes | Category: `promotion`, `refund`, `bonus`, `gift`, etc. |
| `expires_at` | no | ISO date, `null`, or omitted (never expires) |
| `gifted_by` | no | Who initiated the gift |

Gifted credits are consumed first (earliest expiry first) before tier and bought credits.

**Response `201`:**

```json
{
  "data": {
    "giftedCredit": { "id": "gft_abc123" },
    "balance": { "appId": "myapp", "userId": "550e8400-...", "creditTypes": [] }
  }
}
```

---

#### `POST /api/v1/{app_id}/users/{user_id}/credits/deduct`

Administratively deduct credits from any user (corrections, reversals).

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../credits/deduct \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "credit_type_id": "basic-credits",
    "amount": 50,
    "reason": "billing_correction"
  }'
```

---

#### `POST /api/v1/{app_id}/users/{user_id}/subscription/cancel`

Administratively cancel any user's subscription.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../subscription/cancel \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{ "effective": "end_of_period" }'
```

---

#### `POST /api/v1/{app_id}/users/{user_id}/subscription/revert-cancel`, `…/pause`, `…/resume`

Administratively withdraw a scheduled cancellation, pause, or resume any user's subscription — the same three calls the customer's own plan page makes, with no body. These routes alone also pause and resume a plan without a provider subscription (one you granted). The admin portal's user directory offers all four (cancel included) on the per-app row, each behind a confirmation page.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../subscription/revert-cancel   -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

---

#### `POST /api/v1/{app_id}/users/{user_id}/subscription/change`

Administratively change any user's subscription tier. Uses the same body as the user-scoped change: `tier` (not `new_tier`), `billing_cycle` (`monthly`|`yearly`), and `proration` (`prorated_immediately` default, `at_next_billing`, or `none`) — plus `effective` (`end_of_period` default, or `immediately`), read only when the target tier has **no provider price**.

A change is an update of the subscription the customer already pays through. A customer with **no live provider subscription** — free, or a cancelled plan — is refused with `409 NO_SUBSCRIPTION_TO_CHANGE` on this route and on the user-scoped ones alike: a paid plan starts with a checkout, never with a change. An operator who wants to grant a plan without payment does it through a tier that has no price.

A tier nobody pays for — free, an operator's own `admin` or `unlimited` tier — has no price to put on the provider subscription. This route, and only this route (a user-scoped change keeps refusing such a tier; from the plan page a move to free is the cancellation it already offers), handles it by **ending** the customer's provider subscription — at the end of the paid period by default, at once with `effective: "immediately"` — and writing the row to the target tier with no provider subscription. The customer is mailed `subscription.downgraded` (period runs out) or `subscription.ended` (ended now), since the provider emits nothing for a plan it does not price. The row keeps a detachment marker, and the provider's later `updated`/`deleted` events for that subscription are ignored for it — without that, Stripe's own `cancel_at_period_end` update put the customer straight back on the paid tier.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../subscription/change \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{ "tier": "pro", "billing_cycle": "monthly", "proration": "prorated_immediately" }'
```

---

### 12.6 Billing Configuration — Admin

**Auth Type:** `app_admin`

---

#### `GET /api/v1/{app_id}/billing/config`

Get the full billing configuration for an app (tiers, prices, credit packs).

```bash
curl https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/billing/config \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

**Response `200`:**

Each row always includes `provider_product_id` and `provider_price_ids` (both `null` when unset) plus `created_at` and `updated_at` timestamps.

```json
{
  "data": [
    {
      "config_type": "settings",
      "config_key": "defaults",
      "display_name": null,
      "billing_name": null,
      "config_data": { "tierAfterRegistration": "free" },
      "provider_product_id": null,
      "provider_price_ids": null,
      "active": true,
      "created_at": "2026-02-07T10:00:00.000Z",
      "updated_at": "2026-02-07T10:00:00.000Z"
    },
    {
      "config_type": "credit_type",
      "config_key": "basic-credits",
      "display_name": { "en": "Basic Credit", "de": "Basis-Guthaben" },
      "billing_name": null,
      "config_data": {},
      "provider_product_id": null,
      "provider_price_ids": null,
      "active": true,
      "created_at": "2026-02-07T10:00:00.000Z",
      "updated_at": "2026-02-07T10:00:00.000Z"
    },
    {
      "config_type": "tier",
      "config_key": "free",
      "display_name": { "en": "Free / Pay as you go" },
      "billing_name": null,
      "config_data": { "credits": [{ "id": "basic-credits", "addOnSubscription": 50 }], "features": [{ "en": "5 projects" }] },
      "provider_product_id": null,
      "provider_price_ids": null,
      "active": true,
      "created_at": "2026-02-07T10:00:00.000Z",
      "updated_at": "2026-02-07T10:00:00.000Z"
    },
    {
      "config_type": "tier",
      "config_key": "pro",
      "display_name": { "en": "Pro" },
      "billing_name": "Pro",
      "config_data": { "credits": [{ "id": "basic-credits", "monthlyReload": 2000, "monthlyCap": 4500 }], "features": [{ "en": "2000 credits/month" }] },
      "provider_product_id": "pro_...",
      "provider_price_ids": { "monthly": "pri_...", "yearly": "pri_..." },
      "active": true,
      "created_at": "2026-02-07T10:00:00.000Z",
      "updated_at": "2026-02-07T10:00:00.000Z"
    }
  ]
}
```

---

#### `PUT /api/v1/{app_id}/billing/config`

Upsert billing configuration rows (add or modify tiers, credit packs, credit types, settings). The body is `{ "items": [ ... ] }` where each item is `{ config_type, config_key, display_name?, billing_name?, config_data, provider_product_id?, provider_price_ids?, active }`. Rows are upserted by `(config_type, config_key)`.

`provider_product_id` and `provider_price_ids` belong to the stack. Left out, they stay
as they are. An app key can send back the values `GET` returned; any other value is
answered with `403`. PayGate creates the product and the prices when the app
[registers](onboarding.md) with amounts, and only the platform admin key can set them here.

```bash
curl -X PUT https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/billing/config \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "items": [
      {
        "config_type": "tier",
        "config_key": "enterprise",
        "display_name": { "en": "Enterprise" },
        "billing_name": "Enterprise",
        "config_data": { "credits": [{ "id": "basic-credits", "monthlyReload": 10000 }], "features": [{ "en": "Unlimited projects" }] },
        "active": true
      }
    ]
  }'
```

**Response `200`:** `{ "data": [ ...full updated config rows... ] }` (same shape as the `GET` response).

---

### 12.7 Webhooks (Internal)

These endpoints receive webhooks from the billing provider. They are configured automatically during app onboarding — you don't call them manually.

#### `POST /webhooks/{provider}/{app_id}`

Receives and processes webhook events from Paddle (or other billing provider).

**Events handled:**

| Normalized Event | Paddle Source | Stack Action |
|---|---|---|
| `subscription.created` | `subscription.created` | Creates subscription record |
| `subscription.updated` | `subscription.updated` | Updates tier/status/period |
| `subscription.cancelled` | `subscription.canceled` | Marks subscription cancelled |
| `subscription.paused` | `subscription.paused` | Marks subscription paused: its tier unlocks nothing until it is resumed |
| `subscription.resumed` | `subscription.resumed` | Marks subscription active |
| `payment.succeeded` | `transaction.completed` | Logs transaction; adds credits if credit purchase |
| `payment.failed` | `transaction.payment_failed` | Logs failure |
| `payment.refunded` | `adjustment.created`, `adjustment.updated` (an approved refund; a credit on the customer balance is only recorded) | Records the refund. A **full** refund withdraws what the charge paid for: bought credits are clawed back (down to zero — what was spent is spent), or the subscription is ended at the provider and here, the licence expires at once and `subscription.ended` is mailed. A partial refund withdraws nothing |
| `payment.disputed` | `adjustment.created` (chargeback) | A chargeback the bank has acted on withdraws exactly as a full refund does; an early-warning inquiry and a dispute that closes `won` are recorded only — nothing is restored automatically |

Neither event carries the checkout metadata of a subscription, so the app and the user
are resolved from the invoice the payment settled (on Stripe) and then from what the
stack recorded itself: the payment, the subscription, and last the provider customer,
if only one user has it. When nobody is found, the event is answered with `200`, stored
as `failed` and logged as an error: look the payment up at the provider and withdraw what
it paid for by hand. An offline
licence string the customer already holds stays valid until the expiry signed
into it; the withdrawal stops it being fetched as current and stops the
reminders — which is why grace periods are short.

---

#### App Store and Google Play purchases

An app that declares `stores` reports a purchase with `POST
/api/v1/{app_id}/users/{user_id}/stores/apple/transactions` (`signedTransaction` or
`transactionId`) or `…/stores/google/purchases` (`purchaseToken`, `productId`); from the
device the same paths stand under `/public/v1/{app_id}/stores/…` with the user's own token.
The stores report renewals and refunds to `/webhooks/apple/{app_id}` and
`/webhooks/google/{app_id}`. What counts:

- **What the store said last.** A transaction signed before a refund does not bring the
  purchase back: the answer carries the state on record (`"status": "revoked"`). Pass
  Apple's `appAccountToken` and Google's `obfuscatedExternalAccountId` (the stack's user
  id) and declare the App Store key, so that a purchase finds its account and its state can
  be asked for.
- **One share, one account.** With Family Sharing, each member's purchase belongs to the
  first account that reports it (`409 STORE_ACCOUNT_MISMATCH` for another), and one
  purchase serves at most five accounts besides the buyer's (`409 STORE_FAMILY_FULL`).
- **The App Store environment the app declares** (`stores.apple.environment`). With
  `production`, purchases made in Apple's test environment are refused (`400
  STORE_ENVIRONMENT_MISMATCH`); with `sandbox`, only those are accepted. An app that
  declares neither accepts both, and a test purchase unlocks its tier for 24 hours, which is
  enough for Apple's review of the app. A license tester's purchase on Google Play counts
  like a real one: only the developer can appoint testers.

---

### 12.8 Transactions & Audit Log — Admin

**Auth Type:** `app_admin`

---

#### `GET /api/v1/{app_id}/transactions`

Get all financial transactions for an app. Useful for reporting, accounting, and auditing.

```bash
curl "https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/transactions?start_date=2026-01-01T00:00:00Z&end_date=2026-02-01T00:00:00Z&type=subscription_payment" \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

**Query parameters:**

| Param | Type | Default | Description |
|---|---|---|---|
| `page` | integer | `1` | Page number |
| `per_page` | integer | `20` | Items per page (max 100) |
| `user_id` | UUID | — | Filter by user |
| `type` | string | — | `subscription_payment`, `credit_purchase`, `credit_deduct`, `refund` |
| `status` | string | — | Filter by transaction status |
| `start_date` | datetime | — | Start date (ISO 8601) |
| `end_date` | datetime | — | End date (ISO 8601) |

**Response `200`:**

```json
{
  "data": [
    {
      "id": "txn_abc123",
      "app_id": "myapp",
      "user_id": "550e8400-e29b-41d4-a716-446655440000",
      "type": "credit_purchase",
      "description": "Credit pack: 500 Credits",
      "amount": { "value": "19.99", "currency": "EUR" },
      "credits_affected": 500,
      "status": "completed",
      "provider_reference": "txn_paddle_abc",
      "provider_data": null,
      "created_at": "2026-02-07T10:00:00Z"
    }
  ],
  "pagination": { "page": 1, "perPage": 20, "total": 5678, "totalPages": 284 }
}
```

---

#### `GET /api/v1/{app_id}/webhook-events`

Every billing webhook the provider sent for this app, newest first: what
arrived, whether it was processed, and why it was not. This is the audit trail
behind every subscription and credit change, and it is where you look when a
customer's plan did not change after they paid.

```bash
curl "https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/webhook-events?page=1&per_page=20" \
  -H "Authorization: Bearer ssk_test_xxxxxxxxxxxx"
```

**Query parameters:**

| Param | Type | Default | Description |
|---|---|---|---|
| `page` | integer | `1` | Page number |
| `per_page` | integer | `20` | Items per page (max 100) |

**Response `200`:**

```json
{
  "data": [
    {
      "id": "3f1c…",
      "app_id": "myapp",
      "provider": "paddle",
      "event_type": "subscription.updated",
      "provider_event_id": "evt_01h…",
      "payload": { "…": "the provider's verbatim event" },
      "status": "processed",
      "error_message": null,
      "processed_at": "2026-02-07T10:00:01.000Z",
      "created_at": "2026-02-07T10:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "perPage": 20, "total": 412, "totalPages": 21 }
}
```

`provider_event_id` is unique, and it is what makes processing idempotent: a
provider that retries an event finds it already recorded and the handler is
skipped. A row whose `status` is not `processed` carries the reason in
`error_message` — that pair is the first thing to read when a payment
succeeded at the provider but nothing happened in the stack.

> **`payload` is the provider's own event, verbatim, and providers put the
> customer's name, email and billing address in it.** Treat this endpoint's
> output as personal data. After a GDPR erasure the payload is replaced with a
> redaction marker while the row itself is kept as the replay ledger ([Hosted user surfaces](authentication.md#hosted-user-surfaces)), so
> events for an erased user read as redacted rather than disappearing.

---

### 12.9 Public API — Browser-Side (JWT Only)

PayGate exposes a set of **public endpoints** designed for direct browser-to-API calls from the widget library. These endpoints require only the user's JWT in the `Authorization: Bearer` header — **no API key is needed**. This means no secrets are exposed in frontend code.

**Base path:** `/public/v1/{app_id}`

| Endpoint | Auth | Description |
|---|---|---|
| `GET /public/v1/{app_id}/billing/config` | None (public) | Get tiers, credit packs, credit types |
| `GET /public/v1/{app_id}/subscription` | JWT | Get user's subscription |
| `GET /public/v1/{app_id}/credits` | JWT | Get user's credit balances |
| `POST /public/v1/{app_id}/checkout` | JWT | Create a checkout session |
| `POST /public/v1/{app_id}/subscription/cancel` | JWT | Cancel user's subscription |
| `POST /public/v1/{app_id}/subscription/revert-cancel` | JWT | Revert a pending cancellation |
| `POST /public/v1/{app_id}/subscription/change` | JWT | Move an existing subscription to another tier/cycle; the difference is always prorated and settled at once |
| `POST /public/v1/{app_id}/subscription/pause` | JWT | Pause billing |
| `POST /public/v1/{app_id}/subscription/resume` | JWT | Resume billing |
| `POST /public/v1/{app_id}/billing-portal` | JWT | A session at the provider's billing portal (payment method) |
| `GET /public/v1/{app_id}/credits/history` | JWT | Paginated credit transaction history |
| `GET /public/v1/{app_id}/invoices` | JWT | Paginated invoices & payments |
| `GET /public/v1/{app_id}/invoices/{id}/pdf` | JWT | Get invoice PDF download URL |

**Why separate public endpoints?** The standard PayGate API (Sections 12.1–12.8) requires an API key, which must stay server-side. The public API enables browser-side widgets to call PayGate directly using only the user's JWT — the `appId` is passed in the URL path, and the user identity is verified via JWKS. This is what powers the `@saas-stack/widgets` library.

---

#### `GET /public/v1/{app_id}/billing/config`

Returns the full billing configuration (tiers, credit packs, credit types) for an app. **No authentication required** — this endpoint is fully public, enabling pricing pages for non-logged-in visitors.

```bash
curl https://paygate.saas-stack.${BASE_DOMAIN}/public/v1/myapp/billing/config
```

**Response `200`:** `{ "data": [...], "provider": "stripe" }` — the same rows as `GET /api/v1/{app_id}/billing/config` (Section 12.6), but the public version omits the `provider_product_id`, `created_at`, and `updated_at` fields (it keeps `config_type`, `config_key`, `display_name`, `billing_name`, `config_data`, `provider_price_ids`, and `active`), plus `provider`: which billing provider the stack is on (`stripe` or `paddle`). The widget library reads it to pick its checkout flow when the page does not say ([§ 13.3](widgets.md#133-init-configuration)).

---

#### `POST /public/v1/{app_id}/checkout`

Create a checkout session from the browser. The widget library calls this endpoint, then opens the billing provider's checkout flow (Paddle overlay, Stripe redirect, etc.).

> **Notes:** The public `type` enum is only `subscription` or `credits` (there is **no** `one_time` here). As with the server-side checkout ([§ 12.3](#123-checkout--user-scoped)), for `type: "credits"` the granted amounts are derived server-side from the credit pack matching each `price_id`, and any client-supplied `credits` array is ignored.
>
> `success_url` and `cancel_url` must be on an origin the app declared (`auth.webOrigins`, `auth.redirectUris`, its domain) or on the stack itself; anything else is a `400` with `code: "RETURN_URL_NOT_ALLOWED"` in its details. The server-side routes, which the app's key opens, take any `http(s)` address.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/public/v1/myapp/checkout \
  -H "Authorization: Bearer eyJhbGciOiJSUzI1NiI..." \
  -H "Content-Type: application/json" \
  -d '{
    "type": "subscription",
    "items": [{ "price_id": "pri_xxx", "quantity": 1 }],
    "success_url": "https://myapp.example.com/billing/success",
    "cancel_url": "https://myapp.example.com/billing/cancel",
    "metadata": { "tier": "pro", "billing_cycle": "monthly" }
  }'
```

**Response `201`:**

```json
{
  "data": {
    "checkoutId": "txn_xxx",
    "checkoutUrl": "https://checkout.paddle.com/xxx"
  }
}
```

---

#### `POST /public/v1/{app_id}/subscription/revert-cancel`

Revert a pending subscription cancellation (undo "cancel at end of period").

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/public/v1/myapp/subscription/revert-cancel \
  -H "Authorization: Bearer eyJhbGciOiJSUzI1NiI..." \
  -H "Content-Type: application/json" \
  -d '{}'
```

**Response `200`:** Returns updated subscription object (same format as `GET /public/v1/{app_id}/subscription`).

---

#### `GET /public/v1/{app_id}/credits/history`

Returns the user's credit transaction history with pagination.

```bash
curl "https://paygate.saas-stack.${BASE_DOMAIN}/public/v1/myapp/credits/history?page=1&per_page=10" \
  -H "Authorization: Bearer eyJhbGciOiJSUzI1NiI..."
```

**Query parameters:** `page` (default 1), `per_page` (default 20, max 100).

**Response `200`:**

```json
{
  "data": [
    {
      "id": "uuid",
      "creditTypeId": "basic-credits",
      "balanceCategory": "tier",
      "type": "deduction",
      "amount": -5,
      "balanceAfter": 495,
      "reason": "demo_action",
      "createdAt": "2026-02-08T12:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "perPage": 10, "total": 42, "totalPages": 5 }
}
```

---

#### `GET /public/v1/{app_id}/invoices`

Returns the user's financial transactions (invoices, payments) with pagination.

```bash
curl "https://paygate.saas-stack.${BASE_DOMAIN}/public/v1/myapp/invoices?page=1&per_page=10" \
  -H "Authorization: Bearer eyJhbGciOiJSUzI1NiI..."
```

**Response `200`:**

```json
{
  "data": [
    {
      "id": "uuid",
      "type": "subscription_payment",
      "description": "Subscription payment",
      "amount": { "value": "29.99", "currency": "EUR" },
      "credits_affected": null,
      "status": "completed",
      "provider_reference": "txn_xxx",
      "created_at": "2026-02-08T12:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "perPage": 10, "total": 3, "totalPages": 1 }
}
```

---

#### `GET /public/v1/{app_id}/invoices/{invoice_id}/pdf`

Returns a signed URL for the invoice PDF from the billing provider.

```bash
curl "https://paygate.saas-stack.${BASE_DOMAIN}/public/v1/myapp/invoices/uuid/pdf" \
  -H "Authorization: Bearer eyJhbGciOiJSUzI1NiI..."
```

**Response `200`:**

```json
{
  "data": { "url": "https://paddle.com/invoices/xxx.pdf?sig=..." }
}
```

The URL is a temporary, signed link to the PDF. The widget opens this URL in a new browser tab.

---

#### `POST /public/v1/{app_id}/billing-portal`

A session at the payment provider's own billing portal, where the customer
changes the card their subscription is charged to.

The same operation as [`POST /api/v1/{app_id}/billing-portal`](#post-apiv1app_idbilling-portal)
and the admin route beside it, with the auth everything else on this page uses:
**the user's own token, and nothing else.** Until this existed the only doors to
the provider portal needed an app API key or the platform admin key, so a
browser could not open one — which is why a page that let a customer change
their plan could not let them change the card it was charged to.

**The provider customer is never named by the caller.** It is derived server-side
from the caller's own subscription; a `customer_id` the client could name would
be a way to open a portal session against somebody else's billing account. The
body's one optional field is `return_url`, accepted only on an origin the app
declared or the stack's own ([§ 4.7](configuration.md#47-what-every-checkout-session-collects-and-says)); omitted, the customer returns to the app's
first web origin, else its domain — so a tenant's customer is never returned to
another tenant's site.

```bash
curl -X POST "https://paygate.saas-stack.${BASE_DOMAIN}/public/v1/myapp/billing-portal"   -H "Authorization: Bearer eyJhbGciOiJSUzI1NiI..."   -H "Content-Type: application/json"   -d '{ "return_url": "https://myapp.example.com/account" }'
```

**Response `200`:**

```json
{
  "data": { "portal_url": "https://billing.stripe.com/p/session?secret=..." }
}
```

A user who has never paid has no portal. That is `{ "data": { "portal_url": null } }`
with a `200`, not a `404` — "not a customer yet" is a normal state for a free
user, and one the page renders rather than reports.

---

### 12.10 Licences

Two ways to collect a licence. The trust model and the issuance rules are in
[Offline licence issuance](licensing.md).

---

#### `POST /api/v1/licenses/renew`

**Auth: the licence itself.** No API key. A customer running the software on
their own hardware is not a registered app here — they hold exactly one thing,
the licence we issued them, and that is what identifies them. Rate-limited to
10 requests a minute per address.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/licenses/renew \
  -H "Content-Type: application/json" \
  -d '{"license": "eyJhcHBfaWQiOiJteWFwcCIsInB1Ymtl....Du9CAWgT-jj5JrdClsTU", "cluster_id": "mfrggzdfmztwq2lknnwg23tpoa"}'
```

`cluster_id` is optional: 26 characters of `[a-z2-7]`, naming the installation
asking. **A licence binds to the first installation that renews it with one**
(the row records `cluster_id` and `cluster_bound_at`, and the returned key is
re-signed carrying the claim); every other cluster id is refused with `409`.
A webhook or operator re-issue keeps the binding. A renewal without a
`cluster_id` binds an unbound licence on renewal; once a licence is bound,
a renewal without the same id is refused too. A
release names the installation the licence moves to and binds it there at once
(see "Releasing a binding" below); the cluster it freed is remembered
(`previous_cluster_id`) and may not bind again until the next release.

The licence sent may be **expired** — that is the case this exists for. It is
verified against the stack's own roots, `holder_id` from the signed payload
identifies the subscription, and the subscription must still be paid.

**Response `200`:**

```json
{
  "data": {
    "license": "eyJhcHBfaWQiOiJteWFwcCIsInB1Ymtl....mxMc4_HzDt_kQ8853NFm",
    "holder": "ACME GmbH",
    "plan": "team",
    "entitlements": { "max_custom_domains": 25 },
    "issued_at": "2026-08-30T12:00:00.000Z",
    "expires_at": "2027-08-30T12:00:00.000Z",
    "grace_until": "2027-11-30T12:00:00.000Z"
  }
}
```

If nothing has been re-issued since, this is the same string that was sent —
which is the correct answer, not a wasted call.

**Response `401`:** the licence did not verify, or carries no `holder_id`
(licences issued before that field existed cannot name their own subscription).

**Response `409`:** `{"error":"LICENSE_BOUND","message":…}` — the licence is bound to another
installation, or the cluster presented is the one it was released from. The holder
is mailed `license.bound_elsewhere` (only while the licence is bound), at most once
per holder per day (the cluster id is client-chosen, so it is not part of the dedupe).
The mail is sent in the background: the `409` never waits on the mail relay.

**Response `404`:** the licence was genuine but the subscription has ended, so
there is no current licence. An installation should read this as "keep what you
have and let it run out", never as "your key is bad".

**Releasing a binding** — `POST /api/v1/:appId/users/:userId/license/release`, platform
admin key only (the admin portal holds it for both the holder's page and the operator's),
body `{"by": "holder" | "operator", "cluster_id": "<the new installation's id>"}`.

**A release names its target.** With `cluster_id` (26 characters of `[a-z2-7]`), one
conditional write moves the binding straight to that installation: `previous_cluster_id`
becomes the old binding, `cluster_id` the target, `cluster_bound_at` and
`cluster_released_at` now. The target's next renewal re-signs the key with its id, and
every other installation, the old one included, is refused. The licence is never left
open in between: an open release would let anyone holding a copy of any key ever signed
for the holder renew first and keep the licence. So `cluster_id` is **required when `by`
is `holder`** (`400` without it). The operator may leave it out, deliberately: the licence
is then unbound and the next installation that renews takes it over. Moving back to the
`previous_cluster_id` is allowed.

| Answer | Meaning |
|---|---|
| `200 {"data":{"released":true,"previous_cluster_id":…,"cluster_id":…}}` | Moved: the licence is bound to `cluster_id` (or unbound, `null`, after an operator release without a target). The one it left is remembered as `previous_cluster_id` and is refused (`409 LICENSE_BOUND`) until the next release. The holder is mailed `license.released`, which names the target by its first six characters. |
| `200 {"data":{"released":false}}` | The licence was not bound; nothing changed. |
| `400` | A holder release without `cluster_id`, or a malformed one. |
| `409 {"error":"ALREADY_BOUND_THERE"}` | The target is the installation it is already bound to. Nothing changed, and the holder's 7-day window is not used up. |
| `409 {"error":"RELEASE_TOO_SOON","next_allowed_at":…}` | A holder may release once in 7 days. The operator (`by: "operator"`) has no limit. |
| `409 {"error":"RELEASE_CONFLICT"}` | A concurrent move of the same licence won; read the licence again and retry. |
| `404` | No licence for that app and user. |

---

#### `POST /api/v1/{app_id}/users/{user_id}/license`

**Auth:** `Authorization: Bearer {PLATFORM_ADMIN_KEY}` — the platform admin key
and nothing else. An app key is held by the app itself, and an app that could
mint its own licence would need no licence at all.

The operator issues a licence by hand, for a holder no subscription pays for:
the operator's own hosted instance, a partner, a pilot. It goes through the
same signing, the same record and the same mail as a paid one, and the
holder's instance renews it through `POST /api/v1/licenses/renew` until it runs
out (the `license.expiring` mail reminds the holder first). The plan must be one
the app lists under `licensing.plans` (else `400`), and `expiresAt` is required,
in the future and at most three years away — a licence never runs without an
end. A later paid subscription of the same user replaces it.

```bash
curl -X POST https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/example/users/550e8400.../license \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}" -H 'Content-Type: application/json' \
  -d '{"plan":"platform","expiresAt":"2027-10-23T00:00:00Z"}'
```

**Response `201`:** the licence, as `GET` below answers it, with `delivered_to`.

---

#### `GET /api/v1/{app_id}/users/{user_id}/license`

**Auth:** `Authorization: Bearer {app_api_key}` (scope `billing`), or the
platform admin key. For apps registered on this stack, which have an API key —
no user JWT, because the caller is the app's own server, not a browser.

The licence currently in force for that user, so a running installation can
collect its own instead of waiting for someone to paste one out of an email.

```bash
curl https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/myapp/users/550e8400.../license   -H "Authorization: Bearer ${APP_API_KEY}"
```

**Response `200`:**

```json
{
  "data": {
    "license": "eyJhcHBfaWQiOiJteWFwcCIsInB1Ymtl....Du9CAWgT-jj5JrdClsTU",
    "holder": "ACME GmbH",
    "plan": "team",
    "entitlements": { "max_custom_domains": 25 },
    "issued_at": "2026-08-30T12:00:00.000Z",
    "expires_at": "2027-08-30T12:00:00.000Z",
    "grace_until": "2027-11-30T12:00:00.000Z",
    "delivered_at": "2026-08-30T12:00:02.000Z"
  }
}
```

`delivered_at` is `null` when the licence was issued but not emailed — no relay
configured, no address on the account, or a delivery failure. The licence is
valid either way; this endpoint is how it reaches the customer in that case.

**Response `404`:** no licence has ever been issued for this user. That is the
normal answer for a free-tier account, so poll it as "no licence yet", not as
an error.

---

### 12.11 Across every app — platform admin key only

Everything above is scoped to one app and stays so. These two listings span
the stack, and the only credential that opens them is the stack's own
`PLATFORM_ADMIN_KEY` — an app's `ssk_` key is `403`. They exist for the admin
portal's **Subscriptions** and **Transactions** pages ([Operator pages and policy](authentication.md#operator-pages-and-policy)); an app has no
business calling them.

#### `GET /api/v1/admin/subscriptions`

```bash
curl "https://paygate.saas-stack.${BASE_DOMAIN}/api/v1/admin/subscriptions?app_id=myapp&status=active&q=max@example.com" \
  -H "Authorization: Bearer $PLATFORM_ADMIN_KEY"
```

| Param | Type | Default | Description |
|---|---|---|---|
| `page`, `per_page` | integer | `1`, `25` (max 100) | Pagination |
| `app_id` | string | — | One app |
| `status` | string | — | `active`, `trialing`, `past_due`, `paused`, `cancelled`, `expired` |
| `tier` | string | — | A tier key |
| `q` | string | — | A user id (uuid), a provider handle (`sub_…`, `cus_…`, `ctm_…` — matched on the row's own ids, the detached one included), or anything else: an address or a name, resolved to user ids through the gateway's `/internal/users?search=` (at most 100 matches) |

**Response `200`:**

```json
{
  "data": [
    {
      "id": "357bc45e-…", "appId": "myapp", "userId": "550e8400-…",
      "user": { "userId": "550e8400-…", "email": "max@example.com", "name": "Max Mustermann", "enabled": true },
      "tier": "pro", "status": "active", "billingCycle": "monthly",
      "currentPeriodStart": "2026-09-07T16:41:16.000Z", "currentPeriodEnd": "2026-10-07T16:41:16.000Z",
      "cancelAtPeriodEnd": false,
      "providerSubscriptionId": "sub_1UD5bc…", "providerCustomerId": "cus_VDWe…",
      "detachedProviderSubscriptionId": null,
      "cancelledAt": null, "createdAt": "…", "updatedAt": "…"
    }
  ],
  "pagination": { "page": 1, "perPage": 25, "total": 80, "totalPages": 4 },
  "summary": [
    { "appId": "myapp", "subscriptions": 80, "live": 77, "cancelling": 0, "paused": 0, "mrr": 917, "currency": "EUR" }
  ],
  "provider": { "name": "stripe", "mode": "test" }
}
```

`user` is `null` for an id the gateway no longer knows (erased) or when the
gateway could not be asked — the listing renders either way. `summary` is
computed over **everything the filter matched**, from grouped counts, never
from the page: `live` is rows a provider is still charging for (`active`,
`trialing`, `past_due` with a provider subscription), `mrr` the declared plan
price of those a month (a yearly plan counting a twelfth) in the app's
currency — before tax, coupons and proration, and nothing for a plan the
operator granted without payment. `provider.mode` is `test` or `live` from
the key the service runs with (`sk_test_`/`sk_live_`, or the Paddle
environment), which is what the portal builds its dashboard links from.

#### `GET /api/v1/admin/transactions`

The per-app ledger ([§ 12.8](#128-transactions--audit-log--admin)) with `app_id` made optional and the platform key
made mandatory. Same row shape, plus `user` as above; filters `app_id`,
`user_id`, `type`, `status`, `q` (a user id, a provider reference, or an
address or name), `page`, `per_page`. Answers `provider` too.

---
