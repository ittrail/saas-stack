/**
 * End-to-end proof that the stack's transactional mail actually sends.
 *
 *   npx tsx scripts/mail-e2e-test.ts
 *
 * The mailer is hand-rolled SMTP. "It compiles" says nothing about whether a
 * relay accepts what it writes, so this drives it against a real mail server
 * (MailHog) and a real Postgres built from the real `init-db.sql`, and reads
 * the delivered messages back over MailHog's API.
 *
 * What it exercises is the wiring, not a stub of it:
 *
 *   - `processWebhookEvent`, the actual paygate webhook handler, for the
 *     eleven mails an event produces (a one-time purchase among them).
 *     Constructing the mail is the part that could be wrong, so the test goes
 *     through the code that constructs it.
 *   - `ReminderService.runOnce`, the actual sweep, for the four mails that
 *     answer a deadline rather than an event.
 *   - `LicenseService`, with a stand-in for platform-api's signing endpoint and
 *     auth-gateway's user lookup — the only two things faked here, because
 *     neither has anything to do with mail — for the two binding mails.
 *   - `CancellationService.cancel`, the public cancellation page's service,
 *     for its confirmation (with a stand-in for the account lookup).
 *   - `NotificationService.notify` directly for `subscription.changed`: its
 *     trigger is the order page's change confirmation, which index.ts wires
 *     to a Stripe preview this test does not have.
 *
 * And it asserts, for every one of the nineteen:
 *
 *   - the message arrived at the relay;
 *   - it is multipart with BOTH a text and an HTML part, and neither is empty;
 *   - the subject is not empty;
 *   - no `{{placeholder}}` survived rendering.
 *
 * Plus, separately: that an app's declared override wins where it declared
 * one, that the app inherits the defaults where it did not, and that a
 * duplicate event mails once.
 *
 * And, because the sweep is also the retention job: that a provider payload
 * older than WEBHOOK_PAYLOAD_RETENTION_DAYS is replaced by a marker while the
 * row keeps its id, type, status and amounts, and that a fresh one is not.
 *
 * And, with a SECOND MailHog standing in for an app's own mail server: that an
 * app declaring its own `smtp` block has its mail delivered THERE and not to
 * the stack's relay, from its OWN address; that an app declaring none still
 * goes to the stack's; that an app whose own transport is broken sends nothing
 * ANYWHERE rather than falling back to the stack's server; and that the
 * password it declared is encrypted at rest and never readable back through
 * the API.
 *
 * Set MAILHOG_API and PGURL_PAYGATE/PGURL_PLATFORM to run against something
 * already up; otherwise the compose file beside it is started and stopped.
 */

import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import {
  apps as appsTable,
  financialTransactions,
  mailDeliveries,
  webhookEvents,
  createPaygateDb,
  createPlatformDb,
} from '@saas-stack/db';
import {
  createLogger,
  createMailer,
  isEncryptedSecretEnvelope,
  MailTemplateStore,
  MAIL_TEMPLATE_KEYS,
  SMTP_PASSWORD_REDACTED,
  ValidationError,
} from '@saas-stack/shared';
import type { BillingProvider, WebhookEvent } from '@saas-stack/shared';
import { AppMailerRegistry } from '../services/paygate/src/services/app-mailer-registry.js';
import { OrchestratorService } from '../services/platform-api/src/services/orchestrator.js';
import type { PlatformApiConfig } from '../services/platform-api/src/config.js';
import type { LicensingService } from '../services/platform-api/src/services/licensing-service.js';
import type { ConsentService } from '../services/platform-api/src/services/consent-service.js';
import { CreditService } from '../services/paygate/src/services/credit-service.js';
import { SubscriptionService } from '../services/paygate/src/services/subscription-service.js';
import { LicenseService } from '../services/paygate/src/services/license-service.js';
import { NotificationService, dateVars } from '../services/paygate/src/services/notification-service.js';
import { CancellationService } from '../services/paygate/src/services/cancellation-service.js';
import { memoryRedis } from '../services/paygate/test/support/redis.js';
import { ReminderService } from '../services/paygate/src/services/reminder-service.js';
import { processWebhookEvent } from '../services/paygate/src/routes/webhooks.js';
import { loadPaygateConfig } from '../services/paygate/src/config.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const COMPOSE_FILE = resolve(ROOT, 'docker_compose_mail_test/docker-compose.yml');

const OWNS_STACK = !process.env.MAILHOG_API;
const MAILHOG_API = process.env.MAILHOG_API ?? 'http://127.0.0.1:18080';
/** The second MailHog: the app's OWN mail server, not the stack's. */
const MAILHOG_APP_API = process.env.MAILHOG_APP_API ?? 'http://127.0.0.1:18081';
const SMTP_HOST = process.env.MAIL_SMTP_HOST ?? '127.0.0.1';
const SMTP_PORT = Number(process.env.MAIL_SMTP_PORT ?? 18025);
const APP_SMTP_HOST = process.env.APP_SMTP_HOST ?? '127.0.0.1';
const APP_SMTP_PORT = Number(process.env.APP_SMTP_PORT ?? 18026);
const PGURL_PAYGATE =
  process.env.PGURL_PAYGATE ?? 'postgresql://postgres:mailtest@127.0.0.1:15432/paygate_db';
const PGURL_PLATFORM =
  process.env.PGURL_PLATFORM ?? 'postgresql://postgres:mailtest@127.0.0.1:15432/platform_db';

const APP_ID = 'mailtest';
/** Declares its own `smtp` block: its mail must reach the SECOND MailHog. */
const OWN_APP_ID = 'mailtest-own';
/** Declares one that cannot connect: its mail must reach NOTHING. */
const BROKEN_APP_ID = 'mailtest-broken';
const DAY = 86_400_000;

/** The app's SMTP password, in the clear, exactly once — here. */
const APP_SMTP_PASSWORD = 'the-app-smtp-password-nobody-may-read';
/** What seals it at rest. Both platform-api and paygate must see the same one. */
const ENCRYPTION_PASSWORD = 'mail-e2e-secret-encryption-password';
const OWN_APP_FROM = 'billing@mailtest-own.test';

/** Deterministic uuids, so a failing run names the scenario that failed. */
function userId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

/**
 * The one user the stand-in auth-gateway refuses to know about, standing in
 * for an account that carries no `app_access_<appId>` attribute — a user
 * paygate did not create and therefore cannot look up.
 */
const UNRESOLVABLE_USER = userId(12);

/**
 * Cluster mode: user 13 holds a licence bound to BOUND_CLUSTER, and another
 * installation presents it (`license.bound_elsewhere`); user 14 holds a bound
 * licence the operator releases (`license.released`).
 */
const BOUND_CLUSTER = 'a'.repeat(26);
const FOREIGN_CLUSTER = 'b'.repeat(26);

/** A licence in the stand-in signer's format, `LIC.<payload>.sig`. */
function stubLicense(payload: Record<string, unknown>): string {
  return `LIC.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

// ── Reporting ──────────────────────────────────────────────────────────────

const failures: string[] = [];
let checks = 0;

function check(ok: boolean, what: string): void {
  checks += 1;
  if (ok) {
    console.log(`  ok   ${what}`);
  } else {
    console.log(`  FAIL ${what}`);
    failures.push(what);
  }
}

function compose(...args: string[]): void {
  const res = spawnSync('docker', ['compose', '-p', 'saas-stack-mail-test', '-f', COMPOSE_FILE, ...args], {
    stdio: 'inherit',
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  });
  if (res.status !== 0) throw new Error(`docker compose ${args.join(' ')} failed`);
}

// ── MailHog ────────────────────────────────────────────────────────────────

interface MailHogPart {
  Headers: Record<string, string[]>;
  Body: string;
}

interface MailHogMessage {
  Content: MailHogPart;
  MIME: { Parts: MailHogPart[] } | null;
}

function header(part: MailHogPart, name: string): string {
  const key = Object.keys(part.Headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? (part.Headers[key][0] ?? '') : '';
}

/** MailHog stores the message as it arrived, so base64 parts come back encoded. */
function decode(part: MailHogPart): string {
  const encoding = header(part, 'Content-Transfer-Encoding').toLowerCase();
  if (encoding === 'base64') return Buffer.from(part.Body, 'base64').toString('utf8');
  return part.Body;
}

/** RFC 2047 is only used here for non-ASCII subjects; decode it for comparison. */
function decodeSubject(raw: string): string {
  return raw.replace(/=\?UTF-8\?B\?([^?]+)\?=/gi, (_m, b64: string) =>
    Buffer.from(b64, 'base64').toString('utf8'),
  );
}

async function fetchMessages(api: string = MAILHOG_API): Promise<MailHogMessage[]> {
  const res = await fetch(`${api}/api/v2/messages?limit=500`);
  if (!res.ok) throw new Error(`MailHog API returned ${res.status}`);
  const body = (await res.json()) as { items: MailHogMessage[] };
  return body.items;
}

async function clearMessages(api: string = MAILHOG_API): Promise<void> {
  await fetch(`${api}/api/v1/messages`, { method: 'DELETE' });
}

async function waitForMailHog(api: string = MAILHOG_API): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${api}/api/v2/messages?limit=1`);
      if (res.ok) return;
    } catch {
      // Not up yet.
    }
    await sleep(1000);
  }
  throw new Error(`MailHog never answered at ${api}`);
}

async function waitForPostgres(): Promise<void> {
  const db = createPaygateDb(PGURL_PAYGATE);
  for (let i = 0; i < 60; i += 1) {
    try {
      await db.execute('SELECT 1 FROM mail_deliveries LIMIT 0');
      return;
    } catch {
      await sleep(1000);
    }
  }
  throw new Error('Postgres never came up with the schema loaded');
}

// ── The stand-in for platform-api and auth-gateway ─────────────────────────

/**
 * Signing lives in platform-api and identities live in auth-gateway. Neither
 * has anything to do with mail, and standing both up would make this test
 * something nobody runs, so they are answered here — minimally and honestly.
 */
function startStubServices(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';

    if (url.startsWith('/internal/licenses/issue')) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const payload = JSON.parse(body || '{}') as { holder_id?: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            license: stubLicense(payload),
            issued_at: new Date().toISOString(),
          }),
        );
      });
      return;
    }

    // The renewal verifies the presented licence here. A stand-in licence
    // carries its payload in the clear, so "verifying" it is decoding it.
    if (url.startsWith('/internal/licenses/verify')) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const { license } = JSON.parse(body || '{}') as { license?: string };
        let lic: Record<string, unknown> | null;
        try {
          lic = JSON.parse(Buffer.from(String(license).split('.')[1] ?? '', 'base64url').toString('utf8'));
        } catch {
          lic = null;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(lic ? { valid: true, lic_payload: lic } : { valid: false, reason: 'not a stand-in licence' }));
      });
      return;
    }

    const user = /^\/api\/v1\/[^/]+\/users\/([^/?]+)/.exec(url);
    if (user) {
      // The real auth-gateway 404s for a user who does not carry the
      // `app_access_<appId>` attribute — an account paygate did not create.
      // One user id here reproduces that, so the failure mode is pinned by a
      // test rather than discovered in production. See the checks below.
      if (user[1] === UNRESOLVABLE_USER) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'NOT_FOUND', message: 'User not found' }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: { email: `${user[1]}@example.test`, firstName: 'Ada', lastName: 'Lovelace' },
        }),
      );
      return;
    }

    res.writeHead(404).end('{}');
  });

  return new Promise((ok) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      ok({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

// ── Seed data ──────────────────────────────────────────────────────────────

/**
 * The app's own `email` block. It overrides exactly one key, and only that
 * key's subject — which is the interesting case: everything else about
 * `payment.failed`, and every other template, must still come from the stack
 * defaults.
 */
const APP_EMAIL_OVERRIDE = {
  brandName: 'Mail Test Co',
  supportEmail: 'help@mailtest.test',
  // The name customers should see in their inbox. It was stored, documented
  // and then dropped on the way to the mailer, so every mail went out under
  // the platform's name; this pins that it reaches the From header.
  fromName: 'Mail Test Co Billing',
  templates: {
    'payment.failed': {
      subject: 'OVERRIDDEN: {{holderName}}, your {{planName}} payment failed',
    },
  },
};

async function seed(now: Date): Promise<void> {
  const paygateDb = createPaygateDb(PGURL_PAYGATE);
  const platformDb = createPlatformDb(PGURL_PLATFORM);

  await platformDb.execute('DELETE FROM apps');
  await paygateDb.execute('DELETE FROM mail_deliveries');
  await paygateDb.execute('DELETE FROM subscriptions');
  await paygateDb.execute('DELETE FROM licenses');
  await paygateDb.execute('DELETE FROM billing_config');
  await paygateDb.execute('DELETE FROM webhook_events');
  await paygateDb.execute('DELETE FROM credit_balances');
  await paygateDb.execute('DELETE FROM credit_transactions');
  await paygateDb.execute('DELETE FROM financial_transactions');

  const appConfig = {
    auth: { webOrigins: ['https://mailtest.example.test'] },
    theme: { supportEmail: 'support@mailtest.test' },
    email: APP_EMAIL_OVERRIDE,
    // A licence is issued only for a plan the app lists (license-plans.ts).
    licensing: { plans: { pro: {} } },
  };

  await platformDb.execute(
    `INSERT INTO apps (app_id, display_name, domain, status, config, auth_tenant_id)
     VALUES ('${APP_ID}', 'Mail Test App', 'mailtest.example.test', 'active',
             '${JSON.stringify(appConfig).replace(/'/g, "''")}'::jsonb, '${APP_ID}')`,
  );

  // Two more apps, both of which declare their own transport. They are
  // inserted BARE here; the `smtp` block is added afterwards through the real
  // platform-api service, so the encryption the stack does on the way in is
  // the encryption under test rather than something the seed did by hand.
  const bareConfig = (brand: string) => ({
    auth: { webOrigins: [`https://${brand}.example.test`] },
    email: { brandName: brand },
  });

  for (const [id, brand] of [
    [OWN_APP_ID, 'Own Server Co'],
    [BROKEN_APP_ID, 'Broken Server Co'],
  ] as const) {
    await platformDb.execute(
      `INSERT INTO apps (app_id, display_name, domain, status, config, auth_tenant_id)
       VALUES ('${id}', '${brand}', '${id}.example.test', 'active',
               '${JSON.stringify(bareConfig(brand)).replace(/'/g, "''")}'::jsonb, '${id}')`,
    );
  }

  // Two priced tiers, so an update between them can be ranked and named an
  // upgrade or a downgrade rather than guessed at.
  const tier = (key: string, name: string, price: string | null, product: string, annual?: string) =>
    `INSERT INTO billing_config (app_id, config_type, config_key, display_name, config_data, provider_product_id)
     VALUES ('${APP_ID}', 'tier', '${key}', '{"en":"${name}"}'::jsonb,
             '${price ? `{"monthlyPrice":"${price}",${annual ? `"annualPrice":"${annual}",` : ''}"credits":[]}` : '{"credits":[]}'}'::jsonb, '${product}')`;

  await paygateDb.execute(tier('starter', 'Starter', '9.00', 'prod_starter'));
  await paygateDb.execute(tier('pro', 'Pro', '29.00', 'prod_pro', '290.00'));
  await paygateDb.execute(
    `INSERT INTO billing_config (app_id, config_type, config_key, display_name, config_data)
     VALUES ('${APP_ID}', 'credit_type', 'render', '{"en":"render credits"}'::jsonb, '{}'::jsonb)`,
  );

  const iso = (d: Date) => d.toISOString();
  const far = new Date(now.getTime() + 90 * DAY);

  const sub = (
    n: number,
    tierKey: string,
    status: string,
    opts: {
      periodEnd?: Date;
      cancelAtPeriodEnd?: boolean;
      providerSubId?: string;
      createdAt?: Date;
      // A subscription that has already been charged once. Seeding it false
      // and firing a payment is how the "first charge is not a renewal" rule
      // is exercised.
      initialChargeSeen?: boolean;
      billingCycle?: 'monthly' | 'yearly';
    } = {},
  ) =>
    `INSERT INTO subscriptions (app_id, user_id, tier, status, billing_cycle, current_period_start,
                                current_period_end, cancel_at_period_end, provider_subscription_id, created_at,
                                initial_charge_seen)
     VALUES ('${APP_ID}', '${userId(n)}', '${tierKey}', '${status}', '${opts.billingCycle ?? 'monthly'}', NOW(),
             '${iso(opts.periodEnd ?? far)}', ${opts.cancelAtPeriodEnd ? 'TRUE' : 'FALSE'},
             ${opts.providerSubId ? `'${opts.providerSubId}'` : 'NULL'},
             '${iso(opts.createdAt ?? now)}',
             ${opts.initialChargeSeen ? 'TRUE' : 'FALSE'})`;

  const license = (n: number, plan: string, expiresAt: Date, graceUntil: Date) =>
    `INSERT INTO licenses (app_id, user_id, holder, plan, license_key, entitlements, issued_at, expires_at, grace_until)
     VALUES ('${APP_ID}', '${userId(n)}', 'Ada Lovelace', '${plan}', 'LIC.seed', '{}'::jsonb,
             NOW(), '${iso(expiresAt)}', '${iso(graceUntil)}')`;

  // 2 upgrades away from starter, 3 downgrades away from pro, 4 schedules a
  // cancellation, 5 is cancelled outright.
  await paygateDb.execute(sub(2, 'starter', 'active'));
  await paygateDb.execute(sub(3, 'pro', 'active'));
  await paygateDb.execute(sub(4, 'pro', 'active'));
  await paygateDb.execute(sub(5, 'pro', 'active'));

  // 11 has never been charged. Its first payment must not be announced as a
  // renewal, and its second must -- the rule that replaced a 15-minute guess.
  await paygateDb.execute(
    sub(11, 'pro', 'active', {
      providerSubId: 'sub_first_11',
      periodEnd: new Date(now.getTime() + 30 * DAY),
    }),
  );

  // 6 renews: its opening charge is already on record, and it already holds a
  // licence, so the payment below is a renewal and produces `license.renewed`
  // rather than `license.issued`.
  await paygateDb.execute(
    sub(6, 'pro', 'active', {
      providerSubId: 'sub_renew_6',
      createdAt: new Date(now.getTime() - 40 * DAY),
      periodEnd: new Date(now.getTime() + 30 * DAY),
      initialChargeSeen: true,
    }),
  );
  await paygateDb.execute(
    license(6, 'pro', new Date(now.getTime() + 30 * DAY), new Date(now.getTime() + 120 * DAY)),
  );

  // 8's payment fails.
  await paygateDb.execute(sub(8, 'pro', 'active'));

  // The three the sweep finds: a trial about to convert, a licence about to
  // expire, and a grace period about to run out.
  await paygateDb.execute(sub(9, 'pro', 'trialing', { periodEnd: new Date(now.getTime() + 2 * DAY) }));
  await paygateDb.execute(
    license(10, 'pro', new Date(now.getTime() + 5 * DAY), new Date(now.getTime() + 95 * DAY)),
  );
  await paygateDb.execute(
    license(11, 'pro', new Date(now.getTime() - 10 * DAY), new Date(now.getTime() + 3 * DAY)),
  );

  // Cluster mode: two licences bound to an installation, far from any
  // reminder. 13 renews (its subscription is paid), so a renewal from another
  // installation is refused and mailed; 14's binding is released.
  const boundLicense = (n: number) =>
    `INSERT INTO licenses (app_id, user_id, holder, plan, license_key, entitlements, issued_at, expires_at, grace_until,
                           cluster_id, cluster_bound_at)
     VALUES ('${APP_ID}', '${userId(n)}', 'Ada Lovelace', 'pro', 'LIC.seed', '{}'::jsonb,
             NOW(), '${iso(far)}', '${iso(new Date(far.getTime() + 90 * DAY))}', '${BOUND_CLUSTER}', NOW())`;
  await paygateDb.execute(sub(13, 'pro', 'active'));
  await paygateDb.execute(boundLicense(13));
  await paygateDb.execute(boundLicense(14));

  // 15 renews yearly in 10 days, inside the default 14-day reminder window
  // for yearly terms (monthly terms are not reminded by default).
  await paygateDb.execute(
    sub(15, 'pro', 'active', {
      providerSubId: 'sub_yearly_15',
      billingCycle: 'yearly',
      periodEnd: new Date(now.getTime() + 10 * DAY),
      initialChargeSeen: true,
    }),
  );
}

// ── Events ─────────────────────────────────────────────────────────────────

function subscriptionEvent(
  eventId: string,
  type: 'subscription.created' | 'subscription.updated' | 'subscription.cancelled',
  n: number,
  productId: string,
  extra: Record<string, unknown> = {},
): WebhookEvent {
  return {
    eventId,
    eventType: type,
    occurredAt: new Date().toISOString(),
    data: {},
    normalized: {
      subscriptionId: `sub_${n}`,
      customerId: `cus_${n}`,
      status: 'active',
      billingCycle: 'monthly',
      items: [{ priceId: `price_${productId}`, productId, quantity: 1 }],
      currentPeriodEnd: new Date(Date.now() + 90 * DAY).toISOString(),
      metadata: { user_id: userId(n), app_id: APP_ID },
      ...extra,
    },
  } as WebhookEvent;
}

function paymentEvent(
  eventId: string,
  type: 'payment.succeeded' | 'payment.failed',
  n: number,
  normalized: Record<string, unknown>,
): WebhookEvent {
  return {
    eventId,
    eventType: type,
    occurredAt: new Date().toISOString(),
    data: {},
    normalized: {
      transactionId: `txn_${n}`,
      amount: '2900',
      currency: 'EUR',
      metadata: { user_id: userId(n), app_id: APP_ID },
      ...normalized,
    },
  } as WebhookEvent;
}

// ── The run ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  if (OWNS_STACK) {
    console.log('Starting MailHog and Postgres...');
    compose('up', '-d', '--wait');
    // init-db.sql builds a FRESH cluster; every later schema change is a
    // migration (docs/operations.md), applied here the way `db-migrate` applies
    // them on a running stack. Without 006 the licence rows have no cluster
    // columns and every LicenseService read fails.
    compose(
      'exec', '-T', 'postgres', 'sh', '-c',
      'set -e; for f in /migrations/*.sql; do psql -v ON_ERROR_STOP=1 -q -U postgres -d postgres -f "$f"; done',
    );
  }

  const stub = await startStubServices();

  try {
    await waitForMailHog();
    await waitForMailHog(MAILHOG_APP_API);
    await waitForPostgres();
    await clearMessages();
    await clearMessages(MAILHOG_APP_API);

    const now = new Date();
    await seed(now);

    // A real config object, built the way the service builds it, so the test
    // cannot pass because it configured something the service does not.
    Object.assign(process.env, {
      DATABASE_URL: PGURL_PAYGATE,
      PLATFORM_DB_URL: PGURL_PLATFORM,
      REDIS_URL: 'redis://localhost:6379',
      BILLING_PROVIDER: 'paddle',
      PADDLE_API_KEY: 'test-key',
      PADDLE_WEBHOOK_SECRET: 'test-secret',
      PLATFORM_ADMIN_KEY: 'mail-e2e-test-admin-key-0123456789abcdef',
      PLATFORM_API_URL: stub.url,
      AUTH_GATEWAY_URL: stub.url,
      MAIL_SMTP_HOST: SMTP_HOST,
      MAIL_SMTP_PORT: String(SMTP_PORT),
      MAIL_SMTP_SECURE: 'false',
      MAIL_FROM: 'no-reply@saas-stack.test',
      MAIL_FROM_NAME: 'Example Stack',
      MAIL_TEMPLATE_DIR: resolve(ROOT, 'mail-templates'),
      MAIL_REMINDER_INTERVAL_MINUTES: '0',
      // Seals an app's SMTP password at rest. platform-api writes with it and
      // paygate reads with it; they must agree or a declared transport is
      // unusable — which is itself a case the checks below pin.
      SECRET_ENCRYPTION_PASSWORD: ENCRYPTION_PASSWORD,
      LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn',
    });

    const config = loadPaygateConfig();
    const logger = createLogger('mail-e2e');
    const paygateDb = createPaygateDb(PGURL_PAYGATE);
    const platformDb = createPlatformDb(PGURL_PLATFORM);

    const mailer = createMailer(
      {
        host: SMTP_HOST,
        port: SMTP_PORT,
        secure: false,
        // A relay on this machine, offering no STARTTLS: the transport says
        // so itself -- the mailer no longer reads MAIL_SMTP_REQUIRE_TLS.
        requireTls: false,
        from: 'no-reply@saas-stack.test',
        fromName: 'Example Stack',
      },
      logger,
    );
    if (!mailer.configured) throw new Error('The mailer refused to configure itself');

    const templates = new MailTemplateStore(config.MAIL_TEMPLATE_DIR, logger);
    // The stack's relay is the fallback for every app that declares none of
    // its own; the registry resolves the rest per app from its stored block.
    // Its own server is on this machine here, which APP_SMTP_ALLOW_PRIVATE allows.
    const mailers = new AppMailerRegistry(mailer, ENCRYPTION_PASSWORD, logger, { allowPrivate: true });
    const notifications = new NotificationService(
      paygateDb, platformDb, config, mailers, templates, logger,
    );
    const creditService = new CreditService(paygateDb, logger);
    const subscriptionService = new SubscriptionService(paygateDb, logger);
    const licenseService = new LicenseService(paygateDb, platformDb, config, notifications, logger);
    const reminders = new ReminderService(paygateDb, config, notifications, logger);

    const fireFor = (appId: string, event: WebhookEvent) =>
      processWebhookEvent(
        event, appId, paygateDb, creditService, subscriptionService, licenseService,
        notifications, logger,
      );
    const fire = (event: WebhookEvent) => fireFor(APP_ID, event);

    console.log('\nDriving the real webhook handler...');

    // subscription.started + license.issued
    await fire(subscriptionEvent('evt_started', 'subscription.created', 1, 'prod_pro'));

    // subscription.upgraded (starter -> pro), and a first licence for user 2
    await fire(subscriptionEvent('evt_upgraded', 'subscription.updated', 2, 'prod_pro'));

    // subscription.downgraded (pro -> starter)
    await fire(subscriptionEvent('evt_downgraded', 'subscription.updated', 3, 'prod_starter'));

    // subscription.cancel_scheduled (same tier, now not renewing)
    await fire(
      subscriptionEvent('evt_cancel_scheduled', 'subscription.updated', 4, 'prod_pro', {
        cancelAtPeriodEnd: true,
      }),
    );

    // subscription.ended
    await fire(subscriptionEvent('evt_ended', 'subscription.cancelled', 5, 'prod_pro'));

    // subscription.renewed + license.renewed
    await fire(
      paymentEvent('evt_renewed', 'payment.succeeded', 6, {
        subscriptionId: 'sub_renew_6',
        metadata: {
          user_id: userId(6),
          app_id: APP_ID,
          period_end: new Date(now.getTime() + 60 * DAY).toISOString(),
        },
      }),
    );

    // credits.purchased
    await fire(
      paymentEvent('evt_credits', 'payment.succeeded', 7, {
        checkoutType: 'credits',
        amount: '1000',
        metadata: {
          user_id: userId(7),
          app_id: APP_ID,
          credits: JSON.stringify([{ id: 'render', amount: 500 }]),
        },
      }),
    );

    // payment.failed — the key the app overrode
    await fire(paymentEvent('evt_failed', 'payment.failed', 8, {}));

    console.log('Driving the licence binding...');

    // license.bound_elsewhere — 13's licence is bound to BOUND_CLUSTER, and
    // another installation presents it. The refusal does not wait for the
    // mail, so the sleep before the read-back covers it.
    const refused = await licenseService.renewFromLicense(
      stubLicense({ app_id: APP_ID, holder_id: userId(13) }),
      FOREIGN_CLUSTER,
    );
    check(refused.status === 'bound_elsewhere', `a renewal from another installation is refused (${refused.status})`);

    // license.released — the operator releases 14's binding, without a target.
    const released = await licenseService.release(APP_ID, userId(14), 'operator');
    check(
      released.status === 'released' && released.previousClusterId === BOUND_CLUSTER && released.clusterId === null,
      `the operator releases a binding (${JSON.stringify(released)})`,
    );

    console.log('Driving a one-time purchase, a cancellation and a plan change...');

    // purchase.lifetime — 16 buys `pro` once, through the real handler. No
    // subscription runs for 16, so nothing is ended or refunded.
    await fire(
      paymentEvent('evt_lifetime', 'payment.succeeded', 16, {
        checkoutType: 'one_time',
        metadata: { user_id: userId(16), app_id: APP_ID, tier_key: 'pro' },
      }),
    );

    // subscription.cancellation_received — the public cancellation page's
    // service. The address belongs to no account, so nothing is cancelled at
    // the provider (whose adapter is never reached) and the confirmation still
    // goes to the address that was typed.
    const cancellations = new CancellationService(
      paygateDb,
      subscriptionService,
      {} as BillingProvider,
      notifications,
      { findByEmail: async () => null },
      { PORTAL_PUBLIC_URL: 'https://portal.mailtest.test', BRAND_EMAIL: '' },
      logger,
      memoryRedis().redis,
    );
    const cancellation = await cancellations.cancel(APP_ID, {
      name: 'Ada Lovelace',
      email: 'cancel@mailtest.test',
      kind: 'ordinary',
    });
    check(cancellation.outcome === 'not_found', `a cancellation for an unknown address is received (${cancellation.outcome})`);

    // subscription.changed — the order page's confirmation of a plan change,
    // with the variables index.ts passes.
    await notifications.notify({
      key: 'subscription.changed',
      appId: APP_ID,
      userId: userId(2),
      dedupeKey: 'change_mail_e2e',
      contract: { kind: 'subscription' },
      vars: {
        planName: await notifications.planDisplayName(APP_ID, 'pro'),
        previousPlanName: await notifications.planDisplayName(APP_ID, 'starter'),
        billingCycle: 'monthly',
        amount: '29.00',
        currency: 'EUR',
        chargedAmount: '20.00',
        ...dateVars('nextBilling', new Date(now.getTime() + 30 * DAY)),
      },
    });

    // ── Retention fixtures: one payload past the window, one fresh ──
    const staleAt = new Date(now.getTime() - (config.WEBHOOK_PAYLOAD_RETENTION_DAYS + 1) * DAY);
    const pii = { customer_email: 'stale@example.test', customer_address: { line1: 'Somewhere 1' } };
    const [staleEvent] = await paygateDb.insert(webhookEvents).values({
      appId: APP_ID, provider: 'stripe', eventType: 'payment.succeeded', providerEventId: 'evt_retention_stale',
      payload: pii, status: 'processed', processedAt: staleAt, createdAt: staleAt,
    }).returning({ id: webhookEvents.id });
    const [freshEvent] = await paygateDb.insert(webhookEvents).values({
      appId: APP_ID, provider: 'stripe', eventType: 'payment.succeeded', providerEventId: 'evt_retention_fresh',
      payload: pii, status: 'processed', processedAt: now, createdAt: now,
    }).returning({ id: webhookEvents.id });
    const [staleTxn] = await paygateDb.insert(financialTransactions).values({
      appId: APP_ID, userId: userId(6), type: 'subscription_payment', description: 'stale', amountValue: '20.00',
      amountCurrency: 'EUR', status: 'completed', providerReference: 'in_retention_stale', providerData: pii, createdAt: staleAt,
    }).returning({ id: financialTransactions.id });

    console.log('Running the real reminder sweep...');
    // trial.ending, license.expiring, license.grace_ending — and retention
    const swept = await reminders.runOnce(now);

    console.log('\nChecking retention:');
    const [staleRow] = await paygateDb.select().from(webhookEvents).where(eq(webhookEvents.id, staleEvent.id));
    const [freshRow] = await paygateDb.select().from(webhookEvents).where(eq(webhookEvents.id, freshEvent.id));
    const [staleTxnRow] = await paygateDb.select().from(financialTransactions).where(eq(financialTransactions.id, staleTxn.id));
    const stalePayload = staleRow?.payload as Record<string, unknown>;
    const staleData = staleTxnRow?.providerData as Record<string, unknown>;
    check(
      stalePayload?.redacted === true && !JSON.stringify(stalePayload).includes('stale@example.test'),
      `a webhook payload older than ${config.WEBHOOK_PAYLOAD_RETENTION_DAYS} days is replaced by the retention marker`,
    );
    check(
      staleRow?.providerEventId === 'evt_retention_stale' && staleRow?.eventType === 'payment.succeeded' && staleRow?.status === 'processed',
      'and the row keeps its event id, type and status (the replay ledger)',
    );
    check(
      JSON.stringify(freshRow?.payload).includes('stale@example.test'),
      'a payload inside the window is left alone',
    );
    check(
      staleData?.redacted === true && staleTxnRow?.amountValue === '20.00' && staleTxnRow?.providerReference === 'in_retention_stale',
      'an old financial_transactions.provider_data blob is redacted while the amount and reference stay',
    );
    check(
      (swept['webhook_payloads.redacted'] ?? 0) >= 1 && (swept['financial_provider_data.redacted'] ?? 0) >= 1,
      'the sweep reports what it redacted',
    );

    // MailHog is not transactional; give the last SMTP conversation a moment.
    await sleep(500);

    console.log('\nChecking what arrived:');
    const messages = await fetchMessages();
    const byKey = new Map<string, MailHogMessage[]>();
    for (const message of messages) {
      const key = header(message.Content, 'X-Mail-Template');
      if (!key) continue;
      const list = byKey.get(key) ?? [];
      list.push(message);
      byKey.set(key, list);
    }

    for (const key of MAIL_TEMPLATE_KEYS) {
      const found = byKey.get(key) ?? [];
      if (found.length === 0) {
        check(false, `${key}: a message arrived`);
        continue;
      }

      const message = found[0];
      const parts = message.MIME?.Parts ?? [];
      const text = parts.find((p) => header(p, 'Content-Type').includes('text/plain'));
      const html = parts.find((p) => header(p, 'Content-Type').includes('text/html'));
      const subject = decodeSubject(header(message.Content, 'Subject'));

      const textBody = text ? decode(text).trim() : '';
      const htmlBody = html ? decode(html).trim() : '';

      // Exactly one of each named part. (MailHog reports the CRLF after the
      // closing delimiter as a third, header-less part; that is its parser
      // being lax about an epilogue, not a part of the message.)
      const namedParts = parts.filter((p) => header(p, 'Content-Type') !== '');

      const ok =
        Boolean(subject) &&
        Boolean(text) &&
        Boolean(html) &&
        namedParts.length === 2 &&
        header(message.Content, 'Content-Type').startsWith('multipart/alternative') &&
        textBody.length > 0 &&
        htmlBody.length > 0 &&
        htmlBody.includes('<') &&
        !textBody.includes('{{') &&
        !htmlBody.includes('{{') &&
        !subject.includes('{{');

      check(ok, `${key}: multipart, both parts non-empty, nothing unrendered — "${subject}"`);
    }

    // The override: the app declared a subject for exactly one key.
    const overridden = (byKey.get('payment.failed') ?? [])[0];
    const overriddenSubject = overridden ? decodeSubject(header(overridden.Content, 'Subject')) : '';
    check(
      overriddenSubject.startsWith('OVERRIDDEN:'),
      `payment.failed used the app's declared subject — "${overriddenSubject}"`,
    );
    check(
      overriddenSubject.includes('Ada Lovelace') && overriddenSubject.includes('Pro'),
      'the override was rendered with the same variables as a default template',
    );

    // ...and inherited everything it did not declare: the app overrode only a
    // subject, so the bodies must still be the stack defaults.
    const overriddenText = overridden
      ? decode((overridden.MIME?.Parts ?? []).find((p) => header(p, 'Content-Type').includes('text/plain'))!)
      : '';
    check(
      overriddenText.includes('could not take the payment'),
      'the un-overridden parts of that same template came from the stack defaults',
    );

    // The app's brandName reached a template it did not override at all.
    const started = (byKey.get('subscription.started') ?? [])[0];
    const startedText = started
      ? decode((started.MIME?.Parts ?? []).find((p) => header(p, 'Content-Type').includes('text/plain'))!)
      : '';
    check(
      startedText.includes('Mail Test Co'),
      "the app's brand name reached a template it did not override",
    );

    // The app's declared sender name reaches the From header. The address
    // stays the transport's -- that is what is authorised to send -- but the
    // display name is the app's.
    const anyMail = (byKey.get('subscription.started') ?? [])[0];
    const fromHeader = anyMail ? header(anyMail.Content, 'From') : '';
    check(
      fromHeader.includes('Mail Test Co Billing'),
      `the app's declared fromName reached the From header (${fromHeader || 'no mail'})`,
    );

    // A retried event must not mail twice.
    const before = (byKey.get('payment.failed') ?? []).length;
    await fire(paymentEvent('evt_failed', 'payment.failed', 8, {}));
    await sleep(300);
    const after = (await fetchMessages()).filter(
      (m) => header(m.Content, 'X-Mail-Template') === 'payment.failed',
    ).length;
    check(after === before, `a repeated event mails once (${before} before, ${after} after)`);

    // The opening charge of a subscription is not a renewal, and the fact is
    // recorded rather than inferred from how long ago the row was created.
    const renewalsBefore = (byKey.get('subscription.renewed') ?? []).length;
    await fire(
      paymentEvent('evt_first_charge', 'payment.succeeded', 11, {
        subscriptionId: 'sub_first_11',
        metadata: { user_id: userId(11), app_id: APP_ID },
      }),
    );
    await sleep(400);
    const afterFirst = (await fetchMessages()).filter(
      (m) => header(m.Content, 'X-Mail-Template') === 'subscription.renewed',
    ).length;
    check(
      afterFirst === renewalsBefore,
      `a subscription's opening charge is not announced as a renewal (${renewalsBefore} -> ${afterFirst})`,
    );

    await fire(
      paymentEvent('evt_second_charge', 'payment.succeeded', 11, {
        subscriptionId: 'sub_first_11',
        metadata: { user_id: userId(11), app_id: APP_ID },
      }),
    );
    await sleep(400);
    const afterSecond = (await fetchMessages()).filter(
      (m) => header(m.Content, 'X-Mail-Template') === 'subscription.renewed',
    ).length;
    check(
      afterSecond === afterFirst + 1,
      `the next charge on the same subscription is a renewal (${afterFirst} -> ${afterSecond})`,
    );

    // A licence for a holder the stack CANNOT resolve.
    //
    // paygate can only mail a user auth-gateway will tell it about, and
    // auth-gateway 404s for a user who does not carry `app_access_<appId>` —
    // an account created outside the app, or adopted into it by hand. That is
    // a real and reachable state, so what matters is that it degrades in the
    // one safe direction: the licence is still MINTED, still ON RECORD, and
    // visibly UNDELIVERED, so an operator can find it and send it on. A
    // licence silently dropped because nobody could be emailed would be a
    // customer who paid and got nothing.
    const licenseMailsBefore = (await fetchMessages()).filter(
      (m) => header(m.Content, 'X-Mail-Template') === 'license.issued',
    ).length;

    const orphan = await licenseService.issueForSubscription({
      appId: APP_ID,
      userId: UNRESOLVABLE_USER,
      plan: 'pro',
      currentPeriodEnd: new Date(now.getTime() + 30 * DAY),
    });
    await sleep(400);

    check(orphan !== null, 'a licence is still issued for a holder the stack cannot resolve');
    check(
      orphan?.holder === UNRESOLVABLE_USER,
      'that licence is made out to the user id, since no name could be read',
    );
    check(
      orphan?.deliveredAt === null && orphan?.deliveredTo === null,
      'it is reported as undelivered rather than as sent',
    );

    const orphanStored = await licenseService.getCurrent(APP_ID, UNRESOLVABLE_USER);
    check(
      Boolean(orphanStored?.license) && orphanStored?.deliveredAt === null,
      'it is on record with delivered_at NULL, so it is recoverable and not lost',
    );

    const licenseMailsAfter = (await fetchMessages()).filter(
      (m) => header(m.Content, 'X-Mail-Template') === 'license.issued',
    ).length;
    check(
      licenseMailsAfter === licenseMailsBefore,
      `and nothing was mailed for it (${licenseMailsBefore} -> ${licenseMailsAfter})`,
    );

    // The sweep is idempotent for the same reason: it runs hourly.
    const remindersBefore = (byKey.get('trial.ending') ?? []).length;
    await reminders.runOnce(now);
    await sleep(300);
    const remindersAfter = (await fetchMessages()).filter(
      (m) => header(m.Content, 'X-Mail-Template') === 'trial.ending',
    ).length;
    check(
      remindersAfter === remindersBefore,
      `a second sweep does not warn twice (${remindersBefore} before, ${remindersAfter} after)`,
    );


    // -- An app's OWN mail server -------------------------------------------
    //
    // Everything above went through the stack's relay. This is the other half:
    // an app on its own domain has to send through its own server, because the
    // stack's is not SPF- or DKIM-aligned for that domain and the mail lands in
    // spam or is refused outright. The claim is about WHICH SERVER a message
    // reaches, so there are two of them here and the test checks both.

    console.log("\nDeclaring an app's own mail transport...");

    // The REAL platform-api service, so the encryption on the way in is the
    // encryption that ships. Nothing below reaches licensing or auth-gateway;
    // the one outbound call is the best-effort cache invalidation to paygate,
    // which the stub 404s and the service is expected to shrug off.
    const platformConfig = {
      AUTH_GATEWAY_URL: stub.url,
      PAYGATE_URL: stub.url,
      PLATFORM_ADMIN_KEY: 'mail-e2e-test-admin-key-0123456789abcdef',
      SECRET_ENCRYPTION_PASSWORD: ENCRYPTION_PASSWORD,
      LICENSE_ROOT_PASSWORD: '',
      ENVIRONMENT: 'development',
    } as unknown as PlatformApiConfig;
    const noLicensing = null as unknown as LicensingService;
    // Neither licensing nor consent is exercised here: the SMTP sealing under test needs neither.
    const noConsent = null as unknown as ConsentService;
    const orchestrator = new OrchestratorService(platformDb, platformConfig, logger, noLicensing, noConsent);

    const declaredSmtp = {
      host: APP_SMTP_HOST,
      port: APP_SMTP_PORT,
      secure: false,
      // The app's own relay on this machine; an app says this for itself,
      // and never inherits the stack relay's exemption.
      requireTls: false,
      user: 'own-server-user',
      password: APP_SMTP_PASSWORD,
      from: OWN_APP_FROM,
      fromName: 'Own Server Co Billing',
    };

    await orchestrator.updateApp(OWN_APP_ID, {
      config: { email: { brandName: 'Own Server Co', smtp: declaredSmtp } },
    });
    // Nothing listens on port 1, so this app's declared transport cannot
    // connect. That is the interesting failure: it must send NOTHING, rather
    // than fall back to a server not authorised for its domain.
    await orchestrator.updateApp(BROKEN_APP_ID, {
      config: {
        email: {
          brandName: 'Broken Server Co',
          smtp: { ...declaredSmtp, port: 1, from: 'billing@mailtest-broken.test' },
        },
      },
    });

    // The password, at rest.
    const storedOwn = await platformDb.query.apps.findFirst({
      where: eq(appsTable.appId, OWN_APP_ID),
    });
    const storedSmtp = (storedOwn?.config as { email?: { smtp?: Record<string, unknown> } })
      ?.email?.smtp;
    check(
      typeof storedSmtp?.passwordEnc === 'string' &&
        isEncryptedSecretEnvelope(storedSmtp.passwordEnc),
      "the app's SMTP password is stored as a sealed envelope, not as itself",
    );
    check(
      !JSON.stringify(storedOwn?.config ?? {}).includes(APP_SMTP_PASSWORD),
      'the plaintext password appears nowhere in the stored app record',
    );

    console.log("\nDriving mail for an app that declared its own server...");

    await fireFor(OWN_APP_ID, paymentEvent('evt_own_failed', 'payment.failed', 20, {}));
    await fireFor(BROKEN_APP_ID, paymentEvent('evt_broken_failed', 'payment.failed', 21, {}));
    // ...and one more for the app that declared NO transport, to prove the
    // default did not move.
    await fireFor(APP_ID, paymentEvent('evt_stack_still', 'payment.failed', 22, {}));
    await sleep(800);

    const appServer = await fetchMessages(MAILHOG_APP_API);
    const stackServer = await fetchMessages();
    const toAddress = (m: MailHogMessage) => header(m.Content, 'To');
    const own20 = `${userId(20)}@example.test`;
    const broken21 = `${userId(21)}@example.test`;
    const stack22 = `${userId(22)}@example.test`;

    const ownDelivered = appServer.filter((m) => toAddress(m).includes(own20));
    check(
      ownDelivered.length === 1,
      `the app's mail was delivered to its OWN server (${ownDelivered.length} there)`,
    );
    check(
      stackServer.filter((m) => toAddress(m).includes(own20)).length === 0,
      "...and NOT to the stack's relay",
    );

    const ownFrom = ownDelivered[0] ? header(ownDelivered[0].Content, 'From') : '';
    check(
      ownFrom.includes(OWN_APP_FROM),
      `the From address is the app's own (${ownFrom || 'no mail'})`,
    );
    check(
      Boolean(ownFrom) && !ownFrom.includes('no-reply@saas-stack.test'),
      "...and is not the stack's MAIL_FROM",
    );

    check(
      stackServer.filter((m) => toAddress(m).includes(stack22)).length === 1 &&
        appServer.filter((m) => toAddress(m).includes(stack22)).length === 0,
      "an app with no smtp block still goes to the stack's relay",
    );

    // The broken transport. Nothing, anywhere - and no fallback.
    check(
      appServer.filter((m) => toAddress(m).includes(broken21)).length === 0 &&
        stackServer.filter((m) => toAddress(m).includes(broken21)).length === 0,
      "a broken app transport delivered nothing, and did NOT fall back to the stack's server",
    );

    // ...and the claim was released, so a retry can still happen. A failed
    // send that kept its claim would suppress the mail permanently.
    const brokenClaims = await paygateDb
      .select({ id: mailDeliveries.id })
      .from(mailDeliveries)
      .where(eq(mailDeliveries.appId, BROKEN_APP_ID));
    check(
      brokenClaims.length === 0,
      `the failed send released its delivery claim, so a retry is still possible (${brokenClaims.length} left)`,
    );

    // -- Never disclosed ----------------------------------------------------
    const readBack = await orchestrator.getApp(OWN_APP_ID);
    const readBackJson = JSON.stringify(readBack);
    const readSmtp = (readBack.config as { email?: { smtp?: Record<string, unknown> } })
      ?.email?.smtp;
    check(
      !readBackJson.includes(APP_SMTP_PASSWORD),
      'GET /api/v1/apps/:id does not disclose the password',
    );
    check(!readBackJson.includes('passwordEnc'), '...nor the sealed envelope it is stored as');
    check(
      readSmtp?.password === SMTP_PASSWORD_REDACTED,
      'it is replaced by a redaction marker, not silently dropped',
    );
    check(
      readSmtp?.host === APP_SMTP_HOST && readSmtp?.from === OWN_APP_FROM,
      'host and from ARE shown, so an operator can still debug the transport',
    );

    const listed = await orchestrator.listApps();
    check(
      !JSON.stringify(listed).includes(APP_SMTP_PASSWORD) &&
        !JSON.stringify(listed).includes('passwordEnc'),
      'the app list does not disclose it either',
    );

    // The admin portal reads an app and PATCHes the object straight back. That
    // round trip must not overwrite a working credential with the marker that
    // hid it.
    await orchestrator.updateApp(OWN_APP_ID, {
      config: readBack.config as Record<string, unknown>,
    });
    const afterRoundTrip = await platformDb.query.apps.findFirst({
      where: eq(appsTable.appId, OWN_APP_ID),
    });
    const roundTripSmtp = (
      afterRoundTrip?.config as { email?: { smtp?: Record<string, unknown> } }
    )?.email?.smtp;
    check(
      Boolean(roundTripSmtp?.passwordEnc) &&
        roundTripSmtp?.passwordEnc === storedSmtp?.passwordEnc,
      'writing the redacted record back keeps the stored password intact',
    );

    notifications.invalidateApp(OWN_APP_ID);
    await fireFor(OWN_APP_ID, paymentEvent('evt_own_failed_2', 'payment.failed', 23, {}));
    await sleep(600);
    check(
      (await fetchMessages(MAILHOG_APP_API)).filter((m) =>
        toAddress(m).includes(`${userId(23)}@example.test`),
      ).length === 1,
      '...and the transport still works afterwards',
    );

    // -- No encryption password: refuse, do not store in the clear ----------
    const noSecretOrchestrator = new OrchestratorService(
      platformDb,
      { ...platformConfig, SECRET_ENCRYPTION_PASSWORD: '', LICENSE_ROOT_PASSWORD: '' },
      logger,
      noLicensing,
      noConsent,
    );
    let refusal: unknown;
    try {
      await noSecretOrchestrator.updateApp(BROKEN_APP_ID, {
        config: { email: { smtp: { ...declaredSmtp, password: 'another-secret' } } },
      });
    } catch (err) {
      refusal = err;
    }
    check(
      refusal instanceof ValidationError,
      'an SMTP password with no encryption password configured is REFUSED, not stored in the clear',
    );
    check(
      refusal instanceof Error && refusal.message.includes('SECRET_ENCRYPTION_PASSWORD'),
      '...and the refusal names the variable an operator has to set',
    );

    console.log(`\n${checks - failures.length}/${checks} checks passed.`);
    if (failures.length > 0) {
      console.log('\nFailed:');
      for (const f of failures) console.log(`  - ${f}`);
    }
  } finally {
    await stub.close();
    if (OWNS_STACK && !process.env.KEEP_MAIL_STACK) {
      compose('down', '-v');
    } else if (OWNS_STACK) {
      console.log(`\nLeft running. Stack MailHog: ${MAILHOG_API} - the app's own: ${MAILHOG_APP_API}`);
    }
  }

  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
