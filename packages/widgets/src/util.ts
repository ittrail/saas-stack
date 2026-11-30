/**
 * Escape a value for safe interpolation into an HTML/attribute context before
 * assigning to innerHTML. Handles null/undefined and non-string values.
 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Sanitize a URL for safe use in an `href`. Allows only root-relative paths
 * and http(s) absolute URLs; anything else (e.g. `javascript:`) returns the
 * fallback. Prevents script-URL injection when a semi-trusted, app-configured
 * link (like the consent terms URL) is rendered.
 */
export function sanitizeUrl(url: unknown, fallback = '/'): string {
  if (typeof url !== 'string') return fallback;
  const trimmed = url.trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed; // root-relative
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch {
    /* not an absolute URL */
  }
  return fallback;
}

/**
 * Decode a JWT payload WITHOUT verification — client-side, display/prefill only.
 * Never trust its claims for anything security-relevant: the server always
 * re-derives identity from the verified token (paygate does), so values read
 * here (e.g. email) must not be used for authorization or fulfillment.
 */
export function parseJwt(token: string): Record<string, unknown> | null {
  try {
    const base64 = token.split('.')[1];
    const json = atob(base64.replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * Money, in the currency the tier is actually sold in.
 *
 * Every price in this library used to be rendered with a hardcoded `&euro;`.
 * A tier has carried a `currency` since apps could declare one, and PayGate
 * creates the provider's price in it — so an app selling in USD had its plans
 * charged in dollars and priced on the page in euros, and the pricing table
 * was the only place in the stack that lied about it. `saas-invoices` already
 * got this right by printing the transaction's own currency code.
 *
 * `Intl.NumberFormat` gives the locale its own convention for where the symbol
 * goes and which separators to use — "€9.99", "9,99 €" and "US$9.99" are all
 * the same amount written for different readers. An unknown or absent currency
 * code falls back to the bare number rather than guessing a symbol, because a
 * wrong symbol is worse than none.
 */
export function formatMoney(
  amount: string | number | null | undefined,
  currency: string | null | undefined,
  locale: string,
): string {
  const value = typeof amount === 'number' ? amount : parseFloat(String(amount ?? ''));
  if (!isFinite(value)) return '';
  const code = (currency || '').trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(code)) {
    try {
      return new Intl.NumberFormat(locale, { style: 'currency', currency: code }).format(value);
    } catch {
      /* Unsupported locale or currency — fall through to the plain number. */
    }
  }
  try {
    return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
  } catch {
    return value.toFixed(2);
  }
}

/**
 * The currency a tier or credit pack is sold in.
 *
 * Convergence writes `currency` into `config_data` only for a tier that has a
 * price; an unpriced tier has no amount to denominate, so the fallback here is
 * only ever reached for something that renders as "Free" anyway.
 */
export function configCurrency(configData: Record<string, unknown> | null | undefined): string {
  const c = (configData || {}).currency;
  return typeof c === 'string' ? c : '';
}
