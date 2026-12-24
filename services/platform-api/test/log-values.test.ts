/**
 * A failed query is logged with its statement and its cause, never with the
 * values it carried: those are the row, an app's webhook secret included.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { AppError, createLogger } from '@saas-stack/shared';

const SECRET = 'whsec-made-up';
const params = ['example', JSON.stringify({ gdpr: { webhookSecret: SECRET }, note: 'a\\nb' }), null, 'two\nlines'];
const refused = () => Object.assign(new Error('duplicate key value violates unique constraint "apps_domain"'), { code: '23505' });
const failed = () => new DrizzleQueryError('insert into "apps" ("app_id", "config") values ($1, $2)', params, refused());

function logged(write: (logger: ReturnType<typeof createLogger>) => void): string {
  let out = '';
  write(createLogger('test', { write: (line: string) => { out += line; } }));
  return out;
}

describe('the log line of a failed query', () => {
  const ways: Record<string, (logger: ReturnType<typeof createLogger>) => void> = {
    'the error itself': (logger) => logger.error({ err: failed() }, 'failed'),
    'the error without a key': (logger) => logger.error(failed()),
    'the error under its key, without a text': (logger) => logger.error({ err: failed() }),
    'the error with its message as the text': (logger) => { const err = failed(); logger.error({ err }, err.message); },
    'an error that has it as its cause': (logger) => logger.error({ err: new Error('Registration failed', { cause: failed() }) }, 'failed'),
    'an error that repeats its message': (logger) => logger.error({ err: new AppError(`Registration failed: ${failed().message}`, 500, 'X') }, 'failed'),
    'one of several errors': (logger) => logger.error({ err: new AggregateError([failed()], 'all failed') }, 'failed'),
  };
  for (const [name, write] of Object.entries(ways)) {
    it(`names the statement and no value: ${name}`, () => {
      const line = logged(write);
      assert.ok(!line.includes(SECRET), line);
      assert.ok(!line.includes('lines'), line);
      assert.match(line, /insert into/);
      assert.match(line, /log-values\.test/, 'the stack is there');
    });
  }

  it('says why the database refused it', () => {
    assert.match(logged(ways['the error itself']), /duplicate key value violates unique constraint/);
  });

  it('leaves the row out that Postgres quotes, and keeps every other property', () => {
    const err = Object.assign(new Error('null value in column "x"'), { code: '23502', detail: `Failing row contains (1, ${SECRET}).`, table: 'apps' });
    const line = JSON.parse(logged((logger) => logger.error({ err }, 'failed'))) as { err: Record<string, unknown> };
    assert.equal(line.err.detail, undefined);
    assert.deepEqual([line.err.code, line.err.table], ['23502', 'apps']);
  });

  it('writes texts, fields and format arguments as before', () => {
    const lines = logged((logger) => {
      logger.info('up on port %d', 3000);
      logger.info({ port: 3000 }, 'up as %s', 'example');
      logger.info({ port: 3000 });
      logger.error(new Error('no'));
    }).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(lines.map((l) => [l.msg, l.port]), [['up on port 3000', undefined], ['up as example', 3000], [undefined, 3000], ['no', undefined]]);
  });

  it('writes an ordinary error as before', () => {
    const line = JSON.parse(logged((logger) => logger.error({ err: new AppError('no', 409, 'CONFLICT') }, 'failed'))) as { err: Record<string, unknown> };
    assert.deepEqual([line.err.message, line.err.code, line.err.statusCode], ['no', 'CONFLICT', 409]);
  });
});
