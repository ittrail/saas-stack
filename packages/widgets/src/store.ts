export interface SaasConfig {
  paygateUrl: string;
  authGatewayUrl?: string;
  appId: string;
  userToken: string | null;
  locale: string;
  /**
   * How a first purchase is opened in the browser. OPTIONAL: left out, the
   * provider is the one the stack reports with its billing config
   * (`stripe` or `paddle`), so an embedding page does not have to hardcode
   * a provider that may not be the stack's. Paddle's overlay needs a
   * client token, which the stack cannot know; without one it falls back
   * to a plain redirect.
   */
  checkout?: CheckoutConfig;
  successUrl: string;
  cancelUrl?: string;
  consent?: {
    termsUrl?: string;
  };
  theme?: {
    primaryColor?: string;
  };
  /**
   * Where "Change plan" goes.
   *
   * `saas-account` used to link at a hardcoded `/pricing`, which is only right
   * for an app that both embeds this widget AND happens to have put its plans
   * at that path. The stack's own hosted plan page is at neither, so the link
   * had to become something the embedder states. Unset keeps the old default.
   */
  changePlanUrl?: string;
  /**
   * A change to offer for confirmation as soon as the catalogue renders —
   * what the plan page reads from `?tier=&cycle=`. A checkout refused with
   * `409 already_subscribed` links there, so a customer who tried to buy a
   * second plan lands on the change of the one they have, and confirms it.
   * Nothing changes until they do.
   */
  preselect?: { tier: string; cycle?: 'monthly' | 'yearly' | 'annual' } | null;
  supportEmail?: string;
  onTokenExpired?: () => void;
}

export type CheckoutConfig =
  | PaddleCheckoutConfig
  | StripeCheckoutConfig
  | RedirectCheckoutConfig;

export interface PaddleCheckoutConfig {
  provider: 'paddle';
  clientToken: string;
  environment: 'sandbox' | 'production';
}

export interface StripeCheckoutConfig {
  provider: 'stripe';
  /**
   * Unused by the redirect checkout flow — the browser navigates to the session
   * URL PayGate returns, so no Stripe.js key is needed. Kept optional for apps
   * already passing it, and for a future embedded (Stripe.js) checkout.
   */
  publishableKey?: string;
}

export interface RedirectCheckoutConfig {
  provider: 'redirect';
}

/** What `GET /public/v1/{appId}/billing/config` answers. */
export interface BillingConfigResponse {
  data: BillingConfigItem[];
  /** The provider the stack is on: `stripe` or `paddle`. */
  provider?: string;
  /**
   * The stack's order step for this app, e.g.
   * `https://auth.example.com/apps/demoapp/order`. Every buy and change
   * button leads there with `?tier=<key>&cycle=monthly|yearly|once`, where
   * the customer sees the price, the consent and "Zahlungspflichtig
   * bestellen" before anything is charged. A stack from before the order
   * step leaves it out, and the buttons call checkout and change directly,
   * as they always did.
   */
  orderUrl?: string;
}

export interface BillingConfigItem {
  config_type: string;
  config_key: string;
  display_name: Record<string, string> | null;
  billing_name: string | null;
  config_data: Record<string, unknown>;
  provider_price_ids: Record<string, string> | null;
  active: boolean;
}

/** What `GET /public/v1/{appId}/entitlement` answers (order S8). */
export interface EntitlementSource {
  source: 'stripe' | 'admin' | 'one_time' | 'apple' | 'google';
  tier: string;
  status: string;
  until: string | null;
  lifetime: boolean;
  manageUrl: string | null;
  storeName?: string;
}

export interface EntitlementData {
  tier: string;
  source: EntitlementSource['source'] | null;
  status: string;
  until: string | null;
  lifetime: boolean;
  manageUrl: string | null;
  everPaid: boolean;
  tierInfo: { key: string; displayName: Record<string, string> | null; listed: boolean } | null;
  sources: EntitlementSource[];
}

export interface CreditTypeBalance {
  creditTypeId: string;
  giftedBalance: number;
  tierBalance: number;
  boughtBalance: number;
  totalBalance: number;
}

export interface CreditsData {
  creditTypes: CreditTypeBalance[];
}

export interface SubscriptionData {
  tier: string;
  status: string;
  billingCycle?: string;
  billing_cycle?: string;
  providerCustomerId?: string;
  /**
   * Present iff the customer has a LIVE subscription at the billing provider.
   * It is what tells a plan button whether to change the existing subscription
   * or to start a first checkout — a free-tier row has `null` here.
   */
  providerSubscriptionId?: string | null;
  [key: string]: unknown;
}

type Listener = () => void;

let _config: SaasConfig | null = null;
let _billingConfig: BillingConfigItem[] = [];
let _subscription: SubscriptionData | null = null;
let _credits: CreditsData | null = null;
let _entitlement: EntitlementData | null = null;
let _orderUrl: string | null = null;
let _loading = true;
const _listeners: Set<Listener> = new Set();

export function getConfig(): SaasConfig | null { return _config; }
export function setConfig(c: SaasConfig) { _config = c; }

export function isLoading(): boolean { return _loading; }
export function setLoading(v: boolean) {
  _loading = v;
  notify();
}

export function getBillingConfig(): BillingConfigItem[] { return _billingConfig; }
export function setBillingConfig(items: BillingConfigItem[]) {
  _billingConfig = items;
  notify();
}

/** The stack's order step (`orderUrl` of the billing config), or null on a stack without one. */
export function getOrderUrl(): string | null { return _orderUrl; }
export function setOrderUrl(url: string | null | undefined) {
  _orderUrl = typeof url === 'string' && url.trim() !== '' ? url.trim() : null;
  notify();
}

export function getTiers(): BillingConfigItem[] {
  return _billingConfig.filter(c => c.config_type === 'tier' && c.active);
}

export function getCreditPacks(): BillingConfigItem[] {
  return _billingConfig.filter(c => c.config_type === 'credit_pack' && c.active);
}

export function getSubscription(): SubscriptionData | null { return _subscription; }
export function setSubscription(s: SubscriptionData | null) {
  _subscription = s;
  notify();
}

export function getEntitlement(): EntitlementData | null { return _entitlement; }
export function setEntitlement(e: EntitlementData | null) {
  _entitlement = e;
  notify();
}

/** The store subscription the customer holds, if any — App Store or Google Play (order S18). */
export function getStoreSource(): EntitlementSource | null {
  return _entitlement?.sources.find((s) => s.source === 'apple' || s.source === 'google') ?? null;
}

/** The tier the customer has unlocked for good, if any (order S10). */
export function getLifetimeSource(): EntitlementSource | null {
  return _entitlement?.sources.find((s) => s.lifetime) ?? null;
}

export function getCredits(): CreditsData | null { return _credits; }
export function setCredits(c: CreditsData | null) {
  _credits = c;
  notify();
}

export function subscribe(fn: Listener): () => void {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

function notify() {
  _listeners.forEach(fn => fn());
}
