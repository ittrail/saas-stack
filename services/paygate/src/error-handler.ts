import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { AppError, InsufficientCreditsError, ProviderError } from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';

/** Every error a route throws: what the caller is told, and what the log keeps. */
export function createErrorHandler(logger: Logger) {
  return (error: FastifyError, request: FastifyRequest, reply: FastifyReply): FastifyReply => {
    // Without the query: Google's push address carries its secret there, and
    // other callers their tokens.
    const path = request.url.split('?', 1)[0];

    if (error instanceof InsufficientCreditsError) {
      logger.warn({ err: error, path }, 'Insufficient credits');
      return reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
        details: error.details,
      });
    }

    // Provider errors carry raw Stripe/Paddle response bodies — log the detail
    // server-side but never relay it to the caller.
    if (error instanceof ProviderError) {
      logger.error({ err: error, path }, 'Billing provider error');
      const status = error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 502;
      return reply.status(status).send({
        error: error.code,
        message: 'The billing provider rejected the request',
        details: { provider: error.details?.provider },
      });
    }

    if (error instanceof AppError) {
      logger.warn({ err: error, path }, 'Application error');
      return reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
        details: error.details,
      });
    }

    // Fastify validation errors
    if (error.validation) {
      return reply.status(400).send({
        error: 'VALIDATION_ERROR',
        message: error.message,
      });
    }

    // A body-parse or routing failure Fastify already classified as the
    // caller's fault. Relaying it as a 500 would tell an operator paygate is
    // broken when the request simply was.
    if (typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      logger.warn({ err: error, path }, 'Rejected a malformed request');
      return reply.status(error.statusCode).send({
        error: error.code ?? 'BAD_REQUEST',
        message: 'The request could not be read',
      });
    }

    logger.error({ err: error, path }, 'Unhandled error');
    return reply.status(500).send({
      error: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
    });
  };
}
