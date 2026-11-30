import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ValidationError } from '@saas-stack/shared';
import type { OrgInvoiceService } from '../services/org-invoices.js';

/**
 * Invoices for organisations (order S14), app key only: the app sells a
 * school a class licence, the school pays by transfer against the invoice,
 * the app asks whether it has been paid.
 */

const amount = z.string().regex(/^\d+(\.\d{1,2})?$/, 'an amount like "149.99"');

const createSchema = z.object({
  organisation: z.object({
    name: z.string().trim().min(1).max(255),
    email: z.string().trim().email(),
    address: z.object({
      line1: z.string().trim().min(1).max(255),
      line2: z.string().trim().max(255).optional(),
      postalCode: z.string().trim().min(1).max(20),
      city: z.string().trim().min(1).max(100),
      country: z.string().length(2),
    }).strict(),
    vatId: z.string().trim().max(32).optional(),
    locale: z.enum(['en', 'de', 'fr', 'es']).optional(),
  }).strict(),
  lines: z.array(z.object({
    tier: z.string().min(1).optional(),
    cycle: z.enum(['monthly', 'yearly', 'once']).optional(),
    seats: z.number().int().min(1).max(10_000).optional(),
    description: z.string().min(1).max(500).optional(),
    unitAmount: amount.optional(),
    quantity: z.number().int().min(1).max(10_000).optional(),
  }).strict().refine((l) => Boolean(l.tier) !== Boolean(l.description && l.unitAmount), 'a line names a tier, or a description and a unitAmount'))
    .min(1).max(50),
  currency: z.string().length(3).optional(),
  daysUntilDue: z.number().int().min(1).max(120).optional(),
  // A German public buyer's Leitweg-ID; makes the e-invoice an XRechnung.
  buyerReference: z.string().trim().min(1).max(200).optional(),
  metadata: z.record(z.string().max(40), z.string().max(500)).optional()
    .refine((m) => !m || Object.keys(m).length <= 20, 'at most 20 metadata keys'),
}).strict();

export async function orgInvoiceRoutes(
  fastify: FastifyInstance,
  options: {
    orgInvoices: OrgInvoiceService;
    appAdminAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    resolveAppName: (appId: string) => Promise<string>;
  },
): Promise<void> {
  const { orgInvoices, appAdminAuth, resolveAppName } = options;

  // POST /api/v1/:appId/org-invoices
  fastify.post<{ Params: { appId: string }; Body: unknown }>(
    '/api/v1/:appId/org-invoices',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const parsed = createSchema.safeParse(request.body);
      if (!parsed.success) throw new ValidationError('Invalid invoice', { issues: parsed.error.issues });
      const { appId } = request.params;
      const invoice = await orgInvoices.create(appId, await resolveAppName(appId), parsed.data);
      return reply.status(201).send({ data: invoice });
    },
  );

  // GET /api/v1/:appId/org-invoices/:invoiceId
  fastify.get<{ Params: { appId: string; invoiceId: string } }>(
    '/api/v1/:appId/org-invoices/:invoiceId',
    { preHandler: appAdminAuth },
    async (request, reply) => reply.send({ data: await orgInvoices.status(request.params.appId, request.params.invoiceId) }),
  );

  // GET /api/v1/:appId/org-invoices/:invoiceId/e-invoice
  fastify.get<{ Params: { appId: string; invoiceId: string } }>(
    '/api/v1/:appId/org-invoices/:invoiceId/e-invoice',
    { preHandler: appAdminAuth },
    async (request, reply) => {
      const { filename, xml } = await orgInvoices.eInvoice(request.params.appId, request.params.invoiceId);
      return reply
        .header('Content-Type', 'application/xml; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="${filename.replace(/[^\w.-]/g, '_')}"`)
        .send(xml);
    },
  );
}
