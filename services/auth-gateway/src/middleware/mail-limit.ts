import type { FastifyRequest } from 'fastify';
import { AppError, checkRateLimit } from '@saas-stack/shared';
import type { Logger, RedisClient } from '@saas-stack/shared';

/**
 * How often an app key can have a mail sent to a person.
 *
 * The mail goes out through the operator's relay, under the operator's name,
 * to an address the app chose. Counted per account over all apps, so that
 * nobody's mailbox fills up, and per app, so that one app cannot use up the
 * relay every app's sign-up depends on. The platform key is not counted: an
 * operator who moves a whole customer base in uses that one.
 */
export const PERSON_MAILS_PER_HOUR = 5;
export const APP_MAILS_PER_HOUR = 300;

export type MailLimit = (request: FastifyRequest<{ Params: { userId: string } }>) => Promise<void>;

const HOUR = 3600;

export function createMailLimit(redis: RedisClient, logger: Logger): MailLimit {
  return async (request) => {
    if (request.platformAdmin) return;
    const { userId } = request.params;
    let person;
    let app;
    try {
      person = await checkRateLimit(redis, { keyPrefix: 'rl:mail-person', maxRequests: PERSON_MAILS_PER_HOUR, windowSeconds: HOUR }, userId);
      // A mail the person's own limit stopped does not count against the app.
      app = person.allowed
        ? await checkRateLimit(redis, { keyPrefix: 'rl:mail-app', maxRequests: APP_MAILS_PER_HOUR, windowSeconds: HOUR }, request.appId)
        : undefined;
    } catch (err) {
      logger.error({ err }, 'Mails cannot be counted (Redis down?), so none is sent');
      throw new AppError('Service temporarily unavailable', 503, 'SERVICE_UNAVAILABLE');
    }
    if (person.allowed && app?.allowed) return;
    logger.warn({ appId: request.appId, userId, limit: person.allowed ? 'app' : 'person' }, 'A mail to a person was refused: too many in the last hour');
    throw new AppError(
      person.allowed
        ? `This app has had ${APP_MAILS_PER_HOUR} mails sent in the last hour; try again later.`
        : `This person has been sent ${PERSON_MAILS_PER_HOUR} mails in the last hour; try again later.`,
      429,
      'MAIL_LIMIT',
    );
  };
}
