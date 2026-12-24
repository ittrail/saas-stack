/** The settings for client metadata documents (docs/configuration.md). */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Logger } from '@saas-stack/shared';
import { loadAuthGatewayConfig } from '../src/config.js';
import { usableClientIds } from '../src/services/cimd-clients.js';

const required = {
  DATABASE_URL: 'postgres://db.test/platform',
  KEYCLOAK_BASE_URL: 'http://keycloak.test',
  KEYCLOAK_SVC_CLIENT_ID: 'svc',
  KEYCLOAK_SVC_CLIENT_SECRET: 'svc-secret',
  PLATFORM_ADMIN_KEY: 'k'.repeat(64),
};

describe('MCP_CIMD_*', () => {
  const saved = { ...process.env };
  beforeEach(() => { Object.assign(process.env, required); });
  afterEach(() => { process.env = { ...saved }; });

  it('are on, with no documents of the operator\'s own, when nothing is set', () => {
    const config = loadAuthGatewayConfig();
    assert.equal(config.MCP_CIMD_ENABLED, true);
    assert.deepEqual(config.MCP_CIMD_CLIENT_IDS, []);
  });

  it('take a comma-separated list, and "false"', () => {
    process.env.MCP_CIMD_ENABLED = 'false';
    process.env.MCP_CIMD_CLIENT_IDS = ' https://agent.example.com/client.json, https://other.example.org/oauth/client.json ,';
    const config = loadAuthGatewayConfig();
    assert.equal(config.MCP_CIMD_ENABLED, false);
    assert.deepEqual(config.MCP_CIMD_CLIENT_IDS, ['https://agent.example.com/client.json', 'https://other.example.org/oauth/client.json']);
  });

  // Every sign-in to Keycloak passes this service, so a typing error here must
  // not keep it from starting.
  it('leave out an entry that could never match, and name it in the log', () => {
    const errors: string[] = [];
    const logger = { error: (facts: unknown, message: string) => { errors.push(JSON.stringify(facts) + message); } } as unknown as Logger;
    const good = 'https://agent.example.com/client.json';
    for (const entry of ['agent.example.com', 'https://agent.example.com/*', 'http://agent.example.com/client.json']) {
      errors.length = 0;
      process.env.MCP_CIMD_CLIENT_IDS = `${entry},${good}`;
      assert.deepEqual(usableClientIds(loadAuthGatewayConfig().MCP_CIMD_CLIENT_IDS, logger), [good]);
      assert.equal(errors.length, 1);
      assert.ok(errors[0].includes('MCP_CIMD_CLIENT_IDS') && errors[0].includes(entry));
    }
  });
});
