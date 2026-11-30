import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { LEGAL_CHECKOUT_TEXT_MAX, LEGAL_DOCUMENT_TEXT_MAX, LEGAL_LANGUAGES, legalTextSources } from '@saas-stack/shared';
import type { AppLegalConfig, AppLegalText, LegalLanguage, Logger } from '@saas-stack/shared';

/**
 * THE WORDS ON THE CHECKOUT PAGE THAT CARRY LEGAL WEIGHT — and who decides
 * them.
 *
 * Above the Pay button Stripe shows the withdrawal notice; beside the consent
 * checkbox, the terms line. The stack ships a wording for both in English,
 * German, French and Spanish, but it is a default, not legal advice: for a
 * subscription to a running service the right to withdraw usually lapses only
 * once the service has been provided in full, and until then a withdrawing
 * consumer pays pro rata — which a "you lose your right of withdrawal" line
 * does not say. The operator's reviewed wording therefore goes in LEGAL_DIR,
 * beside the legal pages, one file per kind and language:
 *
 *     checkout-waiver-subscription.<lang>.txt   above Pay, for a subscription
 *     checkout-waiver-payment.<lang>.txt        above Pay, for a one-time purchase
 *     checkout-terms.<lang>.txt                 the consent line; {url} = the terms
 *
 * Precedence is the legal pages' own: the operator's file in the reader's
 * language, else the operator's English file, else the built-in wording in
 * the reader's language — the operator's reviewed text in the wrong language
 * is still the operator's text, and a default in the right one is not.
 * Files are re-read within ten seconds of a change, no restart.
 *
 * AN APP'S OWN WORDING COMES FIRST (order S24). Apps on one stack sell
 * different things — for a running service the right of withdrawal does not
 * lapse at the start, for a download it does — so an app may declare the same
 * texts in its `legal` block, per kind and language, as text or as an https
 * URL. `forApp(appId)` resolves them (URLs fetched and cached) into a view
 * whose precedence is: the app's text in the reader's language, else the
 * app's English, else the operator's file as above, else the built-in.
 */

export type CheckoutLegalLanguage = 'en' | 'de' | 'fr' | 'es';
export type CheckoutMode = 'subscription' | 'payment';

/** Stripe refuses a `custom_text` message longer than this. */
export const STRIPE_CUSTOM_TEXT_MAX = 1200;

export const BUILTIN_WITHDRAWAL_WAIVER: Record<CheckoutMode, Record<CheckoutLegalLanguage, string>> = {
  subscription: {
    en: 'By subscribing you agree that the service starts immediately and acknowledge that you thereby lose your 14-day right of withdrawal.',
    de: 'Mit dem Abschluss des Abonnements stimmen Sie zu, dass die Leistung sofort beginnt, und nehmen zur Kenntnis, dass Sie dadurch Ihr 14-tägiges Widerrufsrecht verlieren.',
    fr: 'En vous abonnant, vous acceptez que le service commence immédiatement et reconnaissez perdre ainsi votre droit de rétractation de 14 jours.',
    es: 'Al suscribirse, acepta que el servicio comience de inmediato y reconoce que, por ello, pierde su derecho de desistimiento de 14 días.',
  },
  payment: {
    en: 'By purchasing you agree that the digital content is delivered immediately and acknowledge that you thereby lose your 14-day right of withdrawal.',
    de: 'Mit dem Kauf stimmen Sie zu, dass die digitalen Inhalte sofort bereitgestellt werden, und nehmen zur Kenntnis, dass Sie dadurch Ihr 14-tägiges Widerrufsrecht verlieren.',
    fr: 'En achetant, vous acceptez que le contenu numérique soit fourni immédiatement et reconnaissez perdre ainsi votre droit de rétractation de 14 jours.',
    es: 'Al comprar, acepta que el contenido digital se proporcione de inmediato y reconoce que, por ello, pierde su derecho de desistimiento de 14 días.',
  },
};

/** Beside the consent checkbox. Stripe renders `[text](url)` as a link. */
export const BUILTIN_TERMS_ACCEPTANCE: Record<CheckoutLegalLanguage, string> = {
  en: 'I have read and agree to the [Terms of Service]({url}).',
  de: 'Ich habe die [Nutzungsbedingungen]({url}) gelesen und stimme ihnen zu.',
  fr: "J'ai lu et j'accepte les [conditions d'utilisation]({url}).",
  es: 'He leído y acepto las [condiciones de uso]({url}).',
};

/** The language the legal wording is rendered in: one of the four, else English. */
export function legalTextLanguage(tag: string | undefined): CheckoutLegalLanguage {
  const base = (tag ?? '').trim().toLowerCase().split(/[-_]/)[0];
  return base === 'de' || base === 'fr' || base === 'es' ? base : 'en';
}

const CACHE_TTL_MS = 10_000;
/** A fetched app text is kept this long; a failed fetch is retried sooner. */
const URL_TTL_MS = 60 * 60_000;
const URL_FAILURE_TTL_MS = 5 * 60_000;
/** How long an app's `legal` block is kept before it is read again. */
const APP_TTL_MS = 30_000;

/** The longer texts of the contract confirmation (order S22). */
export type LegalDocumentName = 'withdrawal-instructions-subscription' | 'withdrawal-instructions-payment' | 'withdrawal-form';

/** Where an app's `legal` block and the pages it names come from. */
export interface AppLegalSource {
  legalOf(appId: string): Promise<AppLegalConfig | undefined>;
  /** The text at an https URL; throws when it cannot be had. */
  fetchText(url: string): Promise<string>;
}

/** The checkout wording for one app, resolved: what the adapter, the order page and the confirmation read. */
export interface LegalTextView {
  waiver(mode: CheckoutMode, tag: string | undefined): string;
  termsAcceptance(url: string, tag: string | undefined): string;
  /** The app's OWN terms line with its link, or undefined when it declared none (the order page then keeps its sentence). */
  ownTermsLine(url: string, tag: string | undefined): string | undefined;
  /** The app's text, else the operator's file; undefined leaves the built-in to the caller. */
  document(name: LegalDocumentName, tag: string | undefined): string | undefined;
}

type FieldId = `waiver-${CheckoutMode}` | 'terms' | LegalDocumentName;
type Resolved = Partial<Record<FieldId, Partial<Record<LegalLanguage, string>>>>;

export class CheckoutLegalTexts {
  private readonly cache = new Map<string, { content: string | null; mtimeMs: number; checkedAt: number }>();
  private readonly urlCache = new Map<string, { text: string | null; at: number }>();
  private readonly appCache = new Map<string, { legal: AppLegalConfig | undefined; at: number }>();

  constructor(
    private readonly dir: string | undefined,
    private readonly logger: Logger,
    private readonly apps?: AppLegalSource,
  ) {}

  /**
   * The wording for `appId` (order S24): its own texts where it declared
   * them, the operator's and the built-in otherwise. Never throws — a page
   * that cannot be fetched or a declaration that cannot be read is logged
   * and the next source answers.
   */
  async forApp(appId: string | undefined): Promise<LegalTextView> {
    const resolved = appId && this.apps ? await this.resolveApp(appId) : {};
    const pick = (field: FieldId, tag: string | undefined): string | undefined => {
      const lang = legalTextLanguage(tag);
      return resolved[field]?.[lang] ?? resolved[field]?.en;
    };
    return {
      waiver: (mode, tag) => pick(`waiver-${mode}`, tag) ?? this.waiver(mode, tag),
      termsAcceptance: (url, tag) => {
        const own = pick('terms', tag);
        return own ? own.split('{url}').join(url) : this.termsAcceptance(url, tag);
      },
      ownTermsLine: (url, tag) => pick('terms', tag)?.split('{url}').join(url),
      document: (name, tag) => pick(name, tag) ?? this.operatorDocument(name, tag),
    };
  }

  private async resolveApp(appId: string): Promise<Resolved> {
    let legal: AppLegalConfig | undefined;
    const cached = this.appCache.get(appId);
    if (cached && Date.now() - cached.at < APP_TTL_MS) {
      legal = cached.legal;
    } else {
      try {
        legal = (await this.apps!.legalOf(appId)) ?? undefined;
      } catch (err) {
        this.logger.warn({ err, appId }, "Could not read the app's legal block; its checkout uses the operator wording");
        legal = cached?.legal;
      }
      this.appCache.set(appId, { legal, at: Date.now() });
    }
    if (!legal) return {};
    const fields: Array<[FieldId, AppLegalText | undefined]> = [
      ['waiver-subscription', legal.checkoutWaiver?.subscription],
      ['waiver-payment', legal.checkoutWaiver?.payment],
      ['terms', legal.termsLine],
      ['withdrawal-instructions-subscription', legal.withdrawalInstructions?.subscription],
      ['withdrawal-instructions-payment', legal.withdrawalInstructions?.payment],
      ['withdrawal-form', legal.modelForm],
    ];
    const out: Resolved = {};
    await Promise.all(fields.map(async ([field, value]) => {
      const sources = legalTextSources(value);
      for (const lang of LEGAL_LANGUAGES) {
        const source = sources[lang];
        if (!source) continue;
        const raw = source.text ?? (source.url ? await this.fetchUrl(appId, source.url) : null);
        const text = raw === null ? null : this.usable(appId, field, lang, raw);
        if (text) (out[field] ??= {})[lang] = text;
      }
    }));
    return out;
  }

  /** The text as the field needs it, or null (logged) when it cannot be used. */
  private usable(appId: string, field: FieldId, lang: LegalLanguage, raw: string): string | null {
    const checkout = field === 'terms' || field.startsWith('waiver-');
    const text = checkout ? raw.replace(/\s+/g, ' ').trim() : raw.replace(/\r\n/g, '\n').trim();
    if (!text) return null;
    const max = checkout ? LEGAL_CHECKOUT_TEXT_MAX : LEGAL_DOCUMENT_TEXT_MAX;
    if (text.length > max) {
      this.logger.error({ appId, field, lang, length: text.length, max }, "An app's legal text is longer than it may be; the next source is used instead");
      return null;
    }
    if (field === 'terms' && !text.includes('{url}')) {
      this.logger.error({ appId, lang }, "An app's terms line has no {url} for the terms link; the next source is used instead");
      return null;
    }
    return text;
  }

  private async fetchUrl(appId: string, url: string): Promise<string | null> {
    const now = Date.now();
    const cached = this.urlCache.get(url);
    if (cached && now - cached.at < (cached.text === null ? URL_FAILURE_TTL_MS : URL_TTL_MS)) return cached.text;
    try {
      const text = await this.apps!.fetchText(url);
      this.urlCache.set(url, { text, at: now });
      return text;
    } catch (err) {
      this.logger.warn({ err, appId, url }, "An app's legal text could not be fetched; the next source is used instead");
      // A text fetched before still serves while its page is down.
      if (cached?.text) {
        this.urlCache.set(url, { text: cached.text, at: now - URL_TTL_MS + URL_FAILURE_TTL_MS });
        return cached.text;
      }
      this.urlCache.set(url, { text: null, at: now });
      return null;
    }
  }

  /** The withdrawal notice above the Pay button. */
  waiver(mode: CheckoutMode, tag: string | undefined): string {
    const lang = legalTextLanguage(tag);
    return this.operatorText(`checkout-waiver-${mode}`, lang) ?? BUILTIN_WITHDRAWAL_WAIVER[mode][lang];
  }

  /** The line beside the terms checkbox, linking `url`. */
  termsAcceptance(url: string, tag: string | undefined): string {
    const lang = legalTextLanguage(tag);
    const template = this.operatorText('checkout-terms', lang, (text) => text.includes('{url}')) ?? BUILTIN_TERMS_ACCEPTANCE[lang];
    return template.split('{url}').join(url);
  }

  /**
   * A longer operator document from the same directory, line breaks kept —
   * the withdrawal instructions and the model form a contract confirmation
   * carries (order S22). Same precedence: the reader's language, else English.
   */
  operatorDocument(name: string, tag: string | undefined): string | undefined {
    if (!this.dir) return undefined;
    const lang = legalTextLanguage(tag);
    for (const candidate of lang === 'en' ? ['en'] : [lang, 'en']) {
      const text = this.read(join(this.dir, `${name}.${candidate}.txt`))?.replace(/\r\n/g, '\n').trim();
      if (text) return text;
    }
    return undefined;
  }

  private operatorText(name: string, lang: CheckoutLegalLanguage, valid: (text: string) => boolean = () => true): string | undefined {
    if (!this.dir) return undefined;
    for (const candidate of lang === 'en' ? ['en'] : [lang, 'en']) {
      const file = `${name}.${candidate}.txt`;
      const raw = this.read(join(this.dir, file));
      const text = raw?.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (text.length > STRIPE_CUSTOM_TEXT_MAX) {
        this.logger.error(
          { file, length: text.length, max: STRIPE_CUSTOM_TEXT_MAX },
          'Checkout legal text is longer than Stripe accepts; the built-in wording is used instead',
        );
        return undefined;
      }
      if (!valid(text)) {
        this.logger.error({ file }, 'Checkout terms text has no {url} placeholder for the terms link; the built-in wording is used instead');
        return undefined;
      }
      return text;
    }
    return undefined;
  }

  private read(file: string): string | null {
    const now = Date.now();
    const cached = this.cache.get(file);
    if (cached && now - cached.checkedAt < CACHE_TTL_MS) return cached.content;
    try {
      const stat = statSync(file);
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        cached.checkedAt = now;
        return cached.content;
      }
      const content = readFileSync(file, 'utf8');
      this.cache.set(file, { content, mtimeMs: stat.mtimeMs, checkedAt: now });
      return content;
    } catch {
      this.cache.set(file, { content: null, mtimeMs: 0, checkedAt: now });
      return null;
    }
  }
}
