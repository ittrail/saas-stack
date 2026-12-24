import { z } from 'zod';
import { ValidationError } from '@saas-stack/shared';

/** A page to send a customer to. `url()` alone takes every scheme, and not every one is a page. */
export const pageUrl = z.string().url().refine((v) => originOf(v) !== undefined, { message: 'must be an absolute http(s) URL' });

/**
 * WHERE THE PROVIDER'S PORTAL MAY SEND A CUSTOMER BACK TO.
 *
 * A billing-portal session ends with a redirect to `return_url`. A URL the
 * caller can choose freely is an open redirect wearing a billing costume: a
 * link to the stack's own portal route that dumps the customer, fresh from
 * entering a card, on a site of the attacker's choosing. So a caller may name
 * a return URL — the plan page wants to be returned to, and so does an app's
 * own account page — but only on an origin the stack already trusts for this
 * app: its declared web origins, the origins of its redirect URIs, its
 * registered domain, and the stack's own portal origin.
 *
 * The same holds for the two pages of a checkout (`field` says which one is
 * meant) when a customer's browser names them: the stack's order page, on
 * the host people sign in on, links to one of them.
 */
export function assertReturnUrlAllowed(returnUrl: string, allowedOrigins: Iterable<string>, field = 'return_url'): string {
  let parsed: URL;
  try {
    parsed = new URL(returnUrl);
  } catch {
    throw new ValidationError(`${field} must be an absolute http(s) URL`, { [field]: returnUrl });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ValidationError(`${field} must be an absolute http(s) URL`, { [field]: returnUrl });
  }

  const allowed = new Set<string>();
  for (const candidate of allowedOrigins) {
    const origin = originOf(candidate);
    if (origin) allowed.add(origin);
  }

  if (!allowed.has(parsed.origin)) {
    throw new ValidationError(
      `${field} is not on an origin this app declared (auth.webOrigins, auth.redirectUris, its domain) or the stack itself`,
      { code: 'RETURN_URL_NOT_ALLOWED', [field]: returnUrl, origin: parsed.origin },
    );
  }
  return parsed.toString();
}

/** The origin of an absolute URL, or undefined for anything that is not one (Keycloak's `*`, `+`). */
export function originOf(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}
