import type { LoginTransaction, TransactionStore } from './types.js';

/** How many logins one browser session may have in flight at once. */
const MAX_IN_FLIGHT = 5;
/** How long an abandoned login is kept. */
const IN_FLIGHT_TTL_MS = 10 * 60 * 1000;

/**
 * Keep the login transactions on an object the app already has — in practice
 * `req.session`.
 *
 * This is why the package depends on no session library: an express-session
 * app passes `objectStore(req.session)`, a Fastify app passes its own session
 * object, and an app with neither passes {@link MemoryTransactionStore} or its
 * own two methods.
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
  const fresh = (tx: LoginTransaction): boolean => Date.now() - tx.createdAt <= IN_FLIGHT_TTL_MS;

  return {
    put(state, tx) {
      const kept = Object.values(read())
        .filter((t) => fresh(t) && t.state !== state)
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
      if (!tx || tx.state !== state || !fresh(tx)) return undefined;
      return tx;
    },
  };
}

/**
 * A process-local store, for tests and for single-instance apps with no
 * session at all. Not for a multi-replica deployment: a login started on one
 * replica cannot be completed on another.
 */
export class MemoryTransactionStore implements TransactionStore {
  private readonly entries = new Map<string, LoginTransaction>();
  private readonly ttlMs: number;

  constructor(ttlMs = 10 * 60 * 1000) {
    this.ttlMs = ttlMs;
  }

  put(state: string, tx: LoginTransaction): void {
    this.sweep();
    this.entries.set(state, tx);
  }

  take(state: string): LoginTransaction | undefined {
    const tx = this.entries.get(state);
    this.entries.delete(state);
    if (!tx) return undefined;
    if (Date.now() - tx.createdAt > this.ttlMs) return undefined;
    return tx;
  }

  private sweep(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [state, tx] of this.entries) {
      if (tx.createdAt < cutoff) this.entries.delete(state);
    }
  }
}
