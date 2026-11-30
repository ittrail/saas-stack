---
title: Widgets
nav_order: 7
---

# Widget library

The widget library provides **drop-in Web Components** for billing UI. Instead of building pricing pages, credit shops, and account management from scratch, add a `<script>` tag and use HTML elements like `<saas-pricing>`.

The widgets call PayGate's [Public API](paygate-api.md#129-public-api--browser-side-jwt-only) directly from the browser using the user's JWT — no API key secrets are exposed client-side.

### 13.1 Quick start

**1. Include the widget bundle:**

```html
<script src="/saas-stack-widgets.js"></script>
```

**2. Initialize:**

```html
<script>
  SaasStack.init({
    paygateUrl: 'https://paygate.saas-stack.${BASE_DOMAIN}',
    appId: 'myapp',
    userToken: '<user-jwt-or-null>',  // null for non-logged-in visitors
    locale: 'en',                     // see 13.8 below for all 22 supported locales
    checkout: {
      provider: 'paddle',
      clientToken: 'test_xxxxxxxxxxxx',
      environment: 'sandbox',
    },
    successUrl: 'https://myapp.example.com/billing/success',
    cancelUrl: 'https://myapp.example.com/billing/cancel',
    consent: { termsUrl: '/terms' },
    onTokenExpired: () => { window.location.href = '/login'; },
  });
</script>
```

**3. Use the components:**

```html
<!-- Full pricing page: one card per product variant, checkout flow -->
<saas-pricing></saas-pricing>

<!-- Credit balances + credit pack shop -->
<saas-credits></saas-credits>

<!-- User account, subscription info, cancel/revert buttons -->
<saas-account></saas-account>

<!-- Credit transaction history with pagination -->
<saas-credit-history></saas-credit-history>

<!-- Invoices & payments with PDF download -->
<saas-invoices></saas-invoices>

<!-- Compact widgets for dashboards -->
<saas-plan-badge></saas-plan-badge>
<saas-credit-balance type="basic-credits"></saas-credit-balance>
```

That's it. The widgets handle:
- Fetching billing config, subscription, and credit data from PayGate
- Rendering one pricing card per product variant as declared: a tier sold both monthly and yearly has its own switch and its own computed saving, a one-time price is a card of its own ([§ 13.4](#134-how-it-works))
- Sending every buy and change button to the stack's order step, when the stack has one ([§ 13.4](#134-how-it-works))
- Consent modal (terms + withdrawal waiver) before checkout, on a stack without an order step
- Loading the billing provider's checkout SDK
- Opening the checkout overlay (Paddle) or redirecting (other providers)
- Subscription cancellation with pending-cancel state and revert
- Credit transaction history with pagination
- Invoice listing with PDF download links
- Loading spinners during async data fetches
- Styled error modals and confirmation dialogs
- Reactive updates when data changes

### 13.2 Available components

| Component | Description | Requires auth? |
|---|---|---|
| `<saas-pricing>` | Full pricing section: one card per product variant (free, monthly, yearly, switchable, one-time), subscribe/upgrade/downgrade/cycle-change/buy-once buttons | No (shows "Subscribe" for guests, context-aware for logged-in users) |
| `<saas-pricing-card tier="pro">` | Single tier card with `tier`, `featured`, `billing-cycle` (`monthly`/`annual`) and `variant="once"` (the tier's one-time card) attributes | No |
| `<saas-credits>` | Credit balance table + credit pack shop grouped by category | Yes |
| `<saas-account>` | User profile (from JWT), subscription card with renewal date, cancel/revert buttons | Yes |
| `<saas-subscription>` | The subscription itself: plan, status, cycle, **renewal date**, change plan, cancel, un-cancel, pause, resume, and the provider's billing portal | Yes |
| `<saas-credit-history>` | Paginated credit transaction history table (date, type, amount, balance, reason) | Yes |
| `<saas-invoices>` | Paginated invoices & payments table with PDF download buttons | Yes |
| `<saas-plan-badge>` | Compact plan name + status + billing cycle badges (shows "cancels" when pending cancellation) | Yes |
| `<saas-credit-balance type="basic-credits">` | Single credit type balance display | Yes |

### 13.3 Init configuration

| Property | Type | Required | Description |
|---|---|---|---|
| `paygateUrl` | string | yes | Base URL of PayGate (e.g. `https://paygate.saas-stack.${BASE_DOMAIN}`) |
| `appId` | string | yes | Your app ID |
| `userToken` | string \| null | yes | User's JWT access token, or `null` if not logged in |
| `locale` | string | yes | UI language — see [13.8](#138-internationalization-i18n) for all 22 supported locales |
| `checkout` | object | no | Checkout provider config (see [13.5](#135-checkout-provider-abstraction)). **Omitted, the provider is the one the stack reports** with its billing config — `stripe` opens Stripe Checkout by redirect; `paddle` needs a client token the stack cannot know, so without a `checkout` block it falls back to a plain redirect and says so in the console |
| `successUrl` | string | yes | Redirect URL after successful payment |
| `cancelUrl` | string | no | Redirect URL after cancelled payment |
| `consent.termsUrl` | string | no | URL for terms & conditions link in consent modal |
| `changePlanUrl` | string | no | Where "Change plan" links to. Defaults to `/pricing`, which is only right for an app that put its plans there — the stack's hosted plan page passes `#plans`. Root-relative or absolute http(s) only |
| `theme.primaryColor` | string | no | Override primary brand color (CSS hex) |
| `supportEmail` | string | no | Support email displayed in error modals |
| `onTokenExpired` | function | no | Callback when a 401 is received (JWT expired) |

### 13.4 How it works

```
Browser                          PayGate                    Paddle/Stripe
  │                                │                            │
  ├── SaasStack.init() ──────────▶│                            │
  │   GET /public/v1/{app}/       │                            │
  │       billing/config          │                            │
  │   GET /public/v1/{app}/       │                            │
  │       subscription (if JWT)   │                            │
  │   GET /public/v1/{app}/       │                            │
  │       credits (if JWT)        │                            │
  │◀────── config + user data ────│                            │
  │                                │                            │
  │  User clicks "Subscribe"       │                            │
  │  ├── Consent modal ──▶ OK      │                            │
  │  ├── POST /public/v1/{app}/   │                            │
  │  │   checkout                 │──▶ createCheckoutSession() │
  │  │◀── { checkoutId } ────────│◀── transaction ID ─────────│
  │  │                            │                            │
  │  └── checkout.openCheckout() ─│───────────────────────────▶│
  │      (Paddle overlay /        │                        Checkout UI
  │       Stripe redirect)        │                            │
  │                                │◀── webhook ───────────────│
  │                                │   (credits added,         │
  │                                │    subscription active)   │
```

**The catalogue.** `<saas-pricing>` derives its cards from each tier's
declared `monthlyPrice`, `annualPrice` and `oneTimePrice`; there is no global
monthly/yearly toggle.

| Declared | Cards |
|---|---|
| no price | a free card |
| annual only | one card, "49,99 € / Jahr", no switch |
| monthly only | one card, "5,99 € / Monat", no switch |
| monthly + annual | one card with its own switch. The yearly side shows the billed amount big ("49,99 € / Jahr") and "≈ 4,17 € / Monat" small, with the saving `⌊(1 − annual / (12 × monthly)) × 100⌋ %`, shown only when it is above zero |
| + `oneTimePrice` | an extra card "<Tier> einmalig", "99,99 € einmalig" (a tier sold only once is just that card) |

The current plan's card says so, and switching its cycle is a change like any
other. A store subscription is changed in the store (no subscription
buttons; buying once is still offered), a tier bought for good covers what is
below it, and unlisted tiers are not offered.

**With an order step.** When `GET /public/v1/{app}/billing/config` carries a
top-level `orderUrl` (an absolute http(s) URL, e.g.
`https://auth.<BASE_DOMAIN>/apps/<app>/order`), every buy and change button —
first purchase, tier change, cycle change, one-time purchase, and the
deep-linked change's "Confirm change" — navigates the TOP window to

```
<orderUrl>?tier=<config_key>&cycle=monthly|yearly|once
```

instead of calling `/checkout` or `/subscription/change`. No consent modal
opens in the widget: the order step shows the price, the consent and the order
button. Buying once while a subscription runs still says first what the
purchase ends and refunds. Without `orderUrl` (a stack from before the
order step, or one with something other than an absolute http(s) URL there)
the buttons work as described above. An app that sells from its own pages can
build the same link with `SaasStack.orderStepUrl('alles', 'yearly')`, which
answers `null` on a stack without an order step.

### 13.5 Checkout provider abstraction

The widget library uses a **`CheckoutProvider` interface** that decouples the UI from any specific billing provider's client-side SDK. This mirrors the server-side `BillingProvider` abstraction in PayGate.

```typescript
interface CheckoutProvider {
  load(config: SaasConfig): Promise<void>;
  openCheckout(transactionId: string, successUrl: string, customerEmail?: string): void;
}
```

**Built-in providers:**

| Provider | Config | Behavior |
|---|---|---|
| `paddle` | `{ provider: 'paddle', clientToken: '...', environment: 'sandbox' \| 'production' }` | Loads Paddle.js, opens overlay checkout |
| `stripe` | `{ provider: 'stripe', publishableKey: '...' }` | Redirect-based Stripe Checkout — navigates to the hosted checkout URL returned by PayGate |
| `redirect` | `{ provider: 'redirect' }` | No SDK to load, navigates to checkout URL returned by PayGate |

**Paddle** is the reference overlay implementation. **Stripe** ships built in as a redirect-based provider (`checkout-stripe.ts`). The `redirect` provider serves as a generic fallback — it works with any billing provider that returns a checkout URL (e.g. LemonSqueezy, hosted checkout pages, etc.).

**How a provider is added** (the pattern the built-in providers follow — e.g. to add a hypothetical `lemonsqueezy`):

1. Create `checkout-lemonsqueezy.ts` implementing `CheckoutProvider`
2. Add its config type (e.g. `LemonSqueezyCheckoutConfig`) to the `CheckoutConfig` union in `store.ts`
3. Add the matching `case 'lemonsqueezy':` branch in `index.ts`

No component code needs to change — `<saas-pricing>` and `<saas-credits>` use `getCheckoutProvider()` and are provider-agnostic. (Paddle, Stripe, and redirect are already wired up this way.)

### 13.6 Custom events

The widgets dispatch events on `document` that your app can listen to:

| Event | Detail | When |
|---|---|---|
| `saas-init-ready` | `{ config: true }` | Init complete, data loaded |
| `saas-subscription-changed` | `{ tier, status }` | Subscription cancelled or reverted (from `<saas-account>`) |

```javascript
document.addEventListener('saas-subscription-changed', (e) => {
  console.log('Subscription changed:', e.detail); // { tier, status }
  // Refresh your app's UI, plan badges, etc.
});
```

### 13.7 Theming

Widgets use Shadow DOM and CSS custom properties. Override the defaults by setting CSS variables on `:root` or by passing `theme` in the init config:

```css
:root {
  --saas-theme-primary: #4F46E5;
  --saas-theme-bg: #1b1f22;
  --saas-theme-card-bg: #2a2e33;
  --saas-theme-border: #3a3f44;
  --saas-theme-text: #d1d5db;
  --saas-theme-text-muted: #6b7280;
  /* Unset, each keeps today's value: */
  --saas-theme-font: 'Source Sans Pro', -apple-system, BlinkMacSystemFont, sans-serif;
  --saas-theme-heading-font: var(--saas-theme-font);
  --saas-theme-radius: 12px;   /* cards and buttons; unset: 6 px buttons, 8/12 px cards */
}
```

Or via init config:

```javascript
SaasStack.init({
  // ...
  theme: { primaryColor: '#1976D2' },
});
```

**`::part()` names are a styling contract.** An app's stylesheet reaches
into the shadow DOM through these; treat them as part of the public API.

| Part | On |
|---|---|
| `card` | every catalogue card (`<saas-pricing>`, `<saas-pricing-card>`) |
| `card-current` | the card of the plan the customer has, beside `card` |
| `card-featured` | the card of a tier declared `featured`, beside `card` |
| `card-once` | a one-time card, beside `card` |
| `tier-name` | the card's title |
| `price` | the price line (amount and unit) |
| `price-unit` | "/ Jahr", "/ Monat", "einmalig" |
| `price-sub` | the small line under the price |
| `saving` | the computed saving badge |
| `cycle-switch` | a card's own monthly/yearly switch |
| `features` | the feature list |
| `button` | every button (catalogue, subscription, account, credits), and the plates that stand in for one ("Current plan") |
| `button-primary` | the primary ones, beside `button` |

```css
saas-pricing::part(card) { border-radius: 0; background: #fff; }
saas-pricing::part(card-current) { border-color: #15803d; }
saas-pricing::part(button-primary) { text-transform: uppercase; }
```

### 13.8 Internationalization (i18n)

The widgets ship with **22 built-in languages** covering all UI text (button labels, section headers, consent modal, error messages, pagination, etc.). Set the `locale` property in the init config.

| Code | Language | Code | Language |
|------|----------|------|----------|
| `en` | English | `ko` | Korean |
| `de` | German | `ja` | Japanese |
| `es` | Spanish | `zh-Hans` | Simplified Chinese |
| `fr` | French | `zh-TW` | Traditional Chinese |
| `pt` | Portuguese | `ar` | Arabic |
| `pt-BR` | Portuguese (Brazil) | `hi` | Hindi |
| `it` | Italian | `id` | Indonesian |
| `nl` | Dutch | `vi` | Vietnamese |
| `da` | Danish | `tr` | Turkish |
| `no` | Norwegian | `pl` | Polish |
| `sv` | Swedish | `ru` | Russian |

If a string is not available in the requested locale, the widget falls back to English (`en`).

Billing-specific display names (tier names, feature lists, credit pack names) come from the `display_name` field in your billing config — these support any locale you define during app onboarding.

### 13.9 Building from source

The widget library lives in `packages/widgets/` and bundles to a single IIFE file:

```bash
# Install dependencies (from repo root)
npm install

# Build the widget bundle (~135KB minified, includes 22 locales)
npm run build -w packages/widgets

# Output: packages/widgets/dist/saas-stack-widgets.js
```

The bundle has **zero runtime dependencies** — it's pure vanilla Web Components with Shadow DOM, built with esbuild targeting ES2020.

### 13.10 Serving the widget bundle

**Option A: Load it from PayGate** (no build step)

The PayGate image carries the bundle of its own release and serves it to any
origin, cached for five minutes. The demo app loads it this way:

```html
<script src="https://paygate.saas-stack.<BASE_DOMAIN>/static/saas-stack-widgets.js"></script>
```

The bundle then always matches the PayGate it talks to. An app with a strict
Content Security Policy adds the PayGate host to `script-src`.

**Option B: Copy into your app's static files** (Docker)

```dockerfile
COPY --from=widget-builder /app/packages/widgets/dist/saas-stack-widgets.js ./public/
```

**Option C: Serve from a CDN or static host**

```html
<script src="https://cdn.example.com/saas-stack-widgets.js"></script>
```

**Option D: from source, in a bundler-based app**

`@saas-stack/widgets` is `"private": true` and is **not published to npm**, so
`npm install @saas-stack/widgets` fetches nothing and

```javascript
import { init } from '@saas-stack/widgets';   // resolves only INSIDE this repo
```

works only for a workspace of this repo, where npm links it. Outside it, either
vendor `packages/widgets/src` into your app, or publish the package to a private
registry of your own. The same applies to `@saas-stack/oidc` — see
[§14.2](sdks.md#142-sign-in-packagesoidc) for the container recipe both `admin-portal`
and `test-app` use, which needs no registry at all.

---
