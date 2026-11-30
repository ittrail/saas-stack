/**
 * End-to-end proof of which logo the Keycloak login page shows.
 *
 *   npm run test:branding
 *
 * The login theme ships a neutral mark. BRAND_LOGO_URL (admin portal, served to the page
 * through /platform-info) replaces it with the operator's own, and an app's own logoUrl
 * (its theme on the auth gateway) wins on the login page branded for that app. Both
 * arrive by fetch after the page has loaded, in either order, so this drives a real
 * browser and reads what the page ends up with:
 *
 *   1. On the plain login page (the portal's own sign-in), the header's computed
 *      --brand-logo-url names the theme's logo.svg when /platform-info says
 *      brandLogoUrl: '', and that value otherwise.
 *   2. On the login page of an app with a logoUrl, it names the app's logo, on each of
 *      five loads: the operator's logo must never overwrite it, whichever answer is
 *      first.
 *
 * Run it once with BRAND_LOGO_URL unset and once with it set (in
 * docker_compose_pkg_dev/.env, then recreate admin-portal).
 *
 * Needs: the dev stack up (`docker_compose_pkg_dev` with the
 * `docker-compose.local-http.yml` overlay) and `npx playwright install chromium` once.
 * It leaves the stack as it found it: the app's theme is restored to what it was.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

const PORTAL_URL = process.env.PORTAL_URL ?? `http://auth.${BASE_DOMAIN}:${PORT}`;
const AUTH_GATEWAY_URL = process.env.AUTH_GATEWAY_URL ?? HOST('auth-gw.saas-stack');
const APP_ID = process.env.BRANDING_APP_ID ?? 'test-app';
const APP_URL = process.env.BRANDING_APP_URL ?? HOST(`${APP_ID}.saas-stack`);
const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');
const HEADLESS = process.env.HEADED !== '1';
const RELOADS = 5;

/** An app logo no stock page has, so a match can only come from the app's theme. */
const APP_LOGO = 'https://example.test/branding-e2e-app-logo.svg';

const failures: string[] = [];

function check(ok: boolean, what: string, detail?: unknown): void {
  if (ok) {
    console.log(`  ok   ${what}`);
  } else {
    console.log(`  FAIL ${what}${detail === undefined ? '' : ` — ${String(JSON.stringify(detail)).slice(0, 300)}`}`);
    failures.push(what);
  }
}

async function admin(method: string, url: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${ADMIN_KEY}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  return { status: res.status, body: raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {} };
}

/**
 * The header's --brand-logo-url once the page has settled: the login form is there and
 * no request has been in flight for a moment, so both branding answers have been applied.
 */
async function headerLogo(page: Page, url: string): Promise<string> {
  await page.goto(url, { waitUntil: 'networkidle', timeout: 60_000 });
  await page.waitForSelector('#kc-header-wrapper', { timeout: 30_000 });
  await page.waitForTimeout(300);
  return page.$eval('#kc-header-wrapper', (el) => getComputedStyle(el).getPropertyValue('--brand-logo-url').trim());
}

async function main(): Promise<void> {
  const info = await fetch(`${PORTAL_URL}/platform-info`).then((r) => r.json() as Promise<Record<string, unknown>>);
  const platformLogo = typeof info.brandLogoUrl === 'string' ? info.brandLogoUrl : undefined;
  if (platformLogo === undefined) throw new Error('/platform-info has no brandLogoUrl: is the portal on this release?');
  console.log(`Login-page logo, end to end — BRAND_LOGO_URL ${platformLogo ? 'set' : 'unset'}, app=${APP_ID}`);

  const themeBefore = ((await admin('GET', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/theme`)).body.data ?? {}) as Record<string, unknown>;
  let browser: Browser | undefined;
  try {
    const themed = await admin('PUT', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/theme`, { ...themeBefore, logoUrl: APP_LOGO });
    if (themed.status !== 200) throw new Error(`could not set the app theme: ${themed.status} ${JSON.stringify(themed.body).slice(0, 300)}`);

    browser = await chromium.launch({ headless: HEADLESS });
    const page = await browser.newPage();

    console.log('1. The plain login page');
    const plain = await headerLogo(page, `${PORTAL_URL}/auth/login`);
    if (platformLogo) {
      check(plain.includes(platformLogo), 'the header shows BRAND_LOGO_URL', plain);
    } else {
      check(plain.includes('logo.svg'), "the header shows the theme's neutral logo.svg", plain);
    }

    console.log(`2. The login page branded by ${APP_ID}, ${RELOADS} loads`);
    for (let i = 1; i <= RELOADS; i += 1) {
      const branded = await headerLogo(page, `${APP_URL}/auth/login`);
      check(branded.includes(APP_LOGO), `load ${i}: the header shows the app's logo`, branded);
    }
  } finally {
    await browser?.close();
    const restored = await admin('PUT', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/theme`, themeBefore);
    console.log(restored.status === 200 ? '  Restored the app theme' : `  COULD NOT restore the app theme (${restored.status})`);
  }

  if (failures.length > 0) {
    console.log(`\n${failures.length} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll checks passed.');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
