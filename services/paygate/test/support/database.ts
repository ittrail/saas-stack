import crypto from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { createPaygateDb, createPlatformDb } from '@saas-stack/db';
import type { PaygateDb, PlatformDb } from '@saas-stack/db';

/**
 * A real Postgres for the tests whose subject IS the SQL: ordering, locks,
 * conditional writes, migrations.
 *
 * `PAYGATE_TEST_DATABASE_URL` names a server the tests may create databases on
 * (CI starts one; locally `docker run --rm -e POSTGRES_HOST_AUTH_METHOD=trust
 * -p 5432:5432 postgres:17-alpine` is enough). Without it these tests are
 * skipped, and say so.
 */
export const TEST_DATABASE_URL = process.env.PAYGATE_TEST_DATABASE_URL;
export const NEEDS_DATABASE: { skip: string | false } = {
  skip: TEST_DATABASE_URL ? false : 'PAYGATE_TEST_DATABASE_URL is not set',
};

const DATABASE_DIR = resolve(__dirname, '../../../../database');

/** The part of a psql script that runs in one database, without what only psql understands. */
function section(script: string, name: 'paygate_db' | 'platform_db'): string {
  let database = '';
  const out: string[] = [];
  for (const line of script.split('\n')) {
    const connect = /^\\connect\s+(\w+)/.exec(line);
    if (connect) { database = connect[1]; continue; }
    if (database === name && !line.startsWith('\\')) out.push(line);
  }
  return out.join('\n');
}

export function initScript(name: 'paygate_db' | 'platform_db' = 'paygate_db'): string {
  return section(readFileSync(resolve(DATABASE_DIR, 'init-db.sql'), 'utf8'), name);
}

/** Every migration in the order the db-migrate service applies them. */
export function migrations(database: 'paygate_db' | 'platform_db' = 'paygate_db'): Array<{ name: string; sql: string }> {
  const dir = resolve(DATABASE_DIR, 'migrations');
  return readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
    .map((name) => ({ name, sql: section(readFileSync(resolve(dir, name), 'utf8'), database) }));
}

export interface TestDatabase<Db = PaygateDb> {
  db: Db;
  /** Plain SQL, for a test that looks at or prepares rows itself. */
  sql: postgres.Sql;
  close(): Promise<void>;
}

/** A database of its own: the tables as a fresh installation has them, then the migrations (all, or up to `until`). */
export async function createTestDatabase(options: { until?: string } = {}): Promise<TestDatabase> {
  return createDatabase('paygate_db', createPaygateDb, options.until);
}

/** The same for platform_db: the apps, their keys and what they declared. */
export async function createTestPlatformDatabase(): Promise<TestDatabase<PlatformDb>> {
  return createDatabase('platform_db', createPlatformDb);
}

async function createDatabase<Db extends object>(
  which: 'paygate_db' | 'platform_db',
  connect: (url: string) => Db,
  until?: string,
): Promise<TestDatabase<Db>> {
  const admin = postgres(TEST_DATABASE_URL!, { max: 1, onnotice: () => undefined });
  const name = `paygate_test_${crypto.randomBytes(6).toString('hex')}`;
  try {
    // Roles belong to the server, and several test files start at once.
    for (const role of ['paygate_role', 'platform_api_role', 'auth_gateway_role']) {
      await admin.unsafe(`DO $$ BEGIN
        CREATE ROLE ${role};
      EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`);
    }
    await admin.unsafe(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  const url = new URL(TEST_DATABASE_URL!);
  url.pathname = `/${name}`;
  const sql = postgres(url.href, { max: 4, onnotice: () => undefined });
  await sql.unsafe(initScript(which));
  for (const migration of migrations(which)) {
    if (until && migration.name >= until) break;
    await sql.unsafe(migration.sql);
  }

  const db = connect(url.href);
  return {
    db,
    sql,
    async close() {
      await (db as unknown as { $client: postgres.Sql }).$client.end();
      await sql.end();
      const cleanup = postgres(TEST_DATABASE_URL!, { max: 1, onnotice: () => undefined });
      await cleanup.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await cleanup.end();
    },
  };
}
