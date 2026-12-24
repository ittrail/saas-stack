import { domainToASCII, domainToUnicode } from 'node:url';

/**
 * One mailbox, two spellings: `ada@bücher.example` is `ada@xn--bcher-kva.example`.
 * The mailbox name is the receiving server's business and stays as it is.
 */
function withDomain(address: string, spell: (domain: string) => string): string {
  const at = address.lastIndexOf('@');
  const domain = spell(address.slice(at + 1));
  // Empty: not a domain at all.
  return at < 0 || !domain ? address : `${address.slice(0, at)}@${domain}`;
}

/** The address with its domain as DNS and every mail server know it. */
export function asciiMailDomain(address: string): string {
  return withDomain(address, domainToASCII);
}

/** Every spelling an address can be stored in, in lower case; one, unless its domain has two. */
export function mailAddressSpellings(address: string): string[] {
  const lower = address.trim().toLowerCase();
  return [...new Set([lower, asciiMailDomain(lower), withDomain(lower, domainToUnicode)])];
}
