/**
 * The two stack-hosted surfaces an app links to instead of building.
 *
 * Neither is authentication, but both are the reason an app can stop at
 * authentication: once a user is signed in, "manage my account" and "manage my
 * plan" are links, not screens.
 */

/** Longer than any page's own address; the path travels in a session or a cookie. */
const MAX_RETURN_TO = 2048;

/**
 * Where to go after a sign-in: a path on the app's own origin, or `/`.
 *
 * A login is started by a link that anybody can write, so the path is read the
 * way a browser reads it: a browser takes `\` for `/`, drops tabs and line
 * breaks, and goes to another site for `//host`. An encoded slash at the start
 * is refused as well, because a proxy may decode it.
 *
 * {@link OidcClient.createAuthorizationRequest} applies this to `returnTo`. An
 * app that keeps the path somewhere else applies it itself.
 *
 * @param appOrigin an absolute address on this origin is taken for its path
 */
export function safeReturnTo(returnTo: unknown, appOrigin?: string): string {
  if (typeof returnTo !== 'string') return '/';
  const path = appOrigin && returnTo.startsWith(`${appOrigin}/`) ? returnTo.slice(appOrigin.length) : returnTo;
  return path.length <= MAX_RETURN_TO && /^\/(?!\/|%2f|%5c)[^\\\p{Cc}]*$/iu.test(path) ? path : '/';
}

export interface AccountUrlOptions {
  /**
   * The client id of the app sending the user. Keycloak's own convention: the
   * Account Console renders a "Back to <app>" link from it, and the stack's
   * `saas-stack` account theme reads it to brand the page for that app
   * (`GET /branding/<clientId>`).
   */
  referrer?: string;
  /**
   * Where "Back to <app>" goes. Keycloak DROPS this unless it matches one of
   * that client's registered redirect URIs — a silently missing back-link is
   * almost always a redirect URI that does not cover it.
   */
  referrerUri?: string;
  /** e.g. `de`. Left off, the console follows the user's own preference. */
  locale?: string;
}

/**
 * Keycloak's Account Console for a realm — password, sessions and devices,
 * second factors, linked identity providers, personal data, data export and
 * account deletion. No app builds any of it.
 *
 * @param issuer the realm issuer, `https://auth.<domain>/realms/<realm>`
 */
export function accountUrl(issuer: string, opts: AccountUrlOptions = {}): string {
  const base = `${issuer.replace(/\/$/, '')}/account/`;
  const params = new URLSearchParams();
  if (opts.referrer) params.set('referrer', opts.referrer);
  if (opts.referrerUri) params.set('referrer_uri', opts.referrerUri);
  if (opts.locale) params.set('kc_locale', opts.locale);
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

/**
 * The stack's hosted manage-my-plan page for one app: current plan, the plans
 * it could move to, the change, the cancel, invoices and credit balance.
 *
 * @param portalBaseUrl the stack portal's public origin, `https://auth.<domain>`
 */
export function planUrl(portalBaseUrl: string, appId: string, opts: { locale?: string } = {}): string {
  const base = `${portalBaseUrl.replace(/\/$/, '')}/apps/${encodeURIComponent(appId)}/plan`;
  return opts.locale ? `${base}?locale=${encodeURIComponent(opts.locale)}` : base;
}

/**
 * The stack's public cancellation page for one app (§ 312k BGB): no sign-in,
 * in English, German, French and Spanish. Put it in the app's footer as
 * "Verträge hier kündigen" / "Cancel contracts here" — German law asks for
 * exactly that label on a button or link that is always reachable.
 *
 * @param portalBaseUrl the stack portal's public origin, `https://auth.<domain>`
 * @param opts.lang `en`, `de`, `fr` or `es`; left off, the page negotiates.
 */
export function cancelUrl(portalBaseUrl: string, appId: string, opts: { lang?: string } = {}): string {
  const base = `${portalBaseUrl.replace(/\/$/, '')}/apps/${encodeURIComponent(appId)}/cancel`;
  return opts.lang ? `${base}?lang=${encodeURIComponent(opts.lang)}` : base;
}

/**
 * Straight to deleting the account (App Store rule 5.1.1(v): an app that lets
 * people sign up must let them start deleting the account from inside it).
 *
 * It is the stack's own deletion page, not Keycloak's `delete_account`
 * action: the stack's deletion is the cross-app erasure — every app the
 * person uses is asked to delete first, billing records are erased, then the
 * identity — where Keycloak's would delete the sign-in alone and leave the
 * data behind. A signed-out visitor signs in first and lands back on it.
 *
 * @param portalBaseUrl the stack portal's public origin, `https://auth.<domain>`
 * @param opts.appId the app sending the person, which the page names and returns to
 */
export function deleteAccountUrl(portalBaseUrl: string, opts: { appId?: string; lang?: string } = {}): string {
  const base = `${portalBaseUrl.replace(/\/$/, '')}/account/delete`;
  const params = new URLSearchParams();
  if (opts.appId) params.set('app', opts.appId);
  if (opts.lang) params.set('lang', opts.lang);
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}
