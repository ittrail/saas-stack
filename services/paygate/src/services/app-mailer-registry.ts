import { createMailer, decryptSecret, SMTP_DECRYPT_MESSAGES } from '@saas-stack/shared';
import type { AppSmtpConfig, Logger, Mailer } from '@saas-stack/shared';

/**
 * appId → the transport its mail is submitted through.
 *
 * paygate used to hold ONE process-wide mailer, which was fine while every
 * app's mail went out from the platform's own address. It stopped being fine
 * the moment apps could brand their mail: an app on `my-app.example.com` whose mail is
 * submitted through the platform's relay is not SPF- or DKIM-aligned for
 * `my-app.example.com`, so it lands in spam or is rejected at the door. Templates and
 * the sender name were already per app; without the transport that was half a
 * feature.
 *
 * Two properties matter here:
 *
 * - **It caches.** An app's `email` block changes about never, and opening the
 *   sealed password means an scrypt derivation at N=32768 — tens of
 *   milliseconds — which is not something to do per mail. platform-api calls
 *   `POST /internal/apps/:appId/mail/invalidate` when a record changes, and
 *   there is a TTL underneath that so a missed call heals on its own.
 * - **It never substitutes.** An app that declared a transport and whose
 *   transport cannot be built gets `{ kind: 'broken' }`, not the stack's
 *   mailer. Falling back would submit mail claiming to be from the app's
 *   address through the platform's server — the exact alignment failure this
 *   exists to prevent — and would push one tenant's mail through shared
 *   infrastructure it was never meant to touch.
 */

export type ResolvedTransport =
  /** No `smtp` block: the stack's relay and the stack's from-address, as before. */
  | { kind: 'stack'; mailer: Mailer }
  /** The app's own server. `from` is the app's address. */
  | { kind: 'app'; mailer: Mailer; host: string; port: number; from: string }
  /** Declared, but unusable. NOT the stack's mailer. */
  | { kind: 'broken'; reason: string; host?: string };

/** An app's transport is rebuilt at most this often even with no invalidation. */
const TRANSPORT_TTL_MS = 300_000;

interface CacheEntry {
  at: number;
  value: ResolvedTransport;
}

export class AppMailerRegistry {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    /** The relay for every app that declares none of its own. */
    private readonly stackMailer: Mailer,
    /** Opens a stored SMTP password. Empty when the operator configured none. */
    private readonly encryptionPassword: string,
    private readonly logger: Logger,
    /** Whether an app's server may stand in the stack's own network (APP_SMTP_ALLOW_PRIVATE). */
    private readonly options: { allowPrivate: boolean } = { allowPrivate: false },
  ) {}

  /** The stack's own transport, for callers that need it directly. */
  get stack(): Mailer {
    return this.stackMailer;
  }

  /**
   * Resolve the transport for one app from its stored `smtp` block.
   *
   * Pass `undefined` for an app that declared none. The result is cached
   * against the app id, so the caller must invalidate — or wait out the TTL —
   * when the record changes.
   */
  resolve(appId: string, smtp: AppSmtpConfig | undefined): ResolvedTransport {
    const cached = this.cache.get(appId);
    if (cached && Date.now() - cached.at < TRANSPORT_TTL_MS) return cached.value;

    const value = this.build(appId, smtp);
    this.cache.set(appId, { at: Date.now(), value });
    return value;
  }

  private build(appId: string, smtp: AppSmtpConfig | undefined): ResolvedTransport {
    if (!smtp) return { kind: 'stack', mailer: this.stackMailer };

    if (!smtp.host || !smtp.from) {
      return {
        kind: 'broken',
        host: smtp.host,
        reason: 'the declared smtp block has no host or no from address',
      };
    }

    let password: string | undefined;
    if (smtp.passwordEnc) {
      if (!this.encryptionPassword) {
        return {
          kind: 'broken',
          host: smtp.host,
          reason:
            'this app has a sealed SMTP password but SECRET_ENCRYPTION_PASSWORD ' +
            '(or LICENSE_ROOT_PASSWORD) is not set on paygate, so it cannot be opened',
        };
      }
      try {
        password = decryptSecret(smtp.passwordEnc, this.encryptionPassword, SMTP_DECRYPT_MESSAGES);
      } catch (err) {
        this.logger.error(
          { err, appId, host: smtp.host },
          "Could not open this app's stored SMTP password; its mail will NOT be sent through the stack relay instead",
        );
        return {
          kind: 'broken',
          host: smtp.host,
          reason: 'the stored SMTP password did not decrypt',
        };
      }
    }

    const mailer = createMailer(
      {
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        // Explicit, and never the stack relay's setting: MAIL_SMTP_REQUIRE_TLS=false
        // is the operator's decision about a relay on the operator's own
        // network. An app's transport is reached across the internet and
        // only the app's own declaration may relax it.
        requireTls: smtp.requireTls ?? true,
        publicOnly: !this.options.allowPrivate,
        user: smtp.user,
        password,
        from: smtp.from,
        fromName: smtp.fromName,
      },
      this.logger,
    );

    this.logger.info(
      { appId, host: smtp.host, port: smtp.port, from: smtp.from },
      "Using the app's own mail transport",
    );

    return { kind: 'app', mailer, host: smtp.host, port: smtp.port, from: smtp.from };
  }

  /**
   * Drop one app's cached transport, so the next mail rebuilds it from the
   * app record. Called by POST /internal/apps/:appId/mail/invalidate, which is
   * how a corrected SMTP password takes effect before the 300 s TTL expires.
   *
   * There is no invalidateAll(). One existed, had no caller anywhere, and an
   * unused cache-flush is a liability: the cost of dropping every app's
   * transport is paid by every app.
   */
  invalidate(appId: string): void {
    this.cache.delete(appId);
  }
}
