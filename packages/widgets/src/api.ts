import { getConfig, type BillingConfigResponse } from './store';

export interface ApiResponse<T = unknown> {
  data: T;
}

async function request<T>(
  path: string,
  options: { method?: string; body?: unknown; auth?: boolean } = {},
): Promise<T> {
  const config = getConfig();
  if (!config) throw new Error('SaasStack not initialized');

  const { method = 'GET', body, auth = true } = options;
  const url = `${config.paygateUrl}${path}`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (auth && config.userToken) {
    headers['Authorization'] = `Bearer ${config.userToken}`;
  }

  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401 && config.onTokenExpired) {
    config.onTokenExpired();
    throw new Error('Token expired');
  }

  if (!res.ok) {
    const errorData = await res.json().catch(() => null);
    throw new Error(errorData?.message || `HTTP ${res.status}`);
  }

  return res.json();
}

async function authGatewayRequest<T>(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  const config = getConfig();
  if (!config) throw new Error('SaasStack not initialized');
  if (!config.authGatewayUrl) throw new Error('authGatewayUrl not configured');

  const { method = 'GET', body } = options;
  const url = `${config.authGatewayUrl}${path}`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (config.userToken) {
    headers['Authorization'] = `Bearer ${config.userToken}`;
  }

  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401 && config.onTokenExpired) {
    config.onTokenExpired();
    throw new Error('Token expired');
  }

  if (!res.ok) {
    const errorData = await res.json().catch(() => null);
    throw new Error(errorData?.error?.message || `HTTP ${res.status}`);
  }

  return res.json();
}

export function fetchProfile(): Promise<ApiResponse> {
  return authGatewayRequest('/public/v1/me');
}

export function updateProfile(data: {
  email?: string;
  firstName?: string;
  lastName?: string;
}): Promise<ApiResponse> {
  return authGatewayRequest('/public/v1/me', { method: 'PATCH', body: data });
}

export function fetchBillingConfig(appId: string): Promise<BillingConfigResponse> {
  return request(`/public/v1/${appId}/billing/config`, { auth: false });
}

export function fetchSubscription(appId: string): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/subscription`);
}

/** Everything the customer has unlocked, from every source (order S8). */
export function fetchEntitlement(appId: string): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/entitlement`);
}

/**
 * What buying a tier once would do to what runs now (order S23): a Stripe
 * subscription ends and this much goes back to the card; a store
 * subscription keeps running. Read-only.
 */
export function fetchOneTimeQuote(appId: string): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/one-time-quote`);
}

export function fetchCredits(appId: string): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/credits`);
}

export function createCheckout(
  appId: string,
  body: {
    type: 'subscription' | 'credits' | 'one_time';
    items: Array<{ price_id: string; quantity: number }>;
    customer_email?: string;
    /** The page's language: the checkout, the customer's mail and Stripe's documents follow it. */
    locale?: string;
    success_url: string;
    cancel_url?: string;
    metadata?: Record<string, string>;
    credits?: Array<{ id: string; amount: number }>;
  },
): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/checkout`, { method: 'POST', body });
}

export function cancelSubscription(
  appId: string,
  effective: 'immediately' | 'end_of_period' = 'end_of_period',
): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/subscription/cancel`, {
    method: 'POST',
    body: { effective },
  });
}

/**
 * Swap the plan on the subscription the customer ALREADY has.
 *
 * Not a checkout: no provider page opens, no new subscription is created, and
 * no second provider customer is minted. Calling `createCheckout` for a
 * customer who is already subscribed is what produced two live subscriptions
 * billing in parallel.
 */
export function changeSubscription(
  appId: string,
  body: {
    tier: string;
    billing_cycle: 'monthly' | 'yearly';
    proration?: 'prorated_immediately' | 'at_next_billing' | 'none';
  },
): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/subscription/change`, { method: 'POST', body });
}

export function pauseSubscription(appId: string): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/subscription/pause`, { method: 'POST', body: {} });
}

export function resumeSubscription(appId: string): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/subscription/resume`, { method: 'POST', body: {} });
}

export function revertCancelSubscription(appId: string): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/subscription/revert-cancel`, {
    method: 'POST',
    body: {},
  });
}

/**
 * A session at the payment provider's own billing portal, where the customer
 * changes the card their subscription is charged to.
 *
 * The body is empty on purpose. The provider customer is derived server-side
 * from the caller's own subscription — a `customer_id` the client could name
 * would be a way to open a portal session against somebody else's billing
 * account — and so is the return URL.
 *
 * `portal_url` is `null`, with a 200, for a user who has never paid. That is
 * not an error: having no payment method is a normal state for a free user,
 * and it is one the page renders rather than reports.
 */
export function fetchBillingPortalUrl(appId: string): Promise<ApiResponse<{ portal_url: string | null }>> {
  return request(`/public/v1/${appId}/billing-portal`, { method: 'POST', body: {} });
}

export function fetchCreditHistory(appId: string, page = 1, perPage = 10): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/credits/history?page=${page}&per_page=${perPage}`);
}

export function fetchInvoices(appId: string, page = 1, perPage = 10): Promise<ApiResponse> {
  return request(`/public/v1/${appId}/invoices?page=${page}&per_page=${perPage}`);
}

export async function fetchInvoicePdfUrl(appId: string, invoiceId: string): Promise<string> {
  const res = await request<{ data: { url: string } }>(`/public/v1/${appId}/invoices/${invoiceId}/pdf`);
  return (res as unknown as { data: { url: string } }).data.url;
}
