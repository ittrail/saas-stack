import crypto from 'node:crypto';
import { and, desc, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import { apps, checkoutOrders, legalDocumentArchive } from '@saas-stack/db';
import type { PaygateDb, PlatformDb } from '@saas-stack/db';
import { normalizeMailLocale, operatorIdentity, outboundRequest, resolveOutboundTarget } from '@saas-stack/shared';
import type { Logger, MailAttachment, MailLocale } from '@saas-stack/shared';
import type { PaygateConfig } from '../config.js';
import type { CheckoutLegalTexts } from './checkout-legal-texts.js';
import { convertDocument } from './document-conversion.js';
import { renderPdf, textBlocks } from './pdf-document.js';

/**
 * THE CONTRACT ON A DURABLE MEDIUM (order S22: Art. 8(7) Consumer Rights
 * Directive, CJEU C-49/11 — a link to a website that can change is not one).
 *
 * The mail that confirms a purchase — `subscription.started`, and the receipt
 * of a one-time purchase — carries, in the customer's language:
 *
 *   - the terms in the version they accepted: the app declares the FILE per
 *     version (`consents[].documentUrl`: PDF, text, Markdown or HTML); it is
 *     fetched ONCE, archived (`legal_document_archive`) and attached, so every
 *     confirmation of that version carries the same bytes whatever the URL
 *     serves later;
 *   - the withdrawal instructions and the model withdrawal form (the EU
 *     model texts, filled with the operator's identity — or the operator's
 *     own from LEGAL_DIR: `withdrawal-instructions-subscription|payment.<lang>.txt`,
 *     `withdrawal-form.<lang>.txt`);
 *   - the consent to the immediate start they gave on the order page, with
 *     when they gave it.
 *
 * These go into the mail as an appendix the app's template overrides cannot
 * remove, plus a PDF of instructions and form for printing. Which documents
 * went out is recorded on the mail's delivery row.
 *
 * Every attachment is a PDF (order S25), named in the mail's language from
 * the document's title in that language. A PDF the app delivers is attached
 * unchanged; text, Markdown or HTML is set as a PDF here (pdf-document.ts),
 * archived beside the original and attached. A version archived in another
 * format before S25 gets its PDF once, at its next confirmation.
 */

export type ContractKind = 'subscription' | 'payment';

export interface ContractBundle {
  appendix: { html: string; text: string };
  attachments: MailAttachment[];
  /** `sha256` is the attached file's; `sourceSha256` the original's when the PDF was set from text, Markdown or HTML. */
  documents: Array<{ key: string; version: string; url: string; sha256?: string; sourceSha256?: string; attached: boolean }>;
}

const STRINGS: Record<string, Record<MailLocale, string>> = {
  heading: { en: 'Your contract documents', de: 'Ihre Vertragsunterlagen', fr: 'Vos documents contractuels', es: 'Sus documentos contractuales' },
  intro: {
    en: 'Please keep this email. It contains the terms that apply to your contract, the information on your right of withdrawal and the model withdrawal form.',
    de: 'Bitte bewahren Sie diese E-Mail auf. Sie enthält die für Ihren Vertrag geltenden Bedingungen, die Widerrufsbelehrung und das Muster-Widerrufsformular.',
    fr: 'Veuillez conserver cet e-mail. Il contient les conditions applicables à votre contrat, les informations sur votre droit de rétractation et le modèle de formulaire de rétractation.',
    es: 'Conserve este correo electrónico. Contiene las condiciones aplicables a su contrato, la información sobre su derecho de desistimiento y el modelo de formulario de desistimiento.',
  },
  terms: { en: 'Terms in the version you accepted', de: 'Bedingungen in der von Ihnen akzeptierten Fassung', fr: 'Conditions dans la version acceptée', es: 'Condiciones en la versión aceptada' },
  version: { en: 'version', de: 'Fassung', fr: 'version', es: 'versión' },
  attached: { en: 'attached to this email', de: 'dieser E-Mail angehängt', fr: 'jointe à cet e-mail', es: 'adjunta a este correo' },
  online: { en: 'online at', de: 'online unter', fr: 'en ligne à l’adresse', es: 'en línea en' },
  consent: { en: 'Your consent to the immediate start', de: 'Ihre Zustimmung zum sofortigen Beginn', fr: 'Votre accord pour un début immédiat', es: 'Su consentimiento para el inicio inmediato' },
  consentGiven: { en: 'Given on {at}:', de: 'Erteilt am {at}:', fr: 'Donné le {at} :', es: 'Otorgado el {at}:' },
  withdrawal: { en: 'Right of withdrawal', de: 'Widerrufsbelehrung', fr: 'Droit de rétractation', es: 'Derecho de desistimiento' },
  form: { en: 'Model withdrawal form', de: 'Muster-Widerrufsformular', fr: 'Modèle de formulaire de rétractation', es: 'Modelo de formulario de desistimiento' },
  fileName: { en: 'withdrawal-information-and-form', de: 'Widerrufsbelehrung-und-Formular', fr: 'information-et-formulaire-de-retractation', es: 'informacion-y-formulario-de-desistimiento' },
};

/** The EU model instructions (Directive 2011/83/EU, Annex I(A)), for a service. */
const INSTRUCTIONS: Record<MailLocale, string> = {
  en: `You have the right to withdraw from this contract within 14 days without giving any reason. The withdrawal period will expire after 14 days from the day of the conclusion of the contract.

To exercise the right of withdrawal, you must inform us ({legalName}, {address}, {email}) of your decision to withdraw from this contract by an unequivocal statement (e.g. a letter sent by post or an email). You may use the model withdrawal form below, but it is not obligatory.

To meet the withdrawal deadline, it is sufficient for you to send your communication concerning your exercise of the right of withdrawal before the withdrawal period has expired.

Effects of withdrawal

If you withdraw from this contract, we shall reimburse to you all payments received from you without undue delay and in any event not later than 14 days from the day on which we are informed about your decision to withdraw from this contract. We will carry out such reimbursement using the same means of payment as you used for the initial transaction, unless you have expressly agreed otherwise; in any event, you will not incur any fees as a result of such reimbursement.

If you requested to begin the performance of services during the withdrawal period, you shall pay us an amount which is in proportion to what has been provided until you have communicated us your withdrawal from this contract, in comparison with the full coverage of the contract.`,
  de: `Sie haben das Recht, binnen vierzehn Tagen ohne Angabe von Gründen diesen Vertrag zu widerrufen. Die Widerrufsfrist beträgt vierzehn Tage ab dem Tag des Vertragsabschlusses.

Um Ihr Widerrufsrecht auszuüben, müssen Sie uns ({legalName}, {address}, {email}) mittels einer eindeutigen Erklärung (z. B. ein mit der Post versandter Brief oder eine E-Mail) über Ihren Entschluss, diesen Vertrag zu widerrufen, informieren. Sie können dafür das unten stehende Muster-Widerrufsformular verwenden, das jedoch nicht vorgeschrieben ist.

Zur Wahrung der Widerrufsfrist reicht es aus, dass Sie die Mitteilung über die Ausübung des Widerrufsrechts vor Ablauf der Widerrufsfrist absenden.

Folgen des Widerrufs

Wenn Sie diesen Vertrag widerrufen, haben wir Ihnen alle Zahlungen, die wir von Ihnen erhalten haben, unverzüglich und spätestens binnen vierzehn Tagen ab dem Tag zurückzuzahlen, an dem die Mitteilung über Ihren Widerruf dieses Vertrags bei uns eingegangen ist. Für diese Rückzahlung verwenden wir dasselbe Zahlungsmittel, das Sie bei der ursprünglichen Transaktion eingesetzt haben, es sei denn, mit Ihnen wurde ausdrücklich etwas anderes vereinbart; in keinem Fall werden Ihnen wegen dieser Rückzahlung Entgelte berechnet.

Haben Sie verlangt, dass die Dienstleistung während der Widerrufsfrist beginnen soll, so haben Sie uns einen angemessenen Betrag zu zahlen, der dem Anteil der bis zu dem Zeitpunkt, zu dem Sie uns von der Ausübung des Widerrufsrechts hinsichtlich dieses Vertrags unterrichten, bereits erbrachten Dienstleistungen im Vergleich zum Gesamtumfang der im Vertrag vorgesehenen Dienstleistungen entspricht.`,
  fr: `Vous avez le droit de vous rétracter du présent contrat sans donner de motif dans un délai de quatorze jours. Le délai de rétractation expire quatorze jours après le jour de la conclusion du contrat.

Pour exercer le droit de rétractation, vous devez nous notifier ({legalName}, {address}, {email}) votre décision de rétractation du présent contrat au moyen d'une déclaration dénuée d'ambiguïté (par exemple, lettre envoyée par la poste ou courrier électronique). Vous pouvez utiliser le modèle de formulaire de rétractation ci-dessous, mais ce n'est pas obligatoire.

Pour que le délai de rétractation soit respecté, il suffit que vous transmettiez votre communication relative à l'exercice du droit de rétractation avant l'expiration du délai de rétractation.

Effets de la rétractation

En cas de rétractation de votre part du présent contrat, nous vous rembourserons tous les paiements reçus de vous, sans retard excessif et, en tout état de cause, au plus tard quatorze jours à compter du jour où nous sommes informés de votre décision de rétractation du présent contrat. Nous procéderons au remboursement en utilisant le même moyen de paiement que celui que vous aurez utilisé pour la transaction initiale, sauf si vous convenez expressément d'un moyen différent ; en tout état de cause, ce remboursement n'occasionnera pas de frais pour vous.

Si vous avez demandé de commencer la prestation de services pendant le délai de rétractation, vous devrez nous payer un montant proportionnel à ce qui vous a été fourni jusqu'au moment où vous nous avez informés de votre rétractation du présent contrat, par rapport à l'ensemble des prestations prévues par le contrat.`,
  es: `Tiene usted derecho a desistir del presente contrato en un plazo de 14 días naturales sin necesidad de justificación. El plazo de desistimiento expirará a los 14 días naturales del día de la celebración del contrato.

Para ejercer el derecho de desistimiento, deberá usted notificarnos ({legalName}, {address}, {email}) su decisión de desistir del contrato a través de una declaración inequívoca (por ejemplo, una carta enviada por correo postal o correo electrónico). Podrá utilizar el modelo de formulario de desistimiento que figura a continuación, aunque su uso no es obligatorio.

Para cumplir el plazo de desistimiento, basta con que la comunicación relativa al ejercicio por su parte de este derecho sea enviada antes de que venza el plazo correspondiente.

Consecuencias del desistimiento

En caso de desistimiento por su parte, le devolveremos todos los pagos recibidos de usted sin ninguna demora indebida y, en todo caso, a más tardar 14 días naturales a partir de la fecha en la que se nos informe de su decisión de desistir del presente contrato. Procederemos a efectuar dicho reembolso utilizando el mismo medio de pago empleado por usted para la transacción inicial, a no ser que haya usted dispuesto expresamente lo contrario; en todo caso, no incurrirá en ningún gasto como consecuencia del reembolso.

Si usted ha solicitado que la prestación de servicios dé comienzo durante el período de desistimiento, nos abonará un importe proporcional a la parte ya prestada del servicio en el momento en que nos haya comunicado su desistimiento, en relación con el objeto total del contrato.`,
};

/** For digital content supplied at once (a one-time purchase): when the right lapses. */
const DIGITAL_CONTENT_LAPSE: Record<MailLocale, string> = {
  en: 'Your right of withdrawal lapses for digital content not supplied on a tangible medium once we have begun the performance with your prior express consent and your acknowledgement that you thereby lose your right of withdrawal.',
  de: 'Ihr Widerrufsrecht erlischt bei einem Vertrag über die Bereitstellung von nicht auf einem körperlichen Datenträger befindlichen digitalen Inhalten, wenn wir mit der Ausführung des Vertrags begonnen haben, nachdem Sie ausdrücklich zugestimmt und Ihre Kenntnis davon bestätigt haben, dass Sie Ihr Widerrufsrecht mit Beginn der Ausführung verlieren.',
  fr: "Votre droit de rétractation s'éteint pour un contenu numérique non fourni sur un support matériel lorsque nous avons commencé l'exécution avec votre accord préalable exprès et votre reconnaissance que vous perdez ainsi votre droit de rétractation.",
  es: 'Su derecho de desistimiento se extingue en el caso de contenido digital que no se preste en un soporte material cuando hayamos iniciado la ejecución con su consentimiento previo expreso y con el conocimiento por su parte de que, en consecuencia, pierde su derecho de desistimiento.',
};

/** The EU model withdrawal form (Directive 2011/83/EU, Annex I(B)). */
const FORM: Record<MailLocale, string> = {
  en: `(complete and return this form only if you wish to withdraw from the contract)

— To {legalName}, {address}, {email}:
— I/We (*) hereby give notice that I/We (*) withdraw from my/our (*) contract of sale of the following goods (*)/for the provision of the following service (*),
— Ordered on (*)/received on (*),
— Name of consumer(s),
— Address of consumer(s),
— Signature of consumer(s) (only if this form is notified on paper),
— Date
(*) Delete as appropriate.`,
  de: `(Wenn Sie den Vertrag widerrufen wollen, dann füllen Sie bitte dieses Formular aus und senden Sie es zurück.)

— An {legalName}, {address}, {email}:
— Hiermit widerrufe(n) ich/wir (*) den von mir/uns (*) abgeschlossenen Vertrag über den Kauf der folgenden Waren (*)/die Erbringung der folgenden Dienstleistung (*)
— Bestellt am (*)/erhalten am (*)
— Name des/der Verbraucher(s)
— Anschrift des/der Verbraucher(s)
— Unterschrift des/der Verbraucher(s) (nur bei Mitteilung auf Papier)
— Datum
(*) Unzutreffendes streichen.`,
  fr: `(Veuillez compléter et renvoyer le présent formulaire uniquement si vous souhaitez vous rétracter du contrat.)

— À l'attention de {legalName}, {address}, {email} :
— Je/Nous (*) vous notifie/notifions (*) par la présente ma/notre (*) rétractation du contrat portant sur la vente du bien (*)/pour la prestation de services (*) ci-dessous :
— Commandé le (*)/reçu le (*) :
— Nom du (des) consommateur(s) :
— Adresse du (des) consommateur(s) :
— Signature du (des) consommateur(s) (uniquement en cas de notification du présent formulaire sur papier) :
— Date :
(*) Rayez la mention inutile.`,
  es: `(sólo debe cumplimentar y enviar el presente formulario si desea desistir del contrato)

— A la atención de {legalName}, {address}, {email}:
— Por la presente le comunico/comunicamos (*) que desisto de mi/desistimos de nuestro (*) contrato de venta del siguiente bien/prestación del siguiente servicio (*)
— Pedido el/recibido el (*)
— Nombre del consumidor o de los consumidores
— Domicilio del consumidor o de los consumidores
— Firma del consumidor o de los consumidores (solo si el presente formulario se presenta en papel)
— Fecha
(*) Táchese lo que no proceda.`,
};

const ALLOWED_TYPES: Record<string, string> = {
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/html': 'html',
};

const INTL: Record<MailLocale, string> = { en: 'en-GB', de: 'de-DE', fr: 'fr-FR', es: 'es-ES' };

function sha256(body: Buffer): string {
  return crypto.createHash('sha256').update(body).digest('hex');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** A file name part that keeps letters of any language ("Allgemeine-Geschäftsbedingungen"); the mailer encodes it per RFC 2231. */
function slug(s: string): string {
  return s.normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 80) || 'document';
}

type DeclaredDocument = { key: string; version: string; url: string; title?: Record<string, string>; documentUrl?: string };

/** The document's title in the mail's language, else English, else any. */
function titleIn(doc: { key: string; title?: Record<string, string> }, lang: MailLocale): string {
  return doc.title?.[lang] ?? doc.title?.en ?? Object.values(doc.title ?? {})[0] ?? doc.key;
}

export interface DocumentFetcher {
  (url: string): Promise<{ contentType: string | null; body: Buffer }>;
}

/** How long a document version that could not be set as a PDF is not tried again. */
const RETRY_AFTER_MS = 3_600_000;

export class ContractDocuments {
  /** Per app, the conversion that is running: one at a time. */
  private readonly converting = new Map<string, Promise<unknown>>();
  /** Per app and document, the version that could not be set, and when. */
  private readonly unset = new Map<string, { version: string; url: string; at: number }>();

  constructor(
    private readonly db: PaygateDb,
    private readonly platformDb: PlatformDb,
    private readonly legalTexts: CheckoutLegalTexts,
    private readonly config: Parameters<typeof operatorIdentity>[0] & Pick<PaygateConfig, 'BRAND_NAME'> & { ALLOW_PRIVATE_DOCUMENT_URLS?: boolean },
    private readonly logger: Logger,
    private readonly fetchDocument: DocumentFetcher = async (url) => {
      const target = await resolveOutboundTarget(url, 'documentUrl', { allowPrivate: Boolean(config.ALLOW_PRIVATE_DOCUMENT_URLS), httpsOnly: !config.ALLOW_PRIVATE_DOCUMENT_URLS });
      const res = await outboundRequest(target, 'documentUrl', { timeoutMs: 15_000, maxBytes: 10 * 1024 * 1024 });
      if (!res.ok) throw new Error(`documentUrl answered ${res.status}`);
      return { contentType: res.contentType, body: res.body };
    },
  ) {}

  async forPurchase(appId: string, userId: string, kind: ContractKind, tag: string | undefined): Promise<ContractBundle> {
    const lang = normalizeMailLocale(tag) ?? 'en';
    const s = (key: string) => STRINGS[key][lang];
    const identity = operatorIdentity(this.config);
    // {address} sits inside a sentence ("inform us (name, address, email)"),
    // so BRAND_ADDRESS's lines are joined with commas, never line breaks.
    const address = identity.addressLines.join(', ');
    const fill = (text: string) => text
      .split('{legalName}').join(identity.legalName || this.config.BRAND_NAME || '')
      .split('{address}').join(address)
      .split('{email}').join(identity.email || '');

    // The app's own wording first (order S24), then the operator's, then the EU model.
    const legal = await this.legalTexts.forApp(appId);
    const instructions = fill(
      legal.document(`withdrawal-instructions-${kind}`, lang)
        ?? (kind === 'payment' ? `${INSTRUCTIONS[lang]}\n\n${DIGITAL_CONTENT_LAPSE[lang]}` : INSTRUCTIONS[lang]),
    );
    const form = fill(legal.document('withdrawal-form', lang) ?? FORM[lang]);
    const consentText = legal.waiver(kind, lang);
    const consentAt = await this.lastOrderConfirmation(appId, userId);
    const consentLine = consentAt
      ? STRINGS.consentGiven[lang].replace('{at}', consentAt.toLocaleString(INTL[lang], {
        day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
      }))
      : '';

    const declared = await this.declaredDocuments(appId);
    const attachments: MailAttachment[] = [];
    const documents: ContractBundle['documents'] = [];
    for (const doc of declared) {
      const archived = doc.documentUrl ? await this.archived(appId, doc) : null;
      if (archived) {
        attachments.push({ filename: `${slug(titleIn(doc, lang))}-${slug(doc.version)}.pdf`, contentType: 'application/pdf', content: archived.pdf });
      }
      documents.push({
        key: doc.key, version: doc.version, url: doc.url, sha256: archived?.sha256,
        ...(archived?.sourceSha256 ? { sourceSha256: archived.sourceSha256 } : {}),
        attached: Boolean(archived),
      });
    }

    const docLines = declared.map((doc, i) => ({ title: titleIn(doc, lang), version: doc.version, url: doc.url, attached: documents[i].attached }));

    // Instructions and form to print: one A4 PDF, the form on a page of its own.
    const operator = identity.legalName || this.config.BRAND_NAME || '';
    try {
      attachments.push({
        filename: `${STRINGS.fileName[lang]}.pdf`,
        contentType: 'application/pdf',
        content: await renderPdf([
          { kind: 'title', text: s('withdrawal') },
          ...textBlocks(instructions, { subheadings: true }),
          { kind: 'pageBreak' },
          { kind: 'title', text: s('form') },
          ...textBlocks(form, { spacious: true }),
        ], {
          title: `${s('withdrawal')} – ${s('form')}`,
          lang: INTL[lang],
          author: operator,
          footer: [operator, address, identity.email].filter(Boolean).join(' · '),
        }),
      });
    } catch (err) {
      // The mail body carries the same texts; the confirmation still goes out.
      this.logger.error({ err, appId }, 'Could not set the withdrawal instructions and form as a PDF; the confirmation carries them in the mail only');
    }

    const text = [
      '',
      '',
      '────────────────────────────────────────',
      s('heading').toUpperCase(),
      '',
      s('intro'),
      ...(docLines.length ? ['', `${s('terms')}:`, ...docLines.map((d) => `  - ${d.title} (${s('version')} ${d.version}), ${d.attached ? s('attached') : `${s('online')} ${d.url}`}`)] : []),
      '',
      `${s('consent')}:`,
      ...(consentLine ? [consentLine] : []),
      consentText,
      '',
      s('withdrawal').toUpperCase(),
      '',
      instructions,
      '',
      s('form').toUpperCase(),
      '',
      form,
    ].join('\n');

    const para = (t: string) => t.split(/\n{2,}/).map((p) => `<p style="margin:0 0 10px 0;">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
    const h = (t: string) => `<h2 style="margin:18px 0 8px 0;font-size:15px;font-weight:600;">${escapeHtml(t)}</h2>`;
    const html = [
      '<div style="margin-top:24px;padding-top:16px;border-top:1px solid #e3e5e8;font-size:13px;line-height:1.5;color:#374151;" data-contract-documents="1">',
      h(s('heading')),
      para(s('intro')),
      ...(docLines.length ? [
        h(s('terms')),
        `<ul style="margin:0 0 10px 18px;padding:0;">${docLines.map((d) => `<li>${escapeHtml(d.title)} (${escapeHtml(s('version'))} ${escapeHtml(d.version)}), ${d.attached ? escapeHtml(s('attached')) : `${escapeHtml(s('online'))} <a href="${escapeHtml(d.url)}">${escapeHtml(d.url)}</a>`}</li>`).join('')}</ul>`,
      ] : []),
      h(s('consent')),
      consentLine ? para(consentLine) : '',
      para(consentText),
      h(s('withdrawal')),
      para(instructions),
      h(s('form')),
      para(form),
      '</div>',
    ].join('');

    return { appendix: { html, text }, attachments, documents };
  }

  /** The required documents the app declares (consents or terms), never the platform's. */
  private async declaredDocuments(appId: string): Promise<DeclaredDocument[]> {
    try {
      const rows = await this.platformDb.select({ config: apps.config }).from(apps).where(eq(apps.appId, appId)).limit(1);
      const cfg = (rows[0]?.config ?? {}) as {
        consents?: Array<{ key: string; version: string; url: string; title?: Record<string, string>; required?: boolean; documentUrl?: string }> | null;
        terms?: { version: string; url: string; title?: Record<string, string>; documentUrl?: string } | null;
      };
      if (Array.isArray(cfg.consents) && cfg.consents.length > 0) {
        return cfg.consents.filter((c) => c.required !== false);
      }
      return cfg.terms ? [{ key: 'terms', ...cfg.terms }] : [];
    } catch (err) {
      this.logger.warn({ err, appId }, 'Could not read the app\'s declared documents for the contract confirmation');
      return [];
    }
  }

  /**
   * The PDF to attach for one document version, fetched and archived on first
   * use. A PDF original is attached as it is; any other original keeps its
   * PDF beside it. Null when it cannot be had.
   */
  private async archived(appId: string, doc: DeclaredDocument): Promise<{ pdf: Buffer; sha256: string; sourceSha256?: string } | null> {
    const where = and(eq(legalDocumentArchive.appId, appId), eq(legalDocumentArchive.docKey, doc.key), eq(legalDocumentArchive.version, doc.version));
    const stored = async () => (await this.db.select().from(legalDocumentArchive).where(where).limit(1))[0];
    try {
      let row = await stored();
      if (!row) {
        const given = this.unset.get(`${appId}/${doc.key}`);
        if (given && given.version === doc.version && given.url === doc.documentUrl && Date.now() - given.at < RETRY_AFTER_MS) return null;
        const fetched = await this.fetchDocument(doc.documentUrl!);
        const type = String(fetched.contentType ?? '').split(';')[0].trim().toLowerCase();
        const ext = ALLOWED_TYPES[type];
        if (!ext) throw new Error(`documentUrl served ${type || 'no content type'}; PDF, text, Markdown or HTML only`);
        if (fetched.body.length === 0) throw new Error('documentUrl served an empty file');
        if (ext === 'pdf' && !fetched.body.subarray(0, 1024).includes('%PDF-')) throw new Error('documentUrl served application/pdf, but the file is no PDF');
        const contentType = ext === 'pdf' ? type : `${type}; charset=utf-8`;
        const pdf = ext === 'pdf' ? null : await this.setAsPdf(appId, doc, contentType, fetched.body, doc.documentUrl!);
        const values = {
          appId,
          docKey: doc.key,
          version: doc.version,
          sourceUrl: doc.documentUrl!,
          contentType,
          // The original's name in the archive; a mail names the file in its own language.
          filename: `${slug(titleIn(doc, 'en'))}-${slug(doc.version)}.${ext}`,
          content: fetched.body,
          sha256: sha256(fetched.body),
          ...(pdf ? { pdf, pdfSha256: sha256(pdf), pdfRenderedAt: new Date() } : {}),
        };
        await this.db.insert(legalDocumentArchive).values(values).onConflictDoNothing();
        this.logger.info({ appId, key: doc.key, version: doc.version, sha256: values.sha256, bytes: fetched.body.length, type }, 'Archived a contract document version');
        row = await stored();
        if (!row) return null;
      }
      if (row.contentType.startsWith('application/pdf')) return { pdf: row.content, sha256: row.sha256 };
      if (!row.pdf || !row.pdfSha256) {
        // Archived before S25 in another format: set as a PDF once; the original stays.
        const pdf = await this.setAsPdf(appId, doc, row.contentType, row.content, row.sourceUrl);
        await this.db.update(legalDocumentArchive)
          .set({ pdf, pdfSha256: sha256(pdf), pdfRenderedAt: new Date() })
          .where(and(where, isNull(legalDocumentArchive.pdf)));
        this.logger.info({ appId, key: doc.key, version: doc.version, type: row.contentType }, 'Set an archived contract document as a PDF');
        row = await stored();
        if (!row?.pdf || !row.pdfSha256) return null;
      }
      return { pdf: row.pdf, sha256: row.pdfSha256, sourceSha256: row.sha256 };
    } catch (err) {
      // The mail still goes out — with the link instead of the file — and the
      // operator sees why in the log. A missing attachment must not cost the
      // customer their confirmation.
      this.logger.error({ err, appId, key: doc.key, version: doc.version }, 'Could not fetch the contract document to attach; the confirmation links it instead');
      return null;
    }
  }

  /** A text, Markdown or HTML original as an A4 PDF, its version and source at the foot of each page. */
  private async setAsPdf(appId: string, doc: DeclaredDocument, contentType: string, body: Buffer, sourceUrl: string): Promise<Buffer> {
    const before = this.converting.get(appId) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(() => convertDocument(contentType, body, {
      title: `${titleIn(doc, 'en')} (${doc.version})`,
      footer: `${doc.version} · ${sourceUrl}`,
      author: this.config.BRAND_NAME || '',
    }));
    this.converting.set(appId, run);
    try {
      return await run;
    } catch (err) {
      this.unset.set(`${appId}/${doc.key}`, { version: doc.version, url: sourceUrl, at: Date.now() });
      throw err;
    } finally {
      if (this.converting.get(appId) === run) this.converting.delete(appId);
    }
  }

  /** When this customer last pressed "order with obligation to pay" (order S21), within two days. */
  private async lastOrderConfirmation(appId: string, userId: string): Promise<Date | null> {
    try {
      const rows = await this.db
        .select({ confirmedAt: checkoutOrders.confirmedAt })
        .from(checkoutOrders)
        .where(and(
          eq(checkoutOrders.appId, appId),
          eq(checkoutOrders.userId, userId),
          isNotNull(checkoutOrders.confirmedAt),
          gt(checkoutOrders.confirmedAt, new Date(Date.now() - 2 * 86_400_000)),
        ))
        .orderBy(desc(checkoutOrders.confirmedAt))
        .limit(1);
      return rows[0]?.confirmedAt ?? null;
    } catch {
      return null;
    }
  }
}
