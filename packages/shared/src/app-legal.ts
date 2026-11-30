/**
 * THE APP'S OWN LEGAL WORDING AT THE CHECKOUT (order S24).
 *
 * The withdrawal notice above the Pay button, the terms line beside the
 * consent checkbox, and the withdrawal instructions and model form a contract
 * confirmation carries (S22) used to exist once per stack: built in, or the
 * operator's files in LEGAL_DIR. But apps on one stack sell different things:
 * for a running service the right of withdrawal does not lapse at the start,
 * for a download it does. So an app may declare its own, per kind and
 * language:
 *
 *     legal: {
 *       checkoutWaiver: { subscription: {de: "…", en: "…"}, payment: "https://app.example/legal/waiver-{lang}.txt" },
 *       termsLine: { de: "Ich habe die [AGB]({url}) gelesen …" },
 *       withdrawalInstructions: { subscription: {…}, payment: {…} },
 *       modelForm: {…},
 *     }
 *
 * Each value is either a map of language → text (any of en/de/fr/es; a text
 * that is itself an https URL is fetched), or ONE https URL for every
 * language, with `{lang}` standing for the language. Precedence: the app's
 * text, then the operator's file, then the built-in wording.
 */

export const LEGAL_LANGUAGES = ['en', 'de', 'fr', 'es'] as const;
export type LegalLanguage = (typeof LEGAL_LANGUAGES)[number];

/** Per language, or one https URL (`{lang}` = the language) for all of them. */
export type AppLegalText = string | Partial<Record<LegalLanguage, string>>;

export interface AppLegalConfig {
  /** Above Stripe's Pay button and on the order page, per kind of purchase. Each ≤ 1200 characters (Stripe). */
  checkoutWaiver?: { subscription?: AppLegalText; payment?: AppLegalText };
  /** Beside the terms checkbox; must contain `{url}`, the app's terms. ≤ 1200 characters. */
  termsLine?: AppLegalText;
  /** The withdrawal instructions in the contract confirmation (S22), per kind. */
  withdrawalInstructions?: { subscription?: AppLegalText; payment?: AppLegalText };
  /** The model withdrawal form in the contract confirmation (S22). */
  modelForm?: AppLegalText;
}

/** Stripe refuses a `custom_text` message longer than this. */
export const LEGAL_CHECKOUT_TEXT_MAX = 1200;
/** A withdrawal instruction or model form, in characters. */
export const LEGAL_DOCUMENT_TEXT_MAX = 20_000;

/** Is this declared value a URL to fetch the text from, rather than the text? */
export function isLegalTextUrl(value: string): boolean {
  return /^https:\/\/\S+$/.test(value.trim());
}

/**
 * Where each language's text comes from: the text itself, or a URL to fetch.
 * A single URL serves every language with `{lang}` filled in; a map serves
 * the languages it names.
 */
export function legalTextSources(value: AppLegalText | undefined): Partial<Record<LegalLanguage, { text?: string; url?: string }>> {
  const out: Partial<Record<LegalLanguage, { text?: string; url?: string }>> = {};
  if (value === undefined || value === null) return out;
  if (typeof value === 'string') {
    if (!isLegalTextUrl(value)) return out;
    for (const lang of LEGAL_LANGUAGES) out[lang] = { url: value.trim().split('{lang}').join(lang) };
    return out;
  }
  for (const lang of LEGAL_LANGUAGES) {
    const v = value[lang];
    if (typeof v !== 'string' || !v.trim()) continue;
    out[lang] = isLegalTextUrl(v) ? { url: v.trim().split('{lang}').join(lang) } : { text: v };
  }
  return out;
}
