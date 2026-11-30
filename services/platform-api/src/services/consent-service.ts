import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { consentDocuments, consentErasures, consentRecords } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import {
  PLATFORM_CONSENT_SCOPE,
  ValidationError,
  consentContentHash,
  normalizeAppConsents,
  type AppConsentConfig,
  type Logger,
} from '@saas-stack/shared';

/**
 * The consent tables, from platform-api's side.
 *
 * The auth-gateway writes the acceptances — it is the one standing in the
 * sign-in path — and has SELECT and INSERT and nothing else. platform-api owns
 * everything that is not a sign-in: recording an app's declared document,
 * answering the admin portal, exporting a user's consents, and erasing them.
 *
 * See docs/authentication.md.
 */

export interface ConsentRecordRow {
  scope: string;
  /** Which of that scope's documents: `terms`, `dpa`, `marketing`, … */
  documentKey: string;
  documentVersion: string;
  decision: string;
  acceptedAt: string;
  appId: string | null;
  locale: string | null;
  userAgent: string | null;
  ip: string | null;
  document: { url: string; title: Record<string, string>; source: string } | null;
}

/** One document an app currently declares, as the admin surface sees it. */
export interface ConsentDocumentSummary {
  key: string;
  version: string;
  required: boolean;
  url: string;
  title: Record<string, string>;
  /** `null` when the app declares it but no such document is recorded. */
  source: string | null;
  firstSeenAt: string | null;
  acceptedCount: number;
  declinedCount: number;
}

export class ConsentService {
  constructor(
    private readonly db: PlatformDb,
    private readonly logger: Logger,
  ) {}

  /**
   * Record an app's declared terms document.
   *
   * IMMUTABLE ON COLLISION, and this is the rule the whole feature stands on:
   * a `(scope, version)` already stored with different content is REFUSED, not
   * overwritten. A version that can silently mean two different documents is
   * not a version, and every consent already recorded against it becomes a lie
   * the moment the text moves underneath it.
   *
   * It refuses the registration rather than logging a warning because
   * registration is convergent and runs on every boot: a warning would scroll
   * past on the first deploy of a changed document and never be seen again.
   * The fix is one character — raise `terms.version` — and the error says so.
   */
  async recordAppDocuments(appId: string, docs: AppConsentConfig[]): Promise<void> {
    if (appId === PLATFORM_CONSENT_SCOPE) {
      // Belt and braces. The app_id schema already refuses this word; an app
      // must never be able to declare the operator's document.
      throw new ValidationError('"platform" is a reserved consent scope and cannot be an app id');
    }
    for (const doc of docs) await this.recordAppDocument(appId, doc);
  }

  /** One document of the list. The immutability rule is per `(scope, key, version)`. */
  private async recordAppDocument(appId: string, terms: AppConsentConfig): Promise<void> {
    const key = terms.key.trim();
    const version = terms.version.trim();
    const url = terms.url.trim();
    const title = terms.title ?? {};
    const hash = consentContentHash(url, title);

    const existing = await this.db
      .select()
      .from(consentDocuments)
      .where(
        and(
          eq(consentDocuments.scope, appId),
          eq(consentDocuments.documentKey, key),
          eq(consentDocuments.version, version),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      if (existing[0].contentHash === hash) return; // convergent, idempotent
      throw new ValidationError(
        `The "${key}" document is already recorded for this app at version "${version}" with ` +
          'different content. Raise its version rather than editing a document users have ' +
          'already accepted — the consents recorded against this version name it, and would ' +
          'otherwise stop meaning what they said.',
        {
          // The code has not changed with the shape: an app that already
          // handles TERMS_VERSION_IMMUTABLE for its `terms` block goes on
          // handling it for every document it declares. `key` says which one.
          code: 'TERMS_VERSION_IMMUTABLE',
          scope: appId,
          key,
          version,
          storedUrl: existing[0].url,
          declaredUrl: url,
        },
      );
    }

    await this.db
      .insert(consentDocuments)
      .values({
        scope: appId,
        documentKey: key,
        version,
        url,
        title,
        contentHash: hash,
        source: 'app',
      })
      .onConflictDoNothing();
    this.logger.info({ appId, key, version }, 'App consent document recorded');
  }

  /**
   * The documents an app currently declares, in declared order, each with how
   * many people have accepted and refused it.
   *
   * A document the app has STOPPED declaring is deliberately not here: it is
   * not asked for any more, so it is not what this app currently asks. Its
   * records are untouched and still turn up in the user's audit view and in
   * every export — dropping a declaration never deletes history, it only stops
   * the question being put.
   */
  async appDocuments(
    appId: string,
    declaredConsents: unknown,
    declaredTerms: unknown,
  ): Promise<ConsentDocumentSummary[]> {
    const declared = normalizeAppConsents(declaredConsents, declaredTerms);
    if (declared === null || declared.length === 0) return [];

    const stored = await this.db
      .select()
      .from(consentDocuments)
      .where(eq(consentDocuments.scope, appId));
    const byKey = new Map(stored.map((d) => [`${d.documentKey} ${d.version}`, d]));

    const counts = await this.db
      .select({
        key: consentRecords.documentKey,
        version: consentRecords.documentVersion,
        decision: consentRecords.decision,
        n: sql<number>`count(*)::int`,
      })
      .from(consentRecords)
      .where(eq(consentRecords.scope, appId))
      .groupBy(consentRecords.documentKey, consentRecords.documentVersion, consentRecords.decision);

    const out: ConsentDocumentSummary[] = [];
    for (const entry of declared) {
      const row = byKey.get(`${entry.key} ${entry.version}`);
      const tally = (decision: string) =>
        counts.find((c) => c.key === entry.key && c.version === entry.version && c.decision === decision)
          ?.n ?? 0;
      out.push({
        key: entry.key,
        version: entry.version,
        required: entry.required !== false,
        // `null` when the app declares a document the database has never seen:
        // that is a real, reportable state (a registration that half-failed),
        // and the admin surface says so rather than hiding the row.
        url: row?.url ?? entry.url,
        title: (row?.title ?? entry.title ?? {}) as Record<string, string>,
        source: row?.source ?? null,
        firstSeenAt: row ? row.firstSeenAt.toISOString() : null,
        acceptedCount: tally('accepted'),
        declinedCount: tally('declined'),
      });
    }
    return out;
  }

  /**
   * Every consent a user has given, newest first, joined to what they saw.
   *
   * The join is the point. A record that says only "v3, accepted" is thin
   * evidence; one that can still produce the URL and the heading that were on
   * the page is the thing an audit — or an Art. 20 export — actually needs.
   */
  async forUser(userId: string): Promise<ConsentRecordRow[]> {
    const records = await this.db
      .select()
      .from(consentRecords)
      .where(eq(consentRecords.userId, userId))
      .orderBy(desc(consentRecords.acceptedAt));

    if (records.length === 0) return [];

    const scopes = [...new Set(records.map((r) => r.scope))];
    const docs = await this.db
      .select()
      .from(consentDocuments)
      .where(inArray(consentDocuments.scope, scopes));
    const byKey = new Map(docs.map((d) => [`${d.scope} ${d.documentKey} ${d.version}`, d]));

    return records.map((r) => {
      const doc = byKey.get(`${r.scope} ${r.documentKey} ${r.documentVersion}`);
      return {
        scope: r.scope,
        documentKey: r.documentKey,
        documentVersion: r.documentVersion,
        decision: r.decision,
        acceptedAt: r.acceptedAt.toISOString(),
        appId: r.appId,
        locale: r.locale,
        userAgent: r.userAgent,
        ip: r.ip,
        document: doc
          ? { url: doc.url, title: (doc.title ?? {}) as Record<string, string>, source: doc.source }
          : null,
      };
    });
  }

  /**
   * Erase a user's consents, keeping only what is not about them.
   *
   * The argument for keeping the rows — "they are our proof" — does not
   * survive contact with what is being proved: the proof exists to show that a
   * NAMED PERSON agreed, and once that person and their identity are gone
   * there is no longer a person whose agreement is in question. Keeping a
   * name-shaped record of a deleted account is exactly the failure the
   * compliance suite's first section exists to catch.
   *
   * What is written first is an anonymous count: the scope, the version, the
   * decision and the DAY. No user id, no app id, no email, no IP, no user
   * agent, no time of day, and no key anywhere that could put them back. That
   * is anonymisation rather than pseudonymisation, so it is outside the
   * Regulation's reach and can be kept indefinitely — and it preserves the
   * only question still legitimately askable about someone who has erased:
   * how many people accepted version X, and how many refused it.
   */
  async erase(userId: string): Promise<{ recordsDeleted: number; anonymisedKept: number }> {
    const records = await this.db
      .select()
      .from(consentRecords)
      .where(eq(consentRecords.userId, userId));

    if (records.length === 0) return { recordsDeleted: 0, anonymisedKept: 0 };

    // One transaction: a failure between the anonymised copy and the delete
    // would otherwise leave both, and a retry would count the person twice
    // (audit F-18).
    await this.db.transaction(async (tx) => {
      await tx.insert(consentErasures).values(
        records.map((r) => ({
          scope: r.scope,
          documentKey: r.documentKey,
          documentVersion: r.documentVersion,
          decision: r.decision,
          acceptedOn: r.acceptedAt.toISOString().slice(0, 10),
        })),
      );
      await tx.delete(consentRecords).where(eq(consentRecords.userId, userId));
    });
    this.logger.info({ userId, count: records.length }, 'Consent records erased and anonymised');
    return { recordsDeleted: records.length, anonymisedKept: records.length };
  }
}
