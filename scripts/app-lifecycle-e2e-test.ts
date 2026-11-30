/**
 * End-to-end proof for the three defects an app's LIFECYCLE used to have:
 * registering it, deleting it, and registering it again.
 *
 *   npm run test:app-lifecycle
 *
 * All three were found by a green-field run, all three were silent or
 * self-healing, and all three had been there since licensing shipped.
 *
 * What it proves, in order:
 *
 *   1. THE 502 ON EVERY REGISTRATION IS GONE. platform-api tells paygate to
 *      drop its cached mail transport with a bodyless POST. paygate's custom
 *      JSON content-type parser — added so webhook signatures could be checked
 *      against the raw bytes — handed `''` to JSON.parse, and the resulting
 *      SyntaxError carried no statusCode, so the error handler could only call
 *      it a 500. platform-api logged `502 ProviderError (paygate)` on EVERY
 *      onboard and update, for every app. Harmless — the cache expires on its
 *      own — but it meant the warning said nothing, because a real invalidation
 *      failure looked exactly like the noise that was always there.
 *
 *      Checked twice: the endpoint itself answers 204 to the exact request
 *      platform-api sends, and a malformed body is now a 400 rather than a 500
 *      so a genuinely bad request stays distinguishable from paygate falling
 *      over. If docker is reachable, platform-api's own log is scanned for the
 *      warning across a live registration.
 *
 *   2. HARD DELETE REFUSES TO BURN A LICENCE SIGNING KEY, AND FAILING LEAVES
 *      THE APP WHOLE. It used to delete the app's API keys and tear down
 *      Keycloak and paygate, and only then hit `app_license_keys_app_id_fkey`
 *      and abort — so it could not succeed for any app onboarded since
 *      licensing shipped, and a single failed attempt left one app with zero
 *      API keys and a live registration. Now the refusal comes FIRST, the
 *      local deletes are one transaction, and the remote teardown happens only
 *      after it commits.
 *
 *   3. A LICENCE ISSUED BEFORE THE PURGE STILL VERIFIES AFTER IT. This is why
 *      the refusal is a refusal and not a hard ban: what a purge destroys is
 *      the ability to RENEW or RE-ISSUE, not the validity of what is already
 *      in the field — the certificate travels inside every licence and
 *      verifies against the root, which stays.
 *
 *   3b. A PATCH EITHER APPLIES WHAT IT WAS GIVEN OR REFUSES IT BY NAME.
 *      `updateAppSchema` accepted `display_name`, `domain` and `config`, and
 *      was not strict — so a top-level `gdpr` block, which is the shape the
 *      GDPR integration guide teaches, was stripped by Zod and answered
 *      `200 OK`. One consumer sent its webhook URLs and its signing secret on
 *      every boot for months and none of it ever converged; the request
 *      succeeded every time. The endpoint now converges `gdpr`, `licensing`
 *      and `email` with the same merge semantics convergence uses, refuses a
 *      registration-only block with a 400 that says where to send it, and
 *      refuses an unknown key with a 400 that names it. Registration was
 *      strictened the same way.
 *
 *   4. A SOFT-DELETED APP THAT RE-REGISTERS IS VISIBLE AGAIN. Convergence saw
 *      the row and updated displayName/domain/config, but never cleared
 *      `status='deleted'` or `deletedAt`. The call returned 201, the SDK logged
 *      success, and `GET /api/v1/apps/<id>` went on answering 404: an app could
 *      be registered and invisible at the same time.
 *
 * Everything runs against a throwaway app id and cleans up after itself.
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev`). Credentials are read
 * from the environment, falling back to `docker_compose_pkg_dev/.env`, exactly
 * as the account and checkout tests do.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { queryPlatformDb } from './lib/platform-db.js';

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
const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');
/** platform_db, for the one thing the API must never show: the stored GDPR secret. */
const PG_CONTAINER = process.env.PG_CONTAINER ?? 'docker_compose_pkg_dev-postgres-1';
const PG_USER = setting('POSTGRES_USER');
const PG_PASSWORD = setting('POSTGRES_PASSWORD');
/** What `GET /api/v1/apps/{id}` shows in place of `gdpr.webhookSecret`. */
const GDPR_REDACTED = '__redacted__gdpr_webhook_secret__';

const PLATFORM_CONTAINER =
  process.env.PLATFORM_API_CONTAINER ?? 'docker_compose_pkg_dev-platform-api-1';

/**
 * A throwaway app id, unique per run so a previous run that died mid-way
 * cannot make this one pass or fail for the wrong reason.
 */
const APP_ID = process.env.LIFECYCLE_APP_ID ?? `lifecycle-e2e-${Date.now().toString(36)}`;

/**
 * A SECOND throwaway id, used once and never revived. Section 7's whole point
 * is the very first call a green-field app ever makes, so it cannot reuse an
 * app id any earlier section has already brought into existence.
 */
const THEME_APP_ID = `${APP_ID}-theme`;

// ── Reporting ──────────────────────────────────────────────────────────────

const failures: string[] = [];
let checks = 0;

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

async function api(method: string, url: string, body?: unknown): Promise<Json> {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${ADMIN_KEY}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  try {
    return {
      status: res.status,
      body: raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {},
    };
  } catch {
    return { status: res.status, body: { raw: raw.slice(0, 400) } };
  }
}

/**
 * The invalidation call EXACTLY as platform-api's `callService` used to make
 * it: a POST with `Content-Type: application/json` and no body at all. That
 * combination is what paygate choked on, so the test has to send it verbatim
 * rather than a tidied-up version that would pass either way.
 */
async function bodylessJsonPost(url: string, rawBody?: string): Promise<Json> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_KEY}`,
      'Content-Type': 'application/json',
    },
    body: rawBody,
  });
  const raw = await res.text();
  try {
    return {
      status: res.status,
      body: raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {},
    };
  } catch {
    return { status: res.status, body: { raw: raw.slice(0, 400) } };
  }
}

// ── The app under test ─────────────────────────────────────────────────────

function declaration(displayName: string): Record<string, unknown> {
  return {
    app_id: APP_ID,
    display_name: displayName,
    domain: `${APP_ID}.${BASE_DOMAIN}`,
    auth: {
      redirectUris: [`http://${APP_ID}.${BASE_DOMAIN}:${PORT}/callback`],
      webOrigins: [`http://${APP_ID}.${BASE_DOMAIN}:${PORT}`],
    },
    licensing: {
      graceMonths: 1,
      plans: { pro: { seats: 5 } },
    },
  };
}

/** The GDPR webhook secret as STORED — the API redacts it, so the database is asked. */
async function storedGdprSecret(): Promise<string> {
  const rows = await queryPlatformDb(
    { container: PG_CONTAINER, user: PG_USER, password: PG_PASSWORD },
    `SELECT config->'gdpr'->>'webhookSecret' FROM apps WHERE app_id = '${APP_ID}'`,
  );
  return rows[0]?.[0] ?? '';
}

async function register(displayName: string): Promise<Json> {
  return api('POST', `${PLATFORM_URL}/api/v1/apps`, declaration(displayName));
}

/** Every trace of the app, whatever state the run left it in. */
async function cleanUp(): Promise<void> {
  await api('DELETE', `${PLATFORM_URL}/api/v1/apps/${APP_ID}?hard=true&purge_licensing=true`);
  await api(
    'DELETE',
    `${PLATFORM_URL}/api/v1/apps/${THEME_APP_ID}?hard=true&purge_licensing=true`,
  );
}

/**
 * platform-api's log for a window, if docker is reachable from here. Returns
 * null when it is not — the suite still proves the fix over HTTP, but this is
 * the check that reads the actual line the defect was reported as.
 */
async function platformApiLogSince(seconds: number): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(
      'docker',
      ['logs', PLATFORM_CONTAINER, '--since', `${seconds}s`],
      { maxBuffer: 32 * 1024 * 1024 },
    );
    return `${stdout}\n${stderr}`;
  } catch {
    return null;
  }
}

// ── The run ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`\nApp lifecycle — registration, deletion, revival (app: ${APP_ID})\n`);

  const health = await api('GET', `${PLATFORM_URL}/api/v1/health`);
  require_(health.status === 200, 'platform-api is not answering; is the dev stack up?', health);

  // Anything a previous run left behind.
  await cleanUp();

  try {
    // ── 1. The mail-cache invalidation ─────────────────────────────────────
    console.log('\n1. The mail-cache invalidation platform-api makes on every write');

    const invalidate = await bodylessJsonPost(
      `${PAYGATE_URL}/internal/apps/test-app/mail/invalidate`,
    );
    check(
      invalidate.status === 204,
      'a bodyless POST with a JSON content-type is accepted (204), not a 500',
      invalidate,
    );

    const malformed = await bodylessJsonPost(
      `${PAYGATE_URL}/internal/apps/test-app/mail/invalidate`,
      '{not json',
    );
    check(
      malformed.status === 400,
      'a MALFORMED body is still refused, and as a 400 — the caller is at fault, not paygate',
      malformed,
    );
    check(
      malformed.status !== 500,
      'a malformed body never reads as paygate falling over',
      malformed,
    );

    // ── 2. Registering the app ─────────────────────────────────────────────
    console.log('\n2. Registering the app');

    const createdAtSecond = Date.now();
    const created = await register('Lifecycle E2E');
    check(
      created.status === 200 || created.status === 201,
      'the app registers',
      { status: created.status },
    );
    require_(created.status === 200 || created.status === 201, 'registration failed', created);

    check(
      typeof created.body.apiKey === 'string' && (created.body.apiKey as string).length > 0,
      'a first registration hands back an API key',
    );
    check(
      created.body.licensing !== undefined && created.body.licensing !== null,
      'a first registration mints the app licence signing key',
      created.body.licensing,
    );

    const elapsed = Math.ceil((Date.now() - createdAtSecond) / 1000) + 5;
    const log = await platformApiLogSince(elapsed);
    if (log === null) {
      console.log('  skip docker is not reachable from here; the log-side check is skipped');
    } else {
      const noisy = log
        .split(/\r?\n/)
        .filter((l) => l.includes(APP_ID))
        .filter((l) => /drop its cached mail transport|ProviderError \(paygate\)/i.test(l));
      check(
        noisy.length === 0,
        'registering logs NO paygate invalidation warning',
        noisy.slice(0, 2),
      );
    }

    const visible = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
    check(visible.status === 200, 'the registered app is visible', visible);

    // ── 2b. What a PATCH does with a top-level block ─────────────────────
    //
    // `updateAppSchema` accepted `display_name`, `domain` and `config`, and it
    // was NOT strict — so a top-level `gdpr` block, which is exactly the shape
    // the GDPR integration guide teaches, was stripped by Zod and answered
    // `200 OK`. One consumer sent its webhook URLs and its signing secret on
    // every boot for months and none of it ever converged. There was no
    // failure to notice: the request succeeded, the response was a whole app
    // record, and the block was simply not in it.
    //
    // The rule this restores is the one the endpoint was missing: a PATCH
    // either applies what it was given or refuses it BY NAME. It never answers
    // 200 having thrown half of it away.
    console.log('\n2b. A PATCH carrying a top-level block');

    const gdprBlock = {
      deleteUserUrl: `http://${APP_ID}.${BASE_DOMAIN}:${PORT}/gdpr/delete`,
      exportUserDataUrl: `http://${APP_ID}.${BASE_DOMAIN}:${PORT}/gdpr/export`,
      webhookSecret: 'lifecycle-e2e-gdpr-secret-of-at-least-32-chars',
    };

    const patchedGdpr = await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, {
      gdpr: gdprBlock,
    });
    check(
      patchedGdpr.status === 200,
      'a PATCH carrying a top-level `gdpr` block is accepted',
      patchedGdpr,
    );

    const afterGdpr = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
    const storedGdpr = ((afterGdpr.body.config ?? {}) as Record<string, unknown>).gdpr as
      | Record<string, unknown>
      | undefined;
    check(
      storedGdpr?.deleteUserUrl === gdprBlock.deleteUserUrl &&
        storedGdpr?.exportUserDataUrl === gdprBlock.exportUserDataUrl &&
        storedGdpr?.webhookSecret === GDPR_REDACTED &&
        (await storedGdprSecret()) === gdprBlock.webhookSecret,
      'and it CONVERGES — the app reads back with the URLs, the secret REDACTED, and the database holds the secret it sent',
      { shown: storedGdpr, stored: (await storedGdprSecret()).slice(0, 4) + '…' },
    );

    // THE ROUND TRIP. What GET shows is a marker, and a client that reads the
    // record and writes it straight back — the admin portal does exactly
    // that — sends the marker. It must mean "keep what you have": a marker
    // stored as the secret would make every GDPR erasure and export webhook
    // forgeable by anyone who has read the source.
    const echoed = await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, {
      gdpr: storedGdpr,
    });
    check(
      echoed.status === 200 && (await storedGdprSecret()) === gdprBlock.webhookSecret,
      'PATCHing the redacted record straight back keeps the stored secret — the marker is never stored',
      { status: echoed.status, body: echoed.body },
    );
    const omitted = await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, {
      gdpr: { deleteUserUrl: gdprBlock.deleteUserUrl, exportUserDataUrl: gdprBlock.exportUserDataUrl },
    });
    check(
      omitted.status === 200 && (await storedGdprSecret()) === gdprBlock.webhookSecret,
      'a gdpr block that omits the secret keeps the stored one, like an omitted SMTP password',
      { status: omitted.status },
    );
    const nested = await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, {
      gdpr: { ...gdprBlock, webhookSecrt: gdprBlock.webhookSecret },
    });
    const nestedPaths = ((nested.body.details as { issues?: Array<{ path?: string }> } | undefined)?.issues ?? [])
      .map((i) => i.path);
    check(
      nested.status === 400 && nestedPaths.includes('gdpr.webhookSecrt'),
      'an unknown key INSIDE a block is refused, and the error names its full path',
      { status: nested.status, paths: nestedPaths },
    );

    // The merge semantics convergence already uses: a block the call does not
    // mention keeps what it had. `licensing` was declared at registration and
    // must survive a PATCH that says nothing about it.
    const storedLicensing = ((afterGdpr.body.config ?? {}) as Record<string, unknown>).licensing as
      | Record<string, unknown>
      | undefined;
    check(
      storedLicensing?.graceMonths === 1,
      'a block the PATCH does not mention is untouched — the same merge convergence uses',
      storedLicensing,
    );

    // Two blocks at once, one of them replacing what the previous PATCH wrote.
    const patchedBoth = await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, {
      gdpr: { ...gdprBlock, deleteUserUrl: `${gdprBlock.deleteUserUrl}-v2` },
      licensing: { graceMonths: 3, plans: { pro: { seats: 9 } } },
    });
    check(
      patchedBoth.status === 200,
      'several top-level blocks in one PATCH are accepted',
      patchedBoth,
    );
    const afterBoth = (
      (await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`)).body.config ?? {}
    ) as Record<string, unknown>;
    check(
      (afterBoth.gdpr as Record<string, unknown>)?.deleteUserUrl ===
        `${gdprBlock.deleteUserUrl}-v2` &&
        (afterBoth.licensing as Record<string, unknown>)?.graceMonths === 3,
      'both landed, and the second overwrote the first at the block level',
      { gdpr: afterBoth.gdpr, licensing: afterBoth.licensing },
    );

    // A block that is NOT valid is refused rather than stored as whatever
    // arrived. The same shapes `POST /api/v1/apps` validates, because the
    // PATCH schema takes them from it rather than restating them.
    const badGdpr = await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, {
      gdpr: { ...gdprBlock, webhookSecret: 'too-short' },
    });
    check(
      badGdpr.status === 400,
      'an INVALID `gdpr` block is refused (400), not stored',
      badGdpr.status,
    );
    const unchanged = (
      (await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`)).body.config ?? {}
    ) as Record<string, unknown>;
    check(
      (unchanged.gdpr as Record<string, unknown>)?.webhookSecret === GDPR_REDACTED &&
        (await storedGdprSecret()) === gdprBlock.webhookSecret,
      'and the refusal changed nothing — the working secret is still there (in the database, redacted in the API)',
      unchanged.gdpr,
    );

    // An unknown key. The defect in its purest form: it used to be a 200 with
    // the key discarded.
    const typo = await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, {
      gdrp: gdprBlock,
    });
    check(
      typo.status === 400,
      'an UNKNOWN top-level key is a 400, never a 200 with the key discarded',
      typo,
    );
    check(
      JSON.stringify(typo.body).includes('gdrp'),
      'and the 400 NAMES the key it refused',
      typo.body,
    );

    // A documented block this endpoint cannot converge, because applying it
    // means changing Keycloak or paygate. Refused, and told where to send it.
    const remoteBlock = await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, {
      billing: { tierAfterRegistration: 'free' },
    });
    const remoteIssues = JSON.stringify(remoteBlock.body);
    check(
      remoteBlock.status === 400,
      'a REGISTRATION-ONLY block (`billing`) is refused rather than half-applied to the record alone',
      remoteBlock,
    );
    check(
      remoteIssues.includes('billing') && remoteIssues.includes('POST /api/v1/apps'),
      'and the refusal names the block AND the convergent endpoint that can apply it',
      remoteBlock.body,
    );

    // The free-form escape hatch is unchanged. It has to be: the admin portal
    // reads an app and writes its whole config object straight back.
    const freeForm = await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, {
      config: { showInHub: true },
    });
    const afterFreeForm = (
      (await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`)).body.config ?? {}
    ) as Record<string, unknown>;
    check(
      freeForm.status === 200 && afterFreeForm.showInHub === true,
      'a free-form `config` PATCH still works, shallow-merged as documented',
      { status: freeForm.status, showInHub: afterFreeForm.showInHub },
    );
    check(
      (afterFreeForm.gdpr as Record<string, unknown>)?.webhookSecret === GDPR_REDACTED &&
        (await storedGdprSecret()) === gdprBlock.webhookSecret,
      'and it did not erase the blocks the earlier PATCHes converged',
      Object.keys(afterFreeForm),
    );

    // POST had the same trap in its milder form: it accepts every documented
    // block, so nothing DOCUMENTED was lost — but a typo’d or unknown key was
    // stripped and answered 201, which is how a block goes missing for months
    // while the caller’s logs say the registration succeeded.
    const typoRegistration = await api('POST', `${PLATFORM_URL}/api/v1/apps`, {
      ...declaration('Lifecycle E2E'),
      gdrp: gdprBlock,
    });
    check(
      typoRegistration.status === 400,
      'REGISTRATION refuses an unknown top-level key too, rather than answering 201 without it',
      typoRegistration.status,
    );
    check(
      JSON.stringify(typoRegistration.body).includes('gdrp'),
      'and names it',
      typoRegistration.body,
    );

    // A refused registration is not a half-applied one.
    const afterRefusedRegistration = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
    check(
      afterRefusedRegistration.status === 200,
      'the refused registration left the app standing',
      afterRefusedRegistration.status,
    );

    // ── 3. Hard delete refuses to burn the signing key ─────────────────────
    console.log('\n3. Hard delete, when the app holds a licence signing key');

    const keysBefore = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}/api-keys`);
    const keyCountBefore = ((keysBefore.body.apiKeys ?? []) as unknown[]).length;
    check(keyCountBefore > 0, 'the app has API keys to lose', { keyCountBefore });

    const licenseBefore = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}/license-key`);
    check(licenseBefore.status === 200, 'the app has a licence signing key', licenseBefore.status);

    // A licence issued NOW, under the key the purge will later destroy. It has
    // to outlive the app.
    const issued = await api('POST', `${PLATFORM_URL}/internal/licenses/issue`, {
      app_id: APP_ID,
      holder: 'lifecycle-e2e@example.test',
      plan: 'pro',
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      grace_until: new Date(Date.now() + 172_800_000).toISOString(),
      entitlements: { seats: 5 },
    });
    check(issued.status === 200, 'a licence can be issued under that key', issued.status);
    const license = issued.body.license as string | undefined;

    const refused = await api('DELETE', `${PLATFORM_URL}/api/v1/apps/${APP_ID}?hard=true`);
    check(
      refused.status === 409,
      'hard delete REFUSES (409) rather than silently destroying the signing key',
      refused,
    );
    check(
      typeof refused.body.message === 'string' &&
        /purge_licensing/.test(refused.body.message as string),
      'the refusal says how to do it deliberately',
      refused.body.message,
    );

    // ── 4. The failed delete left NOTHING destroyed ────────────────────────
    console.log('\n4. What the refused delete left behind');

    const stillThere = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
    check(stillThere.status === 200, 'the app itself survives a failed hard delete', stillThere);
    check(
      stillThere.body.status === 'active',
      'and it is still active, not half-deleted',
      stillThere.body.status,
    );

    const keysAfter = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}/api-keys`);
    const keyCountAfter = ((keysAfter.body.apiKeys ?? []) as unknown[]).length;
    check(
      keyCountAfter === keyCountBefore,
      'its API keys survive — the old code deleted them BEFORE it failed',
      { keyCountBefore, keyCountAfter },
    );

    const licenseAfter = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}/license-key`);
    check(
      licenseAfter.status === 200 &&
        licenseAfter.body.public_key === licenseBefore.body.public_key,
      'its signing key survives, and is the SAME key',
    );

    const authStillWorks = await api('GET', `${PLATFORM_URL}/api/v1/apps`);
    check(
      authStillWorks.status === 200 &&
        ((authStillWorks.body.apps ?? authStillWorks.body) as unknown[] | undefined) !== undefined,
      'the app list still answers after the refusal',
      authStillWorks.status,
    );

    // ── 5. Soft delete, then re-registration ───────────────────────────────
    console.log('\n5. A soft-deleted app that registers again');

    const softDeleted = await api('DELETE', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
    check(softDeleted.status === 204, 'the app soft deletes', softDeleted);

    const gone = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
    check(gone.status === 404, 'a soft-deleted app is invisible, as it should be', gone.status);

    const reRegistered = await register('Lifecycle E2E, second life');
    check(
      reRegistered.status === 200 || reRegistered.status === 201,
      're-registering a soft-deleted app succeeds',
      { status: reRegistered.status },
    );

    const revived = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
    check(
      revived.status === 200,
      'and the app is VISIBLE again — the API answer and the registration agree',
      revived,
    );
    check(revived.body.status === 'active', 'its status is active again', revived.body.status);
    check(
      revived.body.displayName === 'Lifecycle E2E, second life',
      'the re-declared name took effect',
      revived.body.displayName,
    );

    const listed = await api('GET', `${PLATFORM_URL}/api/v1/apps`);
    const list = (listed.body.apps ?? listed.body) as Array<{ appId?: string }>;
    check(
      Array.isArray(list) && list.some((a) => a.appId === APP_ID),
      'and it is back in the app list',
    );

    const revivedKeys = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}/api-keys`);
    check(
      ((revivedKeys.body.apiKeys ?? []) as unknown[]).length > 0,
      'a revived app still holds an API key, so it can actually call the stack',
    );

    const revivedLicense = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}/license-key`);
    check(
      revivedLicense.status === 200 &&
        revivedLicense.body.public_key === licenseBefore.body.public_key,
      'reviving does NOT re-mint the signing key — licences already sold keep their signer',
    );

    // ── 6. The deliberate purge ────────────────────────────────────────────
    console.log('\n6. The purge, asked for explicitly');

    const purged = await api(
      'DELETE',
      `${PLATFORM_URL}/api/v1/apps/${APP_ID}?hard=true&purge_licensing=true`,
    );
    check(purged.status === 204, 'hard delete succeeds when the caller says so', purged);

    const afterPurge = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
    check(afterPurge.status === 404, 'the app is gone', afterPurge.status);

    const keysGone = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}/api-keys`);
    check(
      keysGone.status === 404 || ((keysGone.body.apiKeys ?? []) as unknown[]).length === 0,
      'its API keys are gone',
      keysGone.status,
    );

    // The point of the whole refusal: what was already sold still verifies.
    if (license) {
      const verified = await api('POST', `${PLATFORM_URL}/internal/licenses/verify`, { license });
      check(
        verified.status === 200 && verified.body.valid === true,
        'a licence issued BEFORE the purge still verifies after it — the certificate travels ' +
          'inside the licence and the root that signed it stays',
        verified.body,
      );
    }

    // ── 7. A brand-new app registering WITH a theme ────────────────────────
    //
    // The onboarding guide's own canonical payload (docs/onboarding.md § 8.1) carries a `theme` block, and
    // for a green-field app that call used to be impossible to make.
    // `/internal/tenants` applied the theme at step 2, but in shared-realm mode
    // `setTheme` writes attributes on the client `<appId>-app`, which was not
    // created until step 6. So the theme step threw `NotFoundError('Client',
    // '<appId>-app')`, the whole registration rolled back, and the app row was
    // never written — which meant the retry hit exactly the same wall, forever.
    // The documented first call to this stack returned 404 and created nothing.
    //
    // Both halves are checked here: that the call now succeeds, and that the
    // theme actually LANDED. A fix that merely swallowed the error would pass
    // the first check and fail the second.
    console.log('\n7. A green-field app whose FIRST registration declares a theme');

    const themeDecl = {
      app_id: THEME_APP_ID,
      display_name: 'Lifecycle E2E, themed',
      domain: `${THEME_APP_ID}.${BASE_DOMAIN}`,
      theme: {
        primaryColor: '#4F46E5',
        secondaryColor: '#FFFFFF',
        backgroundColor: '#F9FAFB',
        logoUrl: 'https://example.com/logo.png',
        faviconUrl: 'https://example.com/favicon.ico',
        displayName: 'Lifecycle E2E, themed',
        supportEmail: 'support@example.com',
      },
      auth: {
        redirectUris: [`http://${THEME_APP_ID}.${BASE_DOMAIN}:${PORT}/callback`],
        webOrigins: [`http://${THEME_APP_ID}.${BASE_DOMAIN}:${PORT}`],
      },
    };

    const themedFirst = await api('POST', `${PLATFORM_URL}/api/v1/apps`, themeDecl);
    check(
      themedFirst.status === 200 || themedFirst.status === 201,
      'a FIRST registration carrying a theme succeeds — not 404 PROVIDER_ERROR',
      themedFirst,
    );

    const themedApp = await api('GET', `${PLATFORM_URL}/api/v1/apps/${THEME_APP_ID}`);
    check(
      themedApp.status === 200,
      'and the app row was actually written, so a retry is convergence and not a repeat',
      themedApp.status,
    );

    const themedAuth = (themedFirst.body.auth ?? {}) as {
      client?: { clientId?: string; secret?: string };
    };
    check(
      themedAuth.client?.clientId === `${THEME_APP_ID}-app`,
      'the OIDC client came back with it',
      themedAuth.client?.clientId,
    );

    // The theme has to have been APPLIED, not merely tolerated. The gateway
    // reads it back out of the client attributes it was supposed to be
    // written to.
    const themeReadBack = await api(
      'GET',
      `${HOST('auth-gw.saas-stack')}/api/v1/${THEME_APP_ID}/theme`,
    );
    const themeData = (themeReadBack.body.data ?? themeReadBack.body) as Record<string, unknown>;
    check(
      themeReadBack.status === 200 && themeData?.primaryColor === '#4F46E5',
      'the theme was really applied to the client, not silently dropped',
      themeReadBack.body,
    );
    check(
      themeData?.supportEmail === 'support@example.com',
      'and the whole block landed, not just the first field',
      themeData?.supportEmail,
    );

    // Convergence still applies a theme, which is the path that always worked
    // and must keep working.
    const themedSecond = await api('POST', `${PLATFORM_URL}/api/v1/apps`, {
      ...themeDecl,
      theme: { ...themeDecl.theme, primaryColor: '#DC2626' },
    });
    check(
      themedSecond.status === 200 || themedSecond.status === 201,
      'a converging registration with a theme still succeeds',
      themedSecond.status,
    );
    const themeAfter = await api(
      'GET',
      `${HOST('auth-gw.saas-stack')}/api/v1/${THEME_APP_ID}/theme`,
    );
    const themeAfterData = (themeAfter.body.data ?? themeAfter.body) as Record<string, unknown>;
    check(
      themeAfterData?.primaryColor === '#DC2626',
      'and a re-declared colour converges onto the existing client',
      themeAfterData?.primaryColor,
    );

    // The second half of the same failure: platform-api used to stringify
    // auth-gateway's error envelope into `[object Object]`, so the 404 above
    // named nothing at all. auth-gateway nests (`{error:{code,message}}`) and
    // paygate is flat (`{error:"CODE",message}`); reading `data.message ||
    // data.error` produced the literal object for the nested shape.
    const nonsense = await api('POST', `${PLATFORM_URL}/api/v1/apps`, {
      app_id: `${THEME_APP_ID}-nope`,
      display_name: 'x',
      auth: { redirectUris: ['not-a-url'] },
    });
    const nonsenseMessage = String(nonsense.body.message ?? '');
    check(
      !nonsenseMessage.includes('[object Object]'),
      'a rejected registration never reports "[object Object]"',
      nonsenseMessage,
    );
    check(
      nonsenseMessage.length > 0 && nonsense.status >= 400,
      'and it says something a human can act on',
      nonsenseMessage,
    );

  } finally {
    if (!process.env.KEEP_LIFECYCLE_ARTIFACTS) {
      await cleanUp().catch(() => {});
    }
  }

  console.log(`\n${checks - failures.length}/${checks} checks passed.`);
  if (failures.length > 0) {
    console.log('\nFailed:');
    for (const f of failures) console.log(`  - ${f}`);
  }
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
