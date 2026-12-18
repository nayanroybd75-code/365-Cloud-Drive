import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { and, count, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../../db/index.ts';
import {
  devices,
  files,
  folders,
  syncPolicies,
  syncSnapshots,
} from '../../../db/schema.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { recordAuditLog } from '../../services/auditService.ts';
import { resolveTenantStorageTarget } from '../../storage/storageManager.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const createPolicySchema = z.object({
  platform: z.enum(['android', 'ios', 'windows', 'web']),
  folderLabel: z.string().trim().min(2).max(80),
  sourcePath: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .refine((v) => !v.includes('..'), { message: 'Source path cannot contain directory traversal.' }),
  autoBackupEnabled: z.boolean().default(true),
  wifiOnly: z.boolean().default(true),
  encryptSnapshots: z.boolean().default(true),
  intervalMinutes: z.number().int().min(5).max(1440).default(30),
});

const updatePolicySchema = z.object({
  autoBackupEnabled: z.boolean().optional(),
  wifiOnly: z.boolean().optional(),
  encryptSnapshots: z.boolean().optional(),
  intervalMinutes: z.number().int().min(5).max(1440).optional(),
  status: z.enum(['synced', 'syncing', 'paused', 'conflict']).optional(),
});

const triggerSyncSchema = z.object({
  clientRecordCount: z.number().int().min(0).optional(),
  destinationProvider: z.enum(['telegram', 'local_staging']).optional(),
});

const resolveConflictSchema = z.object({
  snapshotId: z.string().uuid(),
  resolution: z.enum(['keep_local', 'pull_remote', 'merged']),
});

// GET /api/v1/sync/overview
router.get(
  '/overview',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [policyRows, snapshotRows, deviceRows, fileStats, folderStats, storageTarget] =
        await Promise.all([
          db
            .select()
            .from(syncPolicies)
            .where(and(eq(syncPolicies.tenantId, tenantId), eq(syncPolicies.userId, userId)))
            .orderBy(desc(syncPolicies.createdAt)),
          db
            .select()
            .from(syncSnapshots)
            .where(eq(syncSnapshots.tenantId, tenantId))
            .orderBy(desc(syncSnapshots.createdAt))
            .limit(20),
          db
            .select({
              id: devices.id,
              deviceName: devices.deviceName,
              deviceType: devices.deviceType,
              osInfo: devices.osInfo,
              lastActiveAt: devices.lastActiveAt,
              isRevoked: devices.isRevoked,
            })
            .from(devices)
            .where(and(eq(devices.userId, userId), eq(devices.isRevoked, false)))
            .orderBy(desc(devices.lastActiveAt))
            .limit(20),
          db
            .select({
              totalFiles: count(files.id),
              totalBytes: sql<number>`coalesce(sum(${files.sizeBytes}), 0)::bigint`,
            })
            .from(files)
            .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt))),
          db
            .select({ totalFolders: count(folders.id) })
            .from(folders)
            .where(and(eq(folders.tenantId, tenantId), isNull(folders.deletedAt))),
          resolveTenantStorageTarget(tenantId),
        ]);

      const remoteRecords =
        Number(fileStats[0]?.totalFiles ?? 0) + Number(folderStats[0]?.totalFolders ?? 0);
      const latestSnapshot = snapshotRows[0] ?? null;
      const activeConflict =
        snapshotRows.find((s) => s.hasConflict && s.status === 'conflict') ?? null;

      res.json({
        syncState: {
          destinationProvider: storageTarget.provider,
          destinationTitle:
            storageTarget.destinationTitle ||
            (storageTarget.provider === 'telegram' ? 'Telegram Cloud' : 'Local Staging Vault'),
          localRecords: latestSnapshot?.localRecordCount ?? remoteRecords,
          remoteRecords,
          totalSyncedBytes: Number(fileStats[0]?.totalBytes ?? 0),
          lastSyncAt: latestSnapshot?.createdAt ?? null,
          activeConflict: activeConflict
            ? {
                ...activeConflict,
                bytesSynced: Number(activeConflict.bytesSynced),
              }
            : null,
        },
        policies: policyRows,
        snapshots: snapshotRows.map((s) => ({
          ...s,
          bytesSynced: Number(s.bytesSynced),
        })),
        knownDevices: deviceRows,
      });
    } catch (error) {
      console.error('Sync overview failed:', error);
      res.status(500).json({ error: 'Failed to load Backup & Sync overview.' });
    }
  },
);

// POST /api/v1/sync/policies
router.post(
  '/policies',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = createPolicySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid sync policy configuration.',
          details: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [created] = await db
        .insert(syncPolicies)
        .values({
          tenantId,
          userId,
          deviceId: req.authUser?.deviceId ?? null,
          platform: parsed.data.platform,
          folderLabel: parsed.data.folderLabel,
          sourcePath: parsed.data.sourcePath,
          autoBackupEnabled: parsed.data.autoBackupEnabled,
          wifiOnly: parsed.data.wifiOnly,
          encryptSnapshots: parsed.data.encryptSnapshots,
          intervalMinutes: parsed.data.intervalMinutes,
          status: parsed.data.autoBackupEnabled ? 'synced' : 'paused',
          lastSyncedAt: new Date(),
        })
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: userId,
        action: 'sync.policy_created',
        resourceType: 'sync_policy',
        resourceId: created.id,
        metadata: {
          platform: created.platform,
          folderLabel: created.folderLabel,
          intervalMinutes: created.intervalMinutes,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({ policy: created });
    } catch (error) {
      console.error('Create sync policy failed:', error);
      res.status(500).json({ error: 'Failed to create automatic backup rule.' });
    }
  },
);

// PATCH /api/v1/sync/policies/:policyId
router.patch(
  '/policies/:policyId',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    try {
      const policyId = req.params['policyId'];
      if (!policyId || !UUID_REGEX.test(policyId)) {
        res.status(400).json({ error: 'Invalid sync policy ID.' });
        return;
      }

      const parsed = updatePolicySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid sync policy update.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [existing] = await db
        .select()
        .from(syncPolicies)
        .where(
          and(
            eq(syncPolicies.id, policyId),
            eq(syncPolicies.tenantId, tenantId),
            eq(syncPolicies.userId, userId),
          ),
        )
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Backup rule not found.' });
        return;
      }

      const nextAuto =
        parsed.data.autoBackupEnabled !== undefined
          ? parsed.data.autoBackupEnabled
          : existing.autoBackupEnabled;

      const [updated] = await db
        .update(syncPolicies)
        .set({
          autoBackupEnabled: nextAuto,
          wifiOnly: parsed.data.wifiOnly ?? existing.wifiOnly,
          encryptSnapshots: parsed.data.encryptSnapshots ?? existing.encryptSnapshots,
          intervalMinutes: parsed.data.intervalMinutes ?? existing.intervalMinutes,
          status: parsed.data.status ?? (nextAuto ? 'synced' : 'paused'),
          updatedAt: new Date(),
        })
        .where(eq(syncPolicies.id, existing.id))
        .returning();

      res.json({ policy: updated });
    } catch (error) {
      console.error('Update sync policy failed:', error);
      res.status(500).json({ error: 'Failed to update backup rule.' });
    }
  },
);

// DELETE /api/v1/sync/policies/:policyId
router.delete(
  '/policies/:policyId',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    try {
      const policyId = req.params['policyId'];
      if (!policyId || !UUID_REGEX.test(policyId)) {
        res.status(400).json({ error: 'Invalid sync policy ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [deleted] = await db
        .delete(syncPolicies)
        .where(
          and(
            eq(syncPolicies.id, policyId),
            eq(syncPolicies.tenantId, tenantId),
            eq(syncPolicies.userId, userId),
          ),
        )
        .returning({ id: syncPolicies.id });

      if (!deleted) {
        res.status(404).json({ error: 'Backup rule not found.' });
        return;
      }

      res.json({ success: true, policyId: deleted.id });
    } catch (error) {
      console.error('Delete sync policy failed:', error);
      res.status(500).json({ error: 'Failed to remove backup rule.' });
    }
  },
);

async function runSyncSnapshot(
  req: AuthRequest,
  res: Response,
  direction: 'push' | 'pull',
) {
  try {
    const parsed = triggerSyncSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid sync trigger payload.' });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;
    const userId = req.authUser!.id;

    const [fileStats, folderStats, storageTarget] = await Promise.all([
      db
        .select({
          totalFiles: count(files.id),
          totalBytes: sql<number>`coalesce(sum(${files.sizeBytes}), 0)::bigint`,
        })
        .from(files)
        .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt))),
      db
        .select({ totalFolders: count(folders.id) })
        .from(folders)
        .where(and(eq(folders.tenantId, tenantId), isNull(folders.deletedAt))),
      resolveTenantStorageTarget(tenantId),
    ]);

    const totalFiles = Number(fileStats[0]?.totalFiles ?? 0);
    const totalBytes = Number(fileStats[0]?.totalBytes ?? 0);
    const remoteRecords = totalFiles + Number(folderStats[0]?.totalFolders ?? 0);
    const localRecords =
      parsed.data.clientRecordCount !== undefined ? parsed.data.clientRecordCount : remoteRecords;

    const hasConflict =
      parsed.data.clientRecordCount !== undefined &&
      parsed.data.clientRecordCount !== remoteRecords;

    const manifestPayload = JSON.stringify({
      tenantId,
      direction,
      localRecords,
      remoteRecords,
      totalBytes,
      capturedAt: new Date().toISOString(),
    });
    const checksum = crypto.createHash('sha256').update(manifestPayload).digest('hex');

    const [snapshot] = await db
      .insert(syncSnapshots)
      .values({
        tenantId,
        userId,
        deviceId: req.authUser?.deviceId ?? null,
        direction,
        destinationProvider: parsed.data.destinationProvider ?? storageTarget.provider,
        localRecordCount: localRecords,
        remoteRecordCount: remoteRecords,
        filesSynced: totalFiles,
        bytesSynced: totalBytes,
        hasConflict,
        status: hasConflict ? 'conflict' : 'completed',
        checksum,
      })
      .returning();

    // Update lastSyncedAt on active user policies
    await db
      .update(syncPolicies)
      .set({
        lastSyncedAt: new Date(),
        status: hasConflict ? 'conflict' : 'synced',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(syncPolicies.tenantId, tenantId),
          eq(syncPolicies.userId, userId),
          eq(syncPolicies.autoBackupEnabled, true),
        ),
      );

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      tenantId,
      actorUserId: userId,
      action: direction === 'push' ? 'sync.pushed' : 'sync.pulled',
      resourceType: 'sync_snapshot',
      resourceId: snapshot.id,
      metadata: {
        direction,
        filesSynced: totalFiles,
        hasConflict,
        destinationProvider: snapshot.destinationProvider,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.status(201).json({
      snapshot: {
        ...snapshot,
        bytesSynced: Number(snapshot.bytesSynced),
      },
    });
  } catch (error) {
    console.error(`Sync ${direction} failed:`, error);
    res.status(500).json({ error: `Failed to execute cross-device ${direction}.` });
  }
}

// POST /api/v1/sync/push
router.post('/push', requireAuth, requireTenantAccess('files.upload'), (req: AuthRequest, res: Response) => {
  void runSyncSnapshot(req, res, 'push');
});

// POST /api/v1/sync/pull
router.post('/pull', requireAuth, requireTenantAccess('files.view'), (req: AuthRequest, res: Response) => {
  void runSyncSnapshot(req, res, 'pull');
});

// POST /api/v1/sync/resolve-conflict
router.post(
  '/resolve-conflict',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = resolveConflictSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid conflict resolution payload.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [existing] = await db
        .select()
        .from(syncSnapshots)
        .where(
          and(
            eq(syncSnapshots.id, parsed.data.snapshotId),
            eq(syncSnapshots.tenantId, tenantId),
          ),
        )
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Sync conflict snapshot not found.' });
        return;
      }

      const resolvedRecordCount =
        parsed.data.resolution === 'keep_local'
          ? existing.localRecordCount
          : existing.remoteRecordCount;

      const [updated] = await db
        .update(syncSnapshots)
        .set({
          hasConflict: false,
          conflictResolution: parsed.data.resolution,
          localRecordCount: resolvedRecordCount,
          remoteRecordCount: resolvedRecordCount,
          status: 'completed',
        })
        .where(eq(syncSnapshots.id, existing.id))
        .returning();

      await db
        .update(syncPolicies)
        .set({ status: 'synced', lastSyncedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(syncPolicies.tenantId, tenantId), eq(syncPolicies.userId, userId)));

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: userId,
        action: 'sync.conflict_resolved',
        resourceType: 'sync_snapshot',
        resourceId: updated.id,
        metadata: { resolution: parsed.data.resolution },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({
        snapshot: {
          ...updated,
          bytesSynced: Number(updated.bytesSynced),
        },
      });
    } catch (error) {
      console.error('Resolve sync conflict failed:', error);
      res.status(500).json({ error: 'Failed to resolve sync conflict.' });
    }
  },
);

export default router;
