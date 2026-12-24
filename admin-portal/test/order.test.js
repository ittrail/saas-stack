// The order page in front of Stripe's (order S21): the summary a consumer is
// owed before the order button, the button's words, and that pressing it is
// the only way on to the payment page.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { registerOrderRoutes, ORDER_STRINGS } = require('../order');

const ORDER = {
  id: '0f8fad5b-d9cb-469f-a165-70867728950e', appId: 'demoapp', kind: 'subscription', tier: 'alles',
  itemName: { en: 'Everything', de: 'Alles' }, features: [{ en: 'All games', de: 'Alle Spiele' }],
  billingCycle: 'yearly', amount: '49.99', currency: 'EUR', taxInclusive: true, locale: 'de',
  termsUrl: 'https://demoapp.example/agb', cancelUrl: 'https://demoapp.example/preise',
  cancelPageUrl: 'https://auth.example/apps/demoapp/cancel',
  waiver: 'Mit dem Abschluss stimmen Sie zu, dass die Leistung sofort beginnt.', expired: false, confirmedAt: null,
};

function harness({ order = ORDER, dressed = true, confirm = { ok: true, data: { data: { url: 'https://checkout.stripe.com/c/pay/cs_1' } } } } = {}) {
  const routes = new Map();
  const calls = [];
  registerOrderRoutes({ get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) }, {
    paygateApi: async (method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'GET') return order ? { ok: true, data: { data: { ...order } } } : { ok: false, status: 404 };
      return confirm;
    },
    authGatewayApi: async () => (dressed ? { ok: true, data: { data: { displayName: 'Demo App' } } } : Promise.reject(new Error('fetch failed'))),
    platformApi: async () => (dressed ? { ok: true, data: { displayName: 'Demo App' } } : Promise.reject(new Error('fetch failed'))),
    brandName: 'Stack', legalName: 'Example Operator GmbH', legalUrls: { imprint: 'https://auth.example/legal/imprint' },
  });
  async function call(method, path, { query = {}, body = {}, headers = {} } = {}) {
    const out = { status: 200, body: '', redirect: null };
    const res = {
      status(c) { out.status = c; return res; },
      set() { return res; },
      send(b) { out.body = String(b); return res; },
      redirect(code, url) { out.status = code; out.redirect = url; return res; },
    };
    const req = { params: { orderId: ORDER.id }, query, body, headers, socket: {}, get: (h) => headers[h.toLowerCase()] };
    await routes.get(`${method} ${path}`)(req, res);
    return out;
  }
  return { call, calls };
}

describe('the order page', () => {
  it('takes the order while the services that only dress the page are away', async () => {
    const { call } = harness({ dressed: false });
    const out = await call('GET', '/order/:orderId');
    assert.equal(out.status, 200);
    assert.match(out.body, /demoapp/);
    assert.equal((await call('POST', '/order/:orderId')).status, 303);
  });

  it('states plan, price with tax, term and renewal, terms and withdrawal, in the order\'s language', async () => {
    const out = await harness().call('GET', '/order/:orderId');
    assert.equal(out.status, 200);
    assert.match(out.body, /<html lang="de" data-ss-portal-page="order">/);
    assert.match(out.body, /Alles/);
    assert.match(out.body, /49,99\s€/);
    assert.match(out.body, /pro Jahr, inkl\. MwSt\./);
    assert.match(out.body, /verlängert sich automatisch jedes Jahr/);
    assert.match(out.body, /https:\/\/demoapp\.example\/agb/);
    assert.match(out.body, /Leistung sofort beginnt/);
    assert.match(out.body, /data-testid="order-confirm">Zahlungspflichtig bestellen</);
    assert.match(out.body, /Verträge hier kündigen/);
  });

  // Order S24: the app's own terms line, as Stripe's page shows it, in
  // place of the page's sentence — with its link, and nothing else let through.
  it("shows the app's own terms line with its link, escaped", async () => {
    const out = await harness({ order: { ...ORDER, termsLine: 'Es gelten die [AGB von <Demo App>](https://demoapp.example/agb).' } }).call('GET', '/order/:orderId');
    assert.match(out.body, /Es gelten die <a href="https:\/\/demoapp\.example\/agb" rel="noopener" target="_blank">AGB von &lt;Demo App&gt;<\/a>\./);
    assert.doesNotMatch(out.body, /Mit der Bestellung akzeptieren Sie/);
  });

  it('the button wording names the obligation to pay in all four languages', () => {
    assert.deepEqual(ORDER_STRINGS.button, {
      en: 'Order with obligation to pay', de: 'Zahlungspflichtig bestellen',
      fr: 'Commander avec obligation de paiement', es: 'Pedido con obligación de pago',
    });
  });

  it('a one-time purchase says that nothing renews', async () => {
    const out = await harness({ order: { ...ORDER, kind: 'one_time', billingCycle: null, amount: '149.99', cancelPageUrl: null } }).call('GET', '/order/:orderId', { query: { lang: 'en' } });
    assert.match(out.body, /one-time payment/);
    assert.match(out.body, /Nothing renews/);
  });

  it('pressing the button goes on to Stripe, and nowhere else', async () => {
    const { call, calls } = harness();
    const out = await call('POST', '/order/:orderId', { body: { lang: 'de' }, headers: { 'x-forwarded-for': '203.0.113.9, 172.18.0.2' } });
    assert.equal(out.status, 303);
    assert.equal(out.redirect, 'https://checkout.stripe.com/c/pay/cs_1');
    assert.deepEqual(calls.at(-1), { method: 'POST', path: `/internal/orders/${ORDER.id}/confirm`, body: { clientIp: '203.0.113.9' } });

    const odd = await harness({ confirm: { ok: true, data: { data: { url: 'javascript:alert(1)' } } } }).call('POST', '/order/:orderId');
    assert.equal(odd.status, 502);
  });

  it('an expired order offers no button', async () => {
    const out = await harness({ confirm: { ok: true, data: { data: { expired: true } } } }).call('POST', '/order/:orderId', { body: { lang: 'en' } });
    assert.equal(out.status, 410);
    assert.match(out.body, /expired/);
    assert.doesNotMatch(out.body, /order-confirm/);
  });

  it('an unknown order is a 404', async () => {
    assert.equal((await harness({ order: null }).call('GET', '/order/:orderId')).status, 404);
  });
});

// A plan change is an order too (2026-10-25): the same page, with what the
// change charges today from the provider's preview, and the button makes the
// change instead of going on to Stripe.
const CHANGE = {
  ...ORDER, kind: 'change', billingCycle: 'yearly', amount: '49.99', dueNow: '41.10', nextBillingAt: '2027-10-25T12:00:00.000Z',
  previousTier: 'alles', previousCycle: 'monthly', previousItemName: { en: 'Everything', de: 'Alles' }, failure: null,
  cancelUrl: null, userId: '11111111-2222-4333-8444-555555555555',
};

describe('the order page for a plan change', () => {
  it('says what it was, what it costs from now, what is due today and when it bills next', async () => {
    const { call } = harness({ order: CHANGE });
    const page = await call('GET', '/order/:orderId');
    assert.equal(page.status, 200);
    assert.match(page.body, /data-testid="order-previous">Alles \(monatlich\)/);
    assert.match(page.body, /49,99\s€/);
    assert.match(page.body, /pro Jahr/);
    assert.match(page.body, /Heute fällig<\/dt><dd data-testid="order-due"><span class="price">41,10\s€/);
    assert.match(page.body, /Differenz für den Rest Ihres laufenden Zeitraums/);
    assert.match(page.body, /Nächste Abrechnung<\/dt><dd data-testid="order-next">25\. Oktober 2027/);
    assert.match(page.body, /Zahlungspflichtig bestellen/);
    assert.match(page.body, /sofort von Ihrem hinterlegten Zahlungsmittel abgebucht/);
    assert.doesNotMatch(page.body, /Stripe\./, 'no "then you pay at Stripe" for a change');
  });

  it('a cheaper change is a credit, and nothing is charged today', async () => {
    const { call } = harness({ order: { ...CHANGE, dueNow: '-3.20' } });
    const page = await call('GET', '/order/:orderId');
    assert.match(page.body, /Gutschrift<\/dt><dd data-testid="order-due"><span class="price">3,20\s€/);
    assert.match(page.body, /Heute wird nichts abgebucht/);
  });

  it('a change the provider refused says so, and that the plan is unchanged — never in the provider\'s words', async () => {
    const { call } = harness({ order: CHANGE, confirm: { ok: true, data: { data: { failed: 'No such price: price_123' } } } });
    const page = await call('POST', '/order/:orderId', { body: { lang: 'de' } });
    assert.equal(page.status, 409);
    assert.match(page.body, /Der Wechsel konnte nicht ausgeführt werden, Ihr Tarif ist unverändert\./);
    assert.doesNotMatch(page.body, /price_123/);
  });

  it('an expired change offers to start it again, at the order step', async () => {
    const { call } = harness({ order: { ...CHANGE, expired: true } });
    const page = await call('GET', '/order/:orderId');
    assert.match(page.body, /href="\/apps\/demoapp\/order\?tier=alles&amp;cycle=yearly">Neu starten/);
    assert.doesNotMatch(page.body, /data-testid="order-confirm"/);
  });

  it('a change already made offers no button, only the way to the plan', async () => {
    const { call } = harness({ order: { ...CHANGE, confirmedAt: '2026-10-25T12:01:00.000Z' } });
    const page = await call('GET', '/order/:orderId');
    assert.match(page.body, /data-testid="order-done"/);
    assert.doesNotMatch(page.body, /data-testid="order-confirm"/);
  });
});

describe("the app's own stylesheet on the order page", () => {
  it('is applied last, with the hooks, and cannot load anything or end the style element', async () => {
    const { call } = harness();
    const page = await call('GET', '/order/:orderId');
    assert.match(page.body, /<body class="ss-portal-page ss-portal-page-order"/);
    // Not the gateway pages' hooks: a stylesheet written for those (a white
    // card on the login's background) must not land on this page unasked.
    assert.doesNotMatch(page.body, /data-ss-page=|class="ss-page/);
    const { call: themed } = (() => {
      const r = new Map();
      registerOrderRoutes({ get: (p, h) => r.set(`GET ${p}`, h), post: () => {} }, {
        paygateApi: async () => ({ ok: true, data: { data: { ...ORDER } } }),
        authGatewayApi: async () => ({ ok: true, data: { data: { displayName: 'Demo App', customCss: 'html[data-ss-portal-page="order"] h1{color:red}@import "x.css";.a{background:url(https://evil/x)}</style><script>' } } }),
        platformApi: async () => ({ ok: true, data: {} }),
        brandName: 'Stack', legalName: '', legalUrls: {},
      });
      return {
        call: async () => {
          const out = { body: '' };
          const res = { status() { return res; }, set() { return res; }, send(b) { out.body = String(b); return res; } };
          await r.get('GET /order/:orderId')({ params: { orderId: ORDER.id }, query: {}, body: {}, headers: {}, get: () => undefined }, res);
          return out;
        },
      };
    })();
    const body = (await themed()).body;
    assert.match(body, /<style data-app-css>\nhtml\[data-ss-portal-page="order"\] h1\{color:red\}/);
    assert.doesNotMatch(body, /@import/);
    assert.doesNotMatch(body, /evil/);
    assert.doesNotMatch(body, /<\/style><script>/);
    assert.ok(body.indexOf('data-app-css') > body.indexOf('.done {'), 'after the page\'s own styles');
  });
});
