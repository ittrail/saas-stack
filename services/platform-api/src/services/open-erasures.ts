import { and, asc, eq, inArray } from 'drizzle-orm';
import { openErasures } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';

/** An app that still has to confirm that it deleted a person. */
export interface OpenErasure {
  userId: string;
  appId: string;
  /** When it was first asked. */
  since: string;
}

/**
 * Which apps have not confirmed an erasure yet (see the table in
 * `@saas-stack/db`). Written before the identity goes, so that no app is
 * forgotten whatever happens after it.
 */
export class OpenErasures {
  constructor(private readonly db: PlatformDb) {}

  /** All of them, the oldest first. */
  async list(): Promise<OpenErasure[]> {
    const rows = await this.db.select().from(openErasures).orderBy(asc(openErasures.since), asc(openErasures.appId));
    return rows.map((row) => ({ userId: row.userId, appId: row.appId, since: row.since.toISOString() }));
  }

  async appsFor(userId: string): Promise<string[]> {
    const rows = await this.db.select({ appId: openErasures.appId }).from(openErasures).where(eq(openErasures.userId, userId));
    return rows.map((row) => row.appId);
  }

  /** What an order found out. The new ones first: one too many is only asked once more. */
  async record(userId: string, confirmed: string[], unconfirmed: string[]): Promise<void> {
    if (unconfirmed.length > 0) {
      await this.db.insert(openErasures).values(unconfirmed.map((appId) => ({ userId, appId }))).onConflictDoNothing();
    }
    if (confirmed.length > 0) {
      await this.db.delete(openErasures).where(and(eq(openErasures.userId, userId), inArray(openErasures.appId, confirmed)));
    }
  }
}
