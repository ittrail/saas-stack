/**
 * Order S14: invoices for organisations, paid by transfer, and the e-invoice
 * a public body accepts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Logger } from '@saas-stack/shared';
import { ublInvoice, splitAddress, taxSubtotals } from '../src/services/e-invoice.js';
import { OrgInvoiceService, type ProviderInvoice } from '../src/services/org-invoices.js';
import { StripeAdapter } from '../src/adapters/stripe/index.js';

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } } as unknown as Logger;

const model = {
  number: 'RB-0001',
  issueDate: '2026-10-23',
  dueDate: '2026-11-22',
  currency: 'EUR',
  buyerReference: '04011000-12345-67',
  seller: { name: 'Example Operator GmbH', street: 'Musterstraße 1', city: 'Musterstadt', postalCode: '12345', country: 'AT', vatId: 'ATU12345678', email: 'operator@example.test' },
  buyer: { name: 'Volksschule Musterstadt', street: 'Schulweg 2', city: 'Musterstadt', postalCode: '12345', country: 'DE', email: 'sekretariat@vs.example' },
  lines: [
    { id: '1', name: 'Demo App — Alles (1 year) <Klasse 2a>', quantity: 25, net: 104_978, tax: 19_946, percent: 19, category: 'S' as const },
  ],
  iban: 'AT61 1904 3002 3457 3201',
  bic: 'BKAUATWW',
  paymentReference: 'RB-0001',
};

describe('the e-invoice', () => {
  const xml = ublInvoice(model);

  it('is an EN 16931 UBL invoice, XRechnung with a Leitweg-ID', () => {
    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"/);
    assert.match(xml, /<cbc:CustomizationID>urn:cen\.eu:en16931:2017#compliant#urn:xeinkauf\.de:kosit:xrechnung_3\.0<\/cbc:CustomizationID>/);
    assert.match(xml, /<cbc:BuyerReference>04011000-12345-67<\/cbc:BuyerReference>/);
    assert.match(xml, /<cbc:InvoiceTypeCode>380<\/cbc:InvoiceTypeCode>/);
  });

  it('is PEPPOL BIS 3.0 without one', () => {
    assert.match(ublInvoice({ ...model, buyerReference: undefined }), /poacc:billing:3\.0<\/cbc:CustomizationID>/);
  });

  it('adds up: net, tax, gross, per line and in the breakdown', () => {
    assert.match(xml, /<cbc:LineExtensionAmount currencyID="EUR">1049\.78<\/cbc:LineExtensionAmount>/);
    assert.match(xml, /<cac:TaxTotal><cbc:TaxAmount currencyID="EUR">199\.46<\/cbc:TaxAmount>/);
    assert.match(xml, /<cbc:PayableAmount currencyID="EUR">1249\.24<\/cbc:PayableAmount>/);
    assert.match(xml, /<cbc:InvoicedQuantity unitCode="C62">25<\/cbc:InvoicedQuantity>/);
    // 1049.78 / 25 = 41.9912: the unit price keeps the decimals it needs, so
    // quantity × price IS the line amount (PEPPOL-EN16931-R120, which the
    // KoSIT validator raised for a rounded 41.99).
    assert.match(xml, /<cbc:PriceAmount currencyID="EUR">41\.9912<\/cbc:PriceAmount>/);
    assert.deepEqual(taxSubtotals(model.lines), [{ category: 'S', percent: 19, taxable: 104_978, tax: 19_946 }]);
  });

  it('names the seller with VAT id and contact, and where to transfer to', () => {
    assert.match(xml, /<cbc:CompanyID>ATU12345678<\/cbc:CompanyID>/);
    assert.match(xml, /<cbc:ElectronicMail>operator@example\.test<\/cbc:ElectronicMail>/);
    assert.match(xml, /<cbc:PaymentMeansCode>58<\/cbc:PaymentMeansCode><cbc:PaymentID>RB-0001<\/cbc:PaymentID><cac:PayeeFinancialAccount><cbc:ID>AT611904300234573201<\/cbc:ID>/);
  });

  it('a unit price that divides evenly keeps two decimals, one that does not keeps what it needs', () => {
    const even = ublInvoice({ ...model, lines: [{ ...model.lines[0], quantity: 2, net: 9_998 }] });
    assert.match(even, /<cbc:PriceAmount currencyID="EUR">49\.99<\/cbc:PriceAmount>/);
    const third = ublInvoice({ ...model, lines: [{ ...model.lines[0], quantity: 3, net: 100 }] });
    const price = Number(/<cbc:PriceAmount currencyID="EUR">([\d.]+)</.exec(third)![1]);
    assert.equal(Math.round(price * 3 * 100), 100, `3 × ${price} must round to the line's 1.00`);
  });

  it('escapes what it is given', () => {
    assert.match(xml, /Alles \(1 year\) &lt;Klasse 2a&gt;/);
    assert.doesNotMatch(xml, /<Klasse/);
  });

  it('a reverse-charged line says so', () => {
    const rc = ublInvoice({ ...model, lines: [{ ...model.lines[0], tax: 0, percent: 0, category: 'AE' }] });
    assert.match(rc, /<cbc:ID>AE<\/cbc:ID><cbc:Percent>0\.00<\/cbc:Percent><cbc:TaxExemptionReasonCode>VATEX-EU-AE/);
  });

  it('splits an operator address', () => {
    assert.deepEqual(splitAddress(['Musterstraße 1', '12345 Musterstadt', 'Österreich']), { street: 'Musterstraße 1', postalCode: '12345', city: 'Musterstadt' });
  });
});

describe('an organisation invoice', () => {
  it('prices a tier for its seats from the catalogue and keeps the record', async () => {
    const created: Array<Record<string, unknown>> = [];
    const provider = {
      createOrganisationInvoice: async (input: Record<string, unknown>) => {
        created.push(input);
        return {
          id: 'in_1', customerId: 'cus_org', number: 'RB-0001', status: 'open', currency: 'EUR', amountDue: 124_975, amountPaid: 0,
          created: new Date('2026-10-23T00:00:00Z'), dueDate: new Date('2026-11-22T00:00:00Z'), paidAt: null,
          hostedInvoiceUrl: 'https://invoice.stripe.com/i/x', pdfUrl: 'https://pay.stripe.com/invoice/x/pdf',
          customer: { name: null, email: null, address: null, vatId: null }, lines: [],
        } satisfies ProviderInvoice;
      },
      getOrganisationInvoice: async () => { throw new Error('unused'); },
    };
    const inserted: Array<Record<string, unknown>> = [];
    const db = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ configData: { annualPrice: '49.99', currency: 'EUR' }, displayName: { en: 'All', de: 'Alles' }, providerProductId: 'prod_1' }] }) }) }),
      insert: () => ({ values: (v: Record<string, unknown>) => ({ returning: async () => { inserted.push(v); return [{ id: 'a7c8e5f0-0000-4000-8000-000000000001', createdAt: new Date(), ...v }]; } }) }),
    };
    const service = new OrgInvoiceService(db as never, provider, { BRAND_NAME: 'Stack' } as never, silent);
    const out = await service.create('demoapp', 'Demo App', {
      organisation: { name: 'VS Musterstadt', email: 'vs@example.org', address: { line1: 'Schulweg 2', postalCode: '12345', city: 'Musterstadt', country: 'DE' }, locale: 'de' },
      lines: [{ tier: 'alles', cycle: 'yearly', seats: 25 }],
      buyerReference: '04011000-12345-67',
    });
    const req = created[0] as { lines: Array<Record<string, unknown>>; metadata: Record<string, string>; daysUntilDue: number };
    assert.deepEqual(req.lines[0], { description: 'Demo App — Alles (1 year)', quantity: 25, unitAmount: 4999, productId: 'prod_1', currency: 'EUR' });
    assert.equal(req.daysUntilDue, 30);
    assert.equal(req.metadata.org_invoice, 'true');
    assert.equal(req.metadata.buyer_reference, '04011000-12345-67');
    assert.equal(out.status, 'open');
    assert.equal(inserted[0].amountDue, '1249.75');
  });

  it('is refused on a provider that cannot invoice', async () => {
    const service = new OrgInvoiceService({} as never, null, { BRAND_NAME: 'Stack' } as never, silent);
    await assert.rejects(service.create('a', 'A', { organisation: {} as never, lines: [] }), /Stripe/);
  });
});

describe('Stripe, for an organisation', () => {
  it('maps a paid, voided or uncollectible ORGANISATION invoice event, and nothing else', async () => {
    const stripe = new StripeAdapter({ secretKey: 'sk', webhookSecret: 'wh' }, silent);
    const map = (type: string, metadata: Record<string, string>) =>
      (stripe as unknown as { mapEventType(t: string, o: unknown): string | null }).mapEventType(type, { metadata });
    assert.equal(map('invoice.paid', { org_invoice: 'true' }), 'org_invoice.updated');
    assert.equal(map('invoice.voided', { org_invoice: 'true' }), 'org_invoice.updated');
    assert.equal(map('invoice.paid', {}), null);
  });
});

/**
 * Stripe's bank transfer gives every customer a virtual IBAN; a transfer to it
 * pays the invoice by itself. A transfer to the operator's own account would
 * leave the invoice open for ever — so the invoice asks for bank transfer,
 * and the e-invoice names the account Stripe gave this customer.
 */
describe('paid by transfer at Stripe', () => {
  type Call = { method: string; path: string; form: URLSearchParams };
  function fakeStripe(answer: (call: Call) => { status?: number; body: unknown }) {
    const calls: Call[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const call = { method: (init?.method ?? 'GET').toUpperCase(), path: new URL(String(url)).pathname, form: new URLSearchParams(typeof init?.body === 'string' ? init.body : '') };
      calls.push(call);
      const { status = 200, body } = answer(call);
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    return { calls, restore: () => { globalThis.fetch = original; } };
  }
  const org = (country: string) => ({ name: 'VS', email: 'vs@example.org', address: { line1: 'Schulweg 2', postalCode: '12345', city: 'Musterstadt', country } });
  const invoiceBody = { id: 'in_1', customer: 'cus_org', status: 'open', currency: 'eur', amount_due: 100, amount_paid: 0, created: 1, lines: { data: [] } };
  const create = (stripe: StripeAdapter, country: string) =>
    stripe.createOrganisationInvoice({ organisation: org(country), lines: [{ description: 'x', quantity: 1, unitAmount: 100 }], currency: 'EUR', daysUntilDue: 30, metadata: { app_id: 'a', org_invoice: 'true' } });
  const paymentField = (form: URLSearchParams, suffix: string) => form.get(`payment_settings${suffix}`);

  it("asks for bank transfer, with an account in the buyer's country where Stripe has one", async () => {
    const fake = fakeStripe((c) => ({ body: c.path === '/v1/customers' ? { id: 'cus_org' } : invoiceBody }));
    try {
      await create(new StripeAdapter({ secretKey: 'sk', webhookSecret: 'wh' }, silent), 'DE');
      const inv = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/invoices')!.form;
      assert.equal(paymentField(inv, '[payment_method_types][0]'), 'customer_balance');
      assert.equal(paymentField(inv, '[payment_method_options][customer_balance][funding_type]'), 'bank_transfer');
      assert.equal(paymentField(inv, '[payment_method_options][customer_balance][bank_transfer][type]'), 'eu_bank_transfer');
      assert.equal(paymentField(inv, '[payment_method_options][customer_balance][bank_transfer][eu_bank_transfer][country]'), 'DE');
    } finally { fake.restore(); }
  });

  it('a buyer in Austria gets a German account (Stripe issues none in AT)', async () => {
    const fake = fakeStripe((c) => ({ body: c.path === '/v1/customers' ? { id: 'cus_org' } : invoiceBody }));
    try {
      await create(new StripeAdapter({ secretKey: 'sk', webhookSecret: 'wh' }, silent), 'AT');
      const inv = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/invoices')!.form;
      assert.equal(paymentField(inv, '[payment_method_options][customer_balance][bank_transfer][eu_bank_transfer][country]'), 'DE');
    } finally { fake.restore(); }
  });

  it('an account without bank transfer still invoices, with its default payment methods', async () => {
    let refused = 0;
    const fake = fakeStripe((c) => {
      if (c.path === '/v1/customers') return { body: { id: 'cus_org' } };
      if (c.method === 'POST' && c.path === '/v1/invoices' && c.form.has('payment_settings[payment_method_types][0]')) {
        refused++;
        return { status: 400, body: { error: { message: 'The payment method type customer_balance is invalid.' } } };
      }
      return { body: invoiceBody };
    });
    try {
      const out = await create(new StripeAdapter({ secretKey: 'sk', webhookSecret: 'wh' }, silent), 'DE');
      assert.equal(refused, 1);
      assert.equal(fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/invoices').length, 2);
      assert.equal(out.id, 'in_1');
    } finally { fake.restore(); }
  });

  it("reads the customer's virtual account from its funding instructions", async () => {
    const fake = fakeStripe(() => ({ body: { bank_transfer: { country: 'DE', type: 'eu_bank_transfer', financial_addresses: [
      { type: 'iban', iban: { account_holder_name: 'Example Operator GmbH', bic: 'SXPYDEHH', country: 'DE', iban: 'DE00123456789012345678' } },
    ] } } }));
    try {
      const out = await new StripeAdapter({ secretKey: 'sk', webhookSecret: 'wh' }, silent).bankTransferAccount('cus_org', 'EUR', 'AT');
      assert.deepEqual(out, { iban: 'DE00123456789012345678', bic: 'SXPYDEHH', accountHolderName: 'Example Operator GmbH' });
      const call = fake.calls[0];
      assert.equal(call.path, '/v1/customers/cus_org/funding_instructions');
      assert.equal(call.form.get('funding_type'), 'bank_transfer');
      assert.equal(call.form.get('currency'), 'eur');
      assert.equal(call.form.get('bank_transfer[type]'), 'eu_bank_transfer');
      assert.equal(call.form.get('bank_transfer[eu_bank_transfer][country]'), 'DE');
    } finally { fake.restore(); }
  });

  it('has no virtual account outside EUR, or when Stripe refuses', async () => {
    const stripe = new StripeAdapter({ secretKey: 'sk', webhookSecret: 'wh' }, silent);
    assert.equal(await stripe.bankTransferAccount('cus_org', 'USD', 'DE'), null);
    const fake = fakeStripe(() => ({ status: 400, body: { error: { message: 'not enabled' } } }));
    try {
      assert.equal(await stripe.bankTransferAccount('cus_org', 'EUR', 'DE'), null);
    } finally { fake.restore(); }
  });
});

describe('the e-invoice names where to pay', () => {
  const finalInvoice: ProviderInvoice = {
    id: 'in_1', customerId: 'cus_org', number: 'RB-0001', status: 'open', currency: 'EUR', amountDue: 11_900, amountPaid: 0,
    created: new Date('2026-10-23T00:00:00Z'), dueDate: new Date('2026-11-22T00:00:00Z'), paidAt: null, hostedInvoiceUrl: null, pdfUrl: null,
    customer: { name: null, email: null, address: null, vatId: null },
    lines: [{ description: 'x', quantity: 1, net: 10_000, tax: 1_900, percent: 19, reason: null }],
  };
  const row = { id: 'a7c8e5f0-0000-4000-8000-000000000001', providerInvoiceId: 'in_1', buyerReference: null,
    organisation: { name: 'VS', email: 'vs@example.org', address: { line1: 'Schulweg 2', postalCode: '12345', city: 'Musterstadt', country: 'DE' } } };
  const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }) };
  const config = {
    BRAND_NAME: 'Stack', BRAND_LEGAL_NAME: 'Example Operator GmbH', BRAND_ADDRESS: 'Musterstraße 1\n12345 Musterstadt', BRAND_EMAIL: 'operator@example.test', BRAND_PHONE: '',
    BRAND_REGISTER: '', BRAND_VAT_ID: 'ATU12345678', BRAND_REPRESENTATIVE: '', BRAND_COUNTRY: 'AT', BRAND_IBAN: 'AT61 1904 3002 3457 3201', BRAND_BIC: 'BKAUATWW',
  };

  it("the customer's virtual account at Stripe, so the transfer pays the invoice", async () => {
    const provider = {
      createOrganisationInvoice: async () => finalInvoice,
      getOrganisationInvoice: async () => finalInvoice,
      bankTransferAccount: async () => ({ iban: 'DE00123456789012345678', bic: 'SXPYDEHH', accountHolderName: 'Example Operator GmbH' }),
    };
    const { xml } = await new OrgInvoiceService(db as never, provider, config as never, silent).eInvoice('a', row.id);
    assert.match(xml, /<cac:PayeeFinancialAccount><cbc:ID>DE00123456789012345678<\/cbc:ID>/);
    assert.doesNotMatch(xml, /AT611904300234573201/);
  });

  it("an XRechnung without the seller's phone is refused, naming BRAND_PHONE (BR-DE-6)", async () => {
    const withRef = { ...row, buyerReference: '04011000-12345-67' };
    const refDb = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [withRef] }) }) }) };
    const provider = { createOrganisationInvoice: async () => finalInvoice, getOrganisationInvoice: async () => finalInvoice, bankTransferAccount: async () => null };
    await assert.rejects(new OrgInvoiceService(refDb as never, provider, config as never, silent).eInvoice('a', row.id), /BRAND_PHONE/);
    const { xml } = await new OrgInvoiceService(refDb as never, provider, { ...config, BRAND_PHONE: '+43 732 99 71 89' } as never, silent).eInvoice('a', row.id);
    assert.match(xml, /<cbc:Telephone>\+43 732 99 71 89<\/cbc:Telephone>/);
  });

  it("the operator's own account only when Stripe has none", async () => {
    const provider = { createOrganisationInvoice: async () => finalInvoice, getOrganisationInvoice: async () => finalInvoice, bankTransferAccount: async () => null };
    const { xml } = await new OrgInvoiceService(db as never, provider, config as never, silent).eInvoice('a', row.id);
    assert.match(xml, /<cac:PayeeFinancialAccount><cbc:ID>AT611904300234573201<\/cbc:ID>/);
  });
});
