import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as platformSchema from './schemas/platform.js';
import * as paygateSchema from './schemas/paygate.js';

export function createPlatformDb(databaseUrl: string) {
  const client = postgres(databaseUrl, { max: 20 });
  return drizzle(client, { schema: platformSchema });
}

export function createPaygateDb(databaseUrl: string) {
  const client = postgres(databaseUrl, { max: 20 });
  return drizzle(client, { schema: paygateSchema });
}

export type PlatformDb = ReturnType<typeof createPlatformDb>;
export type PaygateDb = ReturnType<typeof createPaygateDb>;
