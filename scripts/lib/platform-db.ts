import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Ask `platform_db` directly, through the Postgres container.
 *
 * The API's answer and the database's are not the same evidence. What the
 * consent suites have to prove is that the RECORDS LAND, with the right
 * versions, so the database is what gets asked — an endpoint that returned the
 * right JSON while writing nothing would pass a test that only asked the API.
 *
 * The field separator is a string no URL, version or app id can contain.
 * `psql -F ''` looks like it would do the same job and does not: an empty
 * argument does not reliably survive the trip through `docker exec`, and the
 * rows come back as one unsplittable string — which then splits into single
 * CHARACTERS and compares equal to nothing.
 */
const SEP = '~~|~~';

export interface PlatformDbAccess {
  container: string;
  user: string;
  password: string;
  /** `platform_db` unless a suite needs paygate's own tables (`paygate_db`). */
  database?: string;
}

export async function queryPlatformDb(
  access: PlatformDbAccess,
  query: string,
): Promise<string[][]> {
  const { stdout } = await execFileAsync(
    'docker',
    [
      'exec',
      '-e',
      `PGPASSWORD=${access.password}`,
      access.container,
      'psql',
      '-U',
      access.user,
      '-d',
      access.database ?? 'platform_db',
      '-t',
      '-A',
      '-F',
      SEP,
      '-c',
      query,
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map((l) => l.split(SEP));
}
