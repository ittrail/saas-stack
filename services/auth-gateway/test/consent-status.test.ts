/**
 * The lock behind the MCP steering: a resource server asks whether a person
 * has accepted what the gate would have asked for, and gets ONE answer —
 * computed by the same `documentsFor` + `outstanding` the gate itself runs,
 * so "outstanding" has one implementation and not two.
 *
 * `complete` follows the gate's own rule: a required document outstanding
 * stops a sign-in, an optional one does not.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { NotFoundError, type AuthProvider, type ConsentDocument } from '@saas-stack/shared';
import { internalRoutes } from '../src/routes/internal.js';
import { registerErrorHandler } from '../src/http/error-handler.js';
import type { ConsentStore } from '../src/services/consent-store.js';
import { silentLogger } from './harness.js';

const KEY = 'k'.repeat(48);
const USER = '11111111-2222-4333-8444-555555555555';

const platformTerms: ConsentDocument = {
  scope: 'platform', key: 'terms', version: '2026-09-07', url: 'https://stack.test/terms', title: {}, source: 'operator', required: true,
};
const appTerms: ConsentDocument = {
  scope: 'example', key: 'terms', version: '2026-09-08', url: 'https://example.test/terms', title: {}, source: 'app', required: true,
};
const marketing: ConsentDocument = {
  scope: 'example', key: 'marketing', version: '1', url: 'https://example.test/mkt', title: {}, source: 'app', required: false,
};

async function gateway(opts: {
  consent?: ConsentStore | null;
  outstanding?: ConsentDocument[];
  registered?: string[];
  failLookup?: boolean;
  /** The app takes nobody new in, and the account's attributes. */
  closed?: boolean;
  attributes?: Record<string, string>;
  unknownUser?: boolean;
} = {}) {
  const asked: Array<{ appId?: string; userId?: string }> = [];
  const consent = opts.consent !== undefined
    ? opts.consent
    : ({
        documentsFor: async (appId: string) => {
          asked.push({ appId });
          if (opts.failLookup) throw new Error('db down');
          return [platformTerms, appTerms, marketing];
        },
        outstanding: async (userId: string) => {
          asked.push({ userId });
          return opts.outstanding ?? [];
        },
      } as unknown as ConsentStore);
  const fastify = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);
  await fastify.register(internalRoutes({
    authProvider: {
      getUserAttributes: async (tenant: string, userId: string) => {
        assert.deepEqual([tenant, userId], ['saas-stack', USER]);
        if (opts.unknownUser) throw new NotFoundError('User', userId);
        if (!opts.attributes) throw new Error('keycloak down');
        return opts.attributes;
      },
    } as unknown as AuthProvider,
    platformAdminKey: KEY,
    sharedRealmName: 'saas-stack',
    consent,
    appIsRegistered: async (appId) => (opts.registered ?? ['example']).includes(appId),
    acceptsNewUsers: async () => !opts.closed,
  }));
  await fastify.ready();
  return { fastify, asked };
}

function status(fastify: Awaited<ReturnType<typeof gateway>>['fastify'], query: string, key = KEY) {
  return fastify.inject({
    method: 'GET',
    url: `/internal/consent/status?${query}`,
    headers: { authorization: `Bearer ${key}` },
  });
}

describe('GET /internal/consent/status', () => {
  it('is complete when nothing is outstanding', async () => {
    const { fastify } = await gateway({ outstanding: [] });
    const res = await status(fastify, `appId=example&userId=${USER}`);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { appId: 'example', userId: USER, gate: 'enabled', admitted: true, complete: true, outstanding: [] });
  });

  it('is not complete for a newcomer to an app that takes nobody new in, whatever they accepted', async () => {
    const newcomer = await gateway({ closed: true, attributes: { app_access_other: '1' } });
    const refused = await status(newcomer.fastify, `appId=example&userId=${USER}`);
    assert.deepEqual(refused.json(), { appId: 'example', userId: USER, gate: 'enabled', admitted: false, complete: false, outstanding: [] });

    const member = await gateway({ closed: true, attributes: { app_access_example: '1' } });
    const body = (await status(member.fastify, `appId=example&userId=${USER}`)).json();
    assert.deepEqual([body.admitted, body.complete], [true, true]);
  });

  it('answers 503 rather than a guess when the membership cannot be read', async () => {
    const { fastify } = await gateway({ closed: true });
    assert.equal((await status(fastify, `appId=example&userId=${USER}`)).statusCode, 503);
  });

  it('is incomplete while a REQUIRED document is outstanding, and names it', async () => {
    const { fastify, asked } = await gateway({ outstanding: [platformTerms, marketing] });
    const res = await status(fastify, `appId=example&userId=${USER}`);
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.complete, false);
    assert.deepEqual(body.outstanding, [
      { scope: 'platform', key: 'terms', version: '2026-09-07', required: true },
      { scope: 'example', key: 'marketing', version: '1', required: false },
    ]);
    // The gate's own two calls, for this app and this user.
    assert.deepEqual(asked, [{ appId: 'example' }, { userId: USER }]);
  });

  it('is complete when only an OPTIONAL document is outstanding — the gate does not stop a sign-in for one', async () => {
    const { fastify } = await gateway({ outstanding: [marketing] });
    const body = (await status(fastify, `appId=example&userId=${USER}`)).json();
    assert.equal(body.complete, true);
    assert.equal(body.outstanding.length, 1);
  });

  it('says the gate is disabled, and complete, when this stack runs no gate', async () => {
    const { fastify } = await gateway({ consent: null });
    const res = await status(fastify, `appId=example&userId=${USER}`);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { appId: 'example', userId: USER, gate: 'disabled', admitted: true, complete: true, outstanding: [] });
  });

  it('turns a newcomer away from a closed app without a gate too', async () => {
    const { fastify } = await gateway({ consent: null, closed: true, attributes: {} });
    const body = (await status(fastify, `appId=example&userId=${USER}`)).json();
    assert.deepEqual([body.gate, body.admitted, body.complete], ['disabled', false, false]);
  });

  it('answers 404 for a person who does not exist, which no repeat changes', async () => {
    const { fastify } = await gateway({ closed: true, unknownUser: true });
    assert.equal((await status(fastify, `appId=example&userId=${USER}`)).statusCode, 404);
  });

  it('refuses a user id that is not a uuid with 400', async () => {
    const { fastify, asked } = await gateway();
    const res = await status(fastify, 'appId=example&userId=not-a-uuid');
    assert.equal(res.statusCode, 400, res.body);
    assert.deepEqual(asked, []);
  });

  it('refuses an app id that is not an app id with 400, and an unknown app with 404', async () => {
    const { fastify } = await gateway();
    assert.equal((await status(fastify, `appId=Not_An_App&userId=${USER}`)).statusCode, 400);
    assert.equal((await status(fastify, `userId=${USER}`)).statusCode, 400);
    const unknown = await status(fastify, `appId=nobody&userId=${USER}`);
    assert.equal(unknown.statusCode, 404, unknown.body);
  });

  it('answers 503 rather than a guess when the consent tables cannot be read', async () => {
    const { fastify } = await gateway({ failLookup: true });
    const res = await status(fastify, `appId=example&userId=${USER}`);
    assert.equal(res.statusCode, 503, res.body);
  });

  it('is behind the platform admin key like every internal route', async () => {
    const { fastify } = await gateway();
    const res = await status(fastify, `appId=example&userId=${USER}`, 'x'.repeat(48));
    assert.equal(res.statusCode, 403);
  });
});
