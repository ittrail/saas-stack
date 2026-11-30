import {
  setConfig,
  setBillingConfig,
  setSubscription,
  setCredits,
  setLoading,
  setOrderUrl,
  type SaasConfig,
  type CheckoutConfig,
  type SubscriptionData,
  type CreditsData, setEntitlement, type EntitlementData } from './store';
import { fetchBillingConfig, fetchSubscription, fetchCredits, fetchEntitlement } from './api';
import { setCheckoutProvider } from './checkout';
import { PaddleCheckoutProvider } from './checkout-paddle';
import { StripeCheckoutProvider } from './checkout-stripe';
import { RedirectCheckoutProvider } from './checkout-redirect';
import { SaasPricing } from './components/saas-pricing';
import { SaasPricingCard } from './components/saas-pricing-card';
import { SaasCredits } from './components/saas-credits';
import { SaasAccount } from './components/saas-account';
import { SaasPlanBadge } from './components/saas-plan-badge';
import { SaasCreditBalance } from './components/saas-credit-balance';
import { SaasCreditHistory } from './components/saas-credit-history';
import { SaasInvoices } from './components/saas-invoices';
import { SaasSubscription } from './components/saas-subscription';
import { checkout, changeSubscription, buyCredits, buyOnce, ready, markReady } from './checkout-api';
import { t, pickLocale, SUPPORTED_LOCALES } from './i18n';
import { orderStepUrl } from './order-step';

export { checkout, changeSubscription, buyCredits, buyOnce, ready };

// `SaasStack.orderStepUrl('alles', 'yearly')`: the stack's order step for
// exactly that purchase, for an app that sells from its own pages and points
// its buttons there. `null` on a stack without an order step.
export { orderStepUrl };

// The translation table and the locale negotiation, exported so a page that is
// SERVED by the stack — the portal's hosted plan page — can title itself and
// pick a language from the same 22-locale table the widgets on it use, instead
// of shipping a second, smaller copy of both.
export { t, pickLocale, SUPPORTED_LOCALES };

/**
 * Which browser-side checkout to use, from what the page said and what the
 * stack reports. The page's explicit choice wins; otherwise the stack's own
 * provider decides, because a page that says nothing means "whatever the
 * stack is on" — which is how a hosted plan page stays correct when the
 * operator switches provider.
 */
function resolveCheckout(declared: CheckoutConfig | undefined, stackProvider: string | undefined): CheckoutConfig {
  if (declared?.provider) return declared;
  if (stackProvider === 'stripe') return { provider: 'stripe' };
  if (stackProvider === 'paddle') {
    console.warn('[SaasStack] The stack is on Paddle but no Paddle client token was configured; a checkout will redirect instead of opening the overlay');
    return { provider: 'redirect' };
  }
  return { provider: 'redirect' };
}

export async function init(config: SaasConfig): Promise<void> {
  setConfig(config);

  // Fetch billing config (public, no auth). First, because it also says which
  // provider the stack is on, and the checkout provider follows from that.
  let stackProvider: string | undefined;
  try {
    const configRes = await fetchBillingConfig(config.appId);
    setBillingConfig(configRes.data || []);
    stackProvider = configRes.provider;
    // Present on a stack with an order step: every buy and change button
    // leads there. Absent, the buttons work as they always did.
    setOrderUrl(configRes.orderUrl);
  } catch (err) {
    console.error('[SaasStack] Failed to load billing config:', err);
  }

  const checkout = resolveCheckout(config.checkout, stackProvider);
  config.checkout = checkout;
  switch (checkout.provider) {
    case 'paddle':
      setCheckoutProvider(new PaddleCheckoutProvider());
      break;
    case 'stripe':
      setCheckoutProvider(new StripeCheckoutProvider());
      break;
    case 'redirect':
      setCheckoutProvider(new RedirectCheckoutProvider());
      break;
    default:
      console.warn(`[SaasStack] Unknown checkout provider: ${(checkout as { provider: string }).provider}, using redirect fallback`);
      setCheckoutProvider(new RedirectCheckoutProvider());
  }

  // Apply theme CSS variables
  if (config.theme?.primaryColor) {
    document.documentElement.style.setProperty('--saas-theme-primary', config.theme.primaryColor);
  }

  // Register custom elements
  const elements: [string, CustomElementConstructor][] = [
    ['saas-pricing', SaasPricing],
    ['saas-pricing-card', SaasPricingCard],
    ['saas-credits', SaasCredits],
    ['saas-account', SaasAccount],
    ['saas-plan-badge', SaasPlanBadge],
    ['saas-credit-balance', SaasCreditBalance],
    ['saas-credit-history', SaasCreditHistory],
    ['saas-invoices', SaasInvoices],
    ['saas-subscription', SaasSubscription],
  ];

  for (const [name, ctor] of elements) {
    if (!customElements.get(name)) {
      customElements.define(name, ctor);
    }
  }

  // If user is logged in, fetch subscription + credits in parallel
  if (config.userToken) {
    try {
      const [subRes, credRes, entRes] = await Promise.all([
        fetchSubscription(config.appId),
        fetchCredits(config.appId),
        // A stack from before entitlements answers 404; the page then shows
        // the subscription alone, as it always did.
        fetchEntitlement(config.appId).catch(() => null),
      ]);
      setSubscription((subRes.data as SubscriptionData) || null);
      setCredits((credRes.data as CreditsData) || null);
      setEntitlement((entRes?.data as EntitlementData) || null);
    } catch (err) {
      console.error('[SaasStack] Failed to load user data:', err);
    }
  }

  setLoading(false);
  markReady();

  document.dispatchEvent(new CustomEvent('saas-init-ready', {
    detail: { config: true },
  }));
}
