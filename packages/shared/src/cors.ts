import type { Logger } from './logger.js';

/** What the registered apps allow: their domains, and the origins they declared outright. */
export interface AppOriginAllowlist {
  /**
   * `apps.domain` values. A hostname allows itself and its subdomains; a
   * `host:port` allows exactly that host and port, which is what an app on a
   * laptop (`other-app.localtest.me:8095`) declares.
   */
  domains: string[];
  /** Exact origins (`auth.webOrigins`), scheme, host and port included. */
  origins: string[];
}

export interface OriginCheckerOptions {
  /** Comma-separated list of exact origins to always allow (e.g. the admin portal). */
  staticOrigins: string;
  /**
   * Optional loader returning what the registered apps allow. Results should
   * be cheap to call — pair with `cacheSeconds`.
   */
  loadAppOrigins?: () => Promise<AppOriginAllowlist>;
  /** How long to reuse a loaded allowlist (default 300s). */
  cacheSeconds?: number;
  logger?: Logger;
}

export type OriginCallback = (err: Error | null, allow: boolean) => void;

/**
 * A registrable hostname, optionally with a port: at least two labels, so
 * `com` or `localhost` cannot allow-list the internet or the machine with
 * credentials (audit F-21). What `apps.domain` is validated against.
 */
export const APP_DOMAIN_PATTERN = /^(?!-)[a-z0-9-]{1,63}(?:\.(?!-)[a-z0-9-]{1,63})+(?::\d{1,5})?$/i;

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Does an origin's host match a declared domain?
 *
 * A domain with a port matches that host and port exactly. A bare domain
 * matches the hostname or any subdomain of it, whatever the port — the port
 * belongs to the deployment, not to the app's identity.
 */
export function originMatchesDomain(origin: URL, domain: string): boolean {
  const declared = domain.trim().toLowerCase();
  if (!declared) return false;
  if (declared.includes(':')) return origin.host.toLowerCase() === declared;
  const hostname = origin.hostname.toLowerCase();
  return hostname === declared || hostname.endsWith(`.${declared}`);
}

/**
 * Builds an @fastify/cors `origin` function that only reflects allowlisted
 * origins — the static allowlist, the registered apps' domains and the web
 * origins they declared — instead of `origin:true`. Requests without an
 * Origin header (server-to-server, same-origin) get no CORS headers, which is
 * correct: they don't need them.
 */
export function createOriginChecker(options: OriginCheckerOptions) {
  const { loadAppOrigins, logger } = options;
  const cacheMs = (options.cacheSeconds ?? 300) * 1000;

  const staticOrigins = new Set(
    options.staticOrigins
      .split(',')
      .map(normalizeOrigin)
      .filter(Boolean),
  );

  let cached: AppOriginAllowlist = { domains: [], origins: [] };
  let cachedAt = 0;

  async function allowlist(): Promise<AppOriginAllowlist> {
    if (!loadAppOrigins) return cached;
    const now = Date.now();
    if (now - cachedAt > cacheMs) {
      try {
        const loaded = await loadAppOrigins();
        cached = {
          domains: loaded.domains.filter(Boolean),
          origins: loaded.origins.map(normalizeOrigin).filter(Boolean),
        };
        cachedAt = now;
      } catch (err) {
        // Keep serving the last known list; an empty cache just means deny.
        logger?.warn({ err }, 'Failed to refresh the CORS app allowlist');
      }
    }
    return cached;
  }

  async function isAllowed(origin: string): Promise<boolean> {
    const normalized = normalizeOrigin(origin);
    if (staticOrigins.has(normalized)) return true;

    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      return false;
    }

    const apps = await allowlist();
    if (apps.origins.includes(normalized)) return true;
    return apps.domains.some((d) => originMatchesDomain(url, d));
  }

  return function checkOrigin(origin: string | undefined, cb: OriginCallback): void {
    if (!origin) {
      cb(null, false);
      return;
    }
    isAllowed(origin)
      .then((ok) => cb(null, ok))
      .catch((err) => cb(err as Error, false));
  };
}

/**
 * The web origins an app declared, read out of its stored config. Tolerant
 * of junk: the column is free-form JSON and an app that declared none simply
 * contributes nothing.
 */
export function appWebOriginsFromConfig(config: unknown): string[] {
  if (!config || typeof config !== 'object') return [];
  const auth = (config as { auth?: unknown }).auth;
  if (!auth || typeof auth !== 'object') return [];
  const origins = (auth as { webOrigins?: unknown }).webOrigins;
  if (!Array.isArray(origins)) return [];
  return origins.filter((o): o is string => typeof o === 'string' && /^https?:\/\//i.test(o));
}
