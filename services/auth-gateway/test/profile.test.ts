/**
 * PATCH /public/v1/me takes any access token of the shared realm, whichever
 * client it was issued to. So the address must not be one of the things it
 * changes: the address is the login name, and an app that held a user's token
 * could point it at a mailbox of its own, ask for a password reset there and
 * own the identity every other app on the stack signs in with. The address is
 * changed in the account console, where the new one is confirmed first.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { AuthProvider } from '@saas-stack/shared';
import { profileRoutes } from '../src/routes/profile.js';
import { registerErrorHandler } from '../src/http/error-handler.js';
import { silentLogger } from './harness.js';

const REALM = 'saas-stack';
const PUBLIC = 'https://auth.stack.test';

let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let jwksServer: http.Server;
let base: string;

before(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  jwksServer = http.createServer((req, res) => {
    if (req.url === `/realms/${REALM}/protocol/openid-connect/certs`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => jwksServer.close(() => resolve())));

function token(claims: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({ typ: 'Bearer', azp: 'some-app', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(`${PUBLIC}/realms/${REALM}`)
    .setSubject('user-1')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

interface Calls { updates: Array<Record<string, unknown>>; verifyMails: number }

async function gateway(calls: Calls, extra: Record<string, unknown> = {}): Promise<FastifyInstance> {
  const user = { id: 'user-1', email: 'ada@example.com', firstName: 'Ada', lastName: 'L', emailVerified: true, ...extra };
  const authProvider = {
    getUser: async () => ({ ...user }),
    updateUser: async (_realm: string, _id: string, data: Record<string, unknown>) => {
      calls.updates.push(data);
      return { ...user, ...data };
    },
    sendVerifyEmail: async () => { calls.verifyMails += 1; },
  } as unknown as AuthProvider;
  const fastify = Fastify({ logger: false });
  registerErrorHandler(fastify, silentLogger);
  await fastify.register(profileRoutes({ authProvider, sharedRealmName: REALM, keycloakBaseUrl: base, keycloakPublicUrl: PUBLIC }));
  await fastify.ready();
  return fastify;
}

describe('what /public/v1/me answers', () => {
  it("is the person's own profile: no attributes, which are the apps' and the operator's", async () => {
    const calls: Calls = { updates: [], verifyMails: 0 };
    const fastify = await gateway(calls, {
      userId: 'user-1', enabled: true, createdAt: '2026-01-01T00:00:00Z', lastLogin: null,
      attributes: { app_access_shop: '1', 'shop.plan': 'pro', suspended_reason: 'x', locale: 'de' },
    });
    for (const request of [{ method: 'GET' }, { method: 'PATCH', payload: { firstName: 'Augusta' } }] as const) {
      const res = await fastify.inject({ ...request, url: '/public/v1/me', headers: { authorization: `Bearer ${await token()}` } });
      assert.equal(res.statusCode, 200, res.body);
      const { data } = res.json() as { data: Record<string, unknown> };
      assert.equal('attributes' in data, false);
      assert.equal(data.email, 'ada@example.com');
      assert.equal(data.userId, 'user-1');
      assert.equal(data.emailVerified, true);
    }
  });
});

describe('PATCH /public/v1/me', () => {
  let calls: Calls;
  beforeEach(() => { calls = { updates: [], verifyMails: 0 }; });

  it('refuses a new address, whichever client the token was issued to', async () => {
    const fastify = await gateway(calls);
    for (const azp of ['some-app', 'admin-portal-app']) {
      const res = await fastify.inject({
        method: 'PATCH', url: '/public/v1/me',
        headers: { authorization: `Bearer ${await token({ azp })}` },
        payload: { email: 'mallory@example.net' },
      });
      assert.equal(res.statusCode, 403, res.body);
      const body = res.json() as { error: { code: string; details?: { accountConsoleUrl?: string } } };
      assert.equal(body.error.code, 'EMAIL_CHANGE_NOT_ALLOWED');
      assert.equal(body.error.details?.accountConsoleUrl, `${PUBLIC}/realms/${REALM}/account`);
    }
    assert.deepEqual(calls.updates, [], 'nothing was written');
    assert.equal(calls.verifyMails, 0);
  });

  it('refuses a new address that comes with name changes, and writes none of them', async () => {
    const fastify = await gateway(calls);
    const res = await fastify.inject({
      method: 'PATCH', url: '/public/v1/me',
      headers: { authorization: `Bearer ${await token()}` },
      payload: { email: 'mallory@example.net', firstName: 'Mallory' },
    });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(calls.updates, []);
  });

  it('accepts the current address (any case) with names, and writes only the names', async () => {
    const fastify = await gateway(calls);
    const res = await fastify.inject({
      method: 'PATCH', url: '/public/v1/me',
      headers: { authorization: `Bearer ${await token()}` },
      payload: { email: 'ADA@example.com', firstName: 'Augusta' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(calls.updates, [{ firstName: 'Augusta' }]);
    assert.equal(calls.verifyMails, 0);
  });

  it('changes names as before', async () => {
    const fastify = await gateway(calls);
    const res = await fastify.inject({
      method: 'PATCH', url: '/public/v1/me',
      headers: { authorization: `Bearer ${await token()}` },
      payload: { firstName: 'Augusta', lastName: 'King' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(calls.updates, [{ firstName: 'Augusta', lastName: 'King' }]);
  });

  it('still refuses an ID token', async () => {
    const fastify = await gateway(calls);
    const res = await fastify.inject({
      method: 'PATCH', url: '/public/v1/me',
      headers: { authorization: `Bearer ${await token({ typ: 'ID' })}` },
      payload: { firstName: 'X' },
    });
    assert.equal(res.statusCode, 401);
    assert.deepEqual(calls.updates, []);
  });
});
