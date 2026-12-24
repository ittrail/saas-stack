import type { RedisClient } from '@saas-stack/shared';

/** What PayGate uses of Valkey, in memory. `down` makes every call fail, as an outage does. */
export function memoryRedis() {
  const values = new Map<string, string>();
  const state = { down: false };
  const guard = () => { if (state.down) throw new Error('connection refused'); };
  const redis = {
    async get(key: string) { guard(); return values.get(key) ?? null; },
    async set(key: string, value: string) { guard(); values.set(key, value); },
    async del(key: string) { guard(); values.delete(key); },
    async incrementWithExpiry(key: string) {
      guard();
      const next = Number(values.get(key) ?? 0) + 1;
      values.set(key, String(next));
      return next;
    },
    async setIfAbsent(key: string, value: string) {
      guard();
      if (values.has(key)) return false;
      values.set(key, value);
      return true;
    },
  } as unknown as RedisClient;
  return { redis, values, state };
}
