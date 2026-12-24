/**
 * What the gateway keeps an eye on while client metadata documents are on
 * (docs/mcp.md, "Client ID Metadata Documents"): that the realm's policy goes
 * with what Keycloak can do, and that no crowd of clients nobody listed grows.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import type { Mail, Mailer } from '@saas-stack/shared';
import { KeycloakAdapter } from '../src/adapters/keycloak/index.js';
import { cimdClients, type CimdClients } from '../src/services/cimd-clients.js';
import { CimdWatch, MAX_UNLISTED_DOCUMENTS, SET_UP_TRIES, WATCH_AWAY_SECONDS, WATCH_SECONDS } from '../src/services/cimd-watch.js';
import { KeycloakStub } from './keycloak-stub.js';
import { silentLogger } from './harness.js';

const CLAUDE = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const stray = (n: number) => `https://chatgpt.com/oauth/x${n}/client.json`;

function watched(opts: { enabled?: boolean; mail?: 'fails' | 'none'; admin?: boolean } = {}) {
  const stub = new KeycloakStub();
  const clients: CimdClients = cimdClients(opts.enabled ?? true, []);
  const keycloak = new KeycloakAdapter(
    'http://keycloak.test', opts.admin ? 'admin' : undefined, opts.admin ? 'admin-secret' : undefined, silentLogger, 'saas-stack', 'SaaS Stack',
    'svc', 'svc-secret', undefined, false, { fetch: stub.fetch, cimdClients: clients },
  );
  const mails: Mail[] = [];
  const mailer: Mailer = {
    configured: opts.mail !== 'none',
    send: async (mail) => {
      if (opts.mail === 'fails') throw new Error('relay is down');
      mails.push(mail);
    },
  };
  const watch = new CimdWatch(keycloak, clients, mailer, silentLogger, {
    alertRecipients: ['operator@example.test'], keycloakUrl: 'https://auth.example.test',
  });
  const has = (name: string) => stub.clientPolicies.some((p) => p.name === name);
  const flood = (n: number, from = 0) => { for (let i = 0; i < n; i += 1) stub.addDocumentClient(stray(from + i)); };
  return { stub, clients, watch, mails, has, flood };
}

/** Until everything that waits for an answer has it; the timers are the test's. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await new Promise((next) => setImmediate(next));
}

describe('the watch over client metadata documents', () => {
  afterEach(() => mock.timers.reset());

  it('offers documents once the policy is in the realm, and not before', async () => {
    const { watch, has } = watched();
    assert.equal(watch.offered, false);
    assert.equal(await watch.check(), true);
    assert.equal(watch.offered, true);
    assert.equal(has('mcp-cimd'), true);
  });

  // Keycloak without the feature answers every sign-in of a realm that has
  // the policy with a 500.
  it('takes the policy out when Keycloak comes back without the feature, and brings it back with it', async () => {
    const { stub, watch, has } = watched();
    await watch.check();
    stub.cimdFeature = false;
    await watch.check();
    assert.equal(has('mcp-cimd'), false);
    assert.equal(watch.offered, false);
    stub.cimdFeature = true;
    await watch.check();
    assert.equal(has('mcp-cimd'), true);
    assert.equal(watch.offered, true);
  });

  it('switched off, takes out what an earlier start left', async () => {
    const { stub, watch, has } = watched({ enabled: false });
    stub.clientPolicies = [{ name: 'mcp-cimd' }];
    await watch.check();
    assert.equal(has('mcp-cimd'), false);
    assert.equal(watch.offered, false);
  });

  it('says so when Keycloak cannot be asked, and keeps what it knew', async () => {
    const { stub, watch } = watched();
    await watch.check();
    stub.failWhen.push({ method: 'GET', path: /well-known/, status: 503 });
    assert.equal(await watch.check(), false);
    assert.equal(watch.offered, true);
  });

  // On an update this service is replaced before Keycloak, so it can have set
  // up the one that is about to go.
  it('does everything a start does once Keycloak comes back from being away', async () => {
    const { stub, watch } = watched();
    let ups = 0;
    mock.timers.enable({ apis: ['setTimeout'] });
    const down = { method: 'GET', path: /^\/realms\/master$/, status: 503 };
    const asked = () => stub.callsTo('GET', /^\/realms\/master$/).length;
    watch.start(async () => { ups += 1; return watch.check(); }, 'done');

    mock.timers.tick(WATCH_SECONDS * 1000);
    await settle();
    assert.equal(asked(), 1);
    assert.equal(watch.offered, true);
    assert.equal(ups, 0, 'it was there all along');

    stub.failWhen.push(down);
    mock.timers.tick(WATCH_SECONDS * 1000);
    await settle();
    mock.timers.tick(WATCH_AWAY_SECONDS * 1000);
    await settle();
    assert.equal(asked(), 3, 'asked again soon');
    assert.equal(ups, 0);

    stub.failWhen.length = 0;
    mock.timers.tick(WATCH_AWAY_SECONDS * 1000);
    await settle();
    assert.equal(ups, 1);
    mock.timers.tick(WATCH_AWAY_SECONDS * 1000);
    await settle();
    assert.equal(asked(), 4, 'no hurry any more');
    mock.timers.tick(WATCH_SECONDS * 1000);
    await settle();
    assert.equal(asked(), 5);
    assert.equal(ups, 1);

    watch.stop();
    mock.timers.tick(WATCH_SECONDS * 10_000);
    await settle();
    assert.equal(asked(), 5);
  });

  it('sets up a Keycloak that did not answer when this service started', async () => {
    const { watch } = watched();
    let ups = 0;
    mock.timers.enable({ apis: ['setTimeout'] });
    watch.start(async () => { ups += 1; return true; }, 'away');
    mock.timers.tick(WATCH_AWAY_SECONDS * 1000);
    await settle();
    watch.stop();
    assert.equal(ups, 1);
  });

  // On an update Compose replaces Keycloak while this service is still setting
  // up the old one, and a new one can be there before anybody looks.
  it('sets up again what did not get done, and gives up after a few tries', async () => {
    for (const works of [true, false]) {
      const { watch } = watched();
      let ups = 0;
      mock.timers.enable({ apis: ['setTimeout'] });
      watch.start(async () => { ups += 1; return works; }, 'unfinished');
      for (let i = 0; i < SET_UP_TRIES + 3; i += 1) {
        mock.timers.tick(WATCH_SECONDS * 1000);
        await settle();
      }
      watch.stop();
      mock.timers.reset();
      assert.equal(ups, works ? 1 : SET_UP_TRIES);
    }
  });

  it('counts anew when Keycloak has been away in between', async () => {
    const { stub, watch } = watched();
    let ups = 0;
    mock.timers.enable({ apis: ['setTimeout'] });
    watch.start(async () => { ups += 1; return ups > SET_UP_TRIES + 1; }, 'unfinished');
    const wait = async (seconds: number) => { mock.timers.tick(seconds * 1000); await settle(); };
    for (let i = 0; i < SET_UP_TRIES + 1; i += 1) await wait(WATCH_SECONDS);
    assert.equal(ups, SET_UP_TRIES);
    stub.failWhen.push({ method: 'GET', path: /^\/realms\/master$/, status: 503 });
    await wait(WATCH_SECONDS);
    stub.failWhen.length = 0;
    await wait(WATCH_AWAY_SECONDS);
    assert.equal(ups, SET_UP_TRIES + 1);
    await wait(WATCH_SECONDS);
    assert.equal(ups, SET_UP_TRIES + 2, 'this one worked');
    await wait(WATCH_SECONDS);
    watch.stop();
    assert.equal(ups, SET_UP_TRIES + 2);
  });

  // Keycloak 26.8.2 and later refuse a service account without a scope that
  // older ones do not have, and one can take the place of the other unseen.
  it('gives the service account what it needs when the calls fail', async () => {
    const { stub, watch } = watched({ admin: true });
    const provisioned = () => stub.callsTo('GET', /\/admin\/realms\/master\/client-scopes$/).length;
    await watch.look();
    assert.equal(provisioned(), 0);
    stub.failWhen.push({ method: 'GET', path: /client-policies/, status: 401 });
    await watch.look();
    assert.equal(provisioned(), 0);
    stub.failWhen.length = 0;
    await watch.look();
    assert.equal(provisioned(), 1);
    await watch.look();
    assert.equal(provisioned(), 1);
  });
});

/**
 * The gateway judges every request before Keycloak does. Should one get past
 * it all the same, Keycloak keeps a client for each URL it is sent, counts
 * them against the cap for registrations, and nothing would stop the next.
 */
describe('clients made from documents nobody listed', () => {
  it('a few of them, as an entry taken off the list leaves them, change nothing', async () => {
    const { stub, watch, mails, has, flood } = watched();
    await watch.check();
    flood(MAX_UNLISTED_DOCUMENTS);
    await watch.check();
    assert.equal(has('mcp-cimd'), true);
    assert.equal(watch.offered, true);
    assert.equal(stub.clients.size, MAX_UNLISTED_DOCUMENTS, 'the hourly cleanup takes those');
    assert.equal(mails.length, 0);
  });

  it('a crowd of them switches documents off, everywhere, and is deleted', async () => {
    const { stub, clients, watch, mails, has, flood } = watched();
    await watch.check();
    stub.addClient('example-app');
    const own = stub.addClient('https://intranet.example.com/');
    const claude = stub.addDocumentClient(CLAUDE);
    const registered = stub.addDcrClient();
    flood(300);

    await watch.check();
    assert.equal(has('mcp-cimd'), false, 'Keycloak takes no document any more');
    assert.equal(has('mcp-dcr-pkce'), true, 'and clients may still register');
    assert.equal(clients.enabled, false, 'the sign-in door refuses them');
    assert.equal(watch.offered, false, 'discovery does not offer them');
    assert.deepEqual([...stub.clients.values()].sort(), [stub.clients.get('example-app'), own, claude, registered].sort());
    assert.equal(mails.length, 1);
    assert.match(mails[0].subject, /metadata document/);
    assert.match(mails[0].text, /auth\.example\.test/);
    assert.match(mails[0].text, new RegExp(`more than ${MAX_UNLISTED_DOCUMENTS} clients`));

    // The next looks delete what still came in, and do not write again.
    flood(3, 1000);
    await watch.check();
    assert.equal(stub.clients.size, 4);
    assert.equal(mails.length, 1);
    assert.equal(watch.offered, false);
    assert.equal(has('mcp-cimd'), false);
  });

  // The list can be long and slow; every sign-in fails while the policy stays.
  it('takes the policy out although the clients cannot be listed', async () => {
    const { stub, watch, has } = watched();
    await watch.check();
    stub.cimdFeature = false;
    stub.failWhen.push({ method: 'GET', path: /\/clients$/, status: 500 });
    assert.equal(await watch.check(), false, 'and looks again');
    assert.equal(has('mcp-cimd'), false);
    assert.equal(watch.offered, false);
  });

  it('one somebody is signed in with is kept', async () => {
    const { stub, watch, flood } = watched();
    flood(MAX_UNLISTED_DOCUMENTS + 1);
    stub.addSession('user-1', [stray(4)]);
    stub.offlineSessions.set(stub.clients.get(stray(5))!, 1);
    await watch.check();
    assert.deepEqual([...stub.clients.keys()].sort(), [stray(4), stray(5)]);
  });

  it('are deleted by nobody who cannot tell whether they are in use', async () => {
    const { stub, watch, has, flood } = watched();
    flood(MAX_UNLISTED_DOCUMENTS + 1);
    stub.failWhen.push({ method: 'GET', path: /client-session-stats/, status: 500 });
    assert.equal(await watch.check(), false, 'and it is tried again');
    assert.equal(has('mcp-cimd'), false, 'but no more of them come in');
    assert.equal(stub.clients.size, MAX_UNLISTED_DOCUMENTS + 1);
  });

  it('switch documents off even when the mail about it cannot go out', async () => {
    for (const mail of ['fails', 'none'] as const) {
      const { stub, watch, has, flood } = watched({ mail });
      flood(MAX_UNLISTED_DOCUMENTS + 1);
      assert.equal(await watch.check(), true);
      assert.equal(has('mcp-cimd'), false);
      assert.equal(stub.clients.size, 0);
    }
  });
});
