/**
 * The discovery document an app is handed has to name endpoints the app can
 * reach. Keycloak answers on the origin it was asked over, and the gateway
 * always asks it internally — so an app on another server was handed
 * http://keycloak:8080 for its token exchange and every sign-in failed after
 * the user had done everything right.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { oidcRoutes } from '../src/routes/oidc.js';
import type { AuthGatewayConfig } from '../src/config.js';
import type { ConsentStore } from '../src/services/consent-store.js';

const INTERNAL = 'http://keycloak:8080';
const PUBLIC = 'https://auth.stack.test';
const GATEWAY = 'https://auth-gw.stack.test';

const kcDoc = {
  issuer: `${PUBLIC}/realms/saas-stack`,
  authorization_endpoint: `${PUBLIC}/realms/saas-stack/protocol/openid-connect/auth`,
  token_endpoint: `${INTERNAL}/realms/saas-stack/protocol/openid-connect/token`,
  jwks_uri: `${INTERNAL}/realms/saas-stack/protocol/openid-connect/certs`,
  userinfo_endpoint: `${INTERNAL}/realms/saas-stack/protocol/openid-connect/userinfo`,
  mtls_endpoint_aliases: { token_endpoint: `${INTERNAL}/realms/saas-stack/protocol/openid-connect/token` },
  grant_types_supported: ['authorization_code'],
  pushed_authorization_request_endpoint: `${PUBLIC}/realms/saas-stack/protocol/openid-connect/ext/par/request`,
};

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Every URL the gateway fetched from Keycloak, in order. */
let fetched: string[] = [];

async function gateway(opts: { gate?: boolean; status?: number; cacheControl?: string; cimd?: boolean; publicUrl?: string; realmPerApp?: boolean; keycloak?: Record<string, unknown> } = {}) {
  fetched = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetched.push(String(input));
    return new Response(opts.status && opts.status !== 200 ? '{"error":"Realm does not exist"}' : JSON.stringify({ ...kcDoc, ...opts.keycloak }), {
      status: opts.status ?? 200,
      headers: {
        'content-type': 'application/json',
        ...(opts.cacheControl ? { 'cache-control': opts.cacheControl } : {}),
      },
    });
  }) as typeof fetch;
  const config = {
    KEYCLOAK_BASE_URL: INTERNAL,
    KEYCLOAK_PUBLIC_URL: PUBLIC,
    AUTH_GATEWAY_PUBLIC_URL: opts.publicUrl ?? GATEWAY,
    SHARED_REALM_NAME: opts.realmPerApp ? undefined : 'saas-stack',
  } as unknown as AuthGatewayConfig;
  const fastify = Fastify({ logger: false });
  await fastify.register(oidcRoutes({
    config, db: {} as never, authProvider: {} as never, redis: {} as never,
    // The gate is "built" when the gateway has a consent store; its contents
    // do not matter to discovery.
    consent: opts.gate ? ({} as ConsentStore) : null,
    startConsentFlow: async () => false,
    advertiseCimd: () => opts.cimd === true,
  }));
  return fastify;
}

describe('the discovery document', () => {
  // An app's own document names the app's front door, and no document client
  // gets through that one.
  it('never offers client metadata documents to an app, whether they are on or off', async () => {
    const keycloak = { client_id_metadata_document_supported: true };
    for (const cimd of [true, false]) {
      const gw = await gateway({ gate: true, cimd, keycloak });
      for (const host of ['auth-gw.stack.test', 'auth-gateway:3000']) {
        const res = await gw.inject({ method: 'GET', url: '/api/v1/example/.well-known/openid-configuration', headers: { host } });
        assert.equal(res.statusCode, 200);
        assert.equal('client_id_metadata_document_supported' in res.json(), false, `${host} ${cimd}`);
      }
    }
    const without = await gateway({ keycloak, publicUrl: '' });
    const doc = (await without.inject({ method: 'GET', url: '/api/v1/example/.well-known/openid-configuration' })).json();
    assert.equal('client_id_metadata_document_supported' in doc, false);
    assert.equal(doc.authorization_endpoint, kcDoc.authorization_endpoint, 'nothing else changes without a public address');
    assert.equal(doc.token_endpoint, kcDoc.token_endpoint);
  });

  it('names public back-channel endpoints to an app asking over the public hostname', async () => {
    const gw = await gateway();
    const res = await gw.inject({ method: 'GET', url: '/api/v1/example/.well-known/openid-configuration', headers: { host: 'auth-gw.stack.test' } });
    assert.equal(res.statusCode, 200);
    const doc = res.json();
    assert.equal(doc.authorization_endpoint, `${GATEWAY}/api/v1/example/protocol/openid-connect/auth`);
    assert.equal(doc.token_endpoint, `${PUBLIC}/realms/saas-stack/protocol/openid-connect/token`);
    assert.equal(doc.jwks_uri, `${PUBLIC}/realms/saas-stack/protocol/openid-connect/certs`);
    assert.equal(doc.userinfo_endpoint, `${PUBLIC}/realms/saas-stack/protocol/openid-connect/userinfo`);
    assert.equal(doc.mtls_endpoint_aliases.token_endpoint, `${PUBLIC}/realms/saas-stack/protocol/openid-connect/token`);
    assert.equal(doc.issuer, kcDoc.issuer);
    assert.deepEqual(doc.grant_types_supported, ['authorization_code']);
  });

  it('asks Keycloak for a realm of that name and nothing else, with a realm per app', async () => {
    const gw = await gateway({ realmPerApp: true });
    await gw.inject({ method: 'GET', url: '/api/v1/example/.well-known/openid-configuration' });
    assert.deepEqual(fetched, [`${INTERNAL}/realms/example/.well-known/openid-configuration`]);

    fetched.length = 0;
    await gw.inject({ method: 'GET', url: '/api/v1/..%2Fadmin%2Frealms%2Fexample%3Fx/.well-known/openid-configuration' });
    for (const url of fetched) assert.match(url, /^http:\/\/keycloak:8080\/realms\/\.\.%2Fadmin%2Frealms%2Fexample%3Fx\/\.well-known\//);
    fetched.length = 0;
    await gw.inject({ method: 'GET', url: '/api/v1/%2E%2E/.well-known/openid-configuration' });
    assert.deepEqual(fetched, []);
  });

  it('keeps the internal endpoints for an app on the stack network', async () => {
    const gw = await gateway();
    const res = await gw.inject({ method: 'GET', url: '/api/v1/example/.well-known/openid-configuration', headers: { host: 'auth-gateway:3000' } });
    const doc = res.json();
    assert.equal(doc.token_endpoint, kcDoc.token_endpoint);
    assert.equal(doc.jwks_uri, kcDoc.jwks_uri);
    assert.equal(doc.authorization_endpoint, `${GATEWAY}/api/v1/example/protocol/openid-connect/auth`);
  });
});

/**
 * The RFC 8414 path-insertion documents are what MCP clients read, and only
 * MCP clients (docs/mcp.md, "MCP sign-ins pass the consent gate"). They steer the client's
 * browser through the gateway's MCP gate by changing ONE field; the issuer is
 * untouched, so a client's RFC 8414 § 3.3 issuer check still passes.
 */
describe('the path-insertion discovery documents', () => {
  const MCP_GATE = `${GATEWAY}/api/v1/_mcp/realms/saas-stack/auth`;
  const { pushed_authorization_request_endpoint: _par, ...kcDocWithoutPar } = kcDoc;
  const publicDoc = {
    ...kcDocWithoutPar,
    token_endpoint: `${PUBLIC}/realms/saas-stack/protocol/openid-connect/token`,
    jwks_uri: `${PUBLIC}/realms/saas-stack/protocol/openid-connect/certs`,
    userinfo_endpoint: `${PUBLIC}/realms/saas-stack/protocol/openid-connect/userinfo`,
    mtls_endpoint_aliases: { token_endpoint: `${PUBLIC}/realms/saas-stack/protocol/openid-connect/token` },
  };

  for (const kind of ['oauth-authorization-server', 'openid-configuration']) {
    it(`${kind}: changes only authorization_endpoint, to the MCP gate, and keeps the issuer`, async () => {
      const gw = await gateway({ gate: true, cacheControl: 'no-cache, must-revalidate, no-transform, no-store' });
      const res = await gw.inject({
        method: 'GET',
        url: `/.well-known/${kind}/realms/saas-stack`,
        headers: { host: 'auth.stack.test' },
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(fetched, [`${INTERNAL}/realms/saas-stack/.well-known/${kind}`]);
      assert.deepEqual(res.json(), {
        ...publicDoc,
        authorization_endpoint: MCP_GATE,
        // The gate cannot see inside a request object or a pushed request,
        // so the steered document offers neither.
        require_pushed_authorization_requests: false,
        request_parameter_supported: false,
        request_uri_parameter_supported: false,
      });
      assert.equal('pushed_authorization_request_endpoint' in res.json(), false);
      assert.equal(res.json().issuer, `${PUBLIC}/realms/saas-stack`);
      assert.equal(res.headers['cache-control'], 'no-cache, must-revalidate, no-transform, no-store');
      assert.match(String(res.headers['content-type']), /^application\/json/);
    });
  }

  // A client picks its metadata document over registering dynamically when
  // the document says `true` and lists `none`, and then never registers.
  it('offers client metadata documents when they work here, with the method a public client needs', async () => {
    const keycloak = { client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ['private_key_jwt'] };
    const gw = await gateway({ gate: true, cimd: true, keycloak });
    const doc = (await gw.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server/realms/saas-stack' })).json();
    assert.equal(doc.client_id_metadata_document_supported, true);
    assert.deepEqual(doc.token_endpoint_auth_methods_supported, ['private_key_jwt', 'none']);
  });

  it('does not repeat Keycloak\'s offer of them when they do not', async () => {
    const keycloak = { client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'] };
    const off = (await (await gateway({ gate: true, keycloak })).inject({ method: 'GET', url: '/.well-known/oauth-authorization-server/realms/saas-stack' })).json();
    assert.equal('client_id_metadata_document_supported' in off, false);
    const otherRealm = (await (await gateway({ gate: true, cimd: true, keycloak })).inject({ method: 'GET', url: '/.well-known/oauth-authorization-server/realms/tenant-a' })).json();
    assert.equal('client_id_metadata_document_supported' in otherRealm, false);
  });

  it('does not offer them when Keycloak does not', async () => {
    const gw = await gateway({ gate: true, cimd: true });
    const doc = (await gw.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server/realms/saas-stack' })).json();
    assert.equal('client_id_metadata_document_supported' in doc, false);
  });

  it('passes the document through, back channel public, when the stack runs no gate', async () => {
    const gw = await gateway({ gate: false });
    const res = await gw.inject({
      method: 'GET',
      url: '/.well-known/oauth-authorization-server/realms/saas-stack',
      headers: { host: 'auth.stack.test' },
    });
    assert.equal(res.statusCode, 200, res.body);
    // Unsteered, nothing is taken out: PAR stays for whoever wants it.
    assert.deepEqual(res.json(), { ...publicDoc, pushed_authorization_request_endpoint: kcDoc.pushed_authorization_request_endpoint });
  });

  it('steers only the shared realm', async () => {
    const gw = await gateway({ gate: true });
    const res = await gw.inject({
      method: 'GET',
      url: '/.well-known/oauth-authorization-server/realms/other-realm',
      headers: { host: 'auth.stack.test' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(fetched, [`${INTERNAL}/realms/other-realm/.well-known/oauth-authorization-server`]);
    assert.equal(res.json().authorization_endpoint, kcDoc.authorization_endpoint);
  });

  it('answers 404 for master, and for a realm name that is not one, without asking Keycloak', async () => {
    const gw = await gateway({ gate: true });
    for (const realm of ['master', '..%2Fadmin', 'a%20b']) {
      const res = await gw.inject({ method: 'GET', url: `/.well-known/oauth-authorization-server/realms/${realm}`, headers: { host: 'auth.stack.test' } });
      assert.equal(res.statusCode, 404, `${realm}: ${res.body}`);
    }
    assert.deepEqual(fetched, []);
  });

  it("relays Keycloak's own answer for a realm it does not have", async () => {
    const gw = await gateway({ gate: true, status: 404 });
    const res = await gw.inject({ method: 'GET', url: '/.well-known/openid-configuration/realms/nope', headers: { host: 'auth.stack.test' } });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error, 'Realm does not exist');
  });

  it('keeps the internal back channel for a caller on the stack network', async () => {
    const gw = await gateway({ gate: true });
    const res = await gw.inject({
      method: 'GET',
      url: '/.well-known/oauth-authorization-server/realms/saas-stack',
      headers: { host: 'auth-gateway:3000' },
    });
    assert.equal(res.json().token_endpoint, kcDoc.token_endpoint);
    assert.equal(res.json().authorization_endpoint, MCP_GATE);
  });
});
