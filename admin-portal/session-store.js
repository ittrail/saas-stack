/**
 * The portal's sessions, in this process, as with express-session's own
 * MemoryStore; that one keeps every session until somebody asks for it again.
 * Here an expired session is dropped, and the sessions of visitors who have not
 * signed in, which anybody can start without limit, are kept only briefly and
 * only so many of them: the oldest goes first, and before that the oldest of a
 * visitor who has many (`session.visitor`, set where a sign-in begins). Such a
 * visitor starts the sign-in again and is told so (auth-callback.js); nobody who
 * is signed in is ever put out by it.
 */

const { Store } = require('express-session');

/** A sign-in on its way is good for ten minutes (packages/oidc store.ts). */
const WAITING_MS = 15 * 60 * 1000;
const MAX_WAITING = 20_000;
/** An office behind one address signs in in the same quarter of an hour. */
const MAX_PER_VISITOR = 100;
const SWEEP_MS = 60 * 1000;

class SessionStore extends Store {
  constructor({ maxWaiting = MAX_WAITING, maxPerVisitor = MAX_PER_VISITOR, waitingMs = WAITING_MS, now = Date.now } = {}) {
    super();
    this.maxWaiting = maxWaiting;
    this.maxPerVisitor = maxPerVisitor;
    this.waitingMs = waitingMs;
    this.now = now;
    this.signedIn = new Map(); // id -> { json, expires }
    this.waiting = new Map(); // the same; a Map keeps the order they came in
    this.perVisitor = new Map(); // visitor -> the ids in `waiting`, in the same order
    this.swept = now();
  }

  get size() { return this.signedIn.size + this.waiting.size; }

  get(id, callback) {
    const entry = this.signedIn.get(id) || this.waiting.get(id);
    if (entry && entry.expires <= this.now()) {
      this.drop(id);
      return setImmediate(callback, null);
    }
    return setImmediate(callback, null, entry && JSON.parse(entry.json));
  }

  set(id, session, callback) {
    this.drop(id);
    const now = this.now();
    this.sweep(now);
    const expires = this.expiry(session, now);
    if (session.user) {
      this.signedIn.set(id, { json: JSON.stringify(session), expires });
    } else {
      const { visitor } = session;
      this.waiting.set(id, { json: JSON.stringify(session), expires: Math.min(expires, now + this.waitingMs), visitor });
      if (visitor) {
        const own = this.perVisitor.get(visitor) || new Set();
        this.perVisitor.set(visitor, own.add(id));
        if (own.size > this.maxPerVisitor) this.drop(own.values().next().value);
      }
      if (this.waiting.size > this.maxWaiting) this.drop(this.waiting.keys().next().value);
    }
    if (callback) setImmediate(callback, null);
  }

  /** A signed-in session that was used lasts from now; a waiting one does not. */
  touch(id, session, callback) {
    const entry = this.signedIn.get(id);
    if (entry) entry.expires = this.expiry(session, this.now());
    if (callback) setImmediate(callback, null);
  }

  destroy(id, callback) {
    this.drop(id);
    if (callback) setImmediate(callback, null);
  }

  drop(id) {
    const own = this.perVisitor.get(this.waiting.get(id)?.visitor);
    if (own?.delete(id) && own.size === 0) this.perVisitor.delete(this.waiting.get(id).visitor);
    this.signedIn.delete(id);
    this.waiting.delete(id);
  }

  expiry(session, now) {
    const { expires } = session.cookie || {};
    const at = expires ? new Date(expires).getTime() : NaN;
    return Number.isFinite(at) ? at : now + 24 * 60 * 60 * 1000;
  }

  sweep(now) {
    if (now - this.swept < SWEEP_MS) return;
    this.swept = now;
    for (const sessions of [this.signedIn, this.waiting]) {
      for (const [id, entry] of sessions) if (entry.expires <= now) this.drop(id);
    }
  }
}

module.exports = { SessionStore };
