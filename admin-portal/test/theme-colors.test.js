/**
 * An app's colours are colours on the pages that wear its look, whatever is
 * stored: they stand in a <style> block, where text is not just text.
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { themeColors, themeVars, planPage } = require('../plan');
const { orderPage } = require('../order');
const { licensePage } = require('../license');

const BAD = [
  'red}</style><script>x()</script>', 'red;background:url(https://example.com/x)', 'url(https://example.com/x)', 'var(--x)',
  '#12', '#12345g', 'rgb(1,2,3);}', '', null, 42, { toString: () => 'red' }, ['red'],
];
const GOOD = ['#fff', '#1b1f22', '#11223344', 'rgb(1, 2, 3)', 'rgba(1,2,3,0.5)', 'hsl(120 50% 50% / 20%)', 'rebeccapurple'];
const STYLE = /<style>([\s\S]*?)<\/style>/;

describe('the colours of an app\'s theme', () => {
  it('are taken when they are colours', () => {
    for (const color of GOOD) assert.deepEqual(themeColors({ backgroundColor: color, primaryColor: color }), { bg: color, primary: color });
  });

  it('are the stack\'s own when they are anything else', () => {
    for (const color of BAD) {
      assert.deepEqual(themeColors({ backgroundColor: color, primaryColor: color }), { bg: '#1b1f22', primary: '#4F46E5' }, String(color));
    }
    assert.match(themeVars({ primaryColor: BAD[0] }), /--saas-theme-primary: #4F46E5;/);
  });

  it('leave the pages as they are written', () => {
    const theme = { backgroundColor: BAD[1], primaryColor: BAD[0] };
    const order = { id: 'o', appId: 'demo-app', kind: 'subscription', itemName: { en: 'Plan' }, features: [], amount: '5', currency: 'EUR', billingCycle: 'monthly' };
    const pages = {
      order: orderPage({ lang: 'en', appName: 'Demo', theme, order }),
      licence: licensePage({ appId: 'demo-app', appName: 'Demo', theme, lang: 'en', license: { plan: 'pro', expires_at: '2027-01-01T00:00:00Z', grace_until: '2027-02-01T00:00:00Z' } }),
      plan: planPage({ appId: 'demo-app', appName: 'Demo', theme, portalUrl: 'https://auth.example.com', paygateUrl: 'https://paygate.example.com', userToken: 't' }),
    };
    for (const [name, html] of Object.entries(pages)) {
      const [, style] = STYLE.exec(html);
      assert.doesNotMatch(style, /red|url\(|<\/?script/, name);
    }
  });
});
