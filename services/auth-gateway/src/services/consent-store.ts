import { and, eq, inArray } from 'drizzle-orm';
import { apps, consentDocuments, consentRecords } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import {
  PLATFORM_CONSENT_SCOPE,
  consentContentHash,
  resolveAppConsents,
  resolvePlatformTerms,
  type ConsentDecision,
  type ConsentDocument,
  type Logger,
} from '@saas-stack/shared';

/**
 * Which documents a sign-in has to collect, and the record that it did.
 *
 * The gateway reads and writes `platform_db` directly rather than asking
 * platform-api, and that is a decision rather than a shortcut: the gate has to
 * FAIL CLOSED — a gateway that cannot tell whether consent exists must refuse
 * the sign-in — and routing it through another service would mean that service
 * being down stops every sign-in on the stack.
 *
 * Its database role is granted SELECT and INSERT on these tables and nothing
 * else. "Consent history is append-only" is therefore a privilege, not a
 * promise this file could forget to keep.
 */

export interface ConsentContext {
  appId: string;
  locale: string;
  userAgent?: string;
  ip?: string;
}

export interface StackDefaultTerms {
  version: string;
  url: string;
  title?: Record<string, string>;
}

export class ConsentStore {
  constructor(
    private readonly db: PlatformDb,
    private readonly logger: Logger,
    private readonly platformTerms: ConsentDocument | null,
    private readonly appDefault: StackDefaultTerms | null,
  ) {}

  /** Whether a gate is configured at all. No documents means nothing to ask. */
  get platformDocument(): ConsentDocument | null {
    return this.platformTerms;
  }

  /**
   * Record the operator's platform document at boot.
   *
   * Idempotent, and immutable on collision: a `(scope, version)` already
   * stored with different content is LOGGED AT ERROR and kept as it is. The
   * gateway does not refuse to start over it — a gateway that will not boot
   * serves no sign-ins at all — but nor does it let the text move underneath
   * consents already recorded against that version. The operator's fix is to
   * raise `PLATFORM_TERMS_VERSION`.
   */
  async ensurePlatformDocument(): Promise<void> {
    if (!this.platformTerms) {
      this.logger.warn(
        'PLATFORM_TERMS_URL / PLATFORM_TERMS_VERSION are unset — the platform terms will NOT be asked for',
      );
      return;
    }
    await this.ensureDocument(this.platformTerms);
  }

  /** Store a document if it is new; refuse to change one that exists. */
  async ensureDocument(doc: ConsentDocument): Promise<void> {
    const hash = consentContentHash(doc.url, doc.title);
    const existing = await this.db
      .select()
      .from(consentDocuments)
      .where(
        and(
          eq(consentDocuments.scope, doc.scope),
          eq(consentDocuments.documentKey, doc.key),
          eq(consentDocuments.version, doc.version),
        ),
      )
      .limit(1);

    if (existing.length === 0) {
      await this.db
        .insert(consentDocuments)
        .values({
          scope: doc.scope,
          documentKey: doc.key,
          version: doc.version,
          url: doc.url,
          title: doc.title,
          contentHash: hash,
          source: doc.source,
        })
        .onConflictDoNothing();
      this.logger.info(
        { scope: doc.scope, key: doc.key, version: doc.version, source: doc.source },
        'Consent document recorded',
      );
      return;
    }

    if (existing[0].contentHash !== hash) {
      this.logger.error(
        {
          scope: doc.scope,
          key: doc.key,
          version: doc.version,
          storedUrl: existing[0].url,
          declaredUrl: doc.url,
        },
        'Consent document version already exists with DIFFERENT content; the stored one is kept. ' +
          'Raise the version rather than editing a document users have already accepted',
      );
    }
  }

  /**
   * The documents this app's sign-in must collect, IN THE ORDER THEY ARE SHOWN.
   *
   * The platform's document is first and is never app-declarable. After it
   * come the app's own, in the order the app declared them — read from the
   * `consents` list on its record, or from the singular `terms` shorthand,
   * falling back to the stack default and then to nothing.
   *
   * An unregistered app id — the admin portal signs in as one — yields the
   * platform document alone, which is correct: the portal is a platform
   * surface and has no product terms.
   */
  async documentsFor(appId: string): Promise<ConsentDocument[]> {
    const docs: ConsentDocument[] = [];
    if (this.platformTerms) docs.push(this.platformTerms);

    const rows = await this.db
      .select({ config: apps.config })
      .from(apps)
      .where(eq(apps.appId, appId))
      .limit(1);

    const config = rows.length > 0 ? (rows[0].config as Record<string, unknown> | null) : null;
    // `consents` is the canonical form. `terms` is read as the fallback so an
    // app record written before the list existed — and not re-registered since
    // — goes on asking for exactly the document it always did.
    docs.push(
      ...resolveAppConsents(
        appId,
        rows.length > 0 ? config?.consents : undefined,
        rows.length > 0 ? config?.terms : undefined,
        this.appDefault,
      ),
    );
    return docs;
  }

  /**
   * Of those documents, the ones this user has not yet answered AT THAT
   * VERSION — which is a different question for a required document and for an
   * optional one.
   *
   * A REQUIRED document is outstanding until it is ACCEPTED. A decline is
   * recorded and the sign-in stops, so the next attempt has to ask again; if it
   * did not, a person could decline their way past the gate.
   *
   * An OPTIONAL document is outstanding until it is ANSWERED, either way.
   * Somebody who was asked about marketing mail and said no HAS answered, and
   * asking again on every subsequent sign-in would be nagging rather than
   * consent. Raising its version asks once more, which is exactly the lever an
   * app has when the offer genuinely changes.
   *
   * The version is part of both questions, which is what makes a raised version
   * ask again while leaving every earlier record intact.
   */
  async outstanding(userId: string, docs: ConsentDocument[]): Promise<ConsentDocument[]> {
    if (docs.length === 0) return [];
    const rows = await this.db
      .select({
        scope: consentRecords.scope,
        key: consentRecords.documentKey,
        version: consentRecords.documentVersion,
        decision: consentRecords.decision,
      })
      .from(consentRecords)
      .where(
        and(
          eq(consentRecords.userId, userId),
          inArray(consentRecords.scope, docs.map((d) => d.scope)),
        ),
      );

    const id = (scope: string, key: string, version: string) => `${scope} ${key} ${version}`;
    const accepted = new Set(
      rows.filter((r) => r.decision === 'accepted').map((r) => id(r.scope, r.key, r.version)),
    );
    const answered = new Set(rows.map((r) => id(r.scope, r.key, r.version)));

    return docs.filter((d) =>
      d.required
        ? !accepted.has(id(d.scope, d.key, d.version))
        : !answered.has(id(d.scope, d.key, d.version)),
    );
  }

  /**
   * Write the decisions — ONE PER DOCUMENT, and not necessarily the same one.
   *
   * A page carrying a required Terms, a required DPA and an optional marketing
   * consent can legitimately produce two acceptances and one refusal from a
   * single submit, so the decision travels WITH the document rather than
   * covering the page.
   *
   * `onConflictDoNothing` makes accepting idempotent against the partial unique
   * index — a double-submitted form does not become two acceptances — while a
   * decline, which the index does not cover, may legitimately repeat.
   */
  async record(
    userId: string,
    decisions: Array<{ document: ConsentDocument; decision: ConsentDecision }>,
    ctx: ConsentContext,
  ): Promise<void> {
    if (decisions.length === 0) return;
    await this.db
      .insert(consentRecords)
      .values(
        decisions.map(({ document, decision }) => ({
          userId,
          scope: document.scope,
          documentKey: document.key,
          documentVersion: document.version,
          decision,
          appId: ctx.appId.slice(0, 50),
          locale: ctx.locale.slice(0, 16),
          userAgent: ctx.userAgent?.slice(0, 2000),
          ip: ctx.ip?.slice(0, 45),
        })),
      )
      .onConflictDoNothing();
    this.logger.info(
      {
        userId,
        appId: ctx.appId,
        decisions: decisions.map(
          ({ document, decision }) =>
            `${document.scope}/${document.key}@${document.version}=${decision}`,
        ),
      },
      'Consent recorded',
    );
  }
}

export { PLATFORM_CONSENT_SCOPE, resolvePlatformTerms };
