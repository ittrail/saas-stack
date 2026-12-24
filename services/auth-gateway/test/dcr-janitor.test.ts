/**
 * The DCR janitor (docs/mcp.md, "Keeping the client register
 * bounded"), over the real Keycloak adapter and the stub's model of Keycloak
 * 26.7.3, with an in-memory Redis and an injected clock.
 *
 * What it must never do matters more than what it does: delete a client it is
 * not sure about. Every test that breaks something — Redis, one client's
 * session count, one deletion — checks that nothing was deleted because of
 * it.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { Logger, Mail, Mailer } from '@saas-stack/shared';
import {
  DCR_ALERT_KEY,
  DCR_LOCK_KEY,
  DCR_STATE_KEY,
  DcrJanitor,
  alertSmtpConfig,
  isDcrClient,
  markDcrClientActive,
  type DcrJanitorRedis,
  type DcrJanitorSettings,
} from '../src/services/dcr-janitor.js';
import { KeycloakStub } from './keycloak-stub.js';
import { adapterFor } from './harness.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = new Date('2026-09-25T12:00:00.000Z');
const at = (offsetMs: number): Date => new Date(T0.getTime() + offsetMs);

/** Redis as the janitor uses it, in memory. `down` makes every call throw. */
class FakeRedis implements DcrJanitorRedis {
  readonly strings = new Map<string, { value: string; ttl?: number }>();
  readonly hashes = new Map<string, Map<string, string>>();
  down = false;

  private check(): void {
    if (this.down) throw new Error('connect ECONNREFUSED valkey:6379');
  }
  async get(key: string): Promise<string | null> {
    this.check();
    return this.strings.get(key)?.value ?? null;
  }
  async set(key: string, value: string, exSeconds?: number): Promise<void> {
    this.check();
    this.strings.set(key, { value, ttl: exSeconds });
  }
  async setIfAbsent(key: string, value: string, exSeconds: number): Promise<boolean> {
    this.check();
    if (this.strings.has(key)) return false;
    this.strings.set(key, { value, ttl: exSeconds });
    return true;
  }
  async delIfValue(key: string, value: string): Promise<boolean> {
    this.check();
    if (this.strings.get(key)?.value !== value) return false;
    this.strings.delete(key);
    return true;
  }
  async hgetall(key: string): Promise<Record<string, string>> {
    this.check();
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }
  async hset(key: string, field: string, value: string): Promise<void> {
    this.check();
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    hash.set(field, value);
    this.hashes.set(key, hash);
  }
  async hdel(key: string, fields: string[]): Promise<void> {
    this.check();
    for (const f of fields) this.hashes.get(key)?.delete(f);
  }

  /** What the janitor remembers about one client. */
  state(clientId: string): { firstSeen: string; lastActive: string | null } | undefined {
    const raw = this.hashes.get(DCR_STATE_KEY)?.get(clientId);
    return raw === undefined ? undefined : JSON.parse(raw);
  }
  remember(clientId: string, firstSeen: Date, lastActive: Date | null = null): void {
    const hash = this.hashes.get(DCR_STATE_KEY) ?? new Map<string, string>();
    hash.set(clientId, JSON.stringify({ firstSeen: firstSeen.toISOString(), lastActive: lastActive?.toISOString() ?? null }));
    this.hashes.set(DCR_STATE_KEY, hash);
  }
}

interface LogLine { level: string; msg: string; obj: unknown }

function recordingLogger(lines: LogLine[]): Logger {
  const log = (level: string) => (obj: unknown, msg?: string) => {
    lines.push({ level, msg: typeof obj === 'string' ? obj : msg ?? '', obj });
  };
  const logger = {
    info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug'),
    fatal: log('fatal'), trace: log('trace'),
    child: () => logger,
  };
  return logger as unknown as Logger;
}

/** A mailer that records what it was given, and can be told to fail. */
function fakeMailer(opts: { configured?: boolean } = {}) {
  const sent: Mail[] = [];
  const mailer = {
    configured: opts.configured ?? true,
    failNext: 0,
    sent,
    async send(mail: Mail) {
      if (mailer.failNext > 0) {
        mailer.failNext -= 1;
        throw new Error('SMTP message body failed: 451 try again later');
      }
      sent.push(mail);
    },
  };
  return mailer;
}

const SETTINGS: DcrJanitorSettings = {
  realm: 'saas-stack',
  intervalMinutes: 60,
  abandonedHours: 72,
  inactiveDays: 90,
  dryRun: false,
  maxClients: 5000,
  alertRecipients: [],
  alertPercent: 80,
  protectedClientIds: ['auth-gateway-session-check', 'saas-stack-svc'],
  keycloakUrl: 'https://auth.example.test',
  environment: 'production',
};

let stub: KeycloakStub;
let redis: FakeRedis;
let logs: LogLine[];

beforeEach(() => {
  stub = new KeycloakStub();
  // What every shared realm holds besides MCP clients.
  stub.addClient('example-app');
  stub.addClient('auth-gateway-session-check');
  stub.addClient('account');
  stub.addClient('admin-cli');
  redis = new FakeRedis();
  logs = [];
});

function janitor(
  settings: Partial<DcrJanitorSettings> = {},
  mailer: Mailer | null = null,
): DcrJanitor {
  return new DcrJanitor(
    adapterFor(stub, 'saas-stack'),
    redis,
    mailer,
    recordingLogger(logs),
    { ...SETTINGS, ...settings },
    () => T0,
  );
}

const sessionCountCalls = () => stub.callsTo('GET', /\/(offline-)?session-count$/);
const deleteCalls = () => stub.callsTo('DELETE', /\/clients\//);

describe('isDcrClient', () => {
  const uuid = '3f0c8a52-6f7b-4f7e-9a51-2d4c1e0b9a77';

  it('is a client whose internal id IS its clientId, and a UUID', () => {
    assert.equal(isDcrClient({ id: uuid, clientId: uuid }), true);
  });

  it('is not a client with a human clientId', () => {
    assert.equal(isDcrClient({ id: 'claude-connector', clientId: 'claude-connector' }), false);
  });

  it('is not an admin-created client whose clientId happens to be a UUID', () => {
    assert.equal(isDcrClient({ id: 'a1b2c3d4-0000-4000-8000-000000000001', clientId: uuid }), false);
  });

  it('is never an app client, the session-check client, the service client or a built-in', () => {
    assert.equal(isDcrClient({ id: 'example-app', clientId: 'example-app' }), false);
    assert.equal(isDcrClient({ id: 'account', clientId: 'account' }), false);
    const protectedIds = new Set([uuid]);
    assert.equal(isDcrClient({ id: uuid, clientId: uuid }, protectedIds), false, 'a protected id is protected whatever it looks like');
  });
});

/**
 * A client Keycloak made from a metadata document is shared by everybody who
 * uses that product, so it is not cleaned up for want of use. What must not
 * stay is one the gateway would never let in (keycloak/keycloak#50532).
 */
describe('the DCR janitor and the clients made from metadata documents', () => {
  const LISTED = 'https://chatgpt.com/oauth/client.json';
  const STRAY = 'https://chatgpt.com/oauth/made-up/client.json';
  const documentIds = new Set([LISTED]);
  const clientIds = () => [...stub.clients.keys()];

  it('keeps a listed one for good, and never enters it in its register', async () => {
    stub.addDocumentClient(LISTED);
    const report = await janitor({ documentIds }).runOnce();
    assert.ok(clientIds().includes(LISTED));
    assert.equal(redis.state(LISTED), undefined);
    assert.equal(report?.documents, 1);
    assert.equal(report?.dcr, 0);
    assert.equal(report?.candidates, 0);
    assert.equal(sessionCountCalls().length, 0);
  });

  it('deletes one that is not listed, unless somebody is still signed in with it', async () => {
    stub.addDocumentClient(STRAY);
    const inUse = stub.addDocumentClient('https://agent.example.com/client.json');
    stub.offlineSessions.set(inUse, 1);
    const report = await janitor({ documentIds }).runOnce();
    assert.equal(clientIds().includes(STRAY), false);
    assert.ok(clientIds().includes('https://agent.example.com/client.json'));
    assert.equal(report?.deleted, 1);
    assert.equal(report?.keptActive, 1);
    assert.equal(report?.documents, 1);
    assert.equal(report?.total, 5);
  });

  it('leaves a client whose URL id an operator chose alone', async () => {
    stub.addClient('https://intranet.example.com/');
    await janitor({ documentIds }).runOnce();
    assert.ok(clientIds().includes('https://intranet.example.com/'));
    assert.equal(deleteCalls().length, 0);
  });

  it('keeps the per-run bound and the dry run for them too', async () => {
    for (let i = 0; i < 3; i += 1) stub.addDocumentClient(`https://chatgpt.com/oauth/${i}/client.json`);
    const dry = await janitor({ documentIds, dryRun: true }).runOnce();
    assert.equal(dry?.wouldDelete, 3);
    assert.equal(deleteCalls().length, 0);
    const bounded = await janitor({ documentIds, maxDeletionsPerRun: 2 }).runOnce();
    assert.equal(bounded?.deleted, 2);
    assert.equal(bounded?.deferred, 1);
  });

  it('counts them in the capacity mail beside the registered ones', async () => {
    stub.addDcrClient();
    stub.addDocumentClient(LISTED);
    const mailer = fakeMailer();
    await janitor({ documentIds, maxClients: 6, alertRecipients: ['ops@example.test'] }, mailer as unknown as Mailer).runOnce();
    assert.equal(mailer.sent.length, 1);
    assert.match(mailer.sent[0].text ?? '', /Registered dynamically \(MCP\): +1\n/);
    assert.match(mailer.sent[0].text ?? '', /Made from a metadata document \(MCP\): +1\n/);
  });
});

describe('the DCR janitor', () => {
  it('records a client it sees for the first time, and deletes nothing', async () => {
    const id = stub.addDcrClient();
    const report = await janitor().runOnce();

    assert.ok(report);
    assert.deepEqual(redis.state(id), { firstSeen: T0.toISOString(), lastActive: null });
    assert.equal(report.newlySeen, 1);
    assert.equal(report.deleted, 0);
    assert.equal(sessionCountCalls().length, 0, 'a new client is not even queried');
    assert.equal(deleteCalls().length, 0);
    assert.equal(redis.state('example-app'), undefined, 'only dynamically registered clients are tracked');
  });

  it('deletes a client nobody ever used once ABANDONED_HOURS have passed', async () => {
    const id = stub.addDcrClient();
    redis.remember(id, at(-73 * HOUR));
    const report = await janitor().runOnce();

    assert.equal(stub.clients.has(id), false, 'gone from Keycloak');
    assert.equal(redis.state(id), undefined, 'and from the register');
    assert.equal(report?.deleted, 1);
    assert.equal(report?.candidates, 1);
  });

  it('keeps an abandoned-looking client that holds an offline session, and marks it active', async () => {
    const id = stub.addDcrClient();
    redis.remember(id, at(-73 * HOUR));
    stub.offlineSessions.set(id, 1);
    const report = await janitor().runOnce();

    assert.equal(stub.clients.has(id), true);
    assert.deepEqual(redis.state(id), { firstSeen: at(-73 * HOUR).toISOString(), lastActive: T0.toISOString() });
    assert.equal(report?.keptActive, 1);
    assert.equal(report?.deleted, 0);
  });

  it('keeps a client with an online session too', async () => {
    const id = stub.addDcrClient();
    redis.remember(id, at(-73 * HOUR));
    stub.addSession('user-1', [id]);
    await janitor().runOnce();

    assert.equal(stub.clients.has(id), true);
    assert.equal(redis.state(id)?.lastActive, T0.toISOString());
  });

  it('does not query a never-used client still inside ABANDONED_HOURS', async () => {
    const id = stub.addDcrClient();
    redis.remember(id, at(-71 * HOUR));
    await janitor().runOnce();

    assert.equal(sessionCountCalls().length, 0);
    assert.equal(stub.clients.has(id), true);
  });

  it('deletes a client last active more than INACTIVE_DAYS ago, and does not query one active since', async () => {
    const stale = stub.addDcrClient();
    const recent = stub.addDcrClient();
    redis.remember(stale, at(-200 * DAY), at(-91 * DAY));
    redis.remember(recent, at(-200 * DAY), at(-89 * DAY));
    const report = await janitor().runOnce();

    assert.equal(stub.clients.has(stale), false);
    assert.equal(stub.clients.has(recent), true);
    assert.equal(report?.candidates, 1);
    assert.ok(
      sessionCountCalls().every((c) => !c.path.includes(recent)),
      'the recently active client costs no admin call',
    );
  });

  it('deletes nothing in a dry run, and says what it would have deleted', async () => {
    const id = stub.addDcrClient();
    redis.remember(id, at(-73 * HOUR));
    const report = await janitor({ dryRun: true }).runOnce();

    assert.equal(stub.clients.has(id), true);
    assert.equal(deleteCalls().length, 0);
    assert.ok(redis.state(id), 'its record stays');
    assert.equal(report?.deleted, 0);
    assert.equal(report?.wouldDelete, 1);
    assert.ok(logs.some((l) => l.level === 'info' && /would delete/i.test(l.msg)));
  });

  it('never deletes a client whose session count could not be read, and carries on with the rest', async () => {
    const unsure = stub.addDcrClient();
    const idle = stub.addDcrClient();
    redis.remember(unsure, at(-73 * HOUR));
    redis.remember(idle, at(-73 * HOUR));
    stub.failWhen.push({ method: 'GET', path: new RegExp(`/clients/${unsure}/offline-session-count$`), status: 500 });
    const report = await janitor().runOnce();

    assert.equal(stub.clients.has(unsure), true, 'not deleted on uncertainty');
    assert.ok(redis.state(unsure), 'and still tracked');
    assert.equal(stub.clients.has(idle), false, 'one broken client does not stop the run');
    assert.equal(report?.skippedOnError, 1);
    assert.equal(report?.deleted, 1);
  });

  it('keeps the record of a client whose deletion failed', async () => {
    const id = stub.addDcrClient();
    redis.remember(id, at(-73 * HOUR));
    stub.failWhen.push({ method: 'DELETE', path: new RegExp(`/clients/${id}$`), status: 503 });
    const report = await janitor().runOnce();

    assert.equal(stub.clients.has(id), true);
    assert.ok(redis.state(id));
    assert.equal(report?.skippedOnError, 1);
    assert.equal(report?.deleted, 0);
  });

  it('skips the whole run when Redis is down, without touching Keycloak', async () => {
    const id = stub.addDcrClient();
    redis.remember(id, at(-73 * HOUR));
    redis.down = true;
    const report = await janitor().runOnce();

    assert.equal(report, null);
    assert.equal(stub.calls.length, 0, 'not one admin call');
    assert.equal(stub.clients.has(id), true);
    assert.ok(logs.some((l) => l.level === 'error' && /redis/i.test(l.msg)), 'and it says so');
  });

  it('skips the run while another replica holds the lock, and releases its own lock afterwards', async () => {
    const id = stub.addDcrClient();
    redis.remember(id, at(-73 * HOUR));
    redis.strings.set(DCR_LOCK_KEY, { value: 'another-replica', ttl: 300 });
    assert.equal(await janitor().runOnce(), null);
    assert.equal(stub.calls.length, 0);

    redis.strings.delete(DCR_LOCK_KEY);
    await janitor().runOnce();
    assert.equal(stub.clients.has(id), false);
    assert.equal(redis.strings.has(DCR_LOCK_KEY), false, 'the lock is released when the run is done');
  });

  it('takes the lock for five minutes', async () => {
    let ttl: number | undefined;
    const original = redis.setIfAbsent.bind(redis);
    redis.setIfAbsent = async (key, value, exSeconds) => {
      if (key === DCR_LOCK_KEY) ttl = exSeconds;
      return original(key, value, exSeconds);
    };
    await janitor().runOnce();
    assert.equal(ttl, 300);
  });

  it('runs once at a time in one process', async () => {
    stub.addDcrClient();
    const j = janitor();
    const [first, second] = await Promise.all([j.runOnce(), j.runOnce()]);
    assert.ok(first);
    assert.equal(second, null);
  });

  it('deletes at most 1000 clients in one run and leaves the rest for the next', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 1003; i++) {
      const id = stub.addDcrClient();
      redis.remember(id, at(-73 * HOUR));
      ids.push(id);
    }
    const report = await janitor().runOnce();

    assert.equal(report?.deleted, 1000);
    assert.equal(report?.deferred, 3);
    assert.equal(ids.filter((id) => stub.clients.has(id)).length, 3);
    assert.equal(ids.filter((id) => redis.state(id)).length, 3, 'the three left over are still tracked');
    assert.equal(
      sessionCountCalls().length,
      2 * 1000,
      'the clients over the bound are not queried either',
    );

    const next = await janitor().runOnce();
    assert.equal(next?.deleted, 3);
  });

  it('forgets clients that no longer exist', async () => {
    const live = stub.addDcrClient();
    redis.remember(live, at(-1 * HOUR));
    redis.remember('5b7e9a8c-1d2f-4e3a-9b8c-7d6e5f4a3b2c', at(-10 * DAY));
    const report = await janitor().runOnce();

    assert.equal(redis.state('5b7e9a8c-1d2f-4e3a-9b8c-7d6e5f4a3b2c'), undefined);
    assert.ok(redis.state(live));
    assert.equal(report?.pruned, 1);
  });

  it('never touches a client that is not dynamically registered, whatever the register says about it', async () => {
    const adminMade = stub.addClient('7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f');
    redis.remember('7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f', at(-200 * DAY));
    redis.remember('example-app', at(-200 * DAY));
    await janitor().runOnce();

    assert.equal(stub.clients.get('7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f'), adminMade);
    assert.ok(stub.clients.has('example-app'));
    assert.equal(deleteCalls().length, 0);
    assert.equal(sessionCountCalls().length, 0);
  });

  it('starts nothing when the interval is 0', () => {
    stub.addDcrClient();
    const j = janitor({ intervalMinutes: 0 });
    j.start();
    j.stop();
    assert.equal(stub.calls.length, 0);
    assert.ok(logs.some((l) => /disabled/i.test(l.msg)));
  });

  it('logs one summary line with the numbers an operator reads', async () => {
    const idle = stub.addDcrClient();
    const active = stub.addDcrClient();
    stub.addDcrClient();
    redis.remember(idle, at(-73 * HOUR));
    redis.remember(active, at(-73 * HOUR));
    stub.offlineSessions.set(active, 2);
    stub.addComponent({ name: 'Max Clients Limit', providerId: 'max-clients', subType: 'anonymous', config: { 'max-clients': ['200'] } });
    await janitor().runOnce();

    const summary = logs.find((l) => l.level === 'info' && /cleanup finished/i.test(l.msg));
    assert.ok(summary, 'a summary line');
    const o = summary.obj as Record<string, unknown>;
    // 4 fixed clients + 3 dynamic, one of which was deleted.
    assert.equal(o.total, 6);
    assert.equal(o.dcr, 2);
    assert.equal(o.candidates, 2);
    assert.equal(o.deleted, 1);
    assert.equal(o.keptActive, 1);
    assert.equal(o.cap, 200);
    assert.equal(o.percent, 3);
  });
});

describe('the capacity alert', () => {
  /** A realm with `total` clients, `dcr` of them dynamically registered, and a cap of 10. */
  function realmOf(total: number, dcr: number, cap: number | null = 10): string[] {
    stub = new KeycloakStub();
    for (let i = 0; i < total - dcr; i++) stub.addClient(`app-${i}-app`);
    const ids: string[] = [];
    for (let i = 0; i < dcr; i++) ids.push(stub.addDcrClient());
    if (cap !== null) {
      stub.addComponent({ name: 'Max Clients Limit', providerId: 'max-clients', subType: 'anonymous', config: { 'max-clients': [String(cap)] } });
    }
    return ids;
  }

  const alerting = { alertRecipients: ['ops@example.test', 'oncall@example.test'] };

  it('mails every recipient at the threshold, with the numbers in the subject', async () => {
    realmOf(8, 5);
    const mailer = fakeMailer();
    await janitor(alerting, mailer).runOnce();

    assert.deepEqual(mailer.sent.map((m) => m.to), ['ops@example.test', 'oncall@example.test']);
    const mail = mailer.sent[0];
    assert.equal(mail.subject, '[SaaS Stack] Keycloak realm saas-stack at 80% of its client cap (8/10)');
    assert.equal(mail.headers?.['X-Mail-Template'], 'mcp-dcr-capacity');
    for (const needle of ['saas-stack', '8', '10', '80%', 'MCP_DCR_MAX_CLIENTS', 'MCP_DCR_INACTIVE_DAYS', 'CLIENT_REGISTER', 'keep working', 'https://auth.example.test']) {
      assert.ok(mail.text.includes(needle), `the text names ${needle}`);
    }
    assert.match(mail.text, /Registered dynamically[^\n]*5/);
    assert.match(mail.text, /Deleted by the last cleanup run[^\n]*0/);
    assert.ok(mail.html?.includes('MCP_DCR_MAX_CLIENTS'), 'the HTML part carries the same advice');
    assert.deepEqual(redis.strings.get(DCR_ALERT_KEY)?.ttl, 86_400);
  });

  it('says what the run deleted', async () => {
    const ids = realmOf(10, 6);
    redis.remember(ids[0], at(-73 * HOUR));
    const mailer = fakeMailer();
    await janitor(alerting, mailer).runOnce();

    assert.equal(mailer.sent[0].subject, '[SaaS Stack] Keycloak realm saas-stack at 90% of its client cap (9/10)');
    assert.match(mailer.sent[0].text, /Deleted by the last cleanup run[^\n]*1/);
  });

  it('sends nothing below the threshold', async () => {
    realmOf(7, 5);
    const mailer = fakeMailer();
    await janitor(alerting, mailer).runOnce();
    assert.equal(mailer.sent.length, 0);
  });

  it('sends nothing when the run cleaned the realm back below the threshold', async () => {
    const ids = realmOf(9, 6);
    redis.remember(ids[0], at(-73 * HOUR));
    redis.remember(ids[1], at(-73 * HOUR));
    const mailer = fakeMailer();
    const report = await janitor(alerting, mailer).runOnce();

    assert.equal(report?.total, 7);
    assert.equal(mailer.sent.length, 0);
  });

  it('sends it once in 24 hours', async () => {
    realmOf(9, 5);
    const mailer = fakeMailer();
    const j = janitor(alerting, mailer);
    await j.runOnce();
    await j.runOnce(at(1 * HOUR));
    assert.equal(mailer.sent.length, 2, 'one run, two recipients');

    redis.strings.delete(DCR_ALERT_KEY); // what the 24-hour expiry does
    await j.runOnce(at(25 * HOUR));
    assert.equal(mailer.sent.length, 4);
  });

  it('tries again on the next run when the mail could not be sent', async () => {
    realmOf(9, 5);
    const mailer = fakeMailer();
    mailer.failNext = 2;
    const j = janitor(alerting, mailer);
    await j.runOnce();

    assert.equal(mailer.sent.length, 0);
    assert.equal(redis.strings.has(DCR_ALERT_KEY), false, 'no guard for a mail that did not go');
    assert.ok(logs.some((l) => l.level === 'error' && /alert/i.test(l.msg)));

    await j.runOnce(at(1 * HOUR));
    assert.equal(mailer.sent.length, 2);
    assert.ok(redis.strings.has(DCR_ALERT_KEY));
  });

  it('counts the alert as sent when at least one recipient got it', async () => {
    realmOf(9, 5);
    const mailer = fakeMailer();
    mailer.failNext = 1;
    await janitor(alerting, mailer).runOnce();

    assert.deepEqual(mailer.sent.map((m) => m.to), ['oncall@example.test']);
    assert.ok(redis.strings.has(DCR_ALERT_KEY), 'the reachable recipient is not mailed again every hour');
    assert.ok(logs.some((l) => l.level === 'error' && /alert/i.test(l.msg)), 'the failed one is logged');
  });

  it('sends nothing without recipients', async () => {
    realmOf(9, 5);
    const mailer = fakeMailer();
    await janitor({ alertRecipients: [] }, mailer).runOnce();
    assert.equal(mailer.sent.length, 0);
  });

  it('sends nothing without a configured mailer', async () => {
    realmOf(9, 5);
    const unconfigured = fakeMailer({ configured: false });
    await janitor(alerting, unconfigured).runOnce();
    assert.equal(unconfigured.sent.length, 0);
    await janitor(alerting, null).runOnce();
  });

  it('falls back to MCP_DCR_MAX_CLIENTS when the realm has no Max Clients policy', async () => {
    realmOf(8, 5, null);
    const mailer = fakeMailer();
    await janitor({ ...alerting, maxClients: 10 }, mailer).runOnce();
    assert.equal(mailer.sent[0]?.subject, '[SaaS Stack] Keycloak realm saas-stack at 80% of its client cap (8/10)');
  });

  it('says so when it was a dry run', async () => {
    const ids = realmOf(9, 5);
    redis.remember(ids[0], at(-73 * HOUR));
    const mailer = fakeMailer();
    await janitor({ ...alerting, dryRun: true }, mailer).runOnce();
    assert.match(mailer.sent[0].text, /dry run/i);
  });
});

describe('alertSmtpConfig', () => {
  const base = { host: 'mail.example.test', port: 587, user: 'u', password: 'p', from: 'noreply@example.test', fromName: 'Ops' };

  it('ssl is implicit TLS', () => {
    const c = alertSmtpConfig({ ...base, port: 465, encryption: 'ssl' });
    assert.equal(c.secure, true);
  });

  it('starttls is required, not opportunistic', () => {
    const c = alertSmtpConfig({ ...base, encryption: 'starttls' });
    assert.equal(c.secure, false);
    assert.equal(c.requireTls, true);
  });

  it('none is a relay on a trusted network', () => {
    const c = alertSmtpConfig({ ...base, host: 'mailhog', port: 1025, user: '', password: '', encryption: 'none' });
    assert.equal(c.secure, false);
    assert.equal(c.requireTls, false);
    assert.equal(c.user, undefined, 'an empty user means no AUTH');
    assert.equal(c.host, 'mailhog');
    assert.equal(c.from, 'noreply@example.test');
    assert.equal(c.fromName, 'Ops');
  });
});

describe('markDcrClientActive', () => {
  const ID = '5b0c9a1e-7c1f-4d8e-9a55-0c0ffee00001';
  function mem() {
    const h = new Map<string, string>();
    return {
      h,
      redis: {
        hget: async (_k: string, f: string) => h.get(f) ?? null,
        hset: async (_k: string, f: string, v: string) => { h.set(f, v); },
      },
    };
  }

  it('records a client the janitor has not seen yet as seen and in use now', async () => {
    const { h, redis } = mem();
    const now = new Date('2026-09-25T12:00:00Z');
    await markDcrClientActive(redis, ID, now);
    assert.deepEqual(JSON.parse(h.get(ID)!), { firstSeen: now.toISOString(), lastActive: now.toISOString() });
  });

  it('keeps when it was first seen, and moves lastActive', async () => {
    const { h, redis } = mem();
    h.set(ID, JSON.stringify({ firstSeen: '2026-01-01T00:00:00.000Z', lastActive: null }));
    const now = new Date('2026-09-25T12:00:00Z');
    await markDcrClientActive(redis, ID, now);
    assert.deepEqual(JSON.parse(h.get(ID)!), { firstSeen: '2026-01-01T00:00:00.000Z', lastActive: now.toISOString() });
  });

  it('ignores a client id that no anonymous registration could have produced', async () => {
    const { h, redis } = mem();
    await markDcrClientActive(redis, 'example-app', new Date());
    assert.equal(h.size, 0);
  });
});
