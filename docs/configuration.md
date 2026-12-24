---
title: Configuration
nav_order: 4
---

# Configuration

## The installation

An installation is a folder with two files: `compose.yaml` from the release and `.env`,
copied from the release's `env.example`. Every setting is a line in `.env`, and
`env.example` explains each one. Changes of your own go into `compose.override.yaml`
beside them, which Compose reads by itself. Never edit `compose.yaml`: the next update
replaces it.

These settings belong to the installation rather than to a service:

| Variable | Default | What it does |
|---|---|---|
| `COMPOSE_PROFILES` | `gate` in `env.example` | `gate` runs Caddy on ports 80 and 443, which terminates TLS with certificates from Let's Encrypt for `auth.`, `auth-gw.saas-stack.`, `paygate.saas-stack.` and `platform.saas-stack.` under `BASE_DOMAIN`. Empty runs no gate; see [Without the gate](#without-the-gate). |
| `ACME_EMAIL` | *(empty)* | Required with the gate: the address Let's Encrypt writes to about the certificates. |
| `KEYCLOAK_IMAGE` | the pinned `quay.io/keycloak/keycloak` | Another Keycloak image: a Keycloak security release taken before the stack's next release ([Updating Keycloak](upgrading.md#updating-keycloak)), or an image of your own built on the pinned one, for example with a provider added. The stack's theme still comes from the release (`stack-files`), so the image needs none. |
| `MCP_CIMD_ENABLED` | `true` | Whether MCP clients may sign in by their metadata document ([MCP authorization](mcp.md#client-id-metadata-documents)). Read by the Auth Gateway and by Keycloak, whose experimental feature `cimd` it switches. |
| `CADDY_MEMORY_LIMIT` | `256m` | The gate's memory limit, like the other `*_MEMORY_LIMIT` settings. |

`compose.yaml` needs **Docker Compose 2.24.4 or later**. The gate's Caddyfile is inline,
as `configs` with `content` (Compose 2.23.1). The development stack needs **2.24.6 or
later**: it uses `include` (2.20.0) and the merge tag `!override` (2.24.4), and its overlay
files change services the included file defines, which 2.24.4 and 2.24.5 refuse
("conflicts with imported resource"). CI checks both floors with those Compose releases
(`scripts/check-compose-floor.sh`).

### Without the gate

When something in front of the stack already terminates TLS, such as a reverse proxy
the host runs anyway, set `COMPOSE_PROFILES=` empty and forward the four hosts above to
Traefik's port 80. Traefik publishes no port by itself, so publish it in
`compose.override.yaml`, on an address only the proxy reaches:

```yaml
services:
  traefik:
    ports:
      - "127.0.0.1:8080:80"
```

The proxy must pass the original `Host`, `X-Forwarded-Proto: https`, and in
`X-Forwarded-For` the visitor's address and no other
([Behind a proxy of your own](install.md#3-choose-the-edge)). Traefik trusts forwarded headers from
private addresses only.

### Release files

The Keycloak theme, `init-db.sql` and the database migrations come with the auth-gateway
image. On every `up`, the one-shot service `stack-files` copies them into the volumes
`keycloak-theme`, `db-init` and `db-migrations`, replacing what they held. Keycloak,
Postgres and `db-migrate` mount them read-only. Do not put files of your own into them;
a theme of your own is a theme with its own name, mounted beside `saas-stack` and named
in `KEYCLOAK_THEME` ([The Keycloak email theme](email.md#175-the-keycloak-email-theme)).

## Billing provider configuration

### Billing Provider Setup — Stripe

The stack supports **Stripe** and **Paddle** through the same adapter interface.
Set `BILLING_PROVIDER` explicitly to `stripe` or `paddle`; an unset value selects
Paddle. The keys, webhooks, compliance settings and Dashboard items below are
written primarily for Stripe, which the payment end-to-end suites exercise.

Stripe is **not** a merchant of record: the seller's obligations towards a
customer in the EU — an invoice with an address, the customer's VAT id, a
consent to the terms, the withdrawal waiver, VAT itself — are yours, and
PayGate carries them for you on every hosted checkout ([§ 4.7](#47-what-every-checkout-session-collects-and-says)). Paddle does all
of that on its own page; that is the trade-off [§ 4.10](#410-paddle-instead-of-stripe) describes.

#### 4.1 Create your Stripe account

1. Go to [dashboard.stripe.com/register](https://dashboard.stripe.com/register)
   and sign up with your business e-mail.
2. Complete the account activation: legal entity, address, representative,
   bank account, and the business description. Until it is activated the
   account works in **test mode** only, which is all [Installation](install.md) needs.
3. Under **Settings → Business → Public details**, set the business name,
   support e-mail and — this one matters to the stack — the **Terms of
   service URL** and **Privacy policy URL**. Point them at the pages the stack
   serves (`https://auth.<BASE_DOMAIN>/legal/terms`, `/legal/privacy`, [Legal pages](legal.md))
   or at your own. Test and live mode keep separate public details; set both.

#### 4.2 Test mode and live mode

Stripe has no separate sandbox account. One account carries two parallel
environments, told apart by the **key prefix** alone:

| | Test mode | Live mode |
|---|---|---|
| **Dashboard** | the "Test mode" toggle, top right | toggle off |
| **Secret key** | `sk_test_…` | `sk_live_…` |
| **Publishable key** | `pk_test_…` | `pk_live_…` |
| **Webhook secret** | `whsec_…` | `whsec_…` — **identical prefix** |
| **Payments** | none; test cards only | real charges |
| **Products, prices, customers, webhooks** | separate | separate |
| **Test card** | `4242 4242 4242 4242`, any future expiry, any CVC | — |

> **The `whsec_` prefix is the same in both modes.** A test webhook secret in a
> live stack fails signature verification on every event — payments succeed at
> Stripe while the stack never grants anything. Copy it from the endpoint you
> actually registered, in the mode that stack runs in.

A Stripe *sandbox* (Developers → Sandboxes) is an isolated test-mode account
of its own, with its own keys; it works exactly like test mode above and is
the right thing when several people or stacks share one Stripe account.

#### 4.3 API keys

**Developers → API keys.** The stack needs two:

- `STRIPE_SECRET_KEY` — the secret key (`sk_test_…` / `sk_live_…`), on
  PayGate only. Prefer a **restricted key** with write access to Products,
  Prices, Checkout Sessions, Customers, Subscriptions, Invoices, Billing
  Portal and read access to Charges, Disputes, Invoice Payments and
  PaymentIntents; a full secret key works and is simpler.
- `STRIPE_PUBLISHABLE_KEY` — `pk_…`, handed to the admin portal and the demo
  app. Not secret; the widgets do not currently use it (checkout is a
  redirect), but it is what a future embedded checkout would take.

#### 4.4 The webhook endpoint

**Developers → Webhooks → Add endpoint.** One endpoint per stack:

```
https://paygate.saas-stack.<BASE_DOMAIN>/webhooks/stripe
```

or one per app at `/webhooks/stripe/<appId>`; the app is resolved from the
checkout metadata either way. Subscribe to **exactly these events** — the
adapter ignores everything else, and a missing one silently breaks the flow it
drives:

| Event | Drives |
|---|---|
| `checkout.session.completed` | One-time credit-pack purchases |
| `checkout.session.async_payment_succeeded` | Delayed payment methods settling |
| `customer.subscription.created` / `.updated` / `.deleted` | Subscription lifecycle, pause/resume |
| `invoice.payment_succeeded` | Every subscription charge: the accounting row, the credit reload of a new period, licence re-issue, the renewal receipt |
| `invoice.payment_failed` | Dunning / past-due state and the payment-failed mail |
| `charge.refunded` | A **full** refund withdraws what the charge paid for — the credit pack is clawed back, or the subscription is ended and the licence expires; a partial refund is only recorded ([§ 12.7](paygate-api.md#127-webhooks-internal)) |
| `charge.dispute.created` / `charge.dispute.closed` | A chargeback the bank has taken the money for withdraws the same way; an early-warning inquiry is only recorded; `won`/`lost` are recorded on close |
| `invoice.paid` / `invoice.voided` / `invoice.marked_uncollectible` | **Only** invoices for organisations (`metadata.org_invoice=true`, `/org-invoices`); for every other invoice they are ignored, so a subscription charge is still accounted once |

Subscription-mode checkouts grant credits via `invoice.payment_succeeded`, **not**
via `checkout.session.completed` — mapping both would double-grant. `invoice.paid`
is deliberately not handled either: it fires for the same charge and would account
it twice.

After creating the endpoint, reveal its **signing secret** (`whsec_…`) — that is
`STRIPE_WEBHOOK_SECRET`.

> **The endpoint's API version must be `2025-03-31.basil` or later.** The adapter
> pins that version for its own calls and reads webhook payloads in that shape — an
> invoice keeps its subscription and the subscription's metadata under
> `parent.subscription_details`, and its billing period on `lines.data[].period`. An
> endpoint created on an older version delivers the pre-basil shape, and every
> subscription invoice then resolves to no app, no user and no subscription: nothing is
> accounted, no credits reload, no licence renews, no renewal mail goes out, while every
> delivery answers `200`. Stripe shows the version on the endpoint; an endpoint made in
> the Dashboard takes the account's default API version.

#### 4.5 Products and prices

You create none by hand. When an app registers ([App onboarding](onboarding.md#onboarding-your-first-saas-app)), PayGate creates a
product per tier and per credit pack, with a monthly and/or yearly price
carrying the declared amount, in whichever mode the stack's key is for. Tiers
carry **amounts**, never price ids (see [App onboarding](onboarding.md)), and a price, once
created, is immutable — see the `PRICE_CHANGE_NOT_APPLIED` warning in [§ 8.2](onboarding.md#82-save-the-response)
for what happens when a declared amount changes later.

Every price is created with `tax_behavior` set ([§ 4.7](#47-what-every-checkout-session-collects-and-says)); products carry
`metadata.app_id` so the Dashboard shows which app a product belongs to.

#### 4.6 Dashboard items the code cannot do for you

Three settings live only in the Dashboard. Each is checked once, in test
mode, then again in live mode before [Moving from sandbox to production](install.md#moving-from-sandbox-to-production):

1. **Terms of service URL** (Settings → Business → Public details). The
   checkout's terms consent ([§ 4.7](#47-what-every-checkout-session-collects-and-says)) links to the app's own terms, else to
   `BRAND_TERMS_URL`; with neither, Stripe uses this URL — and **refuses every
   checkout** if it is empty too. PayGate logs exactly that, naming the four
   ways out.
2. **Invoice template** (Settings → Billing → Invoice template). Put your
   legal name and VAT id in the footer here too. PayGate writes the same
   footer (`BRAND_LEGAL_NAME`, `BRAND_VAT_ID`) onto every customer it sees
   and every one-time invoice it creates, but Checkout mints the customer
   itself and issues the **first** subscription invoice before PayGate has
   seen them — that one relies on the account default.
3. **Customer portal** (Settings → Billing → Customer portal). On start-up
   PayGate checks that a default portal configuration exists and creates a
   minimal one (payment method, invoice history, invoice address and VAT id,
   cancel at period end) when there is none — Stripe otherwise refuses every
   portal session with a 400. Review it; plan changes stay on the stack's own
   plan page ([Hosted user surfaces](authentication.md#hosted-user-surfaces)), where the proration rules live.

Optional, and only if you are registered for it: **Stripe Tax** (Settings →
Tax). With a tax registration and a head-office address on the account, set
`STRIPE_AUTOMATIC_TAX=true` and Stripe calculates VAT per billing address on
every checkout. Off by default because an account without a registration
refuses every checkout the moment it is on. With inclusive tax, the gross
price is the same in every country.

Two more once the stack's own consumer features run
(`paygate-api.md`):

4. **Turn Stripe's own upcoming-renewal mails off** (Settings → Billing →
   Subscriptions and emails). The stack sends its own reminder before every
   yearly renewal (`subscription.renewal_upcoming`, in the customer's
   language, with the cancellation page); Stripe's would be a second one.
5. **Invoices for organisations** (`/org-invoices`) are paid by transfer:
   activate **Bank transfers** (Settings → Payment methods; it requests the
   `bank_transfer_payments` capability), and add `invoice.paid`,
   `invoice.voided` and `invoice.marked_uncollectible` to the webhook
   endpoint's events. Each invoice asks for bank transfer itself, so the
   method may stay off in the checkout's configuration. The customer pays to
   the virtual IBAN Stripe gives it — that settles the invoice by itself —
   and the e-invoice names that account; `BRAND_IBAN` is only the fallback
   for an account without bank transfers, whose invoices then go out with
   the default payment methods.

#### 4.7 What every Checkout Session collects and says

**Before Stripe, the stack's order page.** Stripe's subscription checkout
labels its button "Subscribe" and cannot be made to name the obligation to pay,
which EU consumer law requires of the button that places an order (Consumer
Rights Directive Art. 8(2); in Germany § 312j BGB, in Austria § 8 FAGG). So every checkout PayGate creates is handed out as
`https://auth.<domain>/order/<id>`: the plan, the price with VAT, the term and
its renewal, the terms, the withdrawal notice, and the button "Order with obligation to
pay" ("Zahlungspflichtig bestellen" in German). Its press is recorded, and only
then does the browser go on to Stripe, which takes the payment.
`CHECKOUT_ORDER_PAGE=false` turns it off. The notice above Stripe's Pay
button and the terms line are the app's own when it declares a `legal` block
([PayGate API](paygate-api.md)), else the operator's from `LEGAL_DIR` when present
([Legal pages](legal.md)), in en/de/fr/es.

Stripe is not merchant of record, so the seller's EU obligations are the stack's,
and PayGate sets them on every hosted session it creates:

| On the session | Why | Switch |
|---|---|---|
| `billing_address_collection: required` | an invoice needs an address, and it decides the VAT | always |
| `tax_id_collection` | a business customer in another member state is reverse-charged only with its VAT id on the invoice | always |
| `customer_update: { address, name: auto }` | a returning customer's corrections land on their record (only valid with an existing customer, so only then) | always |
| `consent_collection.terms_of_service: required` + a labelled checkbox linking the terms | the customer has to agree to the terms where the money changes hands | `STRIPE_CHECKOUT_TOS_CONSENT` (default `true`) |
| `custom_text.submit.message` — the withdrawal waiver | a consumer keeps a 14-day right of withdrawal unless they agree the service starts at once and acknowledge losing it; the service does start at once | always; English, German for any `de-*` locale |
| `locale` | the page and the legal wording in the language the app reports (`locale` on the checkout request); unknown tags become `auto` | per request |
| `automatic_tax` | Stripe Tax calculates VAT per address | `STRIPE_AUTOMATIC_TAX` (default `false`) |
| `allow_promotion_codes` | a coupon field on the page | `STRIPE_ALLOW_PROMOTION_CODES` (default `false`) |
| `invoice_creation` with the legal footer (one-time purchases) | a credit purchase is owed a receipt naming the seller | `BRAND_LEGAL_NAME` + `BRAND_VAT_ID` |
| `subscription_data.metadata` / `payment_intent_data.metadata` | `app_id`, `user_id`, `checkout_type`, `tier_key`, set server-side | always |

**Which terms the consent links to.** The app's own `terms` document (or its first
declared consent) when it declared one; else `BRAND_TERMS_URL`. With either, Stripe needs
nothing from the Dashboard. With neither, Stripe falls back to the account's own Terms of
Service URL (Dashboard → Settings → Business → Public details, test and live mode
separately) and **refuses the session** if that is empty too — PayGate logs exactly that,
naming the four ways out, and passes the refusal through rather than dropping the consent.

**Prices are declared gross.** Every price the stack creates carries
`tax_behavior: inclusive` — the declared amount is what the customer pays, VAT included —
so a consumer pricing page says "incl. VAT" and charges exactly that. `STRIPE_TAX_BEHAVIOR=exclusive`
declares net amounts instead (then the page says "excl. VAT" and Stripe Tax adds it).
A Stripe price's tax behaviour is immutable once set, so this is stamped at creation.
A price whose tax behaviour is `unspecified` must be corrected in the Dashboard before
Stripe Tax can use it. The stack does not re-price: see the
`PRICE_CHANGE_NOT_APPLIED` warning in [§ 8.2](onboarding.md#82-save-the-response) for why.

**Invoices name the seller.** `BRAND_LEGAL_NAME` and `BRAND_VAT_ID` become the footer
of every one-time invoice and of every customer the stack learns about (written on the
`customer.subscription.created` and payment webhooks). Checkout creates the customer
itself, so the **first** subscription invoice is issued before PayGate has seen them:
set the same footer as the account default under Dashboard → Settings → Billing →
Invoice template so that one is covered too.

**The billing portal.** On start-up PayGate checks that the account has a default
customer-portal configuration and creates a minimal one (payment method, invoice
history, invoice address and VAT id, cancel at period end) when there is none — Stripe
otherwise refuses every portal session with a 400. Review it under Dashboard → Settings →
Billing → Customer portal; plan changes stay on the stack's own plan page, where the
proration rules live.

**Where the portal returns to.** `return_url` must be absolute. A caller may name one
(`POST /api/v1/{app_id}/users/{user_id}/billing-portal`, `POST /public/v1/{app_id}/billing-portal`)
only on an origin the app declared — `auth.webOrigins`, the origins of `auth.redirectUris`,
`https://<apps.domain>` — or the stack's own (`CORS_ALLOWED_ORIGINS`, the issuer's host);
anything else is a `400 RETURN_URL_NOT_ALLOWED`, because a return URL a caller could choose
freely is an open redirect. Omitted, PayGate derives it from `auth.webOrigins[0]`, falling
back to `https://<apps.domain>`; an app registered with neither cannot open the portal.

#### 4.8 Stripe credentials summary

```
# Test mode (docker_compose_pkg_dev/.env)
BILLING_PROVIDER=stripe
STRIPE_SECRET_KEY=sk_test_xxxxxxxxxxxxxxxxxxxx        # Developers → API keys
STRIPE_PUBLISHABLE_KEY=pk_test_xxxxxxxxxxxxxxxxxxxx   # Developers → API keys (not secret)
STRIPE_WEBHOOK_SECRET=whsec_xxxxxxxxxxxxxxxxxxxx      # the TEST endpoint's signing secret
STRIPE_CHECKOUT_TOS_CONSENT=true
STRIPE_AUTOMATIC_TAX=false
STRIPE_ALLOW_PROMOTION_CODES=false
STRIPE_TAX_BEHAVIOR=inclusive

# Live mode (the production .env beside compose.yaml)
BILLING_PROVIDER=stripe
STRIPE_SECRET_KEY=sk_live_xxxxxxxxxxxxxxxxxxxx
STRIPE_PUBLISHABLE_KEY=pk_live_xxxxxxxxxxxxxxxxxxxx
STRIPE_WEBHOOK_SECRET=whsec_xxxxxxxxxxxxxxxxxxxx      # the LIVE endpoint's signing secret
```

Plus, on the same `.env`, the seller: `BRAND_LEGAL_NAME`, `BRAND_VAT_ID`,
`BRAND_ADDRESS`, `BRAND_EMAIL` and — if the documents are not the stack's own
— `BRAND_TERMS_URL` ([Legal pages](legal.md)).

**Keep `BILLING_PROVIDER` in sync.** Both PayGate and Platform API read it:
PayGate selects the actual adapter, Platform API only reports it via
`GET /api/v1/providers`, and the admin portal and widgets learn it from
PayGate's public billing config ([§ 12.9](paygate-api.md#129-public-api--browser-side-jwt-only)). Setting it in the stack's `.env`
covers all of them. Left unset, the stack falls back to Paddle.

#### 4.9 Verifying the setup

With the dev stack up ([Installation](install.md)) and an app registered ([App onboarding](onboarding.md#onboarding-your-first-saas-app)):

```bash
npm run test:checkout      # a real card on Stripe's hosted page → webhook → subscription, accounting row, credits, licence
npm run test:plan-change   # an upgrade changes the subscription in place: no second subscription, no second customer
```

Both need the test-mode keys in `docker_compose_pkg_dev/.env` and drive
Chromium; [§ 17.7](email.md#177-running-the-checkout-test) explains what they assert. In the Dashboard, the endpoint's
**Events** tab shows every delivery and PayGate's answer to it; `200` with
nothing recorded is the symptom of the API-version problem in [§ 4.4](#44-the-webhook-endpoint).

#### 4.10 Paddle instead of Stripe

Paddle is a Merchant of Record: Paddle legally sells your software to the
customer, collects and remits VAT and sales tax worldwide, issues the invoice
and pays you out. That removes the compliance work [§ 4.7](#47-what-every-checkout-session-collects-and-says) does — Paddle's own
checkout collects the address and VAT id, shows its own terms and its own
withdrawal notice — at the price of Paddle's fees, a business approval that
can take days, and a checkout that runs on Paddle's page with Paddle's
branding. The `STRIPE_*` settings are ignored on a Paddle stack.

Switching is `BILLING_PROVIDER=paddle` plus the Paddle credentials
(`PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, `PADDLE_ENVIRONMENT`, and
`PADDLE_CLIENT_TOKEN` for the overlay checkout). Onboarding, checkout, credits,
licences and the widgets work identically; the widgets open Paddle's overlay
when the page passes a client token and fall back to a redirect otherwise
([§ 13.3](widgets.md#133-init-configuration)). Webhooks go to `https://paygate.saas-stack.<BASE_DOMAIN>/webhooks/paddle`
— one destination, no app id: PayGate resolves the app from the checkout
metadata. A Paddle `adjustment.created` arrives as a refund or, for a
chargeback, as a dispute, and is handled exactly as [§ 12.7](paygate-api.md#127-webhooks-internal) describes.

The rest of this section is the Paddle account walkthrough.

##### 4.10.1 Create your Paddle account

1. Go to [paddle.com](https://www.paddle.com) and click **"Get Started"**
2. Sign up with your business email
3. Complete the business verification process:
   - **Company name:** Your registered legal entity
   - **Company type:** Your legal entity type
   - **Country:** Your country of registration
   - **VAT number:** Your VAT identification number, if applicable
   - **Website:** https://www.example.com (your company website)
   - **Business description:** Describe your SaaS product(s)
4. Upload required documents:
   - Company registration extract (from your commercial register)
   - ID verification for the account owner
5. Wait for approval (typically 1–5 business days)

> **Note:** Paddle's approval process can take time, especially for new businesses. Start this early — you can use the Sandbox environment immediately while waiting for Live approval.

##### 4.10.2 Understand the two Paddle environments

After registration, you have access to **two completely separate Paddle environments**:

##### Sandbox Environment (for testing)

| Property | Value |
|---|---|
| **Dashboard URL** | [sandbox-vendors.paddle.com](https://sandbox-vendors.paddle.com) |
| **API Base URL** | `https://sandbox-api.paddle.com` |
| **Purpose** | Testing, development, QA |
| **Payments** | Fake — no real charges |
| **Test card number** | `4242 4242 4242 4242` (any future expiry, any CVC) |
| **Available immediately** | Yes, no approval needed |

##### Live/Production Environment (for real customers)

| Property | Value |
|---|---|
| **Dashboard URL** | [vendors.paddle.com](https://vendors.paddle.com) |
| **API Base URL** | `https://api.paddle.com` |
| **Purpose** | Real customers, real payments |
| **Payments** | Real charges to real credit cards |
| **Requires approval** | Yes — Paddle must approve your business |

##### 4.10.3 Generate Sandbox API credentials

1. Log in to [sandbox-vendors.paddle.com](https://sandbox-vendors.paddle.com)
2. Navigate to **Developer Tools → Authentication**
3. Click **"Generate API Key"**
4. Give it a descriptive name: `saas-stack-sandbox`
5. Copy and securely store the API key — it starts with `pdl_sdbx_...`

##### 4.10.4 Set up Sandbox webhook

1. In the Sandbox dashboard, go to **Developer Tools → Notifications**
2. Click **"New Destination"**
3. Configure:
   - **Description:** `SaaS Stack Sandbox Webhook`
   - **URL:** `https://paygate.saas-stack.${BASE_DOMAIN}/webhooks/paddle`
   - **Events to subscribe:** Select ALL events, or at minimum:
     - `subscription.created`
     - `subscription.activated`
     - `subscription.updated`
     - `subscription.canceled`
     - `subscription.paused`
     - `subscription.resumed`
     - `transaction.completed`
     - `transaction.payment_failed`
     - `adjustment.created`
     - `adjustment.updated` (Paddle approves most refunds only after they were created)
4. After creating, copy the **webhook secret key** (starts with `pdl_ntfset_...`) — this is NOT the notification setting ID

> **Multi-app note:** You only need **one** Paddle webhook destination. PayGate resolves the target app from the `custom_data.app_id` field that is automatically included in every checkout session. Do NOT put the app ID in the webhook URL.

##### 4.10.5 Generate Client-Side Token

Paddle.js (used for overlay checkout on your SaaS app's frontend) requires a **client-side token**, which is separate from the server-side API key.

1. In the Sandbox dashboard, go to **Developer Tools → Authentication**
2. Under **Client-side tokens**, click **"Generate client token"**
3. Copy the token — it starts with `test_` (sandbox) or `live_` (production)

This token is safe to expose in frontend code — it can only be used to open checkout overlays, not to make API calls.

##### 4.10.6 Set Default Payment Link

Paddle requires a **Default Payment Link** to be configured before you can create transactions via the API. This is a Paddle requirement even when using the overlay checkout (where the actual checkout happens in a popup on your site, not on a separate page).

1. In the Sandbox dashboard, go to **Checkout → Checkout Settings**
2. Under **Default payment link**, enter the URL of your SaaS app (e.g., `https://myapp.example.com`)
3. Click **Save**

> **Sandbox:** Domain approval is automatic — the URL works immediately.
>
> **Production:** The domain must be approved by Paddle before it can be used (see 4.10.8).

**Multiple SaaS apps:** The Default Payment Link is a single setting per Paddle account. Since the overlay checkout runs on whatever page your SaaS app loads it from (not the default payment link URL), you only need to set it to *any one* of your approved domains. The actual checkout experience is unaffected.

##### 4.10.7 Business Details & VAT Numbers at Checkout

Paddle checkout collects **email** and **country** as required fields. For B2B customers who need proper invoices with company name, full address, and EU VAT number (for reverse charge), Paddle provides a built-in "Add tax number" option.

##### How it works

The Paddle checkout overlay includes an **"Add tax number"** link (visible by default). When a customer clicks it, they are prompted to enter:

- **Business name** (company name)
- **Full address** (street, city, postal code, country)
- **Tax identifier** (VAT number, e.g. `ATU12345678`)

When a valid EU VAT number is entered, Paddle automatically applies **VAT reverse charge** (0% VAT). The invoice will show the customer's full business details, VAT number, and the reverse charge note.

##### Where to find it during checkout

1. Customer enters their email and country
2. On the payment screen, look for the **"Add tax number"** link (typically below the payment method fields)
3. Clicking it opens a form for business name, address, and tax ID
4. After entering, the tax amount updates automatically

##### Controlling this behavior

The "Add tax number" option is controlled by the `showAddTaxId` setting in Paddle.js and **defaults to `true`** (visible). You can:

- **Hide it** (if you only sell to consumers): Pass `settings: { showAddTaxId: false }` when calling `Paddle.Checkout.open()`
- **Keep it visible** (default, recommended for B2B): No action needed

> **Important for EU B2B:** Make sure the "Add tax number" option stays visible (default). Without it, business customers cannot enter their VAT number, and invoices will not show company details — making them insufficient for tax deduction.

> **After checkout:** Customers can also add or update their business details and VAT number retroactively by clicking the "Add address & VAT Number" link in the invoice email from Paddle.

##### 4.10.8 Domain Approval (Website Approval)

Every domain that loads Paddle.js and opens checkout overlays must be registered and approved in Paddle's **Website Approval** section.

1. In the Paddle dashboard, go to **Checkout → Website Approval**
2. Click **"Add domain"**
3. Enter each domain and subdomain that will launch a Paddle checkout:
   - `https://myapp.example.com`
   - `https://app.myapp.example.com` (if different subdomain)
   - Each subdomain must be approved separately

**What Paddle checks during domain review:**
- Clear description of your product or service
- Pricing details or a pricing page
- Key features or deliverables
- Terms and Conditions, Refund Policy, and Privacy Policy (clearly accessible)
- Company name in the Terms and Conditions
- Site must be live with a valid SSL certificate (HTTPS)

> **Sandbox:** Domain approval is automatic — all domains are approved instantly.
>
> **Production:** Most domains are auto-approved. Manual reviews (if needed) take 5–7 business days.
>
> **Tip:** Start the domain review process early, as delays can block your production launch.

##### 4.10.9 Create Sandbox products and prices (manual method)

> **Note:** The stack creates its products and prices itself, through the Paddle API, from the tiers and credit packs an app declares ([§ 8.0](onboarding.md#80-what-an-app-may-declare)). There is no way to hand it a product or price made by hand. Create products here only to try Paddle's checkout on its own.

1. In the Sandbox dashboard, go to **Catalog → Products**
2. Click **"New Product"**
3. Create products for each subscription tier and credit pack:

**Example products:**

| Product Name | Type | Tax Category |
|---|---|---|
| My SaaS App — Basic Plan | Standard | Software as a Service |
| My SaaS App — Pro Plan | Standard | Software as a Service |
| My SaaS App — 100 Credits | Standard | Software as a Service |
| My SaaS App — 500 Credits | Standard | Software as a Service |

4. For each subscription product, add **Prices**:
   - Click on the product → **"Add Price"**
   - Set the billing period (monthly or yearly)
   - Set the amount and currency

**Example prices for "Basic Plan":**

| Price | Amount | Currency | Billing Period |
|---|---|---|---|
| Basic Monthly | €9.99 | EUR | Monthly |
| Basic Yearly | €99.99 | EUR | Yearly |

5. The stack does not use these products; an app's declaration creates its own.

##### 4.10.10 Generate Production API credentials

Once your Paddle account is approved for Live:

1. Log in to [vendors.paddle.com](https://vendors.paddle.com) (note: **not** sandbox)
2. Navigate to **Developer Tools → Authentication**
3. Click **"Generate API Key"**
4. Name it: `saas-stack-production`
5. Copy and securely store the API key — it starts with `pdl_live_...`

##### 4.10.11 Set up Production webhook

Repeat the same webhook setup as Sandbox (4.10.4) but also generate production client-side token (4.10.5), set default payment link (4.10.6), keep the tax-number option visible (4.10.7), and submit domains for approval (4.10.8). For the webhook:

- In the **Live** dashboard ([vendors.paddle.com](https://vendors.paddle.com))
- Use your **production** domain: `https://paygate.saas-stack.${BASE_DOMAIN}/webhooks/paddle`
- Copy the **production** webhook secret key

##### 4.10.12 Re-create products in Production

> **Critical:** Sandbox and Live are completely separate. Products, prices, and customers do NOT sync between them. You must create all products and prices again in the Live environment.

Nothing is created by hand: when each app registers with the production stack, its declaration creates the products and prices in the Live environment, the same way it did in Sandbox.

##### 4.10.13 Paddle credentials summary

After completing the setup, you should have:

```
# Sandbox
PADDLE_API_KEY=pdl_sdbx_xxxxxxxxxxxxxxxxxxxxxxxx      # Server-side API key
PADDLE_CLIENT_TOKEN=test_xxxxxxxxxxxxxxxxxxxxxxxx      # Client-side token for Paddle.js
PADDLE_WEBHOOK_SECRET=pdl_ntfset_xxxxxxxxxxxxxxxxxxxx  # Webhook signature verification
PADDLE_ENVIRONMENT=sandbox

# Production
PADDLE_API_KEY=pdl_live_xxxxxxxxxxxxxxxxxxxxxxxx       # Server-side API key
PADDLE_CLIENT_TOKEN=live_xxxxxxxxxxxxxxxxxxxxxxxx      # Client-side token for Paddle.js
PADDLE_WEBHOOK_SECRET=pdl_ntfset_xxxxxxxxxxxxxxxxxxxx  # Webhook signature verification
PADDLE_ENVIRONMENT=production
```

---
