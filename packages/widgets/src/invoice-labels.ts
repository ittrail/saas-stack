import { t } from './i18n';

/**
 * INVOICE ROWS IN THE READER'S LANGUAGE.
 *
 * PayGate stores a transaction's description and status in English
 * (`services/paygate/src/routes/webhooks.ts`, where the rows are written),
 * and the invoice table used to print them as stored: "Subscription payment"
 * and "completed" on a German plan page. The strings PayGate writes are known
 * and few, so they are mapped here; anything else — an operator's own text, a
 * status added later — is shown as written rather than guessed at.
 */
const DESCRIPTIONS: Record<string, string> = {
  'Subscription payment': 'invoices.desc.subscription',
  'One-time purchase': 'invoices.desc.oneTime',
  'Credit pack purchase': 'invoices.desc.credits',
  'Credit purchase': 'invoices.desc.credits',
  'Payment failed': 'invoices.desc.failed',
  'Payment refunded': 'invoices.desc.refunded',
  'Payment partially refunded': 'invoices.desc.partiallyRefunded',
};

/** `Payment disputed (<status>)`, the dispute's own status in brackets. */
const DISPUTED = /^Payment disputed \(([a-z_]+)\)$/;

const STATUSES = new Set(['completed', 'pending', 'failed', 'refunded', 'open', 'won', 'lost', 'closed', 'inquiry']);

export function invoiceStatus(raw: string | null | undefined): string {
  const status = String(raw ?? '');
  return STATUSES.has(status) ? t(`invoices.state.${status}`) : status;
}

export function invoiceDescription(raw: string | null | undefined): string {
  if (!raw) return '';
  const key = DESCRIPTIONS[raw];
  if (key) return t(key);
  const disputed = DISPUTED.exec(raw);
  if (disputed) return t('invoices.desc.disputed', { status: invoiceStatus(disputed[1]) });
  return raw;
}
