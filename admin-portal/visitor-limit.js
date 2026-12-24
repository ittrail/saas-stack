/**
 * How much one visitor may ask of the portal.
 *
 * Its public pages ask the services behind it with the platform key, and those
 * do not count such calls (packages/shared rate-limit.ts), so the visitors are
 * told apart here, in front of every route.
 */

const { isIPv6 } = require('node:net');

const { layout } = require('./views');

/** Nobody reads five pages a second; an office behind one address needs some room. */
const REQUESTS_A_MINUTE = 300;
const MAX_KEYS = 10_000;

/**
 * A sliding window per key, in memory: one portal process serves these pages.
 * Above `maxKeys` the key that was used longest ago is forgotten, never all of
 * them, or a crowd of addresses would lift everybody's limit at once.
 */
function createRateLimiter(limit, windowMs, maxKeys = MAX_KEYS) {
  const hits = new Map();
  return function allow(key, now = Date.now()) {
    const recent = (hits.get(key) || []).filter((at) => now - at < windowMs);
    const allowed = recent.length < limit;
    if (allowed) recent.push(now);
    hits.delete(key);
    hits.set(key, recent);
    if (hits.size > maxKeys) hits.delete(hits.keys().next().value);
    return allowed;
  };
}

/**
 * The client a request came from. Traefik appends the address of the gate in
 * front of it, so Express's `trust proxy 1` sees that one address for every
 * visitor, and one shared rate-limit bucket. Walk the list from the right past
 * private and loopback hops instead, as the services do.
 *
 * This takes the last public address for the visitor's. The stack's own gate
 * writes X-Forwarded-For as the one client it saw. An operator's own proxy has to
 * do the same (docs/install.md, "Behind a proxy of your own"): a proxy with a
 * public address that leaves itself in the list would be every visitor.
 */
function clientIp(req) {
  const isPrivate = (ip) => /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:|fe80:|::ffff:(10|127|192\.168|172\.(1[6-9]|2\d|3[01]))\.)/i.test(ip);
  const chain = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (!isPrivate(chain[i])) return chain[i];
  }
  return chain[0] || req.socket?.remoteAddress || req.ip || 'unknown';
}

/**
 * What a visitor is counted under: the address, and for IPv6 its /64. That is
 * what one connection is given, and it holds more addresses than any limit.
 */
function visitorKey(req) {
  const ip = clientIp(req);
  if (!isIPv6(ip)) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail] = ip.split('%')[0].split('::');
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  const missing = tail === undefined ? 0 : 8 - front.length - back.length;
  const groups = [...front, ...Array(Math.max(0, missing)).fill('0'), ...back];
  return `${groups.slice(0, 4).map((g) => (Number.parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

/** Answered from memory: the container's health check, and what every sign-in page asks for. */
const FREE = new Set(['/health', '/platform-info']);

/** Express middleware. */
function limitVisitors({ limit = REQUESTS_A_MINUTE, now = Date.now } = {}) {
  const allow = createRateLimiter(limit, 60_000);
  return (req, res, next) => {
    if (FREE.has(req.path) || allow(visitorKey(req), now())) return next();
    return res.status(429).set('Retry-After', '60').send(layout(
      'Too many requests',
      '<div class="alert alert-warning">Too many requests from your address. Please try again in a minute.</div>',
      null,
    ));
  };
}

module.exports = { createRateLimiter, clientIp, visitorKey, limitVisitors };
