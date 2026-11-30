import type { SaasConfig } from './store';

/**
 * Abstract checkout provider interface.
 * Each billing provider (Paddle, Stripe, etc.) implements this to handle
 * client-side checkout flow (loading JS SDK, opening checkout overlay/redirect).
 */
export interface CheckoutProvider {
  /** Load the provider's client-side SDK (e.g. Paddle.js, Stripe.js). */
  load(config: SaasConfig): Promise<void>;

  /** Open the checkout using the provider's flow. */
  openCheckout(transactionId: string, successUrl: string, customerEmail?: string): void;
}

let _provider: CheckoutProvider | null = null;

export function setCheckoutProvider(provider: CheckoutProvider) {
  _provider = provider;
}

export function getCheckoutProvider(): CheckoutProvider {
  if (!_provider) throw new Error('[SaasStack] No checkout provider configured');
  return _provider;
}
