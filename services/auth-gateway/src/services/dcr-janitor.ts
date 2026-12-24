import { randomUUID } from 'node:crypto';
import type { Logger, Mail, Mailer, RedisClient, SmtpConfig } from '@saas-stack/shared';
import type { RealmClient } from '../adapters/keycloak/index.js';

/**
 * Keeps the shared realm's register of dynamically registered MCP clients
 * bounded (docs/mcp.md, "Keeping the client register bounded").
 *
 * Anonymous DCR creates a Keycloak client for every connector anyone ever
 * adds, and nothing ever removes one: an MCP client that registers, is tried
 * once and forgotten stays in the realm for good. Keycloak's Max Clients
 * policy counts every client in the realm, so the pile-up ends in every new
 * registration being refused, for every app on the stack at once.
 *
 * So a sweep deletes the ones nobody uses. What it has to know, Keycloak does
 * not keep: a client carries no creation time, and "in use" is only visible
 * as the sessions it holds at the moment somebody asks. The janitor therefore
 * keeps its own register in Redis — when it first saw each client, and when
 * it last saw one in use — and deletes a client only when that register and a
 * fresh session count agree that nobody is using it.
 *
 * DELETING IS NOT FREE. A connector whose client was deleted server-side does
 * not recover by itself (claude.ai never re-registers); its user has to remove
 * and re-add it. Every rule below leans towards keeping a client: anything the
 * janitor does not know for certain — a failed Keycloak call, Redis being
 * down, a client it has not seen before — ends in the client being kept.
 *
 * A client made from a metadata document (`cimd-clients.ts`) is not one per
 * connector but one per product, so a listed one is never deleted. One that
 * is not listed is: Keycloak keeps those for good otherwise.
 *
 * After each run it measures the realm against its cap and mails the operator
 * when the realm is close to it, because what happens AT the cap — every new
 * connector failing to register, for every app — is invisible from the stack
 * until customers report it.
 */

/** clientId -> JSON `{firstSeen, lastActive}`: the janitor's own register. */
export const DCR_STATE_KEY = 'mcp:dcr:clients';
/** Held for the length of one run, so two replicas never sweep at once. */
export const DCR_LOCK_KEY = 'mcp:dcr:lock';

/** Set for 24 hours once a capacity alert went out, so the operator gets one a day. */
export const DCR_ALERT_KEY = 'mcp:dcr:alert';

const LOCK_SECONDS = 300;
const ALERT_SECONDS = 86_400;

/**
 * Never delete more than this in one run. A mistake in the rules, or a
 * register that was lost and rebuilt, should cost at most one run's worth of
 * clients before somebody reads the log; the rest wait for the next run.
 */
export const MAX_DELETIONS_PER_RUN = 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Keycloak's own clients. None of them can look like a dynamically registered
 * one, so this list is defence in depth rather than the rule.
 */
const KEYCLOAK_BUILT_IN_CLIENTS = [
  'account',
  'account-console',
  'admin-cli',
  'broker',
  'realm-management',
  'security-admin-console',
];

/**
 * Was this client created by anonymous dynamic registration?
 *
 * Keycloak gives a client registered through DCR its generated UUID as BOTH
 * its internal id and its clientId (verified on 26.7.3). A client created
 * through the admin API gets a separate generated internal id, and the stack
 * names its own clients (`<appId>-app`, `auth-gateway-session-check`). So:
 * the two ids equal, AND a UUID. The protected names are checked first, as
 * defence in depth: the rule alone already excludes all of them.
 */
export function isDcrClient(client: RealmClient, protectedClientIds: ReadonlySet<string> = new Set()): boolean {
  const { id, clientId } = client;
  if (protectedClientIds.has(clientId) || KEYCLOAK_BUILT_IN_CLIENTS.includes(clientId) || clientId.endsWith('-app')) {
    return false;
  }
  return id === clientId && UUID.test(clientId);
}

/** What the janitor needs from Keycloak. The Keycloak adapter is one. */
export interface DcrClientRegistry {
  listRealmClients(tenantId: string): Promise<RealmClient[]>;
  clientSessionCounts(tenantId: string, internalId: string): Promise<{ online: number; offline: number }>;
  deleteClientByInternalId(tenantId: string, internalId: string): Promise<void>;
  anonymousMaxClients(tenantId: string): Promise<number | null>;
}

/** What the janitor needs from Redis. */
export type DcrJanitorRedis = Pick<RedisClient, 'get' | 'set' | 'setIfAbsent' | 'delIfValue' | 'hgetall' | 'hset' | 'hdel'>;

export interface DcrJanitorSettings {
  /** The shared realm. The janitor only exists in shared-realm mode. */
  realm: string;
  /** `MCP_DCR_CLEANUP_INTERVAL_MINUTES`; 0 disables the janitor. */
  intervalMinutes: number;
  /** `MCP_DCR_ABANDONED_HOURS`: how long a client never seen in use is kept. */
  abandonedHours: number;
  /** `MCP_DCR_INACTIVE_DAYS`: how long a client is kept after it was last seen in use. */
  inactiveDays: number;
  /** `MCP_DCR_CLEANUP_DRY_RUN`: log what would be deleted, delete nothing. */
  dryRun: boolean;
  /** `MCP_DCR_MAX_CLIENTS`: the cap to measure against when the realm has no Max Clients policy. */
  maxClients: number;
  /** `MCP_DCR_ALERT_EMAIL`: who is mailed when the realm nears its cap. Empty: nobody. */
  alertRecipients: string[];
  /** `MCP_DCR_ALERT_PERCENT`: how full the realm is, in percent of its cap, before anyone is mailed. */
  alertPercent: number;
  /** Where this stack's Keycloak answers, so an operator with more than one stack knows which one wrote. */
  keycloakUrl?: string;
  environment?: string;
  /** Clients never touched, whatever they look like: the session-check client and the service client. */
  protectedClientIds?: string[];
  /** The client metadata documents that may sign in; a client made from any other is deleted. */
  documentIds?: ReadonlySet<string>;
  /** Overrides MAX_DELETIONS_PER_RUN. */
  maxDeletionsPerRun?: number;
}

/** What one run found and did. */
export interface DcrJanitorReport {
  realm: string;
  /** Every client in the realm after this run: what the Max Clients policy counts. */
  total: number;
  /** Of them, dynamically registered. */
  dcr: number;
  /** Of them, made by Keycloak from a client metadata document. */
  documents: number;
  /** Seen for the first time: recorded, never queried or deleted on this run. */
  newlySeen: number;
  /** Past their window, or made from a document that is not listed: `keptActive + deleted + wouldDelete + skippedOnError + deferred`. */
  candidates: number;
  deleted: number;
  /** Dry run only: what would have been deleted. */
  wouldDelete: number;
  /** Found holding a session, and marked active. */
  keptActive: number;
  /** A Keycloak call for the client failed, so it was kept. */
  skippedOnError: number;
  /** Past the per-run bound: left for the next run, not even queried. */
  deferred: number;
  /** Register entries dropped because their client no longer exists. */
  pruned: number;
  cap: number;
  /** Where `cap` came from: the realm's anonymous Max Clients policy, or MCP_DCR_MAX_CLIENTS. */
  capSource: 'policy' | 'env';
  /** `total` as a share of `cap`, in percent, to one decimal. */
  percent: number;
  dryRun: boolean;
}

interface ClientRecord {
  firstSeen: string;
  lastActive: string | null;
}

/** A register entry, or null when there is none or it cannot be read (which counts as a first sighting). */
function parseRecord(raw: string | undefined): ClientRecord | null {
  if (raw === undefined) return null;
  try {
    const value = JSON.parse(raw) as Partial<ClientRecord>;
    if (typeof value.firstSeen !== 'string' || Number.isNaN(Date.parse(value.firstSeen))) return null;
    const lastActive =
      typeof value.lastActive === 'string' && !Number.isNaN(Date.parse(value.lastActive)) ? value.lastActive : null;
    return { firstSeen: value.firstSeen, lastActive };
  } catch {
    return null;
  }
}

/**
 * Record that a dynamically registered client was just used.
 *
 * The janitor only sees an online session while it exists — about half an
 * hour after the last use — so a client used once, briefly, would look
 * abandoned at its next check and be deleted, stranding the connector that
 * still holds its id (claude.ai never registers again on its own). Every
 * sign-in that follows discovery passes the gateway's MCP gate, which calls
 * this as it hands the browser to Keycloak.
 *
 * Only an id an anonymous registration could have produced is recorded; the
 * janitor decides what it may delete, this only says "in use".
 */
export async function markDcrClientActive(
  redis: Pick<RedisClient, 'hget' | 'hset'>,
  clientId: string,
  now: Date = new Date(),
): Promise<void> {
  if (!UUID.test(clientId)) return;
  const existing = parseRecord((await redis.hget(DCR_STATE_KEY, clientId)) ?? undefined);
  const record: ClientRecord = {
    firstSeen: existing?.firstSeen ?? now.toISOString(),
    lastActive: now.toISOString(),
  };
  await redis.hset(DCR_STATE_KEY, clientId, JSON.stringify(record));
}

export class DcrJanitor {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly protectedClientIds: ReadonlySet<string>;

  constructor(
    private readonly registry: DcrClientRegistry,
    private readonly redis: DcrJanitorRedis,
    /** The operator's relay for the capacity alert; null, or unconfigured, sends none. */
    private readonly mailer: Mailer | null,
    private readonly logger: Logger,
    private readonly settings: DcrJanitorSettings,
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.protectedClientIds = new Set(settings.protectedClientIds ?? []);
  }

  /**
   * Start the sweep. `MCP_DCR_CLEANUP_INTERVAL_MINUTES=0` disables it, the
   * same convention as paygate's reminder sweep. Replicas need no such care:
   * the Redis lock lets one of them run at a time.
   */
  start(): void {
    const minutes = this.settings.intervalMinutes;
    if (minutes <= 0) {
      this.logger.info('MCP client cleanup is disabled (MCP_DCR_CLEANUP_INTERVAL_MINUTES=0)');
      return;
    }

    this.timer = setInterval(() => {
      void this.runOnce();
    }, minutes * 60_000);
    // A cleanup sweep is no reason to keep the process alive.
    this.timer.unref?.();

    this.logger.info(
      {
        intervalMinutes: minutes,
        abandonedHours: this.settings.abandonedHours,
        inactiveDays: this.settings.inactiveDays,
        dryRun: this.settings.dryRun,
        alert: this.settings.alertRecipients.length > 0 && Boolean(this.mailer?.configured),
      },
      'MCP client cleanup scheduled',
    );
    if (this.settings.alertRecipients.length > 0 && !this.mailer?.configured) {
      this.logger.warn(
        'MCP_DCR_ALERT_EMAIL is set but KEYCLOAK_SMTP_HOST / KEYCLOAK_MAIL_FROM are not; no capacity alert can be sent',
      );
    }
    // One pass at startup, so a gateway that restarts more often than the
    // interval still gets round to it.
    void this.runOnce();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * One full pass. Never throws; safe to call from a timer or a test.
   * Null when the run did not happen: another run still going, another
   * replica holding the lock, Redis unavailable, or Keycloak failing before
   * anything could be decided.
   */
  async runOnce(now: Date = this.clock()): Promise<DcrJanitorReport | null> {
    if (this.running) {
      this.logger.warn('MCP client cleanup is still running; skipping this tick');
      return null;
    }
    this.running = true;
    try {
      return await this.locked(now);
    } catch (err) {
      this.logger.error({ err }, 'MCP client cleanup failed; nothing more was deleted');
      return null;
    } finally {
      this.running = false;
    }
  }

  /** The run, under the Redis lock that keeps replicas from sweeping at once. */
  private async locked(now: Date): Promise<DcrJanitorReport | null> {
    const token = randomUUID();
    let acquired: boolean;
    try {
      acquired = await this.redis.setIfAbsent(DCR_LOCK_KEY, token, LOCK_SECONDS);
    } catch (err) {
      // Fail safe: the register the rules depend on lives in Redis. Without
      // it every client would look new, or every client would look old, and
      // neither is a reason to delete anything.
      this.logger.error({ err }, 'MCP client cleanup skipped: Redis is unavailable');
      return null;
    }
    if (!acquired) {
      this.logger.info('MCP client cleanup skipped: another replica is running it');
      return null;
    }

    try {
      const report = await this.sweep(now);
      // Under the lock too, so two replicas never both decide to mail.
      await this.alertIfNearCap(report, now);
      return report;
    } finally {
      try {
        await this.redis.delIfValue(DCR_LOCK_KEY, token);
      } catch (err) {
        this.logger.warn({ err }, 'Could not release the MCP client cleanup lock; it expires on its own');
      }
    }
  }

  private async sweep(now: Date): Promise<DcrJanitorReport> {
    const { realm, dryRun } = this.settings;
    const nowMs = now.getTime();
    const abandonedMs = this.settings.abandonedHours * 3_600_000;
    const inactiveMs = this.settings.inactiveDays * 86_400_000;
    const bound = this.settings.maxDeletionsPerRun ?? MAX_DELETIONS_PER_RUN;

    // The whole list first, then the decisions: deleting while paging would
    // shift the pages under the listing.
    const clients = await this.registry.listRealmClients(realm);
    const dcrClients = clients.filter((c) => isDcrClient(c, this.protectedClientIds));
    const documentClients = clients.filter((c) => c.fromDocument);
    const register = await this.redis.hgetall(DCR_STATE_KEY);
    let dcrDeleted = 0;
    let documentsDeleted = 0;

    const report: DcrJanitorReport = {
      realm,
      total: clients.length,
      dcr: dcrClients.length,
      documents: documentClients.length,
      newlySeen: 0,
      candidates: 0,
      deleted: 0,
      wouldDelete: 0,
      keptActive: 0,
      skippedOnError: 0,
      deferred: 0,
      pruned: 0,
      cap: this.settings.maxClients,
      capSource: 'env',
      percent: 0,
      dryRun,
    };

    for (const client of dcrClients) {
      const record = parseRecord(register[client.clientId]);
      if (!record) {
        // Keycloak keeps no registration time, so the clock starts when the
        // janitor first sees the client. A client is never judged on the run
        // that discovers it.
        await this.redis.hset(
          DCR_STATE_KEY,
          client.clientId,
          JSON.stringify({ firstSeen: now.toISOString(), lastActive: null } satisfies ClientRecord),
        );
        report.newlySeen += 1;
        continue;
      }

      // Never seen in use: judged against ABANDONED_HOURS from when it was
      // first seen. Seen in use: against INACTIVE_DAYS from when it last was.
      // A client inside its window costs no admin call at all, which is what
      // keeps a run's Keycloak traffic proportional to the candidates rather
      // than to the realm.
      const since = Date.parse(record.lastActive ?? record.firstSeen);
      const window = record.lastActive ? inactiveMs : abandonedMs;
      if (nowMs - since < window) continue;

      const outcome = await this.deleteIfIdle(client, { firstSeen: record.firstSeen, lastActive: record.lastActive }, report, bound);
      if (outcome === 'active') {
        await this.redis.hset(
          DCR_STATE_KEY,
          client.clientId,
          JSON.stringify({ firstSeen: record.firstSeen, lastActive: now.toISOString() } satisfies ClientRecord),
        );
      } else if (outcome === 'deleted') {
        dcrDeleted += 1;
        try {
          await this.redis.hdel(DCR_STATE_KEY, [client.clientId]);
        } catch (err) {
          // The client is gone; its record is dropped as vanished next run.
          this.logger.warn({ err, clientId: client.clientId }, 'Could not drop the record of a deleted MCP client');
        }
      }
    }

    // Clients made from metadata documents the gateway does not let in: an
    // entry the operator took off the list, or one that got past the edge.
    // Nobody can sign in with them, so there is no window to wait for. The
    // listed ones stay for good: each is one client for everybody.
    for (const client of documentClients) {
      if (this.settings.documentIds?.has(client.clientId) || this.protectedClientIds.has(client.clientId)) continue;
      if ((await this.deleteIfIdle(client, { reason: 'metadata document not listed' }, report, bound)) === 'deleted') documentsDeleted += 1;
    }

    // Records of clients the realm no longer has: deleted by this janitor on
    // a run whose clean-up failed, by an operator, or by an app's revocation.
    const present = new Set(dcrClients.map((c) => c.clientId));
    const vanished = Object.keys(register).filter((clientId) => !present.has(clientId));
    if (vanished.length > 0) {
      await this.redis.hdel(DCR_STATE_KEY, vanished);
      report.pruned = vanished.length;
    }

    report.total = clients.length - report.deleted;
    report.dcr = dcrClients.length - dcrDeleted;
    report.documents = documentClients.length - documentsDeleted;

    try {
      const policyCap = await this.registry.anonymousMaxClients(realm);
      if (policyCap !== null) {
        report.cap = policyCap;
        report.capSource = 'policy';
      }
    } catch (err) {
      this.logger.warn({ err }, "Could not read the realm's Max Clients policy; measuring against MCP_DCR_MAX_CLIENTS");
    }
    report.percent = report.cap > 0 ? Math.round((report.total / report.cap) * 1000) / 10 : 100;

    this.logger.info(
      { ...report },
      dryRun ? 'MCP client cleanup finished (dry run: nothing deleted)' : 'MCP client cleanup finished',
    );
    return report;
  }

  /**
   * Delete one client nobody is signed in with, within the run's bound, and
   * count what happened. `active`: it holds a session. `kept`: the bound, a dry
   * run or a failed call; anything not known for certain ends here.
   */
  private async deleteIfIdle(
    client: RealmClient,
    facts: Record<string, unknown>,
    report: DcrJanitorReport,
    bound: number,
  ): Promise<'deleted' | 'active' | 'kept'> {
    const { realm, dryRun } = this.settings;
    report.candidates += 1;
    if (report.deleted + report.wouldDelete >= bound) {
      report.deferred += 1;
      return 'kept';
    }

    let sessions: { online: number; offline: number };
    try {
      sessions = await this.registry.clientSessionCounts(realm, client.id);
    } catch (err) {
      // Not knowing whether a client is in use is not knowing that it is
      // not. Kept, and asked again next run.
      this.logger.warn({ err, clientId: client.clientId }, 'Could not read the sessions of an MCP client; keeping it');
      report.skippedOnError += 1;
      return 'kept';
    }
    if (sessions.online > 0 || sessions.offline > 0) {
      report.keptActive += 1;
      return 'active';
    }

    const idle = { clientId: client.clientId, ...facts };
    if (dryRun) {
      this.logger.info(idle, 'MCP client cleanup (dry run) would delete an unused client');
      report.wouldDelete += 1;
      return 'kept';
    }
    try {
      await this.registry.deleteClientByInternalId(realm, client.id);
    } catch (err) {
      this.logger.warn({ err, clientId: client.clientId }, 'Could not delete an unused MCP client; keeping its record');
      report.skippedOnError += 1;
      return 'kept';
    }
    report.deleted += 1;
    this.logger.info(idle, 'Deleted an unused MCP client');
    return 'deleted';
  }

  /**
   * Mail the operator when the realm, after this run, holds `alertPercent` of
   * its cap or more. Once in 24 hours: the guard key is set only after a mail
   * went out, so a relay that failed is simply tried again on the next run.
   * A run that cleaned the realm back below the threshold sends nothing.
   * Never throws: an alert that cannot go out must not end a run.
   */
  private async alertIfNearCap(report: DcrJanitorReport, now: Date): Promise<void> {
    const { alertRecipients, alertPercent } = this.settings;
    if (alertRecipients.length === 0 || !this.mailer?.configured) return;
    // In integers, so "at the threshold" means at it and not "rounds up to it".
    if (report.total * 100 < alertPercent * report.cap) return;

    try {
      if (await this.redis.get(DCR_ALERT_KEY)) return;
    } catch (err) {
      this.logger.warn({ err }, 'Could not check when the MCP client capacity alert last went out; not sending it now');
      return;
    }

    const mail = capacityAlert(report, this.settings);
    let delivered = 0;
    for (const to of alertRecipients) {
      try {
        await this.mailer.send({ ...mail, to });
        delivered += 1;
      } catch (err) {
        // The domain, not the address: a log is not a directory of who was
        // written to (audit F-17), the same rule the mailer keeps.
        this.logger.error(
          { err, toDomain: to.slice(to.lastIndexOf('@') + 1) },
          'Could not send the MCP client capacity alert to one recipient',
        );
      }
    }
    if (delivered === 0) {
      this.logger.error(
        { total: report.total, cap: report.cap },
        'The MCP client capacity alert reached nobody; it is tried again on the next run',
      );
      return;
    }

    // One recipient who got it is enough to stop the hourly repeat: holding
    // back for an address that keeps failing would mail everyone else every
    // hour instead.
    try {
      await this.redis.set(DCR_ALERT_KEY, now.toISOString(), ALERT_SECONDS);
    } catch (err) {
      this.logger.warn({ err }, 'Could not record that the MCP client capacity alert went out; it may go out again next run');
    }
    this.logger.warn(
      { realm: report.realm, total: report.total, cap: report.cap, percent: report.percent, recipients: delivered },
      'The realm is near its MCP client cap; the operator was mailed',
    );
  }
}

/**
 * The alert mailer's transport, from the gateway's KEYCLOAK_SMTP_* settings:
 * the operator's own relay, the one Keycloak already sends verification mail
 * through. The encryption names are Keycloak's; the mailer's are not.
 */
export function alertSmtpConfig(env: {
  host: string;
  port: number;
  encryption: 'none' | 'starttls' | 'ssl';
  user: string;
  password: string;
  from: string;
  fromName: string;
}): Partial<SmtpConfig> {
  return {
    host: env.host,
    port: env.port,
    // `ssl` is implicit TLS. `starttls` is REQUIRED rather than
    // opportunistic: the relay gets the AUTH credential next. `none` is a
    // relay on a trusted network, MailHog on a laptop.
    secure: env.encryption === 'ssl',
    requireTls: env.encryption === 'starttls',
    user: env.user || undefined,
    password: env.password || undefined,
    from: env.from,
    fromName: env.fromName || undefined,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * The operator alert, in English: it goes to whoever runs this open-source
 * stack, not to a customer. The HTML part is built from the same sentences as
 * the plain text, so the two cannot say different things.
 */
function capacityAlert(report: DcrJanitorReport, settings: DcrJanitorSettings): Omit<Mail, 'to'> {
  const { realm, total, cap, dcr } = report;
  const shown = cap > 0 ? Math.floor((total * 100) / cap) : 100;
  const where = [settings.keycloakUrl, settings.environment ? `(${settings.environment})` : '']
    .filter(Boolean)
    .join(' ');

  const deleted = report.dryRun
    ? `0 (dry run: it would have deleted ${report.wouldDelete})`
    : String(report.deleted);
  const capFrom = report.capSource === 'policy'
    ? "the realm's anonymous Max Clients policy"
    : 'MCP_DCR_MAX_CLIENTS; the realm has no Max Clients policy';
  const facts: Array<[string, string]> = [];
  if (where) facts.push(['Stack', where]);
  facts.push(
    ['Clients in the realm', String(total)],
    ['Registered dynamically (MCP)', String(dcr)],
    ['Made from a metadata document (MCP)', String(report.documents)],
    ['Cap', `${cap} (${capFrom})`],
    ['Deleted by the last cleanup run', deleted],
  );
  if (report.deferred > 0) facts.push(['Left for the next run (per-run bound)', String(report.deferred)]);

  const opening =
    `The Keycloak realm "${realm}" holds ${total} clients against a cap of ${cap}: ${shown}%, ` +
    `at or above the alert threshold of ${settings.alertPercent}%.`;
  const consequence =
    "Keycloak counts every client in the realm against the cap: the apps' own, its built-ins and every MCP " +
    `client ever registered. Once the realm holds ${cap}, Keycloak refuses every new anonymous client ` +
    'registration, so every MCP client that connects to any app on this realm for the first time fails, for all ' +
    'apps at once. Clients that are already registered keep working.';
  const levers = [
    "Raise MCP_DCR_MAX_CLIENTS on the auth-gateway and restart it; the gateway raises the realm's policy when it " +
      "starts. An app's mcp.dcr.maxClients can raise the cap too, never lower it.",
    `Lower MCP_DCR_INACTIVE_DAYS (now ${settings.inactiveDays}) so the cleanup deletes clients nobody has used ` +
      `sooner; MCP_DCR_ABANDONED_HOURS (now ${settings.abandonedHours}) does the same for clients that were never ` +
      'used. Mind that deleting a client strands a connector that still holds its id: its user has to remove and ' +
      're-add it.',
    'Check for registration abuse: a count that climbs faster than your users add connectors usually means ' +
      "someone registering clients in a loop. Keycloak's events show every registration (event type " +
      'CLIENT_REGISTER, with the IP address) if event logging is enabled on the realm; registration is ' +
      'rate-limited in Traefik (the keycloak-dcr router).',
  ];
  const footer =
    `You get this mail at most once every 24 hours while the realm stays at or above ${settings.alertPercent}% ` +
    "of its cap. It is sent by the auth-gateway's MCP client cleanup; MCP_DCR_ALERT_EMAIL chooses who gets it " +
    'and MCP_DCR_ALERT_PERCENT when.';

  const width = Math.max(...facts.map(([label]) => label.length)) + 2;
  const text = [
    opening,
    '',
    ...facts.map(([label, value]) => `${`${label}:`.padEnd(width)}${value}`),
    '',
    'What happens at the cap',
    consequence,
    '',
    'What you can do',
    ...levers.map((lever) => `- ${lever}`),
    '',
    footer,
    '',
  ].join('\n');

  const html = [
    '<!doctype html><html><body style="font-family:sans-serif;font-size:14px;line-height:1.5;color:#1f2937">',
    `<p>${escapeHtml(opening)}</p>`,
    '<table style="border-collapse:collapse">',
    ...facts.map(
      ([label, value]) =>
        `<tr><td style="padding:2px 16px 2px 0;color:#6b7280">${escapeHtml(label)}</td>` +
        `<td style="padding:2px 0"><strong>${escapeHtml(value)}</strong></td></tr>`,
    ),
    '</table>',
    '<h3>What happens at the cap</h3>',
    `<p>${escapeHtml(consequence)}</p>`,
    '<h3>What you can do</h3>',
    `<ul>${levers.map((lever) => `<li>${escapeHtml(lever)}</li>`).join('')}</ul>`,
    `<p style="color:#6b7280;font-size:12px">${escapeHtml(footer)}</p>`,
    '</body></html>',
  ].join('\n');

  return {
    subject: `[SaaS Stack] Keycloak realm ${realm} at ${shown}% of its client cap (${total}/${cap})`,
    text,
    html,
    headers: { 'X-Mail-Template': 'mcp-dcr-capacity' },
  };
}
