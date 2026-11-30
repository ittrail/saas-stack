/**
 * End-to-end proof for five defects a cross-repo audit found in the stack's
 * COMPLIANCE and KEY-CUSTODY behaviour — the ones where the code and the
 * documentation disagreed about something with legal or operational
 * consequences.
 *
 *   npm run test:compliance
 *
 * Every one of them was silent. Nothing logged a warning, no endpoint returned
 * an error, and the README described the behaviour the code did not have.
 *
 * What it proves, in order:
 *
 *   1. GDPR ERASURE ERASES PAYGATE. `POST /apps/:appId/users/:userId/delete`
 *      called the app's webhook and deleted the Keycloak user, and touched not
 *      one PayGate row — while the README called it "the complete erasure" and
 *      claimed the leftovers sat "under an id nobody can look up". They did
 *      not: `licenses.holder` is a full name, `licenses.delivered_to` and
 *      `mail_deliveries.recipient` are email addresses, and
 *      `webhook_events.payload` is the provider's verbatim copy of all three.
 *      The suite seeds every table PayGate keys by user, runs the erasure, and
 *      then searches EVERY one of them, cast to text, for the subject's name
 *      and email. Zero hits is the check.
 *
 *      It also proves the other half: accounting records SURVIVE. Erasure that
 *      destroyed `financial_transactions` would breach the statutory retention
 *      it is meant to respect.
 *
 *   2. THE EXPORT EXPORTS WHAT THE STACK HOLDS. `/export` returned the
 *      Keycloak identity and whatever the app volunteered — no subscription,
 *      no invoice, no credit ledger, no licence, no mail history — while the
 *      README called it "all data held for a user".
 *
 *   3. SOFT DELETE MEANS SOMETHING. It used to set two columns on one row and
 *      change nothing else anywhere: the app's Keycloak client kept signing
 *      users in, its API keys kept authenticating, and PayGate kept selling.
 *      Now the client is disabled in Keycloak (checked against Keycloak's own
 *      admin API, not ours), the API key is refused, and the JWT-only billing
 *      path refuses the app before it even looks at the token. Re-registering
 *      revives all of it.
 *
 *   4. REVOKING AN OPERATOR-SUPPLIED ROOT IS REFUSED, LOUDLY. The portal
 *      offered the button, the API accepted it, `revoked_at` was written, the
 *      UI badged the root "Revoked for signing" — and the root went on signing
 *      every licence, because LICENSE_ROOT_PRIVATE_KEY is read from the
 *      environment and outranks a column. Worse, the revocation dropped it
 *      from the trusted-key list apps bake in.
 *
 *   5. A WRONG ENCRYPTION PASSWORD IS NOT SILENT. Change
 *      LICENSE_ROOT_PASSWORD and every root and app signing key becomes
 *      unopenable. Boot only logged; `listRoots` swallowed the error;
 *      `GET /licensing/roots` still answered 200 and the portal showed "No
 *      roots yet." with no banner. The first symptom was a 503 at a customer's
 *      checkout.
 *
 * Checks 4 and 5 need a platform-api running with a DIFFERENT environment than
 * the one on the stack, so they start a throwaway container from the same
 * image on the same networks, ask it over its own loopback, and remove it
 * afterwards. Without docker reachable they are skipped rather than faked.
 *
 * Everything runs against throwaway app ids and cleans up after itself.
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev`). Credentials are read
 * from the environment, falling back to `docker_compose_pkg_dev/.env`, exactly
 * as the account, checkout and lifecycle tests do.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ── Configuration ──────────────────────────────────────────────────────────

function envFileDefaults(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const raw = readFileSync(resolve(ROOT, 'docker_compose_pkg_dev/.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    // Not there — every value must then come from the environment.
  }
  return out;
}

const FILE_ENV = envFileDefaults();

function setting(name: string, fallback?: string): string {
  const value = process.env[name] ?? FILE_ENV[name] ?? fallback;
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set (and not in docker_compose_pkg_dev/.env)`);
  }
  return value;
}

const BASE_DOMAIN = setting('BASE_DOMAIN', 'saas.localtest.me');
const PORT = process.env.STACK_PORT ?? '8080';
const HOST = (sub: string) => `http://${sub}.${BASE_DOMAIN}:${PORT}`;

const PLATFORM_URL = process.env.PLATFORM_URL ?? HOST('platform.saas-stack');
const PAYGATE_URL = process.env.PAYGATE_URL ?? HOST('paygate.saas-stack');
const AUTH_GW_URL = process.env.AUTH_GATEWAY_URL ?? HOST('auth-gw.saas-stack');
const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');
const KC_CLIENT_ID = setting('KEYCLOAK_SVC_CLIENT_ID', 'saas-stack-svc');
const KC_CLIENT_SECRET = setting('KEYCLOAK_SVC_CLIENT_SECRET');
const REALM = process.env.SHARED_REALM_NAME ?? 'saas-stack';

const PLATFORM_CONTAINER =
  process.env.PLATFORM_API_CONTAINER ?? 'docker_compose_pkg_dev-platform-api-1';
const POSTGRES_CONTAINER =
  process.env.POSTGRES_CONTAINER ?? 'docker_compose_pkg_dev-postgres-1';
const AUTH_GW_CONTAINER =
  process.env.AUTH_GATEWAY_CONTAINER ?? 'docker_compose_pkg_dev-auth-gateway-1';
const POSTGRES_SUPERUSER = setting('POSTGRES_USER', 'saasstack');

const STAMP = Date.now().toString(36);
/** The app whose user is erased and exported. */
const GDPR_APP = process.env.COMPLIANCE_GDPR_APP ?? `compliance-gdpr-${STAMP}`;
/** The app that gets soft deleted and revived. */
const LIFE_APP = process.env.COMPLIANCE_LIFE_APP ?? `compliance-soft-${STAMP}`;

/**
 * The two strings that must not survive an erasure anywhere in paygate_db.
 * Distinctive on purpose: the final check searches every table cast to text,
 * so a value that could occur naturally would make the check meaningless.
 */
const SUBJECT_NAME = `Ada Erasable-${STAMP}`;
const SUBJECT_EMAIL = `ada.erasable.${STAMP}@example.test`;

const PROVIDER_SUB_ID = `sub_compliance_${STAMP}`;
const PROVIDER_CUSTOMER_ID = `ctm_compliance_${STAMP}`;
const PROVIDER_TXN_ID = `txn_compliance_${STAMP}`;

/** A second subject whose row an operator's plan change detached from its subscription. */
const DETACHED_EMAIL = `bob.detached.${STAMP}@example.test`;
const DETACHED_SUB_ID = `sub_detached_${STAMP}`;
const DETACHED_CUSTOMER_ID = `ctm_detached_${STAMP}`;

// ── Reporting ──────────────────────────────────────────────────────────────

const failures: string[] = [];
let checks = 0;
let skipped = 0;

function check(ok: boolean, what: string, detail?: unknown): void {
  checks += 1;
  if (ok) {
    console.log(`  ok   ${what}`);
  } else {
    const extra = detail === undefined ? '' : ` — ${String(JSON.stringify(detail)).slice(0, 400)}`;
    console.log(`  FAIL ${what}${extra}`);
    failures.push(what);
  }
}

function skip(what: string): void {
  skipped += 1;
  console.log(`  skip ${what}`);
}

function require_(condition: boolean, message: string, detail?: unknown): void {
  if (!condition) {
    throw new Error(
      `${message}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 600)}`}`,
    );
  }
}

// ── HTTP ───────────────────────────────────────────────────────────────────

interface Json {
  status: number;
  body: Record<string, unknown>;
}

async function request(
  method: string,
  url: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<Json> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(opts.headers ?? { Authorization: `Bearer ${ADMIN_KEY}` }),
      ...(opts.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    redirect: 'manual',
  });
  const raw = await res.text();
  try {
    return { status: res.status, body: raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {} };
  } catch {
    return { status: res.status, body: { raw: raw.slice(0, 600) } };
  }
}

const api = (method: string, url: string, body?: unknown) => request(method, url, { body });

// ── Postgres, through the container ────────────────────────────────────────

/**
 * paygate_db is not published on the host and the test has no business
 * pretending it is: what the erasure did has to be read out of the database it
 * actually wrote to. `psql` inside the postgres container is the shortest
 * honest path, and it is the same superuser the stack's own bootstrap uses.
 */
async function sql(database: string, statement: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'docker',
    ['exec', POSTGRES_CONTAINER, 'psql', '-U', POSTGRES_SUPERUSER, '-d', database, '-t', '-A', '-c', statement],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  return stdout.trim();
}

async function count(database: string, statement: string): Promise<number> {
  return Number(await sql(database, statement));
}

/** SQL string literal: single quotes doubled, nothing else interpolated raw. */
function lit(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function dockerAvailable(): Promise<boolean> {
  try {
    await execFileAsync('docker', ['inspect', '--format', '{{.Id}}', PLATFORM_CONTAINER]);
    return true;
  } catch {
    return false;
  }
}

// ── Keycloak, asked directly ───────────────────────────────────────────────

/**
 * Whether Keycloak itself says an app's OIDC client is enabled.
 *
 * Asked of KEYCLOAK, not of our gateway: a gateway check would prove only that
 * our code agrees with itself, and the whole point of disabling the client is
 * that it holds for a client that never talks to our gateway at all.
 *
 * Keycloak's admin API is not published through Traefik — deliberately, it is
 * the crown-jewel surface — so the question is asked from inside the compose
 * network, through the auth-gateway container, using the stack's own service
 * account. Returns null when that is not possible, and the caller skips rather
 * than pretending.
 */
async function keycloakClientEnabled(clientId: string): Promise<boolean | null> {
  const script = `
    const base = process.env.KEYCLOAK_BASE_URL || 'http://keycloak:8080';
    (async () => {
      const tokenRes = await fetch(base + '/realms/master/protocol/openid-connect/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: ${JSON.stringify(KC_CLIENT_ID)},
          client_secret: ${JSON.stringify(KC_CLIENT_SECRET)},
        }),
      });
      if (!tokenRes.ok) { console.log('null'); return; }
      const token = (await tokenRes.json()).access_token;
      const res = await fetch(
        base + '/admin/realms/' + ${JSON.stringify(REALM)} + '/clients?clientId=' + encodeURIComponent(${JSON.stringify(clientId)}),
        { headers: { Authorization: 'Bearer ' + token } },
      );
      if (!res.ok) { console.log('null'); return; }
      const rows = await res.json();
      console.log(Array.isArray(rows) && rows.length > 0 ? String(rows[0].enabled === true) : 'null');
    })().catch(() => console.log('null'));
  `;
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['exec', AUTH_GW_CONTAINER, 'node', '-e', script],
      { maxBuffer: 8 * 1024 * 1024 },
    );
    const answer = stdout.trim();
    if (answer === 'true') return true;
    if (answer === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

// ── The apps under test ────────────────────────────────────────────────────

function declaration(appId: string): Record<string, unknown> {
  return {
    app_id: appId,
    display_name: `Compliance E2E ${appId}`,
    domain: `${appId}.${BASE_DOMAIN}`,
    auth: {
      redirectUris: [`http://${appId}.${BASE_DOMAIN}:${PORT}/callback`],
      webOrigins: [`http://${appId}.${BASE_DOMAIN}:${PORT}`],
    },
    licensing: { graceMonths: 1, plans: { pro: { seats: 5 } } },
  };
}

async function cleanUp(): Promise<void> {
  for (const appId of [GDPR_APP, LIFE_APP]) {
    await api('DELETE', `${PLATFORM_URL}/api/v1/apps/${appId}?hard=true&purge_licensing=true`);
    try {
      await sql('paygate_db', `DELETE FROM licenses WHERE app_id = ${lit(appId)}`);
      await sql('paygate_db', `DELETE FROM subscriptions WHERE app_id = ${lit(appId)}`);
      await sql('paygate_db', `DELETE FROM credit_balances WHERE app_id = ${lit(appId)}`);
      await sql('paygate_db', `DELETE FROM gifted_credits WHERE app_id = ${lit(appId)}`);
      await sql('paygate_db', `DELETE FROM credit_transactions WHERE app_id = ${lit(appId)}`);
      await sql('paygate_db', `DELETE FROM financial_transactions WHERE app_id = ${lit(appId)}`);
      await sql('paygate_db', `DELETE FROM mail_deliveries WHERE app_id = ${lit(appId)}`);
      await sql('paygate_db', `DELETE FROM webhook_events WHERE app_id = ${lit(appId)}`);
      await sql('paygate_db', `DELETE FROM billing_config WHERE app_id = ${lit(appId)}`);
    } catch {
      // No docker, or the app never existed. Nothing to undo.
    }
  }
}

/** Every table PayGate keys by user, seeded for one subject. */
async function seedBillingData(appId: string, userId: string): Promise<void> {
  const A = lit(appId);
  const U = lit(userId);
  const NAME = lit(SUBJECT_NAME);
  const MAIL = lit(SUBJECT_EMAIL);

  await sql(
    'paygate_db',
    `INSERT INTO subscriptions (app_id, user_id, tier, status, billing_cycle,
        current_period_start, current_period_end, provider_subscription_id, provider_customer_id)
     VALUES (${A}, ${U}, 'pro', 'active', 'monthly', NOW(), NOW() + INTERVAL '30 days',
             ${lit(PROVIDER_SUB_ID)}, ${lit(PROVIDER_CUSTOMER_ID)})`,
  );
  await sql(
    'paygate_db',
    `INSERT INTO credit_balances (app_id, user_id, credit_type_id, tier_balance, bought_balance)
     VALUES (${A}, ${U}, 'render', 100, 50)`,
  );
  await sql(
    'paygate_db',
    `INSERT INTO gifted_credits (app_id, user_id, credit_type_id, original_amount, remaining, description, reason)
     VALUES (${A}, ${U}, 'render', 10, 10, ${lit(`goodwill for ${SUBJECT_NAME}`)}, 'support')`,
  );
  await sql(
    'paygate_db',
    `INSERT INTO credit_transactions (app_id, user_id, credit_type_id, balance_category, type,
        amount, balance_after, reason, idempotency_key)
     VALUES (${A}, ${U}, 'render', 'bought', 'purchase', 50, 150,
             ${lit(`pack bought by ${SUBJECT_EMAIL}`)}, ${lit(`idem-${STAMP}`)})`,
  );
  await sql(
    'paygate_db',
    `INSERT INTO financial_transactions (app_id, user_id, type, description, amount_value,
        amount_currency, status, provider_reference, provider_data)
     VALUES (${A}, ${U}, 'subscription_payment', 'Pro monthly', 29.00, 'EUR', 'completed',
             ${lit(PROVIDER_TXN_ID)},
             ${lit(JSON.stringify({ customer: { name: SUBJECT_NAME, email: SUBJECT_EMAIL }, amount: '29.00' }))}::jsonb)`,
  );
  await sql(
    'paygate_db',
    `INSERT INTO licenses (app_id, user_id, holder, plan, license_key, entitlements,
        issued_at, expires_at, grace_until, delivered_to, delivered_at)
     VALUES (${A}, ${U}, ${NAME}, 'pro', ${lit(`LIC.compliance.${STAMP}`)}, '{}'::jsonb,
             NOW(), NOW() + INTERVAL '30 days', NOW() + INTERVAL '60 days', ${MAIL}, NOW())`,
  );
  await sql(
    'paygate_db',
    `INSERT INTO mail_deliveries (app_id, user_id, template_key, dedupe_key, recipient, subject, origin, status, sent_at)
     VALUES (${A}, ${U}, 'license.issued', ${lit(`dedupe-${STAMP}`)}, ${MAIL},
             ${lit(`Your licence, ${SUBJECT_NAME}`)}, 'builtin', 'sent', NOW())`,
  );
  // Not keyed by user at all — this is the row the erasure has to find by
  // CONTENT, using the provider handles taken off the rows above.
  await sql(
    'paygate_db',
    `INSERT INTO webhook_events (app_id, provider, event_type, provider_event_id, payload, status, processed_at)
     VALUES (${A}, 'paddle', 'transaction.completed', ${lit(`evt-${STAMP}`)},
             ${lit(
               JSON.stringify({
                 id: PROVIDER_TXN_ID,
                 subscription_id: PROVIDER_SUB_ID,
                 customer: { id: PROVIDER_CUSTOMER_ID, name: SUBJECT_NAME, email: SUBJECT_EMAIL },
               }),
             )}::jsonb, 'processed', NOW())`,
  );
}

/**
 * Every table PayGate keys by user, cast to text, searched for the subject's
 * name and email. This is the check the whole first section exists for: not
 * "did the endpoint report success" but "is the personal data gone".
 */
const PERSONAL_DATA_TABLES = [
  'subscriptions',
  'credit_balances',
  'gifted_credits',
  'credit_transactions',
  'financial_transactions',
  'licenses',
  'mail_deliveries',
  'webhook_events',
];

async function rowsMentioning(appId: string, needle: string): Promise<number> {
  const union = PERSONAL_DATA_TABLES.map(
    (t) => `SELECT to_jsonb(x)::text AS s FROM ${t} x WHERE x.app_id = ${lit(appId)}`,
  ).join(' UNION ALL ');
  return count('paygate_db', `SELECT count(*) FROM (${union}) q WHERE q.s LIKE ${lit(`%${needle}%`)}`);
}

// ── A throwaway platform-api with a different environment ──────────────────

/**
 * Two of these defects only exist under an environment the running stack does
 * not have: an operator-supplied root, and a wrong encryption password.
 * Restarting the stack's own platform-api with either would break every other
 * suite, so a SECOND container is started from the same image, on the same
 * networks, carrying the same environment with one variable changed.
 *
 * It is never published: the test talks to it over its own loopback with
 * `docker exec`, which is also what makes reading its startup log natural.
 */
class ThrowawayPlatformApi {
  readonly name: string;

  private constructor(name: string) {
    this.name = name;
  }

  static async start(
    suffix: string,
    overrides: Record<string, string>,
  ): Promise<ThrowawayPlatformApi | null> {
    const name = `compliance-e2e-${suffix}-${STAMP}`;
    try {
      const { stdout: envJson } = await execFileAsync('docker', [
        'inspect',
        PLATFORM_CONTAINER,
        '--format',
        '{{json .Config.Env}}',
      ]);
      const { stdout: imageOut } = await execFileAsync('docker', [
        'inspect',
        PLATFORM_CONTAINER,
        '--format',
        '{{.Config.Image}}',
      ]);
      const { stdout: netsOut } = await execFileAsync('docker', [
        'inspect',
        PLATFORM_CONTAINER,
        '--format',
        '{{json .NetworkSettings.Networks}}',
      ]);

      const inherited = (JSON.parse(envJson) as string[]).filter((entry) => {
        const key = entry.slice(0, entry.indexOf('='));
        return !(key in overrides);
      });
      const networks = Object.keys(JSON.parse(netsOut) as Record<string, unknown>);

      const args = ['run', '-d', '--name', name];
      for (const entry of inherited) args.push('-e', entry);
      for (const [key, value] of Object.entries(overrides)) args.push('-e', `${key}=${value}`);
      args.push('--network', networks[0]);
      args.push(imageOut.trim());

      await execFileAsync('docker', args);
      for (const extra of networks.slice(1)) {
        await execFileAsync('docker', ['network', 'connect', extra, name]);
      }

      const started = new ThrowawayPlatformApi(name);
      await started.waitForHealth();
      return started;
    } catch (err) {
      console.log(`  note could not start the throwaway platform-api: ${String(err).slice(0, 200)}`);
      try {
        await execFileAsync('docker', ['rm', '-f', name]);
      } catch {
        // Never started.
      }
      return null;
    }
  }

  /** Ask the container about itself, over its own loopback. */
  async get(path: string): Promise<Json> {
    const script =
      `fetch(${JSON.stringify(`http://127.0.0.1:3002${path}`)},{headers:{Authorization:'Bearer '+process.env.PLATFORM_ADMIN_KEY}})` +
      `.then(async r=>{console.log(JSON.stringify({status:r.status,body:await r.text()}))})` +
      `.catch(e=>{console.log(JSON.stringify({status:0,body:String(e)}))})`;
    return this.run(script);
  }

  async post(path: string): Promise<Json> {
    const script =
      `fetch(${JSON.stringify(`http://127.0.0.1:3002${path}`)},{method:'POST',headers:{Authorization:'Bearer '+process.env.PLATFORM_ADMIN_KEY}})` +
      `.then(async r=>{console.log(JSON.stringify({status:r.status,body:await r.text()}))})` +
      `.catch(e=>{console.log(JSON.stringify({status:0,body:String(e)}))})`;
    return this.run(script);
  }

  private async run(script: string): Promise<Json> {
    const { stdout } = await execFileAsync('docker', ['exec', this.name, 'node', '-e', script], {
      maxBuffer: 16 * 1024 * 1024,
    });
    const outer = JSON.parse(stdout.trim()) as { status: number; body: string };
    let body: Record<string, unknown>;
    try {
      body = outer.body.trim() ? (JSON.parse(outer.body) as Record<string, unknown>) : {};
    } catch {
      body = { raw: outer.body.slice(0, 600) };
    }
    return { status: outer.status, body };
  }

  private async waitForHealth(): Promise<void> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const res = await this.get('/api/v1/providers');
        if (res.status > 0) return;
      } catch {
        // Not listening yet.
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`${this.name} never started listening`);
  }

  async logs(): Promise<string> {
    const { stdout, stderr } = await execFileAsync('docker', ['logs', this.name], {
      maxBuffer: 32 * 1024 * 1024,
    });
    return `${stdout}\n${stderr}`;
  }

  async destroy(): Promise<void> {
    try {
      await execFileAsync('docker', ['rm', '-f', this.name]);
    } catch {
      // Already gone.
    }
  }
}

/** A base64 raw 32-byte Ed25519 seed, for the operator-supplied root. */
function randomRootKey(): string {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Buffer.from(bytes).toString('base64');
}

// ── The run ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`\nCompliance — GDPR, soft delete, and licence key custody (stamp: ${STAMP})\n`);

  const health = await api('GET', `${PLATFORM_URL}/api/v1/health`);
  require_(health.status === 200, 'platform-api is not answering; is the dev stack up?', health);

  const haveDocker = await dockerAvailable();
  require_(haveDocker, 'docker is not reachable, and this suite reads the database it wrote to');

  await cleanUp();

  try {
    // ── 1. GDPR: what the stack holds, and what it hands back ──────────────
    console.log('\n1. The GDPR export returns what the stack actually holds');

    const registered = await api('POST', `${PLATFORM_URL}/api/v1/apps`, declaration(GDPR_APP));
    require_(
      registered.status === 200 || registered.status === 201,
      'could not register the GDPR test app',
      registered,
    );

    const createdUser = await api('POST', `${AUTH_GW_URL}/api/v1/${GDPR_APP}/users`, {
      email: SUBJECT_EMAIL,
      firstName: 'Ada',
      lastName: `Erasable-${STAMP}`,
      emailVerified: true,
    });
    require_(
      createdUser.status === 200 || createdUser.status === 201,
      'could not create the subject in Keycloak',
      createdUser,
    );
    const userRecord = (createdUser.body.data ?? createdUser.body) as Record<string, unknown>;
    const USER_ID = (userRecord.userId ?? userRecord.id) as string;
    require_(typeof USER_ID === 'string' && USER_ID.length > 0, 'no user id came back', createdUser.body);

    await seedBillingData(GDPR_APP, USER_ID);

    const exported = await api(
      'POST',
      `${PLATFORM_URL}/api/v1/apps/${GDPR_APP}/users/${USER_ID}/export`,
    );
    check(exported.status === 200, 'the export answers 200', exported.status);

    const billing = exported.body.billing as Record<string, unknown[]> | null | undefined;
    check(
      billing !== null && billing !== undefined,
      'the export carries a `billing` section at all — it used to return only identity + appData',
      Object.keys(exported.body),
    );

    if (billing) {
      check(billing.subscriptions?.length === 1, 'the subscription is exported', billing.subscriptions);
      check(
        billing.financialTransactions?.length === 1,
        'the invoices (financial_transactions) are exported',
        billing.financialTransactions?.length,
      );
      check(billing.creditBalances?.length === 1, 'the credit balances are exported');
      check(billing.creditTransactions?.length === 1, 'the credit ledger is exported');
      check(billing.giftedCredits?.length === 1, 'gifted credits are exported');
      check(billing.mailDeliveries?.length === 1, 'the mail history is exported');
      check(billing.licenses?.length === 1, 'the licence is exported');
      const licence = (billing.licenses?.[0] ?? {}) as Record<string, unknown>;
      check(
        typeof licence.licenseKey === 'string' && (licence.licenseKey as string).includes(STAMP),
        'and the licence KEY comes with it — the customer paid for the artefact',
        licence.licenseKey,
      );
    } else {
      for (let i = 0; i < 8; i += 1) check(false, 'billing section missing, so its contents cannot be checked');
    }

    // ── 2. GDPR erasure ───────────────────────────────────────────────────
    console.log('\n2. The erasure leaves no name and no email behind in paygate');

    const before = {
      name: await rowsMentioning(GDPR_APP, SUBJECT_NAME),
      email: await rowsMentioning(GDPR_APP, SUBJECT_EMAIL),
    };
    check(
      before.name > 0 && before.email > 0,
      'before erasure, the name and the email ARE in paygate_db (the seed is real)',
      before,
    );

    const financialBefore = await count(
      'paygate_db',
      `SELECT count(*) FROM financial_transactions WHERE app_id = ${lit(GDPR_APP)}`,
    );

    const erased = await api(
      'POST',
      `${PLATFORM_URL}/api/v1/apps/${GDPR_APP}/users/${USER_ID}/delete`,
    );
    check(erased.status === 200, 'the erasure answers 200', erased);

    const report = (erased.body.billingErasure ?? {}) as Record<string, unknown>;
    check(
      Object.keys(report).length > 0,
      'the response reports what was erased in paygate — it used to report nothing at all',
      erased.body,
    );
    check(report.licensesDeleted === 1, 'the licence row is deleted', report.licensesDeleted);
    check(report.subscriptionsDeleted === 1, 'the subscription is deleted', report.subscriptionsDeleted);
    check(report.creditBalancesDeleted === 1, 'the credit balance is deleted', report.creditBalancesDeleted);
    check(report.giftedCreditsDeleted === 1, 'the gifted credits are deleted', report.giftedCreditsDeleted);
    check(
      report.webhookPayloadsRedacted === 1,
      'the provider webhook payload is redacted, found by content because it has no user column',
      report.webhookPayloadsRedacted,
    );
    check(
      Array.isArray(report.providerCancellations) &&
        (report.providerCancellations as unknown[]).length === 1,
      'the still-live provider subscription is reported, cancelled or not — a card keeps being charged either way',
      report.providerCancellations,
    );
    check(
      Array.isArray(report.providerCustomerDeletions) &&
        (report.providerCustomerDeletions as Array<{ customerId?: string }>).some((c) => c.customerId === PROVIDER_CUSTOMER_ID),
      'the provider customer object is reported, deleted or not — the name and the card live there too, and it used to stay',
      report.providerCustomerDeletions,
    );

    check(
      (await rowsMentioning(GDPR_APP, SUBJECT_NAME)) === 0,
      'AFTER erasure the holder name appears in NO paygate table',
      await rowsMentioning(GDPR_APP, SUBJECT_NAME),
    );
    check(
      (await rowsMentioning(GDPR_APP, SUBJECT_EMAIL)) === 0,
      'AFTER erasure the email address appears in NO paygate table',
      await rowsMentioning(GDPR_APP, SUBJECT_EMAIL),
    );

    // ...and the other half: what must legally be kept is still there.
    const financialAfter = await count(
      'paygate_db',
      `SELECT count(*) FROM financial_transactions WHERE app_id = ${lit(GDPR_APP)}`,
    );
    check(
      financialAfter === financialBefore && financialAfter === 1,
      'the accounting record SURVIVES — statutory retention, Art. 17(3)(b)',
      { financialBefore, financialAfter },
    );
    check(
      (await count(
        'paygate_db',
        `SELECT count(*) FROM financial_transactions WHERE app_id = ${lit(GDPR_APP)} AND amount_value = 29.00 AND provider_reference = ${lit(PROVIDER_TXN_ID)}`,
      )) === 1,
      'with its amount and its provider reference intact — that IS the record',
    );
    check(
      (await count(
        'paygate_db',
        `SELECT count(*) FROM financial_transactions WHERE app_id = ${lit(GDPR_APP)} AND provider_data->>'erased' = 'true'`,
      )) === 1,
      "but the provider's raw payload is replaced with a redaction marker",
    );
    check(
      (await count(
        'paygate_db',
        `SELECT count(*) FROM mail_deliveries WHERE app_id = ${lit(GDPR_APP)} AND recipient IS NULL`,
      )) === 1,
      'the mail delivery row is KEPT without its recipient — it is the claim that stops a second mail',
    );
    check(
      (await count(
        'paygate_db',
        `SELECT count(*) FROM webhook_events WHERE app_id = ${lit(GDPR_APP)} AND payload->>'erased' = 'true'`,
      )) === 1,
      'the webhook row is KEPT without its payload — it is the replay ledger',
    );
    check(
      (await count(
        'paygate_db',
        `SELECT count(*) FROM credit_transactions WHERE app_id = ${lit(GDPR_APP)}`,
      )) === 1,
      'the credit ledger is kept, so it still reconciles with the accounting records',
    );

    const identityGone = await api('GET', `${AUTH_GW_URL}/api/v1/${GDPR_APP}/users/${USER_ID}`);
    check(identityGone.status === 404, 'and the Keycloak identity is gone', identityGone.status);

    // Safe to call twice: the paygate half is idempotent, which is what makes
    // a half-failed erasure retryable rather than permanently stuck.
    const secondErase = await api(
      'POST',
      `${PAYGATE_URL}/internal/apps/${GDPR_APP}/users/${USER_ID}/erase`,
    );
    check(secondErase.status === 200, 'a repeated erasure is accepted, not an error', secondErase.status);
    check(
      secondErase.body.licensesDeleted === 0 && secondErase.body.subscriptionsDeleted === 0,
      'and reports zeroes — there is nothing left to erase',
      secondErase.body,
    );

    // ── 2b. A row an operator's plan change took off its subscription ─────
    //
    // A change onto a priceless tier with "paid period runs out" ends the
    // provider subscription at the period end and detaches the row: the row
    // no longer follows that subscription's events. It used to FORGET the
    // id too, so an erasure in the meantime could neither end the
    // subscription (a card charged once more) nor find the provider events
    // that named only it. The row keeps the id now, and the erasure uses it.
    console.log("\n2b. The erasure reaches a provider subscription the row was taken off");

    const createdDetached = await api('POST', `${AUTH_GW_URL}/api/v1/${GDPR_APP}/users`, {
      email: DETACHED_EMAIL,
      firstName: 'Bob',
      lastName: `Detached-${STAMP}`,
      emailVerified: true,
    });
    require_(
      createdDetached.status === 200 || createdDetached.status === 201,
      'could not create the detached subject in Keycloak',
      createdDetached,
    );
    const detachedRecord = (createdDetached.body.data ?? createdDetached.body) as Record<string, unknown>;
    const DETACHED_USER_ID = (detachedRecord.userId ?? detachedRecord.id) as string;

    await sql(
      'paygate_db',
      `INSERT INTO subscriptions (app_id, user_id, tier, status, provider_customer_id, cancelled_at, detached_provider_subscription_id)
       VALUES (${lit(GDPR_APP)}, ${lit(DETACHED_USER_ID)}, 'free', 'active', ${lit(DETACHED_CUSTOMER_ID)}, NOW(), ${lit(DETACHED_SUB_ID)})`,
    );
    // The provider's own event for the detached subscription: it names the
    // subscription and the customer and nothing the stack keys rows by.
    await sql(
      'paygate_db',
      `INSERT INTO webhook_events (app_id, provider, event_type, provider_event_id, payload, status, processed_at)
       VALUES (${lit(GDPR_APP)}, 'stripe', 'customer.subscription.updated', ${lit(`evt-detached-${STAMP}`)},
               ${lit(JSON.stringify({ id: DETACHED_SUB_ID, customer: DETACHED_CUSTOMER_ID, cancel_at_period_end: true }))}::jsonb,
               'processed', NOW())`,
    );

    const erasedDetached = await api(
      'POST',
      `${PLATFORM_URL}/api/v1/apps/${GDPR_APP}/users/${DETACHED_USER_ID}/delete`,
    );
    check(erasedDetached.status === 200, 'the erasure answers 200 for the detached subject', erasedDetached);
    const detachedReport = (erasedDetached.body.billingErasure ?? {}) as Record<string, unknown>;
    const detachedCancellations = (detachedReport.providerCancellations ?? []) as Array<{ subscriptionId?: string }>;
    const detachedDeletions = (detachedReport.providerCustomerDeletions ?? []) as Array<{ customerId?: string }>;
    check(
      detachedCancellations.some((c) => c.subscriptionId === DETACHED_SUB_ID),
      'the provider subscription the row was taken off is ended by the erasure — the row had forgotten it before',
      detachedCancellations,
    );
    check(
      detachedDeletions.some((c) => c.customerId === DETACHED_CUSTOMER_ID),
      'and the provider customer behind it is deleted, or reported',
      detachedDeletions,
    );
    check(
      (await count(
        'paygate_db',
        `SELECT count(*) FROM webhook_events WHERE provider_event_id = ${lit(`evt-detached-${STAMP}`)} AND payload->>'erased' = 'true'`,
      )) === 1,
      'the provider event that named only the detached subscription is found by that handle and redacted',
    );
    check(
      (await count(
        'paygate_db',
        `SELECT count(*) FROM subscriptions WHERE app_id = ${lit(GDPR_APP)} AND user_id = ${lit(DETACHED_USER_ID)}`,
      )) === 0,
      'and the detached row itself is gone',
    );

    // ── 3. Soft delete ────────────────────────────────────────────────────
    console.log('\n3. A soft-deleted app cannot sign anyone in and cannot be billed');

    const life = await api('POST', `${PLATFORM_URL}/api/v1/apps`, declaration(LIFE_APP));
    require_(
      life.status === 200 || life.status === 201,
      'could not register the soft-delete test app',
      life,
    );
    const appKey = life.body.apiKey as string;
    require_(typeof appKey === 'string' && appKey.length > 0, 'no API key came back', life.body);

    const keyHeaders = { Authorization: `Bearer ${appKey}` };
    const liveKey = await request('GET', `${PAYGATE_URL}/api/v1/${LIFE_APP}/billing/config`, {
      headers: keyHeaders,
    });
    check(liveKey.status === 200, 'while the app is live, its API key authenticates against paygate', liveKey.status);

    // The JWT-only widget path. A deliberately invalid token: what is being
    // checked is WHICH refusal comes back, because the app check has to run
    // before the token is even looked at.
    const liveJwt = await request('GET', `${PAYGATE_URL}/public/v1/${LIFE_APP}/subscription`, {
      headers: { Authorization: 'Bearer not-a-jwt' },
    });
    check(
      liveJwt.status === 401 && !/not found or inactive/i.test(String(liveJwt.body.message)),
      'and the widget path refuses a bad token on the token, not on the app',
      liveJwt.body,
    );

    const clientBefore = await keycloakClientEnabled(`${LIFE_APP}-app`);
    const kcReachable = clientBefore !== null;
    if (kcReachable) {
      check(clientBefore === true, "Keycloak's own record says the app's OIDC client is enabled");
    } else {
      skip('Keycloak admin API is not reachable; the client-enabled checks are skipped');
    }

    const soft = await api('DELETE', `${PLATFORM_URL}/api/v1/apps/${LIFE_APP}`);
    check(soft.status === 204, 'the app soft deletes', soft);

    if (kcReachable) {
      check(
        (await keycloakClientEnabled(`${LIFE_APP}-app`)) === false,
        'AFTER the soft delete Keycloak says the client is DISABLED — the authoritative half, ' +
          'true even for a client that never talks to our gateway',
      );
    } else {
      skip('Keycloak admin API is not reachable; the disabled-client check is skipped');
    }

    const deadKey = await request('GET', `${PAYGATE_URL}/api/v1/${LIFE_APP}/billing/config`, {
      headers: keyHeaders,
    });
    check(
      deadKey.status === 401,
      'the app API key is REFUSED — and immediately, not after the five-minute cache expires',
      deadKey,
    );

    const deadJwt = await request('GET', `${PAYGATE_URL}/public/v1/${LIFE_APP}/subscription`, {
      headers: { Authorization: 'Bearer not-a-jwt' },
    });
    check(
      deadJwt.status === 401 && /not found or inactive/i.test(String(deadJwt.body.message)),
      'the widget path refuses the APP, before it looks at the token at all',
      deadJwt.body,
    );

    const deadAuth = await request(
      'GET',
      `${AUTH_GW_URL}/api/v1/${LIFE_APP}/protocol/openid-connect/auth?client_id=${LIFE_APP}-app&response_type=code&redirect_uri=http://x.test/cb`,
      { headers: {} },
    );
    check(
      deadAuth.status === 403,
      'the auth-gateway refuses to start a sign-in for a deleted app',
      deadAuth.status,
    );

    const deadToken = await request(
      'POST',
      `${AUTH_GW_URL}/api/v1/${LIFE_APP}/protocol/openid-connect/token`,
      { headers: {} },
    );
    check(deadToken.status === 403, 'and refuses the token endpoint too', deadToken.status);

    const stillOpen = await request(
      'GET',
      `${AUTH_GW_URL}/api/v1/${LIFE_APP}/protocol/openid-connect/certs`,
      { headers: {} },
    );
    check(
      stillOpen.status === 200,
      'while the JWKS still answers — publishing verification metadata grants nobody access',
      stillOpen.status,
    );

    console.log('\n4. Re-registering revives it, all the way down');

    const revived = await api('POST', `${PLATFORM_URL}/api/v1/apps`, declaration(LIFE_APP));
    check(
      revived.status === 200 || revived.status === 201,
      're-registering a soft-deleted app succeeds',
      revived.status,
    );

    if (kcReachable) {
      check(
        (await keycloakClientEnabled(`${LIFE_APP}-app`)) === true,
        'and Keycloak says the client is enabled again — a revival that left it disabled ' +
          'would be the same bug wearing the other hat',
      );
    } else {
      skip('Keycloak admin API is not reachable; the re-enabled-client check is skipped');
    }

    const revivedKey = await request('GET', `${PAYGATE_URL}/api/v1/${LIFE_APP}/billing/config`, {
      headers: keyHeaders,
    });
    check(revivedKey.status === 200, 'and the app API key authenticates again', revivedKey.status);

    // ── 5. The operator-supplied root ─────────────────────────────────────
    console.log('\n5. Revoking an operator-supplied root is refused, with a reason');

    const envRootKey = randomRootKey();
    const envStack = await ThrowawayPlatformApi.start('envroot', {
      LICENSE_ROOT_PRIVATE_KEY: envRootKey,
    });

    if (!envStack) {
      skip('could not start a throwaway platform-api; the env-root checks are skipped');
      skip('  (revocation refused)');
      skip('  (trusted list keeps the env root)');
    } else {
      let envRootPublicKey = '';
      try {
        const roots = await envStack.get('/api/v1/licensing/roots');
        const list = (roots.body.roots ?? []) as Array<Record<string, unknown>>;
        const envRoot = list.find((r) => r.source === 'env');
        envRootPublicKey = String(envRoot?.public_key ?? '');

        check(envRoot !== undefined, 'the operator-supplied root is recorded', list.map((r) => r.source));
        check(
          envRoot?.signing === true && envRoot?.active === false,
          'and it is reported as SIGNING while not being `active` — the two are different questions',
          { signing: envRoot?.signing, active: envRoot?.active },
        );

        const revoke = await envStack.post(
          `/api/v1/licensing/roots/${String(envRoot?.root_id)}/revoke`,
        );
        check(
          revoke.status === 400,
          'revoking it is REFUSED — it used to be accepted, write revoked_at, and change nothing',
          revoke,
        );
        check(
          /LICENSE_ROOT_PRIVATE_KEY/.test(String(revoke.body.message)),
          'and the refusal names the variable that has to be unset first',
          revoke.body.message,
        );

        const trusted = await envStack.get('/api/v1/licensing/trusted-public-keys');
        const keys = (trusted.body.public_keys ?? []) as string[];
        check(
          keys.includes(String(envRoot?.public_key)),
          'the root that signs is still in the trusted list apps bake in — a successful ' +
            'revocation would have dropped the very key its own licences are signed with',
          keys.length,
        );
      } finally {
        await envStack.destroy();
        // The throwaway container RECORDED its env root in the shared
        // platform_db (that is what `recordEnvRoot` is for), so the row has to
        // go with the container. Nothing references it: no app key was minted
        // under it, because the throwaway never onboarded anything.
        try {
          await sql(
            'platform_db',
            `DELETE FROM license_roots WHERE source = 'env' AND public_key = ${lit(envRootPublicKey)}`,
          );
        } catch {
          // No docker; nothing was recorded either.
        }
      }
    }

    // ── 6. The wrong encryption password ──────────────────────────────────
    console.log('\n6. A password that cannot open the signing keys says so');

    const wrongStack = await ThrowawayPlatformApi.start('wrongpw', {
      LICENSE_ROOT_PASSWORD: `definitely-not-the-password-${STAMP}`,
      SECRET_ENCRYPTION_PASSWORD: '',
    });

    if (!wrongStack) {
      skip('could not start a throwaway platform-api; the wrong-password checks are skipped');
      skip('  (roots endpoint reports it)');
      skip('  (health degrades)');
      skip('  (boot says so)');
    } else {
      try {
        const roots = await wrongStack.get('/api/v1/licensing/roots');
        check(roots.status === 200, 'listing the roots still works — they are public material', roots.status);
        check(
          ((roots.body.roots ?? []) as unknown[]).length > 0,
          'and the rows ARE there, which is exactly why silence was so misleading',
        );

        const access = (roots.body.key_access ?? {}) as Record<string, unknown>;
        check(
          access.status === 'unreadable',
          'but the response now says the keys cannot be OPENED',
          access,
        );
        check(
          typeof access.message === 'string' &&
            /LICENSE_ROOT_PASSWORD/.test(access.message as string),
          'and names the variable, and how many keys are affected',
          access.message,
        );
        const sealed = ((roots.body.roots ?? []) as Array<Record<string, unknown>>).filter(
          (r) => r.has_stored_key === true,
        ).length;
        check(
          access.stored_root_count === sealed && sealed > 0,
          'counting every SEALED root that has become unopenable',
          { reported: access.stored_root_count, sealed },
        );

        const health = await wrongStack.get('/api/v1/health');
        check(
          health.status === 503,
          'health DEGRADES rather than reporting a healthy stack that cannot sell anything',
          health.status,
        );
        const licensingCheck =
          ((health.body.checks ?? {}) as Record<string, Record<string, unknown>>).licensing ?? {};
        check(
          licensingCheck.status === 'unhealthy',
          'with licensing named as the unhealthy check',
          licensingCheck,
        );

        const log = await wrongStack.logs();
        check(
          /LICENCE SIGNING KEYS ARE UNREADABLE/.test(log),
          'and the boot log says it outright, at fatal level — it used to log nothing at all here',
          log.split(/\r?\n/).filter((l) => /licen/i.test(l)).slice(-2),
        );
      } finally {
        await wrongStack.destroy();
      }
    }
  } finally {
    await cleanUp();
  }

  console.log('');
  if (failures.length > 0) {
    console.log(`${checks - failures.length}/${checks} checks passed, ${failures.length} FAILED:`);
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log(`${checks}/${checks} checks passed${skipped > 0 ? `, ${skipped} skipped` : ''}.`);
}

main().catch((err) => {
  console.error('\nCompliance suite aborted:', err);
  void cleanUp().finally(() => process.exit(1));
});
