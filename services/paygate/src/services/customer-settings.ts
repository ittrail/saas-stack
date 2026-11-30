import { and, eq, sql } from 'drizzle-orm';
import { customerSettings } from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import type { Logger } from '@saas-stack/shared';

/**
 * What the stack remembers about a customer beyond their subscription: today,
 * the language they chose at a checkout.
 *
 * That language is the FIRST thing a mail's language is decided by (then the
 * Keycloak `locale` attribute, the app's `email.defaultLocale`, English): a
 * customer who paid on a French checkout page is written to in French. Every
 * checkout route records it; nothing else writes it.
 */
export class CustomerSettingsService {
  constructor(
    private readonly db: PaygateDb,
    private readonly logger: Logger,
  ) {}

  /** Upsert the checkout's locale. Never throws: a checkout must not fail over it. */
  async rememberLocale(appId: string, userId: string, locale: string | undefined): Promise<void> {
    const tag = locale?.trim();
    if (!tag) return;
    try {
      await this.db
        .insert(customerSettings)
        .values({ appId, userId, locale: tag, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: [customerSettings.appId, customerSettings.userId],
          set: { locale: tag, updatedAt: sql`now()` },
        });
    } catch (err) {
      this.logger.warn({ err, appId, userId }, 'Could not remember the checkout locale');
    }
  }

  async locale(appId: string, userId: string): Promise<string | null> {
    try {
      const rows = await this.db
        .select({ locale: customerSettings.locale })
        .from(customerSettings)
        .where(and(eq(customerSettings.appId, appId), eq(customerSettings.userId, userId)))
        .limit(1);
      return rows[0]?.locale ?? null;
    } catch (err) {
      this.logger.warn({ err, appId, userId }, 'Could not read the remembered locale');
      return null;
    }
  }
}
