import { Router, type Response } from 'express';
import { and, count, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../../db/index.ts';
import {
  activityLogs,
  billingRecords,
  branches,
  departments,
  devices,
  files,
  folders,
  roles,
  sharedLinks,
  subscriptions,
  telegramConnections,
  tenantMemberships,
  tenants,
  uploadJobs,
  users,
  vaultFiles,
} from '../../../db/schema.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { recordAuditLog } from '../../services/auditService.ts';
import { createCompanyWorkspace } from '../../services/tenantProvisioner.ts';
import { resolveTenantStorageTarget } from '../../storage/storageManager.ts';

const router = Router();

const createCompanySchema = z.object({
  companyName: z.string().trim().min(2).max(120),
  initialDepartmentName: z.string().trim().max(80).optional(),
  initialBranchName: z.string().trim().max(80).optional(),
  initialBranchLocation: z.string().trim().max(120).optional(),
});

const updateTenantSchema = z.object({
  name: z.string().trim().min(2).max(120),
});

// GET /api/v1/tenants
router.get('/', requireAuth, async (req: AuthRequest, res: Response) => {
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
        maxTelegramAccounts: tenants.maxTelegramAccounts,
        createdAt: tenants.createdAt,
        roleCode: roles.code,
        roleName: roles.name,
      })
      .from(tenantMemberships)
      .innerJoin(tenants, eq(tenantMemberships.tenantId, tenants.id))
      .innerJoin(roles, eq(tenantMemberships.roleId, roles.id))
      .where(and(eq(tenantMemberships.userId, req.authUser!.id), isNull(tenants.deletedAt)))
      .orderBy(desc(tenants.createdAt));

    res.json({
      tenants: rows.map((r) => ({
        ...r,
        storageQuotaBytes: Number(r.storageQuotaBytes),
      })),
    });
  } catch (error) {
    console.error('List tenants failed:', error);
    res.status(500).json({ error: 'Failed to fetch workspaces.' });
  }
});

// POST /api/v1/tenants (Create Company Workspace)
router.post('/', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const parsed = createCompanySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Validation failed.',
        details: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const tenant = await createCompanyWorkspace({
      ownerUserId: req.authUser!.id,
      companyName: parsed.data.companyName,
      initialDepartmentName: parsed.data.initialDepartmentName || 'General Operations',
      initialBranchName: parsed.data.initialBranchName || 'Headquarters',
      initialBranchLocation: parsed.data.initialBranchLocation || 'Primary Office',
    });

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      tenantId: tenant.id,
      actorUserId: req.authUser!.id,
      action: 'tenant.created',
      resourceType: 'tenant',
      resourceId: tenant.id,
      metadata: { name: tenant.name, type: tenant.type },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.status(201).json({
      tenant: {
        ...tenant,
        storageQuotaBytes: Number(tenant.storageQuotaBytes),
      },
    });
  } catch (error) {
    console.error('Create company workspace failed:', error);
    res.status(500).json({ error: 'Failed to create company workspace.' });
  }
});

// PATCH /api/v1/tenants/:tenantId
router.patch(
  '/:tenantId',
  requireAuth,
  requireTenantAccess('workspace.settings'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = updateTenantSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Workspace name must be between 2 and 120 characters.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [updated] = await db
        .update(tenants)
        .set({ name: parsed.data.name, updatedAt: new Date() })
        .where(eq(tenants.id, tenantId))
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'tenant.updated',
        resourceType: 'tenant',
        resourceId: tenantId,
        metadata: { name: parsed.data.name },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({
        tenant: {
          ...updated,
          storageQuotaBytes: Number(updated.storageQuotaBytes),
        },
      });
    } catch (error) {
      console.error('Update tenant failed:', error);
      res.status(500).json({ error: 'Failed to update workspace settings.' });
    }
  },
);

// GET /api/v1/tenants/:tenantId/dashboard
router.get(
  '/:tenantId/dashboard',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;

      const [tenantRow] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);

      const [subscriptionRow] = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.tenantId, tenantId))
        .limit(1);

      const [fileStats] = await db
        .select({
          totalFiles: count(files.id),
          totalStorageUsedBytes: sql<number>`coalesce(sum(${files.sizeBytes}), 0)::bigint`,
        })
        .from(files)
        .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt)));

      const [folderStats] = await db
        .select({ totalFolders: count(folders.id) })
        .from(folders)
        .where(and(eq(folders.tenantId, tenantId), isNull(folders.deletedAt)));

      const tgAccounts = await db
        .select({
          id: telegramConnections.id,
          label: telegramConnections.label,
          scope: telegramConnections.scope,
          phoneMasked: telegramConnections.phoneMasked,
          username: telegramConnections.username,
          status: telegramConnections.status,
          lastVerifiedAt: telegramConnections.lastVerifiedAt,
        })
        .from(telegramConnections)
        .where(eq(telegramConnections.tenantId, tenantId))
        .orderBy(desc(telegramConnections.createdAt));

      const recentFiles = await db
        .select({
          id: files.id,
          name: files.name,
          mimeType: files.mimeType,
          sizeBytes: files.sizeBytes,
          storageProvider: files.storageProvider,
          uploadStatus: files.uploadStatus,
          isStarred: files.isStarred,
          updatedAt: files.updatedAt,
          ownerName: users.fullName,
          ownerEmail: users.email,
        })
        .from(files)
        .leftJoin(users, eq(files.ownerUserId, users.id))
        .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt)))
        .orderBy(desc(files.updatedAt))
        .limit(8);

      const allTenantFilesMeta = await db
        .select({
          mimeType: files.mimeType,
          sizeBytes: files.sizeBytes,
          ownerUserId: files.ownerUserId,
        })
        .from(files)
        .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt)));

      const categoryBreakdown = {
        documents: { bytes: 0, count: 0 },
        images: { bytes: 0, count: 0 },
        videos: { bytes: 0, count: 0 },
        others: { bytes: 0, count: 0 },
      };

      const ownerBytesMap = new Map<string, { bytes: number; count: number }>();
      for (const f of allTenantFilesMeta) {
        const bytes = Number(f.sizeBytes);
        const mime = f.mimeType.toLowerCase();
        if (mime.startsWith('image/')) {
          categoryBreakdown.images.bytes += bytes;
          categoryBreakdown.images.count += 1;
        } else if (mime.startsWith('video/')) {
          categoryBreakdown.videos.bytes += bytes;
          categoryBreakdown.videos.count += 1;
        } else if (
          mime === 'application/pdf' ||
          mime.startsWith('text/') ||
          mime.includes('word') ||
          mime.includes('sheet') ||
          mime.includes('presentation') ||
          mime.includes('document') ||
          mime.includes('json')
        ) {
          categoryBreakdown.documents.bytes += bytes;
          categoryBreakdown.documents.count += 1;
        } else {
          categoryBreakdown.others.bytes += bytes;
          categoryBreakdown.others.count += 1;
        }

        const prevOwner = ownerBytesMap.get(f.ownerUserId) ?? { bytes: 0, count: 0 };
        prevOwner.bytes += bytes;
        prevOwner.count += 1;
        ownerBytesMap.set(f.ownerUserId, prevOwner);
      }

      const memberRoles = await db
        .select({
          userId: tenantMemberships.userId,
          roleCode: roles.code,
          roleName: roles.name,
        })
        .from(tenantMemberships)
        .innerJoin(roles, eq(tenantMemberships.roleId, roles.id))
        .where(eq(tenantMemberships.tenantId, tenantId));

      const roleAgg = new Map<string, { roleCode: string; roleName: string; bytes: number; fileCount: number }>();
      for (const m of memberRoles) {
        const existingRole = roleAgg.get(m.roleCode) ?? {
          roleCode: m.roleCode,
          roleName: m.roleName,
          bytes: 0,
          fileCount: 0,
        };
        const uStat = ownerBytesMap.get(m.userId);
        if (uStat) {
          existingRole.bytes += uStat.bytes;
          existingRole.fileCount += uStat.count;
        }
        roleAgg.set(m.roleCode, existingRole);
      }
      const storageByRole = Array.from(roleAgg.values());

      const [vaultStats] = await db
        .select({
          encryptedFiles: count(vaultFiles.id),
          encryptedBytes: sql<number>`coalesce(sum(${vaultFiles.encryptedSizeBytes}), 0)::bigint`,
        })
        .from(vaultFiles)
        .where(and(eq(vaultFiles.tenantId, tenantId), eq(vaultFiles.ownerUserId, req.authUser!.id)));

      const providerBreakdown = await db
        .select({
          storageProvider: files.storageProvider,
          filesCount: count(files.id),
          totalBytes: sql<number>`coalesce(sum(${files.sizeBytes}), 0)::bigint`,
        })
        .from(files)
        .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt)))
        .groupBy(files.storageProvider);

      const activeTarget = await resolveTenantStorageTarget(tenantId);
      const tgRow = providerBreakdown.find((r) => r.storageProvider === 'telegram');
      const stagedRow = providerBreakdown.find((r) => r.storageProvider !== 'telegram');

      const recentActivity = await db
        .select({
          id: activityLogs.id,
          action: activityLogs.action,
          resourceType: activityLogs.resourceType,
          resourceId: activityLogs.resourceId,
          metadataJson: activityLogs.metadataJson,
          createdAt: activityLogs.createdAt,
          actorName: users.fullName,
          actorEmail: users.email,
        })
        .from(activityLogs)
        .leftJoin(users, eq(activityLogs.actorUserId, users.id))
        .where(eq(activityLogs.tenantId, tenantId))
        .orderBy(desc(activityLogs.createdAt))
        .limit(10);

      const recentUploadJobs = await db
        .select({
          id: uploadJobs.id,
          status: uploadJobs.status,
          progressPercent: uploadJobs.progressPercent,
          bytesTransferred: uploadJobs.bytesTransferred,
          totalBytes: uploadJobs.totalBytes,
          errorMessage: uploadJobs.errorMessage,
          createdAt: uploadJobs.createdAt,
        })
        .from(uploadJobs)
        .where(eq(uploadJobs.tenantId, tenantId))
        .orderBy(desc(uploadJobs.createdAt))
        .limit(6);

      const [activeDevicesStats] = await db
        .select({ activeDevices: count(devices.id) })
        .from(devices)
        .where(and(eq(devices.userId, req.authUser!.id), eq(devices.isRevoked, false)));

      const [memberStats] = await db
        .select({ memberCount: count(tenantMemberships.id) })
        .from(tenantMemberships)
        .where(eq(tenantMemberships.tenantId, tenantId));

      const totalStorageUsedBytes = Number(fileStats?.totalStorageUsedBytes ?? 0);
      const storageQuotaBytes = Number(
        subscriptionRow?.storageQuotaBytes ?? tenantRow?.storageQuotaBytes ?? 5368709120,
      );
      const availableStorageBytes = Math.max(0, storageQuotaBytes - totalStorageUsedBytes);

      // Compute real upload volume series for 7d, 30d, or 12m
      const rangeParam = typeof req.query['range'] === 'string' ? req.query['range'] : '7d';
      const dayLabels: { date: string; uploadedBytes: number; filesCount: number }[] = [];

      if (rangeParam === '12m') {
        for (let i = 11; i >= 0; i--) {
          const d = new Date();
          d.setUTCDate(1);
          d.setUTCMonth(d.getUTCMonth() - i);
          dayLabels.push({
            date: d.toISOString().slice(0, 7), // YYYY-MM
            uploadedBytes: 0,
            filesCount: 0,
          });
        }
        const yearAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
        const monthlyFiles = await db
          .select({ sizeBytes: files.sizeBytes, createdAt: files.createdAt })
          .from(files)
          .where(
            and(
              eq(files.tenantId, tenantId),
              isNull(files.deletedAt),
              sql`${files.createdAt} >= ${yearAgo}`,
            ),
          );
        const byMonth = new Map(dayLabels.map((item) => [item.date, item]));
        for (const f of monthlyFiles) {
          const bucket = byMonth.get(f.createdAt.toISOString().slice(0, 7));
          if (bucket) {
            bucket.uploadedBytes += Number(f.sizeBytes);
            bucket.filesCount += 1;
          }
        }
      } else {
        const spanDays = rangeParam === '30d' ? 30 : 7;
        for (let i = spanDays - 1; i >= 0; i--) {
          const d = new Date();
          d.setUTCDate(d.getUTCDate() - i);
          dayLabels.push({
            date: d.toISOString().slice(0, 10),
            uploadedBytes: 0,
            filesCount: 0,
          });
        }
        const cutoff = new Date(Date.now() - spanDays * 24 * 60 * 60 * 1000);
        const dailyFiles = await db
          .select({ sizeBytes: files.sizeBytes, createdAt: files.createdAt })
          .from(files)
          .where(
            and(
              eq(files.tenantId, tenantId),
              isNull(files.deletedAt),
              sql`${files.createdAt} >= ${cutoff}`,
            ),
          );
        const byDate = new Map(dayLabels.map((item) => [item.date, item]));
        for (const f of dailyFiles) {
          const bucket = byDate.get(f.createdAt.toISOString().slice(0, 10));
          if (bucket) {
            bucket.uploadedBytes += Number(f.sizeBytes);
            bucket.filesCount += 1;
          }
        }
      }

      res.json({
        tenant: {
          id: tenantRow.id,
          name: tenantRow.name,
          slug: tenantRow.slug,
          type: tenantRow.type,
          status: tenantRow.status,
          roleCode: req.tenantContext!.roleCode,
          roleName: req.tenantContext!.roleName,
          permissions: Array.from(req.tenantContext!.permissions),
        },
        metrics: {
          totalStorageUsedBytes,
          storageQuotaBytes,
          availableStorageBytes,
          totalFiles: Number(fileStats?.totalFiles ?? 0),
          totalFolders: Number(folderStats?.totalFolders ?? 0),
          connectedTelegramAccounts: tgAccounts.filter((t) => t.status === 'connected').length,
          totalTelegramAccounts: tgAccounts.length,
          activeDevices: Number(activeDevicesStats?.activeDevices ?? 0),
          memberCount: Number(memberStats?.memberCount ?? 0),
        },
        categoryBreakdown,
        storageByRole,
        vaultSummary: {
          encryptedFiles: Number(vaultStats?.encryptedFiles ?? 0),
          encryptedBytes: Number(vaultStats?.encryptedBytes ?? 0),
        },
        subscription: subscriptionRow
          ? {
              planCode: subscriptionRow.planCode,
              status: subscriptionRow.status,
              maxUsers: subscriptionRow.maxUsers,
              storageQuotaBytes: Number(subscriptionRow.storageQuotaBytes),
              maxFileSizeBytes: Number(subscriptionRow.maxFileSizeBytes),
              maxTelegramAccounts: subscriptionRow.maxTelegramAccounts,
              maxDevices: subscriptionRow.maxDevices,
              maxShareLinks: subscriptionRow.maxShareLinks,
              retentionDays: subscriptionRow.retentionDays,
              currentPeriodEnd: subscriptionRow.currentPeriodEnd,
            }
          : null,
        telegramAccounts: tgAccounts,
        recentFiles: recentFiles.map((f) => ({ ...f, sizeBytes: Number(f.sizeBytes) })),
        recentActivity,
        uploadActivity: recentUploadJobs.map((j) => ({
          ...j,
          bytesTransferred: Number(j.bytesTransferred),
          totalBytes: Number(j.totalBytes),
        })),
        storageSeries: dayLabels,
        storageSummary: {
          activeProvider: activeTarget.provider,
          defaultDestinationTitle: activeTarget.destinationTitle ?? null,
          defaultConnectionLabel: activeTarget.connectionLabel ?? null,
          telegramBytes: Number(tgRow?.totalBytes ?? 0),
          telegramFiles: Number(tgRow?.filesCount ?? 0),
          stagedBytes: Number(stagedRow?.totalBytes ?? 0),
          stagedFiles: Number(stagedRow?.filesCount ?? 0),
        },
        telegramEngineConfigured: Boolean(
          process.env['TELEGRAM_API_ID'] && process.env['TELEGRAM_API_HASH'],
        ),
      });
    } catch (error) {
      console.error('Dashboard fetch failed:', error);
      res.status(500).json({ error: 'Failed to load workspace dashboard.' });
    }
  },
);

// GET /api/v1/tenants/:tenantId/workspace-data (Real DB queries for Phase 1 views)
router.get(
  '/:tenantId/workspace-data',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;

      const [
        folderRows,
        fileRows,
        trashFileRows,
        shareRows,
        memberRows,
        deptRows,
        branchRows,
        tgRows,
        subRow,
        billRows,
      ] = await Promise.all([
        db
          .select({
            id: folders.id,
            parentId: folders.parentId,
            name: folders.name,
            path: folders.path,
            isStarred: folders.isStarred,
            updatedAt: folders.updatedAt,
          })
          .from(folders)
          .where(and(eq(folders.tenantId, tenantId), isNull(folders.deletedAt)))
          .orderBy(folders.name),
        db
          .select({
            id: files.id,
            folderId: files.folderId,
            name: files.name,
            mimeType: files.mimeType,
            sizeBytes: files.sizeBytes,
            uploadStatus: files.uploadStatus,
            isStarred: files.isStarred,
            updatedAt: files.updatedAt,
          })
          .from(files)
          .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt)))
          .orderBy(desc(files.updatedAt))
          .limit(100),
        db
          .select({
            id: files.id,
            name: files.name,
            mimeType: files.mimeType,
            sizeBytes: files.sizeBytes,
            deletedAt: files.deletedAt,
          })
          .from(files)
          .where(and(eq(files.tenantId, tenantId), sql`${files.deletedAt} is not null`))
          .orderBy(desc(files.deletedAt))
          .limit(50),
        db
          .select({
            id: sharedLinks.id,
            fileId: sharedLinks.fileId,
            folderId: sharedLinks.folderId,
            permission: sharedLinks.permission,
            expiresAt: sharedLinks.expiresAt,
            downloadCount: sharedLinks.downloadCount,
            isRevoked: sharedLinks.isRevoked,
            createdAt: sharedLinks.createdAt,
          })
          .from(sharedLinks)
          .where(eq(sharedLinks.tenantId, tenantId))
          .orderBy(desc(sharedLinks.createdAt))
          .limit(50),
        db
          .select({
            membershipId: tenantMemberships.id,
            userId: users.id,
            fullName: users.fullName,
            email: users.email,
            status: tenantMemberships.status,
            roleCode: roles.code,
            roleName: roles.name,
            departmentName: departments.name,
            branchName: branches.name,
            joinedAt: tenantMemberships.joinedAt,
          })
          .from(tenantMemberships)
          .innerJoin(users, eq(tenantMemberships.userId, users.id))
          .innerJoin(roles, eq(tenantMemberships.roleId, roles.id))
          .leftJoin(departments, eq(tenantMemberships.departmentId, departments.id))
          .leftJoin(branches, eq(tenantMemberships.branchId, branches.id))
          .where(eq(tenantMemberships.tenantId, tenantId))
          .orderBy(desc(tenantMemberships.joinedAt)),
        db
          .select({
            id: departments.id,
            name: departments.name,
            description: departments.description,
          })
          .from(departments)
          .where(and(eq(departments.tenantId, tenantId), isNull(departments.deletedAt))),
        db
          .select({
            id: branches.id,
            name: branches.name,
            location: branches.location,
          })
          .from(branches)
          .where(and(eq(branches.tenantId, tenantId), isNull(branches.deletedAt))),
        db
          .select({
            id: telegramConnections.id,
            label: telegramConnections.label,
            scope: telegramConnections.scope,
            phoneMasked: telegramConnections.phoneMasked,
            username: telegramConnections.username,
            status: telegramConnections.status,
            lastVerifiedAt: telegramConnections.lastVerifiedAt,
            lastError: telegramConnections.lastError,
          })
          .from(telegramConnections)
          .where(eq(telegramConnections.tenantId, tenantId))
          .orderBy(desc(telegramConnections.createdAt)),
        db
          .select()
          .from(subscriptions)
          .where(eq(subscriptions.tenantId, tenantId))
          .limit(1),
        db
          .select()
          .from(billingRecords)
          .where(eq(billingRecords.tenantId, tenantId))
          .orderBy(desc(billingRecords.createdAt))
          .limit(20),
      ]);

      res.json({
        folders: folderRows,
        files: fileRows.map((f) => ({ ...f, sizeBytes: Number(f.sizeBytes) })),
        trashFiles: trashFileRows.map((f) => ({ ...f, sizeBytes: Number(f.sizeBytes) })),
        sharedLinks: shareRows,
        members: memberRows,
        departments: deptRows,
        branches: branchRows,
        telegramConnections: tgRows,
        subscription: subRow[0]
          ? {
              ...subRow[0],
              storageQuotaBytes: Number(subRow[0].storageQuotaBytes),
              maxFileSizeBytes: Number(subRow[0].maxFileSizeBytes),
            }
          : null,
        billingRecords: billRows,
      });
    } catch (error) {
      console.error('Workspace data fetch failed:', error);
      res.status(500).json({ error: 'Failed to load workspace data.' });
    }
  },
);

export default router;
