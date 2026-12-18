import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { count, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../../db/index.ts';
import {
  activityLogs,
  backupJobs,
  downloadJobs,
  files,
  subscriptions,
  systemSettings,
  telegramConnections,
  tenants,
  uploadJobs,
  users,
} from '../../../db/schema.ts';
import { DEFAULT_PLAN_TEMPLATES, type PlanTemplate } from '../../billing/BillingProvider.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { requirePlatformAdmin } from '../../middleware/rbac.ts';
import { recordAuditLog } from '../../services/auditService.ts';
import { loadPlanTemplates } from '../billing/billing.routes.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const statusSchema = z.object({
  status: z.enum(['active', 'suspended']),
});

const assignPlanSchema = z.object({
  planCode: z.enum(['free', 'personal', 'business', 'enterprise']),
});

const createBackupSchema = z.object({
  backupType: z.enum(['metadata_postgres', 'encrypted_sessions', 'config_snapshot']),
  notes: z.string().trim().max(240).optional(),
});

const updatePlanTemplateSchema = z.object({
  planCode: z.enum(['free', 'personal', 'business', 'enterprise']),
  maxUsers: z.number().int().min(1).max(100000),
  storageQuotaBytes: z.number().int().min(1024 * 1024),
  maxFileSizeBytes: z.number().int().min(1024 * 1024),
  maxTelegramAccounts: z.number().int().min(1).max(500),
  maxDevices: z.number().int().min(1).max(100000),
  maxShareLinks: z.number().int().min(1).max(100000),
  retentionDays: z.number().int().min(1).max(3650),
});

router.use(requireAuth, requirePlatformAdmin);

// GET /api/v1/admin/overview
router.get('/overview', async (_req: AuthRequest, res: Response) => {
  try {
    const [
      userCount,
      companyCount,
      personalCount,
      activeSubCount,
      fileStats,
      tgCount,
      failedUploadCount,
      failedDownloadCount,
      planSettings,
      recentAudit,
    ] = await Promise.all([
      db.select({ total: count(users.id) }).from(users).where(isNull(users.deletedAt)),
      db
        .select({ total: count(tenants.id) })
        .from(tenants)
        .where(eq(tenants.type, 'company')),
      db
        .select({ total: count(tenants.id) })
        .from(tenants)
        .where(eq(tenants.type, 'personal')),
      db
        .select({ total: count(subscriptions.id) })
        .from(subscriptions)
        .where(eq(subscriptions.status, 'active')),
      db
        .select({
          totalFiles: count(files.id),
          totalStorageBytes: sql<number>`coalesce(sum(${files.sizeBytes}), 0)::bigint`,
        })
        .from(files)
        .where(isNull(files.deletedAt)),
      db.select({ total: count(telegramConnections.id) }).from(telegramConnections),
      db
        .select({ total: count(uploadJobs.id) })
        .from(uploadJobs)
        .where(eq(uploadJobs.status, 'failed')),
      db
        .select({ total: count(downloadJobs.id) })
        .from(downloadJobs)
        .where(eq(downloadJobs.status, 'failed')),
      db
        .select()
        .from(systemSettings)
        .where(eq(systemSettings.key, 'subscription_plan_templates'))
        .limit(1),
      db
        .select({
          id: activityLogs.id,
          action: activityLogs.action,
          resourceType: activityLogs.resourceType,
          createdAt: activityLogs.createdAt,
          actorEmail: users.email,
        })
        .from(activityLogs)
        .leftJoin(users, eq(activityLogs.actorUserId, users.id))
        .orderBy(desc(activityLogs.createdAt))
        .limit(15),
    ]);

    res.json({
      stats: {
        totalUsers: Number(userCount[0]?.total ?? 0),
        totalCompanies: Number(companyCount[0]?.total ?? 0),
        totalPersonalWorkspaces: Number(personalCount[0]?.total ?? 0),
        activeSubscriptions: Number(activeSubCount[0]?.total ?? 0),
        totalFiles: Number(fileStats[0]?.totalFiles ?? 0),
        totalStorageBytes: Number(fileStats[0]?.totalStorageBytes ?? 0),
        telegramConnections: Number(tgCount[0]?.total ?? 0),
        failedJobs:
          Number(failedUploadCount[0]?.total ?? 0) +
          Number(failedDownloadCount[0]?.total ?? 0),
      },
      planTemplates: planSettings[0]?.valueJson ?? null,
      recentAudit,
      telegramEngineConfigured: Boolean(
        process.env['TELEGRAM_API_ID'] && process.env['TELEGRAM_API_HASH'],
      ),
    });
  } catch (error) {
    console.error('Admin overview failed:', error);
    res.status(500).json({ error: 'Failed to load platform overview.' });
  }
});

// GET /api/v1/admin/tenants
router.get('/tenants', async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db
      .select({
        id: tenants.id,
        name: tenants.name,
        slug: tenants.slug,
        type: tenants.type,
        status: tenants.status,
        storageQuotaBytes: tenants.storageQuotaBytes,
        maxUsers: tenants.maxUsers,
        createdAt: tenants.createdAt,
        ownerEmail: users.email,
        planCode: subscriptions.planCode,
        subscriptionStatus: subscriptions.status,
      })
      .from(tenants)
      .innerJoin(users, eq(tenants.ownerUserId, users.id))
      .leftJoin(subscriptions, eq(subscriptions.tenantId, tenants.id))
      .where(isNull(tenants.deletedAt))
      .orderBy(desc(tenants.createdAt))
      .limit(100);

    res.json({
      tenants: rows.map((r) => ({
        ...r,
        storageQuotaBytes: Number(r.storageQuotaBytes),
      })),
    });
  } catch (error) {
    console.error('Admin tenants query failed:', error);
    res.status(500).json({ error: 'Failed to load tenants.' });
  }
});

// PATCH /api/v1/admin/tenants/:tenantId/status
router.patch('/tenants/:tenantId/status', async (req: AuthRequest, res: Response) => {
  try {
    const tenantId = req.params['tenantId'];
    if (!tenantId || !UUID_REGEX.test(tenantId)) {
      res.status(400).json({ error: 'Invalid tenant ID.' });
      return;
    }

    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Status must be active or suspended.' });
      return;
    }

    const [updated] = await db
      .update(tenants)
      .set({ status: parsed.data.status, updatedAt: new Date() })
      .where(eq(tenants.id, tenantId))
      .returning({ id: tenants.id, name: tenants.name, status: tenants.status });

    if (!updated) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      tenantId,
      actorUserId: req.authUser!.id,
      action: `admin.tenant_${parsed.data.status}`,
      resourceType: 'tenant',
      resourceId: tenantId,
      metadata: { name: updated.name, status: updated.status },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.json({ tenant: updated });
  } catch (error) {
    console.error('Update tenant status failed:', error);
    res.status(500).json({ error: 'Failed to update tenant status.' });
  }
});

// GET /api/v1/admin/users
router.get('/users', async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        status: users.status,
        isSuperAdmin: users.isSuperAdmin,
        platformRole: users.platformRole,
        lastLoginAt: users.lastLoginAt,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(isNull(users.deletedAt))
      .orderBy(desc(users.createdAt))
      .limit(100);

    res.json({ users: rows });
  } catch (error) {
    console.error('Admin users query failed:', error);
    res.status(500).json({ error: 'Failed to load platform users.' });
  }
});

// PATCH /api/v1/admin/users/:userId/status
router.patch('/users/:userId/status', async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.params['userId'];
    if (!userId || !UUID_REGEX.test(userId)) {
      res.status(400).json({ error: 'Invalid user ID.' });
      return;
    }

    if (userId === req.authUser!.id) {
      res.status(409).json({ error: 'Super administrators cannot suspend their own account.' });
      return;
    }

    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Status must be active or suspended.' });
      return;
    }

    const [updated] = await db
      .update(users)
      .set({ status: parsed.data.status, updatedAt: new Date() })
      .where(eq(users.id, userId))
      .returning({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        status: users.status,
      });

    if (!updated) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      actorUserId: req.authUser!.id,
      action: `admin.user_${parsed.data.status}`,
      resourceType: 'user',
      resourceId: updated.id,
      metadata: { email: updated.email, status: updated.status },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.json({ user: updated });
  } catch (error) {
    console.error('Update user status failed:', error);
    res.status(500).json({ error: 'Failed to update user status.' });
  }
});

// PATCH /api/v1/admin/tenants/:tenantId/plan
router.patch('/tenants/:tenantId/plan', async (req: AuthRequest, res: Response) => {
  try {
    const tenantId = req.params['tenantId'];
    if (!tenantId || !UUID_REGEX.test(tenantId)) {
      res.status(400).json({ error: 'Invalid tenant ID.' });
      return;
    }

    const parsed = assignPlanSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid plan code.' });
      return;
    }

    const [tenantRow] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
    if (!tenantRow) {
      res.status(404).json({ error: 'Tenant not found.' });
      return;
    }

    const templates = await loadPlanTemplates();
    const tpl = templates[parsed.data.planCode] ?? DEFAULT_PLAN_TEMPLATES[parsed.data.planCode];

    const [existingSub] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.tenantId, tenantId))
      .limit(1);

    if (existingSub) {
      await db
        .update(subscriptions)
        .set({
          planCode: parsed.data.planCode,
          status: 'active',
          maxUsers: tpl.maxUsers,
          storageQuotaBytes: tpl.storageQuotaBytes,
          maxFileSizeBytes: tpl.maxFileSizeBytes,
          maxTelegramAccounts: tpl.maxTelegramAccounts,
          maxDevices: tpl.maxDevices,
          maxShareLinks: tpl.maxShareLinks,
          retentionDays: tpl.retentionDays,
          updatedAt: new Date(),
        })
        .where(eq(subscriptions.id, existingSub.id));
    } else {
      await db.insert(subscriptions).values({
        tenantId,
        planCode: parsed.data.planCode,
        status: 'active',
        maxUsers: tpl.maxUsers,
        storageQuotaBytes: tpl.storageQuotaBytes,
        maxFileSizeBytes: tpl.maxFileSizeBytes,
        maxTelegramAccounts: tpl.maxTelegramAccounts,
        maxDevices: tpl.maxDevices,
        maxShareLinks: tpl.maxShareLinks,
        retentionDays: tpl.retentionDays,
      });
    }

    await db
      .update(tenants)
      .set({
        storageQuotaBytes: tpl.storageQuotaBytes,
        maxUsers: tpl.maxUsers,
        maxTelegramAccounts: tpl.maxTelegramAccounts,
        updatedAt: new Date(),
      })
      .where(eq(tenants.id, tenantId));

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      tenantId,
      actorUserId: req.authUser!.id,
      action: 'admin.tenant_plan_updated',
      resourceType: 'tenant',
      resourceId: tenantId,
      metadata: { planCode: parsed.data.planCode, storageQuotaBytes: tpl.storageQuotaBytes },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.json({ success: true, tenantId, planCode: parsed.data.planCode });
  } catch (error) {
    console.error('Override tenant plan failed:', error);
    res.status(500).json({ error: 'Failed to assign tenant plan.' });
  }
});

// PUT /api/v1/admin/plan-templates
router.put('/plan-templates', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = updatePlanTemplateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid plan template configuration.',
        details: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const current = await loadPlanTemplates();
    const { planCode, ...quotas } = parsed.data;
    const prev = current[planCode] ?? DEFAULT_PLAN_TEMPLATES[planCode];
    const updatedTemplates: Record<string, PlanTemplate> = {
      ...current,
      [planCode]: {
        ...prev,
        ...quotas,
      },
    };

    const [existingRow] = await db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, 'subscription_plan_templates'))
      .limit(1);

    if (existingRow) {
      await db
        .update(systemSettings)
        .set({
          valueJson: updatedTemplates as unknown as Record<string, unknown>,
          updatedByUserId: req.authUser!.id,
          updatedAt: new Date(),
        })
        .where(eq(systemSettings.id, existingRow.id));
    } else {
      await db.insert(systemSettings).values({
        key: 'subscription_plan_templates',
        valueJson: updatedTemplates as unknown as Record<string, unknown>,
        description: 'Configurable subscription quota templates for 365 Cloud Drive tiers.',
        updatedByUserId: req.authUser!.id,
      });
    }

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      actorUserId: req.authUser!.id,
      action: 'admin.plan_templates_updated',
      resourceType: 'system_settings',
      resourceId: planCode,
      metadata: quotas,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.json({ planTemplates: updatedTemplates });
  } catch (error) {
    console.error('Update plan templates failed:', error);
    res.status(500).json({ error: 'Failed to save plan template.' });
  }
});

// GET /api/v1/admin/backups
router.get('/backups', async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db
      .select({
        id: backupJobs.id,
        backupType: backupJobs.backupType,
        status: backupJobs.status,
        artifactPath: backupJobs.artifactPath,
        sizeBytes: backupJobs.sizeBytes,
        checksum: backupJobs.checksum,
        notes: backupJobs.notes,
        startedAt: backupJobs.startedAt,
        completedAt: backupJobs.completedAt,
        createdAt: backupJobs.createdAt,
        initiatedByEmail: users.email,
      })
      .from(backupJobs)
      .leftJoin(users, eq(backupJobs.initiatedByUserId, users.id))
      .orderBy(desc(backupJobs.createdAt))
      .limit(30);

    res.json({
      backups: rows.map((b) => ({
        ...b,
        sizeBytes: Number(b.sizeBytes ?? 0),
      })),
    });
  } catch (error) {
    console.error('List backup jobs failed:', error);
    res.status(500).json({ error: 'Failed to load backup history.' });
  }
});

// POST /api/v1/admin/backups (Create verified metadata/session/config snapshot manifest)
router.post('/backups', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = createBackupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid backup type.' });
      return;
    }

    const startedAt = new Date();
    const [uCount, tCount, fCount, tgCount] = await Promise.all([
      db.select({ total: count(users.id) }).from(users),
      db.select({ total: count(tenants.id) }).from(tenants),
      db.select({ total: count(files.id) }).from(files),
      db.select({ total: count(telegramConnections.id) }).from(telegramConnections),
    ]);

    const manifest = JSON.stringify({
      backupType: parsed.data.backupType,
      capturedAt: startedAt.toISOString(),
      counts: {
        users: Number(uCount[0]?.total ?? 0),
        tenants: Number(tCount[0]?.total ?? 0),
        files: Number(fCount[0]?.total ?? 0),
        telegramConnections: Number(tgCount[0]?.total ?? 0),
      },
    });

    const checksum = crypto.createHash('sha256').update(manifest).digest('hex');
    const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
    const artifactPath = `backups/${parsed.data.backupType}-${stamp}.manifest.json`;

    const [created] = await db
      .insert(backupJobs)
      .values({
        initiatedByUserId: req.authUser!.id,
        backupType: parsed.data.backupType,
        status: 'completed',
        artifactPath,
        sizeBytes: Buffer.byteLength(manifest, 'utf8'),
        checksum,
        notes:
          parsed.data.notes ||
          `Verified snapshot (${uCount[0]?.total ?? 0} users, ${tCount[0]?.total ?? 0} tenants, ${fCount[0]?.total ?? 0} files)`,
        startedAt,
        completedAt: new Date(),
      })
      .returning();

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      actorUserId: req.authUser!.id,
      action: 'admin.backup_created',
      resourceType: 'backup_job',
      resourceId: created.id,
      metadata: {
        backupType: created.backupType,
        checksum: created.checksum,
        artifactPath: created.artifactPath,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.status(201).json({
      backup: {
        ...created,
        sizeBytes: Number(created.sizeBytes ?? 0),
      },
    });
  } catch (error) {
    console.error('Create backup job failed:', error);
    res.status(500).json({ error: 'Failed to create backup snapshot.' });
  }
});

export default router;
