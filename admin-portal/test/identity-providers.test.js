// The portal's identity-provider settings (/settings/identity-providers): what
// it sends Keycloak when it creates and updates a social login, and above all
// that Google and Microsoft show their account chooser -- without
// `prompt=select_account` they hand back whichever account the browser is
// signed into, and a person who signed out can never come back as somebody
// else. No stack: the routes are handed a fake Keycloak admin API.
//
//   node --test admin-portal/test/*.test.js   (part of `npm run test:unit`)

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const {
  IDP_DEFINITIONS,
  createIdpBody,
  updateIdpBody,
  identityProvidersPage,
  registerIdentityProviderRoutes,
} = require('../identity-providers');

const def = (alias) => IDP_DEFINITIONS.find((d) => d.alias === alias);
const MASK = '**********';

describe('a provider the portal creates', () => {
  it('asks Google and Microsoft for the account chooser by default', () => {
    for (const alias of ['google', 'microsoft']) {
      const body = createIdpBody(def(alias), { clientId: 'id', clientSecret: 'secret' });
      assert.equal(body.config.prompt, 'select_account', alias);
      assert.equal(body.config.clientSecret, 'secret');
      assert.equal(body.providerId, alias);
    }
  });

  it('leaves Facebook and GitHub without a prompt', () => {
    for (const alias of ['facebook', 'github']) {
      assert.equal(createIdpBody(def(alias), { clientId: 'id', clientSecret: 's', accountChooserField: '1', accountChooser: 'on' }).config.prompt, undefined);
    }
  });

  it('asks Microsoft for User.Read, which its Graph profile call needs for another organisation\'s account', () => {
    assert.equal(createIdpBody(def('microsoft'), { clientId: 'id', clientSecret: 's' }).config.defaultScope, 'openid profile email User.Read');
  });

  it('lets the operator switch the chooser off on the create form', () => {
    const body = createIdpBody(def('google'), { clientId: 'id', clientSecret: 's', accountChooserField: '1' });
    assert.equal(body.config.prompt, undefined);
  });
});

describe('a provider the portal updates', () => {
  const stored = {
    alias: 'google',
    providerId: 'google',
    enabled: true,
    trustEmail: true,
    firstBrokerLoginFlowAlias: 'first broker login',
    config: { clientId: 'old-id', clientSecret: MASK, defaultScope: 'openid profile email', syncMode: 'IMPORT', issuer: 'https://accounts.google.com' },
  };

  it('keeps every value it was not asked to change, and the masked secret Keycloak resolves to the stored one', () => {
    const body = updateIdpBody(stored, def('google'), { clientId: 'new-id', clientSecret: '' });
    assert.deepEqual(body, { ...stored, config: { ...stored.config, clientId: 'new-id' } });
  });

  it('adds User.Read to a Microsoft provider saved without it, and never twice', () => {
    const old = { alias: 'microsoft', providerId: 'microsoft', config: { clientId: 'm', clientSecret: MASK, defaultScope: 'openid profile email' } };
    assert.equal(updateIdpBody(old, def('microsoft'), { clientId: 'm' }).config.defaultScope, 'openid profile email User.Read');
    const fixed = { ...old, config: { ...old.config, defaultScope: 'openid profile email user.read' } };
    assert.equal(updateIdpBody(fixed, def('microsoft'), { clientId: 'm' }).config.defaultScope, 'openid profile email user.read');
  });

  it('turns the chooser on for a provider that predates it', () => {
    const body = updateIdpBody(stored, def('google'), { clientId: 'old-id', accountChooserField: '1', accountChooser: 'on' });
    assert.equal(body.config.prompt, 'select_account');
    assert.equal(body.config.clientSecret, MASK, 'the secret is not touched');
    assert.equal(body.config.syncMode, 'IMPORT');
  });

  it('turns it off again, but never removes a different prompt an operator set in Keycloak', () => {
    const on = { ...stored, config: { ...stored.config, prompt: 'select_account' } };
    assert.equal(updateIdpBody(on, def('google'), { clientId: 'x', accountChooserField: '1' }).config.prompt, undefined);
    const login = { ...stored, config: { ...stored.config, prompt: 'login' } };
    assert.equal(updateIdpBody(login, def('google'), { clientId: 'x', accountChooserField: '1' }).config.prompt, 'login');
  });

  it('a form without the control leaves the prompt alone', () => {
    const on = { ...stored, config: { ...stored.config, prompt: 'select_account' } };
    assert.equal(updateIdpBody(on, def('google'), { clientId: 'x' }).config.prompt, 'select_account');
  });

  it('sends a new secret only when one was typed', () => {
    assert.equal(updateIdpBody(stored, def('google'), { clientId: 'x', clientSecret: 'fresh' }).config.clientSecret, 'fresh');
  });
});

describe('the page', () => {
  it('shows the chooser ticked when it is on, and offers it on the create form', () => {
    const html = identityProvidersPage({
      idps: [{ alias: 'google', enabled: true, config: { clientId: 'g', prompt: 'select_account' } }, { alias: 'microsoft', enabled: true, config: { clientId: 'm' } }],
      flash: '',
      redirectBase: 'https://auth.example.test/realms/saas-stack/broker',
    });
    assert.match(html, /data-testid="idp-google-account-chooser" name="accountChooser" value="on" checked/);
    assert.match(html, /data-testid="idp-microsoft-account-chooser" name="accountChooser" value="on" style/);
    assert.match(html, /data-testid="idp-google-prompt">Prompt: <code>select_account<\/code>/);
    assert.match(html, /data-testid="idp-microsoft-prompt">Prompt: <code>none<\/code>/);
    // Facebook and GitHub are not configured: their create forms carry no chooser.
    assert.doesNotMatch(html, /idp-facebook-account-chooser|idp-github-account-chooser/);
  });
});

describe('the routes', () => {
  function harness(stored) {
    const routes = new Map();
    const calls = [];
    const app = {
      get: (path, _guard, handler) => routes.set(`GET ${path}`, handler),
      post: (path, _guard, handler) => routes.set(`POST ${path}`, handler),
    };
    const keycloakIdpApi = async (method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'GET') return stored ? { ok: true, status: 200, data: stored } : { ok: false, status: 404, data: null };
      return { ok: true, status: method === 'POST' ? 201 : 204, data: null };
    };
    registerIdentityProviderRoutes(app, {
      keycloakIdpApi,
      requireSuperAdmin: () => {},
      layout: (_t, content) => content,
      renderFlash: () => '',
      redirectBase: 'https://auth.example.test/realms/saas-stack/broker',
    });
    async function post(alias, body) {
      const req = { params: { alias }, body, session: {} };
      let redirected;
      await routes.get('POST /settings/identity-providers/:alias')(req, { redirect: (to) => (redirected = to) });
      return { redirected, flash: req.session.flash, calls };
    }
    return { post, calls };
  }

  it('creates Google with the chooser on', async () => {
    const { post, calls } = harness(null);
    const out = await post('google', { action: 'create', clientId: 'id', clientSecret: 'secret', accountChooserField: '1', accountChooser: 'on' });
    assert.equal(out.redirected, '/settings/identity-providers');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].body.config.prompt, 'select_account');
  });

  it('has a new account confirm its address by mail at Microsoft, where any organisation can enter any address', async () => {
    const { post, calls } = harness(null);
    for (const alias of ['microsoft', 'google']) await post(alias, { action: 'create', clientId: 'id', clientSecret: 'secret' });
    assert.deepEqual(calls.map((c) => c.body.trustEmail), [false, true]);
  });

  it('an update is read-modify-write, and an enable keeps the prompt', async () => {
    const stored = { alias: 'microsoft', providerId: 'microsoft', enabled: false, config: { clientId: 'm', clientSecret: MASK, prompt: 'select_account' } };
    const { post, calls } = harness(stored);
    await post('microsoft', { action: 'enable' });
    assert.deepEqual(calls.map((c) => c.method), ['GET', 'PUT']);
    assert.deepEqual(calls[1].body, { ...stored, enabled: true });
    await post('microsoft', { action: 'update', clientId: 'm2', clientSecret: '', accountChooserField: '1', accountChooser: 'on' });
    assert.deepEqual(calls[3].body.config, { clientId: 'm2', clientSecret: MASK, prompt: 'select_account' });
  });

  it('refuses a provider it does not know, without calling Keycloak', async () => {
    const { post, calls } = harness(null);
    const out = await post('myspace', { action: 'create', clientId: 'x', clientSecret: 'y' });
    assert.match(out.flash.message, /Unknown identity provider/);
    assert.equal(calls.length, 0);
  });
});
