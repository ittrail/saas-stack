import { and, eq } from 'drizzle-orm';
import { billingConfig, orgInvoices } from '@saas-stack/db';
import type { PaygateDb } from '@saas-stack/db';
import { AppError, NotFoundError, addressLines, operatorIdentity } from '@saas-stack/shared';
import type { Logger } from '@saas-stack/shared';
import { declaredAmounts } from './tier-pricing.js';
import { splitAddress, ublInvoice, type EInvoiceLine } from './e-invoice.js';

/**
 * INVOICES FOR ORGANISATIONS (order S14): schools, associations, a parents'
 * committee — buyers who do not pay by card at a checkout but by bank
 * transfer against an invoice with a payment term, and some of whom are
 * public bodies that only accept an e-invoice.
 *
 *   POST /api/v1/:app/org-invoices            create, finalize and send it
 *   GET  /api/v1/:app/org-invoices/:id        its status, refreshed from the provider
 *   GET  /api/v1/:app/org-invoices/:id/e-invoice   EN 16931 UBL (XRechnung with a Leitweg-ID)
 *
 * The invoice is the provider's (Stripe Invoicing, `send_invoice`): numbered,
 * mailed with its PDF and a hosted payment page, its tax computed like any
 * other sale. What the app does with a paid invoice — seats for a class, a
 * school year of access — is the app's: it asks the status, or reads the
 * entitlement webhook's sibling, and grants accordingly.
 */

export interface OrgInvoiceProvider {
  createOrganisationInvoice(input: {
    organisation: OrgInput;
    lines: Array<{ description: string; quantity: number; unitAmount: number; productId?: string | null }>;
    currency: string;
    daysUntilDue: number;
    buyerReference?: string;
    metadata: Record<string, string>;
  }): Promise<ProviderInvoice>;
  getOrganisationInvoice(invoiceId: string): Promise<ProviderInvoice>;
  /** The customer's virtual transfer account at the provider, if it has one. */
  bankTransferAccount?(customerId: string, currency: string, buyerCountry: string): Promise<{ iban: string; bic: string | null; accountHolderName: string | null } | null>;
}

export interface ProviderInvoice {
  id: string;
  customerId: string | null;
  number: string | null;
  status: string;
  currency: string;
  amountDue: number;
  amountPaid: number;
  created: Date;
  dueDate: Date | null;
  paidAt: Date | null;
  hostedInvoiceUrl: string | null;
  pdfUrl: string | null;
  customer: { name: string | null; email: string | null; address: Record<string, string | null> | null; vatId: string | null };
  lines: Array<{ description: string; quantity: number; net: number; tax: number; percent: number; reason: string | null }>;
}

export interface OrgInput {
  name: string;
  email: string;
  address: { line1: string; line2?: string; postalCode: string; city: string; country: string };
  vatId?: string;
  locale?: string;
}

export interface OrgInvoiceLineInput {
  /** A tier of the app, for `seats` people, for a term or once. */
  tier?: string;
  cycle?: 'monthly' | 'yearly' | 'once';
  seats?: number;
  /** Or a free line. */
  description?: string;
  unitAmount?: string;
  quantity?: number;
}

export class OrgInvoiceService {
  constructor(
    private readonly db: PaygateDb,
    private readonly provider: OrgInvoiceProvider | null,
    private readonly config: Parameters<typeof operatorIdentity>[0] & { BRAND_NAME: string; BRAND_COUNTRY?: string; BRAND_IBAN?: string; BRAND_BIC?: string },
    private readonly logger: Logger,
  ) {}

  private requireProvider(): OrgInvoiceProvider {
    if (!this.provider) throw new AppError('Invoices for organisations need the Stripe provider', 409, 'ORG_INVOICES_UNSUPPORTED');
    return this.provider;
  }

  async create(appId: string, appName: string, input: {
    organisation: OrgInput;
    lines: OrgInvoiceLineInput[];
    currency?: string;
    daysUntilDue?: number;
    buyerReference?: string;
    metadata?: Record<string, string>;
  }) {
    const provider = this.requireProvider();
    const resolved: Array<{ description: string; quantity: number; unitAmount: number; productId?: string | null; currency: string }> = [];
    for (const line of input.lines) {
      if (line.tier) {
        const rows = await this.db
          .select({ configData: billingConfig.configData, displayName: billingConfig.displayName, providerProductId: billingConfig.providerProductId })
          .from(billingConfig)
          .where(and(eq(billingConfig.appId, appId), eq(billingConfig.configType, 'tier'), eq(billingConfig.configKey, line.tier)))
          .limit(1);
        const row = rows[0];
        if (!row) throw new AppError(`Unknown tier '${line.tier}'`, 400, 'VALIDATION_ERROR');
        const amounts = declaredAmounts(row.configData);
        const cycle = line.cycle ?? 'yearly';
        const amount = cycle === 'once' ? amounts.once : cycle === 'monthly' ? amounts.monthly : amounts.yearly;
        if (!amount) throw new AppError(`Tier '${line.tier}' has no ${cycle} price to invoice`, 400, 'VALIDATION_ERROR');
        const name = (row.displayName as Record<string, string> | null)?.[(input.organisation.locale ?? 'en').slice(0, 2)]
          ?? (row.displayName as Record<string, string> | null)?.en ?? line.tier;
        const term = cycle === 'once' ? 'permanent' : cycle === 'monthly' ? '1 month' : '1 year';
        resolved.push({
          description: `${appName} — ${name} (${term})`,
          quantity: line.seats ?? 1,
          unitAmount: Math.round(Number.parseFloat(amount) * 100),
          productId: row.providerProductId,
          currency: (row.configData as { currency?: string } | null)?.currency ?? 'EUR',
        });
      } else {
        if (!line.description || !line.unitAmount) throw new AppError('A line names a tier, or a description and a unitAmount', 400, 'VALIDATION_ERROR');
        resolved.push({
          description: line.description,
          quantity: line.quantity ?? 1,
          unitAmount: Math.round(Number.parseFloat(line.unitAmount) * 100),
          currency: input.currency ?? 'EUR',
        });
      }
    }
    const currencies = new Set(resolved.map((l) => l.currency.toUpperCase()));
    if (currencies.size > 1) throw new AppError('An invoice is in one currency', 400, 'VALIDATION_ERROR');
    const currency = [...currencies][0] ?? (input.currency ?? 'EUR').toUpperCase();

    const invoice = await provider.createOrganisationInvoice({
      organisation: input.organisation,
      lines: resolved,
      currency,
      daysUntilDue: input.daysUntilDue ?? 30,
      buyerReference: input.buyerReference,
      metadata: { ...(input.metadata ?? {}), app_id: appId, org_invoice: 'true', ...(input.buyerReference ? { buyer_reference: input.buyerReference } : {}) },
    });

    const [row] = await this.db
      .insert(orgInvoices)
      .values({
        appId,
        providerInvoiceId: invoice.id,
        providerCustomerId: invoice.customerId,
        status: invoice.status,
        organisation: input.organisation,
        buyerReference: input.buyerReference ?? null,
        amountDue: (invoice.amountDue / 100).toFixed(2),
        amountPaid: (invoice.amountPaid / 100).toFixed(2),
        currency: invoice.currency.toUpperCase(),
        dueDate: invoice.dueDate,
        paidAt: invoice.paidAt,
        hostedInvoiceUrl: invoice.hostedInvoiceUrl,
        pdfUrl: invoice.pdfUrl,
        number: invoice.number,
        metadata: input.metadata ?? {},
      })
      .returning();
    this.logger.info({ appId, invoiceId: invoice.id, number: invoice.number, amountDue: invoice.amountDue }, 'Organisation invoice created and sent');
    return view(row);
  }

  /** The invoice's status, refreshed from the provider so it never lags a missed webhook. */
  async status(appId: string, id: string) {
    const row = await this.row(appId, id);
    if (this.provider) {
      try {
        const fresh = await this.provider.getOrganisationInvoice(row.providerInvoiceId);
        const [updated] = await this.db
          .update(orgInvoices)
          .set({
            status: fresh.status,
            amountDue: (fresh.amountDue / 100).toFixed(2),
            amountPaid: (fresh.amountPaid / 100).toFixed(2),
            paidAt: fresh.paidAt,
            hostedInvoiceUrl: fresh.hostedInvoiceUrl,
            pdfUrl: fresh.pdfUrl,
            number: fresh.number,
            updatedAt: new Date(),
          })
          .where(eq(orgInvoices.id, row.id))
          .returning();
        return view(updated);
      } catch (err) {
        this.logger.warn({ err, appId, id }, 'Could not refresh an organisation invoice; answering what is stored');
      }
    }
    return view(row);
  }

  /** Apply a provider event about an organisation invoice (paid, voided, uncollectible). */
  async applyProviderUpdate(invoice: { id: string; status?: string; amount_paid?: number; status_transitions?: { paid_at?: number | null } }): Promise<void> {
    await this.db
      .update(orgInvoices)
      .set({
        ...(invoice.status ? { status: invoice.status } : {}),
        ...(typeof invoice.amount_paid === 'number' ? { amountPaid: (invoice.amount_paid / 100).toFixed(2) } : {}),
        ...(invoice.status_transitions?.paid_at ? { paidAt: new Date(invoice.status_transitions.paid_at * 1000) } : {}),
        updatedAt: new Date(),
      })
      .where(eq(orgInvoices.providerInvoiceId, invoice.id));
  }

  async eInvoice(appId: string, id: string): Promise<{ filename: string; xml: string }> {
    const provider = this.requireProvider();
    const row = await this.row(appId, id);
    const inv = await provider.getOrganisationInvoice(row.providerInvoiceId);
    if (!inv.number) throw new AppError('The invoice is not finalized yet; it has no number', 409, 'INVOICE_NOT_FINAL');
    const identity = operatorIdentity(this.config);
    const sellerAddress = splitAddress(addressLines(this.config.BRAND_ADDRESS));
    const vat = this.config.BRAND_VAT_ID?.trim() || undefined;
    const org = row.organisation as OrgInput;
    // XRechnung requires the seller's phone (BR-DE-6); without it the buyer's
    // portal rejects the invoice, so say what is missing instead of sending it.
    if (row.buyerReference && !this.config.BRAND_PHONE?.trim()) {
      throw new AppError('An XRechnung needs the seller\'s phone number (BR-DE-6): set BRAND_PHONE for paygate', 409, 'EINVOICE_SELLER_PHONE');
    }
    // A transfer to the customer's virtual account settles the invoice at the
    // provider by itself; one to the operator's own account would leave it
    // open. BRAND_IBAN is only for a provider without transfer accounts.
    const virtual = inv.customerId && provider.bankTransferAccount
      ? await provider.bankTransferAccount(inv.customerId, inv.currency, org.address.country)
      : null;
    const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : undefined);
    const lines: EInvoiceLine[] = inv.lines.map((l, i) => ({
      id: String(i + 1),
      name: l.description,
      quantity: l.quantity,
      net: l.net,
      tax: l.tax,
      percent: l.percent,
      category: categoryOf(l),
    }));
    const xml = ublInvoice({
      number: inv.number,
      issueDate: day(inv.created)!,
      dueDate: day(inv.dueDate),
      currency: inv.currency,
      buyerReference: row.buyerReference ?? undefined,
      seller: {
        name: identity.legalName || this.config.BRAND_NAME,
        ...sellerAddress,
        country: (this.config.BRAND_COUNTRY || vat?.slice(0, 2) || 'AT').toUpperCase(),
        vatId: vat,
        email: identity.email || undefined,
        phone: this.config.BRAND_PHONE || undefined,
      },
      buyer: {
        name: org.name,
        street: [org.address.line1, org.address.line2].filter(Boolean).join(', '),
        city: org.address.city,
        postalCode: org.address.postalCode,
        country: org.address.country,
        vatId: org.vatId,
        email: org.email,
      },
      lines,
      iban: virtual?.iban ?? (this.config.BRAND_IBAN || undefined),
      bic: virtual ? (virtual.bic ?? undefined) : (this.config.BRAND_BIC || undefined),
      paymentReference: inv.number,
    });
    return { filename: `${inv.number}.xml`, xml };
  }

  private async row(appId: string, id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundError('Invoice', id);
    const rows = await this.db.select().from(orgInvoices).where(and(eq(orgInvoices.appId, appId), eq(orgInvoices.id, id))).limit(1);
    if (!rows[0]) throw new NotFoundError('Invoice', id);
    return rows[0];
  }
}

function categoryOf(line: { tax: number; reason: string | null }): EInvoiceLine['category'] {
  if (line.reason === 'reverse_charge') return 'AE';
  if (line.tax > 0) return 'S';
  if (line.reason && /exempt|not_subject|not_collecting|excluded/.test(line.reason)) return 'E';
  return 'Z';
}

function view(row: typeof orgInvoices.$inferSelect) {
  return {
    id: row.id,
    providerInvoiceId: row.providerInvoiceId,
    number: row.number,
    status: row.status,
    amountDue: row.amountDue,
    amountPaid: row.amountPaid,
    currency: row.currency,
    dueDate: row.dueDate?.toISOString() ?? null,
    paidAt: row.paidAt?.toISOString() ?? null,
    hostedInvoiceUrl: row.hostedInvoiceUrl,
    pdfUrl: row.pdfUrl,
    buyerReference: row.buyerReference,
    organisation: row.organisation,
    metadata: row.metadata,
    createdAt: row.createdAt.toISOString(),
  };
}
