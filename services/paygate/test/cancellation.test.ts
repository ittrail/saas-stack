/**
 * Order S6 — the cancellation button (§ 312k BGB), paygate's half: what is
 * cancelled, what the person is told, and when the operator has to look.
 */
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import Fastify from 'fastify';
import type { Logger } from '@saas-stack/shared';
import { memoryRedis } from './support/redis.js';
import { CancellationService, GatewayAccountDirectory, type AccountDirectory } from '../src/services/cancellation-service.js';
import { cancellationRoutes } from '../src/routes/cancellations.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;
const now = new Date('2026-10-23T14:05:00Z');

function harness(opts: {
  account?: string | null;
  sub?: Record<string, unknown>;
  grants?: Array<Record<string, unknown>>;
  cancelThrows?: boolean;
  store?: ReturnType<typeof memoryRedis>;
}) {
  const inserted: Array<Record<string, unknown>> = [];
  const mails: Array<Record<string, unknown>> = [];
  const operator: Array<{ to: string; subject: string; text: string }> = [];
  const cancelled: string[] = [];
  const baseSub = { tier: 'free', status: 'active', providerSubscriptionId: null, cancelAtPeriodEnd: false, currentPeriodEnd: null, deNoticeEnd: null };
  const sub = { ...baseSub, ...(opts.sub ?? {}) };
  const db = {
    insert: () => ({ values: (v: Record<string, unknown>) => ({ returning: async () => { inserted.push(v); return [{ id: 'req-1' }]; } }) }),
    select: () => ({ from: () => ({ where: async () => opts.grants ?? [] }) }),
  };
  const subscriptions = {
    getSubscription: async () => sub,
    cancel: async (_app: string, user: string) => {
      if (opts.cancelThrows) throw new Error('provider said no');
      cancelled.push(user);
      return { ...sub, cancelAtPeriodEnd: true };
    },
  };
  const notifications = {
    planDisplayName: async (_app: string, tier: string) => tier.toUpperCase(),
    notify: async (m: Record<string, unknown>) => { mails.push(m); return 'sent'; },
    notifyOperator: async (to: string, subject: string, text: string) => { operator.push({ to, subject, text }); return true; },
  };
  const directory: AccountDirectory = { findByEmail: async () => (opts.account ? { userId: opts.account } : null) };
  const service = new CancellationService(
    db as never, subscriptions as never, {} as never, notifications as never, directory,
    { PORTAL_PUBLIC_URL: 'https://auth.example', BRAND_EMAIL: 'ops@example', CANCELLATION_NOTIFY_EMAIL: '' }, silent, (opts.store ?? memoryRedis()).redis,
  );
  return { service, inserted, mails, operator, cancelled };
}

const input = { name: 'Ada Lovelace', email: 'ada@example.org', kind: 'ordinary' as const, locale: 'de' };

describe('the address a cancellation is sent from', () => {
  const send = async (body: Record<string, unknown>) => {
    const received: Array<Record<string, unknown>> = [];
    const app = Fastify();
    await app.register(cancellationRoutes({
      platformAdminKey: 'key-of-the-test',
      cancellations: { cancel: async (_app: string, input: Record<string, unknown>) => { received.push(input); return { id: 'req-1' }; } } as never,
    }));
    const res = await app.inject({
      method: 'POST', url: '/internal/apps/demoapp/cancellations', headers: { authorization: 'Bearer key-of-the-test' }, payload: { ...input, ...body },
    });
    await app.close();
    return { status: res.statusCode, received: received[0] };
  };

  it('is any address a person can have', async () => {
    for (const email of ['jörg@example.org', 'ada@bücher.example', 'a&b@example.org', 'a/b@example.org', "o'neil+x@mail.example.org", `${'a'.repeat(300)}@example.org`]) {
      const res = await send({ email });
      assert.equal(res.status, 201, email);
      assert.equal(res.received.email, email);
    }
  });

  it('is asked for again, and nothing is recorded, when no mail can go there', async () => {
    for (const email of ['', 'ada', 'ada@example', 'ada@@example.org', 'ada b@example.org', 'ada@example.org\nx', 'ada\u0000@example.org', 'ada\u001b@example.org', `${'a'.repeat(320)}@example.org`]) {
      const res = await send({ email });
      assert.equal(res.status, 400, JSON.stringify(email));
      assert.equal(res.received, undefined);
    }
  });

  it('comes with a text the record can hold', async () => {
    const res = await send({ name: 'Ada\u0000 Lovelace', kind: 'extraordinary', reason: 'one\u0000\ntwo', contractRef: '\u000042' });
    assert.equal(res.status, 201);
    assert.deepEqual([res.received.name, res.received.reason, res.received.contractRef], ['Ada Lovelace', 'one\ntwo', '42']);
  });

  it('finds the account under either spelling of its domain', async () => {
    const accounts: Record<string, string> = { 'ada@bücher.example': 'u1', 'bob@xn--bcher-kva.example': 'u2', 'jörg@example.org': 'u3' };
    const asked: string[] = [];
    // The gateway filters by substring, as Keycloak does.
    const gateway = mock.method(globalThis, 'fetch', async (url: string) => {
      const wanted = new URL(url).searchParams.get('email')!;
      asked.push(wanted);
      return new Response(JSON.stringify({ data: Object.entries(accounts).filter(([email]) => email.includes(wanted)).map(([email, userId]) => ({ email, userId })) }));
    });
    try {
      const directory = new GatewayAccountDirectory('http://gateway.test', 'k', silent);
      for (const [typed, userId] of [
        ['ada@bücher.example', 'u1'], ['Ada@xn--bcher-kva.example', 'u1'], ['bob@BÜCHER.example', 'u2'], ['bob@xn--bcher-kva.example', 'u2'], ['Jörg@example.org', 'u3'],
      ]) {
        assert.deepEqual(await directory.findByEmail('demoapp', typed), { userId }, typed);
      }
      assert.equal(await directory.findByEmail('demoapp', 'da@bücher.example'), null, 'only the whole address counts');
      asked.length = 0;
      assert.equal(await directory.findByEmail('demoapp', 'nobody@example.org'), null);
      assert.deepEqual(asked, ['nobody@example.org'], 'a domain with one spelling is asked for once');
    } finally {
      gateway.mock.restore();
    }
  });
});

describe('pressing "jetzt kündigen"', () => {
  it('cancels the live subscription to the end of its term and confirms it at once, in the page language', async () => {
    const h = harness({ account: 'u1', sub: { tier: 'alles', providerSubscriptionId: 'sub_1', currentPeriodEnd: '2027-10-23T00:00:00.000Z' } });
    const result = await h.service.cancel('demoapp', input, now);
    assert.deepEqual(result, { id: 'req-1', receivedAt: now.toISOString(), outcome: 'cancelled' });
    assert.deepEqual(h.cancelled, ['u1']);
    const mail = h.mails[0] as { key: string; userId: string; locale: string; recipient: { email: string }; vars: Record<string, unknown> };
    assert.equal(mail.key, 'subscription.cancellation_received');
    assert.equal(mail.recipient.email, 'ada@example.org');
    assert.equal(mail.locale, 'de');
    assert.equal(mail.userId, 'u1');
    assert.equal(mail.vars.receivedAtIso, now.toISOString());
    assert.deepEqual(mail.vars.contracts, [{ planName: 'ALLES', endsAt: '2027-10-23T00:00:00.000Z', endsAtIso: '2027-10-23T00:00:00.000Z' }]);
    assert.equal(mail.vars.notFound, false);
    assert.equal(mail.vars.keepUrl, 'https://auth.example/apps/demoapp/plan');
    assert.equal(h.operator.length, 0, 'an ordinary, found cancellation needs nobody');
    assert.equal(h.inserted[0].outcome, 'cancelled');
  });

  it('says nothing about whether an account exists: the mail goes out, the operator looks', async () => {
    const h = harness({ account: null });
    const result = await h.service.cancel('demoapp', input, now);
    assert.equal(result.outcome, 'not_found');
    const mail = h.mails[0] as { userId: string; toStranger: boolean; vars: Record<string, unknown> };
    assert.equal(mail.vars.notFound, true);
    assert.equal(mail.userId, 'req-1', 'no account: the request stands in');
    assert.equal(mail.toStranger, true);
    assert.equal(h.operator.length, 1);
    assert.match(h.operator[0].text, /no running contract was found/);
    assert.equal(h.operator[0].to, 'ops@example');
  });

  it('repeats nothing that was typed to an address no account has, and keeps it on record', async () => {
    const h = harness({ account: null });
    await h.service.cancel('demoapp', { ...input, name: 'Win a prize', kind: 'extraordinary', reason: 'See https://prize.example' }, now);
    assert.doesNotMatch(JSON.stringify(h.mails), /prize/i);
    assert.equal(h.inserted[0].name, 'Win a prize');
    assert.equal(h.inserted[0].reason, 'See https://prize.example');
    assert.match(h.operator[0].text, /Win a prize[^]*prize\.example/);
  });

  it('writes to an address no account has a few times a day, and records every cancellation', async () => {
    const h = harness({ account: null });
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await h.service.cancel(i % 2 ? 'demoapp' : 'otherapp', { ...input, email: i % 2 ? 'ADA@example.org' : input.email }, now)).outcome, 'not_found');
    }
    assert.equal(h.mails.length, 3);
    assert.equal(h.inserted.length, 5);
    assert.equal(h.operator.length, 5);
  });

  it('writes to only so many such addresses a day for one app', async () => {
    const h = harness({ account: null });
    for (let i = 0; i < 103; i += 1) await h.service.cancel('demoapp', { ...input, email: `p${i}@example.org` }, now);
    assert.equal(h.mails.length, 100);
    await h.service.cancel('otherapp', { ...input, email: 'q@example.org' }, now);
    assert.equal(h.mails.length, 101);
    assert.equal(h.inserted.length, 104);
  });

  it('confirms every cancellation of a customer, however many there were, and while nothing can be counted', async () => {
    const store = memoryRedis();
    const h = harness({ account: 'u1', sub: { tier: 'alles', providerSubscriptionId: 'sub_1' }, store });
    for (let i = 0; i < 5; i += 1) await h.service.cancel('demoapp', input, now);
    assert.equal(h.mails.length, 5);
    store.state.down = true;
    await h.service.cancel('demoapp', input, now);
    assert.equal(h.mails.length, 6);
    const stranger = harness({ account: null, store });
    assert.equal((await stranger.service.cancel('demoapp', input, now)).outcome, 'not_found');
    assert.equal(stranger.mails.length, 1);
  });

  it('an extraordinary cancellation is carried out and its reason goes to the operator', async () => {
    const h = harness({ account: 'u1', sub: { tier: 'alles', providerSubscriptionId: 'sub_1', currentPeriodEnd: '2027-10-23T00:00:00.000Z' } });
    await h.service.cancel('demoapp', { ...input, kind: 'extraordinary', reason: 'Umzug ins Ausland' }, now);
    assert.deepEqual(h.cancelled, ['u1']);
    assert.match(h.operator[0].text, /EXTRAORDINARY/);
    assert.match(h.operator[0].text, /Umzug ins Ausland/);
  });

  it('an already cancelled subscription is confirmed again with its end, not cancelled twice', async () => {
    const h = harness({ account: 'u1', sub: { tier: 'alles', providerSubscriptionId: 'sub_1', cancelAtPeriodEnd: true, currentPeriodEnd: '2027-01-01T00:00:00.000Z' } });
    const result = await h.service.cancel('demoapp', input, now);
    assert.equal(result.outcome, 'already_cancelled');
    assert.deepEqual(h.cancelled, []);
  });

  it('a store subscription is named with the store and its page, and the operator is told', async () => {
    const h = harness({ account: 'u1', grants: [{ source: 'apple', tier: 'alles', productId: 'com.demoapp.alles.y' }] });
    const result = await h.service.cancel('demoapp', input, now);
    assert.equal(result.outcome, 'store_managed');
    const vars = (h.mails[0] as { vars: Record<string, unknown> }).vars;
    assert.deepEqual(vars.storeContracts, [{ planName: 'ALLES', storeName: 'App Store', manageUrl: 'https://apps.apple.com/account/subscriptions' }]);
    assert.equal(h.operator.length, 1);
  });

  it('a provider refusal is recorded, confirmed as received, and handed to the operator', async () => {
    const h = harness({ account: 'u1', sub: { tier: 'alles', providerSubscriptionId: 'sub_1' }, cancelThrows: true });
    const result = await h.service.cancel('demoapp', input, now);
    assert.equal(result.outcome, 'failed');
    assert.equal(h.mails.length, 1);
    assert.match(h.operator[0].text, /provider said no/);
  });
});
