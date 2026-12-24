import type { Logger, Mailer } from '@saas-stack/shared';
import type { RealmClient } from '../adapters/keycloak/index.js';
import type { CimdClients } from './cimd-clients.js';

/**
 * Keeps client metadata documents in step with the Keycloak that is running,
 * and closes them when clients appear that nobody listed (docs/mcp.md, "Client
 * ID Metadata Documents").
 *
 * THE POLICY AND KEYCLOAK'S FEATURE GO TOGETHER. A Keycloak without the
 * feature that finds the realm's policy for it answers every sign-in of every
 * app with a 500. Which Keycloak runs is not this service's to say: it can be
 * recreated, changed or taken back to an older version on its own. So this
 * asks, twice a minute and at once when Keycloak has been away, and writes the
 * policy or takes it out.
 *
 * A KEYCLOAK THAT HAS BEEN AWAY MAY BE ANOTHER ONE. On an update this service
 * starts first and can meet the old Keycloak; what it set up there may not be
 * enough for the new one, which from 26.8.2 on refuses a service account
 * without a scope older ones do not have. So everything a start does is done
 * again when Keycloak comes back, and also when part of it failed: the old
 * Keycloak may have gone in the middle of it, and the new one can be up before
 * anybody looked.
 *
 * THE SECOND LINE BEHIND THE SIGN-IN DOOR. Keycloak keeps a client for every
 * document it was ever pointed at and counts it against the cap for dynamic
 * registrations. `checkAuthorizationRequest` lets it be pointed at the listed
 * ones only. If something gets past that one day, what shows is a crowd of
 * clients for documents nobody listed. Then documents are switched off: no
 * more can come, the crowd is deleted, and MCP clients register as they did
 * before. They stay off until this service is restarted, because the way in
 * has to be found first.
 */

/** How often it looks. */
export const WATCH_SECONDS = 30;
/** How often it looks for a Keycloak that is away. */
export const WATCH_AWAY_SECONDS = 3;
/** How often a set-up that does not get done is tried, one look after the other. */
export const SET_UP_TRIES = 3;

/**
 * More clients than this for documents that are not listed is no leftover of a
 * shortened list. The hourly cleanup (`dcr-janitor.ts`) takes the few below it.
 */
export const MAX_UNLISTED_DOCUMENTS = 25;

/** What the watch needs from Keycloak. The Keycloak adapter is one. */
export interface DocumentClientRegistry {
  answers(): Promise<boolean>;
  ensureServiceAccount(): Promise<void>;
  ensureMcpDocumentClients(): Promise<boolean>;
  /** Those made from a document that is not listed; with `enough`, at least that many of them if there are. */
  unlistedDocumentClients(enough?: number): Promise<RealmClient[]>;
  /** The internal ids of the clients anybody holds a session with, offline ones included. */
  clientsWithSessions(): Promise<ReadonlySet<string>>;
  deleteDocumentClient(client: RealmClient): Promise<void>;
}

export interface CimdWatchSettings {
  /** Who is mailed when it switches documents off: MCP_DCR_ALERT_EMAIL. Empty: nobody. */
  alertRecipients: readonly string[];
  /** Where this stack's Keycloak answers, so an operator with more than one stack knows which one wrote. */
  keycloakUrl?: string;
}

export class CimdWatch {
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private works: boolean | null = null;
  private tripped = false;
  private away = false;
  private failed = false;
  private setUp: () => Promise<boolean> = async () => true;
  /** How many more looks set the realm up. */
  private setUpsLeft = 0;

  constructor(
    private readonly registry: DocumentClientRegistry,
    private readonly clients: CimdClients,
    /** The operator's relay; null, or unconfigured, sends nothing. */
    private readonly mailer: Mailer | null,
    private readonly logger: Logger,
    private readonly settings: CimdWatchSettings,
  ) {}

  /** Whether an MCP client may be told that documents work here. */
  get offered(): boolean {
    return this.works === true && this.clients.enabled;
  }

  /**
   * `setUp` is everything a start writes to the realm, `check` included; it
   * says whether all of it got done. `state` is how that went at this start:
   * `away` when Keycloak has not answered yet.
   */
  start(setUp: () => Promise<boolean>, state: 'done' | 'unfinished' | 'away'): void {
    this.stopped = false;
    this.setUp = setUp;
    this.away = state === 'away';
    this.setUpsLeft = state === 'unfinished' ? SET_UP_TRIES : 0;
    this.next(this.away ? WATCH_AWAY_SECONDS : WATCH_SECONDS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private next(seconds: number): void {
    this.timer = setTimeout(() => {
      void this.look().then(() => {
        if (!this.stopped) this.next(this.away ? WATCH_AWAY_SECONDS : WATCH_SECONDS);
      });
    }, seconds * 1000);
    this.timer.unref?.();
  }

  /** Is Keycloak there, and does the realm's policy fit it? Never throws. */
  async look(): Promise<void> {
    if (!(await this.registry.answers())) {
      if (!this.away) this.logger.warn('Keycloak does not answer');
      this.away = true;
      return;
    }
    if (this.away) {
      this.away = false;
      this.setUpsLeft = SET_UP_TRIES;
    }
    if (this.setUpsLeft > 0) {
      this.setUpsLeft -= 1;
      this.logger.info('Keycloak answers; setting the realm up');
      const done = await this.setUp().catch((err: unknown) => {
        this.logger.error({ err }, 'Could not set the realm up');
        return false;
      });
      if (done) this.setUpsLeft = 0;
      else if (this.setUpsLeft === 0) {
        this.logger.error(`The realm could not be set up in full in ${SET_UP_TRIES} tries; the warnings above say what is missing. The next start tries again`);
      }
      return;
    }
    // Keycloak may have been replaced between two looks: see the top.
    if (this.failed) await this.registry.ensureServiceAccount();
    await this.check();
  }

  /** The realm's policy, and the clients behind it. False when Keycloak could not be asked. Never throws. */
  async check(): Promise<boolean> {
    try {
      // The policy comes whatever this says: with the wrong one in the realm
      // nobody signs in.
      let unread: unknown;
      if (this.clients.enabled) {
        try {
          const unlisted = await this.registry.unlistedDocumentClients(MAX_UNLISTED_DOCUMENTS + 1);
          if (unlisted.length > MAX_UNLISTED_DOCUMENTS) this.switchOff(unlisted);
        } catch (err) {
          unread = err;
        }
      }
      const works = await this.registry.ensureMcpDocumentClients();
      if (works !== this.works) {
        this.works = works;
        if (works) this.logger.info('MCP clients may sign in by their metadata document');
        else if (this.clients.enabled) {
          this.logger.warn('MCP_CIMD_ENABLED is on, but Keycloak runs without its cimd feature; MCP clients go on registering dynamically');
        }
      }
      if (unread) throw unread;
      if (this.tripped) await this.deleteUnlisted();
      this.failed = false;
      return true;
    } catch (err) {
      // Said once, not twice a minute.
      if (!this.failed) this.logger.warn({ err }, "Could not check the realm's policy for client metadata documents; trying again");
      this.failed = true;
      return false;
    }
  }

  private switchOff(unlisted: RealmClient[]): void {
    this.tripped = true;
    this.clients.enabled = false;
    this.logger.error(
      { atLeast: unlisted.length, examples: unlisted.slice(0, 5).map((c) => c.clientId) },
      'Keycloak made clients for metadata documents that are not listed. Client metadata documents are switched off until this service is restarted; MCP clients register dynamically',
    );
    void this.tellOperator();
  }

  /**
   * The cleanup settings do not apply to these: no person and no connector
   * depends on a client for a document that may not sign in. One that holds a
   * session is kept all the same, for the hourly cleanup to judge.
   */
  private async deleteUnlisted(): Promise<void> {
    const unlisted = await this.registry.unlistedDocumentClients();
    if (unlisted.length === 0) return;
    const inUse = await this.registry.clientsWithSessions();
    const idle = unlisted.filter((client) => !inUse.has(client.id));
    for (const client of idle) await this.registry.deleteDocumentClient(client);
    if (idle.length > 0) {
      this.logger.warn({ deleted: idle.length, inUse: unlisted.length - idle.length }, 'Deleted the clients of metadata documents that are not listed');
    }
  }

  private async tellOperator(): Promise<void> {
    if (!this.mailer?.configured) return;
    const where = this.settings.keycloakUrl ? ` at ${this.settings.keycloakUrl}` : '';
    const paragraphs = [
      `Keycloak${where} held more than ${MAX_UNLISTED_DOCUMENTS} clients made from client metadata documents that are not on the stack's list. ` +
        'The auth-gateway should have refused those sign-ins before Keycloak saw them, so somebody has found a way around that check.',
      'It has switched client metadata documents off: Keycloak takes none any more, and the clients made this way are being deleted. ' +
        "MCP clients register dynamically instead. The apps' own sign-ins are not affected.",
      'Please report it (SECURITY.md in the repository says how), with the lines the auth-gateway logged. Documents stay off until ' +
        'the auth-gateway is restarted. Set MCP_CIMD_ENABLED=false first to keep them off after that.',
    ];
    for (const to of this.settings.alertRecipients) {
      try {
        await this.mailer.send({
          to,
          subject: '[SaaS Stack] Sign-in by client metadata document was switched off',
          text: `${paragraphs.join('\n\n')}\n`,
          headers: { 'X-Mail-Template': 'mcp-cimd-off' },
        });
      } catch (err) {
        this.logger.error({ err, toDomain: to.slice(to.lastIndexOf('@') + 1) }, 'Could not send the alert about client metadata documents to one recipient');
      }
    }
  }
}
