import type { CheckoutProvider } from './checkout';
import type { SaasConfig, PaddleCheckoutConfig } from './store';

declare global {
  interface Window {
    Paddle?: {
      Environment: { set: (env: string) => void };
      Initialize: (opts: {
        token: string;
        checkout?: {
          settings?: {
            showAddTaxId?: boolean;
            allowLogout?: boolean;
          };
        };
      }) => void;
      Checkout: {
        open: (opts: {
          transactionId: string;
          settings?: {
            successUrl?: string;
            showAddTaxId?: boolean;
          };
          customer?: { email?: string };
        }) => void;
      };
    };
  }
}

export class PaddleCheckoutProvider implements CheckoutProvider {
  private loaded = false;
  private loadPromise: Promise<void> | null = null;

  async load(config: SaasConfig): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;

    const checkout = config.checkout as PaddleCheckoutConfig;

    this.loadPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.paddle.com/paddle/v2/paddle.js';
      script.async = true;
      script.onload = () => {
        if (!window.Paddle) {
          reject(new Error('Paddle.js failed to load'));
          return;
        }
        if (checkout.environment === 'sandbox') {
          window.Paddle.Environment.set('sandbox');
        }
        window.Paddle.Initialize({
          token: checkout.clientToken,
          checkout: {
            settings: {
              showAddTaxId: true,
            },
          },
        });
        this.loaded = true;
        resolve();
      };
      script.onerror = () => reject(new Error('Failed to load Paddle.js'));
      document.head.appendChild(script);
    });

    return this.loadPromise;
  }

  openCheckout(transactionId: string, successUrl: string, customerEmail?: string): void {
    if (!window.Paddle) throw new Error('Paddle not loaded');

    const opts: Parameters<typeof window.Paddle.Checkout.open>[0] = {
      transactionId,
      settings: { successUrl, showAddTaxId: true },
    };

    if (customerEmail) {
      opts.customer = { email: customerEmail };
    }

    window.Paddle.Checkout.open(opts);
  }
}
