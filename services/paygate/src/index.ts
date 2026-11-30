import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify, { type FastifyError } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { eq, and } from 'drizzle-orm';
import { createPaygateDb, createPlatformDb, billingConfig, apps } from '@saas-stack/db';
import {
  createLogger,
  createRedisClient,
  AppError,
  InsufficientCreditsError,
  ProviderError,
  checkRateLimit,
  createOriginChecker,
  appWebOriginsFromConfig,
  createMailer,
  MailTemplateStore,
  resolveSecretEncryptionPassword, normalizeStatementDescriptorSuffix } from '@saas-stack/shared';
import type { AppLegalConfig, RateLimitConfig } from '@saas-stack/shared';
import { outboundRequest, resolveOutboundTarget } from '@saas-stack/shared';
import type { BillingProvider } from '@saas-stack/shared';
import { loadPaygateConfig, resolveMailConfig } from './config.js';
import { PaddleAdapter } from './adapters/paddle/index.js';
import { StripeAdapter } from './adapters/stripe/index.js';
import { CreditService } from './services/credit-service.js';
import { SubscriptionService } from './services/subscription-service.js';
import { LicenseService } from './services/license-service.js';
import { NotificationService, dateVars } from './services/notification-service.js';
import { AppMailerRegistry } from './services/app-mailer-registry.js';
import { ReminderService } from './services/reminder-service.js';
import { CustomerSettingsService } from './services/customer-settings.js';
import { CheckoutLegalTexts } from './services/checkout-legal-texts.js';
import { CancellationService, GatewayAccountDirectory } from './services/cancellation-service.js';
import { cancellationRoutes } from './routes/cancellations.js';
import { CheckoutOrderService } from './services/checkout-orders.js';
import { orderRoutes } from './routes/orders.js';
import { ContractDocuments } from './services/contract-documents.js';
import { EntitlementService } from './services/entitlement-service.js';
import { AppWebhookService } from './services/app-webhooks.js';
import { OrgInvoiceService, type OrgInvoiceProvider } from './services/org-invoices.js';
import { orgInvoiceRoutes } from './routes/org-invoices.js';
import { StoreService } from './services/store-service.js';
import { storeRoutes } from './routes/stores.js';
import { createAppAdminAuth, createAppUserAuth, createPublicAuth } from './middleware/auth.js';
import { subscriptionRoutes } from './routes/subscriptions.js';
import { creditRoutes } from './routes/credits.js';
import { checkoutRoutes } from './routes/checkout.js';
import { adminRoutes } from './routes/admin.js';
import { billingConfigRoutes } from './routes/billing-config.js';
import { webhookRoutes } from './routes/webhooks.js';
import { transactionRoutes } from './routes/transactions.js';
import { internalBillingRoutes } from './routes/internal.js';
import { gdprInternalRoutes } from './routes/gdpr.js';
import { publicRoutes } from './routes/public.js';
import { licenseRoutes } from './routes/licenses.js';
import { platformAdminRoutes } from './routes/platform-admin.js';
import { originOf } from './routes/return-url.js';
import { GatewayDirectory } from './services/gateway-directory.js';
import { providerMode } from './services/subscription-overview.js';

async function main() {
  const config = loadPaygateConfig();
  const logger = createLogger('paygate');

  logger.info('Starting paygate service...');

  // Database connections
  const paygateDb = createPaygateDb(config.DATABASE_URL);
  const platformDb = createPlatformDb(config.PLATFORM_DB_URL);

  // Redis
  const redis = createRedisClient(config.REDIS_URL, logger);

  // The checkout wording, read by the adapter, the order page and the
  // contract confirmation: the app's own (order S24), else the operator's
  // (order S7), else the built-in. An app's text at an https URL is fetched
  // under the same address rules as its GDPR webhooks, and must be plain
  // text or Markdown.
  const allowPrivateLegalUrls = process.env.GDPR_WEBHOOK_ALLOW_PRIVATE === 'true';
  const checkoutLegalTexts = new CheckoutLegalTexts(config.LEGAL_DIR || undefined, logger, {
    legalOf: async (appId) => {
      const rows = await platformDb.select({ config: apps.config }).from(apps).where(eq(apps.appId, appId)).limit(1);
      return (rows[0]?.config as { legal?: AppLegalConfig | null } | null)?.legal ?? undefined;
    },
    fetchText: async (url) => {
      const target = await resolveOutboundTarget(url, 'legal text', { allowPrivate: allowPrivateLegalUrls, httpsOnly: !allowPrivateLegalUrls });
      const res = await outboundRequest(target, 'legal text', { timeoutMs: 10_000, maxBytes: 256 * 1024 });
      if (!res.ok) throw new Error(`answered ${res.status}`);
      const type = String(res.contentType ?? '').split(';')[0].trim().toLowerCase();
      if (type && type !== 'text/plain' && type !== 'text/markdown') {
        throw new Error(`served as ${type}; a legal text is served as text/plain or text/markdown`);
      }
      return res.body.toString('utf8');
    },
  });

  // Billing provider adapter
  let billingProvider: BillingProvider;

  switch (config.BILLING_PROVIDER) {
    case 'paddle':
      billingProvider = new PaddleAdapter(
        {
          apiKey: config.PADDLE_API_KEY,
          webhookSecret: config.PADDLE_WEBHOOK_SECRET,
          environment: config.PADDLE_ENVIRONMENT,
        },
        logger,
      );
      break;
    case 'stripe':
      billingProvider = new StripeAdapter(
        {
          secretKey: config.STRIPE_SECRET_KEY,
          webhookSecret: config.STRIPE_WEBHOOK_SECRET,
          checkoutTosConsent: config.STRIPE_CHECKOUT_TOS_CONSENT,
          automaticTax: config.STRIPE_AUTOMATIC_TAX,
          allowPromotionCodes: config.STRIPE_ALLOW_PROMOTION_CODES,
          taxBehavior: config.STRIPE_TAX_BEHAVIOR,
          legalName: config.BRAND_LEGAL_NAME,
          vatId: config.BRAND_VAT_ID,
          termsUrl: config.BRAND_TERMS_URL,
          legalTexts: checkoutLegalTexts,
          // An app's own name on its customers' card statements, for its
          // one-time checkouts (statement-descriptor.ts in shared).
          statementDescriptorSuffixOf: async (appId) => {
            const rows = await paygateDb
              .select({ configData: billingConfig.configData })
              .from(billingConfig)
              .where(and(eq(billingConfig.appId, appId), eq(billingConfig.configType, 'settings'), eq(billingConfig.configKey, 'defaults')))
              .limit(1);
            return normalizeStatementDescriptorSuffix((rows[0]?.configData as { statementDescriptorSuffix?: unknown } | undefined)?.statementDescriptorSuffix);
          },
        },
        logger,
      );
      logger.info(
        {
          tosConsent: config.STRIPE_CHECKOUT_TOS_CONSENT,
          automaticTax: config.STRIPE_AUTOMATIC_TAX,
          taxBehavior: config.STRIPE_TAX_BEHAVIOR,
          invoiceFooter: Boolean(config.BRAND_LEGAL_NAME || config.BRAND_VAT_ID),
        },
        'Stripe checkout compliance settings',
      );
      if (!config.BRAND_LEGAL_NAME) {
        logger.warn('BRAND_LEGAL_NAME is not set — Stripe invoices carry no legal footer naming the seller');
      }
      break;
    default:
      throw new Error(`Unsupported billing provider: ${config.BILLING_PROVIDER}`);
  }

  // Services
  const creditService = new CreditService(paygateDb, logger);
  const subscriptionService = new SubscriptionService(paygateDb, logger);
  // Order S11, after legal review only.
  subscriptionService.germanMonthlyNotice = config.STRIPE_DE_MONTHLY_NOTICE && config.BILLING_PROVIDER === 'stripe';
  const customerSettings = new CustomerSettingsService(paygateDb, logger);
  // Everything a customer has unlocked, from every source (order S8).
  const entitlements = new EntitlementService(
    paygateDb,
    subscriptionService,
    {
      portalUrl: config.PORTAL_PUBLIC_URL || undefined,
      googlePackageName: async (appId) => {
        const rows = await platformDb.select({ config: apps.config }).from(apps).where(eq(apps.appId, appId)).limit(1);
        return (rows[0]?.config as { stores?: { google?: { packageName?: string } } } | null)?.stores?.google?.packageName ?? null;
      },
    },
    logger,
  );

  // Transactional mail: everything the stack says about money and licences.
  // With no relay configured a licence is still issued and still fetchable —
  // it is simply recorded as not delivered, which is the honest outcome rather
  // than a silent one.
  const stackMailer = createMailer(resolveMailConfig(config), logger);
  if (!stackMailer.configured) {
    logger.warn(
      'No mail relay configured (MAIL_SMTP_HOST / MAIL_FROM) — no subscription, payment or licence mail will be sent for any app that has not declared its own SMTP transport',
    );
  }
  // Per-app transports. An app that declares its own `email.smtp` block sends
  // through its OWN server, which is the only server authorised to send from
  // its own domain; everything else keeps using the relay above.
  const secretPassword = resolveSecretEncryptionPassword(config);
  if (!secretPassword) {
    logger.warn(
      'Neither SECRET_ENCRYPTION_PASSWORD nor LICENSE_ROOT_PASSWORD is set — an app that declared an authenticated SMTP transport cannot have its password opened, and its mail will fail rather than go out through the stack relay',
    );
  }
  const mailers = new AppMailerRegistry(stackMailer, secretPassword, logger);
  const mailTemplates = new MailTemplateStore(config.MAIL_TEMPLATE_DIR, logger);
  const notifications = new NotificationService(
    paygateDb,
    platformDb,
    config,
    mailers,
    mailTemplates,
    logger,
    customerSettings,
    // What a purchase confirmation carries (order S22). Document URLs are
    // fetched under the same address rules as an app's GDPR webhooks.
    new ContractDocuments(paygateDb, platformDb, checkoutLegalTexts, {
      ...config,
      ALLOW_PRIVATE_DOCUMENT_URLS: process.env.GDPR_WEBHOOK_ALLOW_PRIVATE === 'true',
    }, logger),
  );
  const licenseService = new LicenseService(paygateDb, platformDb, config, notifications, logger);
  // The app is told when a customer's entitlement changes (order S13).
  const appWebhooks = new AppWebhookService(paygateDb, platformDb, entitlements, logger, {
    allowPrivate: process.env.GDPR_WEBHOOK_ALLOW_PRIVATE === 'true',
  });
  subscriptionService.onChange = (appId, userId) => appWebhooks.entitlementChanged(appId, userId);
  // App Store and Google Play purchases (orders S16–S18).
  const storeService = new StoreService(paygateDb, platformDb, subscriptionService, notifications, secretPassword, logger);
  const reminders = new ReminderService(paygateDb, config, notifications, logger, appWebhooks, storeService);
  // Invoices for organisations, paid by transfer (order S14). Stripe only.
  const orgInvoiceService = new OrgInvoiceService(
    paygateDb,
    billingProvider instanceof StripeAdapter ? (billingProvider as unknown as OrgInvoiceProvider) : null,
    config,
    logger,
  );
  const orders = new CheckoutOrderService(
    paygateDb,
    {
      // Paddle is merchant of record and runs its own purchase page; the
      // order page is for the provider whose button cannot say it.
      enabled: config.CHECKOUT_ORDER_PAGE && config.BILLING_PROVIDER === 'stripe',
      portalUrl: config.PORTAL_PUBLIC_URL || undefined,
      taxBehavior: config.STRIPE_TAX_BEHAVIOR,
      legalTexts: checkoutLegalTexts,
      // A plan change through the order page (checkout-orders.ts): made with
      // the preview's moment, confirmed by mail with the contract documents.
      changes: {
        change: async ({ appId, userId, tier, billingCycle, prorationDate }) => {
          await subscriptionService.change(
            appId, userId, tier, billingCycle, 'prorated_immediately', billingProvider,
            await getBillingConfigRows(appId), { prorationDate },
          );
        },
        confirmed: async (o) => {
          try {
            const due = o.dueNow !== null ? Number(o.dueNow) : 0;
            await notifications.notify({
              key: 'subscription.changed',
              appId: o.appId,
              userId: o.userId,
              dedupeKey: `change_${o.orderId}`,
              contract: { kind: 'subscription' },
              vars: {
                planName: await notifications.planDisplayName(o.appId, o.tier),
                ...(o.previousTier && o.previousTier !== o.tier
                  ? { previousPlanName: await notifications.planDisplayName(o.appId, o.previousTier) }
                  : {}),
                billingCycle: o.billingCycle,
                ...(o.amount && o.currency ? { amount: o.amount, currency: o.currency } : {}),
                ...(due > 0 ? { chargedAmount: due.toFixed(2) } : {}),
                ...(due < 0 ? { creditAmount: (-due).toFixed(2) } : {}),
                ...dateVars('nextBilling', o.nextBillingAt),
              },
            });
          } catch (err) {
            logger.error({ err, orderId: o.orderId, appId: o.appId }, 'The plan change was made, but its order confirmation could not be sent');
          }
        },
      },
    },
    logger,
  );
  const cancellations = new CancellationService(
    paygateDb,
    subscriptionService,
    billingProvider,
    notifications,
    new GatewayAccountDirectory(config.AUTH_GATEWAY_URL, config.PLATFORM_ADMIN_KEY, logger),
    config,
    logger,
  );

  // Auth middleware
  if (!config.AUTH_TOKEN_ISSUER) {
    logger.warn('AUTH_TOKEN_ISSUER is not set — user JWT issuer verification is disabled');
  }
  const appAdminAuth = createAppAdminAuth({ platformDb, redis, logger, platformAdminKey: config.PLATFORM_ADMIN_KEY });
  const appUserAuth = createAppUserAuth({ platformDb, redis, logger, expectedIssuer: config.AUTH_TOKEN_ISSUER });
  const publicAuth = createPublicAuth({
    platformDb,
    redis,
    logger,
    expectedIssuer: config.AUTH_TOKEN_ISSUER,
    // The stack's hosted plan page holds a token minted for the portal's own
    // client, not for the app in the URL. Unset, that page cannot call billing
    // at all; see STACK_PORTAL_CLIENT_ID in config.ts for why widening this
    // does not widen whose billing anyone can reach.
    stackPortalClientId: config.STACK_PORTAL_CLIENT_ID || undefined,
  });

  // Helper to get billing config rows
  async function getBillingConfigRows(appId: string) {
    const rows = await paygateDb
      .select({
        configKey: billingConfig.configKey,
        configData: billingConfig.configData,
        providerPriceIds: billingConfig.providerPriceIds,
      })
      .from(billingConfig)
      .where(
        and(
          eq(billingConfig.appId, appId),
          eq(billingConfig.configType, 'tier'),
        ),
      );
    return rows;
  }

  // Where a customer lands after leaving the provider's billing portal. Derived
  // per app so a tenant's customer never returns to another tenant's site: the
  // app's own web origin first, its registered domain as fallback. Keycloak
  // wildcard origins ('*', '+') are not usable as a redirect target.
  async function resolveAppReturnUrl(appId: string): Promise<string | undefined> {
    const rows = await platformDb
      .select({ domain: apps.domain, config: apps.config })
      .from(apps)
      .where(eq(apps.appId, appId))
      .limit(1);

    const row = rows[0];
    if (!row) return undefined;

    const webOrigins = (row.config as { auth?: { webOrigins?: string[] } } | null)?.auth?.webOrigins;
    const origin = webOrigins?.find((o) => /^https?:\/\//.test(o));
    if (origin) return origin;

    return row.domain ? `https://${row.domain}` : undefined;
  }

  // The origins a caller may name as a portal `return_url`: everything the
  // app declared it lives on, plus the stack's own web surface (the hosted
  // plan page returns to itself). Wildcards Keycloak accepts ('*', '+') are
  // not origins and are dropped by `originOf`.
  async function resolveAppAllowedOrigins(appId: string): Promise<string[]> {
    const rows = await platformDb
      .select({ domain: apps.domain, config: apps.config })
      .from(apps)
      .where(eq(apps.appId, appId))
      .limit(1);

    const row = rows[0];
    const auth = (row?.config as { auth?: { webOrigins?: string[]; redirectUris?: string[] } } | null)?.auth;
    const candidates = [
      ...(auth?.webOrigins ?? []),
      ...(auth?.redirectUris ?? []),
      ...(row?.domain ? [`https://${row.domain}`] : []),
      ...config.CORS_ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean),
      // The realm issuer lives on the stack's own hostname — the one that
      // serves the hosted plan page — so its origin is the stack's origin.
      ...(config.AUTH_TOKEN_ISSUER ? [config.AUTH_TOKEN_ISSUER] : []),
    ];
    return candidates.map(originOf).filter((o): o is string => Boolean(o));
  }

  // The document a checkout's terms consent links to: the app's own `terms`
  // document when it declared one, else its first declared consent, else the
  // operator's default. An app that declared nothing and an operator who set
  // nothing get a consent checkbox with Stripe's own wording and the
  // account's ToS URL behind it — still a consent, just not to a document the
  // stack chose.
  async function resolveAppTermsUrl(appId: string): Promise<string | undefined> {
    const rows = await platformDb
      .select({ config: apps.config })
      .from(apps)
      .where(eq(apps.appId, appId))
      .limit(1);

    const cfg = (rows[0]?.config ?? {}) as {
      consents?: Array<{ key?: string; url?: string }> | null;
      terms?: { url?: string } | null;
    };
    const consents = Array.isArray(cfg.consents) ? cfg.consents : [];
    const terms = consents.find((c) => c.key === 'terms')?.url ?? cfg.terms?.url ?? consents[0]?.url;
    return terms || config.BRAND_TERMS_URL || undefined;
  }

  // Resolve the credit pack (and its authoritative credit amounts) for a given
  // provider price id, so credit grants are derived server-side at checkout
  // instead of being trusted from the client.
  async function resolveCreditPackByPrice(
    appId: string,
    priceId: string,
  ): Promise<{ credits: Array<{ id: string; amount: number }> } | null> {
    const rows = await paygateDb
      .select({
        configData: billingConfig.configData,
        providerPriceIds: billingConfig.providerPriceIds,
      })
      .from(billingConfig)
      .where(
        and(
          eq(billingConfig.appId, appId),
          eq(billingConfig.configType, 'credit_pack'),
          eq(billingConfig.active, true),
        ),
      );

    for (const row of rows) {
      const priceIds = (row.providerPriceIds ?? {}) as Record<string, string>;
      if (Object.values(priceIds).includes(priceId)) {
        const data = (row.configData ?? {}) as { credits?: Array<{ id: string; amount: number }> };
        return { credits: data.credits ?? [] };
      }
    }
    return null;
  }

  // Create Fastify instance
  const fastify = Fastify({
    logger: false, // We use our own pino logger
    bodyLimit: 1048576, // 1MB
    // Trust only the private ranges the Caddy gate / Traefik hop through, so
    // request.ip resolves to the real client and X-Forwarded-For sent by
    // internet clients can't spoof rate-limit/lockout buckets.
    trustProxy: ['loopback', 'uniquelocal'],
  });

  // Add rawBody support for webhook signature verification.
  //
  // TWO THINGS THIS HAS TO GET RIGHT THAT THE OBVIOUS VERSION DID NOT.
  //
  // An EMPTY body is legitimate. `POST /internal/apps/:appId/mail/invalidate`
  // carries its entire meaning in the URL and sends nothing; so does any
  // bodyless POST whose client sets a Content-Type out of habit. Fastify's own
  // JSON parser special-cases that and yields no body. This one fed `''` to
  // JSON.parse, got `SyntaxError: Unexpected end of JSON input`, and — because
  // the error carried no statusCode — the error handler could only call it a
  // 500. platform-api turned that into `502 ProviderError (paygate)` on EVERY
  // onboard and update, for every app. The warning was harmless and the cache
  // healed on its TTL, so the only real damage was that the log line meant
  // nothing: a genuine invalidation failure looked exactly like the noise.
  //
  // A MALFORMED body is the caller's fault, so it must answer 400, not 500. A
  // 5xx says paygate broke; only a 4xx tells the caller to fix its request.
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (req, body, done) => {
      const raw = (body as string | undefined) ?? '';
      // Attach rawBody to the request (webhook signatures are over the bytes).
      (req as unknown as { rawBody: string }).rawBody = raw;

      if (raw.trim() === '') {
        done(null, undefined);
        return;
      }

      try {
        done(null, JSON.parse(raw));
      } catch (err) {
        const parseError = err as Error & { statusCode?: number; code?: string };
        parseError.statusCode = 400;
        parseError.code = 'FST_ERR_CTP_INVALID_JSON_BODY';
        done(parseError, undefined);
      }
    },
  );

  // CORS: reflect only allowlisted origins — the static env allowlist plus
  // the registered app domains (widgets on tenant sites call paygate directly).
  const checkOrigin = createOriginChecker({
    staticOrigins: config.CORS_ALLOWED_ORIGINS,
    loadAppOrigins: async () => {
      const rows = await platformDb
        .select({ domain: apps.domain, config: apps.config })
        .from(apps)
        .where(eq(apps.status, 'active'));
      return {
        domains: rows.map((r) => r.domain).filter((d): d is string => !!d),
        origins: rows.flatMap((r) => appWebOriginsFromConfig(r.config)),
      };
    },
    logger,
  });

  await fastify.register(cors, {
    origin: checkOrigin,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-User-Token', 'X-Idempotency-Key'],
    credentials: true,
  });

  // Security headers
  await fastify.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  });

  // ── Rate Limiting ─────────────────────────────────────────
  const rateLimitConfig: RateLimitConfig = {
    keyPrefix: 'rl:paygate',
    maxRequests: 100,
    windowSeconds: 60,
  };

  fastify.addHook('onRequest', async (request, reply) => {
    if (request.url === '/health') return;
    let result;
    try {
      result = await checkRateLimit(redis, rateLimitConfig, request.ip);
    } catch (err) {
      // Fail closed: without Redis there is no rate limiting or lockout, so
      // refuse traffic instead of silently dropping brute-force protection.
      logger.error({ err }, 'Rate limiter unavailable (Redis down?), failing closed');
      return reply.status(503).send({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable' },
      });
    }
    reply.header('X-RateLimit-Limit', result.limit);
    reply.header('X-RateLimit-Remaining', result.remaining);
    if (!result.allowed) {
      return reply.status(429).send({
        error: { code: 'RATE_LIMITED', message: 'Too many requests' },
      });
    }
  });

  // Global error handler
  fastify.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error instanceof InsufficientCreditsError) {
      logger.warn({ err: error, path: request.url }, 'Insufficient credits');
      return reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
        details: error.details,
      });
    }

    // Provider errors carry raw Stripe/Paddle response bodies — log the detail
    // server-side but never relay it to the caller.
    if (error instanceof ProviderError) {
      logger.error({ err: error, path: request.url }, 'Billing provider error');
      const status = error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 502;
      return reply.status(status).send({
        error: error.code,
        message: 'The billing provider rejected the request',
        details: { provider: error.details?.provider },
      });
    }

    if (error instanceof AppError) {
      logger.warn({ err: error, path: request.url }, 'Application error');
      return reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
        details: error.details,
      });
    }

    // Fastify validation errors
    if (error.validation) {
      return reply.status(400).send({
        error: 'VALIDATION_ERROR',
        message: error.message,
      });
    }

    // A body-parse or routing failure Fastify already classified as the
    // caller's fault. Relaying it as a 500 would tell an operator paygate is
    // broken when the request simply was.
    if (typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      logger.warn({ err: error, path: request.url }, 'Rejected a malformed request');
      return reply.status(error.statusCode).send({
        error: error.code ?? 'BAD_REQUEST',
        message: 'The request could not be read',
      });
    }

    logger.error({ err: error, path: request.url }, 'Unhandled error');
    return reply.status(500).send({
      error: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
    });
  });

  // Health check
  fastify.get('/health', async () => {
    return { status: 'ok', service: 'paygate' };
  });

  // Serve widgets JS (loaded once at startup)
  // __dirname = /app/services/paygate/dist/, widget at /app/widgets/
  const widgetJsPath = resolve(__dirname, '../../../widgets/saas-stack-widgets.js');
  let widgetJs: string | null = null;
  try {
    widgetJs = readFileSync(widgetJsPath, 'utf8');
    logger.info('Loaded saas-stack-widgets.js for static serving');
  } catch {
    logger.warn('saas-stack-widgets.js not found, /static/ route disabled');
  }

  if (widgetJs) {
    const js = widgetJs;
    fastify.get('/static/saas-stack-widgets.js', async (_request, reply) => {
      return reply
        .header('Content-Type', 'application/javascript; charset=utf-8')
        .header('Cache-Control', 'public, max-age=300')
        .header('Access-Control-Allow-Origin', '*')
        .header('Cross-Origin-Resource-Policy', 'cross-origin')
        .send(js);
    });
  }

  // Internal routes (platform admin key auth)
  await fastify.register(internalBillingRoutes({
    billingProvider,
    db: paygateDb,
    platformAdminKey: config.PLATFORM_ADMIN_KEY,
    notifications,
    logger,
  }));

  // GDPR routes (platform admin key auth). Separate from the billing internals
  // because they answer to a different obligation and because platform-api,
  // which owns the operator-facing GDPR endpoints, cannot reach paygate_db.
  await fastify.register(gdprInternalRoutes({
    db: paygateDb,
    billingProvider,
    platformAdminKey: config.PLATFORM_ADMIN_KEY,
    logger,
  }));

  // The public cancellation page's button (order S6), platform key only.
  await fastify.register(cancellationRoutes({ cancellations, platformAdminKey: config.PLATFORM_ADMIN_KEY }));
  // The order page's two calls (order S21), platform key only.
  await fastify.register(orderRoutes({ orders, platformAdminKey: config.PLATFORM_ADMIN_KEY }));

  // Register route plugins
  await fastify.register(subscriptionRoutes, {
    subscriptionService,
    creditService,
    billingProvider,
    appUserAuth,
    getBillingConfigRows,
  });

  await fastify.register(creditRoutes, {
    creditService,
    subscriptionService,
    appUserAuth,
  });

  await fastify.register(checkoutRoutes, {
    billingProvider,
    subscriptionService,
    appUserAuth,
    resolveCreditPackByPrice,
    resolveAppReturnUrl,
    resolveAppTermsUrl,
    getBillingConfigRows,
    customerSettings,
    portalUrl: config.PORTAL_PUBLIC_URL,
    orders,
    entitlements,
  });

  await fastify.register(adminRoutes, {
    creditService,
    subscriptionService,
    billingProvider,
    appAdminAuth,
    getBillingConfigRows,
    db: paygateDb,
    resolveAppReturnUrl,
    resolveAppAllowedOrigins,
    resolveAppTermsUrl,
    notifications,
    customerSettings,
    portalUrl: config.PORTAL_PUBLIC_URL,
    orders,
    entitlements,
  });

  await fastify.register(billingConfigRoutes, {
    db: paygateDb,
    appAdminAuth,
  });

  await fastify.register(webhookRoutes, {
    db: paygateDb,
    billingProvider,
    creditService,
    subscriptionService,
    licenseService,
    notifications,
    logger,
    entitlements,
    orgInvoices: orgInvoiceService,
  });

  await fastify.register(storeRoutes, { stores: storeService, appAdminAuth, publicAuth });

  await fastify.register(orgInvoiceRoutes, {
    orgInvoices: orgInvoiceService,
    appAdminAuth,
    resolveAppName: async (appId: string) => {
      const rows = await platformDb.select({ displayName: apps.displayName }).from(apps).where(eq(apps.appId, appId)).limit(1);
      return rows[0]?.displayName ?? appId;
    },
  });

  await fastify.register(licenseRoutes, {
    licenseService,
    appAdminAuth,
    redis,
    logger,
    platformAdminKey: config.PLATFORM_ADMIN_KEY,
  });

  await fastify.register(transactionRoutes, {
    db: paygateDb,
    appAdminAuth,
  });

  // The operator's listings across every app (platform admin key only).
  await fastify.register(platformAdminRoutes({
    db: paygateDb,
    platformAdminKey: config.PLATFORM_ADMIN_KEY,
    directory: new GatewayDirectory(config.AUTH_GATEWAY_URL, config.PLATFORM_ADMIN_KEY, logger),
    provider: {
      name: config.BILLING_PROVIDER,
      mode: providerMode(config.BILLING_PROVIDER, {
        stripeSecretKey: config.STRIPE_SECRET_KEY,
        paddleEnvironment: config.PADDLE_ENVIRONMENT,
      }),
    },
    logger,
  }));

  await fastify.register(publicRoutes, {
    db: paygateDb,
    subscriptionService,
    creditService,
    billingProvider,
    publicAuth,
    resolveCreditPackByPrice,
    getBillingConfigRows,
    resolveAppReturnUrl,
    resolveAppAllowedOrigins,
    resolveAppTermsUrl,
    providerName: config.BILLING_PROVIDER,
    customerSettings,
    portalUrl: config.PORTAL_PUBLIC_URL,
    orders,
    entitlements,
  });

  // Start server
  try {
    await fastify.listen({ port: config.PORT, host: '0.0.0.0' });
    logger.info({ port: config.PORT }, 'Paygate service started');
    // Four of the nineteen mails answer a deadline rather than an event, so
    // something has to go looking for them.
    reminders.start();
    // The provider's self-service portal has to exist before a customer asks
    // for it. Best effort, after listen: a provider that is unreachable at
    // boot must not keep the service from answering.
    if (billingProvider.ensureBillingPortalConfiguration) {
      billingProvider
        .ensureBillingPortalConfiguration()
        .then((result) => {
          if (result && !result.created) {
            logger.info({ configurationId: result.id }, 'Billing portal configuration present');
          }
        })
        .catch((err) => {
          logger.error({ err }, 'Could not confirm the billing portal configuration; portal sessions may be refused until it exists');
        });
    }
  } catch (err) {
    logger.error({ err }, 'Failed to start paygate service');
    process.exit(1);
  }

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down paygate service...');

    try {
      reminders.stop();
      await fastify.close();
      await redis.quit();
      logger.info('Paygate service stopped');
    } catch (err) {
      logger.error({ err }, 'Error during shutdown');
    }

    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal error starting paygate service:', err);
  process.exit(1);
});
