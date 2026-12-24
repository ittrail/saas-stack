/**
 * The mails an app key can have sent to a person are counted: a few an hour
 * for one account, whichever app asks, and a few hundred an hour for one app.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RedisClient } from '@saas-stack/shared';
import { APP_MAILS_PER_HOUR, PERSON_MAILS_PER_HOUR, createMailLimit } from '../src/middleware/mail-limit.js';
import { KeycloakStub } from './keycloak-stub.js';
import { asApp, asPlatform, buildGateway, silentLogger } from './harness.js';

function counting(): RedisClient {
  const counts = new Map<string, number>();
  return {
    incrementWithExpiry: async (key: string) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return counts.get(key)!;
    },
  } as unknown as RedisClient;
}

describe('the reset-password mail', () => {
  it('goes to one person a few times an hour, whichever apps ask', async () => {
    const stub = new KeycloakStub();
    const ada = stub.addUser({ username: 'ada@example.test', email: 'ada@example.test', attributes: { app_access_a: ['1'], app_access_b: ['1'] } });
    const { fastify } = await buildGateway(stub, { sharedRealm: 'saas-stack', mailLimit: createMailLimit(counting(), silentLogger) });
    const ask = (app: string, headers: Record<string, string>) =>
      fastify.inject({ method: 'POST', url: `/api/v1/${app}/users/${ada.id}/reset-password`, headers });
    const mails = () => stub.callsTo('PUT', /execute-actions-email/).length;

    for (let i = 0; i < PERSON_MAILS_PER_HOUR; i += 1) {
      const app = i % 2 ? 'a' : 'b';
      assert.equal((await ask(app, asApp(app))).statusCode, 200);
    }
    for (const app of ['a', 'b']) {
      const refused = await ask(app, asApp(app));
      assert.equal(refused.statusCode, 429, refused.body);
      assert.equal(refused.json().error.code, 'MAIL_LIMIT');
    }
    assert.equal(mails(), PERSON_MAILS_PER_HOUR);

    assert.equal((await ask('a', asPlatform())).statusCode, 200, 'the operator is not counted');
    assert.equal(mails(), PERSON_MAILS_PER_HOUR + 1);
    await fastify.close();
  });

  it('is counted for the app as well, over all its people', async () => {
    const limit = createMailLimit(counting(), silentLogger);
    const request = (appId: string, person: number) => ({ appId, platformAdmin: false, params: { userId: `person-${person}` } }) as never;
    for (let i = 0; i < APP_MAILS_PER_HOUR; i += 1) await limit(request('a', i));
    await assert.rejects(limit(request('a', APP_MAILS_PER_HOUR)), { code: 'MAIL_LIMIT', statusCode: 429 });
    await limit(request('b', APP_MAILS_PER_HOUR + 1));
  });

  it('is not sent while nothing can be counted', async () => {
    const limit = createMailLimit({ incrementWithExpiry: async () => { throw new Error('down'); } } as unknown as RedisClient, silentLogger);
    await assert.rejects(limit({ appId: 'a', platformAdmin: false, params: { userId: 'x' } } as never), { statusCode: 503 });
  });
});
