import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { billingConfig } from '@saas-stack/db';
import { ForbiddenError, ValidationError } from '@saas-stack/shared';
import type { PaygateDb } from '@saas-stack/db';
import { isPlatformAdmin } from '../middleware/auth.js';

interface BillingConfigRouteOptions {
  db: PaygateDb;
  appAdminAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

const billingConfigItemSchema = z.object({
  config_type: z.string().min(1).max(20),
  config_key: z.string().min(1).max(50),
  display_name: z.union([z.record(z.string(), z.string()), z.null()]).optional(),
  billing_name: z.string().max(255).optional(),
  config_data: z.record(z.string(), z.unknown()),
  provider_product_id: z.string().max(255).nullable().optional(),
  provider_price_ids: z.record(z.string(), z.string()).nullable().optional(),
  active: z.boolean().default(true),
});

const billingConfigUpdateSchema = z.object({
  items: z.array(billingConfigItemSchema).min(1),
});

type Prices = Record<string, string>;

function samePrices(a: Prices | null, b: Prices | null): boolean {
  const list = (p: Prices | null) => JSON.stringify(Object.entries(p ?? {}).sort());
  return list(a) === list(b);
}

export async function billingConfigRoutes(
  fastify: FastifyInstance,
  options: BillingConfigRouteOptions,
): Promise<void> {
  const { db, appAdminAuth } = options;

  // GET /api/v1/:appId/billing/config
  fastify.get<{ Params: { appId: string } }>(
    '/api/v1/:appId/billing/config',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId } = request.params;

      const configs = await db
        .select()
        .from(billingConfig)
        .where(eq(billingConfig.appId, appId));

      const items = configs.map((row) => ({
        config_type: row.configType,
        config_key: row.configKey,
        display_name: row.displayName,
        billing_name: row.billingName,
        config_data: row.configData,
        provider_product_id: row.providerProductId,
        provider_price_ids: row.providerPriceIds,
        active: row.active,
        created_at: row.createdAt.toISOString(),
        updated_at: row.updatedAt.toISOString(),
      }));

      return reply.send({ data: items });
    },
  );

  // PUT /api/v1/:appId/billing/config
  fastify.put<{ Params: { appId: string }; Body: unknown }>(
    '/api/v1/:appId/billing/config',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { appId } = request.params;

      const parsed = billingConfigUpdateSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const now = new Date();

      // Which product and which prices stand behind a tier is the stack's to
      // say: every app's objects sit in the same provider account. Left out
      // means unchanged; anything else takes the platform key.
      const stored = new Map((await db.select().from(billingConfig).where(eq(billingConfig.appId, appId)))
        .map((row) => [`${row.configType}:${row.configKey}`, row]));
      const items = parsed.data.items.map((item) => {
        const row = stored.get(`${item.config_type}:${item.config_key}`);
        const product = row?.providerProductId ?? null;
        const prices = (row?.providerPriceIds as Prices | null | undefined) ?? null;
        const wanted = {
          ...item,
          provider_product_id: item.provider_product_id === undefined ? product : item.provider_product_id,
          provider_price_ids: item.provider_price_ids === undefined ? prices : item.provider_price_ids,
        };
        if (!isPlatformAdmin(request) && (wanted.provider_product_id !== product || !samePrices(wanted.provider_price_ids, prices))) {
          throw new ForbiddenError(
            `The stack creates the provider product and prices of ${item.config_type} '${item.config_key}' from the amounts the app declares when it registers; an app cannot set them`,
          );
        }
        return wanted;
      });

      // Upsert each config item
      for (const item of items) {
        await db
          .insert(billingConfig)
          .values({
            appId,
            configType: item.config_type,
            configKey: item.config_key,
            displayName: item.display_name ?? null,
            billingName: item.billing_name ?? null,
            configData: item.config_data,
            providerProductId: item.provider_product_id,
            providerPriceIds: item.provider_price_ids,
            active: item.active,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [billingConfig.appId, billingConfig.configType, billingConfig.configKey],
            set: {
              displayName: item.display_name ?? null,
              billingName: item.billing_name ?? null,
              configData: item.config_data,
              providerProductId: item.provider_product_id,
              providerPriceIds: item.provider_price_ids,
              active: item.active,
              updatedAt: now,
            },
          });
      }

      // Return updated config
      const configs = await db
        .select()
        .from(billingConfig)
        .where(eq(billingConfig.appId, appId));

      const updated = configs.map((row) => ({
        config_type: row.configType,
        config_key: row.configKey,
        display_name: row.displayName,
        billing_name: row.billingName,
        config_data: row.configData,
        provider_product_id: row.providerProductId,
        provider_price_ids: row.providerPriceIds,
        active: row.active,
        created_at: row.createdAt.toISOString(),
        updated_at: row.updatedAt.toISOString(),
      }));

      return reply.send({ data: updated });
    },
  );
}
