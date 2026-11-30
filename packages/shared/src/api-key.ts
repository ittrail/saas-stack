import crypto from 'node:crypto';

const KEY_LENGTH = 32;

export function generateApiKey(environment: 'sandbox' | 'production' | 'development'): string {
  const prefix = environment === 'production' ? 'ssk_live_' : 'ssk_test_';
  const random = crypto.randomBytes(KEY_LENGTH).toString('base64url');
  return `${prefix}${random}`;
}

export function getKeyPrefix(apiKey: string): string {
  return apiKey.substring(0, 12);
}

export async function hashApiKey(apiKey: string): Promise<string> {
  return crypto.createHash('sha256').update(apiKey).digest('hex');
}

export async function verifyApiKey(apiKey: string, storedHash: string): Promise<boolean> {
  const hash = crypto.createHash('sha256').update(apiKey).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(storedHash));
}
