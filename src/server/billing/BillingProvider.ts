import crypto from 'node:crypto';

export interface PlanTemplate {
  name: string;
  audience: string;
  maxUsers: number;
  storageQuotaBytes: number;
  maxFileSizeBytes: number;
  maxTelegramAccounts: number;
  maxDevices: number;
  maxShareLinks: number;
  retentionDays: number;
  monthlyPriceCents?: number;
  currency?: string;
}

export interface InvoiceCreationRequest {
  tenantId: string;
  planCode: string;
  planTemplate: PlanTemplate;
  periodStart: Date;
  periodEnd: Date;
}

export interface InvoiceCreationResult {
  invoiceNumber: string;
  amountCents: number;
  currency: string;
  status: 'draft' | 'paid';
  externalProvider: string;
  externalReference: string;
}

/**
 * Gateway-agnostic Billing Provider contract.
 * Deployments can plug in Stripe, Paddle, SSLCommerz, or enterprise manual invoicing
 * without modifying tenant quota enforcement or subscription persistence.
 */
export interface BillingProviderAdapter {
  readonly providerCode: string;
  createPlanChangeInvoice(req: InvoiceCreationRequest): Promise<InvoiceCreationResult>;
}

class ConfigurableInvoiceAdapter implements BillingProviderAdapter {
  readonly providerCode = process.env['BILLING_PROVIDER'] || 'internal_modular';

  async createPlanChangeInvoice(req: InvoiceCreationRequest): Promise<InvoiceCreationResult> {
    const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
    const yyyymm = req.periodStart.toISOString().slice(0, 7).replace('-', '');
    const amountCents = Math.max(0, Number(req.planTemplate.monthlyPriceCents ?? 0));
    const currency = req.planTemplate.currency || 'USD';

    return {
      invoiceNumber: `INV-${yyyymm}-${suffix}`,
      amountCents,
      currency,
      status: amountCents === 0 ? 'paid' : 'draft',
      externalProvider: this.providerCode,
      externalReference: `${this.providerCode}:${req.planCode}:${suffix}`,
    };
  }
}

export const billingProvider: BillingProviderAdapter = new ConfigurableInvoiceAdapter();

export const DEFAULT_PLAN_TEMPLATES: Record<string, PlanTemplate> = {
  free: {
    name: 'Free',
    audience: 'Individual evaluation',
    maxUsers: 1,
    storageQuotaBytes: 5 * 1024 * 1024 * 1024,
    maxFileSizeBytes: 500 * 1024 * 1024,
    maxTelegramAccounts: 1,
    maxDevices: 3,
    maxShareLinks: 10,
    retentionDays: 30,
    monthlyPriceCents: 0,
    currency: 'USD',
  },
  personal: {
    name: 'Personal',
    audience: 'Individual power user',
    maxUsers: 1,
    storageQuotaBytes: 100 * 1024 * 1024 * 1024,
    maxFileSizeBytes: 2 * 1024 * 1024 * 1024,
    maxTelegramAccounts: 3,
    maxDevices: 10,
    maxShareLinks: 100,
    retentionDays: 90,
    monthlyPriceCents: 0,
    currency: 'USD',
  },
  business: {
    name: 'Business',
    audience: 'Companies with teams & departments',
    maxUsers: 50,
    storageQuotaBytes: 1024 * 1024 * 1024 * 1024,
    maxFileSizeBytes: 2 * 1024 * 1024 * 1024,
    maxTelegramAccounts: 10,
    maxDevices: 200,
    maxShareLinks: 1000,
    retentionDays: 180,
    monthlyPriceCents: 0,
    currency: 'USD',
  },
  enterprise: {
    name: 'Enterprise',
    audience: 'Large multi-branch organizations',
    maxUsers: 500,
    storageQuotaBytes: 10 * 1024 * 1024 * 1024 * 1024,
    maxFileSizeBytes: 4 * 1024 * 1024 * 1024,
    maxTelegramAccounts: 50,
    maxDevices: 2000,
    maxShareLinks: 10000,
    retentionDays: 365,
    monthlyPriceCents: 0,
    currency: 'USD',
  },
};
