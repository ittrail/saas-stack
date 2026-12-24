/**
 * What an app, a person or a service sends is text on the portal's pages,
 * never markup: in the page, in its title and in the message after an action.
 */

const assert = require('node:assert/strict');
const { after, before, describe, it } = require('node:test');
const { startPortal, keycloakAnswers, OPERATOR } = require('./support/portal');
const { layout, renderFlash } = require('../views');

// Closes a quoted attribute, a title and a table cell, whichever it lands in.
const TEXT = '"\'></title></td><img src=x onerror=1>';
const MARKUP = /<img src=x/i;

/** No markup of TEXT's in `html`; says where, not the whole page. */
function assertText(html, where) {
  const at = html.search(MARKUP);
  assert.equal(at, -1, `${where}: ${html.slice(Math.max(0, at - 120), at + 40)}`);
}

const ID = '0b0e9a4c-3f5c-4f0e-9d55-6a1c7f0b2d11';
const suspension = { at: '2026-01-02T03:04:05Z', by: TEXT, reason: TEXT };
const subscription = {
  id: 'sub-1', tier: `free${TEXT}`, status: 'active', billingCycle: 'yearly', currentPeriodEnd: '2027-01-02T00:00:00Z', providerSubscriptionId: `sub_${TEXT}`,
};
const USER = {
  userId: ID, email: `"${TEXT}"@example.com`, username: `"${TEXT}"@example.com`, firstName: TEXT, lastName: TEXT, enabled: false, suspension,
  apps: ['demo-app'], registration: { method: 'identity-provider', providers: [TEXT] }, createdAt: '2026-01-01T00:00:00Z',
};
const document = {
  key: TEXT, version: TEXT, url: 'LINK', required: true, source: 'app', firstSeenAt: '2026-01-01T00:00:00Z', title: { [TEXT]: TEXT }, acceptedCount: 1, declinedCount: 1,
};
const APP = {
  appId: 'demo-app', displayName: TEXT, domain: `demo.example.com${TEXT}`, status: 'active', createdAt: '2026-01-01T00:00:00Z',
  config: {
    showInHub: true,
    email: { fromName: TEXT, replyTo: TEXT, brandName: TEXT, supportEmail: TEXT, templates: { [TEXT]: {} }, smtp: { host: TEXT, port: TEXT, user: TEXT, from: TEXT } },
    mcp: { resourceUrl: TEXT, scopes: [{ name: TEXT }], dcr: { enabled: true, maxClients: 5 } },
    gdpr: { deleteUserUrl: TEXT, exportUserDataUrl: TEXT, suspendUserUrl: TEXT },
    consents: [document],
    billing: { tiers: [{ key: TEXT, displayName: { en: TEXT }, monthlyPrice: 5 }] },
  },
};
const THEME = { displayName: TEXT, primaryColor: '#123456', logoUrl: 'LINK', supportEmail: TEXT };
const page = { page: 1, totalPages: 3, total: 60 };

const READS = [
  ['platform', /^\/api\/v1\/apps$/, { apps: [APP] }],
  ['platform', /^\/api\/v1\/apps\/pending-app$/, { ...APP, appId: 'pending-app', status: 'pending' }],
  ['platform', /^\/api\/v1\/apps\/[^/]+$/, APP],
  ['platform', /\/api-keys$/, { apiKeys: [{ keyId: '6f9619ff-8b86-4011-b42d-00c04fc964ff', name: TEXT, prefix: TEXT, scopes: [TEXT], createdAt: '2026-01-01T00:00:00Z' }] }],
  ['platform', /\/consents$/, { consents: [{ acceptedAt: '2026-01-01T00:00:00Z', scope: TEXT, documentKey: TEXT, documentVersion: TEXT, decision: 'accepted', appId: TEXT, locale: TEXT, document: { url: 'LINK' } }] }],
  ['platform', /\/consent$/, { documents: [document] }],
  ['platform', /^\/api\/v1\/licensing\/roots$/, { roots: [{ root_id: 'root-1', label: TEXT, public_key: TEXT, active: true, created_at: '2026-01-01T00:00:00Z' }] }],
  ['gateway', /^\/internal\/users$/, { data: [USER], pagination: page }],
  ['gateway', /^\/internal\/users\/[^/]+$/, { data: USER }],
  ['gateway', /\/theme$/, { data: THEME }],
  ['gateway', /\/users$/, { data: [USER] }],
  ['gateway', /\/users\/[^/]+$/, { data: USER }],
  ['paygate', /\/admin\/subscriptions$/, { data: [{ ...subscription, appId: 'demo-app', userId: ID, user: { email: TEXT, name: TEXT }, providerCustomerId: TEXT }], pagination: page, summary: [{ appId: TEXT, currency: TEXT, mrr: 5, live: 1, subscriptions: 1 }], provider: { name: TEXT, mode: TEXT } }],
  ['paygate', /\/admin\/transactions$/, { data: [{ appId: 'demo-app', userId: ID, user: { email: TEXT }, type: TEXT, status: TEXT, description: TEXT, amount: { value: TEXT, currency: TEXT }, createdAt: '2026-01-01T00:00:00Z' }], pagination: page, provider: null }],
  ['paygate', /\/subscription$/, { data: subscription }],
  ['paygate', /\/license$/, { data: { plan: TEXT, expires_at: '2027-01-01T00:00:00Z', grace_until: '2027-02-01T00:00:00Z', cluster_id: TEXT, cluster_bound_at: '2026-01-01T00:00:00Z' } }],
  ['paygate', /\/credits$/, { data: { creditTypes: [{ creditTypeId: TEXT, totalBalance: 5 }] } }],
  ['paygate', /\/credits\/history$/, { data: [{ created_at: '2026-01-01T00:00:00Z', type: TEXT, credit_type_id: TEXT, category: TEXT, amount: TEXT, balance_after: TEXT, reason: TEXT }] }],
  ['paygate', /\/billing\/config$/, { data: [{ config_key: TEXT, config_data: { displayName: { en: TEXT }, monthlyPrice: TEXT, currency: TEXT, credits: [{ id: TEXT }] } }] }],
  ['paygate', /\/webhook-events$/, { data: [{ created_at: '2026-01-01T00:00:00Z', event_type: TEXT, provider: TEXT, status: TEXT, provider_event_id: TEXT, error_message: TEXT }], pagination: page }],
  ['paygate', /\/transactions$/, { data: [{ created_at: '2026-01-01T00:00:00Z', type: TEXT, description: TEXT, amount: { value: TEXT, currency: TEXT }, status: TEXT, user_id: TEXT }], pagination: page }],
  ['paygate', /^\/internal\/orders\/[^/]+$/, { data: { id: 'order-1', appId: 'demo-app', userId: ID, kind: 'subscription', itemName: { en: TEXT }, features: [{ en: TEXT }], amount: TEXT, currency: TEXT, waiver: TEXT, cancelUrl: 'LINK', termsUrl: 'LINK', cancelPageUrl: 'LINK' } }],
  ['keycloak', /\/identity-provider\/instances$/, [{ alias: 'google', enabled: true, config: { clientId: TEXT, prompt: TEXT } }, { alias: 'apple', enabled: true, config: { clientId: TEXT, appleTeamId: TEXT, appleKeyId: TEXT, appleSecretExpiresAt: TEXT } }]],
  ['keycloak', /^\/admin\/realms\/saas-stack$/, { registrationAllowed: true, smtpServer: { host: TEXT, port: TEXT, from: TEXT, fromDisplayName: TEXT, replyTo: TEXT, user: TEXT, auth: 'true' } }],
  ['keycloak', /\/clients$/, [{ id: 'c1' }]],
  ['keycloak', /\/client-secret$/, { value: TEXT }],
];

/** Reads are answered with TEXT in every field, writes refused with it. */
let link = `https://example.com/${TEXT}`;
function backend(call) {
  if (call.method !== 'GET' && call.service !== 'keycloak') return { status: 502, data: { message: TEXT } };
  if (call.method !== 'GET' && !call.path.endsWith('/token')) return { status: 409, data: { errorMessage: TEXT } };
  const known = keycloakAnswers(call, { attributes: { 'app_access_demo-app': ['1'] } });
  if (known) return known;
  const hit = READS.find(([service, path]) => service === call.service && path.test(call.path));
  return hit && { data: JSON.parse(JSON.stringify(hit[2]).replaceAll('LINK', JSON.stringify(link).slice(1, -1))) };
}

describe('text from an app, a person or a service', () => {
  let portal;
  let browser;
  before(async () => {
    portal = await startPortal({ backend });
    browser = portal.browser({ ...OPERATOR, name: TEXT, given_name: TEXT, preferred_username: TEXT });
    await browser.signIn();
  });
  after(() => portal.stop());

  it('is escaped on every page', async () => {
    for (const path of [
      '/dashboard', '/apps', '/apps/demo-app', '/apps/pending-app', '/apps/demo-app/users', `/apps/demo-app/users/${ID}`, '/apps/demo-app/webhooks', '/apps/demo-app/transactions',
      '/apps/demo-app/api-keys/6f9619ff-8b86-4011-b42d-00c04fc964ff/revoke', '/apps/pending-app/delete',
      '/users', `/users?q=${encodeURIComponent(TEXT)}&app=${encodeURIComponent(TEXT)}`, `/users/${ID}`, `/users/${ID}/subscription/demo-app/cancel`, `/users/${ID}/apps/demo-app/license/release`,
      '/subscriptions', `/subscriptions?q=${encodeURIComponent(TEXT)}`, '/transactions', '/settings', '/settings/identity-providers', '/settings/license-roots/root-1/export',
      '/account', `/account/delete?app=demo-app&lang=${encodeURIComponent(TEXT)}`, '/apps/demo-app/plan', '/apps/demo-app/license', '/apps/demo-app/license/release',
      `/apps/demo-app/cancel?lang=${encodeURIComponent(TEXT)}`, '/order/order-1', '/legal/terms', '/legal/privacy',
    ]) {
      const res = await browser.get(path);
      assert.equal(res.status, 200, `${path}: ${res.status} ${res.location || res.text.slice(0, 200)}`);
      assertText(res.text, path);
    }
  });

  it('becomes a link only if it is a web address', async () => {
    const pages = ['/apps/demo-app', `/users/${ID}`, '/account', '/order/order-1'];
    const links = async () => (await Promise.all(pages.map((path) => browser.get(path)))).map((res) => res.text).join('\n');
    const web = link;
    try {
      link = 'https://example.com/terms';
      assert.equal((await links()).match(/href="https:\/\/example\.com\/terms"/g).length, 5);
      link = 'javascript:alert(1)';
      assert.doesNotMatch(await links(), /href="javascript:/);
    } finally {
      link = web;
    }
  });

  it('is escaped in the message after an action', async () => {
    for (const [path, body, back] of [
      [`/apps/demo-app/users/${ID}/gdpr-delete`, {}],
      [`/apps/demo-app/users/${ID}/gdpr-export`, {}],
      [`/apps/demo-app/users/${ID}/gift`, { amount: `1${TEXT}`, credit_type_id: TEXT }],
      [`/apps/demo-app/users/${ID}/suspend`, { reason: TEXT }],
      [`/users/${ID}/gdpr-delete`, { appId: TEXT }],
      [`/users/${ID}/gdpr-export`, { appId: TEXT }],
      [`/users/${ID}/tier`, { appId: 'demo-app', tier: TEXT }],
      [`/users/${ID}/subscription/demo-app/cancel`, {}],
      [`/users/${ID}/verify-email`, {}],
      [`/users/${ID}/unsuspend`, {}],
      [`/users/${ID}/apps/demo-app/license/release`, {}],
      ['/apps', { display_name: TEXT }],
      ['/apps/demo-app/api-keys', { name: TEXT, scopes: TEXT }],
      ['/settings', { registrationAllowed: 'true' }],
      ['/settings', { verifyEmail: 'true' }],
      ['/settings/smtp', { host: TEXT }],
      ['/settings/sign-in-policy', {}],
      ['/settings/license-roots', { label: TEXT }],
      ['/settings/identity-providers/google', { action: 'create', clientId: TEXT, clientSecret: TEXT }],
      ['/settings/identity-providers/google', { action: 'delete' }],
      ['/settings/identity-providers/apple', { action: 'create' }],
      ['/account/export', {}],
      ['/account/delete', { confirm: OPERATOR.email }],
      ['/apps/demo-app/license/release', { cluster_id: 'a'.repeat(26) }, '/apps/demo-app/license'],
    ]) {
      const posted = await browser.post(path, body);
      assert.ok(posted.status === 302 || posted.status === 303, `${path}: ${posted.status} ${posted.text.slice(0, 200)}`);
      const res = await browser.get(back || posted.location);
      assert.equal(res.status, 200, `${path} -> ${posted.location}: ${res.status} ${res.location || ''}`);
      assert.match(res.text, /class="alert/, `${path} says something`);
      assertText(res.text, `${path} -> ${posted.location}`);
      assert.doesNotMatch(res.text, /&amp;(?:lt|gt|quot|#39|amp);/, `${path} escapes once`);
    }
  });

  it('is escaped once, not twice', async () => {
    await browser.post(`/apps/demo-app/users/${ID}/gdpr-delete`);
    const res = await browser.get(`/apps/demo-app/users/${ID}`);
    assert.match(res.text, /Deletion failed: &quot;.{1,6}&gt;&lt;\/title&gt;&lt;\/td&gt;&lt;img src=x onerror=1&gt;/);
    assert.doesNotMatch(res.text, /&amp;(?:lt|gt|quot|#39|amp);/);
  });
});

describe('the page and its message', () => {
  it('escape a title and a message themselves, whoever hands them over', () => {
    assert.match(layout(TEXT, '', null), /<title>&quot;.{1,6}&gt;&lt;\/title&gt;/);
    assertText(layout(TEXT, '', null), 'the title');
    assertText(renderFlash({ type: 'warning', message: TEXT }), 'the message');
  });

  it('keep the lines of a message apart', () => {
    assert.match(renderFlash({ type: 'success', message: 'one\ntwo & three' }), />one<br>two &amp; three</);
  });
});
