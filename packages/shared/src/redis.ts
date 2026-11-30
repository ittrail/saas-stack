import type { Logger } from './logger.js';

export interface RedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, exSeconds?: number): Promise<void>;
  del(key: string): Promise<void>;
  publish(channel: string, message: string): Promise<void>;
  subscribe(channel: string, handler: (message: string) => void): Promise<void>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<void>;
  /**
   * Atomically INCR a key and set its TTL on the first increment, in a single
   * server-side script. Prevents the counter from being pinned forever if the
   * connection dies between a separate INCR and EXPIRE.
   */
  incrementWithExpiry(key: string, ttlSeconds: number): Promise<number>;
  /**
   * `SET key value NX EX seconds`: true when this call set the key, false when
   * it already existed. The building block of a lock that more than one
   * replica may reach for, with an expiry so a holder that dies cannot keep
   * it forever.
   */
  setIfAbsent(key: string, value: string, exSeconds: number): Promise<boolean>;
  /**
   * Delete the key only while it still holds `value`, in one server-side
   * script. A lock is released by its holder and nobody else: a run that
   * outlived its lock's expiry must not delete the lock the next holder took.
   */
  delIfValue(key: string, value: string): Promise<boolean>;
  /** Every field of a hash; an empty object when the key does not exist. */
  hgetall(key: string): Promise<Record<string, string>>;
  /** One field of a hash; null when the key or the field does not exist. */
  hget(key: string, field: string): Promise<string | null>;
  hset(key: string, field: string, value: string): Promise<void>;
  hdel(key: string, fields: string[]): Promise<void>;
  quit(): Promise<void>;
}

// KEYS[1]=counter key, ARGV[1]=ttl seconds. Sets the TTL only on the first
// increment (or if the key somehow lost its expiry) so the window is stable.
const INCR_EXPIRE_LUA = `
local c = redis.call('INCR', KEYS[1])
if c == 1 or redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return c
`;

// KEYS[1]=key, ARGV[1]=the value the caller set. Compare and delete as one
// step, so nothing can take the key between the GET and the DEL.
const DEL_IF_VALUE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

export function createRedisClient(redisUrl: string, logger: Logger): RedisClient {
  // Lazy import to avoid issues in environments without ioredis
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Redis = require('ioredis');
  const client = new Redis(redisUrl, {
    // ioredis 6 defaults to RESP3, which changes pub/sub reply framing and
    // Lua reply typing. Both are read here, so the protocol is pinned to
    // RESP2 rather than left to the library's default.
    protocol: 2,
    maxRetriesPerRequest: 3,
    retryStrategy(times: number) {
      const delay = Math.min(times * 200, 2000);
      return delay;
    },
  });

  const subscriberClient = new Redis(redisUrl, { protocol: 2 });

  client.on('connect', () => logger.info('Redis connected'));
  client.on('error', (err: Error) => logger.error({ err }, 'Redis error'));
  // Without this listener an emitted 'error' on the subscriber connection would
  // crash the process (unhandled 'error' event).
  subscriberClient.on('error', (err: Error) => logger.error({ err }, 'Redis subscriber error'));

  return {
    async get(key: string) {
      return client.get(key);
    },
    async set(key: string, value: string, exSeconds?: number) {
      if (exSeconds) {
        await client.set(key, value, 'EX', exSeconds);
      } else {
        await client.set(key, value);
      }
    },
    async del(key: string) {
      await client.del(key);
    },
    async publish(channel: string, message: string) {
      await client.publish(channel, message);
    },
    async subscribe(channel: string, handler: (message: string) => void) {
      await subscriberClient.subscribe(channel);
      subscriberClient.on('message', (ch: string, msg: string) => {
        if (ch === channel) handler(msg);
      });
    },
    async incr(key: string) {
      return client.incr(key);
    },
    async expire(key: string, seconds: number) {
      await client.expire(key, seconds);
    },
    async incrementWithExpiry(key: string, ttlSeconds: number) {
      return client.eval(INCR_EXPIRE_LUA, 1, key, String(ttlSeconds)) as Promise<number>;
    },
    async setIfAbsent(key: string, value: string, exSeconds: number) {
      return (await client.set(key, value, 'EX', exSeconds, 'NX')) === 'OK';
    },
    async delIfValue(key: string, value: string) {
      return (await client.eval(DEL_IF_VALUE_LUA, 1, key, value)) === 1;
    },
    async hgetall(key: string) {
      return ((await client.hgetall(key)) ?? {}) as Record<string, string>;
    },
    async hget(key: string, field: string) {
      return client.hget(key, field);
    },
    async hset(key: string, field: string, value: string) {
      await client.hset(key, field, value);
    },
    async hdel(key: string, fields: string[]) {
      if (fields.length === 0) return;
      await client.hdel(key, ...fields);
    },
    async quit() {
      await client.quit();
      await subscriberClient.quit();
    },
  };
}
