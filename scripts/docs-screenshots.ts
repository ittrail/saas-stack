import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';

import { acceptTermsIfShown } from './lib/platform-terms.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = resolve(ROOT, 'docs/assets/screenshots');
const WRITE_IMAGES = process.env.DOCS_SCREENSHOTS !== '0';
const APP_ID = 'docs-demo';
const EMAIL = 'demo.user@example.test';
const PASSWORD = `${randomBytes(18).toString('base64url')}aA1!`;

type Json = Record<string, unknown>;

function envFileDefaults(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const raw = readFileSync(resolve(ROOT, 'docker_compose_pkg_dev/.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (match) out[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    // Every value may come from the process environment instead.
  }
  return out;
}

const FILE_ENV = envFileDefaults();
const fixture = { appCreated: false, userId: '' };

function setting(name: string, fallback?: string): string {
  const value = process.env[name] ?? FILE_ENV[name] ?? fallback;
  if (!value) throw new Error(`${name} must be set in the environment or the development .env`);
  return value;
}

const environment = setting('ENVIRONMENT', 'sandbox').toLowerCase();
if (!['sandbox', 'development', 'test'].includes(environment)) {
  throw new Error(`Refusing documentation fixtures on ENVIRONMENT=${environment}; use a disposable development stack`);
}

const BASE_DOMAIN = setting('BASE_DOMAIN', 'saas.localtest.me');
const PORT = process.env.STACK_PORT ?? '8080';
const HOST = (sub: string) => `http://${sub}.${BASE_DOMAIN}:${PORT}`;
const PORTAL_URL = process.env.PORTAL_URL ?? `http://auth.${BASE_DOMAIN}:${PORT}`;
const PAYGATE_URL = process.env.PAYGATE_URL ?? HOST('paygate.saas-stack');
const PLATFORM_URL = process.env.PLATFORM_URL ?? HOST('platform.saas-stack');
const AUTH_GATEWAY_URL = process.env.AUTH_GATEWAY_URL ?? HOST('auth-gw.saas-stack');
const ADMIN_KEY = setting('PLATFORM_ADMIN_KEY');

async function api(method: string, url: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${ADMIN_KEY}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let parsed: Json;
  try {
    parsed = text ? JSON.parse(text) as Json : {};
  } catch {
    parsed = {};
  }
  return { status: response.status, body: parsed };
}

function requireStatus(result: { status: number; body: Json }, expected: number[], what: string): void {
  if (expected.includes(result.status)) return;
  const nested = result.body.error as { code?: string; message?: string; details?: unknown } | undefined;
  const code = nested?.code ?? (typeof result.body.error === 'string' ? result.body.error : undefined);
  const message = nested?.message ?? result.body.message;
  const details = nested?.details ?? result.body.details;
  throw new Error(`${what} returned HTTP ${result.status}${code ? ` (${code})` : ''}${message ? `: ${message}` : ''}${details ? ` — ${JSON.stringify(details).slice(0, 1200)}` : ''}`);
}

async function prepareFixtures(): Promise<string> {
  const existing = await api('GET', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`);
  if (existing.status !== 404) {
    throw new Error(`${APP_ID} already exists or cannot be checked (HTTP ${existing.status}); refusing to touch an existing app`);
  }

  const registration = await api('POST', `${PLATFORM_URL}/api/v1/apps`, {
    app_id: APP_ID,
    display_name: 'Demo Workspace',
    domain: 'docs-demo.example.test',
    theme: {
      primaryColor: '#7C3AED',
      secondaryColor: '#C4B5FD',
      backgroundColor: '#111827',
      logoUrl: 'https://docs-demo.example.test/assets/demo-logo.svg',
      faviconUrl: 'https://docs-demo.example.test/assets/demo-logo.svg',
      displayName: 'Demo Workspace',
      supportEmail: 'demo@example.test',
    },
    auth: {
      redirectUris: ['http://docs-demo.localtest.me:8080/auth/callback'],
      webOrigins: ['http://docs-demo.localtest.me:8080'],
      postLogoutRedirectUris: ['https://docs-demo.example.test/signed-out'],
    },
    terms: {
      version: '1.0',
      url: 'https://example.com/demo-app/terms',
      title: { en: 'Demo Terms of Service', de: 'Demo-Nutzungsbedingungen' },
    },
    billing: {
      tierAfterRegistration: 'starter',
      creditTypes: [
        { id: 'demo-credits', displayName: { en: 'Demo credits', de: 'Demo-Guthaben' } },
      ],
      tiers: [
        {
          key: 'starter',
          displayName: { en: 'Starter', de: 'Starter' },
          credits: [{ id: 'demo-credits', addOnSubscription: 25 }],
          features: [{ en: 'One demo project', de: 'Ein Demo-Projekt' }, { en: '25 demo credits', de: '25 Demo-Guthaben' }],
        },
        {
          key: 'pro',
          displayName: { en: 'Professional', de: 'Professional' },
          credits: [{ id: 'demo-credits', addOnSubscription: 250 }],
          features: [{ en: 'Five demo projects', de: 'Fünf Demo-Projekte' }, { en: '250 demo credits', de: '250 Demo-Guthaben' }],
          featured: true,
        },
        {
          key: 'team',
          displayName: { en: 'Team', de: 'Team' },
          credits: [{ id: 'demo-credits', addOnSubscription: 1000 }],
          features: [{ en: 'Unlimited demo projects', de: 'Unbegrenzte Demo-Projekte' }, { en: 'Shared demo workspace', de: 'Gemeinsamer Demo-Arbeitsbereich' }],
        },
      ],
    },
  });
  requireStatus(registration, [200, 201], 'Demo app registration');
  fixture.appCreated = true;

  const hub = await api('PATCH', `${PLATFORM_URL}/api/v1/apps/${APP_ID}`, {
    config: { showInHub: true, documentationScreenshotFixture: true },
  });
  requireStatus(hub, [200], 'Demo hub visibility');

  const created = await api('POST', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users`, {
    email: EMAIL,
    firstName: 'Demo',
    lastName: 'User',
    emailVerified: true,
  });
  requireStatus(created, [200, 201], 'Demo user creation');
  const userId = String((created.body.data as Json | undefined)?.userId ?? '');
  assert.match(userId, /^[0-9a-f-]{36}$/i);
  fixture.userId = userId;

  const password = await api('PUT', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users/${userId}/set-password`, {
    password: PASSWORD,
    temporary: false,
  });
  requireStatus(password, [200], 'Demo password setup');

  const grant = await api('POST', `${PAYGATE_URL}/api/v1/${APP_ID}/users/${userId}/subscription/change`, {
    tier: 'pro',
    billing_cycle: 'monthly',
    proration: 'none',
    effective: 'immediately',
  });
  requireStatus(grant, [200], 'Synthetic demo-plan grant');

  const credits = await api('POST', `${PAYGATE_URL}/api/v1/${APP_ID}/users/${userId}/credits/gift`, {
    credit_type_id: 'demo-credits',
    amount: 250,
    description: 'Documentation demo credits',
    reason: 'Synthetic screenshot fixture',
    gifted_by: 'Documentation fixture',
  });
  requireStatus(credits, [200, 201], 'Synthetic demo-credit grant');
  return userId;
}

async function genericChrome(page: Page, title: string): Promise<void> {
  await page.evaluate((pageTitle) => {
    document.title = pageTitle;
    const navBrand = document.querySelector('.nav-brand');
    if (navBrand) navBrand.textContent = 'SaaS Stack';
    const heroTitle = document.querySelector('.hero h1');
    if (heroTitle) heroTitle.textContent = 'Welcome, Demo';
    const heroText = document.querySelector('.hero p');
    if (heroText) heroText.textContent = 'Your hub for SaaS Stack applications.';
    const powered = document.querySelector('#powered-by-text, .saas-stack-powered-by, .powered-by');
    if (powered) powered.textContent = 'Powered by SaaS Stack';
    const ecosystem = document.querySelector('.saas-stack-ecosystem-notice');
    if (ecosystem) ecosystem.textContent = 'Sign in to your SaaS Stack account. One account for all applications.';
    const firstFooterLine = document.querySelector('footer > div:first-child, .legal-footer > div:first-child');
    if (firstFooterLine) firstFooterLine.textContent = 'Powered by SaaS Stack · Example Operator';
  }, title);
}

function assertSyntheticPage(body: string): void {
  assert.doesNotMatch(body, /@gmail\.com|[A-Za-z]:\\Projects/i);
}

async function capture(page: Page, name: string, fullPage: boolean): Promise<void> {
  assertSyntheticPage(await page.locator('body').innerText());
  const image = await page.screenshot({ fullPage, animations: 'disabled' });
  if (WRITE_IMAGES) await writeFile(resolve(OUTPUT, `${name}.png`), image);
}

async function capturePair(page: Page, name: string): Promise<void> {
  await capture(page, `${name}-top`, false);
  await capture(page, name, true);
}

async function signInAndCapture(page: Page): Promise<void> {
  const callback = `http://docs-demo.localtest.me:${PORT}/auth/callback`;
  await page.route(/^https?:\/\/docs-demo\.example\.test(?::\d+)?\//, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/assets/demo-logo.svg') {
      return route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><circle cx="48" cy="48" r="44" fill="#7C3AED"/><path d="M28 24h19c17 0 27 9 27 24S64 72 47 72H28zm17 36c10 0 16-4 16-12s-6-12-16-12h-6v24z" fill="#fff"/></svg>',
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Demo sign-in complete</title><h1>Demo sign-in complete</h1>',
    });
  });
  page.on('requestfailed', (request) => {
    const url = new URL(request.url());
    if (url.hostname === 'docs-demo.example.test') {
      console.error(`Synthetic app request failed at ${url.origin}${url.pathname}: ${request.failure()?.errorText ?? 'unknown error'}`);
    }
  });

  const query = new URLSearchParams({
    client_id: `${APP_ID}-app`,
    response_type: 'code',
    scope: 'openid',
    redirect_uri: callback,
    state: 'documentation-demo',
    nonce: 'documentation-demo',
    ui_locales: 'en',
  });
  await page.goto(`${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/protocol/openid-connect/auth?${query}`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  await page.waitForSelector('#kc-form-login', { state: 'visible', timeout: 60_000 });
  await genericChrome(page, 'Sign in · Demo Workspace');
  assert.match(await page.locator('body').innerText(), /Demo Workspace/i);
  await capture(page, '01-sign-in-en-1280', true);
  console.log('Captured the synthetic sign-in page.');

  await page.fill('#username', EMAIL);
  await page.fill('#password', PASSWORD);
  await page.click('#kc-login');
  await acceptTermsIfShown(page, { required: true, timeoutMs: 30_000 });
  await page.waitForURL((url) => url.href.startsWith(callback), { timeout: 60_000, waitUntil: 'domcontentloaded' });
  console.log('Completed the synthetic app sign-in.');

  await page.goto(`${PORTAL_URL}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  const login = page.locator('#kc-form-login');
  if (await login.isVisible().catch(() => false)) {
    await page.fill('#username', EMAIL);
    await page.fill('#password', PASSWORD);
    await page.click('#kc-login');
  }
  const account = page.locator('.account-card').first();
  if (await account.isVisible().catch(() => false)) await account.click();
  await acceptTermsIfShown(page, { required: false, timeoutMs: 5_000 });
  await page.waitForURL((url) => url.href.startsWith(PORTAL_URL) && !url.pathname.startsWith('/realms'), {
    timeout: 60_000,
  });
  console.log('Established the synthetic portal session.');
}

async function main(): Promise<void> {
  let browser: Browser | undefined;
  let runError: unknown;
  try {
    await prepareFixtures();
    browser = await chromium.launch({ headless: process.env.HEADED !== '1' });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      deviceScaleFactor: 1,
      locale: 'en-US',
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
    });
    const page = await context.newPage();
    if (WRITE_IMAGES) await mkdir(OUTPUT, { recursive: true });

    await signInAndCapture(page);

    await page.goto(`${PORTAL_URL}/`, { waitUntil: 'networkidle', timeout: 60_000 });
    const manage = page.locator(`a[data-testid="manage-plan"][href="/apps/${APP_ID}/plan"]`);
    await manage.waitFor({ state: 'visible', timeout: 60_000 });
    await genericChrome(page, 'Your apps · SaaS Stack');
    assert.match(await page.locator('main').innerText(), /Demo Workspace/);
    assert.doesNotMatch(await page.locator('main').innerText(), /Demo User|demo\.user@example\.test/i);
    await capturePair(page, '02-app-hub-en-1280');

    await manage.click();
    await page.waitForURL((url) => url.pathname === `/apps/${APP_ID}/plan`, { timeout: 60_000 });
    await page.waitForSelector('saas-subscription [data-testid="current-tier"]', { state: 'visible', timeout: 60_000 });
    await page.locator('saas-pricing .pricing-card').first().waitFor({ state: 'visible', timeout: 60_000 });
    assert.equal(await page.locator('saas-pricing .pricing-card').count(), 3);
    console.log('Loaded the synthetic plan catalogue.');
    await page.waitForFunction(() => {
      const host = document.querySelector('saas-credits');
      return host?.shadowRoot?.textContent?.includes('demo-credits') && !host.shadowRoot.querySelector('.spinner-container');
    }, undefined, { timeout: 60_000 });
    assert.equal(await page.locator('saas-subscription [data-testid="current-tier"]').getAttribute('data-tier'), 'pro');
    await genericChrome(page, 'Your plan · Demo Workspace');
    await capturePair(page, '03-plan-en-1280');

    console.log(WRITE_IMAGES
      ? 'Captured five documentation screenshots with synthetic fixtures.'
      : 'Screenshot fixture and page checks passed; existing images were left unchanged.');
  } catch (error) {
    runError = error;
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    const cleanupErrors: string[] = [];
    if (fixture.userId) {
      const erased = await api('POST', `${PLATFORM_URL}/api/v1/apps/${APP_ID}/users/${fixture.userId}/delete`).catch(() => ({ status: 0, body: {} }));
      if (![200, 404].includes(erased.status)) {
        const deleted = await api('DELETE', `${AUTH_GATEWAY_URL}/api/v1/${APP_ID}/users/${fixture.userId}`).catch(() => ({ status: 0, body: {} }));
        if (![200, 204, 404].includes(deleted.status)) cleanupErrors.push(`demo user cleanup returned HTTP ${deleted.status}`);
      }
    }
    if (fixture.appCreated) {
      const removed = await api('DELETE', `${PLATFORM_URL}/api/v1/apps/${APP_ID}?hard=true&purge_licensing=true`).catch(() => ({ status: 0, body: {} }));
      if (![204, 404].includes(removed.status)) cleanupErrors.push(`demo app cleanup returned HTTP ${removed.status}`);
    }
    if (cleanupErrors.length > 0) {
      console.error(cleanupErrors.join('; '));
      if (!runError) runError = new Error('Documentation fixture cleanup was incomplete');
    }
  }
  if (runError) throw runError;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
