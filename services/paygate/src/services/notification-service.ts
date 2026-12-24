import { eq, and } from 'drizzle-orm';
import { apps, billingConfig, mailDeliveries } from '@saas-stack/db';
import type { PaygateDb, PlatformDb } from '@saas-stack/db';
import { MailerNotConfiguredError, normalizeMailLocale, operatorIdentity, resolveLegalUrls } from '@saas-stack/shared';
import type {
  AppMailConfig,
  Logger,
  MailLocale,
  MailTemplateKey,
  MailTemplateStore,
  TemplateVars,
} from '@saas-stack/shared';
import type { PaygateConfig } from '../config.js';
import type { AppMailerRegistry } from './app-mailer-registry.js';
import type { CustomerSettingsService } from './customer-settings.js';
import type { ContractDocuments, ContractKind } from './contract-documents.js';

/**
 * Transactional mail, one entry point for the whole catalogue.
 *
 * Everything the stack says about money and licences goes through `notify`.
 * Three properties matter more than anything else here, and each is enforced
 * rather than hoped for:
 *
 * - **It never throws.** A mail failing must not turn a paid renewal into a
 *   failed webhook the provider retries forever. Failures are logged and
 *   recorded, and the billing path continues.
 * - **It never sends twice.** `mail_deliveries` is claimed before the SMTP
 *   conversation, keyed on something that identifies the event (the provider's
 *   event id) or the deadline (for a reminder). A retried webhook re-runs the
 *   handler and mails nothing.
 * - **It never drops a mail because a template is bad.** Template resolution
 *   falls through the app override, the stack defaults on disk, and a built-in
 *   that no mount can remove.
 */

export interface Recipient {
  name: string;
  email: string | null;
  /** The Keycloak `locale` attribute, when the account has one. */
  locale?: string | null;
}

export interface NotifyInput {
  key: MailTemplateKey;
  appId: string;
  userId: string;
  /**
   * What makes "the same mail" the same. A provider event id for an
   * event-driven mail; the deadline being warned about for a reminder.
   */
  dedupeKey: string;
  /** Template variables specific to this mail. Common ones are added here. */
  vars?: TemplateVars;
  /** Supply it when the caller already knows who the mail is for. */
  recipient?: Recipient;
  /**
   * The language the person was using when they caused this mail — the
   * cancellation page they filled in. Wins over everything stored, because
   * it is what they are reading right now.
   */
  locale?: string;
  /**
   * Nobody knows whether the person at this address has anything to do with
   * the app: somebody typed it. The mail is the stack's own then, in its own
   * name: no template, name or address the app declared goes into it.
   */
  toStranger?: boolean;
  /**
   * This mail confirms a contract (order S22): the terms in the accepted
   * version, the withdrawal instructions and form, and the consent to the
   * immediate start go with it, whatever template renders.
   */
  contract?: { kind: ContractKind };
}

export type NotifyResult = 'sent' | 'duplicate' | 'no_recipient' | 'not_configured' | 'failed';

interface AppMailContext {
  appName: string;
  mail: AppMailConfig;
  supportEmail?: string;
  portalUrl?: string;
}

/** App context is read per mail; a short cache keeps a burst of webhooks cheap. */
const APP_CONTEXT_TTL_MS = 30_000;

/**
 * The Intl locale a mail language formats with. English mail keeps the
 * day-month-year order it always had (en-GB), not the US month-first one.
 */
const INTL_LOCALE: Record<MailLocale, string> = { en: 'en-GB', de: 'de-DE', fr: 'fr-FR', es: 'es-ES' };

/** A date a person reads, in their language, not an ISO timestamp. Both are offered to templates. */
export function humanDate(date: Date, lang: MailLocale = 'en'): string {
  return date.toLocaleDateString(INTL_LOCALE[lang], {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** A date with the time and its zone: when a cancellation was received. */
export function humanDateTime(date: Date, lang: MailLocale = 'en'): string {
  return date.toLocaleString(INTL_LOCALE[lang], {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  });
}

/** Money as the reader writes it: "49,99 €" in German, "€49.99" in English. */
export function humanMoney(amount: string | number, currency: string, lang: MailLocale = 'en'): string {
  const value = typeof amount === 'number' ? amount : Number.parseFloat(amount);
  if (!Number.isFinite(value) || !currency) return `${amount} ${currency}`.trim();
  try {
    return new Intl.NumberFormat(INTL_LOCALE[lang], { style: 'currency', currency }).format(value);
  } catch {
    return `${amount} ${currency}`;
  }
}

/**
 * A name the app declared per language — a plan, a credit type — carried
 * into the template vars as itself and resolved only once the mail's
 * language is known. Stringifies to English, so a caller that prints it
 * anywhere else still gets a name rather than "[object Object]".
 */
export class LocalizedName {
  constructor(
    readonly names: Record<string, string> | null | undefined,
    readonly fallback: string,
  ) {}

  in(lang: MailLocale): string {
    const map = this.names ?? {};
    return map[lang] ?? map.en ?? Object.values(map)[0] ?? this.fallback;
  }

  toString(): string {
    return this.in('en');
  }
}

/** Template vars that carry a date AND a time. */
const DATETIME_VARS = new Set(['receivedAt']);

/**
 * The vars a caller built, in the reader's language: every `LocalizedName`
 * resolved, every `<x>Iso` date re-rendered as `<x>` in that language (the
 * callers compute English through `dateVars`), and `amountDisplay` beside an
 * `amount` + `currency` pair. Walks arrays and plain objects one level down,
 * which is where per-item fields like `contracts[].endsAt` live.
 */
export function localizeVars(vars: TemplateVars, lang: MailLocale, depth = 0): TemplateVars {
  const out: TemplateVars = {};
  for (const [key, value] of Object.entries(vars)) {
    out[key] = localizeValue(value, lang, depth);
  }
  for (const [key, value] of Object.entries(vars)) {
    if (key.endsWith('Iso') && typeof value === 'string') {
      const base = key.slice(0, -3);
      const date = new Date(value);
      if (base && !Number.isNaN(date.getTime())) {
        out[base] = DATETIME_VARS.has(base) ? humanDateTime(date, lang) : humanDate(date, lang);
      }
    }
  }
  if (out.amountDisplay === undefined && typeof out.currency === 'string') {
    // `paidAmount` is what the credit receipt has always been handed.
    const amount = out.amount ?? out.paidAmount;
    if (amount !== undefined) out.amountDisplay = humanMoney(amount as string, out.currency, lang);
  }
  // A refund the stack made (S11: the unused rest of a German annual term).
  if (out.refundDisplay === undefined && out.refundAmount !== undefined && typeof out.refundCurrency === 'string') {
    out.refundDisplay = humanMoney(out.refundAmount as string, out.refundCurrency, lang);
  }
  // A plan change's order confirmation: what it charged at once, or credited.
  if (typeof out.currency === 'string') {
    if (out.chargedDisplay === undefined && out.chargedAmount !== undefined) {
      out.chargedDisplay = humanMoney(out.chargedAmount as string, out.currency, lang);
    }
    if (out.creditDisplay === undefined && out.creditAmount !== undefined) {
      out.creditDisplay = humanMoney(out.creditAmount as string, out.currency, lang);
    }
  }
  // Templates test a cycle with a section, which needs a boolean.
  if (depth === 0 && out.yearly === undefined && typeof out.billingCycle === 'string') {
    out.yearly = out.billingCycle === 'yearly';
  }
  return out;
}

function localizeValue(value: unknown, lang: MailLocale, depth: number): unknown {
  if (value instanceof LocalizedName) return value.in(lang);
  if (depth >= 2) return value;
  if (Array.isArray(value)) return value.map((item) => localizeValue(item, lang, depth + 1));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return localizeVars(value as TemplateVars, lang, depth + 1);
  }
  return value;
}

export function daysUntil(date: Date, from: Date = new Date()): number {
  return Math.ceil((date.getTime() - from.getTime()) / 86_400_000);
}

/** `periodEnd` for humans, `periodEndIso` for anything machine-shaped. */
export function dateVars(prefix: string, date: Date | null | undefined): TemplateVars {
  if (!date) return {};
  return { [prefix]: humanDate(date), [`${prefix}Iso`]: date.toISOString() };
}

function localeMap(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, string>;
}

export class NotificationService {
  private readonly appContextCache = new Map<string, { at: number; value: AppMailContext }>();

  constructor(
    private readonly db: PaygateDb,
    private readonly platformDb: PlatformDb,
    private readonly config: PaygateConfig,
    private readonly mailers: AppMailerRegistry,
    private readonly templates: MailTemplateStore,
    private readonly logger: Logger,
    /** The checkout language a customer chose — the first source of a mail's language. */
    private readonly customerSettings?: CustomerSettingsService,
    /** What a contract confirmation carries (order S22). */
    private readonly contractDocuments?: ContractDocuments,
  ) {}

  /**
   * THE LANGUAGE A MAIL IS WRITTEN IN (order S3), first hit wins, each
   * reduced to one of the four the stack ships (`de-AT` -> `de`; a language
   * it does not ship falls through to the next source, not to English):
   *
   *   0. the page the person is on right now, when the caller knows it;
   *   1. the language of their checkout, remembered for this app;
   *   2. the `locale` attribute on their account;
   *   3. the app's `email.defaultLocale`;
   *   4. English.
   */
  async mailLocale(input: Pick<NotifyInput, 'appId' | 'userId' | 'locale'>, recipient: Recipient, mail: AppMailConfig): Promise<MailLocale> {
    const explicit = normalizeMailLocale(input.locale);
    if (explicit) return explicit;
    const remembered = normalizeMailLocale(this.customerSettings ? await this.customerSettings.locale(input.appId, input.userId) : null);
    if (remembered) return remembered;
    return normalizeMailLocale(recipient.locale) ?? normalizeMailLocale(mail.defaultLocale) ?? 'en';
  }

  /**
   * Whether the STACK relay is configured. An app with its own transport can
   * send while this is false, and an app without one cannot send while it is —
   * which is why the per-mail decision is made against the resolved transport
   * in `send`, not against this.
   */
  get configured(): boolean {
    return this.mailers.stack.configured;
  }

  /**
   * Forget everything cached about one app: its mail settings and the
   * transport built from them. Called when its record changes, so a corrected
   * SMTP password takes effect on the next mail rather than at the next TTL.
   */
  invalidateApp(appId: string): void {
    this.appContextCache.delete(appId);
    this.mailers.invalidate(appId);
  }

  /**
   * Send one mail from the catalogue. Never throws.
   *
   * The return value says what actually happened, so a caller that cares (the
   * reminder sweep, the tests) can tell "already sent" from "no address" from
   * "the relay refused it" — three outcomes a boolean would flatten into one.
   */
  async notify(input: NotifyInput): Promise<NotifyResult> {
    try {
      return await this.send(input);
    } catch (err) {
      this.logger.error(
        { err, key: input.key, appId: input.appId, userId: input.userId },
        'Transactional mail failed unexpectedly; the billing path is unaffected',
      );
      return 'failed';
    }
  }

  private async send(input: NotifyInput): Promise<NotifyResult> {
    const recipient = input.recipient ?? (await this.resolveRecipient(input.appId, input.userId));

    if (!recipient.email) {
      this.logger.warn(
        { key: input.key, appId: input.appId, userId: input.userId },
        'No email address for this user, so nothing was sent',
      );
      return 'no_recipient';
    }

    // Which relay this app's mail is submitted through, decided BEFORE the
    // claim, because an app with its own server can send while the stack has
    // no relay at all — and an app whose own server is unusable must not send
    // through the stack's.
    const declared = await this.appContext(input.appId);
    const context: AppMailContext = input.toStranger
      ? { appName: input.appId, mail: { defaultLocale: declared.mail.defaultLocale } }
      : declared;
    const transport = this.mailers.resolve(input.appId, declared.mail.smtp);

    if (transport.kind === 'broken') {
      this.logger.error(
        {
          key: input.key,
          appId: input.appId,
          userId: input.userId,
          smtpHost: transport.host,
          reason: transport.reason,
        },
        "This app declared its OWN mail transport and it is unusable, so this mail was NOT sent. " +
          "It is deliberately not sent through the stack's relay instead: that would submit mail " +
          "from the app's address through a server not authorised for its domain.",
      );
      return 'failed';
    }

    if (!transport.mailer.configured) {
      this.logger.warn(
        { key: input.key, appId: input.appId, userId: input.userId },
        'No SMTP relay configured (MAIL_SMTP_HOST / MAIL_FROM) — this mail was NOT sent',
      );
      return 'not_configured';
    }

    // Claim first. Two workers processing the same retried webhook race here,
    // and exactly one of them wins the insert.
    const claimed = await this.db
      .insert(mailDeliveries)
      .values({
        appId: input.appId,
        userId: input.userId,
        templateKey: input.key,
        dedupeKey: input.dedupeKey,
        recipient: recipient.email,
        status: 'claimed',
      })
      .onConflictDoNothing({
        target: [
          mailDeliveries.appId,
          mailDeliveries.userId,
          mailDeliveries.templateKey,
          mailDeliveries.dedupeKey,
        ],
      })
      .returning({ id: mailDeliveries.id });

    if (claimed.length === 0) {
      this.logger.debug(
        { key: input.key, appId: input.appId, userId: input.userId, dedupeKey: input.dedupeKey },
        'This mail has already been sent; not sending it again',
      );
      return 'duplicate';
    }
    const deliveryId = claimed[0].id;

    // WHO IS SENDING, IN LAW. An app may brand the mail (`brandName`) and
    // answer replies (`supportEmail`), but the entity behind the platform is
    // the operator's, and the footer names it on every mail regardless of
    // which app the mail is about. Configuration, never a string in a
    // template: the next operator is not this one.
    const operator = operatorIdentity(this.config);
    const legal = resolveLegalUrls(this.config, this.config.PORTAL_PUBLIC_URL);

    const lang = await this.mailLocale(input, recipient, context.mail);

    const vars: TemplateVars = localizeVars({
      brandName: context.mail.brandName ?? this.config.BRAND_NAME,
      appName: context.appName,
      appId: input.appId,
      holderName: recipient.name,
      email: recipient.email,
      supportEmail: context.mail.supportEmail ?? context.supportEmail ?? '',
      portalUrl: context.portalUrl ?? '',
      year: new Date().getUTCFullYear(),
      legalName: operator.legalName,
      legalAddress: operator.address,
      legalAddressLines: operator.addressLines,
      legalEmail: operator.email,
      imprintUrl: legal.imprint,
      privacyUrl: legal.privacy,
      termsUrl: legal.terms,
      ...(input.vars ?? {}),
    }, lang);

    const contract = input.contract && this.contractDocuments
      ? await this.contractDocuments.forPurchase(input.appId, input.userId, input.contract.kind, lang)
      : undefined;
    const rendered = this.templates.render(input.key, vars, context.mail, lang, contract?.appendix);

    try {
      await transport.mailer.send({
        to: recipient.email,
        toName: recipient.name,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        replyTo: context.mail.replyTo,
        // The app's declared sender name. Stored and documented but never
        // passed until now, so a mail for an app that asked to appear as
        // itself went out under the platform's name instead.
        fromName: context.mail.fromName,
        headers: { 'X-Mail-Template': input.key, 'Auto-Submitted': 'auto-generated' },
        ...(contract ? { attachments: contract.attachments } : {}),
      });
    } catch (err) {
      // Release the claim: a relay that was down for a minute must not
      // permanently suppress the mail. The next webhook retry or reminder
      // sweep will try again.
      await this.db.delete(mailDeliveries).where(eq(mailDeliveries.id, deliveryId));

      if (err instanceof MailerNotConfiguredError) {
        this.logger.warn({ key: input.key, appId: input.appId }, 'Mail relay not configured; nothing sent');
        return 'not_configured';
      }
      // WHOSE transport failed, and no retry through the other one. A send
      // that failed on the app's own server is not re-attempted through the
      // stack's: the claim is released above, so the next webhook retry or
      // reminder sweep tries the app's server again, which is the only server
      // authorised to send from the app's address.
      this.logger.error(
        {
          err,
          key: input.key,
          appId: input.appId,
          userId: input.userId,
          to: recipient.email,
          transport: transport.kind,
          smtpHost: transport.kind === 'app' ? transport.host : undefined,
        },
        transport.kind === 'app'
          ? "Transactional mail could not be delivered through the APP'S OWN transport, and was " +
            "deliberately NOT retried through the stack's relay"
          : 'Transactional mail could not be delivered',
      );
      return 'failed';
    }

    await this.db
      .update(mailDeliveries)
      .set({
        status: 'sent',
        sentAt: new Date(),
        subject: rendered.subject,
        origin: rendered.origin,
        // Which contract documents went out with it, for the record (S22).
        ...(contract ? { documents: contract.documents } : {}),
      })
      .where(eq(mailDeliveries.id, deliveryId));

    this.logger.info(
      {
        key: input.key,
        appId: input.appId,
        userId: input.userId,
        origin: rendered.origin,
        transport: transport.kind,
        lang,
      },
      'Transactional mail sent',
    );
    return 'sent';
  }

  /**
   * A plain note to the operator — a cancellation a person has to look at.
   * Through the STACK relay, never an app's: it is the operator's mail. Never
   * throws; a relay that is down is logged and the caller carries on.
   */
  async notifyOperator(to: string, subject: string, text: string): Promise<boolean> {
    const mailer = this.mailers.stack;
    if (!mailer.configured) {
      this.logger.warn({ to, subject }, 'No stack mail relay configured; the operator note was NOT sent');
      return false;
    }
    try {
      await mailer.send({ to, subject, text, headers: { 'X-Mail-Template': 'operator.note', 'Auto-Submitted': 'auto-generated' } });
      return true;
    } catch (err) {
      this.logger.error({ err, to, subject }, 'The operator note could not be delivered');
      return false;
    }
  }

  /**
   * Who the mail is for, from the identity the stack already holds.
   *
   * A lookup that fails yields a name but no address, and the caller records
   * that nothing was sent rather than pretending otherwise.
   */
  async resolveRecipient(appId: string, userId: string): Promise<Recipient> {
    try {
      const res = await fetch(`${this.config.AUTH_GATEWAY_URL}/api/v1/${appId}/users/${userId}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.config.PLATFORM_ADMIN_KEY}` },
      });
      if (!res.ok) throw new Error(`auth-gateway returned ${res.status}`);

      const body = (await res.json()) as {
        data?: { email?: string; firstName?: string; lastName?: string; locale?: string };
      };
      const user = body.data ?? {};
      const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
      return { name: fullName || user.email || userId, email: user.email ?? null, locale: user.locale ?? null };
    } catch (err) {
      this.logger.warn({ err, appId, userId }, 'Could not resolve the recipient from the auth gateway');
      return { name: userId, email: null };
    }
  }

  /**
   * The display name of a tier, for the mail to name the plan the way the
   * app does — in the mail's language, which is decided later (`send`).
   */
  async planDisplayName(appId: string, tier: string): Promise<LocalizedName | string> {
    if (!tier) return '';
    try {
      const rows = await this.db
        .select({ displayName: billingConfig.displayName })
        .from(billingConfig)
        .where(
          and(
            eq(billingConfig.appId, appId),
            eq(billingConfig.configType, 'tier'),
            eq(billingConfig.configKey, tier),
          ),
        )
        .limit(1);
      return new LocalizedName(localeMap(rows[0]?.displayName), tier);
    } catch {
      return tier;
    }
  }

  /** The display name of a credit type, so a receipt lists "render credits", not "rc". */
  async creditTypeName(appId: string, creditTypeId: string): Promise<LocalizedName | string> {
    try {
      const rows = await this.db
        .select({ displayName: billingConfig.displayName })
        .from(billingConfig)
        .where(
          and(
            eq(billingConfig.appId, appId),
            eq(billingConfig.configType, 'credit_type'),
            eq(billingConfig.configKey, creditTypeId),
          ),
        )
        .limit(1);
      return new LocalizedName(localeMap(rows[0]?.displayName), creditTypeId);
    } catch {
      return creditTypeId;
    }
  }

  /**
   * Rank a tier so an update can be called an upgrade or a downgrade honestly.
   *
   * The monthly price is the only ordering the stack actually stores. `free`
   * is zero. A tier with no price recorded returns null, and the caller then
   * says nothing rather than guessing — a customer told they were "upgraded"
   * onto a cheaper plan trusts the next mail less.
   */
  async tierRank(appId: string, tier: string): Promise<number | null> {
    if (!tier || tier === 'free') return 0;
    try {
      const rows = await this.db
        .select({ configData: billingConfig.configData })
        .from(billingConfig)
        .where(
          and(
            eq(billingConfig.appId, appId),
            eq(billingConfig.configType, 'tier'),
            eq(billingConfig.configKey, tier),
          ),
        )
        .limit(1);

      const data = rows[0]?.configData as { monthlyPrice?: string; annualPrice?: string } | undefined;
      if (!data) return null;
      if (data.monthlyPrice) return Number.parseFloat(data.monthlyPrice);
      if (data.annualPrice) return Number.parseFloat(data.annualPrice) / 12;
      return null;
    } catch {
      return null;
    }
  }

  /** Name, support address, portal link and the app's own `email` block. */
  private async appContext(appId: string): Promise<AppMailContext> {
    const cached = this.appContextCache.get(appId);
    if (cached && Date.now() - cached.at < APP_CONTEXT_TTL_MS) return cached.value;

    let value: AppMailContext = { appName: appId, mail: {} };
    try {
      const rows = await this.platformDb
        .select({ displayName: apps.displayName, domain: apps.domain, config: apps.config })
        .from(apps)
        .where(eq(apps.appId, appId))
        .limit(1);

      const row = rows[0];
      if (row) {
        const config = (row.config ?? {}) as {
          email?: AppMailConfig;
          theme?: { supportEmail?: string };
          auth?: { webOrigins?: string[] };
        };
        const origin = config.auth?.webOrigins?.find((o) => /^https?:\/\//.test(o));
        value = {
          appName: row.displayName ?? appId,
          mail: config.email ?? {},
          supportEmail: config.theme?.supportEmail,
          portalUrl: origin ?? (row.domain ? `https://${row.domain}` : undefined),
        };
      }
    } catch (err) {
      this.logger.warn({ err, appId }, 'Could not load the app record for mail; using bare defaults');
    }

    this.appContextCache.set(appId, { at: Date.now(), value });
    return value;
  }
}
