/**
 * What the Keycloak adapter writes for Client ID Metadata Documents
 * (docs/mcp.md, "Client ID Metadata Documents"), against the stub's model of
 * Keycloak 26.8.4 as measured on a live container.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { McpConfig } from '@saas-stack/shared';
import { KeycloakAdapter } from '../src/adapters/keycloak/index.js';
import { cimdClients } from '../src/services/cimd-clients.js';
import { KeycloakStub } from './keycloak-stub.js';
import { silentLogger } from './harness.js';

const CLAUDE = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CHATGPT = 'https://chatgpt.com/oauth/client.json';

function adapter(stub: KeycloakStub, enabled = true, extraIds: string[] = [], mcpTrustedHosts: string[] = []): KeycloakAdapter {
  return new KeycloakAdapter(
    'http://keycloak.test', undefined, undefined, silentLogger, 'saas-stack', 'SaaS Stack',
    'svc', 'svc-secret', undefined, false,
    { fetch: stub.fetch, cimdClients: cimdClients(enabled, extraIds), mcpTrustedHosts },
  );
}

const example: McpConfig = {
  resourceUrl: 'https://app.example.test/mcp',
  scopes: [{ name: 'example:sites:read' }, { name: 'example:sites:write' }],
  dcr: { enabled: true },
};

const named = (list: Array<Record<string, unknown>>, name: string) => list.find((entry) => entry.name === name);
const ownProfile = { name: 'operator', executors: [{ executor: 'secure-session', configuration: {} }] };
const ownPolicy = { name: 'operator', enabled: true, conditions: [{ condition: 'any-client', configuration: {} }], profiles: ['operator'] };

describe('the client policy for metadata documents', () => {
  it('trusts exactly the listed documents\' hosts, https only, and leaves the operator\'s own policies alone', async () => {
    const stub = new KeycloakStub();
    stub.clientProfiles = [ownProfile];
    stub.clientPolicies = [ownPolicy];
    const works = await adapter(stub, true, ['https://agent.example.com/client.json'], ['cdn.example.com']).ensureMcpDocumentClients();
    assert.equal(works, true);

    const policy = named(stub.clientPolicies, 'mcp-cimd') as {
      enabled: boolean; profiles: string[]; conditions: Array<{ condition: string; configuration: Record<string, unknown> }>;
    };
    assert.equal(policy.enabled, true);
    assert.deepEqual(policy.profiles, ['mcp-cimd']);
    assert.deepEqual(policy.conditions, [{
      condition: 'client-id-uri',
      configuration: {
        'client-id-uri-scheme': ['https'],
        'client-id-uri-allow-permitted-domains': [
          'claude.ai', 'chatgpt.com', 'vscode.dev', 'insiders.vscode.dev', 'zed.dev', 'opencode.ai', 'agent.example.com',
        ],
      },
    }]);

    const profile = named(stub.clientProfiles, 'mcp-cimd') as {
      executors: Array<{ executor: string; configuration: Record<string, unknown> }>;
    };
    assert.equal(profile.executors.length, 1);
    const { executor, configuration } = profile.executors[0];
    assert.equal(executor, 'client-id-metadata-document');
    assert.equal(configuration['cimd-allow-http-scheme'], false);
    // claude.ai's public client lists a grant only a confidential one may use.
    assert.equal(configuration['accept-public-client-with-confidential-client-only-grant'], true);
    const hosts = configuration['cimd-allow-permitted-domains'] as string[];
    for (const host of ['claude.ai', 'chatgpt.com', 'agent.example.com', 'cdn.example.com', 'localhost', '127.0.0.1', '*.oaistatic.com']) {
      assert.ok(hosts.includes(host), host);
    }

    assert.deepEqual(named(stub.clientProfiles, 'operator'), ownProfile);
    assert.deepEqual(named(stub.clientPolicies, 'operator'), ownPolicy);
  });

  it('brings PKCE with it: Keycloak registers a document like an anonymous registration', async () => {
    const stub = new KeycloakStub();
    await adapter(stub).ensureMcpDocumentClients();
    assert.ok(named(stub.clientPolicies, 'mcp-dcr-pkce'));
    assert.ok(named(stub.clientProfiles, 'mcp-dcr-pkce'));
  });

  // The gateway looks twice a minute; Keycloak drops its realm cache on a write.
  it('is written once, however often the gateway looks', async () => {
    const stub = new KeycloakStub();
    await adapter(stub).ensureMcpDocumentClients();
    stub.calls.length = 0;
    assert.equal(await adapter(stub).ensureMcpDocumentClients(), true);
    assert.deepEqual(stub.callsTo('PUT', /./), []);
    assert.deepEqual(stub.clientPolicies.map((p) => p.name).sort(), ['mcp-cimd', 'mcp-dcr-pkce']);
    assert.deepEqual(stub.clientProfiles.map((p) => p.name).sort(), ['mcp-cimd', 'mcp-dcr-pkce']);
  });

  it('is written again when somebody changed it, or the list did', async () => {
    const stub = new KeycloakStub();
    await adapter(stub).ensureMcpDocumentClients();
    const policy = named(stub.clientPolicies, 'mcp-cimd')!;
    policy.enabled = false;
    await adapter(stub).ensureMcpDocumentClients();
    assert.equal(named(stub.clientPolicies, 'mcp-cimd')!.enabled, true);

    await adapter(stub, true, ['https://agent.example.com/client.json']).ensureMcpDocumentClients();
    assert.match(JSON.stringify(named(stub.clientPolicies, 'mcp-cimd')), /agent\.example\.com/);
    // And without the entry again: a host nobody lists is not trusted any more.
    await adapter(stub).ensureMcpDocumentClients();
    assert.doesNotMatch(JSON.stringify(named(stub.clientPolicies, 'mcp-cimd')), /agent\.example\.com/);
  });

  it('switched off, it is taken out again, and nothing else is', async () => {
    const stub = new KeycloakStub();
    stub.clientProfiles = [ownProfile];
    stub.clientPolicies = [ownPolicy];
    await adapter(stub).ensureMcpDocumentClients();
    assert.equal(await adapter(stub, false).ensureMcpDocumentClients(), false);
    assert.deepEqual(stub.clientPolicies.map((p) => p.name).sort(), ['mcp-dcr-pkce', 'operator']);
    assert.deepEqual(stub.clientProfiles.map((p) => p.name).sort(), ['mcp-dcr-pkce', 'operator']);
  });

  it('switched off on a realm that never had it, writes nothing', async () => {
    const stub = new KeycloakStub();
    await adapter(stub, false).ensureMcpDocumentClients();
    assert.deepEqual(stub.callsTo('PUT', /client-policies/), []);
  });

  // Keycloak without the feature answers EVERY authorization request of a
  // realm that still has the policy with a 500, app sign-ins included.
  it('is taken out when Keycloak runs without the feature, whatever the setting says', async () => {
    const stub = new KeycloakStub();
    await adapter(stub).ensureMcpDocumentClients();
    stub.cimdFeature = false;
    assert.equal(await adapter(stub).ensureMcpDocumentClients(), false);
    assert.equal(named(stub.clientPolicies, 'mcp-cimd'), undefined);
    assert.equal(named(stub.clientProfiles, 'mcp-cimd'), undefined);
    assert.ok(named(stub.clientPolicies, 'mcp-dcr-pkce'));
  });

  it('is not touched when Keycloak\'s own discovery cannot be read', async () => {
    const stub = new KeycloakStub();
    await adapter(stub).ensureMcpDocumentClients();
    stub.failWhen.push({ method: 'GET', path: /well-known/, status: 503 });
    await assert.rejects(adapter(stub).ensureMcpDocumentClients());
    assert.ok(named(stub.clientPolicies, 'mcp-cimd'));
  });
});

describe('the clients Keycloak made from documents', () => {
  it('get the scopes of an app that registers after them', async () => {
    const stub = new KeycloakStub();
    stub.addClient('example-app');
    const claude = stub.addDocumentClient(CLAUDE);
    const chatgpt = stub.addDocumentClient(CHATGPT);
    await adapter(stub).configureMcp('example', example);
    const wanted = example.scopes.map((s) => stub.scopeNamed(s.name)!.id).sort();
    assert.deepEqual([...stub.clientOptionalScopes.get(claude)!].sort(), wanted);
    assert.deepEqual([...stub.clientOptionalScopes.get(chatgpt)!].sort(), wanted);

    // The next boot of the same app finds nothing to do on them.
    stub.calls.length = 0;
    await adapter(stub).configureMcp('example', example);
    assert.deepEqual(stub.callsTo('PUT', new RegExp(`/clients/(${claude}|${chatgpt})/`)), []);
  });

  it('a URL client the operator made, or one that is not listed, gets no app\'s scopes', async () => {
    const stub = new KeycloakStub();
    stub.addClient('example-app');
    const own = stub.addClient('https://intranet.example.com/');
    const stray = stub.addDocumentClient('https://chatgpt.com/oauth/made-up/client.json');
    await adapter(stub).configureMcp('example', example);
    assert.equal(stub.clientOptionalScopes.get(own), undefined);
    assert.equal(stub.clientOptionalScopes.get(stray)!.size, 0);
  });

  it('get no scopes of an app that takes no clients it does not know', async () => {
    const stub = new KeycloakStub();
    stub.addClient('example-app');
    const claude = stub.addDocumentClient(CLAUDE);
    await adapter(stub).configureMcp('example', { ...example, dcr: { enabled: false } });
    assert.equal(stub.clientOptionalScopes.get(claude)!.size, 0);
  });

  it('an app registers even when they cannot be read', async () => {
    const stub = new KeycloakStub();
    stub.addClient('example-app');
    const claude = stub.addDocumentClient(CLAUDE);
    stub.failWhen.push({ method: 'GET', path: new RegExp(`/clients/${claude}/optional-client-scopes`), status: 500 });
    await adapter(stub).configureMcp('example', example);
    assert.ok(stub.scopeNamed('example:sites:read'));
  });

  it('never get the consent gate\'s return URL: their document says where they may be sent', async () => {
    const stub = new KeycloakStub();
    const claude = stub.addDocumentClient(CLAUDE, { redirectUris: ['https://claude.ai/api/mcp/auth_callback'] });
    stub.addClient('example-app');
    await adapter(stub).ensureConsentRedirectUri('saas-stack', 'https://gw.test/api/v1/_gate/return');
    assert.deepEqual(stub.clientState.get(claude)!.redirectUris, ['https://claude.ai/api/mcp/auth_callback']);
  });

  it('that are not listed are found, and nobody else\'s client is', async () => {
    const stub = new KeycloakStub();
    stub.addDocumentClient(CLAUDE);
    const stray = stub.addDocumentClient('https://chatgpt.com/oauth/made-up/client.json');
    stub.addClient('https://intranet.example.com/');
    stub.addClient('example-app');
    stub.addDcrClient();
    assert.deepEqual(
      (await adapter(stub).unlistedDocumentClients()).map((c) => [c.id, c.clientId]),
      [[stray, 'https://chatgpt.com/oauth/made-up/client.json']],
    );
  });

  it('are asked for in small pages, and no further than has been asked for', async () => {
    const stub = new KeycloakStub();
    for (let i = 0; i < 250; i += 1) stub.addClient(`https://sp${i}.example.com/`);
    stub.addDocumentClient(CLAUDE);
    for (let i = 0; i < 180; i += 1) stub.addDocumentClient(`https://chatgpt.com/oauth/x${i}/client.json`);
    const keycloak = adapter(stub);
    const asked = () => stub.callsTo('GET', /\/clients\?/);

    assert.equal((await keycloak.unlistedDocumentClients()).length, 180);
    assert.equal(asked().length, 5);
    for (const call of asked()) assert.equal(new URLSearchParams(call.path.split('?')[1]).get('max'), '100');

    stub.calls.length = 0;
    const some = await keycloak.unlistedDocumentClients(26);
    assert.ok(some.length >= 26 && some.length < 180, String(some.length));
    assert.equal(asked().length, 3, 'the rest is not read');
  });

  it('and whoever is signed in is known in one call', async () => {
    const stub = new KeycloakStub();
    const online = stub.addClient('example-app');
    const offline = stub.addDocumentClient(CLAUDE);
    stub.addDocumentClient(CHATGPT);
    stub.addSession('user-1', ['example-app']);
    stub.offlineSessions.set(offline, 2);
    stub.calls.length = 0;
    assert.deepEqual([...await adapter(stub).clientsWithSessions()].sort(), [online, offline].sort());
    assert.equal(stub.callsTo('GET', /^\/admin/).length, 1);
  });

  it('are told apart in the realm\'s client list', async () => {
    const stub = new KeycloakStub();
    stub.addDocumentClient(CLAUDE);
    stub.addClient('https://intranet.example.com/');
    stub.addClient('example-app');
    const list = await adapter(stub).listRealmClients('saas-stack');
    assert.deepEqual(
      Object.fromEntries(list.map((c) => [c.clientId, c.fromDocument === true])),
      { [CLAUDE]: true, 'https://intranet.example.com/': false, 'example-app': false },
    );
  });
});
