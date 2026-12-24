import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from './logger.js';

/**
 * The transactional mail catalogue and its two override layers.
 *
 * Layer 1 — **stack defaults** live as files in a templates directory shipped
 * in the image (`MAIL_TEMPLATE_DIR`, default `/app/mail-templates`). Mounting a
 * directory over it changes every word of the stack's mail with no rebuild.
 *
 * Layer 2 — **per-app overrides** arrive in the app's registration payload
 * under an `email` block, exactly as `mcp` and `licensing` do. An app that
 * overrides one key inherits the defaults for all the others, and an app that
 * overrides only the subject of a key inherits the default bodies.
 *
 * Resolution is per app and per key, and it never drops a mail. A template
 * that throws, or that renders to nothing, falls back to the layer beneath it,
 * and beneath the files there is a small built-in that cannot be removed by
 * mounting an empty directory over the defaults. A customer not being told
 * their payment failed is worse than an ugly mail.
 *
 * FOUR LANGUAGES, EVERY LAYER. English, German, French and Spanish are built
 * in: `<key>.<lang>.subject.txt|html|txt` and `_layout.<lang>.html|txt` sit
 * beside the unsuffixed files, which stay English so a directory mounted
 * before languages existed keeps working. An app's override may give each
 * part as one string (every language) or as a `{lang: text}` map; a map that
 * lacks the reader's language leaves that part to the stack's own wording in
 * that language. The built-in last resort speaks all four too.
 */

export const MAIL_TEMPLATE_KEYS = [
  'subscription.started',
  'subscription.renewed',
  'subscription.upgraded',
  'subscription.downgraded',
  'subscription.cancel_scheduled',
  'subscription.ended',
  'payment.failed',
  'trial.ending',
  'credits.purchased',
  'license.issued',
  'license.renewed',
  'license.expiring',
  'license.grace_ending',
  // Cluster mode: another installation presented a licence that is bound elsewhere.
  'license.bound_elsewhere',
  // Cluster mode: the holder or the operator released a licence's binding.
  'license.released',
  // Order S5: the reminder a consumer is owed before a subscription renews.
  'subscription.renewal_upcoming',
  // Order S6: the confirmation of a cancellation made on the public page.
  'subscription.cancellation_received',
  // Order S10: a one-time purchase that unlocks a plan for good.
  'purchase.lifetime',
  // 2026-10-25: a plan change ordered on the order page ("Zahlungspflichtig
  // bestellen") — the order confirmation, with the contract documents.
  'subscription.changed',
] as const;

export type MailTemplateKey = (typeof MAIL_TEMPLATE_KEYS)[number];

/** The languages the stack's mail ships in. English is the last fallback. */
export const MAIL_LOCALES = ['en', 'de', 'fr', 'es'] as const;
export type MailLocale = (typeof MAIL_LOCALES)[number];

/**
 * One of the four languages for a BCP 47 tag (`de-AT` -> `de`), or null when
 * the tag is empty or names a language the mail does not ship in — so the
 * caller can go on to the next source rather than settle for English early.
 */
export function normalizeMailLocale(tag: string | null | undefined): MailLocale | null {
  const base = String(tag ?? '').trim().toLowerCase().split(/[-_]/)[0];
  return (MAIL_LOCALES as readonly string[]).includes(base) ? (base as MailLocale) : null;
}

/** A template part: one string for every language, or one per language. */
export type LocalizedPart = string | Partial<Record<MailLocale, string>>;

/** One template: a subject line and both body parts. */
export interface MailTemplateSource {
  subject: string;
  html: string;
  text: string;
}

/** An app's override of one key: any part, each a string or a per-language map. */
export interface AppTemplateOverride {
  subject?: LocalizedPart;
  html?: LocalizedPart;
  text?: LocalizedPart;
}

/** A rendered mail, ready for the mailer. */
export interface RenderedMail extends MailTemplateSource {
  /** Which layer actually produced it — recorded so a silent fallback isn't silent. */
  origin: 'app' | 'defaults' | 'builtin';
}

/**
 * An app's own SMTP transport, as it is STORED.
 *
 * There is deliberately no `password` field here. The declaration carries a
 * plaintext `password`; platform-api seals it and stores `passwordEnc`, and
 * nothing that reads an app record back ever sees either. Keeping the stored
 * shape free of the plaintext name means a redaction that is forgotten
 * somewhere fails to compile rather than leaking.
 */
export interface AppSmtpConfig {
  host: string;
  port: number;
  /** true = implicit TLS (465). false = plain, upgraded with STARTTLS. */
  secure: boolean;
  /**
   * With `secure: false`, whether a relay without STARTTLS is refused. Absent
   * means true; false is an explicit, visible decision in the declaration.
   */
  requireTls?: boolean;
  user?: string;
  /**
   * The scrypt → AES-256-GCM envelope from `./secrets.js`, sealed with
   * SECRET_ENCRYPTION_PASSWORD (or LICENSE_ROOT_PASSWORD as its fallback).
   * Never plaintext, and never in an API response.
   */
  passwordEnc?: string;
  /** The envelope and header From ADDRESS. With its own server the app owns it. */
  from: string;
  fromName?: string;
}

/**
 * The `email` block of an app's registration payload.
 *
 * Templates are inline strings rather than URLs on purpose: mail must not
 * depend on fetching anything from a tenant at the moment it is sent.
 */
export interface AppMailConfig {
  /** Overrides MAIL_FROM_NAME for this app's mail. */
  fromName?: string;
  /**
   * The app's OWN mail server. Absent means the stack's relay and the stack's
   * from-address, exactly as before.
   *
   * This is the block that makes the rest of the per-app mail settings usable
   * on a real domain: an app living on `my-app.example.com` whose mail is submitted
   * through the platform's relay is not SPF- or DKIM-aligned for
   * `my-app.example.com`, so it lands in spam or is rejected. With its own server the
   * app owns the address too — `from` here is the envelope and header From,
   * not just a display name.
   */
  smtp?: AppSmtpConfig;
  /** Where a customer's reply goes. */
  replyTo?: string;
  /** Substituted into templates as {{brandName}} when set. */
  brandName?: string;
  /** Substituted into templates as {{supportEmail}} when set. */
  supportEmail?: string;
  /**
   * The app's own language for mail, used when neither the customer's
   * checkout nor their account names one of the four (order S3).
   */
  defaultLocale?: MailLocale;
  /** Per-key overrides. A partial one inherits the missing parts from the defaults. */
  templates?: Partial<Record<MailTemplateKey, AppTemplateOverride>>;
}

/** The part of an override in one language, or nothing. */
export function overridePart(part: LocalizedPart | undefined, lang: MailLocale): string | undefined {
  if (part === undefined || part === null) return undefined;
  if (typeof part === 'string') return part;
  const text = part[lang];
  return typeof text === 'string' && text !== '' ? text : undefined;
}

export type TemplateVars = Record<string, unknown>;

// ── The renderer ───────────────────────────────────────────────────────────

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

function lookup(vars: TemplateVars, path: string): unknown {
  if (path === '.') return vars['.'];
  let current: unknown = vars;
  for (const part of path.split('.')) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value === null || value === undefined || value === false) return false;
  if (value === '') return false;
  return true;
}

function stringify(value: unknown): string {
  if (value === null || value === undefined || value === false) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/** What one render may take: tokens read, characters written, sections open. */
const MAX_STEPS = 100_000;
const MAX_OUTPUT = 1_000_000;
const MAX_DEPTH = 100;

/**
 * A deliberately small mustache subset: `{{name}}` (escaped in HTML mode),
 * `{{&name}}` (raw), `{{#name}}…{{/name}}` (section, iterating arrays), and
 * `{{^name}}…{{/name}}` (inverted). Nothing evaluates, nothing includes a
 * file, nothing reaches outside the variables it was given — the templates are
 * operator- and tenant-supplied, and a template language with a runtime is a
 * remote code execution waiting for a careless mount.
 *
 * Throws on an unbalanced or unclosed section, which is what makes "a template
 * that fails to render falls back" a real behaviour rather than a hope.
 *
 * It is a bounded amount of work, too: every app's mails are rendered in one
 * process. A list cannot be opened inside itself, where it would multiply by
 * its own length at every level, and a render that takes more steps or grows
 * larger than any mail does is given up.
 */
export function renderTemplate(template: string, vars: TemplateVars, mode: 'html' | 'text'): string {
  const tokens = template.split(/(\{\{[#^/&]?\s*[\w.]+\s*\}\})/g);
  let index = 0;
  let steps = 0;
  let written = 0;
  let depth = 0;
  const openLists = new Set<string>();
  const tooMuch = () => new Error('Template asks for too much: it repeats, nests or writes more than a mail can hold');
  const emit = (text: string): string => {
    written += text.length;
    if (written > MAX_OUTPUT) throw tooMuch();
    return text;
  };

  function walk(stopTag: string | null): string {
    depth += 1;
    if (depth > MAX_DEPTH) throw tooMuch();
    let out = '';
    while (index < tokens.length) {
      steps += 1;
      if (steps > MAX_STEPS) throw tooMuch();
      const token = tokens[index];
      index += 1;

      const match = /^\{\{([#^/&]?)\s*([\w.]+)\s*\}\}$/.exec(token);
      if (!match) {
        out += emit(token);
        continue;
      }

      const [, sigil, name] = match;

      if (sigil === '/') {
        if (stopTag !== name) {
          throw new Error(`Template has a closing {{/${name}}} with no matching section`);
        }
        depth -= 1;
        return out;
      }

      if (sigil === '#' || sigil === '^') {
        const start = index;
        const value = lookup(vars, name);
        const shouldRender = sigil === '#' ? truthy(value) : !truthy(value);

        if (sigil === '#' && Array.isArray(value)) {
          if (openLists.has(name)) throw new Error(`Template opens the list {{#${name}}} inside itself`);
          openLists.add(name);
          let rendered = '';
          for (const item of value) {
            index = start;
            const scope: TemplateVars =
              item !== null && typeof item === 'object'
                ? { ...vars, ...(item as TemplateVars), '.': item }
                : { ...vars, '.': item };
            rendered += renderScope(scope, name);
          }
          if (value.length === 0) {
            // The section body still has to be consumed, or its text leaks out.
            index = start;
            renderScope(vars, name);
            // Nothing to emit.
          }
          openLists.delete(name);
          out += rendered;
          continue;
        }

        const body = walk(name);
        if (shouldRender) out += body;
        continue;
      }

      const value = stringify(lookup(vars, name));
      out += emit(sigil === '&' || mode === 'text' ? value : escapeHtml(value));
    }

    if (stopTag !== null) {
      throw new Error(`Template has an unclosed {{#${stopTag}}} section`);
    }
    return out;
  }

  // Re-enters `walk` with a different variable scope for one section iteration.
  function renderScope(scope: TemplateVars, stopTag: string): string {
    const saved = vars;
    vars = scope;
    try {
      return walk(stopTag);
    } finally {
      vars = saved;
    }
  }

  return walk(null);
}

// ── The built-in last resort ───────────────────────────────────────────────

/**
 * What goes out when the templates directory has been mounted over with
 * something broken or empty. Plain, short, and correct — its only job is that
 * the customer hears about the thing that happened.
 */
const BUILTIN_SUBJECTS: Record<MailLocale, Record<MailTemplateKey, string>> = {
  en: {
    'subscription.started': 'Your subscription is active',
    'subscription.renewed': 'Your subscription has renewed',
    'subscription.upgraded': 'Your plan has been upgraded',
    'subscription.downgraded': 'Your plan has been changed',
    'subscription.cancel_scheduled': 'Your subscription will not renew',
    'subscription.ended': 'Your subscription has ended',
    'payment.failed': 'Your payment could not be processed',
    'trial.ending': 'Your trial is ending soon',
    'credits.purchased': 'Your credits have been added',
    'license.issued': 'Your licence key',
    'license.renewed': 'Your renewed licence key',
    'license.expiring': 'Your licence expires soon',
    'license.grace_ending': 'Your licence grace period is ending',
    'license.bound_elsewhere': 'Your licence was presented by another installation',
    'license.released': '{{#targetPrefix}}Your licence was moved{{/targetPrefix}}{{^targetPrefix}}Your licence was released{{/targetPrefix}}',
    'subscription.renewal_upcoming': 'Your subscription renews soon',
    'subscription.cancellation_received': 'We have received your cancellation',
    'purchase.lifetime': 'Your plan is permanently unlocked',
    'subscription.changed': 'Your order: {{planName}}',
  },
  de: {
    'subscription.started': 'Ihr Abo ist aktiv',
    'subscription.renewed': 'Ihr Abo wurde verlängert',
    'subscription.upgraded': 'Ihr Plan wurde hochgestuft',
    'subscription.downgraded': 'Ihr Plan wurde geändert',
    'subscription.cancel_scheduled': 'Ihr Abo wird nicht verlängert',
    'subscription.ended': 'Ihr Abo ist beendet',
    'payment.failed': 'Ihre Zahlung konnte nicht verarbeitet werden',
    'trial.ending': 'Ihr Testzeitraum endet bald',
    'credits.purchased': 'Ihr Guthaben wurde gutgeschrieben',
    'license.issued': 'Ihr Lizenzschlüssel',
    'license.renewed': 'Ihr erneuerter Lizenzschlüssel',
    'license.expiring': 'Ihre Lizenz läuft bald ab',
    'license.grace_ending': 'Die Nachfrist Ihrer Lizenz endet',
    'license.bound_elsewhere': 'Ihre Lizenz wurde von einer anderen Installation vorgelegt',
    'license.released': '{{#targetPrefix}}Ihre Lizenz ist umgezogen{{/targetPrefix}}{{^targetPrefix}}Ihre Lizenz wurde freigegeben{{/targetPrefix}}',
    'subscription.renewal_upcoming': 'Ihr Abo verlängert sich bald',
    'subscription.cancellation_received': 'Ihre Kündigung ist eingegangen',
    'purchase.lifetime': 'Ihr Plan ist dauerhaft freigeschaltet',
    'subscription.changed': 'Ihre Bestellung: {{planName}}',
  },
  fr: {
    'subscription.started': 'Votre abonnement est actif',
    'subscription.renewed': 'Votre abonnement a été renouvelé',
    'subscription.upgraded': 'Votre plan a été amélioré',
    'subscription.downgraded': 'Votre plan a été modifié',
    'subscription.cancel_scheduled': 'Votre abonnement ne sera pas renouvelé',
    'subscription.ended': 'Votre abonnement a pris fin',
    'payment.failed': "Votre paiement n'a pas pu être traité",
    'trial.ending': "Votre période d'essai se termine bientôt",
    'credits.purchased': 'Vos crédits ont été ajoutés',
    'license.issued': 'Votre clé de licence',
    'license.renewed': 'Votre clé de licence renouvelée',
    'license.expiring': 'Votre licence expire bientôt',
    'license.grace_ending': 'Le délai de grâce de votre licence se termine',
    'license.bound_elsewhere': 'Votre licence a été présentée par une autre installation',
    'license.released': '{{#targetPrefix}}Votre licence a été transférée{{/targetPrefix}}{{^targetPrefix}}Votre licence a été libérée{{/targetPrefix}}',
    'subscription.renewal_upcoming': 'Votre abonnement sera bientôt renouvelé',
    'subscription.cancellation_received': 'Nous avons bien reçu votre résiliation',
    'purchase.lifetime': 'Votre plan est débloqué définitivement',
    'subscription.changed': 'Votre commande : {{planName}}',
  },
  es: {
    'subscription.started': 'Su suscripción está activa',
    'subscription.renewed': 'Su suscripción se ha renovado',
    'subscription.upgraded': 'Su plan se ha mejorado',
    'subscription.downgraded': 'Su plan se ha cambiado',
    'subscription.cancel_scheduled': 'Su suscripción no se renovará',
    'subscription.ended': 'Su suscripción ha finalizado',
    'payment.failed': 'No se ha podido procesar su pago',
    'trial.ending': 'Su periodo de prueba termina pronto',
    'credits.purchased': 'Se han añadido sus créditos',
    'license.issued': 'Su clave de licencia',
    'license.renewed': 'Su clave de licencia renovada',
    'license.expiring': 'Su licencia caduca pronto',
    'license.grace_ending': 'El periodo de gracia de su licencia termina',
    'license.bound_elsewhere': 'Su licencia fue presentada por otra instalación',
    'license.released': '{{#targetPrefix}}Su licencia fue trasladada{{/targetPrefix}}{{^targetPrefix}}Su licencia fue liberada{{/targetPrefix}}',
    'subscription.renewal_upcoming': 'Su suscripción se renovará pronto',
    'subscription.cancellation_received': 'Hemos recibido su cancelación',
    'purchase.lifetime': 'Su plan está desbloqueado de forma permanente',
    'subscription.changed': 'Su pedido: {{planName}}',
  },
};

const BUILTIN_BODIES: Record<MailLocale, Record<MailTemplateKey, string>> = {
  en: {
    'subscription.started': 'Your {{planName}} subscription is now active.',
    'subscription.renewed': 'Your {{planName}} subscription has renewed and runs until {{periodEnd}}.',
    'subscription.upgraded': 'Your plan is now {{planName}}.',
    'subscription.downgraded': 'Your plan is now {{planName}}.',
    'subscription.cancel_scheduled':
      'Your {{planName}} subscription has been cancelled and will keep working until {{periodEnd}}.',
    'subscription.ended': 'Your {{planName}} subscription has ended.',
    'payment.failed':
      'A payment of {{amountDisplay}} could not be processed. Please update your payment details so your subscription is not interrupted.',
    'trial.ending': 'Your trial of {{planName}} ends on {{periodEnd}}.',
    'credits.purchased': 'Your credit purchase has been added to your account.',
    'license.issued': 'Here is your {{planName}} licence key:\n\n{{licenseKey}}\n\nValid until {{expiresAt}}.',
    'license.renewed': 'Here is your renewed {{planName}} licence key:\n\n{{licenseKey}}\n\nValid until {{expiresAt}}.',
    'license.expiring': 'Your {{planName}} licence expires on {{expiresAt}}.',
    'license.grace_ending': 'Your {{planName}} licence stops working after {{graceUntil}}.',
    'license.bound_elsewhere': "Your {{planName}} licence is bound to one installation (since {{boundSince}}). Today another installation, or one that did not say which it is (an older version, or an unreadable installation id), tried to renew it and was refused. If you have moved to a new installation, move the licence to it in your account portal, with that installation's id. If you did not expect this, someone may be using a copy of your licence key: contact support.",
    'license.released': '{{#targetPrefix}}Your {{planName}} licence is now bound to installation {{targetPrefix}}…, which picks it up at its next daily check. The previous installation cannot use it any more. Moved by: {{#releasedByOperator}}the operator{{/releasedByOperator}}{{^releasedByOperator}}you{{/releasedByOperator}}.{{/targetPrefix}}{{^targetPrefix}}Your {{planName}} licence is no longer bound to the installation it was used on. The next installation that renews it takes it over; the previous one cannot take it back until you release it again. Released by: {{#releasedByOperator}}the operator{{/releasedByOperator}}{{^releasedByOperator}}you{{/releasedByOperator}}.{{/targetPrefix}}',
    'subscription.renewal_upcoming':
      'Your {{planName}} subscription renews on {{periodEnd}} for {{amountDisplay}}. If you do nothing, it renews automatically: your silence counts as agreement. Until {{periodEnd}} you can cancel free of charge.{{#cancelUrl}}\n\nTo cancel before then: {{cancelUrl}}{{/cancelUrl}}',
    'subscription.cancellation_received':
      'We received your cancellation on {{receivedAt}}.{{#contracts}}\n\n{{planName}}: ends on {{endsAt}}.{{/contracts}}{{#notFound}}\n\nWe will check it and get back to you.{{/notFound}}',
    'purchase.lifetime':
      'Your {{planName}} plan is permanently unlocked. Nothing renews.{{#refundDisplay}}\n\nYour subscription ended with this purchase. The unused rest of its paid term, {{refundDisplay}}, has been refunded to your original payment method.{{/refundDisplay}}{{#storeName}}\n\nYour subscription through {{storeName}} is not ended by this purchase. Please cancel it in {{storeName}}; it then runs until the end of its term{{#storeUntil}} on {{storeUntil}}{{/storeUntil}}.{{/storeName}}',
    'subscription.changed':
      'Your plan at {{appName}} has been changed{{#previousPlanName}} from {{previousPlanName}}{{/previousPlanName}} to {{planName}}: {{amountDisplay}} {{#yearly}}per year{{/yearly}}{{^yearly}}per month{{/yearly}}.{{#chargedDisplay}} Charged today: {{chargedDisplay}}.{{/chargedDisplay}}{{#creditDisplay}} Credited to your next invoices: {{creditDisplay}}.{{/creditDisplay}}',
  },
  de: {
    'subscription.started': 'Ihr Abo {{planName}} ist jetzt aktiv.',
    'subscription.renewed': 'Ihr Abo {{planName}} wurde verlängert und läuft bis {{periodEnd}}.',
    'subscription.upgraded': 'Ihr Plan ist jetzt {{planName}}.',
    'subscription.downgraded': 'Ihr Plan ist jetzt {{planName}}.',
    'subscription.cancel_scheduled':
      'Ihr Abo {{planName}} ist gekündigt und läuft noch bis {{periodEnd}}.',
    'subscription.ended': 'Ihr Abo {{planName}} ist beendet.',
    'payment.failed':
      'Eine Zahlung über {{amountDisplay}} konnte nicht verarbeitet werden. Bitte aktualisieren Sie Ihre Zahlungsdaten, damit Ihr Abo nicht unterbrochen wird.',
    'trial.ending': 'Ihr Testzeitraum für {{planName}} endet am {{periodEnd}}.',
    'credits.purchased': 'Ihr gekauftes Guthaben wurde Ihrem Konto gutgeschrieben.',
    'license.issued': 'Hier ist Ihr Lizenzschlüssel für {{planName}}:\n\n{{licenseKey}}\n\nGültig bis {{expiresAt}}.',
    'license.renewed': 'Hier ist Ihr erneuerter Lizenzschlüssel für {{planName}}:\n\n{{licenseKey}}\n\nGültig bis {{expiresAt}}.',
    'license.expiring': 'Ihre Lizenz für {{planName}} läuft am {{expiresAt}} ab.',
    'license.grace_ending': 'Ihre Lizenz für {{planName}} funktioniert nach dem {{graceUntil}} nicht mehr.',
    'license.bound_elsewhere': 'Ihre {{planName}}-Lizenz ist an eine Installation gebunden (seit {{boundSince}}). Heute hat eine andere Installation, oder eine, die nicht angegeben hat, welche sie ist (eine ältere Version oder eine unlesbare Installations-ID), versucht, sie zu erneuern, und wurde abgewiesen. Wenn Sie auf eine neue Installation umgezogen sind, ziehen Sie die Lizenz im Kundenportal mit der ID dieser Installation dorthin um. Wenn Sie damit nicht gerechnet haben, verwendet möglicherweise jemand eine Kopie Ihres Lizenzschlüssels: Wenden Sie sich an den Support.',
    'license.released': '{{#targetPrefix}}Ihre {{planName}}-Lizenz ist jetzt an die Installation {{targetPrefix}}… gebunden, die sie bei ihrer nächsten täglichen Prüfung übernimmt. Die bisherige Installation kann sie nicht mehr verwenden. Umgezogen durch: {{#releasedByOperator}}den Betreiber{{/releasedByOperator}}{{^releasedByOperator}}Sie{{/releasedByOperator}}.{{/targetPrefix}}{{^targetPrefix}}Ihre {{planName}}-Lizenz ist nicht mehr an die bisherige Installation gebunden. Die nächste Installation, die sie erneuert, übernimmt sie; die bisherige kann sie erst nach einer erneuten Freigabe zurückbekommen. Freigegeben durch: {{#releasedByOperator}}den Betreiber{{/releasedByOperator}}{{^releasedByOperator}}Sie{{/releasedByOperator}}.{{/targetPrefix}}',
    'subscription.renewal_upcoming':
      'Ihr Abo {{planName}} verlängert sich am {{periodEnd}} für {{amountDisplay}}. Wenn Sie nichts unternehmen, verlängert es sich automatisch: Ihr Schweigen gilt als Zustimmung. Bis zum {{periodEnd}} können Sie kostenlos kündigen.{{#cancelUrl}}\n\nKündigen bis dahin: {{cancelUrl}}{{/cancelUrl}}',
    'subscription.cancellation_received':
      'Ihre Kündigung ist am {{receivedAt}} bei uns eingegangen.{{#contracts}}\n\n{{planName}}: endet am {{endsAt}}.{{/contracts}}{{#notFound}}\n\nWir prüfen sie und melden uns bei Ihnen.{{/notFound}}',
    'purchase.lifetime':
      'Ihr Plan {{planName}} ist dauerhaft freigeschaltet. Es verlängert sich nichts.{{#refundDisplay}}\n\nIhr Abonnement endet mit diesem Kauf. Der nicht genutzte Rest seiner bezahlten Laufzeit, {{refundDisplay}}, wurde auf Ihr ursprüngliches Zahlungsmittel erstattet.{{/refundDisplay}}{{#storeName}}\n\nIhr Abonnement über {{storeName}} wird durch diesen Kauf nicht beendet. Bitte kündigen Sie es in {{storeName}}; es läuft dann bis zum Ende seiner Laufzeit{{#storeUntil}} am {{storeUntil}}{{/storeUntil}}.{{/storeName}}',
    'subscription.changed':
      'Ihr Tarif bei {{appName}} wurde{{#previousPlanName}} von {{previousPlanName}}{{/previousPlanName}} auf {{planName}} geändert: {{amountDisplay}} {{#yearly}}pro Jahr{{/yearly}}{{^yearly}}pro Monat{{/yearly}}.{{#chargedDisplay}} Heute berechnet: {{chargedDisplay}}.{{/chargedDisplay}}{{#creditDisplay}} Gutschrift für Ihre nächsten Rechnungen: {{creditDisplay}}.{{/creditDisplay}}',
  },
  fr: {
    'subscription.started': 'Votre abonnement {{planName}} est désormais actif.',
    'subscription.renewed': "Votre abonnement {{planName}} a été renouvelé et court jusqu'au {{periodEnd}}.",
    'subscription.upgraded': 'Votre plan est désormais {{planName}}.',
    'subscription.downgraded': 'Votre plan est désormais {{planName}}.',
    'subscription.cancel_scheduled':
      "Votre abonnement {{planName}} a été résilié et reste actif jusqu'au {{periodEnd}}.",
    'subscription.ended': 'Votre abonnement {{planName}} a pris fin.',
    'payment.failed':
      "Un paiement de {{amountDisplay}} n'a pas pu être traité. Veuillez mettre à jour vos informations de paiement afin que votre abonnement ne soit pas interrompu.",
    'trial.ending': "Votre période d'essai de {{planName}} se termine le {{periodEnd}}.",
    'credits.purchased': 'Vos crédits achetés ont été ajoutés à votre compte.',
    'license.issued': "Voici votre clé de licence {{planName}} :\n\n{{licenseKey}}\n\nValable jusqu'au {{expiresAt}}.",
    'license.renewed': "Voici votre clé de licence {{planName}} renouvelée :\n\n{{licenseKey}}\n\nValable jusqu'au {{expiresAt}}.",
    'license.expiring': 'Votre licence {{planName}} expire le {{expiresAt}}.',
    'license.grace_ending': 'Votre licence {{planName}} cessera de fonctionner après le {{graceUntil}}.',
    'license.bound_elsewhere': "Votre licence {{planName}} est liée à une installation (depuis le {{boundSince}}). Aujourd'hui, une autre installation, ou une installation qui n'a pas indiqué laquelle elle est (une version plus ancienne, ou un identifiant d'installation illisible), a tenté de la renouveler et a été refusée. Si vous êtes passé à une nouvelle installation, transférez-y la licence dans votre espace client, avec l'identifiant de cette installation. Si vous ne vous y attendiez pas, quelqu'un utilise peut-être une copie de votre clé de licence : contactez le support.",
    'license.released': "{{#targetPrefix}}Votre licence {{planName}} est désormais liée à l'installation {{targetPrefix}}…, qui la reprend lors de sa prochaine vérification quotidienne. L'installation précédente ne peut plus l'utiliser. Transférée par : {{#releasedByOperator}}l'opérateur{{/releasedByOperator}}{{^releasedByOperator}}vous{{/releasedByOperator}}.{{/targetPrefix}}{{^targetPrefix}}Votre licence {{planName}} n'est plus liée à l'installation sur laquelle elle était utilisée. La prochaine installation qui la renouvelle la reprend ; la précédente ne peut pas la récupérer tant que vous ne la libérez pas à nouveau. Libérée par : {{#releasedByOperator}}l'opérateur{{/releasedByOperator}}{{^releasedByOperator}}vous{{/releasedByOperator}}.{{/targetPrefix}}",
    'subscription.renewal_upcoming':
      "Votre abonnement {{planName}} sera renouvelé le {{periodEnd}} pour {{amountDisplay}}. Si vous ne faites rien, il est renouvelé automatiquement : votre silence vaut acceptation. Jusqu'au {{periodEnd}}, vous pouvez résilier sans frais.{{#cancelUrl}}\n\nPour résilier d'ici là : {{cancelUrl}}{{/cancelUrl}}",
    'subscription.cancellation_received':
      'Nous avons reçu votre résiliation le {{receivedAt}}.{{#contracts}}\n\n{{planName}} : prend fin le {{endsAt}}.{{/contracts}}{{#notFound}}\n\nNous allons la vérifier et revenir vers vous.{{/notFound}}',
    'purchase.lifetime':
      "Votre plan {{planName}} est débloqué définitivement. Rien n'est renouvelé.{{#refundDisplay}}\n\nVotre abonnement prend fin avec cet achat. La partie non utilisée de sa période payée, {{refundDisplay}}, a été remboursée sur votre moyen de paiement d'origine.{{/refundDisplay}}{{#storeName}}\n\nVotre abonnement via {{storeName}} n'est pas résilié par cet achat : résiliez-le dans {{storeName}} ; il court alors jusqu'à la fin de sa période{{#storeUntil}}, le {{storeUntil}}{{/storeUntil}}.{{/storeName}}",
    'subscription.changed':
      'Votre formule chez {{appName}} a été modifiée{{#previousPlanName}} de {{previousPlanName}}{{/previousPlanName}} à {{planName}} : {{amountDisplay}} {{#yearly}}par an{{/yearly}}{{^yearly}}par mois{{/yearly}}.{{#chargedDisplay}} Facturé aujourd’hui : {{chargedDisplay}}.{{/chargedDisplay}}{{#creditDisplay}} Avoir sur vos prochaines factures : {{creditDisplay}}.{{/creditDisplay}}',
  },
  es: {
    'subscription.started': 'Su suscripción {{planName}} ya está activa.',
    'subscription.renewed': 'Su suscripción {{planName}} se ha renovado y dura hasta el {{periodEnd}}.',
    'subscription.upgraded': 'Su plan ahora es {{planName}}.',
    'subscription.downgraded': 'Su plan ahora es {{planName}}.',
    'subscription.cancel_scheduled':
      'Su suscripción {{planName}} se ha cancelado y seguirá funcionando hasta el {{periodEnd}}.',
    'subscription.ended': 'Su suscripción {{planName}} ha finalizado.',
    'payment.failed':
      'No se ha podido procesar un pago de {{amountDisplay}}. Actualice sus datos de pago para que su suscripción no se interrumpa.',
    'trial.ending': 'Su periodo de prueba de {{planName}} termina el {{periodEnd}}.',
    'credits.purchased': 'Los créditos que ha comprado se han añadido a su cuenta.',
    'license.issued': 'Aquí tiene su clave de licencia de {{planName}}:\n\n{{licenseKey}}\n\nVálida hasta el {{expiresAt}}.',
    'license.renewed': 'Aquí tiene su clave de licencia renovada de {{planName}}:\n\n{{licenseKey}}\n\nVálida hasta el {{expiresAt}}.',
    'license.expiring': 'Su licencia de {{planName}} caduca el {{expiresAt}}.',
    'license.grace_ending': 'Su licencia de {{planName}} dejará de funcionar después del {{graceUntil}}.',
    'license.bound_elsewhere': 'Su licencia de {{planName}} está vinculada a una instalación (desde el {{boundSince}}). Hoy otra instalación, o una que no indicó cuál es (una versión anterior o un identificador de instalación ilegible), intentó renovarla y fue rechazada. Si se ha trasladado a una nueva instalación, traslade la licencia a ella en su portal de cliente, con el identificador de esa instalación. Si no lo esperaba, es posible que alguien esté usando una copia de su clave de licencia: póngase en contacto con el soporte.',
    'license.released': '{{#targetPrefix}}Su licencia de {{planName}} está ahora vinculada a la instalación {{targetPrefix}}…, que la asume en su próxima comprobación diaria. La instalación anterior ya no puede usarla. Trasladada por: {{#releasedByOperator}}el operador{{/releasedByOperator}}{{^releasedByOperator}}usted{{/releasedByOperator}}.{{/targetPrefix}}{{^targetPrefix}}Su licencia de {{planName}} ya no está vinculada a la instalación en la que se usaba. La próxima instalación que la renueve la asume; la anterior no puede recuperarla hasta que usted la libere de nuevo. Liberada por: {{#releasedByOperator}}el operador{{/releasedByOperator}}{{^releasedByOperator}}usted{{/releasedByOperator}}.{{/targetPrefix}}',
    'subscription.renewal_upcoming':
      'Su suscripción {{planName}} se renovará el {{periodEnd}} por {{amountDisplay}}. Si no hace nada, se renovará automáticamente: su silencio se considerará aceptación. Hasta el {{periodEnd}} puede cancelarla sin coste.{{#cancelUrl}}\n\nPara cancelarla antes: {{cancelUrl}}{{/cancelUrl}}',
    'subscription.cancellation_received':
      'Hemos recibido su cancelación el {{receivedAt}}.{{#contracts}}\n\n{{planName}}: finaliza el {{endsAt}}.{{/contracts}}{{#notFound}}\n\nLa revisaremos y nos pondremos en contacto con usted.{{/notFound}}',
    'purchase.lifetime':
      'Su plan {{planName}} está desbloqueado de forma permanente. No se renueva nada.{{#refundDisplay}}\n\nSu suscripción finaliza con esta compra. La parte no utilizada de su periodo pagado, {{refundDisplay}}, se ha reembolsado a su medio de pago original.{{/refundDisplay}}{{#storeName}}\n\nSu suscripción a través de {{storeName}} no finaliza con esta compra: cancélela en {{storeName}}; seguirá vigente hasta el final de su periodo{{#storeUntil}}, el {{storeUntil}}{{/storeUntil}}.{{/storeName}}',
    'subscription.changed':
      'Su plan en {{appName}} se ha cambiado{{#previousPlanName}} de {{previousPlanName}}{{/previousPlanName}} a {{planName}}: {{amountDisplay}} {{#yearly}}al año{{/yearly}}{{^yearly}}al mes{{/yearly}}.{{#chargedDisplay}} Cobrado hoy: {{chargedDisplay}}.{{/chargedDisplay}}{{#creditDisplay}} Abono para sus próximas facturas: {{creditDisplay}}.{{/creditDisplay}}',
  },
};

const BUILTIN_FRAME: Record<MailLocale, { hello: string }> = {
  en: { hello: 'Hello' },
  de: { hello: 'Hallo' },
  fr: { hello: 'Bonjour' },
  es: { hello: 'Hola' },
};

function builtinTemplate(key: MailTemplateKey, lang: MailLocale = 'en'): MailTemplateSource {
  const body = BUILTIN_BODIES[lang][key];
  const hello = BUILTIN_FRAME[lang].hello;
  return {
    subject: BUILTIN_SUBJECTS[lang][key],
    text: `${hello}{{#holderName}} {{holderName}}{{/holderName}},\n\n${body}\n\n-- {{brandName}}`,
    html:
      `<p>${hello}{{#holderName}} {{holderName}}{{/holderName}},</p>` +
      body
        .split('\n\n')
        .map((paragraph) => `<p>${paragraph.replace(/\n/g, '<br>')}</p>`)
        .join('') +
      '<p>-- {{brandName}}</p>',
  };
}

// ── The store ──────────────────────────────────────────────────────────────

interface CachedFile {
  content: string | null;
  mtimeMs: number;
  checkedAt: number;
}

/** How long a file's contents are trusted before its mtime is re-checked. */
const CACHE_TTL_MS = 10_000;

/**
 * Reads the stack defaults off disk and resolves a mail through the layers.
 *
 * Files are cached but re-stat'd every ten seconds, so an operator who edits a
 * mounted template sees the change without restarting the service — which is
 * most of the point of the mount.
 */
export class MailTemplateStore {
  private readonly cache = new Map<string, CachedFile>();

  constructor(
    private readonly dir: string,
    private readonly logger: Logger,
  ) {}

  /**
   * The stack defaults for a key in one language: `<key>.<lang>.*` first, the
   * unsuffixed (English) file for any part that language does not have.
   */
  loadDefault(key: MailTemplateKey, lang: MailLocale = 'en'): Partial<MailTemplateSource> {
    const pick = (suffix: string): string | null =>
      (lang !== 'en' ? this.readFile(`${key}.${lang}${suffix}`) : null) ?? this.readFile(`${key}${suffix}`);
    return {
      subject: pick('.subject.txt')?.trim() ?? undefined,
      html: pick('.html') ?? undefined,
      text: pick('.txt') ?? undefined,
    };
  }

  private readFile(name: string): string | null {
    const now = Date.now();
    const cached = this.cache.get(name);
    if (cached && now - cached.checkedAt < CACHE_TTL_MS) return cached.content;

    const path = join(this.dir, name);
    try {
      const stat = statSync(path);
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        cached.checkedAt = now;
        return cached.content;
      }
      const content = readFileSync(path, 'utf8');
      this.cache.set(name, { content, mtimeMs: stat.mtimeMs, checkedAt: now });
      return content;
    } catch {
      this.cache.set(name, { content: null, mtimeMs: 0, checkedAt: now });
      return null;
    }
  }

  /**
   * Wrap a rendered body in the shared layout, when one is present.
   *
   * The layout is applied AFTER the body renders, and its own failure is not
   * allowed to cost the mail: a body with no frame still says what happened.
   */
  private applyLayout(body: string, vars: TemplateVars, mode: 'html' | 'text', lang: MailLocale = 'en'): string {
    const ext = mode === 'html' ? 'html' : 'txt';
    const layout = (lang !== 'en' ? this.readFile(`_layout.${lang}.${ext}`) : null) ?? this.readFile(`_layout.${ext}`);
    if (!layout) return body;
    try {
      const out = renderTemplate(layout, { ...vars, body }, mode);
      return out.trim() ? out : body;
    } catch (err) {
      this.logger.warn({ err, mode }, 'Mail layout failed to render; sending the body unwrapped');
      return body;
    }
  }

  /**
   * Resolve and render one mail.
   *
   * The app's override is tried first, then the files, then the built-in. Each
   * layer is completed by the one below it — an app that supplies only a
   * subject keeps the default bodies — and any layer that throws or produces
   * an empty part is discarded whole, so a half-rendered mail never goes out.
   */
  render(
    key: MailTemplateKey,
    vars: TemplateVars,
    appConfig?: AppMailConfig,
    lang: MailLocale = 'en',
    /**
     * Content the law requires in this mail (order S22: the contract
     * documents), appended to the body of WHICHEVER layer renders — an app's
     * own template included, so no override can drop it.
     */
    appendix?: { html: string; text: string },
  ): RenderedMail {
    const fileDefaults = this.loadDefault(key, lang);
    const builtin = builtinTemplate(key, lang);
    const raw = appConfig?.templates?.[key];
    // The app's override in THIS language. A per-language map that does not
    // name it contributes nothing, so the stack's own wording in the reader's
    // language fills that part instead of the app's text in another.
    const appOverride = raw
      ? { subject: overridePart(raw.subject, lang), html: overridePart(raw.html, lang), text: overridePart(raw.text, lang) }
      : undefined;
    vars = { ...vars, lang };

    const layers: Array<{ origin: RenderedMail['origin']; source: MailTemplateSource }> = [];

    if (appOverride && (appOverride.subject || appOverride.html || appOverride.text)) {
      layers.push({
        origin: 'app',
        source: {
          subject: appOverride.subject ?? fileDefaults.subject ?? builtin.subject,
          html: appOverride.html ?? fileDefaults.html ?? builtin.html,
          text: appOverride.text ?? fileDefaults.text ?? builtin.text,
        },
      });
    }

    layers.push({
      origin: 'defaults',
      source: {
        subject: fileDefaults.subject ?? builtin.subject,
        html: fileDefaults.html ?? builtin.html,
        text: fileDefaults.text ?? builtin.text,
      },
    });

    layers.push({ origin: 'builtin', source: builtin });

    for (const layer of layers) {
      try {
        const subject = renderTemplate(layer.source.subject, vars, 'text').trim();
        let html = renderTemplate(layer.source.html, vars, 'html');
        let text = renderTemplate(layer.source.text, vars, 'text');

        if (!subject || !html.trim() || !text.trim()) {
          throw new Error('Template rendered an empty subject or body part');
        }
        if (appendix) {
          // Inside the app's own <body> when it sent a whole document.
          html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${appendix.html}</body>`) : `${html}${appendix.html}`;
          text = `${text.replace(/\s+$/, '')}${appendix.text}
`;
        }

        return {
          origin: layer.origin,
          subject,
          // The layout is a property of the stack's own defaults; an app that
          // supplied its own HTML gets exactly the HTML it supplied.
          html: layer.origin === 'app' && appOverride?.html ? html : this.applyLayout(html, vars, 'html', lang),
          text: layer.origin === 'app' && appOverride?.text ? text : this.applyLayout(text, vars, 'text', lang),
        };
      } catch (err) {
        this.logger.error(
          { err, key, layer: layer.origin },
          'Mail template failed to render; falling back to the layer beneath it',
        );
      }
    }

    // Unreachable: the built-in has no variables that can be absent and no
    // sections to leave unclosed. Kept so the type is honest.
    throw new Error(`No usable template for ${key}`);
  }
}
