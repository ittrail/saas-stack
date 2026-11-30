import type { CheckoutProvider } from './checkout';
import type { SaasConfig } from './store';

/**
 * Stripe checkout provider.
 * Stripe uses server-side Checkout Sessions that return a redirect URL.
 * The browser navigates to Stripe's hosted checkout page.
 */
export class StripeCheckoutProvider implements CheckoutProvider {
  async load(_config: SaasConfig): Promise<void> {
    // Stripe Checkout Sessions use redirect-based flow.
    // No client-side SDK is needed for redirect checkout.
  }

  openCheckout(checkoutUrl: string, _successUrl: string, _customerEmail?: string): void {
    window.location.href = checkoutUrl;
  }
}
