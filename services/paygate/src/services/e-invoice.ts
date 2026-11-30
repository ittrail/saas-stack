/**
 * AN E-INVOICE FOR A PUBLIC BODY (order S14), made here, without a service.
 *
 * EN 16931 in its UBL 2.1 syntax — the format German (XRechnung) and Austrian
 * (e-Rechnung an den Bund, PEPPOL) public buyers accept. With a buyer
 * reference (a German Leitweg-ID) the CIUS is XRechnung 3.0, without one it
 * is PEPPOL BIS Billing 3.0. The model is built from the provider's finalized
 * invoice and the operator's identity (`BRAND_*`); amounts arrive in minor
 * units and are written with two decimals.
 *
 * What it does not do: validate against the official Schematron (no external
 * tool at runtime). An XRechnung built here passed the KoSIT validator 1.6.3
 * with the XRechnung 3.0.2 configuration (2026-10-23) once the unit price kept
 * its decimals and the seller had a phone (BR-DE-6, BRAND_PHONE); run one
 * again after changing this file.
 */

export interface EInvoiceParty {
  name: string;
  street?: string;
  city?: string;
  postalCode?: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
  vatId?: string;
  email?: string;
  phone?: string;
  contactName?: string;
}

export interface EInvoiceLine {
  id: string;
  name: string;
  quantity: number;
  /** Net line amount, minor units. */
  net: number;
  /** Tax on the line, minor units. */
  tax: number;
  /** VAT rate in percent. */
  percent: number;
  /** S standard, AE reverse charge, E exempt, Z zero rated. */
  category: 'S' | 'AE' | 'E' | 'Z';
}

export interface EInvoiceModel {
  number: string;
  issueDate: string; // YYYY-MM-DD
  dueDate?: string;
  currency: string;
  buyerReference?: string;
  seller: EInvoiceParty;
  buyer: EInvoiceParty;
  lines: EInvoiceLine[];
  /** For credit transfer: where to pay. */
  iban?: string;
  bic?: string;
  paymentReference?: string;
  note?: string;
}

const XRECHNUNG = 'urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0';
const PEPPOL = 'urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0';
const PEPPOL_PROFILE = 'urn:fdc:peppol.eu:2017:poacc:billing:01:1.0';

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

function money(minor: number): string {
  return (minor / 100).toFixed(2);
}

/**
 * The net unit price of a line. Quantity × price must BE the line amount
 * (PEPPOL-EN16931-R120): 25 seats of a 49.99 gross price are 1050.21 net, a
 * unit price of 42.0084, and a rounded 42.01 makes the invoice wrong by four
 * cents. So the price keeps the decimals it needs (BT-146 is not limited to
 * two, unlike the amounts), up to six — enough for any line to round back.
 */
function unitPrice(net: number, quantity: number): string {
  const q = Math.max(1, quantity);
  if (net % q === 0) return money(net / q);
  return (net / q / 100).toFixed(6).replace(/0+$/, '');
}

function party(tag: 'AccountingSupplierParty' | 'AccountingCustomerParty', p: EInvoiceParty, seller: boolean): string {
  const vat = p.vatId?.replace(/\s+/g, '');
  return `<cac:${tag}><cac:Party>`
    + (p.email ? `<cbc:EndpointID schemeID="EM">${esc(p.email)}</cbc:EndpointID>` : '')
    + `<cac:PartyName><cbc:Name>${esc(p.name)}</cbc:Name></cac:PartyName>`
    + `<cac:PostalAddress>`
    + (p.street ? `<cbc:StreetName>${esc(p.street)}</cbc:StreetName>` : '')
    + (p.city ? `<cbc:CityName>${esc(p.city)}</cbc:CityName>` : '')
    + (p.postalCode ? `<cbc:PostalZone>${esc(p.postalCode)}</cbc:PostalZone>` : '')
    + `<cac:Country><cbc:IdentificationCode>${esc(p.country.toUpperCase())}</cbc:IdentificationCode></cac:Country>`
    + `</cac:PostalAddress>`
    + (vat ? `<cac:PartyTaxScheme><cbc:CompanyID>${esc(vat)}</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>` : '')
    + `<cac:PartyLegalEntity><cbc:RegistrationName>${esc(p.name)}</cbc:RegistrationName></cac:PartyLegalEntity>`
    + (seller
      ? `<cac:Contact><cbc:Name>${esc(p.contactName ?? p.name)}</cbc:Name>`
        + (p.phone ? `<cbc:Telephone>${esc(p.phone)}</cbc:Telephone>` : '')
        + (p.email ? `<cbc:ElectronicMail>${esc(p.email)}</cbc:ElectronicMail>` : '')
        + `</cac:Contact>`
      : '')
    + `</cac:Party></cac:${tag}>`;
}

/** The tax breakdown: one subtotal per (category, rate), as EN 16931 requires. */
export function taxSubtotals(lines: EInvoiceLine[]): Array<{ category: EInvoiceLine['category']; percent: number; taxable: number; tax: number }> {
  const groups = new Map<string, { category: EInvoiceLine['category']; percent: number; taxable: number; tax: number }>();
  for (const line of lines) {
    const key = `${line.category}:${line.percent}`;
    const g = groups.get(key) ?? { category: line.category, percent: line.percent, taxable: 0, tax: 0 };
    g.taxable += line.net;
    g.tax += line.tax;
    groups.set(key, g);
  }
  return [...groups.values()];
}

export function ublInvoice(model: EInvoiceModel): string {
  const net = model.lines.reduce((sum, l) => sum + l.net, 0);
  const tax = model.lines.reduce((sum, l) => sum + l.tax, 0);
  const cur = esc(model.currency.toUpperCase());
  const subtotals = taxSubtotals(model.lines);
  const exemption = (c: EInvoiceLine['category']) =>
    c === 'AE' ? '<cbc:TaxExemptionReasonCode>VATEX-EU-AE</cbc:TaxExemptionReasonCode><cbc:TaxExemptionReason>Reverse charge</cbc:TaxExemptionReason>'
      : c === 'E' ? '<cbc:TaxExemptionReason>Exempt</cbc:TaxExemptionReason>' : '';

  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" '
    + 'xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" '
    + 'xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">'
    + `<cbc:CustomizationID>${model.buyerReference ? XRECHNUNG : PEPPOL}</cbc:CustomizationID>`
    + `<cbc:ProfileID>${PEPPOL_PROFILE}</cbc:ProfileID>`
    + `<cbc:ID>${esc(model.number)}</cbc:ID>`
    + `<cbc:IssueDate>${esc(model.issueDate)}</cbc:IssueDate>`
    + (model.dueDate ? `<cbc:DueDate>${esc(model.dueDate)}</cbc:DueDate>` : '')
    + '<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>'
    + (model.note ? `<cbc:Note>${esc(model.note)}</cbc:Note>` : '')
    + `<cbc:DocumentCurrencyCode>${cur}</cbc:DocumentCurrencyCode>`
    + (model.buyerReference ? `<cbc:BuyerReference>${esc(model.buyerReference)}</cbc:BuyerReference>` : `<cbc:BuyerReference>${esc(model.number)}</cbc:BuyerReference>`)
    + party('AccountingSupplierParty', model.seller, true)
    + party('AccountingCustomerParty', model.buyer, false)
    + (model.iban
      ? '<cac:PaymentMeans><cbc:PaymentMeansCode>58</cbc:PaymentMeansCode>'
        + (model.paymentReference ? `<cbc:PaymentID>${esc(model.paymentReference)}</cbc:PaymentID>` : '')
        + `<cac:PayeeFinancialAccount><cbc:ID>${esc(model.iban.replace(/\s+/g, ''))}</cbc:ID>`
        + (model.bic ? `<cac:FinancialInstitutionBranch><cbc:ID>${esc(model.bic)}</cbc:ID></cac:FinancialInstitutionBranch>` : '')
        + '</cac:PayeeFinancialAccount></cac:PaymentMeans>'
      : '<cac:PaymentMeans><cbc:PaymentMeansCode>30</cbc:PaymentMeansCode></cac:PaymentMeans>')
    + `<cac:TaxTotal><cbc:TaxAmount currencyID="${cur}">${money(tax)}</cbc:TaxAmount>`
    + subtotals.map((g) => `<cac:TaxSubtotal><cbc:TaxableAmount currencyID="${cur}">${money(g.taxable)}</cbc:TaxableAmount>`
      + `<cbc:TaxAmount currencyID="${cur}">${money(g.tax)}</cbc:TaxAmount>`
      + `<cac:TaxCategory><cbc:ID>${g.category}</cbc:ID><cbc:Percent>${g.percent.toFixed(2)}</cbc:Percent>${exemption(g.category)}`
      + '<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:TaxCategory></cac:TaxSubtotal>').join('')
    + '</cac:TaxTotal>'
    + '<cac:LegalMonetaryTotal>'
    + `<cbc:LineExtensionAmount currencyID="${cur}">${money(net)}</cbc:LineExtensionAmount>`
    + `<cbc:TaxExclusiveAmount currencyID="${cur}">${money(net)}</cbc:TaxExclusiveAmount>`
    + `<cbc:TaxInclusiveAmount currencyID="${cur}">${money(net + tax)}</cbc:TaxInclusiveAmount>`
    + `<cbc:PayableAmount currencyID="${cur}">${money(net + tax)}</cbc:PayableAmount>`
    + '</cac:LegalMonetaryTotal>'
    + model.lines.map((l) => '<cac:InvoiceLine>'
      + `<cbc:ID>${esc(l.id)}</cbc:ID>`
      + `<cbc:InvoicedQuantity unitCode="C62">${l.quantity}</cbc:InvoicedQuantity>`
      + `<cbc:LineExtensionAmount currencyID="${cur}">${money(l.net)}</cbc:LineExtensionAmount>`
      + `<cac:Item><cbc:Name>${esc(l.name)}</cbc:Name>`
      + `<cac:ClassifiedTaxCategory><cbc:ID>${l.category}</cbc:ID><cbc:Percent>${l.percent.toFixed(2)}</cbc:Percent><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:ClassifiedTaxCategory></cac:Item>`
      + `<cac:Price><cbc:PriceAmount currencyID="${cur}">${unitPrice(l.net, l.quantity)}</cbc:PriceAmount></cac:Price>`
      + '</cac:InvoiceLine>').join('')
    + '</Invoice>\n';
}

/** "Musterstraße 1, 12345 Musterstadt, Österreich" → street, postal code, city — best effort. */
export function splitAddress(lines: string[]): { street?: string; postalCode?: string; city?: string } {
  const street = lines[0]?.trim();
  const second = lines[1]?.trim() ?? '';
  const m = /^([A-Z]{0,2}-?\d{3,6})\s+(.+)$/.exec(second);
  return { street, postalCode: m?.[1], city: m?.[2] ?? (second || undefined) };
}
