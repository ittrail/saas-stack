import { createHmac, timingSafeEqual } from 'node:crypto';
import type { LoginTransaction, TransactionStore } from './types.js';

/** How many logins one browser session may have in flight at once. */
const MAX_IN_FLIGHT = 5;
/** How long an abandoned login is kept. */
const IN_FLIGHT_TTL_MS = 10 * 60 * 1000;
const isFresh = (tx: LoginTransaction): boolean => Date.now() - tx.createdAt <= IN_FLIGHT_TTL_MS;

/**
 * Keep the login transactions on an object the app already has — in practice
 * `req.session`.
 *
 * This is why the package depends on no session library: an express-session
 * app passes `objectStore(req.session)`, a Fastify app passes its own session
 * object, and an app with neither passes {@link cookieStore}.
 *
 * Several logins can be in flight per session, keyed by `state`: a person who
 * starts signing in from two tabs, or whose verification mail continues the
 * login in a second tab, has two callbacks coming. With one slot the second
 * login overwrote the first, and whichever callback came back second ended on
 * "Invalid auth callback" (2026-10-25). The newest {@link MAX_IN_FLIGHT} are
 * kept, each for ten minutes. `take` is one-shot per `state`, and a callback
 * carrying someone else's `state` finds nothing.
 */
export function objectStore(container: Record<string, unknown>, key = 'oidcTx'): TransactionStore {
  const read = (): Record<string, LoginTransaction> => {
    const raw = container[key] as Record<string, LoginTransaction> | LoginTransaction | undefined;
    if (!raw || typeof raw !== 'object') return {};
    // A session written before there could be several holds one transaction.
    if (typeof (raw as LoginTransaction).state === 'string') {
      const single = raw as LoginTransaction;
      return { [single.state]: single };
    }
    return { ...(raw as Record<string, LoginTransaction>) };
  };
  const write = (entries: Record<string, LoginTransaction>): void => {
    if (Object.keys(entries).length) container[key] = entries;
    else delete container[key];
  };

  return {
    put(state, tx) {
      const kept = Object.values(read())
        .filter((t) => isFresh(t) && t.state !== state)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, MAX_IN_FLIGHT - 1);
      write(Object.fromEntries([[state, tx], ...kept.map((t) => [t.state, t] as const)]));
    },
    take(state) {
      const entries = read();
      const tx = entries[state];
      // One-shot: gone the moment it is asked for, so a replayed callback
      // finds an empty slot.
      delete entries[state];
      write(entries);
      if (!tx || tx.state !== state || !isFresh(tx)) return undefined;
      return tx;
    },
  };
}

/** How many logins one browser may have in flight in cookies; each request carries them all. */
const MAX_IN_COOKIES = 3;
/** The longest login cookie. Three of them stay well below what a server takes as headers. */
const MAX_COOKIE_LENGTH = 2048;
/** What {@link OidcClient} mints as `state`. Anything else never gets near a header. */
const STATE = /^[A-Za-z0-9_-]{43}$/;

export interface CookieStoreOptions {
  /**
   * At least 32 random characters, the same on every replica and across
   * restarts. The app's session secret will do: the key is derived from it for
   * this purpose alone.
   */
  secret: string;
  /** The request's `Cookie` header, `req.headers.cookie`. */
  cookies: string | null | undefined;
  /** Add one `Set-Cookie` header to the response, e.g. `(c) => res.append('Set-Cookie', c)`. */
  setCookie: (header: string) => void;
  /**
   * `false` only where the app is reached over plain http in development: a
   * browser drops a `Secure` cookie there. Default `true`.
   */
  secure?: boolean;
}

/**
 * Keep a login in the browser that began it, for an app with no session.
 *
 * One cookie per login, signed, `HttpOnly`, `Secure`, `SameSite=Lax`, gone
 * after the callback or after ten minutes, and with the `__Host-` prefix, so
 * that no other host of the domain can set one. A callback that is opened in
 * another browser finds nothing.
 *
 * Make one for each request, at the login and at the callback, before the
 * response is sent:
 *
 *     const logins = (req, res) => cookieStore({
 *       secret: process.env.SESSION_SECRET,
 *       cookies: req.headers.cookie,
 *       setCookie: (cookie) => res.append('Set-Cookie', cookie),
 *     });
 *
 * The cookie is signed, not encrypted: it holds nothing the browser's owner
 * may not see. A person who keeps a copy of the cookie can send it again; the
 * realm takes each code once.
 */
export function cookieStore({ secret, cookies, setCookie, secure = true }: CookieStoreOptions): TransactionStore {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new TypeError('cookieStore: `secret` must be at least 32 characters');
  }
  const key = createHmac('sha256', secret).update('saas-stack login cookie').digest();
  const prefix = `${secure ? '__Host-' : ''}oidc_login_`;
  const nameFor = (state: string): string => prefix + state.slice(0, 22);
  const sign = (payload: string): Buffer => createHmac('sha256', key).update(payload).digest();

  const jar = new Map<string, string>();
  for (const pair of (cookies ?? '').split(';')) {
    const at = pair.indexOf('=');
    const name = pair.slice(0, at).trim();
    if (at > 0 && name.startsWith(prefix)) jar.set(name, pair.slice(at + 1).trim());
  }

  const seal = (tx: LoginTransaction): string => {
    const payload = Buffer.from(JSON.stringify(tx)).toString('base64url');
    return `${payload}.${sign(payload).toString('base64url')}`;
  };
  const open = (cookie: string | undefined): LoginTransaction | undefined => {
    const [payload, mac, ...rest] = (cookie ?? '').split('.');
    if (!payload || !mac || rest.length) return undefined;
    const given = Buffer.from(mac, 'base64url');
    const own = sign(payload);
    if (given.length !== own.length || !timingSafeEqual(given, own)) return undefined;
    const tx = JSON.parse(Buffer.from(payload, 'base64url').toString()) as LoginTransaction;
    return isFresh(tx) ? tx : undefined;
  };
  const write = (name: string, value: string, maxAge: number): void => {
    if (maxAge > 0) jar.set(name, value);
    else jar.delete(name);
    setCookie(`${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
  };

  return {
    put(state, tx) {
      if (!STATE.test(state)) throw new TypeError('cookieStore: not a `state` of this package');
      const name = nameFor(state);
      const others = [...jar]
        .map(([other, cookie]) => ({ other, tx: open(cookie) }))
        .filter((entry) => entry.tx && entry.other !== name)
        .sort((a, b) => b.tx!.createdAt - a.tx!.createdAt);
      for (const { other } of others.slice(MAX_IN_COOKIES - 1)) write(other, '', 0);

      let cookie = seal(tx);
      // The person signs in all the same, and lands on the start page.
      if (cookie.length > MAX_COOKIE_LENGTH) cookie = seal({ ...tx, returnTo: undefined });
      write(name, cookie, Math.max(1, Math.ceil((tx.createdAt + IN_FLIGHT_TTL_MS - Date.now()) / 1000)));
    },
    take(state) {
      if (!STATE.test(state)) return undefined;
      const name = nameFor(state);
      const tx = open(jar.get(name));
      if (!tx || tx.state !== state) return undefined;
      write(name, '', 0);
      return tx;
    },
  };
}

/**
 * Logins in this process's memory, for tests and for an app of one instance: a
 * login started on one replica cannot be completed on another.
 *
 * It is no {@link TransactionStore} itself, because a login belongs to the
 * browser that began it: {@link forBrowser} gives the store of one browser. An
 * app with no session at all uses {@link cookieStore} instead.
 */
export class MemoryTransactionStore {
  private readonly entries = new Map<string, LoginTransaction>();
  private readonly ttlMs: number;

  constructor(ttlMs = IN_FLIGHT_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  /**
   * The logins of one browser.
   *
   * @param browserId what tells this browser from every other one: the id of
   * its session, or a random value in a cookie of its own. Never something a
   * link can carry.
   */
  forBrowser(browserId: string): TransactionStore {
    if (typeof browserId !== 'string' || !browserId) {
      throw new TypeError('MemoryTransactionStore.forBrowser needs the id of the browser\'s session');
    }
    const keyFor = (state: string): string => JSON.stringify([browserId, state]);
    return {
      put: (state, tx) => {
        this.sweep();
        this.entries.set(keyFor(state), tx);
      },
      take: (state) => {
        const tx = this.entries.get(keyFor(state));
        this.entries.delete(keyFor(state));
        return tx && Date.now() - tx.createdAt <= this.ttlMs ? tx : undefined;
      },
    };
  }

  private sweep(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [key, tx] of this.entries) {
      if (tx.createdAt < cutoff) this.entries.delete(key);
    }
  }
}
