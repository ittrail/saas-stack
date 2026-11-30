import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { ForbiddenError, UnauthorizedError } from '@saas-stack/shared';

function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * The stack's own master credential, and nothing else — no app's `ssk_`
 * key, no user token. THROWN, not sent: a hook that sends a reply and
 * resolves stops the handler only while every onSend hook is synchronous;
 * a thrown error ends the request in every Fastify configuration there is.
 */
export function createPlatformKeyGuard(platformAdminKey: string) {
  return async function requirePlatformKey(request: FastifyRequest): Promise<void> {
    const authHeader = request.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedError('Missing authorization header');
    }
    if (!timingSafeEqual(authHeader.slice(7), platformAdminKey)) {
      throw new ForbiddenError('This route takes the platform admin key only');
    }
  };
}
