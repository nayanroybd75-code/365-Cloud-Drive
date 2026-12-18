import crypto from 'node:crypto';
import Busboy from 'busboy';
import { Router, type Response } from 'express';
import { and, asc, count, desc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../../db/index.ts';
import {
  fileParts,
  files,
  fileVersions,
  folders,
  subscriptions,
  tenants,
} from '../../../db/schema.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { recordAuditLog } from '../../services/auditService.ts';
import { getStorageAdapter, resolveTenantStorageTarget } from '../../storage/storageManager.ts';
import { backgroundJobService } from '../../workers/jobQueue.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeFileName(raw: string): string {
  return raw.replace(/[\\/:\*\?"<>\|]/g, '_').trim().slice(0, 200);
}

const updateFileSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  folderId: z.string().uuid().nullable().optional(),
  isStarred: z.boolean().optional(),
});

const copyFileSchema = z.object({
  targetFolderId: z.string().uuid().nullable().optional(),
  newName: z.string().trim().min(1).max(200).optional(),
});

const bulkSchema = z.object({
  action: z.enum(['delete', 'restore', 'permanent_delete', 'move', 'star', 'unstar']),
  fileIds: z.array(z.string().uuid()).max(100).default([]),
  folderIds: z.array(z.string().uuid()).max(100).default([]),
  targetFolderId: z.string().uuid().nullable().optional(),
});

// GET /api/v1/files
router.get(
  '/',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;
      const rawFolderId = typeof req.query['folderId'] === 'string' ? req.query['folderId'] : '';
      const folderId = rawFolderId && UUID_REGEX.test(rawFolderId) ? rawFolderId : null;
      const trashed = req.query['trashed'] === 'true';
      const starred = req.query['starred'] === 'true';
      const recent = req.query['recent'] === 'true';
      const q = typeof req.query['q'] === 'string' ? req.query['q'].trim() : '';
      const category = typeof req.query['category'] === 'string' ? req.query['category'] : 'all';
      const sortBy = typeof req.query['sortBy'] === 'string' ? req.query['sortBy'] : 'updatedAt';
      const sortDir = req.query['sortDir'] === 'asc' ? 'asc' : 'desc';
      const page = Math.max(1, Number(req.query['page']) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query['limit']) || 50));
      const offset = (page - 1) * limit;

      const conditions = [eq(files.tenantId, tenantId)];

      if (trashed) {
        conditions.push(sql`${files.deletedAt} is not null`);
      } else {
        conditions.push(isNull(files.deletedAt));
      }

      if (starred) {
        conditions.push(eq(files.isStarred, true));
      }

      if (!trashed && !starred && !recent && !q) {
        if (folderId) {
          conditions.push(eq(files.folderId, folderId));
        } else {
          conditions.push(isNull(files.folderId));
        }
      } else if (folderId && !trashed && !recent) {
        conditions.push(eq(files.folderId, folderId));
      }

      if (q) {
        conditions.push(ilike(files.name, `%${q}%`));
      }

      if (category === 'images') {
        conditions.push(ilike(files.mimeType, 'image/%'));
      } else if (category === 'media') {
        conditions.push(
          or(ilike(files.mimeType, 'video/%'), ilike(files.mimeType, 'audio/%'))!,
        );
      } else if (category === 'documents') {
        conditions.push(
          or(
            ilike(files.mimeType, 'application/pdf'),
            ilike(files.mimeType, 'text/%'),
            ilike(files.mimeType, '%word%'),
            ilike(files.mimeType, '%sheet%'),
            ilike(files.mimeType, '%presentation%'),
            ilike(files.mimeType, '%json%'),
          )!,
        );
      } else if (category === 'archives') {
        conditions.push(
          or(
            ilike(files.mimeType, '%zip%'),
            ilike(files.mimeType, '%tar%'),
            ilike(files.mimeType, '%gzip%'),
            ilike(files.mimeType, '%compressed%'),
          )!,
        );
      }

      const whereClause = and(...conditions);

      const orderColumn =
        sortBy === 'name'
          ? files.name
          : sortBy === 'size'
            ? files.sizeBytes
            : sortBy === 'createdAt'
              ? files.createdAt
              : files.updatedAt;

      const orderExpr = sortDir === 'asc' ? asc(orderColumn) : desc(orderColumn);

      const [totalRow] = await db
        .select({ total: count(files.id) })
        .from(files)
        .where(whereClause);

      const rows = await db
        .select({
          id: files.id,
          folderId: files.folderId,
          name: files.name,
          originalName: files.originalName,
          mimeType: files.mimeType,
          sizeBytes: files.sizeBytes,
          sha256Checksum: files.sha256Checksum,
          storageProvider: files.storageProvider,
          uploadStatus: files.uploadStatus,
          currentVersion: files.currentVersion,
          isStarred: files.isStarred,
          deletedAt: files.deletedAt,
          createdAt: files.createdAt,
          updatedAt: files.updatedAt,
        })
        .from(files)
        .where(whereClause)
        .orderBy(orderExpr)
        .limit(limit)
        .offset(offset);

      res.json({
        page,
        limit,
        total: Number(totalRow?.total ?? 0),
        files: rows.map((f) => ({ ...f, sizeBytes: Number(f.sizeBytes) })),
      });
    } catch (error) {
      console.error('List files failed:', error);
      res.status(500).json({ error: 'Failed to load files.' });
    }
  },
);

// GET /api/v1/files/gallery (Chronological Photos & Videos with date grouping)
router.get(
  '/gallery',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;
      const mediaType =
        typeof req.query['type'] === 'string' ? req.query['type'] : 'all'; // all | photos | videos
      const q = typeof req.query['q'] === 'string' ? req.query['q'].trim() : '';

      const conditions = [eq(files.tenantId, tenantId), isNull(files.deletedAt)];
      if (mediaType === 'photos') {
        conditions.push(ilike(files.mimeType, 'image/%'));
      } else if (mediaType === 'videos') {
        conditions.push(ilike(files.mimeType, 'video/%'));
      } else {
        conditions.push(or(ilike(files.mimeType, 'image/%'), ilike(files.mimeType, 'video/%'))!);
      }
      if (q) {
        conditions.push(ilike(files.name, `%${q}%`));
      }

      const rows = await db
        .select({
          id: files.id,
          name: files.name,
          mimeType: files.mimeType,
          sizeBytes: files.sizeBytes,
          storageProvider: files.storageProvider,
          isStarred: files.isStarred,
          createdAt: files.createdAt,
          updatedAt: files.updatedAt,
        })
        .from(files)
        .where(and(...conditions))
        .orderBy(desc(files.createdAt))
        .limit(200);

      let photoCount = 0;
      let videoCount = 0;
      let totalBytes = 0;
      const yearMap = new Map<string, number>();

      const items = rows.map((r) => {
        const size = Number(r.sizeBytes);
        totalBytes += size;
        const isVideo = r.mimeType.toLowerCase().startsWith('video/');
        if (isVideo) videoCount += 1;
        else photoCount += 1;
        const year = String(r.createdAt.getUTCFullYear());
        yearMap.set(year, (yearMap.get(year) ?? 0) + 1);
        return {
          ...r,
          sizeBytes: size,
          mediaKind: isVideo ? ('video' as const) : ('photo' as const),
          dateKey: r.createdAt.toISOString().slice(0, 10),
          year,
        };
      });

      res.json({
        summary: {
          totalItems: items.length,
          photoCount,
          videoCount,
          totalBytes,
          years: Array.from(yearMap.entries()).map(([year, count]) => ({ year, count })),
        },
        items,
      });
    } catch (error) {
      console.error('Load gallery failed:', error);
      res.status(500).json({ error: 'Failed to load Photo & Video Gallery.' });
    }
  },
);

// GET /api/v1/files/:fileId
router.get(
  '/:fileId',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const fileId = req.params['fileId'];
      if (!fileId || !UUID_REGEX.test(fileId)) {
        res.status(400).json({ error: 'Invalid file ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [fileRow] = await db
        .select()
        .from(files)
        .where(and(eq(files.id, fileId), eq(files.tenantId, tenantId)))
        .limit(1);

      if (!fileRow) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }

      const versions = await db
        .select()
        .from(fileVersions)
        .where(and(eq(fileVersions.fileId, fileRow.id), eq(fileVersions.tenantId, tenantId)))
        .orderBy(desc(fileVersions.versionNumber));

      res.json({
        file: { ...fileRow, sizeBytes: Number(fileRow.sizeBytes) },
        versions: versions.map((v) => ({ ...v, sizeBytes: Number(v.sizeBytes) })),
      });
    } catch (error) {
      console.error('Get file metadata failed:', error);
      res.status(500).json({ error: 'Failed to load file metadata.' });
    }
  },
);

// PATCH /api/v1/files/:fileId
router.patch(
  '/:fileId',
  requireAuth,
  requireTenantAccess('files.rename'),
  async (req: AuthRequest, res: Response) => {
    try {
      const fileId = req.params['fileId'];
      if (!fileId || !UUID_REGEX.test(fileId)) {
        res.status(400).json({ error: 'Invalid file ID.' });
        return;
      }

      const parsed = updateFileSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid file update payload.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [existing] = await db
        .select()
        .from(files)
        .where(
          and(eq(files.id, fileId), eq(files.tenantId, tenantId), isNull(files.deletedAt)),
        )
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }

      const nextFolderId =
        parsed.data.folderId !== undefined ? parsed.data.folderId : existing.folderId;

      if (nextFolderId) {
        const [folderRow] = await db
          .select({ id: folders.id })
          .from(folders)
          .where(
            and(
              eq(folders.id, nextFolderId),
              eq(folders.tenantId, tenantId),
              isNull(folders.deletedAt),
            ),
          )
          .limit(1);
        if (!folderRow) {
          res.status(404).json({ error: 'Destination folder not found.' });
          return;
        }
      }

      const nextName = parsed.data.name ? sanitizeFileName(parsed.data.name) : existing.name;
      if (!nextName) {
        res.status(400).json({ error: 'Invalid file name.' });
        return;
      }

      const [updated] = await db
        .update(files)
        .set({
          name: nextName,
          folderId: nextFolderId,
          isStarred:
            parsed.data.isStarred !== undefined ? parsed.data.isStarred : existing.isStarred,
          updatedAt: new Date(),
        })
        .where(eq(files.id, existing.id))
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'file.updated',
        resourceType: 'file',
        resourceId: updated.id,
        metadata: { name: updated.name, folderId: updated.folderId, isStarred: updated.isStarred },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ file: { ...updated, sizeBytes: Number(updated.sizeBytes) } });
    } catch (error) {
      console.error('Update file failed:', error);
      res.status(500).json({ error: 'Failed to update file.' });
    }
  },
);

// POST /api/v1/files/:fileId/copy
router.post(
  '/:fileId/copy',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    try {
      const fileId = req.params['fileId'];
      if (!fileId || !UUID_REGEX.test(fileId)) {
        res.status(400).json({ error: 'Invalid file ID.' });
        return;
      }

      const parsed = copyFileSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid copy parameters.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [source] = await db
        .select()
        .from(files)
        .where(
          and(eq(files.id, fileId), eq(files.tenantId, tenantId), isNull(files.deletedAt)),
        )
        .limit(1);

      if (!source) {
        res.status(404).json({ error: 'Source file not found.' });
        return;
      }

      const targetFolderId =
        parsed.data.targetFolderId !== undefined ? parsed.data.targetFolderId : source.folderId;

      if (targetFolderId) {
        const [folderRow] = await db
          .select({ id: folders.id })
          .from(folders)
          .where(
            and(
              eq(folders.id, targetFolderId),
              eq(folders.tenantId, tenantId),
              isNull(folders.deletedAt),
            ),
          )
          .limit(1);
        if (!folderRow) {
          res.status(404).json({ error: 'Destination folder not found.' });
          return;
        }
      }

      // Check workspace storage quota
      const [sub] = await db
        .select({ storageQuotaBytes: subscriptions.storageQuotaBytes })
        .from(subscriptions)
        .where(eq(subscriptions.tenantId, tenantId))
        .limit(1);
      const [tenantRow] = await db
        .select({ storageQuotaBytes: tenants.storageQuotaBytes })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      const [usage] = await db
        .select({ used: sql<number>`coalesce(sum(${files.sizeBytes}), 0)::bigint` })
        .from(files)
        .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt)));

      const quota = Number(sub?.storageQuotaBytes ?? tenantRow?.storageQuotaBytes ?? 5368709120);
      if (Number(usage?.used ?? 0) + Number(source.sizeBytes) > quota) {
        res.status(413).json({ error: 'Insufficient workspace storage quota for copy.' });
        return;
      }

      const newFileId = crypto.randomUUID();
      const adapter = getStorageAdapter(source.storageProvider);
      const copied = await adapter.copyObject({
        tenantId,
        sourceFileId: source.id,
        sourceStorageKey: source.telegramFileId || `${tenantId}/${source.id}.bin`,
        targetFileId: newFileId,
        fileName: source.name,
        telegramConnectionId: source.telegramConnectionId,
        telegramDestinationId: source.telegramDestinationId,
        telegramChatId: source.telegramChatId,
        telegramMessageId: source.telegramMessageId,
      });

      const dotIndex = source.name.lastIndexOf('.');
      const defaultCopyName =
        dotIndex > 0
          ? `${source.name.slice(0, dotIndex)} (Copy)${source.name.slice(dotIndex)}`
          : `${source.name} (Copy)`;
      const copyName = parsed.data.newName
        ? sanitizeFileName(parsed.data.newName)
        : defaultCopyName;

      const [created] = await db
        .insert(files)
        .values({
          id: newFileId,
          tenantId,
          folderId: targetFolderId,
          ownerUserId: req.authUser!.id,
          name: copyName,
          originalName: source.originalName,
          mimeType: source.mimeType,
          sizeBytes: copied.sizeBytes,
          sha256Checksum: copied.sha256Checksum,
          storageProvider: copied.provider,
          telegramConnectionId: copied.telegramConnectionId ?? source.telegramConnectionId ?? null,
          telegramDestinationId: copied.telegramDestinationId ?? source.telegramDestinationId ?? null,
          telegramChatId: copied.telegramChatId ?? source.telegramChatId ?? null,
          telegramMessageId: copied.telegramMessageId ?? null,
          telegramFileId: copied.telegramFileId ?? copied.storageKey,
          uploadStatus: 'completed',
          currentVersion: 1,
        })
        .returning();

      if (copied.parts && copied.parts.length > 0) {
        await db.insert(fileParts).values(
          copied.parts.map((p) => ({
            tenantId,
            fileId: created.id,
            partIndex: p.partIndex,
            sizeBytes: p.sizeBytes,
            sha256Checksum: p.sha256Checksum,
            telegramMessageId: p.telegramMessageId,
            telegramFileId: p.telegramFileId,
            status: 'uploaded',
          })),
        );
      }

      await db.insert(fileVersions).values({
        tenantId,
        fileId: created.id,
        versionNumber: 1,
        sizeBytes: copied.sizeBytes,
        sha256Checksum: copied.sha256Checksum,
        telegramMessageId: copied.telegramMessageId ?? null,
        telegramFileId: copied.telegramFileId ?? copied.storageKey,
        uploadedByUserId: req.authUser!.id,
        changeNote: `Copied from ${source.name}`,
      });

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'file.copied',
        resourceType: 'file',
        resourceId: created.id,
        metadata: { sourceFileId: source.id, name: created.name },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({ file: { ...created, sizeBytes: Number(created.sizeBytes) } });
    } catch (error) {
      console.error('Copy file failed:', error);
      res.status(500).json({ error: 'Failed to copy file.' });
    }
  },
);

// DELETE /api/v1/files/:fileId (?permanent=true)
router.delete(
  '/:fileId',
  requireAuth,
  requireTenantAccess('files.delete'),
  async (req: AuthRequest, res: Response) => {
    try {
      const fileId = req.params['fileId'];
      if (!fileId || !UUID_REGEX.test(fileId)) {
        res.status(400).json({ error: 'Invalid file ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const permanent = req.query['permanent'] === 'true';

      const [existing] = await db
        .select()
        .from(files)
        .where(and(eq(files.id, fileId), eq(files.tenantId, tenantId)))
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }

      if (permanent) {
        const adapter = getStorageAdapter(existing.storageProvider);
        await adapter
          .deleteObject({
            tenantId,
            fileId: existing.id,
            storageKey: existing.telegramFileId || `${tenantId}/${existing.id}.bin`,
            telegramConnectionId: existing.telegramConnectionId,
            telegramChatId: existing.telegramChatId,
            telegramMessageId: existing.telegramMessageId,
          })
          .catch(() => undefined);

        await db
          .delete(files)
          .where(and(eq(files.id, existing.id), eq(files.tenantId, tenantId)));
      } else {
        await db
          .update(files)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(files.id, existing.id), eq(files.tenantId, tenantId)));
      }

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: permanent ? 'file.purged' : 'file.trashed',
        resourceType: 'file',
        resourceId: existing.id,
        metadata: { name: existing.name },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ success: true, fileId: existing.id, permanent });
    } catch (error) {
      console.error('Delete file failed:', error);
      res.status(500).json({ error: 'Failed to delete file.' });
    }
  },
);

// POST /api/v1/files/:fileId/restore
router.post(
  '/:fileId/restore',
  requireAuth,
  requireTenantAccess('files.restore'),
  async (req: AuthRequest, res: Response) => {
    try {
      const fileId = req.params['fileId'];
      if (!fileId || !UUID_REGEX.test(fileId)) {
        res.status(400).json({ error: 'Invalid file ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [existing] = await db
        .select()
        .from(files)
        .where(and(eq(files.id, fileId), eq(files.tenantId, tenantId)))
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }

      await db
        .update(files)
        .set({ deletedAt: null, updatedAt: new Date() })
        .where(eq(files.id, existing.id));

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'file.restored',
        resourceType: 'file',
        resourceId: existing.id,
        metadata: { name: existing.name },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ success: true, fileId: existing.id });
    } catch (error) {
      console.error('Restore file failed:', error);
      res.status(500).json({ error: 'Failed to restore file.' });
    }
  },
);

// POST /api/v1/files/:fileId/versions (Upload new file version)
router.post(
  '/:fileId/versions',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    try {
      const fileId = req.params['fileId'];
      if (!fileId || !UUID_REGEX.test(fileId)) {
        res.status(400).json({ error: 'Invalid file ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [existing] = await db
        .select()
        .from(files)
        .where(and(eq(files.id, fileId), eq(files.tenantId, tenantId), isNull(files.deletedAt)))
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }

      const [sub] = await db
        .select({
          storageQuotaBytes: subscriptions.storageQuotaBytes,
          maxFileSizeBytes: subscriptions.maxFileSizeBytes,
        })
        .from(subscriptions)
        .where(eq(subscriptions.tenantId, tenantId))
        .limit(1);

      const maxFileSizeBytes = Number(sub?.maxFileSizeBytes ?? 524288000);
      const storageTarget = await resolveTenantStorageTarget(tenantId);
      const nextVersionNumber = existing.currentVersion + 1;
      const versionObjectId = crypto.randomUUID();

      let changeNote =
        typeof req.query['changeNote'] === 'string'
          ? req.query['changeNote'].trim().slice(0, 240)
          : '';
      let storedResult:
        | {
            provider: string;
            storageKey: string;
            sizeBytes: number;
            sha256Checksum: string;
            telegramConnectionId?: string | null;
            telegramDestinationId?: string | null;
            telegramChatId?: string | null;
            telegramMessageId?: string | null;
            telegramFileId?: string | null;
            parts?: {
              partIndex: number;
              sizeBytes: number;
              sha256Checksum: string;
              telegramMessageId: string;
              telegramFileId: string;
            }[];
          }
        | null = null;
      let uploadError: string | null = null;

      let storePromise: Promise<void> | null = null;
      await new Promise<void>((resolve, reject) => {
        const bb = Busboy({
          headers: req.headers,
          limits: { files: 1, fileSize: maxFileSizeBytes },
        });
        let fileHandled = false;

        bb.on('field', (fieldName, val) => {
          if (fieldName === 'changeNote' && val) {
            changeNote = val.trim().slice(0, 240);
          }
        });

        bb.on('file', (_fieldName, fileStream, info) => {
          fileHandled = true;
          storePromise = storageTarget.adapter
            .putStream({
              tenantId,
              fileId: versionObjectId,
              fileName: existing.name,
              mimeType: info.mimeType || existing.mimeType,
              stream: fileStream,
              maxBytes: maxFileSizeBytes,
              telegramConnectionId: storageTarget.telegramConnectionId ?? null,
              telegramDestinationId: storageTarget.telegramDestinationId ?? null,
              telegramChatId: storageTarget.telegramChatId ?? null,
            })
            .then((result) => {
              storedResult = result;
            })
            .catch((err) => {
              uploadError = err instanceof Error ? err.message : 'Failed to store new version.';
              fileStream.resume();
            });
        });

        bb.on('close', () => {
          if (!fileHandled && !uploadError) {
            uploadError = 'No file payload provided for new version.';
          }
          resolve();
        });
        bb.on('error', reject);
        req.pipe(bb);
      });
      if (storePromise) {
        await storePromise;
      }

      if (uploadError || !storedResult) {
        res.status(400).json({ error: uploadError || 'Version upload failed.' });
        return;
      }

      const stored = storedResult as {
        provider: string;
        storageKey: string;
        sizeBytes: number;
        sha256Checksum: string;
        telegramConnectionId?: string | null;
        telegramDestinationId?: string | null;
        telegramChatId?: string | null;
        telegramMessageId?: string | null;
        telegramFileId?: string | null;
        parts?: {
          partIndex: number;
          sizeBytes: number;
          sha256Checksum: string;
          telegramMessageId: string;
          telegramFileId: string;
        }[];
      };

      const [versionRow] = await db
        .insert(fileVersions)
        .values({
          tenantId,
          fileId: existing.id,
          versionNumber: nextVersionNumber,
          sizeBytes: stored.sizeBytes,
          sha256Checksum: stored.sha256Checksum,
          telegramMessageId: stored.telegramMessageId ?? null,
          telegramFileId: stored.telegramFileId ?? stored.storageKey,
          uploadedByUserId: req.authUser!.id,
          changeNote: changeNote || `Version ${nextVersionNumber} uploaded`,
        })
        .returning();

      const [updatedFile] = await db
        .update(files)
        .set({
          sizeBytes: stored.sizeBytes,
          sha256Checksum: stored.sha256Checksum,
          storageProvider: stored.provider,
          telegramConnectionId: stored.telegramConnectionId ?? null,
          telegramDestinationId: stored.telegramDestinationId ?? null,
          telegramChatId: stored.telegramChatId ?? null,
          telegramMessageId: stored.telegramMessageId ?? null,
          telegramFileId: stored.telegramFileId ?? stored.storageKey,
          currentVersion: nextVersionNumber,
          uploadStatus: 'completed',
          updatedAt: new Date(),
        })
        .where(eq(files.id, existing.id))
        .returning();

      if (stored.parts && stored.parts.length > 0) {
        await db.delete(fileParts).where(eq(fileParts.fileId, existing.id));
        await db.insert(fileParts).values(
          stored.parts.map((p) => ({
            tenantId,
            fileId: existing.id,
            partIndex: p.partIndex,
            sizeBytes: p.sizeBytes,
            sha256Checksum: p.sha256Checksum,
            telegramMessageId: p.telegramMessageId,
            telegramFileId: p.telegramFileId,
            status: 'uploaded',
          })),
        );
      }

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'file.version_uploaded',
        resourceType: 'file',
        resourceId: existing.id,
        metadata: {
          versionNumber: nextVersionNumber,
          sizeBytes: stored.sizeBytes,
          changeNote: versionRow.changeNote,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({
        file: { ...updatedFile, sizeBytes: Number(updatedFile.sizeBytes) },
        version: { ...versionRow, sizeBytes: Number(versionRow.sizeBytes) },
      });
    } catch (error) {
      console.error('Upload file version failed:', error);
      res.status(500).json({ error: 'Failed to upload new file version.' });
    }
  },
);

// POST /api/v1/files/:fileId/versions/:versionNumber/restore
router.post(
  '/:fileId/versions/:versionNumber/restore',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    try {
      const fileId = req.params['fileId'];
      const targetVersionNum = Number(req.params['versionNumber']);
      if (!fileId || !UUID_REGEX.test(fileId) || !Number.isInteger(targetVersionNum) || targetVersionNum < 1) {
        res.status(400).json({ error: 'Invalid file ID or version number.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [existing] = await db
        .select()
        .from(files)
        .where(and(eq(files.id, fileId), eq(files.tenantId, tenantId), isNull(files.deletedAt)))
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }

      const [targetVersion] = await db
        .select()
        .from(fileVersions)
        .where(
          and(
            eq(fileVersions.fileId, existing.id),
            eq(fileVersions.tenantId, tenantId),
            eq(fileVersions.versionNumber, targetVersionNum),
          ),
        )
        .limit(1);

      if (!targetVersion) {
        res.status(404).json({ error: `Version v${targetVersionNum} not found.` });
        return;
      }

      const nextVersionNum = existing.currentVersion + 1;
      const [restoredVersion] = await db
        .insert(fileVersions)
        .values({
          tenantId,
          fileId: existing.id,
          versionNumber: nextVersionNum,
          sizeBytes: Number(targetVersion.sizeBytes),
          sha256Checksum: targetVersion.sha256Checksum,
          telegramMessageId: targetVersion.telegramMessageId,
          telegramFileId: targetVersion.telegramFileId,
          uploadedByUserId: req.authUser!.id,
          changeNote: `Restored from v${targetVersionNum}`,
        })
        .returning();

      const [updatedFile] = await db
        .update(files)
        .set({
          sizeBytes: Number(targetVersion.sizeBytes),
          sha256Checksum: targetVersion.sha256Checksum,
          telegramMessageId: targetVersion.telegramMessageId,
          telegramFileId: targetVersion.telegramFileId,
          currentVersion: nextVersionNum,
          updatedAt: new Date(),
        })
        .where(eq(files.id, existing.id))
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'file.version_restored',
        resourceType: 'file',
        resourceId: existing.id,
        metadata: { restoredFrom: targetVersionNum, newVersionNumber: nextVersionNum },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({
        file: { ...updatedFile, sizeBytes: Number(updatedFile.sizeBytes) },
        version: { ...restoredVersion, sizeBytes: Number(restoredVersion.sizeBytes) },
      });
    } catch (error) {
      console.error('Restore file version failed:', error);
      res.status(500).json({ error: 'Failed to restore file version.' });
    }
  },
);

// POST /api/v1/files/:fileId/verify (SHA-256 Integrity Check)
router.post(
  '/:fileId/verify',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const fileId = req.params['fileId'];
      if (!fileId || !UUID_REGEX.test(fileId)) {
        res.status(400).json({ error: 'Invalid file ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const report = await backgroundJobService.verifyFileIntegrity(tenantId, fileId);
      if (!report) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }

      res.json({ integrity: report });
    } catch (error) {
      console.error('Verify file integrity failed:', error);
      res.status(500).json({ error: 'Failed to verify file integrity.' });
    }
  },
);

// POST /api/v1/files/bulk
router.post('/bulk', requireAuth, requireTenantAccess(), async (req: AuthRequest, res: Response) => {
  try {
    const parsed = bulkSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid bulk action request.' });
      return;
    }

    const { action, fileIds, folderIds, targetFolderId } = parsed.data;
    const perms = req.tenantContext!.permissions;
    const requiredPerm =
      action === 'delete' || action === 'permanent_delete'
        ? 'files.delete'
        : action === 'restore'
          ? 'files.restore'
          : 'files.rename';

    if (!perms.has(requiredPerm)) {
      res.status(403).json({ error: `Permission denied: requires '${requiredPerm}'.` });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;
    const now = new Date();

    if (action === 'move') {
      if (targetFolderId) {
        const [dest] = await db
          .select({ id: folders.id })
          .from(folders)
          .where(
            and(
              eq(folders.id, targetFolderId),
              eq(folders.tenantId, tenantId),
              isNull(folders.deletedAt),
            ),
          )
          .limit(1);
        if (!dest) {
          res.status(404).json({ error: 'Destination folder not found.' });
          return;
        }
      }
      if (fileIds.length > 0) {
        await db
          .update(files)
          .set({ folderId: targetFolderId ?? null, updatedAt: now })
          .where(and(eq(files.tenantId, tenantId), inArray(files.id, fileIds)));
      }
      if (folderIds.length > 0) {
        const safeFolderIds = folderIds.filter((id) => id !== targetFolderId);
        if (safeFolderIds.length > 0) {
          await db
            .update(folders)
            .set({ parentId: targetFolderId ?? null, updatedAt: now })
            .where(and(eq(folders.tenantId, tenantId), inArray(folders.id, safeFolderIds)));
        }
      }
    } else if (action === 'star' || action === 'unstar') {
      const starredVal = action === 'star';
      if (fileIds.length > 0) {
        await db
          .update(files)
          .set({ isStarred: starredVal, updatedAt: now })
          .where(and(eq(files.tenantId, tenantId), inArray(files.id, fileIds)));
      }
      if (folderIds.length > 0) {
        await db
          .update(folders)
          .set({ isStarred: starredVal, updatedAt: now })
          .where(and(eq(folders.tenantId, tenantId), inArray(folders.id, folderIds)));
      }
    } else if (action === 'delete') {
      if (fileIds.length > 0) {
        await db
          .update(files)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(eq(files.tenantId, tenantId), inArray(files.id, fileIds)));
      }
      if (folderIds.length > 0) {
        await db
          .update(folders)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(eq(folders.tenantId, tenantId), inArray(folders.id, folderIds)));
      }
    } else if (action === 'restore') {
      if (fileIds.length > 0) {
        await db
          .update(files)
          .set({ deletedAt: null, updatedAt: now })
          .where(and(eq(files.tenantId, tenantId), inArray(files.id, fileIds)));
      }
      if (folderIds.length > 0) {
        await db
          .update(folders)
          .set({ deletedAt: null, updatedAt: now })
          .where(and(eq(folders.tenantId, tenantId), inArray(folders.id, folderIds)));
      }
    } else if (action === 'permanent_delete') {
      if (fileIds.length > 0) {
        const targetFiles = await db
          .select({
            id: files.id,
            storageProvider: files.storageProvider,
            telegramConnectionId: files.telegramConnectionId,
            telegramChatId: files.telegramChatId,
            telegramMessageId: files.telegramMessageId,
            telegramFileId: files.telegramFileId,
          })
          .from(files)
          .where(and(eq(files.tenantId, tenantId), inArray(files.id, fileIds)));

        for (const f of targetFiles) {
          const adapter = getStorageAdapter(f.storageProvider);
          await adapter
            .deleteObject({
              tenantId,
              fileId: f.id,
              storageKey: f.telegramFileId || `${tenantId}/${f.id}.bin`,
              telegramConnectionId: f.telegramConnectionId,
              telegramChatId: f.telegramChatId,
              telegramMessageId: f.telegramMessageId,
            })
            .catch(() => undefined);
        }
        await db
          .delete(files)
          .where(and(eq(files.tenantId, tenantId), inArray(files.id, fileIds)));
      }
      if (folderIds.length > 0) {
        await db
          .delete(folders)
          .where(and(eq(folders.tenantId, tenantId), inArray(folders.id, folderIds)));
      }
    }

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      tenantId,
      actorUserId: req.authUser!.id,
      action: `bulk.${action}`,
      resourceType: 'workspace',
      metadata: { fileCount: fileIds.length, folderCount: folderIds.length },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.json({
      success: true,
      action,
      processedFiles: fileIds.length,
      processedFolders: folderIds.length,
    });
  } catch (error) {
    console.error('Bulk file action failed:', error);
    res.status(500).json({ error: 'Bulk operation failed.' });
  }
});

export default router;
