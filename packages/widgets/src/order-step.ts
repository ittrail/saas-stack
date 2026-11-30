import { getConfig, getOrderUrl } from './store';

/** The cycle an order step is asked for. The billing API's words, not the widget's `annual`. */
export type OrderCycle = 'monthly' | 'yearly' | 'once';

/**
 * The order step for exactly this purchase:
 * `<orderUrl>?tier=<config_key>&cycle=monthly|yearly|once[&locale=<locale>]`.
 *
 * A paid change used to be one click on "Wechsel bestätigen", which called
 * `/subscription/change` and had Stripe prorate: a new obligation to pay with
 * no order page, no immediate-start consent and no confirmation mail with the
 * contract documents. A first purchase had all three. The order step gives a
 * change, a cycle change and a one-time purchase the same page, and the
 * widget only has to name what is being bought.
 *
 * `null` when the stack has no order step (it sent no `orderUrl`) or sent
 * something that is not an absolute http(s) URL; the caller then keeps the
 * old behaviour rather than navigating somewhere it cannot vouch for. A
 * relative URL is refused rather than resolved: the widgets run on the APP's
 * pages, and the order step is on the stack's host, not the app's.
 */
export function buildOrderStepUrl(
  orderUrl: string | null | undefined,
  tierKey: string,
  cycle: OrderCycle,
  locale?: string,
): string | null {
  if (typeof orderUrl !== 'string' || orderUrl.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(orderUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  url.searchParams.set('tier', tierKey);
  url.searchParams.set('cycle', cycle);
  // The language the widget speaks, so the sign-in and the order page do too.
  if (locale) url.searchParams.set('locale', locale);
  return url.toString();
}

/** The order step for this purchase on the stack the widgets run against, or `null` without one. */
export function orderStepUrl(tierKey: string, cycle: OrderCycle): string | null {
  return buildOrderStepUrl(getOrderUrl(), tierKey, cycle, getConfig()?.locale);
}

/**
 * Open the order step in the TOP window: it is a page of the stack's own, with
 * its own sign-in, and must not end up inside an app's iframe. A cross-origin
 * parent that refuses the navigation leaves this frame to navigate instead.
 */
export function goToOrderStep(url: string): void {
  try {
    if (window.top && window.top !== window.self) {
      window.top.location.href = url;
      return;
    }
  } catch {
    /* fall through to this frame */
  }
  window.location.href = url;
}
