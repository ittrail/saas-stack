import type { CheckoutProvider } from './checkout';
import type { SaasConfig } from './store';

/**
 * Simple redirect-based checkout provider.
 * Used for billing providers that return a checkout URL rather than
 * opening an overlay. The browser navigates to the provider's hosted page.
 */
export class RedirectCheckoutProvider implements CheckoutProvider {
  async load(_config: SaasConfig): Promise<void> {
    // No client-side SDK to load
  }

  openCheckout(checkoutUrl: string, _successUrl: string, _customerEmail?: string): void {
    window.location.href = checkoutUrl;
  }
}
