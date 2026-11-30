import type { FastifyError, FastifyInstance } from 'fastify';
import { AppError, type Logger } from '@saas-stack/shared';

/**
 * The gateway's one error envelope: `{ error: { code, message, details } }`.
 *
 * Nested, unlike paygate's flat one; platform-api reads both
 * (`extractServiceErrorMessage`). Registered by the server and by the test
 * harness, so a test sees the status and code a client would.
 */
export function registerErrorHandler(fastify: FastifyInstance, logger: Logger): void {
  fastify.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error instanceof AppError) {
      logger.warn(
        { err: error, statusCode: error.statusCode, code: error.code },
        error.message,
      );
      return reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          details: error.details,
        },
      });
    }

    // Zod validation errors thrown by Fastify
    if (error.validation) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: { issues: error.validation },
        },
      });
    }

    logger.error({ err: error, requestId: request.id }, 'Unhandled error');
    return reply.status(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      },
    });
  });
}
