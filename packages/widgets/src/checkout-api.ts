import { getConfig, getTiers, getCreditPacks, getSubscription, setSubscription, getStoreSource, type SubscriptionData } from './store';
import { showConsentModal } from './consent-modal';
import { showErrorModal, showConfirmModal } from './error-modal';
import { getCheckoutProvider } from './checkout';
import { createCheckout, changeSubscription as changeSubscriptionApi, fetchOneTimeQuote } from './api';
import { escapeHtml, formatMoney, parseJwt } from './util';
import { goToOrderStep } from './order-step';
import { t } from './i18n';

// Init-readiness gate: resolves when init() completes
let readyResolve: () => void;
const readyPromise = new Promise<void>(r => { readyResolve = r; });

export function markReady() { readyResolve(); }
export function ready(): Promise<void> { return readyPromise; }

/**
 * Shared checkout execution: load provider → extract email → POST → open checkout.
 */
async function executeCheckout(opts: {
  type: 'subscription' | 'credits' | 'one_time';
  priceId: string;
  metadata: Record<string, string>;
  credits?: Array<{ id: string; amount: number }>;
}): Promise<void> {
  const config = getConfig();
  if (!config) throw new Error('[SaasStack] Not initialized');

  const provider = getCheckoutProvider();
  await provider.load(config);

  // Prefill-only: this email is read from an UNVERIFIED client-side token decode
  // and just pre-populates the provider checkout form. The server re-derives the
  // real identity from the verified token and never trusts customer_email for
  // fulfillment (see C-1), so a spoofed value here has no security effect.
  const customerEmail = config.userToken
    ? (parseJwt(config.userToken)?.email as string) || undefined
    : undefined;

  const res = await createCheckout(config.appId, {
    type: opts.type,
    items: [{ price_id: opts.priceId, quantity: 1 }],
    customer_email: customerEmail,
    success_url: config.successUrl,
    cancel_url: config.cancelUrl,
    locale: config.locale,
    metadata: opts.metadata,
    credits: opts.credits,
  });

  const data = res.data as { checkoutId?: string; checkoutUrl?: string };
  if (data.checkoutUrl) {
    provider.openCheckout(data.checkoutUrl, config.successUrl, customerEmail);
  } else if (data.checkoutId) {
    provider.openCheckout(data.checkoutId, config.successUrl, customerEmail);
  }
}

/**
 * Start a subscription checkout for a given tier and billing cycle.
 * Can be called from any page: `SaasStack.checkout('pro', 'monthly')`
 */
export async function checkout(tierKey: string, cycle: 'monthly' | 'annual'): Promise<void> {
  await readyPromise;

  const config = getConfig();
  if (!config || !config.userToken) return;

  try {
    await showConsentModal();
  } catch {
    return; // cancelled
  }

  try {
    const tiers = getTiers();
    const tier = tiers.find(t => t.config_key === tierKey);
    if (!tier?.provider_price_ids) {
      showErrorModal('No price configured for this tier.');
      return;
    }

    const priceId = cycle === 'annual'
      ? (tier.provider_price_ids.yearly || tier.provider_price_ids.annual)
      : tier.provider_price_ids.monthly;

    if (!priceId) {
      showErrorModal(`No ${cycle} price configured for this tier.`);
      return;
    }

    await executeCheckout({
      type: 'subscription',
      priceId,
      metadata: { tier: tierKey, billing_cycle: cycle },
    });
  } catch (err) {
    console.error('[SaasStack] Checkout error:', err);
    showErrorModal();
  }
}

/**
 * Does this customer already have a live subscription at the provider?
 *
 * The presence of a `providerSubscriptionId` is the only honest test. Tier
 * alone is not: a free-tier row and a cancelled-and-lapsed row both read
 * "free" but only one of them has something at the provider to change.
 */
function hasLiveSubscription(): boolean {
  return Boolean(getSubscription()?.providerSubscriptionId);
}

/**
 * Move an EXISTING subscription onto another tier / cycle.
 *
 * `SaasStack.changeSubscription('pro', 'annual')`
 *
 * This is the upgrade and downgrade path. It updates the subscription the
 * customer already has, in place and with proration, and never opens a
 * provider checkout — so it cannot create a second subscription or a second
 * provider customer. There is nothing to consent to: the customer agreed to
 * recurring billing when they first subscribed, and this changes its amount
 * rather than starting it.
 *
 * Returns `true` when the plan actually changed, so a caller can tell a
 * completed swap from a refusal.
 */
export async function changeSubscription(
  tierKey: string,
  cycle: 'monthly' | 'annual',
): Promise<boolean> {
  await readyPromise;

  const config = getConfig();
  if (!config || !config.userToken) return false;

  if (!hasLiveSubscription()) {
    // No provider subscription to change — this is a first purchase.
    await checkout(tierKey, cycle);
    return false;
  }

  try {
    const res = await changeSubscriptionApi(config.appId, {
      tier: tierKey,
      // The widget says "annual"; the billing API says "yearly".
      billing_cycle: cycle === 'annual' ? 'yearly' : 'monthly',
    });
    setSubscription(res.data as SubscriptionData);
    return true;
  } catch (err) {
    console.error('[SaasStack] Plan change error:', err);
    showErrorModal();
    return false;
  }
}

/** What the stack answers about buying once while something runs (order S23). */
interface OneTimeQuote {
  subscription: { endsNow: boolean; refund: { amount: string; currency: string } | null } | null;
  store: { storeName: string; until: string | null } | null;
}

/**
 * The words the customer reads BEFORE buying once while a subscription runs
 * (order S23): a Stripe subscription ends and what goes back to the card; a
 * store subscription keeps running and is cancelled in the store. Escaped:
 * the confirm dialog takes HTML.
 */
export function oneTimeSwitchMessage(quote: OneTimeQuote, locale: string): string {
  const parts: string[] = [];
  if (quote.subscription) {
    const refund = quote.subscription.refund;
    parts.push(refund && Number.parseFloat(refund.amount) > 0
      ? t('once.endsSubscription', { refund: formatMoney(refund.amount, refund.currency, locale) })
      : t('once.endsSubscriptionNoRefund'));
  }
  if (quote.store) {
    const until = quote.store.until ? new Date(quote.store.until) : null;
    parts.push(until && !Number.isNaN(until.getTime())
      ? t('once.storeKeepsRunning', { store: quote.store.storeName, date: until.toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' }) })
      : t('once.storeKeepsRunningNoDate', { store: quote.store.storeName }));
  }
  return parts.map((p) => escapeHtml(p)).join('<br><br>');
}

/**
 * Ask before buying once while something runs (order S23), with the amount:
 * a Stripe subscription ends and its unused rest goes back to the card; a
 * store subscription keeps running. `true` when there is nothing to ask or
 * the customer continued, `false` when they dismissed it.
 */
async function confirmOneTimeSwitch(): Promise<boolean> {
  const config = getConfig();
  if (!config) return false;
  if (!hasLiveSubscription() && !getStoreSource()) return true;

  let quote: OneTimeQuote | null = null;
  try {
    quote = (await fetchOneTimeQuote(config.appId)).data as OneTimeQuote;
  } catch (err) {
    console.error('[SaasStack] One-time quote error:', err);
  }
  const message = quote ? oneTimeSwitchMessage(quote, config.locale || 'en') : escapeHtml(t('once.endsSubscriptionNoRefund'));
  if (!message) return true;
  try {
    await showConfirmModal({ title: escapeHtml(t('once.title')), message, confirmLabel: escapeHtml(t('once.continue')), cancelLabel: escapeHtml(t('confirm.no')) });
    return true;
  } catch {
    return false; // dismissed
  }
}

/**
 * Buy a tier once through the stack's ORDER STEP (`url` from
 * `orderStepUrl(tier, 'once')`).
 *
 * The order step shows the price, the consent and the order button, so no
 * consent modal opens here. What the purchase ENDS is still said first, as
 * it always was on this page (S23): the customer learns it before leaving
 * for the order, not after.
 */
export async function orderOnce(url: string): Promise<void> {
  await readyPromise;
  if (getConfig()?.userToken && !(await confirmOneTimeSwitch())) return;
  goToOrderStep(url);
}

/**
 * Buy a tier ONCE, for good (order S10): `SaasStack.buyOnce('alles')`.
 *
 * A one-time payment, not a subscription. Bought while a subscription runs,
 * it ends that subscription and refunds the unused rest to the card (order
 * S23) — the stack does that when the payment arrives. The page asks first,
 * with the amount: what the purchase ends is not a surprise.
 */
export async function buyOnce(tierKey: string): Promise<void> {
  await readyPromise;

  const config = getConfig();
  if (!config || !config.userToken) return;

  if (!(await confirmOneTimeSwitch())) return;

  try {
    await showConsentModal();
  } catch {
    return; // cancelled
  }

  try {
    const tier = getTiers().find((t) => t.config_key === tierKey);
    const priceId = tier?.provider_price_ids?.once;
    if (!priceId) {
      showErrorModal('No one-time price configured for this plan.');
      return;
    }
    await executeCheckout({ type: 'one_time', priceId, metadata: { tier: tierKey } });
  } catch (err) {
    console.error('[SaasStack] Checkout error:', err);
    showErrorModal();
  }
}

/**
 * Start a credit pack purchase checkout.
 * Can be called from any page: `SaasStack.buyCredits('starter-pack')`
 */
export async function buyCredits(packKey: string): Promise<void> {
  await readyPromise;

  const config = getConfig();
  if (!config || !config.userToken) return;

  try {
    await showConsentModal();
  } catch {
    return; // cancelled
  }

  try {
    const packs = getCreditPacks();
    const pack = packs.find(p => p.config_key === packKey);
    if (!pack?.provider_price_ids) {
      showErrorModal('No price configured for this pack.');
      return;
    }

    const priceId = pack.provider_price_ids.one_time;
    if (!priceId) {
      showErrorModal('No price configured for this credit pack.');
      return;
    }

    const creditsArray = (pack.config_data?.credits || []) as Array<{ id: string; amount: number }>;

    await executeCheckout({
      type: 'credits',
      priceId,
      metadata: { credit_pack: packKey },
      credits: creditsArray,
    });
  } catch (err) {
    console.error('[SaasStack] Checkout error:', err);
    showErrorModal();
  }
}
