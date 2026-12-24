import pino from 'pino';

/** What Drizzle appends to the message of a failed query, up to the stack or the end. */
const QUERY_VALUES = /(Failed query: [\s\S]*?)\nparams: [\s\S]*?(?=\n {4}at |$)/g;

/** A text of an error's log line without the values of the queries that failed in it. */
function withoutValues(text: unknown, err?: unknown): unknown {
  if (typeof text !== 'string') return text;
  let out = text;
  for (let e = err, depth = 0; e instanceof Error && depth < 10; e = e.cause, depth += 1) {
    if ('params' in e) out = out.split(`\nparams: ${String(e.params)}`).join('');
  }
  return out.replace(QUERY_VALUES, '$1');
}

/**
 * An error for the log, without the values a failed query carried.
 *
 * Drizzle puts them into the message, the stack and a property of its own,
 * and Postgres quotes a row it refused. They are what the row was to hold: an
 * app's webhook secret, a customer's address. The statement and the reason
 * stay.
 */
export function serializeError(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const rest: Record<string, unknown> = { ...pino.stdSerializers.err(err) };
  delete rest.params;
  delete rest.query;
  if (typeof rest.detail === 'string' && rest.detail.startsWith('Failing row contains')) delete rest.detail;
  if (err instanceof AggregateError) rest.aggregateErrors = err.errors.map(serializeError);
  return { ...rest, message: withoutValues(rest.message, err), stack: withoutValues(rest.stack, err) };
}

export function createLogger(service: string, destination?: pino.DestinationStream) {
  const options: pino.LoggerOptions = {
    name: service,
    level: process.env.LOG_LEVEL ?? 'info',
    // Never write credentials to logs: pino's req serializer emits all request
    // headers, which include API keys, user JWTs, and session cookies.
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-user-token"]',
        'res.headers["set-cookie"]',
      ],
      remove: true,
    },
    transport:
      process.env.NODE_ENV === 'development'
        ? { target: 'pino/file', options: { destination: 1 } }
        : undefined,
    hooks: {
      // A line without a text of its own gets the error's, past the serializer.
      logMethod(args, method) {
        const [first, text, ...rest] = args as unknown[];
        const err = first instanceof Error ? first : (first as { err?: unknown } | null | undefined)?.err;
        const message = text === undefined && err instanceof Error ? err.message : text;
        const fields = first instanceof Error ? { err } : withoutValues(first);
        method.apply(this, [fields, withoutValues(message, err), ...rest] as Parameters<typeof method>);
      },
    },
    serializers: {
      err: serializeError,
      req: pino.stdSerializers.req,
      res: pino.stdSerializers.res,
    },
  };
  return destination ? pino({ ...options, transport: undefined }, destination) : pino(options);
}

export type Logger = pino.Logger;
