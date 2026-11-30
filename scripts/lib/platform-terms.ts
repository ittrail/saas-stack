/**
 * The platform terms step, for the e2e suites.
 *
 * Every user of this stack accepts the operator's PLATFORM terms once, ever, and
 * the terms of each app they sign into once per app. That is collected by the
 * STACK'S OWN consent gate — a page the auth-gateway serves inside the
 * sign-in, recording a versioned row in `platform_db` — and no longer by
 * Keycloak's `TERMS_AND_CONDITIONS` required action, which is now disabled on
 * the realm. See `docs/authentication.md` and `npm run test:consent`.
 *
 * Two consequences for the suites, and this module is both of them:
 *
 *   1. A BROWSER SIGN-IN stops on the gate between the password and wherever
 *      it was going. `acceptTermsIfShown` is what a suite calls after
 *      submitting the login form — it ticks every document and accepts, which
 *      is exactly what a person does. Pass `{ required: true }` and it fails
 *      loudly when the step is missing, which is how a suite proves the step
 *      is still there.
 *
 *   2. A DIRECT GRANT is no longer refused. Keycloak used to answer
 *      `invalid_grant: Account is not fully set up` for a user with a pending
 *      required action, so every suite that wanted a token had to walk a whole
 *      browser sign-in first. With the required action retired that is over: a
 *      password grant is a password grant. `acceptPlatformTerms` remains,
 *      because a token minted for a user who never met the gate is a token for
 *      a user who never accepted anything, and a suite that skipped the step
 *      would be asserting against a state no browser can produce. It walks the
 *      GATEWAY'S authorization endpoint — the front door, where the gate is —
 *      rather than Keycloak's, which is precisely the difference between
 *      meeting the gate and going round it.
 *
 * Both leave the evidence a person leaves: rows in `consent_records` naming
 * the scope, the version and the decision.
 */

import type { Page } from 'playwright';

/** The accept button on the stack's consent gate. */
export const TERMS_ACCEPT_SELECTOR = '#consent-accept';

/**
 * Keycloak's own accept button.
 *
 * Still handled, and deliberately: an operator who turns CONSENT_GATE_ENABLED
 * off falls back to the realm's required action, and a helper that only knew
 * about the gate would make every suite unrunnable on that stack.
 */
const KEYCLOAK_ACCEPT_SELECTOR = '#kc-accept';

/**
 * Accept the terms if the browser is sitting on a terms step.
 *
 * Returns whether the step was there. Call it straight after submitting the
 * login form and BEFORE waiting for wherever the sign-in was headed — the step
 * is served in place of that destination, so a `waitForURL` on the destination
 * times out rather than failing usefully.
 */
export async function acceptTermsIfShown(
  page: Page,
  options: { required?: boolean; timeoutMs?: number } = {},
): Promise<boolean> {
  const timeout = options.timeoutMs ?? 15_000;
  const gate = page.locator(TERMS_ACCEPT_SELECTOR);
  const keycloak = page.locator(KEYCLOAK_ACCEPT_SELECTOR);

  const which = await Promise.race([
    gate.waitFor({ state: 'visible', timeout }).then(() => 'gate' as const).catch(() => null),
    keycloak.waitFor({ state: 'visible', timeout }).then(() => 'keycloak' as const).catch(() => null),
  ]);

  if (which === null) {
    if (options.required) {
      throw new Error(
        `no terms step appeared at ${page.url()} — the stack consent gate is not configured ` +
          '(PLATFORM_TERMS_URL / PLATFORM_TERMS_VERSION on the auth-gateway) and the realm has no ' +
          'required action either',
      );
    }
    return false;
  }

  if (which === 'gate') {
    // Every document has to be ticked; the server counts them and refuses an
    // accept that does not cover all of them.
    const boxes = page.locator('[data-doc]');
    const count = await boxes.count();
    for (let i = 0; i < count; i += 1) await boxes.nth(i).check();
    await gate.click();
  } else {
    await keycloak.click();
  }

  await page.waitForLoadState('domcontentloaded');
  return true;
}

// ── The same thing without a browser ───────────────────────────────────────

/** Cookies, for one sign-in. Keycloak's flow does not work without them. */
class Jar {
  private readonly cookies = new Map<string, string>();

  absorb(res: Response): void {
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value === '' || /expires=Thu, 01 Jan 1970/i.test(raw)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#x3D;/g, '=')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** The `action` of the first form on the page whose markup carries `marker`. */
function formAction(html: string, marker: string): string | null {
  for (const m of html.matchAll(/<form\b[^>]*>/gi)) {
    const at = m.index ?? 0;
    const tag = m[0];
    if (!tag.includes(marker) && !html.slice(at, at + 4000).includes(marker)) continue;
    const action = /action="([^"]+)"/i.exec(tag);
    if (action) return decodeEntities(action[1]);
  }
  return null;
}

export interface AcceptTermsRequest {
  /** Browser-facing Keycloak base, e.g. http://auth.saas.localtest.me:8080 */
  keycloakUrl: string;
  realm: string;
  /** A client of the realm; only its redirect URI is used. */
  clientId: string;
  redirectUri: string;
  username: string;
  password: string;
  /**
   * The auth-gateway's public base, e.g.
   * http://auth-gw.saas-stack.saas.localtest.me:8080.
   *
   * With it (and `appId`) the sign-in starts at the GATEWAY'S authorization
   * endpoint, which is where the consent gate lives. Without it the sign-in
   * starts at Keycloak's, which is exactly the bypass documented in
   * docs/authentication.md — so a caller that omits these is testing the
   * ungated path, and should mean to.
   */
  gatewayUrl?: string;
  appId?: string;
}

export type AcceptTermsOutcome = 'accepted' | 'not-required';

/**
 * Sign the user in over HTTP the way a browser does, accept the terms, and
 * throw the session away.
 *
 * The authorization code that comes back is deliberately never redeemed — the
 * point is only to leave the consent records a real sign-in leaves, so a
 * caller's direct grant stands in for a token a real user could hold. Anything
 * unexpected throws with the page it got stuck on, because a silent failure
 * here surfaces much later as an unexplained authorization error.
 */
export async function acceptPlatformTerms(req: AcceptTermsRequest): Promise<AcceptTermsOutcome> {
  const jar = new Jar();
  const go = async (url: string, init?: RequestInit): Promise<Response> => {
    const res = await fetch(url, {
      ...init,
      redirect: 'manual',
      headers: {
        ...(init?.headers ?? {}),
        Cookie: jar.header(),
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    jar.absorb(res);
    return res;
  };

  const query =
    `?client_id=${encodeURIComponent(req.clientId)}` +
    '&response_type=code&scope=openid' +
    `&redirect_uri=${encodeURIComponent(req.redirectUri)}` +
    '&state=terms&nonce=terms';

  const authUrl =
    req.gatewayUrl && req.appId
      ? `${req.gatewayUrl.replace(/\/+$/, '')}/api/v1/${req.appId}/protocol/openid-connect/auth${query}`
      : `${req.keycloakUrl}/realms/${req.realm}/protocol/openid-connect/auth${query}`;

  let res = await go(authUrl);
  let html: string;
  let outcome: AcceptTermsOutcome = 'not-required';

  // The gate is several redirects deep: the gateway probes Keycloak, sends the
  // browser to a login form, probes again, then renders. Follow all of it, and
  // stop the moment anything points at the app.
  for (let hop = 0; hop < 24; hop += 1) {
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location') ?? '';
      if (location === '' || location.startsWith(req.redirectUri)) return outcome;
      res = await go(new URL(location, authUrl).toString());
      continue;
    }

    html = await res.text();

    const loginAction = formAction(html, 'kc-form-login');
    if (loginAction) {
      res = await go(loginAction, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: req.username, password: req.password }).toString(),
      });
      continue;
    }

    // The stack's gate. Tick every document it asked about, because the server
    // counts them.
    const gateAction = formAction(html, 'consent-form');
    if (gateAction) {
      const body = new URLSearchParams();
      const flow = /name="flow" value="([^"]+)"/.exec(html);
      if (!flow) throw new Error('the consent gate rendered without a flow id');
      body.set('flow', decodeEntities(flow[1]));
      // The gate binds an acceptance to the page that showed it: the token
      // it carries has to come back, or the answer is 400
      // expired_or_invalid_flow.
      const csrf = /name="csrf" value="([^"]+)"/.exec(html);
      if (csrf) body.set('csrf', decodeEntities(csrf[1]));
      for (const m of html.matchAll(/name="accept" value="([^"]+)"/g)) {
        body.append('accept', decodeEntities(m[1]));
      }
      body.set('decision', 'accept');
      outcome = 'accepted';
      res = await go(gateAction, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      continue;
    }

    // Keycloak's own terms page, for a stack running with the gate switched off.
    const kcTermsAction = formAction(html, 'kc-accept');
    if (kcTermsAction) {
      outcome = 'accepted';
      res = await go(kcTermsAction, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ accept: 'Accept' }).toString(),
      });
      continue;
    }

    const title = /<title>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? '(no title)';
    // A page nobody recognises is usually an error body; say what it was.
    const snippet = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new Error(
      `stopped on an unexpected page (${res.status} at ${res.url}) while accepting the terms for ${req.username}: ${title} — ${snippet}`,
    );
  }
  throw new Error('too many redirects while accepting the terms');
}
