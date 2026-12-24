import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { eq, and } from 'drizzle-orm';
import { billingConfig } from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import { ConflictError, ValidationError, STATEMENT_DESCRIPTOR_SUFFIX_RE, STATEMENT_DESCRIPTOR_SUFFIX_RULE, normalizeStatementDescriptorSuffix, productStatementDescriptor } from '@saas-stack/shared';
import type { BillingProvider, Logger } from '@saas-stack/shared';

import type { NotificationService } from '../services/notification-service.js';

interface InternalRouteOptions {
  billingProvider: BillingProvider;
  db: PaygateDb;
  platformAdminKey: string;
  notifications: NotificationService;
  /**
   * The service's own pino logger. NOT `request.log`: paygate builds Fastify
   * with `logger: false` (`index.ts`), which makes `request.log` Fastify's
   * abstract no-op — every line these routes thought they were writing went
   * nowhere. That is why the archive-failure warning below had never once been
   * seen, and it is why a price-drift warning had to be given a real logger
   * before it could be called loud.
   */
  logger: Logger;
}

const setupBillingSchema = z.object({
  appId: z.string().min(1),
  appDisplayName: z.string().min(1),
  provider: z.string().optional().default('paddle'),
  tierAfterRegistration: z.string().optional().default('free'),
  renewalReminder: z.object({
    yearlyDays: z.number().int().min(0).max(90).optional(),
    monthlyDays: z.number().int().min(0).max(27).optional(),
  }).optional(),
  entitlementWebhookUrl: z.string().url().optional(),
  // The app's name on its customers' card statements, after the account's
  // prefix: "OPERATOR* DEMOAPP" (shared statement-descriptor.ts).
  statementDescriptorSuffix: z.string().regex(STATEMENT_DESCRIPTOR_SUFFIX_RE, STATEMENT_DESCRIPTOR_SUFFIX_RULE).optional(),
  creditTypes: z.array(z.object({
    id: z.string().min(1),
    displayName: z.record(z.string(), z.string()),
  })).optional(),
  tiers: z.array(z.object({
    key: z.string().min(1),
    displayName: z.record(z.string(), z.string()),
    billingName: z.string().optional(),
    monthlyPrice: z.string().optional(),
    annualPrice: z.string().optional(),
    oneTimePrice: z.string().optional(),
    currency: z.string().length(3).optional().default('EUR'),
    listed: z.boolean().optional(),
    credits: z.array(z.object({
      id: z.string().min(1),
      addOnSubscription: z.number().int().min(0).optional(),
      monthlyReload: z.number().int().min(0).optional(),
      monthlyCap: z.number().int().min(0).optional(),
      annualReload: z.number().int().min(0).optional(),
      annualCap: z.number().int().min(0).optional(),
    })).optional(),
    features: z.array(z.record(z.string(), z.string())).optional(),
    // The one plan the pricing table should lead with. An app knows which of
    // its plans it wants to sell; the widget used to decide by matching the
    // literal key 'pro', so a catalogue of 'drop'/'studio' had no featured
    // plan at all and one that happened to contain a 'pro' had one whether it
    // wanted it or not.
    featured: z.boolean().optional(),
  })).optional(),
  creditPacks: z.array(z.object({
    key: z.string().min(1),
    displayName: z.record(z.string(), z.string()),
    billingName: z.string().optional(),
    credits: z.array(z.object({
      id: z.string().min(1),
      amount: z.number().int().min(1),
    })),
    price: z.string().min(1),
    currency: z.string().length(3).optional().default('EUR'),
  })).optional(),
});

/**
 * THE ORDER AND THE EMPHASIS OF A PRICING TABLE, TAKEN FROM THE APP.
 *
 * A catalogue has an order — free before paid, cheap before dear — and it is
 * the order the app wrote its tiers in. Nothing recorded it, so the widget
 * sorted by a hardcoded `['free','basic','pro','enterprise']` and sent every
 * other key to the end in a heap; an app whose plans are `drop`, `pro` and
 * `studio` got two of the three into the "unknown" bucket, in whatever order
 * Postgres happened to return rows that day.
 *
 * `sortOrder` is the declared index. It is STORED rather than derived at read
 * time because `GET /billing/config` has no ORDER BY that could reproduce it —
 * an UPDATE moves a row's physical position, so the array order the API
 * returns is not stable across a convergence.
 *
 * Convergence rewrites both values on every call, so re-declaring the tiers in
 * a different order re-orders the pricing table, which is the point.
 */
function tierPresentation(index: number, featured?: boolean): { sortOrder: number; featured: boolean } {
  return { sortOrder: index, featured: featured === true };
}

function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/** Convert a decimal price string like "9.99" to lowest denomination string "999" */
function toCents(price: string): string {
  const num = parseFloat(price);
  return String(Math.round(num * 100));
}

/** Get the first locale value from an i18n hashmap */
function firstLocaleValue(displayName: Record<string, string>): string {
  return displayName.en ?? Object.values(displayName)[0] ?? '';
}

/**
 * What a declared amount and the amount the provider is actually charging for
 * disagree about, if anything.
 *
 * Convergence deliberately reuses an existing `providerProductId` — creating a
 * second product on every boot would be far worse than this. But it rewrites
 * the *displayed* `configData` while leaving `providerPriceIds` pointing at the
 * prices created the first time round, and a Stripe or Paddle price is
 * immutable. So an app that raises a tier from 9.99 to 12.99 and redeploys gets
 * a pricing table saying 12.99 and a checkout still charging 9.99, with nothing
 * anywhere saying so.
 *
 * Re-pricing is not something this endpoint can do behind an operator's back: a
 * new provider price does not migrate the subscriptions already on the old one,
 * so "make the checkout match the table" would split customers on one tier into
 * two cohorts and change what some of them pay at renewal. That is a decision
 * with an invoice attached and it belongs to whoever is changing the price.
 * What this endpoint owes them is to never let it happen silently.
 */
function priceDrift(
  storedConfigData: unknown,
  declared: { monthlyPrice?: string; annualPrice?: string; oneTimePrice?: string; price?: string; currency?: string },
): Array<{ field: string; charging: string; declared: string }> {
  const stored =
    storedConfigData && typeof storedConfigData === 'object' && !Array.isArray(storedConfigData)
      ? (storedConfigData as Record<string, unknown>)
      : {};
  const drift: Array<{ field: string; charging: string; declared: string }> = [];

  const compare = (field: 'monthlyPrice' | 'annualPrice' | 'oneTimePrice' | 'price' | 'currency'): void => {
    const was = stored[field];
    const now = declared[field];
    // Only a CHANGE counts. A field the app has never declared, or has only
    // just begun declaring, has no provider price behind it to disagree with.
    if (was === undefined || was === null || now === undefined) return;
    if (String(was) !== String(now)) {
      drift.push({ field, charging: String(was), declared: String(now) });
    }
  };

  compare('monthlyPrice');
  compare('annualPrice');
  compare('oneTimePrice');
  compare('price');
  compare('currency');
  return drift;
}

export function internalBillingRoutes(options: InternalRouteOptions) {
  const { billingProvider, db, platformAdminKey, notifications, logger } = options;

  // Returns true if the admin key is valid; otherwise sends the error response
  // and returns false so the caller can explicitly stop (rather than relying on
  // reply.sent to short-circuit the handler).
  function verifyAdminKey(request: FastifyRequest, reply: FastifyReply): boolean {
    const authHeader = request.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      reply.status(401).send({ error: 'UNAUTHORIZED', message: 'Missing authorization header' });
      return false;
    }
    const token = authHeader.slice(7);
    if (!timingSafeEqual(token, platformAdminKey)) {
      reply.status(403).send({ error: 'FORBIDDEN', message: 'Invalid admin key' });
      return false;
    }
    return true;
  }

  /**
   * The app a product was created for, as the provider has it. A stored id says
   * only what a row names, and all apps' products sit in one account.
   */
  const ownerOf = async (productId: string): Promise<string | undefined> =>
    (await billingProvider.getProduct(productId)).metadata?.app_id;

  return async function (fastify: FastifyInstance): Promise<void> {
    fastify.addHook('preHandler', async (request, reply) => {
      if (!verifyAdminKey(request, reply)) return reply;
    });

    // POST /internal/apps/:appId/mail/invalidate
    //
    // platform-api calls this after it writes an app record, because paygate
    // caches appId → Mailer: opening a sealed SMTP password is an scrypt
    // derivation, far too slow to redo per mail. Without the call, an app that
    // had just corrected a wrong password would go on failing until the TTL
    // expired. There IS a TTL underneath, so a missed call heals itself.
    fastify.post<{ Params: { appId: string } }>(
      '/internal/apps/:appId/mail/invalidate',
      async (request, reply) => {
        const { appId } = request.params;
        notifications.invalidateApp(appId);
        logger.info({ appId }, 'Dropped the cached mail transport for this app');
        return reply.status(204).send();
      },
    );

    // POST /internal/apps/billing
    fastify.post('/internal/apps/billing', async (request, reply) => {
      const parsed = setupBillingSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request body', { issues: parsed.error.issues });
      }

      const {
        appId, appDisplayName, tierAfterRegistration, renewalReminder, entitlementWebhookUrl,
        creditTypes, tiers, creditPacks,
      } = parsed.data;
      const descriptorSuffix = normalizeStatementDescriptorSuffix(parsed.data.statementDescriptorSuffix);
      // The app-wide billing settings, stored as ONE row and rewritten whole
      // on every convergence (a key left out of the declaration is cleared).
      const settingsData = {
        tierAfterRegistration,
        ...(renewalReminder ? { renewalReminder } : {}),
        ...(entitlementWebhookUrl ? { entitlementWebhookUrl } : {}),
        ...(descriptorSuffix ? { statementDescriptorSuffix: descriptorSuffix } : {}),
      };
      const now = new Date();
      let productsCreated = 0;

      const tierResults: Array<{
        key: string;
        provider_product_id: string;
        provider_price_ids: Record<string, string>;
      }> = [];

      const creditPackResults: Array<{
        key: string;
        provider_product_id: string;
        provider_price_ids: Record<string, string>;
      }> = [];

      /**
       * Declared amounts that the payment provider is NOT charging, because the
       * price behind them was created on an earlier registration and a provider
       * price is immutable. Surfaced in the response as `warnings`, so the very
       * call that changed the price is the thing that says the change did not
       * reach the checkout. See `priceDrift` above for why this warns rather
       * than re-prices.
       */
      const warnings: Array<{
        code: string;
        configType: 'tier' | 'credit_pack';
        key: string;
        provider_product_id: string;
        drift: Array<{ field: string; charging: string; declared: string }>;
        message: string;
      }> = [];

      // The whole card-statement text the app's tier products carry for its
      // subscription charges, "OPERATOR* DEMOAPP". Undefined leaves the
      // products as they are: the provider has no prefix to offer, or it
      // could not be read just now. Null removes a suffix the app no longer
      // declares.
      let productDescriptor: string | null | undefined;
      if (billingProvider.statementDescriptorPrefix) {
        if (!descriptorSuffix) {
          productDescriptor = null;
        } else {
          const prefix = await billingProvider.statementDescriptorPrefix().catch((err: unknown) => {
            logger.warn({ err, appId }, 'Could not read the account\'s statement descriptor prefix; the tier products keep theirs');
            return undefined;
          });
          if (prefix !== undefined) {
            productDescriptor = productStatementDescriptor(prefix, descriptorSuffix) ?? undefined;
            if (productDescriptor === undefined) {
              logger.warn(
                { appId, prefix, suffix: descriptorSuffix },
                'The statement descriptor suffix cannot be used: the account has no shortened descriptor, or prefix and suffix exceed 22 characters',
              );
            }
          }
        }
      }

      // Load existing billing_config for this app to avoid re-creating Paddle products
      const existingConfigs = await db.query.billingConfig.findMany({
        where: eq(billingConfig.appId, appId),
      });
      const existingByKey = new Map(
        existingConfigs.map((c) => [`${c.configType}:${c.configKey}`, c]),
      );

      // Store tierAfterRegistration as settings config
      await db
        .insert(billingConfig)
        .values({
          appId,
          configType: 'settings',
          configKey: 'defaults',
          displayName: null,
          billingName: null,
          configData: settingsData,
          active: true,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [billingConfig.appId, billingConfig.configType, billingConfig.configKey],
          set: {
            configData: settingsData,
            updatedAt: now,
          },
        });

      // Store credit types
      if (creditTypes) {
        for (const ct of creditTypes) {
          await db
            .insert(billingConfig)
            .values({
              appId,
              configType: 'credit_type',
              configKey: ct.id,
              displayName: ct.displayName,
              billingName: null,
              configData: {},
              active: true,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [billingConfig.appId, billingConfig.configType, billingConfig.configKey],
              set: {
                displayName: ct.displayName,
                active: true,
                updatedAt: now,
              },
            });
        }
      }

      // Process tiers
      if (tiers) {
        for (const [tierIndex, tier] of tiers.entries()) {
          const paddleName = tier.billingName ?? firstLocaleValue(tier.displayName);
          const presentation = tierPresentation(tierIndex, tier.featured);
          const configData = {
            credits: tier.credits ?? [],
            features: tier.features ?? [],
            ...(tier.monthlyPrice ? { monthlyPrice: tier.monthlyPrice } : {}),
            ...(tier.annualPrice ? { annualPrice: tier.annualPrice } : {}),
            ...(tier.oneTimePrice ? { oneTimePrice: tier.oneTimePrice } : {}),
            ...(tier.monthlyPrice || tier.annualPrice || tier.oneTimePrice ? { currency: tier.currency ?? 'EUR' } : {}),
            ...presentation,
            // Order S9: false keeps the tier off the public list and the widgets.
            listed: tier.listed !== false,
          };

          // A tier with no price has nothing to create in the payment
          // provider, whatever it is called. This used to require the key to
          // be literally 'free', so an app declaring "drop" or a not-yet-priced
          // "pro" would try to create a product and fail — which made
          // self-registration impossible for any catalogue that does not name
          // its free plan "free".
          if (!tier.monthlyPrice && !tier.annualPrice && !tier.oneTimePrice) {
            await db
              .insert(billingConfig)
              .values({
                appId,
                configType: 'tier',
                configKey: tier.key,
                displayName: tier.displayName,
                billingName: tier.billingName ?? null,
                configData,
                providerProductId: null,
                providerPriceIds: null,
                active: true,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: [billingConfig.appId, billingConfig.configType, billingConfig.configKey],
                set: {
                  displayName: tier.displayName,
                  billingName: tier.billingName ?? null,
                  configData,
                  active: true,
                  updatedAt: now,
                },
              });

            tierResults.push({
              key: tier.key,
              provider_product_id: '',
              provider_price_ids: {},
            });
            continue;
          }

          // The prices a declared interval needs and the stored row does not
          // have yet. On a brand-new tier that is every declared one; on an
          // existing product it is an interval DECLARED SINCE — a tier that
          // gains an annual price, or a one-time price (order S10). Those used
          // to be skipped without a word: the product existed, so convergence
          // only rewrote the displayed amounts, and the pricing table offered a
          // price the checkout could not sell.
          const existing = existingByKey.get(`tier:${tier.key}`);
          const storedPriceIds = { ...((existing?.providerPriceIds as Record<string, string> | null) ?? {}) };
          const wanted: Array<{ interval: 'monthly' | 'yearly' | 'once'; amount: string }> = [];
          if (tier.monthlyPrice) wanted.push({ interval: 'monthly', amount: tier.monthlyPrice });
          if (tier.annualPrice) wanted.push({ interval: 'yearly', amount: tier.annualPrice });
          if (tier.oneTimePrice) wanted.push({ interval: 'once', amount: tier.oneTimePrice });

          let productId = existing?.providerProductId ?? null;
          if (productId) {
            // A declared amount that no longer matches the one the provider
            // price was created with. The row below is about to display the new
            // amount while checkout goes on charging the old one, so say so —
            // loudly, and in the response to the call that caused it.
            const drift = priceDrift(existing!.configData, tier);
            if (drift.length > 0) {
              const summary =
                `Tier '${tier.key}' declares ` +
                drift.map((d) => `${d.field} ${d.declared} (charging ${d.charging})`).join(', ') +
                `. The pricing table will show the DECLARED amount, but checkout keeps ` +
                `charging the old one: provider price ids are created once and a provider ` +
                `price is immutable, so convergence cannot re-price an existing tier. ` +
                `Change the price in the provider and update the stored price ids, or ` +
                `declare a NEW tier key and stop offering this one.`;
              logger.error(
                { appId, tierKey: tier.key, providerProductId: productId, drift },
                summary,
              );
              warnings.push({
                code: 'PRICE_CHANGE_NOT_APPLIED',
                configType: 'tier',
                key: tier.key,
                provider_product_id: productId,
                drift,
                message: summary,
              });
            }
            // The card-statement text follows the declaration on every
            // convergence: set, changed, or (null) removed.
            if (productDescriptor !== undefined) {
              if (await ownerOf(productId) === appId) {
                await billingProvider.updateProduct(productId, { statementDescriptor: productDescriptor });
              } else {
                logger.warn({ appId, tierKey: tier.key, productId }, 'The tier names a product that was not created for this app; its card-statement text stays as it is');
              }
            }
          } else {
            // Create Paddle product (prefixed with app name for invoice clarity)
            const product = await billingProvider.createProduct({
              name: `${appDisplayName} — ${paddleName}`,
              description: `${appDisplayName}: ${paddleName} subscription tier`,
              metadata: { app_id: appId, tier_key: tier.key },
              ...(productDescriptor ? { statementDescriptor: productDescriptor } : {}),
            });
            productsCreated++;
            productId = product.productId;
          }

          // Only the intervals the tier still declares stay sellable. A price
          // the app stopped declaring is dropped from the row (its product
          // keeps resolving existing subscriptions to this tier).
          const priceIds: Record<string, string> = {};
          for (const { interval } of wanted) {
            if (storedPriceIds[interval]) priceIds[interval] = storedPriceIds[interval];
          }
          const dropped = Object.keys(storedPriceIds).filter((k) => !(k in priceIds));
          if (dropped.length > 0) {
            logger.warn({ appId, tierKey: tier.key, dropped }, 'A tier no longer declares these intervals; they are no longer sold');
          }
          const missing = wanted.filter(({ interval }) => !priceIds[interval]);
          if (existing?.providerProductId && missing.length > 0) {
            // None is a product somebody made by hand, which only the operator can name here.
            const owner = await ownerOf(productId);
            if (owner && owner !== appId) {
              logger.error({ appId, tierKey: tier.key, productId, owner }, 'The tier names a product of another app; correct its row in billing_config');
              throw new ConflictError(`Tier '${tier.key}' names a provider product that belongs to another app; the operator has to correct it`);
            }
          }
          for (const { interval, amount } of missing) {
            const price = await billingProvider.createPrice(productId, {
              amount: toCents(amount),
              currency: tier.currency ?? 'EUR',
              type: interval === 'once' ? 'one_time' : 'recurring',
              ...(interval === 'once' ? {} : { billingPeriod: interval }),
              metadata: { app_id: appId, tier_key: tier.key, interval },
            });
            priceIds[interval] = price.priceId;
            if (existing?.providerProductId) {
              logger.info({ appId, tierKey: tier.key, interval, priceId: price.priceId }, 'Created the price for an interval declared on an existing tier');
            }
          }

          // Upsert billing_config row
          await db
            .insert(billingConfig)
            .values({
              appId,
              configType: 'tier',
              configKey: tier.key,
              displayName: tier.displayName,
              billingName: tier.billingName ?? null,
              configData,
              providerProductId: productId,
              providerPriceIds: priceIds,
              active: true,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [billingConfig.appId, billingConfig.configType, billingConfig.configKey],
              set: {
                displayName: tier.displayName,
                billingName: tier.billingName ?? null,
                configData,
                providerProductId: productId,
                providerPriceIds: priceIds,
                active: true,
                updatedAt: now,
              },
            });

          tierResults.push({
            key: tier.key,
            provider_product_id: productId,
            provider_price_ids: priceIds,
          });
        }
      }

      // Process credit packs
      if (creditPacks) {
        for (const pack of creditPacks) {
          const paddleName = pack.billingName ?? firstLocaleValue(pack.displayName);

          // Check if Paddle products already exist for this credit pack
          const existing = existingByKey.get(`credit_pack:${pack.key}`);
          if (existing?.providerProductId) {
            // Same trap, same reason: the pack's one-time price was created on
            // the first registration and cannot be edited afterwards.
            const drift = priceDrift(existing.configData, pack);
            if (drift.length > 0) {
              const summary =
                `Credit pack '${pack.key}' declares ` +
                drift.map((d) => `${d.field} ${d.declared} (charging ${d.charging})`).join(', ') +
                `. The pack will be DISPLAYED at the declared amount and SOLD at the old ` +
                `one: a provider price is immutable, so convergence cannot re-price an ` +
                `existing pack. Re-price in the provider, or declare a new pack key.`;
              logger.error(
                { appId, packKey: pack.key, providerProductId: existing.providerProductId, drift },
                summary,
              );
              warnings.push({
                code: 'PRICE_CHANGE_NOT_APPLIED',
                configType: 'credit_pack',
                key: pack.key,
                provider_product_id: existing.providerProductId,
                drift,
                message: summary,
              });
            }

            creditPackResults.push({
              key: pack.key,
              provider_product_id: existing.providerProductId,
              provider_price_ids: (existing.providerPriceIds as Record<string, string>) ?? {},
            });

            // Still update the config data
            await db
              .update(billingConfig)
              .set({
                displayName: pack.displayName,
                billingName: pack.billingName ?? null,
                configData: {
                  credits: pack.credits,
                  price: pack.price,
                  currency: pack.currency ?? 'EUR',
                },
                updatedAt: now,
              })
              .where(
                and(
                  eq(billingConfig.appId, appId),
                  eq(billingConfig.configType, 'credit_pack'),
                  eq(billingConfig.configKey, pack.key),
                ),
              );
            continue;
          }

          // Create Paddle product (prefixed with app name for invoice clarity)
          const product = await billingProvider.createProduct({
            name: `${appDisplayName} — ${paddleName}`,
            description: `${appDisplayName}: ${paddleName} credit pack`,
            metadata: { app_id: appId, pack_key: pack.key },
          });
          productsCreated++;

          // Create one-time price
          const price = await billingProvider.createPrice(product.productId, {
            amount: toCents(pack.price),
            currency: pack.currency ?? 'EUR',
            type: 'one_time',
            metadata: { app_id: appId, pack_key: pack.key },
          });

          const priceIds = { one_time: price.priceId };

          // Upsert billing_config row
          await db
            .insert(billingConfig)
            .values({
              appId,
              configType: 'credit_pack',
              configKey: pack.key,
              displayName: pack.displayName,
              billingName: pack.billingName ?? null,
              configData: {
                credits: pack.credits,
                price: pack.price,
                currency: pack.currency ?? 'EUR',
              },
              providerProductId: product.productId,
              providerPriceIds: priceIds,
              active: true,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [billingConfig.appId, billingConfig.configType, billingConfig.configKey],
              set: {
                displayName: pack.displayName,
                billingName: pack.billingName ?? null,
                configData: {
                  credits: pack.credits,
                  price: pack.price,
                  currency: pack.currency ?? 'EUR',
                },
                providerProductId: product.productId,
                providerPriceIds: priceIds,
                active: true,
                updatedAt: now,
              },
            });

          creditPackResults.push({
            key: pack.key,
            provider_product_id: product.productId,
            provider_price_ids: priceIds,
          });
        }
      }

      return reply.status(201).send({
        appId,
        products_created: productsCreated,
        tiers: tierResults,
        creditPacks: creditPackResults,
        // Present only when something is wrong, so an app that logs a
        // non-empty `warnings` array logs nothing on an ordinary boot.
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    });

    // DELETE /internal/apps/:appId/billing — archive Paddle products and remove config
    fastify.delete<{ Params: { appId: string } }>(
      '/internal/apps/:appId/billing',
      async (request, reply) => {
        const { appId } = request.params;

        // Find all billing configs with Paddle product IDs so we can archive them
        const configs = await db.query.billingConfig.findMany({
          where: eq(billingConfig.appId, appId),
        });

        const productIds = configs
          .map((c) => c.providerProductId)
          .filter((id): id is string => !!id);

        // Archive each Paddle product (best-effort, log failures)
        for (const productId of productIds) {
          try {
            if (await ownerOf(productId) !== appId) {
              logger.warn({ productId, appId }, 'The app names a product that was not created for it; it is not archived');
              continue;
            }
            await billingProvider.archiveProduct(productId);
          } catch (err) {
            logger.warn({ err, productId, appId }, 'Failed to archive Paddle product during billing rollback');
          }
        }

        // Remove all billing config rows for this app
        await db
          .delete(billingConfig)
          .where(eq(billingConfig.appId, appId));

        return reply.status(204).send();
      },
    );
  };
}
