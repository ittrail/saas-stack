import { eq, and } from 'drizzle-orm';
import { apiKeys, apps } from '@saas-stack/db';
import type { PlatformDb } from '@saas-stack/db';
import {
  NotFoundError,
  ValidationError,
  generateApiKey,
  hashApiKey,
  getKeyPrefix,
  type Logger,
} from '@saas-stack/shared';
import type { PlatformApiConfig } from '../config.js';

export class ApiKeyService {
  constructor(
    private readonly db: PlatformDb,
    private readonly config: PlatformApiConfig,
    private readonly logger: Logger,
  ) {}

  async generateKey(
    appId: string,
    name: string,
    scopes: string[],
    expiresAt?: Date,
  ): Promise<{ keyId: string; apiKey: string; prefix: string; name: string; scopes: string[]; expiresAt?: string }> {
    // A key for an app that is not there used to be a foreign-key violation
    // answered as a 500; a soft-deleted app must not be handed a live
    // credential either (audit F-20).
    const app = await this.db.query.apps.findFirst({ where: eq(apps.appId, appId) });
    if (!app || app.deletedAt) throw new NotFoundError('App', appId);

    const environment = this.config.ENVIRONMENT === 'production' ? 'production' : 'sandbox';
    const rawKey = generateApiKey(environment);
    const keyHash = await hashApiKey(rawKey);
    const keyPrefix = getKeyPrefix(rawKey);

    const [inserted] = await this.db
      .insert(apiKeys)
      .values({
        appId,
        keyHash,
        keyPrefix,
        name,
        scopes,
        expiresAt: expiresAt ?? null,
      })
      .returning({ keyId: apiKeys.keyId });

    this.logger.info({ appId, keyId: inserted.keyId, name }, 'API key generated');

    return {
      keyId: inserted.keyId,
      apiKey: rawKey,
      prefix: keyPrefix,
      name,
      scopes,
      expiresAt: expiresAt?.toISOString(),
    };
  }

  async listKeys(
    appId: string,
  ): Promise<
    Array<{
      keyId: string;
      prefix: string;
      name: string;
      scopes: string[];
      expiresAt: string | null;
      lastUsedAt: string | null;
      createdAt: string;
      revokedAt: string | null;
    }>
  > {
    const keys = await this.db.query.apiKeys.findMany({
      where: eq(apiKeys.appId, appId),
    });

    return keys.map((key) => ({
      keyId: key.keyId,
      prefix: key.keyPrefix,
      name: key.name,
      scopes: key.scopes,
      expiresAt: key.expiresAt?.toISOString() ?? null,
      lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
      createdAt: key.createdAt.toISOString(),
      revokedAt: key.revokedAt?.toISOString() ?? null,
    }));
  }

  async revokeKey(appId: string, keyId: string): Promise<void> {
    const key = await this.db.query.apiKeys.findFirst({
      where: and(eq(apiKeys.keyId, keyId), eq(apiKeys.appId, appId)),
    });

    if (!key) {
      throw new NotFoundError('API Key', keyId);
    }

    if (key.revokedAt) {
      throw new ValidationError('API key is already revoked');
    }

    await this.db
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(eq(apiKeys.keyId, keyId));

    this.logger.info({ appId, keyId }, 'API key revoked');
  }
}
