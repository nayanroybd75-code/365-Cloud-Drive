import { Router, type Response } from 'express';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../../db/index.ts';
import { billingRecords, subscriptions, systemSettings, tenants } from '../../../db/schema.ts';
import {
  billingProvider,
  DEFAULT_PLAN_TEMPLATES,
  type PlanTemplate,
} from '../../billing/BillingProvider.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { recordAuditLog } from '../../services/auditService.ts';

const router = Router();

const changePlanSchema = z.object({
  planCode: z.enum(['free', 'personal', 'business', 'enterprise']),
});

export async function loadPlanTemplates(): Promise<Record<string, PlanTemplate>> {
  const [row] = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, 'subscription_plan_templates'))
    .limit(1);

  if (row && row.valueJson && typeof row.valueJson === 'object') {
    return {
      ...DEFAULT_PLAN_TEMPLATES,
      ...(row.valueJson as Record<string, PlanTemplate>),
    };
  }
  return DEFAULT_PLAN_TEMPLATES;
}

// GET /api/v1/billing/summary
router.get(
  '/summary',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;

      const [subRows, invoices, planTemplates] = await Promise.all([
        db.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1),
        db
          .select()
          .from(billingRecords)
          .where(eq(billingRecords.tenantId, tenantId))
          .orderBy(desc(billingRecords.createdAt))
          .limit(30),
        loadPlanTemplates(),
      ]);

      const sub = subRows[0] ?? null;

      res.json({
        provider: billingProvider.providerCode,
        subscription: sub
          ? {
              ...sub,
              storageQuotaBytes: Number(sub.storageQuotaBytes),
              maxFileSizeBytes: Number(sub.maxFileSizeBytes),
            }
          : null,
        planTemplates,
        invoices,
      });
    } catch (error) {
      console.error('Load billing summary failed:', error);
      res.status(500).json({ error: 'Failed to load subscription and billing details.' });
    }
  },
);

// POST /api/v1/billing/change-plan
router.post(
  '/change-plan',
  requireAuth,
  requireTenantAccess('workspace.settings'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = changePlanSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid plan code. Choose free, personal, business, or enterprise.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const planCode = parsed.data.planCode;
      const templates = await loadPlanTemplates();
      const tpl = templates[planCode] ?? DEFAULT_PLAN_TEMPLATES[planCode];

      const periodStart = new Date();
      const periodEnd = new Date(periodStart.getTime() + 30 * 24 * 60 * 60 * 1000);

      let [sub] = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.tenantId, tenantId))
        .limit(1);

      if (!sub) {
        [sub] = await db
          .insert(subscriptions)
          .values({
            tenantId,
            planCode,
            status: 'active',
            maxUsers: tpl.maxUsers,
            storageQuotaBytes: tpl.storageQuotaBytes,
            maxFileSizeBytes: tpl.maxFileSizeBytes,
            maxTelegramAccounts: tpl.maxTelegramAccounts,
            maxDevices: tpl.maxDevices,
            maxShareLinks: tpl.maxShareLinks,
            retentionDays: tpl.retentionDays,
            currentPeriodStart: periodStart,
            currentPeriodEnd: periodEnd,
          })
          .returning();
      } else {
        [sub] = await db
          .update(subscriptions)
          .set({
            planCode,
            status: 'active',
            maxUsers: tpl.maxUsers,
            storageQuotaBytes: tpl.storageQuotaBytes,
            maxFileSizeBytes: tpl.maxFileSizeBytes,
            maxTelegramAccounts: tpl.maxTelegramAccounts,
            maxDevices: tpl.maxDevices,
            maxShareLinks: tpl.maxShareLinks,
            retentionDays: tpl.retentionDays,
            currentPeriodStart: periodStart,
            currentPeriodEnd: periodEnd,
            updatedAt: new Date(),
          })
          .where(eq(subscriptions.id, sub.id))
          .returning();
      }

      // Keep tenants table quotas synchronized
      await db
        .update(tenants)
        .set({
          storageQuotaBytes: tpl.storageQuotaBytes,
          maxUsers: tpl.maxUsers,
          maxTelegramAccounts: tpl.maxTelegramAccounts,
          updatedAt: new Date(),
        })
        .where(eq(tenants.id, tenantId));

      const invoiceDraft = await billingProvider.createPlanChangeInvoice({
        tenantId,
        planCode,
        planTemplate: tpl,
        periodStart,
        periodEnd,
      });

      const [invoice] = await db
        .insert(billingRecords)
        .values({
          tenantId,
          subscriptionId: sub.id,
          invoiceNumber: invoiceDraft.invoiceNumber,
          amountCents: invoiceDraft.amountCents,
          currency: invoiceDraft.currency,
          status: invoiceDraft.status,
          billingPeriodStart: periodStart,
          billingPeriodEnd: periodEnd,
          paidAt: invoiceDraft.status === 'paid' ? new Date() : null,
          externalProvider: invoiceDraft.externalProvider,
          externalReference: invoiceDraft.externalReference,
        })
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'billing.plan_changed',
        resourceType: 'subscription',
        resourceId: sub.id,
        metadata: {
          planCode,
          invoiceNumber: invoice.invoiceNumber,
          storageQuotaBytes: tpl.storageQuotaBytes,
          maxUsers: tpl.maxUsers,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({
        subscription: {
          ...sub,
          storageQuotaBytes: Number(sub.storageQuotaBytes),
          maxFileSizeBytes: Number(sub.maxFileSizeBytes),
        },
        invoice,
      });
    } catch (error) {
      console.error('Change workspace plan failed:', error);
      res.status(500).json({ error: 'Failed to update workspace subscription plan.' });
    }
  },
);

export default router;
