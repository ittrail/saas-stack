/**
 * Where a customer manages a purchase the stack did not sell itself.
 *
 * A subscription bought through the App Store or Google Play can only be
 * changed or cancelled there — the stack cannot, and neither can the app. So
 * every surface that would otherwise offer Stripe's controls (the plan page,
 * the entitlement's `manageUrl`, the cancellation confirmation, the mail)
 * names the store and links its own page instead.
 */

export type StoreSource = 'apple' | 'google';

export function storeDisplayName(source: string): string {
  return source === 'apple' ? 'App Store' : source === 'google' ? 'Google Play' : source;
}

/** The store's own subscription management page, deep-linked where it can be. */
export function storeManageUrl(source: string, opts: { productId?: string | null; packageName?: string | null } = {}): string {
  if (source === 'apple') return 'https://apps.apple.com/account/subscriptions';
  if (source === 'google') {
    const params = new URLSearchParams();
    if (opts.productId) params.set('sku', opts.productId);
    if (opts.packageName) params.set('package', opts.packageName);
    const qs = params.toString();
    return `https://play.google.com/store/account/subscriptions${qs ? `?${qs}` : ''}`;
  }
  return '';
}
