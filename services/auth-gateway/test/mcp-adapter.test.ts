/**
 * What the Keycloak adapter writes when an app declares MCP
 * (docs/mcp.md, "How tokens get bound to your app"), against the stub's model of Keycloak
 * 26.7 as measured on the live container.
 *
 * Every step is CONVERGENT: an app registers on every boot, a second app
 * registers beside the first, a resource URL changes — and each time the realm
 * has to end up in the declared state without losing what another app put
 * there. What used to happen instead: an existing scope kept its old audience,
 * the second app's registration replaced the first one's allowed scopes, the
 * Trusted Hosts policy was deleted outright, and revoking one app re-locked
 * registration for all of them.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { McpConfig } from '@saas-stack/shared';
import { KeycloakAdapter, MCP_DCR_DEFAULT_TRUSTED_HOSTS } from '../src/adapters/keycloak/index.js';
import { KeycloakStub } from './keycloak-stub.js';
import { silentLogger } from './harness.js';

const DEFAULT_HOSTS = [
  'localhost', '127.0.0.1', 'claude.ai', 'claude.com', 'anthropic.com',
  'chatgpt.com', 'openai.com', 'persistent.oaistatic.com',
  'vscode.dev', 'insiders.vscode.dev', 'code.visualstudio.com',
  'zed.dev', 'cdn.zed.dev', 'opencode.ai',
];

function adapter(
  stub: KeycloakStub,
  mcpTrustedHosts: string[] = [],
  options: { mcpMaxClients?: number } = {},
): KeycloakAdapter {
  return new KeycloakAdapter(
    'http://keycloak.test', undefined, undefined, silentLogger, 'saas-stack', 'SaaS Stack',
    'svc', 'svc-secret', undefined, false,
    { fetch: stub.fetch, mcpTrustedHosts, ...options },
  );
}

const example: McpConfig = {
  resourceUrl: 'https://app.example.test/mcp',
  scopes: [
    { name: 'example:sites:read', displayName: { en: 'View your sites' } },
    { name: 'example:sites:write', displayName: { en: 'Create and change sites' } },
  ],
  dcr: { enabled: true, maxClients: 500, consentRequired: true },
};

const other: McpConfig = {
  resourceUrl: 'https://other.test/mcp',
  scopes: [{ name: 'other:things:read' }],
  dcr: { enabled: true, trustedHosts: ['agent.other.test'] },
};

function realmWithApps(...appIds: string[]): KeycloakStub {
  const stub = new KeycloakStub();
  for (const appId of appIds) stub.addClient(`${appId}-app`);
  return stub;
}

/** Keycloak's own anonymous defaults, as a fresh realm ships them. */
function withKeycloakDefaults(stub: KeycloakStub): KeycloakStub {
  stub.addComponent({ name: 'Trusted Hosts', providerId: 'trusted-hosts', subType: 'anonymous', config: {
    'host-sending-registration-request-must-match': ['true'], 'client-uris-must-match': ['true'],
  } });
  stub.addComponent({ name: 'Max Clients Limit', providerId: 'max-clients', subType: 'anonymous', config: { 'max-clients': ['200'] } });
  stub.addComponent({ name: 'Allowed Client Scopes', providerId: 'allowed-client-templates', subType: 'anonymous', config: { 'allow-default-scopes': ['true'] } });
  stub.addComponent({ name: 'Full Scope Disabled', providerId: 'scope', subType: 'anonymous', config: {} });
  return stub;
}

function mappersOf(stub: KeycloakStub, scope: string) {
  const found = stub.scopeNamed(scope);
  assert.ok(found, `scope ${scope} exists`);
  return Object.fromEntries(found.protocolMappers.map((m) => [m.name, m]));
}

describe('configureMcp: the scopes', () => {
  it('creates each scope with its audience, email and email_verified mappers', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', example);

    for (const scope of example.scopes) {
      const s = stub.scopeNamed(scope.name)!;
      assert.equal(s.attributes['include.in.token.scope'], 'true');
      assert.equal(s.attributes['display.on.consent.screen'], 'true');
      assert.equal(s.attributes['consent.screen.text'], scope.displayName!.en);
      const m = mappersOf(stub, scope.name);
      assert.deepEqual(Object.keys(m).sort(), ['mcp-audience', 'mcp-email', 'mcp-email-verified']);
      assert.equal(m['mcp-audience'].protocolMapper, 'oidc-audience-mapper');
      assert.equal(m['mcp-audience'].config['included.custom.audience'], example.resourceUrl);
      assert.equal(m['mcp-audience'].config['access.token.claim'], 'true');
      assert.equal(m['mcp-audience'].config['introspection.token.claim'], 'true');
      assert.equal(m['mcp-audience'].config['id.token.claim'], 'false');
      assert.equal(m['mcp-email'].protocolMapper, 'oidc-usermodel-property-mapper');
      assert.equal(m['mcp-email'].config['user.attribute'], 'email');
      assert.equal(m['mcp-email'].config['claim.name'], 'email');
      assert.equal(m['mcp-email'].config['access.token.claim'], 'true');
      assert.equal(m['mcp-email'].config['userinfo.token.claim'], 'true');
      assert.equal(m['mcp-email-verified'].protocolMapper, 'oidc-usermodel-property-mapper');
      assert.equal(m['mcp-email-verified'].config['user.attribute'], 'emailVerified');
      assert.equal(m['mcp-email-verified'].config['claim.name'], 'email_verified');
      assert.equal(m['mcp-email-verified'].config['jsonType.label'], 'boolean');
    }
  });

  it('makes each scope a REALM default-optional scope and keeps attaching it to the app\'s client', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', example);
    const ids = example.scopes.map((s) => stub.scopeNamed(s.name)!.id).sort();
    assert.deepEqual([...stub.defaultOptionalScopes].sort(), ids);
    assert.deepEqual([...(stub.clientOptionalScopes.get(stub.clients.get('example-app')!) ?? [])].sort(), ids);
  });

  it('converges an existing scope: the new resource URL, the missing mappers, the current attributes — and no duplicates', async () => {
    const stub = realmWithApps('example');
    const old = stub.addClientScope({
      name: 'example:sites:read',
      protocol: 'openid-connect',
      attributes: { 'include.in.token.scope': 'true', 'consent.screen.text': 'old text', 'gui.order': '3' },
      protocolMappers: [{
        name: 'mcp-audience', protocol: 'openid-connect', protocolMapper: 'oidc-audience-mapper',
        config: { 'included.custom.audience': 'http://old.test/mcp', 'access.token.claim': 'true', 'id.token.claim': 'false' },
      }],
    });

    const gw = adapter(stub);
    await gw.configureMcp('example', example);
    await gw.configureMcp('example', example);

    const s = stub.clientScopes.get(old.id)!;
    assert.equal(s.attributes['consent.screen.text'], 'View your sites');
    assert.equal(s.attributes['gui.order'], '3', 'an attribute the stack does not own is kept');
    const m = mappersOf(stub, 'example:sites:read');
    assert.equal(m['mcp-audience'].config['included.custom.audience'], example.resourceUrl);
    assert.equal(s.protocolMappers.length, 3);
    assert.equal(stub.defaultOptionalScopes.size, 2, 'the repeat PUT (409) is not an error and adds nothing');
  });
});

describe("configureMcp: a scope's consent text in the reader's language", () => {
  // A scope whose displayName names more than `en` gets one realm text per
  // locale under its own key, and its consent text names that key: Keycloak
  // resolves `${key}` in the reader's locale, so the consent page is in one
  // language. Until 2026-11-04 only `en` was written, and a German reader
  // saw Keycloak's entries in German beside the app's in English.
  const READ_KEY = 'stack-scope.example.sites.read';
  const WRITE_KEY = 'stack-scope.example.sites.write';
  const translated = (extra: Record<string, Record<string, string>> = {}): McpConfig => ({
    ...example,
    scopes: [
      { name: 'example:sites:read', displayName: { en: 'View your sites', de: 'Deine Seiten ansehen', ...extra.read } },
      { name: 'example:sites:write', displayName: { en: 'Create and change sites', de: 'Seiten anlegen und ändern', ...extra.write } },
    ],
  });
  const textsOf = (stub: KeycloakStub, locale: string) => Object.fromEntries(stub.localization.get(locale) ?? []);
  const localizationWrites = (stub: KeycloakStub) =>
    stub.calls.filter((c) => ['PUT', 'DELETE', 'POST', 'PATCH'].includes(c.method) && /\/localization(\/|$)/.test(c.path));

  it('writes one realm text per declared locale and names its key in the consent text', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', translated());

    assert.deepEqual(textsOf(stub, 'en'), { [READ_KEY]: 'View your sites', [WRITE_KEY]: 'Create and change sites' });
    assert.deepEqual(textsOf(stub, 'de'), { [READ_KEY]: 'Deine Seiten ansehen', [WRITE_KEY]: 'Seiten anlegen und ändern' });
    const read = stub.scopeNamed('example:sites:read')!;
    assert.equal(read.attributes['consent.screen.text'], `\${${READ_KEY}}`);
    assert.equal(read.description, 'View your sites', 'the description stays the English text');
    assert.equal(stub.scopeNamed('example:sites:write')!.attributes['consent.screen.text'], `\${${WRITE_KEY}}`);
    for (const call of localizationWrites(stub)) assert.match(call.contentType ?? '', /^text\/plain;\s*charset=utf-8$/i);
  });

  it('writes the texts BEFORE the scope names their key, so no reader ever meets a bare key', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', translated());
    const firstText = stub.calls.findIndex((c) => c.method === 'PUT' && c.path.endsWith(`/${READ_KEY}`));
    const scopeCreated = stub.calls.findIndex((c) => c.method === 'POST' && /\/client-scopes$/.test(c.path) && (c.body as { name: string }).name === 'example:sites:read');
    assert.ok(firstText !== -1 && firstText < scopeCreated, 'texts first, then the scope');
  });

  it('writes nothing to the localization on a boot that changes nothing', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', translated());
    stub.calls.length = 0;
    await adapter(stub).configureMcp('example', translated());
    assert.deepEqual(localizationWrites(stub), []);
  });

  it('rewrites a changed text, and only that one', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', translated());
    stub.calls.length = 0;
    await adapter(stub).configureMcp('example', translated({ read: { de: 'Deine Seiten sehen' } }));

    assert.equal(textsOf(stub, 'de')[READ_KEY], 'Deine Seiten sehen');
    assert.deepEqual(
      localizationWrites(stub).map((c) => `${c.method} ${c.path}`),
      [`PUT /admin/realms/saas-stack/localization/de/${READ_KEY}`],
    );
  });

  it("deletes the text of a locale the app no longer declares, and never anyone else's key", async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', translated({ read: { fr: 'Voir vos sites' } }));
    assert.equal(textsOf(stub, 'fr')[READ_KEY], 'Voir vos sites');
    // Beside it: an operator's own text and another app's scope text in the same locale.
    stub.localization.get('fr')!.set('operatorGreeting', 'Bonjour');
    stub.localization.get('fr')!.set('stack-scope.other.things.read', 'Voir les choses');
    stub.calls.length = 0;

    await adapter(stub).configureMcp('example', translated());

    assert.deepEqual(textsOf(stub, 'fr'), { operatorGreeting: 'Bonjour', 'stack-scope.other.things.read': 'Voir les choses' });
    assert.deepEqual(
      localizationWrites(stub).map((c) => `${c.method} ${c.path}`),
      [`DELETE /admin/realms/saas-stack/localization/fr/${READ_KEY}`],
    );
    assert.equal(textsOf(stub, 'de')[READ_KEY], 'Deine Seiten ansehen', 'a locale still declared keeps its text');
  });

  it('keeps an English-only scope exactly as before: plain text, no localization call at all', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', example);
    assert.equal(stub.scopeNamed('example:sites:read')!.attributes['consent.screen.text'], 'View your sites');
    assert.equal(stub.scopeNamed('example:sites:read')!.description, 'View your sites');
    assert.deepEqual(stub.calls.filter((c) => /\/localization(\/|$)/.test(c.path)), []);
    assert.equal(stub.localization.size, 0);
  });

  it('a scope that goes back to English only gets its plain text back and drops its own texts', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', translated());
    stub.localization.get('de')!.set('stack-scope.other.things.read', 'Dinge ansehen');
    await adapter(stub).configureMcp('example', example);

    assert.equal(stub.scopeNamed('example:sites:read')!.attributes['consent.screen.text'], 'View your sites');
    assert.equal(stub.scopeNamed('example:sites:write')!.attributes['consent.screen.text'], 'Create and change sites');
    assert.deepEqual(textsOf(stub, 'de'), { 'stack-scope.other.things.read': 'Dinge ansehen' });
    assert.deepEqual(textsOf(stub, 'en'), {});
  });

  it('writes an English text from the scope name when the app declared no `en`, so an undeclared locale falls back to it', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', { ...example, scopes: [{ name: 'example:sites:read', displayName: { de: 'Deine Seiten ansehen' } }] });
    assert.deepEqual(textsOf(stub, 'en'), { [READ_KEY]: 'example:sites:read' });
    assert.deepEqual(textsOf(stub, 'de'), { [READ_KEY]: 'Deine Seiten ansehen' });
    assert.equal(stub.scopeNamed('example:sites:read')!.description, 'example:sites:read', 'as before: the name stands in for a missing en');
  });

  it('skips a locale code that is no locale, and never puts it in a URL', async () => {
    const stub = realmWithApps('example');
    const warnings: string[] = [];
    const logger = { ...(silentLogger as object), warn: (_o: unknown, m: string) => warnings.push(m) } as unknown as typeof silentLogger;
    const gw = new KeycloakAdapter(
      'http://keycloak.test', undefined, undefined, logger, 'saas-stack', 'SaaS Stack',
      'svc', 'svc-secret', undefined, false, { fetch: stub.fetch },
    );
    await gw.configureMcp('example', {
      ...example,
      scopes: [{ name: 'example:sites:read', displayName: { en: 'View your sites', de: 'Ansehen', 'de_AT': 'x', '../de': 'x', EN: 'x', 'pt-BR': 'Ver' } }],
    });

    assert.deepEqual([...stub.localization.keys()].sort(), ['de', 'en', 'pt-BR']);
    for (const call of stub.calls) assert.ok(!/\.\.|de_AT|\/EN\//.test(call.path), call.path);
    assert.ok(warnings.some((m) => /locale/i.test(m)));
  });

  it('a scope with only invalid locales besides `en` stays plain text', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', {
      ...example,
      scopes: [{ name: 'example:sites:read', displayName: { en: 'View your sites', 'x/y': 'nope' } }],
    });
    assert.equal(stub.scopeNamed('example:sites:read')!.attributes['consent.screen.text'], 'View your sites');
    assert.deepEqual(stub.calls.filter((c) => /\/localization(\/|$)/.test(c.path)), []);
  });

  it("escapes what Keycloak's message format would eat: an apostrophe and braces come out as written", async () => {
    // `${key}` is resolved through java.text.MessageFormat
    // (AdvancedMessageFormatterMethod): a lone ' would vanish and a { would
    // break the page.
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', translated({ read: { fr: "Voir l'ensemble de vos {sites}" } }));
    assert.equal(textsOf(stub, 'fr')[READ_KEY], "Voir l''ensemble de vos '{'sites'}'");
  });

  it('leaves a scope whose name cannot be a text key in plain English', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', {
      ...example,
      scopes: [{ name: 'example sites/read', displayName: { en: 'View your sites', de: 'Deine Seiten ansehen' } }],
    });
    assert.equal(stub.scopeNamed('example sites/read')!.attributes['consent.screen.text'], 'View your sites');
    assert.deepEqual(stub.calls.filter((c) => /\/localization(\/|$)/.test(c.path)), []);
  });

  it("revokeMcp removes the app's own texts and nobody else's", async () => {
    const stub = withKeycloakDefaults(realmWithApps('example', 'other'));
    const gw = adapter(stub);
    await gw.configureMcp('example', translated());
    await gw.configureMcp('other', { ...other, scopes: [{ name: 'other:things:read', displayName: { en: 'View things', de: 'Dinge ansehen' } }] });
    stub.localization.get('de')!.set('operatorGreeting', 'Hallo');

    await gw.revokeMcp('example', translated());

    assert.deepEqual(textsOf(stub, 'de'), { 'stack-scope.other.things.read': 'Dinge ansehen', operatorGreeting: 'Hallo' });
    assert.deepEqual(textsOf(stub, 'en'), { 'stack-scope.other.things.read': 'View things' });
  });

  it('revokeMcp still cuts access when removing the texts fails', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', translated());
    stub.failWhen.push({ method: 'GET', path: /\/localization$/, status: 500 });
    await adapter(stub).revokeMcp('example', translated());
    assert.equal(stub.scopeNamed('example:sites:read'), undefined);
  });
});

describe('configureMcp: the registration policies', () => {
  it('narrows Trusted Hosts instead of deleting it', async () => {
    const stub = withKeycloakDefaults(realmWithApps('example'));
    const before = stub.anonymousPolicy('trusted-hosts')!;
    await adapter(stub, ['agents.operator.test']).configureMcp('example', example);
    const trusted = stub.anonymousPolicy('trusted-hosts');
    assert.ok(trusted, 'still there');
    assert.equal(trusted.id, before.id, 'the same component, updated in place');
    assert.equal(trusted.parentId, 'realm-uuid');
    assert.deepEqual(trusted.config['host-sending-registration-request-must-match'], ['false']);
    assert.deepEqual(trusted.config['client-uris-must-match'], ['true']);
    assert.deepEqual([...trusted.config['trusted-hosts']].sort(), [...DEFAULT_HOSTS, 'agents.operator.test'].sort());
    assert.equal(stub.callsTo('DELETE', /\/components\//).length, 0);
  });

  it('creates a narrowed Trusted Hosts where an earlier version deleted it', async () => {
    const stub = realmWithApps('example');
    await adapter(stub).configureMcp('example', example);
    const trusted = stub.anonymousPolicy('trusted-hosts')!;
    assert.deepEqual(trusted.config['host-sending-registration-request-must-match'], ['false']);
    assert.deepEqual([...trusted.config['trusted-hosts']].sort(), [...DEFAULT_HOSTS].sort());
  });

  it('a second app adds to the allowed scopes and trusted hosts, and takes nothing away', async () => {
    const stub = withKeycloakDefaults(realmWithApps('example', 'other'));
    const gw = adapter(stub);
    await gw.configureMcp('example', example);
    stub.anonymousPolicy('trusted-hosts')!.config['trusted-hosts'].push('hand-added.test');
    await gw.configureMcp('other', other);

    const allowed = stub.anonymousPolicy('allowed-client-templates')!.config;
    assert.deepEqual([...allowed['allowed-client-scopes']].sort(), [
      'email', 'example:sites:read', 'example:sites:write', 'offline_access', 'openid', 'other:things:read', 'profile',
    ]);
    assert.deepEqual(allowed['allow-default-scopes'], ['true']);
    const hosts = stub.anonymousPolicy('trusted-hosts')!.config['trusted-hosts'];
    assert.ok(hosts.includes('hand-added.test'), 'an operator\'s own entry survives');
    assert.ok(hosts.includes('agent.other.test'), 'the app\'s declared host is added');
    assert.equal(new Set(hosts).size, hosts.length, 'no duplicates');
  });

  it("bounds registrations at the operator's cap and forces consent", async () => {
    const stub = withKeycloakDefaults(realmWithApps('example'));
    await adapter(stub).configureMcp('example', example);
    assert.deepEqual(
      stub.anonymousPolicy('max-clients')!.config['max-clients'],
      ['5000'],
      'MCP_DCR_MAX_CLIENTS defaults to 5000, above the 500 the app declared',
    );
    assert.ok(stub.anonymousPolicy('consent-required'));
  });

  it('enforces PKCE on anonymously registered clients, merged by name beside other policies', async () => {
    const stub = realmWithApps('example');
    stub.clientProfiles = [{ name: 'operator-profile', executors: [] }];
    stub.clientPolicies = [{ name: 'operator-policy', enabled: true, conditions: [], profiles: ['operator-profile'] }];
    const gw = adapter(stub);
    await gw.configureMcp('example', example);
    await gw.configureMcp('example', example);

    assert.deepEqual(stub.clientProfiles.map((p) => p.name), ['operator-profile', 'mcp-dcr-pkce']);
    const profile = stub.clientProfiles[1] as { executors: Array<{ executor: string; configuration: Record<string, unknown> }> };
    assert.deepEqual(profile.executors, [{ executor: 'pkce-enforcer', configuration: { 'auto-configure': true } }]);

    assert.deepEqual(stub.clientPolicies.map((p) => p.name), ['operator-policy', 'mcp-dcr-pkce']);
    const policy = stub.clientPolicies[1] as Record<string, unknown>;
    assert.equal(policy.enabled, true);
    assert.deepEqual(policy.conditions, [
      { condition: 'client-updater-context', configuration: { 'update-client-source': ['ByAnonymous'] } },
    ]);
    assert.deepEqual(policy.profiles, ['mcp-dcr-pkce']);
  });
});

describe('revokeMcp', () => {
  it('withdraws only its own app while another app still registers clients', async () => {
    const stub = withKeycloakDefaults(realmWithApps('example', 'other'));
    const gw = adapter(stub);
    await gw.configureMcp('example', example);
    await gw.configureMcp('other', other);

    await gw.revokeMcp('example', example);

    assert.equal(stub.scopeNamed('example:sites:read'), undefined, 'its scopes are gone');
    assert.ok(stub.scopeNamed('other:things:read'), 'the other app\'s are not');
    const allowed = stub.anonymousPolicy('allowed-client-templates')!.config['allowed-client-scopes'];
    assert.deepEqual([...allowed].sort(), ['email', 'offline_access', 'openid', 'other:things:read', 'profile']);
    const trusted = stub.anonymousPolicy('trusted-hosts')!.config;
    assert.deepEqual(trusted['host-sending-registration-request-must-match'], ['false'], 'registration stays open for the other app');
    assert.ok(trusted['trusted-hosts'].length > 0);
  });

  it('locks registration again when the last app withdraws', async () => {
    const stub = withKeycloakDefaults(realmWithApps('example', 'other'));
    const gw = adapter(stub);
    await gw.configureMcp('example', example);
    await gw.configureMcp('other', other);
    await gw.revokeMcp('example', example);
    await gw.revokeMcp('other', other);

    const trusted = stub.components.filter((c) => c.subType === 'anonymous' && c.providerId === 'trusted-hosts');
    assert.equal(trusted.length, 1);
    assert.deepEqual(trusted[0].config['host-sending-registration-request-must-match'], ['true']);
    assert.deepEqual(trusted[0].config['client-uris-must-match'], ['true']);
    assert.deepEqual(trusted[0].config['trusted-hosts'], []);
    assert.deepEqual(
      [...stub.anonymousPolicy('allowed-client-templates')!.config['allowed-client-scopes']].sort(),
      ['email', 'offline_access', 'openid', 'profile'],
    );
    assert.equal(stub.defaultOptionalScopes.size, 0);
  });
});

describe("the client cap is the operator's", () => {
  // The Max Clients policy is realm-wide and counts every client in the realm,
  // so an app that declared a small number used to starve every other app on
  // the stack of registrations. The operator sets the floor; an app may only
  // raise it.
  const withCap = (maxClients?: number): McpConfig => ({
    ...example,
    dcr: { enabled: true, consentRequired: true, ...(maxClients === undefined ? {} : { maxClients }) },
  });

  async function capAfter(operator: number, declared?: number): Promise<string[]> {
    const stub = withKeycloakDefaults(realmWithApps('example'));
    await adapter(stub, [], { mcpMaxClients: operator }).configureMcp('example', withCap(declared));
    return stub.anonymousPolicy('max-clients')!.config['max-clients'];
  }

  it("an app that declares a lower cap does not lower the operator's", async () => {
    assert.deepEqual(await capAfter(1000, 500), ['1000']);
  });

  it('an app that declares a higher cap raises it', async () => {
    assert.deepEqual(await capAfter(1000, 8000), ['8000']);
  });

  it("an app that declares none gets the operator's", async () => {
    assert.deepEqual(await capAfter(1000), ['1000']);
  });

  it('a second app declaring less cannot take back what the first raised', async () => {
    // The policy is realm-wide: an app registering after another must not
    // starve it. Lowering the cap is the operator's act, in Keycloak.
    const stub = withKeycloakDefaults(realmWithApps('example', 'other'));
    const gw = adapter(stub, [], { mcpMaxClients: 2000 });
    await gw.configureMcp('example', withCap(3000));
    await gw.configureMcp('other', { ...other, dcr: { enabled: true, maxClients: 10 } });
    assert.deepEqual(stub.anonymousPolicy('max-clients')!.config['max-clients'], ['3000']);
  });

  describe('ensureMcpClientCap (at boot)', () => {
    it("raises a policy below the operator's cap, so raising MCP_DCR_MAX_CLIENTS needs no app to re-register", async () => {
      const stub = withKeycloakDefaults(realmWithApps('example'));
      const before = stub.anonymousPolicy('max-clients')!;
      await adapter(stub, [], { mcpMaxClients: 5000 }).ensureMcpClientCap();
      const after = stub.anonymousPolicy('max-clients')!;
      assert.equal(after.id, before.id, 'the same component, updated in place');
      assert.deepEqual(after.config['max-clients'], ['5000']);
    });

    it('never lowers a cap an app raised', async () => {
      const stub = withKeycloakDefaults(realmWithApps('example'));
      stub.anonymousPolicy('max-clients')!.config['max-clients'] = ['8000'];
      await adapter(stub, [], { mcpMaxClients: 5000 }).ensureMcpClientCap();
      assert.deepEqual(stub.anonymousPolicy('max-clients')!.config['max-clients'], ['8000']);
      assert.equal(stub.callsTo('PUT', /\/components\//).length, 0, 'nothing written');
    });

    it('creates no policy where the realm has none', async () => {
      const stub = realmWithApps('example');
      await adapter(stub, [], { mcpMaxClients: 5000 }).ensureMcpClientCap();
      assert.equal(stub.anonymousPolicy('max-clients'), undefined);
      assert.equal(stub.callsTo('POST', /\/components$/).length, 0);
    });
  });
});

describe('the hosts a registered client may name', () => {
  // What each vendor's client says about itself. From Keycloak 26.8.3 on, one
  // URI on a host that is not trusted fails the whole registration, and the
  // logo, the terms and the keys count too.
  it('every URI the known clients name is on a host trusted by default', async () => {
    const stub = withKeycloakDefaults(realmWithApps('example'));
    await adapter(stub).configureMcp('example', example);
    const trusted = stub.anonymousPolicy('trusted-hosts')!.config['trusted-hosts'];
    const trusts = (uri: string) => {
      const host = new URL(uri).hostname;
      return trusted.some((t) => (t.startsWith('*.') ? host === t.slice(2) || host.endsWith(t.slice(1)) : host === t));
    };
    const vendors: Record<string, string[]> = {
      Claude: ['https://claude.ai', 'https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', 'https://claude.ai/v1/mcp/jwks'],
      'Claude Code': ['https://claude.ai', 'http://localhost/callback', 'http://127.0.0.1/callback'],
      ChatGPT: [
        'https://chatgpt.com', 'https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/x1',
        'https://chatgpt.com/oauth/jwks.json', 'https://persistent.oaistatic.com/sonic/misc/openai-logo.png',
      ],
      Codex: ['https://chatgpt.com/codex', 'http://127.0.0.1/callback', 'https://persistent.oaistatic.com/sonic/misc/openai-logo.png'],
      'VS Code': [
        'https://code.visualstudio.com', 'https://vscode.dev/product', 'https://vscode.dev/redirect', 'https://insiders.vscode.dev/redirect',
        'http://127.0.0.1/', 'http://127.0.0.1:33418/', 'https://code.visualstudio.com/assets/branding/code-stable.png',
      ],
      Zed: ['https://zed.dev', 'https://cdn.zed.dev/images/logo-dark.png', 'http://127.0.0.1/callback'],
      OpenCode: ['https://opencode.ai', 'https://opencode.ai/web-app-manifest-512x512.png', 'http://127.0.0.1/callback'],
    };
    for (const [vendor, uris] of Object.entries(vendors)) {
      assert.deepEqual(uris.filter((uri) => !trusts(uri)), [], vendor);
    }
    for (const uri of ['https://evil.example/logo.png', 'https://other.oaistatic.com/x', 'https://example.visualstudio.com/x']) {
      assert.equal(trusts(uri), false, uri);
    }
    assert.deepEqual(MCP_DCR_DEFAULT_TRUSTED_HOSTS.filter((host) => host.includes('*')), [], 'exact hosts only');
  });

  describe('ensureMcpTrustedHosts (at boot)', () => {
    const hosts = (stub: KeycloakStub) => stub.anonymousPolicy('trusted-hosts')!;
    const written = (stub: KeycloakStub) => stub.calls.filter((c) => ['POST', 'PUT'].includes(c.method) && /\/components/.test(c.path)).length;
    const opened = (list: string[]) => {
      const stub = realmWithApps('example');
      stub.addComponent({ name: 'Trusted Hosts', providerId: 'trusted-hosts', subType: 'anonymous', config: {
        'trusted-hosts': list, 'host-sending-registration-request-must-match': ['false'], 'client-uris-must-match': ['true'],
      } });
      return stub;
    };

    it('brings the hosts of a new release and the operator\'s into a realm that takes registrations', async () => {
      const stub = opened(['localhost', 'claude.ai', 'agent.other.test']);
      const before = hosts(stub).id;
      await adapter(stub, ['mcp.partner.test']).ensureMcpTrustedHosts();
      assert.equal(hosts(stub).id, before, 'the same component, updated in place');
      assert.deepEqual([...hosts(stub).config['trusted-hosts']].sort(), [...DEFAULT_HOSTS, 'agent.other.test', 'mcp.partner.test'].sort());
      assert.deepEqual(hosts(stub).config['host-sending-registration-request-must-match'], ['false']);
      assert.deepEqual(hosts(stub).config['client-uris-must-match'], ['true']);
    });

    it('writes nothing when nothing is missing', async () => {
      const stub = opened([...DEFAULT_HOSTS, 'agent.other.test']);
      await adapter(stub).ensureMcpTrustedHosts();
      assert.equal(written(stub), 0);
    });

    it('opens nothing: a realm that takes no registrations stays as it is', async () => {
      // As Keycloak ships it, as revoking the last app leaves it, and without the policy.
      const shipped = withKeycloakDefaults(realmWithApps('example'));
      const revoked = withKeycloakDefaults(realmWithApps('example'));
      await adapter(revoked).configureMcp('example', example);
      await adapter(revoked).revokeMcp('example', example);
      const none = realmWithApps('example');
      for (const stub of [shipped, revoked, none]) {
        stub.calls.length = 0;
        const before = JSON.stringify(stub.components);
        await adapter(stub, ['mcp.partner.test']).ensureMcpTrustedHosts();
        assert.equal(written(stub), 0);
        assert.equal(JSON.stringify(stub.components), before);
      }
    });
  });
});

describe('an app\'s CLI client (mcp.cliClient)', () => {
  const withCli: McpConfig = { ...example, cliClient: { clientId: 'example-git', displayName: 'Example Git' } };

  function realm(): KeycloakStub {
    const stub = withKeycloakDefaults(realmWithApps('example'));
    for (const name of ['offline_access', 'profile', 'email', 'basic']) stub.addClientScope({ name });
    // What a real shared realm lists as default-optional besides this app's
    // scopes: Keycloak's own (address, phone) and ANOTHER app's MCP scope.
    for (const name of ['address', 'phone', 'other:things:read']) stub.defaultOptionalScopes.add(stub.addClientScope({ name }).id);
    return stub;
  }
  const defaultNames = (stub: KeycloakStub, clientId = 'example-git') =>
    [...(stub.clientDefaultScopes.get(stub.clients.get(clientId)!) ?? [])].map((id) => stub.clientScopes.get(id)!.name).sort();
  const cliState = (stub: KeycloakStub) => stub.clientState.get(stub.clients.get('example-git')!)!;
  const optionalNames = (stub: KeycloakStub) =>
    [...(stub.clientOptionalScopes.get(stub.clients.get('example-git')!) ?? [])].map((id) => stub.clientScopes.get(id)!.name).sort();
  const clientWrites = (stub: KeycloakStub) =>
    stub.calls.filter((c) => ['POST', 'PUT', 'DELETE'].includes(c.method) && /\/clients(\/|$)/.test(c.path) && !/-client-scopes/.test(c.path));

  it('creates a public client with PKCE, loopback redirects and consent', async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);

    const state = cliState(stub);
    assert.equal(state.publicClient, true);
    assert.equal(state.standardFlowEnabled, true);
    assert.equal(state.implicitFlowEnabled, false);
    assert.equal(state.directAccessGrantsEnabled, false);
    assert.equal(state.serviceAccountsEnabled, false);
    assert.equal(state.consentRequired, true);
    assert.equal(state.name, 'Example Git');
    assert.deepEqual(state.redirectUris, ['http://127.0.0.1/*', 'http://localhost/*']);
    const attributes = state.attributes as Record<string, string>;
    assert.equal(attributes['pkce.code.challenge.method'], 'S256');
    assert.equal(attributes['oauth2.device.authorization.grant.enabled'], 'false');
    assert.equal(state.fullScopeAllowed, false);
    assert.deepEqual(optionalNames(stub), ['example:sites:read', 'example:sites:write', 'offline_access']);
    assert.deepEqual(defaultNames(stub), ['basic']);
  });

  it('has the device flow only while the app declares it, on an existing client too', async () => {
    const stub = realm();
    const flow = () => {
      const attributes = cliState(stub).attributes as Record<string, string>;
      return [attributes['oauth2.device.authorization.grant.enabled'], attributes['oauth2.device.code.lifespan']];
    };
    const withDevice = { ...withCli, cliClient: { ...withCli.cliClient!, deviceFlow: true } };
    await adapter(stub).configureMcp('example', withDevice);
    assert.deepEqual(flow(), ['true', '600']);

    const writes = clientWrites(stub).length;
    await adapter(stub).configureMcp('example', withDevice);
    assert.equal(clientWrites(stub).length, writes, 'a registration that changes nothing writes nothing');

    await adapter(stub).configureMcp('example', withCli);
    assert.equal(flow()[0], 'false');
  });

  it("does not inherit the realm's default-optional scopes (another app's audience, address, phone)", async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    const held = optionalNames(stub);
    for (const foreign of ['other:things:read', 'address', 'phone']) assert.ok(!held.includes(foreign), `${foreign} must not be attached`);
  });

  it('strips scopes an existing client should not hold, on this client only', async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    const id = stub.clients.get('example-git')!;
    const idOf = (name: string) => stub.scopeNamed(name)!.id;
    stub.clientOptionalScopes.get(id)!.add(idOf('other:things:read'));
    stub.clientDefaultScopes.get(id)!.add(idOf('address'));
    const appId = stub.clients.get('example-app')!;
    stub.clientOptionalScopes.set(appId, new Set([idOf('other:things:read')]));

    await adapter(stub).configureMcp('example', withCli);

    assert.deepEqual(optionalNames(stub), ['example:sites:read', 'example:sites:write', 'offline_access']);
    assert.deepEqual(defaultNames(stub), ['basic']);
    assert.ok(stub.clientOptionalScopes.get(appId)!.has(idOf('other:things:read')), 'another client is not touched');
    for (const c of stub.callsTo('DELETE', /-client-scopes\//)) assert.ok(c.path.includes(id), 'deletes only on the CLI client');
  });

  it("takes profile and email off an existing client: its consent screen lists offline access and the app's scopes only", async () => {
    // Until 2026-11-04 the defaults were basic, profile and email; Keycloak
    // listed the latter two on the consent page in its own language. The
    // app's MCP scopes carry the email mappers themselves.
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    const id = stub.clients.get('example-git')!;
    for (const name of ['profile', 'email']) stub.clientDefaultScopes.get(id)!.add(stub.scopeNamed(name)!.id);

    await adapter(stub).configureMcp('example', withCli);

    assert.deepEqual(defaultNames(stub), ['basic']);
    assert.equal(stub.clients.get('example-git'), id, 'the same client, converged in place');
    const removed = stub.callsTo('DELETE', /\/default-client-scopes\//).map((c) => c.path.split('/').pop());
    assert.deepEqual(removed.sort(), [stub.scopeNamed('email')!.id, stub.scopeNamed('profile')!.id].sort());
  });

  it('warns about a scope the realm does not have instead of skipping it quietly', async () => {
    const stub = realm();
    stub.clientScopes.delete(stub.scopeNamed('offline_access')!.id);
    const warnings: string[] = [];
    const logger = { ...(silentLogger as object), warn: (_o: unknown, m: string) => warnings.push(m) } as unknown as typeof silentLogger;
    const gw = new KeycloakAdapter(
      'http://keycloak.test', undefined, undefined, logger, 'saas-stack', 'SaaS Stack',
      'svc', 'svc-secret', undefined, false, { fetch: stub.fetch },
    );
    await gw.configureMcp('example', withCli);
    assert.ok(warnings.some((m) => /no such client scope/.test(m)));
  });

  it('writes nothing to the client when it is already as declared', async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    stub.calls.length = 0;
    await adapter(stub).configureMcp('example', withCli);
    assert.deepEqual(clientWrites(stub), [], 'no client write on a converged boot');
    const cliId = stub.clients.get('example-git')!;
    assert.equal(
      stub.callsTo('PUT', /-client-scopes\//).filter((c) => c.path.includes(cliId)).length,
      0,
      'no scope write on the CLI client either',
    );
  });

  it('brings a drifted client in line, in place (same internal id, no delete)', async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    const id = stub.clients.get('example-git')!;
    stub.clientState.set(id, { ...cliState(stub), redirectUris: ['http://evil.test/*'], directAccessGrantsEnabled: true, consentRequired: false, name: 'Old' });

    await adapter(stub).configureMcp('example', { ...withCli, cliClient: { clientId: 'example-git', displayName: 'Example Git 2' } });

    assert.equal(stub.clients.get('example-git'), id, 'never recreated');
    assert.equal(stub.callsTo('DELETE', /\/clients\//).length, 0);
    const state = cliState(stub);
    assert.deepEqual(state.redirectUris, ['http://127.0.0.1/*', 'http://localhost/*']);
    assert.equal(state.directAccessGrantsEnabled, false);
    assert.equal(state.consentRequired, true);
    assert.equal(state.name, 'Example Git 2');
  });

  it('adds a new MCP scope to the existing client', async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    await adapter(stub).configureMcp('example', {
      ...withCli,
      scopes: [...withCli.scopes, { name: 'example:git' }],
    });
    assert.ok(optionalNames(stub).includes('example:git'));
  });

  it('DISABLES (never deletes) the client when a registration drops cliClient, and re-enables it when it returns', async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    const id = stub.clients.get('example-git')!;
    stub.addClient('someone-elses-cli');
    await adapter(stub).configureMcp('example', example);
    assert.equal(stub.clients.get('example-git'), id, 'still there, same internal id');
    assert.equal(stub.callsTo('DELETE', /\/clients\//).length, 0);
    assert.equal(cliState(stub).enabled, false);
    assert.equal(stub.clientState.get(stub.clients.get('someone-elses-cli')!)?.enabled, undefined, 'a client it did not make is untouched');
    assert.equal(stub.clients.has('example-app'), true);

    await adapter(stub).configureMcp('example', withCli);
    assert.equal(stub.clients.get('example-git'), id);
    assert.equal(cliState(stub).enabled, true);
  });

  it("never touches another app's MARKED CLI client", async () => {
    const stub = realm();
    stub.addClient('other-app');
    await adapter(stub).configureMcp('other', { ...other, cliClient: { clientId: 'other-git', displayName: 'Other Git' } });
    const otherId = stub.clients.get('other-git')!;
    await adapter(stub).configureMcp('example', withCli);
    await adapter(stub).configureMcp('example', { ...withCli, cliClient: { clientId: 'example-git2', displayName: 'x' } }); // rename cleanup
    await adapter(stub).configureMcp('example', example); // omission
    assert.equal(stub.clients.get('other-git'), otherId);
    assert.equal(stub.clientState.get(otherId)!.enabled, true);
  });

  it('registers an app that declares no CLI client even when the CLI-client lookup fails', async () => {
    const stub = realm();
    stub.failWhen.push({ method: 'GET', path: /clients\?q=/, status: 500 });
    await adapter(stub).configureMcp('example', example);
    assert.ok(stub.scopeNamed('example:sites:read'));
  });

  it('refuses a bad or reserved client id BEFORE writing any scope or policy', async () => {
    const stub = realm();
    const before = stub.clientScopes.size;
    await assert.rejects(adapter(stub).configureMcp('example', { ...example, cliClient: { clientId: 'example-app', displayName: 'x' } }), /reserved/);
    assert.equal(stub.clientScopes.size, before, 'no scope was written');
    assert.equal(stub.calls.filter((c) => c.method !== 'GET').length, 0, 'nothing was written at all');
  });

  /** An adapter whose FIRST lookup of the CLI client misses it, as in a race. */
  function racingAdapter(stub: KeycloakStub): KeycloakAdapter {
    let hidden = true;
    const racing: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (hidden && (init?.method ?? 'GET') === 'GET' && /clients\?clientId=example-git/.test(url)) {
        hidden = false;
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return stub.fetch(input, init);
    };
    return new KeycloakAdapter(
      'http://keycloak.test', undefined, undefined, silentLogger, 'saas-stack', 'SaaS Stack',
      'svc', 'svc-secret', undefined, false, { fetch: racing },
    );
  }

  it("adopts a client that a racing registration just created, if it carries this app's marker", async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    const id = stub.clients.get('example-git')!;
    await racingAdapter(stub).configureMcp('example', withCli);
    assert.equal(stub.clients.get('example-git'), id);
  });

  it("on a racing 409 refuses a client that is not this app's", async () => {
    const stub = realm();
    stub.addClient('example-git');
    await assert.rejects(racingAdapter(stub).configureMcp('example', withCli), /not made for example/);
  });

  it("gateway start-up leaves a CLI client's redirect URIs alone but registers the gate URL on the app client", async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    await adapter(stub).ensureConsentRedirectUri('saas-stack', 'https://gw.test/api/v1/_consent/return');
    assert.deepEqual(cliState(stub).redirectUris, ['http://127.0.0.1/*', 'http://localhost/*']);
    assert.ok((stub.clientState.get(stub.clients.get('example-app')!)?.redirectUris as string[] | undefined)?.includes('https://gw.test/api/v1/_consent/return'));
  });

  it('registers the gate URL on one named client when a sign-in needs it there, and on no other', async () => {
    // The admin portal writes its own client when IT starts; on a first
    // installation that is after the gateway's start-up pass.
    const stub = realm();
    stub.addClient('other-app');
    await adapter(stub).configureMcp('example', withCli);
    const uris = (clientId: string) =>
      (stub.clientState.get(stub.clients.get(clientId)!)?.redirectUris as string[] | undefined) ?? [];
    const gate = 'https://gw.test/api/v1/_gate/return';
    assert.equal(await adapter(stub).ensureConsentRedirectUriOn('saas-stack', 'example-app', gate), true);
    assert.ok(uris('example-app').includes(gate));
    assert.ok(!uris('other-app').includes(gate));
    assert.deepEqual(cliState(stub).redirectUris, ['http://127.0.0.1/*', 'http://localhost/*']);
    assert.equal(await adapter(stub).ensureConsentRedirectUriOn('saas-stack', 'example-git', gate), true, 'a CLI client needs none');
    assert.deepEqual(cliState(stub).redirectUris, ['http://127.0.0.1/*', 'http://localhost/*']);
    assert.equal(await adapter(stub).ensureConsentRedirectUriOn('saas-stack', 'nobody-app', gate), false, 'no such client');
  });

  it('revokeMcp still cuts access (scopes gone) when deleting the CLI client fails', async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    stub.failWhen.push({ method: 'DELETE', path: /\/clients\/[^/]+$/, status: 500 });
    await adapter(stub).revokeMcp('example', withCli);
    assert.equal(stub.scopeNamed('example:sites:read'), undefined);
  });

  it('removes the old client when the declared id changes', async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    await adapter(stub).configureMcp('example', { ...withCli, cliClient: { clientId: 'example-git2', displayName: 'x' } });
    assert.equal(stub.clients.has('example-git'), false);
    assert.equal(stub.clients.has('example-git2'), true);
  });

  it('revokeMcp deletes the CLI client with the declaration', async () => {
    const stub = realm();
    await adapter(stub).configureMcp('example', withCli);
    await adapter(stub).revokeMcp('example', withCli);
    assert.equal(stub.clients.has('example-git'), false);
  });

  it('revokeMcp of another app leaves this app\'s CLI client alone', async () => {
    const stub = realm();
    stub.addClient('other-app');
    await adapter(stub).configureMcp('example', withCli);
    await adapter(stub).configureMcp('other', other);
    await adapter(stub).revokeMcp('other', other);
    assert.equal(stub.clients.has('example-git'), true);
  });

  for (const clientId of ['example-app', 'other-app', 'admin-cli', 'account', 'auth-gateway-session-check']) {
    it(`refuses the reserved client id ${clientId}`, async () => {
      const stub = realm();
      await assert.rejects(
        adapter(stub).configureMcp('example', { ...example, cliClient: { clientId, displayName: 'x' } }),
        /reserved/,
      );
      assert.equal(stub.callsTo('POST', /\/clients$/).length, 0);
    });
  }

  it('refuses a client id that exists and was not made for this app', async () => {
    const stub = realm();
    stub.addClient('example-git');
    await assert.rejects(adapter(stub).configureMcp('example', withCli), /not made for example/);
    assert.equal(stub.callsTo('PUT', /\/clients\/[^/]+$/).length, 0, 'the foreign client is not touched');
  });

  it('refuses a malformed client id', async () => {
    const stub = realm();
    await assert.rejects(
      adapter(stub).configureMcp('example', { ...example, cliClient: { clientId: 'Bad_ID', displayName: 'x' } }),
      /3 to 64/,
    );
  });
});
