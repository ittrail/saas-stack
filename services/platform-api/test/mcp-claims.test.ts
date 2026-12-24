/**
 * What an app may declare for MCP in a realm it shares with other apps: scope
 * names and a resource that are its own, and nothing that changes the realm
 * for everybody.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apiKeys, apps } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import type { Logger, McpConfig } from '@saas-stack/shared';
import { OrchestratorService } from '../src/services/orchestrator.js';
import type { PlatformApiConfig } from '../src/config.js';
import type { LicensingService } from '../src/services/licensing-service.js';
import type { ConsentService } from '../src/services/consent-service.js';
import type { Registrant } from '../src/middleware/registrant-auth.js';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;
const config = {
  AUTH_GATEWAY_URL: 'http://auth-gateway.test',
  PAYGATE_URL: 'http://paygate.test',
  PLATFORM_ADMIN_KEY: 'k'.repeat(48),
  ENVIRONMENT: 'development',
} as PlatformApiConfig;

interface Row { appId: string; config: unknown; status?: string; deletedAt?: Date | null; createdAt?: Date }

const mcp = (resourceUrl: string, scopes: string[], dcr?: McpConfig['dcr']): McpConfig => ({
  resourceUrl, scopes: scopes.map((name) => ({ name })), ...(dcr ? { dcr } : {}),
});
const NOTES: Row = { appId: 'notes', config: { mcp: mcp('https://notes.example.com/mcp', ['notes:pages:read', 'things']) }, createdAt: new Date(1) };

/** The orchestrator over a register of apps, oldest first; `tenants` is what reached the auth gateway. */
function stack(...rows: Row[]) {
  const tenants: Array<{ mcp?: McpConfig }> = [];
  let appId = '';
  const chain = (result: unknown[]) => {
    const thenable: Record<string, unknown> = {
      then: (resolve: (v: unknown[]) => void, reject?: (e: unknown) => void) => Promise.resolve(result).then(resolve, reject),
    };
    for (const step of ['where', 'set', 'limit', 'orderBy']) thenable[step] = () => thenable;
    return thenable;
  };
  const stored = rows.map((row) => ({ status: 'active', deletedAt: null, ...row }));
  const db = {
    query: { apps: { findFirst: async () => stored.find((row) => row.appId === appId) } },
    select: () => ({ from: (table: unknown) => chain(table === apps ? stored : table === apiKeys ? [{ keyId: 'k' }] : []) }),
    update: () => chain([]),
    insert: () => ({ values: async () => {} }),
  } as unknown as PlatformDb;
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/internal/tenants')) {
      tenants.push(JSON.parse(String(init?.body)) as { mcp?: McpConfig });
      return Response.json({ tenantId: appId, client: { clientId: `${appId}-app`, secret: 's' } }, { status: 201 });
    }
    return new Response(null, { status: 204 });
  };
  const orchestrator = new OrchestratorService(
    db, config, logger,
    { ensureAppKey: async () => ({}) } as unknown as LicensingService,
    { recordAppDocuments: async () => {} } as unknown as ConsentService,
    { fetch: fetchImpl, retryDelaysMs: [1] },
  );
  const register = (id: string, declared: McpConfig, kind: Registrant['kind'] = 'app') => {
    appId = id;
    const registrant: Registrant = kind === 'app' ? { kind, appId: id, keyId: 'k' } : { kind };
    return orchestrator.onboardApp({ appId: id, displayName: id, auth: { redirectUris: ['https://x.example.com/cb'] }, mcp: declared }, registrant);
  };
  return { register, tenants };
}

describe('declaring scopes and a resource', () => {
  it("refuses another app's scope names and its resource, whichever key asks, before anything is written", async () => {
    const cases: Array<[McpConfig, string]> = [
      [mcp('https://shop.example.com/mcp', ['shop:orders:read', 'notes:pages:read']), 'MCP_SCOPE_TAKEN'],
      [mcp('https://shop.example.com/mcp', ['notes:pages:delete']), 'MCP_SCOPE_TAKEN'],
      [mcp('https://shop.example.com/mcp', ['things']), 'MCP_SCOPE_TAKEN'],
      [mcp('https://notes.example.com/mcp/', ['shop:orders:read']), 'MCP_RESOURCE_TAKEN'],
      [mcp('https://Notes.example.com:443/mcp', ['shop:orders:read']), 'MCP_RESOURCE_TAKEN'],
    ];
    for (const kind of ['app', 'platform'] as const) {
      for (const [declared, code] of cases) {
        const { register, tenants } = stack(NOTES, { appId: 'shop', config: {} });
        await assert.rejects(register('shop', declared, kind), (err: { statusCode?: number; code?: string }) => err.statusCode === 409 && err.code === code);
        assert.deepEqual(tenants, []);
      }
    }
  });

  it('keeps taking what an app declared before, whatever its scopes are called', async () => {
    const free = mcp('https://web.example.com/mcp', ['product:sites:read', 'offline.things']);
    const { register, tenants } = stack(NOTES, { appId: 'web', config: { mcp: free } });
    await register('web', free);
    await register('notes', (NOTES.config as { mcp: McpConfig }).mcp);
    assert.equal(tenants.length, 2);
  });

  it('takes a first declaration nobody else has a claim to', async () => {
    const { register, tenants } = stack(NOTES);
    await register('shop', mcp('https://shop.example.com/mcp', ['shop:orders:read', 'catalogue']));
    assert.equal(tenants.length, 1);
  });

  it('keeps the names of a reserved app for it', async () => {
    const { register } = stack({ appId: 'later', config: {}, status: 'pending' });
    await assert.rejects(register('shop', mcp('https://shop.example.com/mcp', ['later:x:read'])), { code: 'MCP_SCOPE_TAKEN' });
  });

  it('settles two apps that both declared a name before: the name decides, then the older app, and a deleted one last', async () => {
    const both = mcp('https://both.example.com/mcp', ['notes:pages:read', 'shared']);
    const shop: Row = { appId: 'shop', config: { mcp: both } };
    const notes: Row = { appId: 'notes', config: { mcp: both } };
    await assert.rejects(stack(shop, notes).register('shop', both), { code: 'MCP_SCOPE_TAKEN' }, 'notes:pages:read is notes\'');

    const plain = mcp('https://both.example.com/mcp', ['shared']);
    const first: Row = { appId: 'shop', config: { mcp: plain } };
    const second: Row = { appId: 'wiki', config: { mcp: plain } };
    await stack(first, second).register('shop', plain);
    await assert.rejects(stack(first, second).register('wiki', plain), { code: 'MCP_SCOPE_TAKEN' });
    await stack({ ...first, deletedAt: new Date() }, second).register('wiki', plain);
  });
});

describe("what a registration may change on the realm's own MCP policies", () => {
  const shop = (dcr: McpConfig['dcr']) => mcp('https://shop.example.com/mcp', ['shop:orders:read'], dcr);

  it("refuses an app key a host the whole realm would trust, and takes it from the platform key", async () => {
    const declared = shop({ enabled: true, trustedHosts: ['agent.example.net'] });
    await assert.rejects(stack().register('shop', declared), (err: { statusCode?: number; code?: string; message: string }) =>
      err.statusCode === 400 && err.code === 'REALM_WIDE_SETTING' && /agent\.example\.net/.test(err.message) && /MCP_DCR_TRUSTED_HOSTS/.test(err.message));
    const { register, tenants } = stack();
    await register('shop', declared, 'platform');
    assert.deepEqual(tenants[0].mcp?.dcr?.trustedHosts, ['agent.example.net']);
  });

  it('takes from an app key the hosts its record holds already', async () => {
    const declared = shop({ enabled: true, trustedHosts: ['agent.example.net'] });
    const row: Row = { appId: 'shop', config: { mcp: declared } };
    const { register, tenants } = stack(row);
    await register('shop', declared);
    assert.equal(tenants.length, 1);
    await assert.rejects(stack(row).register('shop', shop({ enabled: true, trustedHosts: ['agent.example.net', '*.example.org'] })), { code: 'REALM_WIDE_SETTING' });
  });

  it("refuses an app key more clients than the stack's own default, and leaves the ordinary number alone", async () => {
    await stack().register('shop', shop({ enabled: true, maxClients: 500 }));
    await assert.rejects(stack().register('shop', shop({ enabled: true, maxClients: 5001 })), { code: 'REALM_WIDE_SETTING' });
    await stack().register('shop', shop({ enabled: true, maxClients: 20_000 }), 'platform');
    await stack({ appId: 'shop', config: { mcp: shop({ enabled: true, maxClients: 20_000 }) } }).register('shop', shop({ enabled: true, maxClients: 20_000 }));
  });
});
