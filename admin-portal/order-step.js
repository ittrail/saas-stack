// ── The order step (2026-10-25) ─────────────────────────────────────────────
//
// WHERE AN APP'S BUY AND CHANGE BUTTONS GO.
//
//     GET /apps/:appId/order?tier=<tier_key>&cycle=monthly|yearly|once[&locale=de]
//
// An app sells its plans on its own pages. Its buttons used to land on the
// stack's whole catalogue, where the customer chose the tier a second time and
// where a change had no order button at all. This route turns the click
// straight into the order page (order.js, S21) for exactly that purchase:
//
//   - no running subscription, or `once`: a checkout order (PayGate's
//     checkout), then Stripe. A one-time purchase also ends a running
//     subscription and refunds its unused rest (S10/S23); the order page says
//     so;
//   - a running subscription: a CHANGE order (PayGate `change-order`), with
//     what the change charges today from Stripe's preview. The button makes
//     the change;
//   - exactly this plan already: the plan page.
//
// Sign-in required. The login wears the app's look (app-referrer.js).
// The decision is PayGate's: this only asks in the right order.

const { escapeHtml } = require('./util');

const TIER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;
const CYCLES = new Set(['monthly', 'yearly', 'once']);

/** The first hop's PayGate calls, as a plan: what to ask, and where it leads. */
async function startOrder({ paygateApi, portalUrl }, { appId, user, tier, cycle, locale }) {
  const planUrl = `${portalUrl}/apps/${encodeURIComponent(appId)}/plan`;
  const userPath = `/api/v1/${encodeURIComponent(appId)}/users/${encodeURIComponent(user.sub)}`;
  const withLocale = locale ? { locale } : {};

  const checkout = await paygateApi('POST', `${userPath}/checkout`, {
    tier,
    interval: cycle,
    success_url: `${planUrl}?checkout=success`,
    cancel_url: `${planUrl}?checkout=cancel`,
    ...withLocale,
    ...(user.email ? { customer_email: user.email } : {}),
  });
  const url = checkout.ok && checkout.data && checkout.data.data && checkout.data.data.checkoutUrl;
  if (url) return { redirect: url };

  const code = checkout.data && checkout.data.error;
  if (code === 'already_subscribed' && cycle !== 'once') {
    const change = await paygateApi('POST', `${userPath}/change-order`, { tier, interval: cycle, ...withLocale });
    const changeUrl = change.ok && change.data && change.data.data && change.data.data.checkoutUrl;
    if (changeUrl) return { redirect: changeUrl };
    const changeCode = change.data && change.data.error;
    if (changeCode === 'ALREADY_ON_PLAN') return { redirect: planUrl };
    // A stack without the order step for changes: the plan page asks, as before.
    if (changeCode === 'ORDER_STEP_UNAVAILABLE') {
      return { redirect: `${planUrl}?${new URLSearchParams({ tier, cycle }).toString()}` };
    }
    return { failed: (change.data && change.data.message) || `PayGate answered ${change.status}`, status: change.status };
  }
  // A tier the customer has for good already (S10) needs nothing more.
  if (code === 'already_entitled') return { redirect: planUrl };
  return { failed: (checkout.data && checkout.data.message) || `PayGate answered ${checkout.status}`, status: checkout.status };
}

function registerOrderStep(app, { requireAuth, paygateApi, portalUrl, layout }) {
  app.get('/apps/:appId/order', requireAuth, async (req, res) => {
    const { appId } = req.params;
    const tier = typeof req.query.tier === 'string' ? req.query.tier : '';
    const cycle = typeof req.query.cycle === 'string' ? req.query.cycle : '';
    const locale = typeof req.query.locale === 'string' && LOCALE_RE.test(req.query.locale) ? req.query.locale : undefined;
    const planUrl = `/apps/${encodeURIComponent(appId)}/plan`;
    if (!TIER_RE.test(tier) || !CYCLES.has(cycle)) return res.redirect(303, planUrl);

    let outcome;
    try {
      outcome = await startOrder({ paygateApi, portalUrl }, { appId, user: req.session.user, tier, cycle, locale });
    } catch (err) {
      outcome = { failed: err.message, status: 502 };
    }
    if (outcome.redirect) return res.redirect(303, outcome.redirect);
    console.error('[order-step] could not start an order:', appId, tier, cycle, outcome.status, String(outcome.failed).slice(0, 300));
    res.status(outcome.status && outcome.status < 500 ? 409 : 502).send(layout(
      'Order',
      `<div class="alert alert-warning">This purchase could not be started just now. `
        + `<a href="${escapeHtml(planUrl)}">Back to your plan</a></div>`,
      req.session.user,
    ));
  });
}

module.exports = { registerOrderStep, startOrder };
