import { createHmac } from 'node:crypto';
import { callWebhook, type WebhookResponse, type WebhookTarget } from './webhook-target.js';

/**
 * THE one way the platform signs a call to an app: the GDPR erasure and
 * export webhooks and the suspension webhook alike, so an app verifies all of
 * them with the same few lines (docs/gdpr.md).
 *
 * `sha256=` + the hex HMAC-SHA256, keyed with the app's `gdpr.webhookSecret`,
 * of `${timestamp}.${body}`. The HMAC covers the timestamp AND the body so a
 * signed request cannot be replayed outside the receiver's freshness window;
 * signing the body alone produces a different digest.
 */
export function signWebhookBody(secret: string, timestamp: string, body: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/**
 * POST a JSON body to an app's vetted webhook target, signed, with
 * `X-Timestamp` carrying the seconds that went into the signature. The
 * address pinning and the redirect refusal are `callWebhook`'s.
 */
export function postSignedWebhook(
  target: WebhookTarget,
  label: string,
  secret: string,
  body: string,
  timeoutMs: number,
  /** Read the answer in full, up to this many bytes (`callWebhook`). */
  wholeUpTo?: number,
): Promise<WebhookResponse> {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  return callWebhook(target, label, {
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': signWebhookBody(secret, timestamp, body),
      'X-Timestamp': timestamp,
    },
    body,
    timeoutMs,
    wholeUpTo,
  });
}
