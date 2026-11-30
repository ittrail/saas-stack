/**
 * WHAT A CUSTOMER'S CARD STATEMENT CALLS AN APP (2026-10-25).
 *
 * Every app on a stack charges through the operator's one Stripe account, so
 * every charge read just "OPERATOR". An app now declares
 * `billing.statementDescriptorSuffix` (e.g. `DEMOAPP`), and the statement
 * reads "OPERATOR* DEMOAPP". The prefix is the account's shortened descriptor
 * (Dashboard → Settings → Business → Public details).
 *
 * Stripe's rules: the whole descriptor is at most 22 characters, Latin only,
 * and the prefix and the suffix each contain a letter. None of < > \ ' " * is
 * allowed. A prefix takes up to 10 characters and the separator "* " two, so
 * a suffix of at most 10 fits whatever the prefix is. Letters, digits,
 * spaces and . & - only, starting with a letter or digit. Stripe upper-cases
 * it anyway.
 */
export const STATEMENT_DESCRIPTOR_SUFFIX_RE = /^(?=.{1,10}$)(?=.*[A-Za-z])[A-Za-z0-9][A-Za-z0-9 .&-]*$/;

export const STATEMENT_DESCRIPTOR_SUFFIX_RULE =
  'statementDescriptorSuffix is 1–10 characters of Latin letters, digits, spaces and . & -, with at least one letter';

/** The suffix as it is stored and sent: trimmed and upper-cased, or undefined when it breaks the rule. */
export function normalizeStatementDescriptorSuffix(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  return STATEMENT_DESCRIPTOR_SUFFIX_RE.test(v) ? v.toUpperCase() : undefined;
}

/**
 * The full descriptor a subscription's product carries: Stripe uses a
 * product's `statement_descriptor` as the WHOLE text for subscription charges
 * (tested 2026-10-25: a product descriptor "DEMOAPP" made the statement read
 * "DEMOAPP", with no prefix). So it is written out as `<prefix>* <suffix>`,
 * the same text a one-time charge's `statement_descriptor_suffix` produces.
 * Null when there is no prefix to put in front, or the two do not fit 22.
 */
export function productStatementDescriptor(prefix: string | null | undefined, suffix: string): string | null {
  const p = (prefix ?? '').trim().toUpperCase();
  if (!p) return null;
  const full = `${p}* ${suffix.toUpperCase()}`;
  return full.length <= 22 ? full : null;
}
