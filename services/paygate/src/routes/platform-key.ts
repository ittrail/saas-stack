import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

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
 * A preHandler that admits the platform admin key and nothing else: the
 * routes the admin portal calls on a visitor's behalf (the cancellation
 * button, the order page), which a browser must never reach directly.
 */
export function requirePlatformKey(platformAdminKey: string) {
  return async function (request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
    const auth = request.headers.authorization;
    if (!auth?.startsWith('Bearer ')) {
      return reply.status(401).send({ error: 'UNAUTHORIZED', message: 'Missing authorization header' });
    }
    if (!timingSafeEqual(auth.slice(7), platformAdminKey)) {
      return reply.status(403).send({ error: 'FORBIDDEN', message: 'Invalid admin key' });
    }
    return undefined;
  };
}
