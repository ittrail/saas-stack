/** What the log keeps of a request that failed: where it went, not what it carried. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { InsufficientCreditsError, ProviderError, ValidationError } from '@saas-stack/shared';
import { createErrorHandler } from '../src/error-handler.js';
import { recordingLogger } from './support/stack.js';

describe('a request that failed', () => {
  const errors: Record<string, () => Error> = {
    credits: () => new InsufficientCreditsError(1, 5),
    provider: () => new ProviderError('stripe', 'said no'),
    known: () => new ValidationError('no'),
    malformed: () => Object.assign(new Error('bad'), { statusCode: 400 }),
    unknown: () => new Error('boom'),
  };
  for (const [kind, make] of Object.entries(errors)) {
    it(`is logged with its path and without its query (${kind})`, async () => {
      const { logger, lines } = recordingLogger();
      const server = Fastify();
      server.setErrorHandler(createErrorHandler(logger));
      server.post('/webhooks/google/:appId', async () => { throw make(); });
      const res = await server.inject({ method: 'POST', url: '/webhooks/google/demo?token=the-push-value' });
      assert.ok(res.statusCode >= 400);
      assert.equal((lines[0].fields as { path: string }).path, '/webhooks/google/demo');
      assert.doesNotMatch(JSON.stringify(lines), /the-push-value/);
      await server.close();
    });
  }
});
