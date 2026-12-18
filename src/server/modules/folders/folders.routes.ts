import { Router, type Response } from 'express';
import { and, asc, eq, ilike, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../../db/index.ts';
import { files, folders } from '../../../db/schema.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { recordAuditLog } from '../../services/auditService.ts';
import { getStorageAdapter } from '../../storage/storageManager.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeFolderName(raw: string): string {
  return raw.replace(/[\\/:\*\?"<>\|]/g, '').trim();
}

const createFolderSchema = z.object({
  name: z.string().trim().min(1, 'Folder name is required').max(120),
  parentId: z.string().uuid().nullable().optional(),
  color: z.string().trim().max(32).nullable().optional(),
});

const updateFolderSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  parentId: z.string().uuid().nullable().optional(),
  isStarred: z.boolean().optional(),
  color: z.string().trim().max(32).nullable().optional(),
});

async function buildBreadcrumbs(tenantId: string, folderId: string | null) {
  const trail: { id: string; name: string }[] = [];
  let cursor = folderId;
  let guard = 0;

  while (cursor && guard < 32) {
    guard += 1;
    const [row] = await db
      .select({ id: folders.id, name: folders.name, parentId: folders.parentId })
      .from(folders)
      .where(and(eq(folders.id, cursor), eq(folders.tenantId, tenantId)))
      .limit(1);
    if (!row) break;
    trail.unshift({ id: row.id, name: row.name });
    cursor = row.parentId;
  }

  return trail;
}

async function collectDescendantFolderIds(
  tenantId: string,
  rootFolderId: string,
): Promise<string[]> {
  const allTenantFolders = await db
    .select({ id: folders.id, parentId: folders.parentId })
    .from(folders)
    .where(eq(folders.tenantId, tenantId));

  const childrenMap = new Map<string, string[]>();
  for (const f of allTenantFolders) {
    if (f.parentId) {
      const list = childrenMap.get(f.parentId) ?? [];
      list.push(f.id);
      childrenMap.set(f.parentId, list);
    }
  }

  const collected: string[] = [rootFolderId];
  const queue: string[] = [rootFolderId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const kids = childrenMap.get(current) ?? [];
    for (const kid of kids) {
      if (!collected.includes(kid)) {
        collected.push(kid);
        queue.push(kid);
      }
    }
  }
  return collected;
}

// GET /api/v1/folders
router.get(
  '/',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;
      const rawParentId = typeof req.query['parentId'] === 'string' ? req.query['parentId'] : '';
      const parentId = rawParentId && UUID_REGEX.test(rawParentId) ? rawParentId : null;
      const trashed = req.query['trashed'] === 'true';
      const starred = req.query['starred'] === 'true';
      const all = req.query['all'] === 'true';
      const q = typeof req.query['q'] === 'string' ? req.query['q'].trim() : '';

      const conditions = [eq(folders.tenantId, tenantId)];

      if (trashed) {
        conditions.push(sql`${folders.deletedAt} is not null`);
      } else {
        conditions.push(isNull(folders.deletedAt));
      }

      if (starred) {
        conditions.push(eq(folders.isStarred, true));
      }

      if (q) {
        conditions.push(ilike(folders.name, `%${q}%`));
      } else if (!all && !trashed && !starred) {
        if (parentId) {
          conditions.push(eq(folders.parentId, parentId));
        } else {
          conditions.push(isNull(folders.parentId));
        }
      }

      const rows = await db
        .select({
          id: folders.id,
          parentId: folders.parentId,
          name: folders.name,
          path: folders.path,
          color: folders.color,
          isStarred: folders.isStarred,
          deletedAt: folders.deletedAt,
          createdAt: folders.createdAt,
          updatedAt: folders.updatedAt,
        })
        .from(folders)
        .where(and(...conditions))
        .orderBy(asc(folders.name));

      const breadcrumbs = parentId ? await buildBreadcrumbs(tenantId, parentId) : [];

      res.json({
        folders: rows,
        breadcrumbs,
      });
    } catch (error) {
      console.error('List folders failed:', error);
      res.status(500).json({ error: 'Failed to load folders.' });
    }
  },
);

// POST /api/v1/folders
router.post(
  '/',
  requireAuth,
  requireTenantAccess('folders.create'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = createFolderSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid folder parameters.',
          details: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const cleanName = sanitizeFolderName(parsed.data.name);
      if (!cleanName || cleanName === '.' || cleanName === '..') {
        res.status(400).json({ error: 'Folder name contains invalid characters.' });
        return;
      }

      let parentPath = '';
      const parentId = parsed.data.parentId ?? null;
      if (parentId) {
        const [parentFolder] = await db
          .select({ id: folders.id, path: folders.path })
          .from(folders)
          .where(
            and(
              eq(folders.id, parentId),
              eq(folders.tenantId, tenantId),
              isNull(folders.deletedAt),
            ),
          )
          .limit(1);

        if (!parentFolder) {
          res.status(404).json({ error: 'Parent folder not found in this workspace.' });
          return;
        }
        parentPath = parentFolder.path;
      }

      // Prevent duplicate sibling folder names
      const existingSibling = await db
        .select({ id: folders.id })
        .from(folders)
        .where(
          and(
            eq(folders.tenantId, tenantId),
            parentId ? eq(folders.parentId, parentId) : isNull(folders.parentId),
            ilike(folders.name, cleanName),
            isNull(folders.deletedAt),
          ),
        )
        .limit(1);

      if (existingSibling.length > 0) {
        res.status(409).json({ error: `A folder named "${cleanName}" already exists here.` });
        return;
      }

      const nextPath = `${parentPath}/${cleanName}`;
      const [created] = await db
        .insert(folders)
        .values({
          tenantId,
          parentId,
          ownerUserId: req.authUser!.id,
          name: cleanName,
          path: nextPath,
          color: parsed.data.color ?? null,
        })
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'folder.created',
        resourceType: 'folder',
        resourceId: created.id,
        metadata: { name: created.name, path: created.path },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({ folder: created });
    } catch (error) {
      console.error('Create folder failed:', error);
      res.status(500).json({ error: 'Failed to create folder.' });
    }
  },
);

// PATCH /api/v1/folders/:folderId
router.patch(
  '/:folderId',
  requireAuth,
  requireTenantAccess('files.rename'),
  async (req: AuthRequest, res: Response) => {
    try {
      const folderId = req.params['folderId'];
      if (!folderId || !UUID_REGEX.test(folderId)) {
        res.status(400).json({ error: 'Invalid folder ID.' });
        return;
      }

      const parsed = updateFolderSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid folder update payload.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [existing] = await db
        .select()
        .from(folders)
        .where(
          and(
            eq(folders.id, folderId),
            eq(folders.tenantId, tenantId),
            isNull(folders.deletedAt),
          ),
        )
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Folder not found.' });
        return;
      }

      const nextName = parsed.data.name ? sanitizeFolderName(parsed.data.name) : existing.name;
      if (!nextName || nextName === '.' || nextName === '..') {
        res.status(400).json({ error: 'Invalid folder name.' });
        return;
      }

      const nextParentId =
        parsed.data.parentId !== undefined ? parsed.data.parentId : existing.parentId;

      // Guard against moving folder into itself or a descendant
      if (nextParentId !== existing.parentId && nextParentId !== null) {
        const descendants = await collectDescendantFolderIds(tenantId, existing.id);
        if (descendants.includes(nextParentId)) {
          res.status(400).json({ error: 'Cannot move a folder into itself or a subfolder.' });
          return;
        }
      }

      let parentPath = '';
      if (nextParentId) {
        const [targetParent] = await db
          .select({ id: folders.id, path: folders.path })
          .from(folders)
          .where(
            and(
              eq(folders.id, nextParentId),
              eq(folders.tenantId, tenantId),
              isNull(folders.deletedAt),
            ),
          )
          .limit(1);
        if (!targetParent) {
          res.status(404).json({ error: 'Destination folder not found.' });
          return;
        }
        parentPath = targetParent.path;
      }

      const nextPath = `${parentPath}/${nextName}`;
      const [updated] = await db
        .update(folders)
        .set({
          name: nextName,
          parentId: nextParentId,
          path: nextPath,
          isStarred:
            parsed.data.isStarred !== undefined ? parsed.data.isStarred : existing.isStarred,
          color: parsed.data.color !== undefined ? parsed.data.color : existing.color,
          updatedAt: new Date(),
        })
        .where(eq(folders.id, existing.id))
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'folder.updated',
        resourceType: 'folder',
        resourceId: updated.id,
        metadata: { name: updated.name, path: updated.path, isStarred: updated.isStarred },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ folder: updated });
    } catch (error) {
      console.error('Update folder failed:', error);
      res.status(500).json({ error: 'Failed to update folder.' });
    }
  },
);

// DELETE /api/v1/folders/:folderId (?permanent=true)
router.delete(
  '/:folderId',
  requireAuth,
  requireTenantAccess('files.delete'),
  async (req: AuthRequest, res: Response) => {
    try {
      const folderId = req.params['folderId'];
      if (!folderId || !UUID_REGEX.test(folderId)) {
        res.status(400).json({ error: 'Invalid folder ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const permanent = req.query['permanent'] === 'true';

      const [existing] = await db
        .select()
        .from(folders)
        .where(and(eq(folders.id, folderId), eq(folders.tenantId, tenantId)))
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Folder not found.' });
        return;
      }

      const allFolderIds = await collectDescendantFolderIds(tenantId, existing.id);

      if (permanent) {
        const affectedFiles = await db
          .select({
            id: files.id,
            storageProvider: files.storageProvider,
            telegramConnectionId: files.telegramConnectionId,
            telegramChatId: files.telegramChatId,
            telegramMessageId: files.telegramMessageId,
            telegramFileId: files.telegramFileId,
          })
          .from(files)
          .where(and(eq(files.tenantId, tenantId), inArray(files.folderId, allFolderIds)));

        for (const f of affectedFiles) {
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

        if (affectedFiles.length > 0) {
          await db
            .delete(files)
            .where(and(eq(files.tenantId, tenantId), inArray(files.folderId, allFolderIds)));
        }

        await db
          .delete(folders)
          .where(and(eq(folders.tenantId, tenantId), eq(folders.id, existing.id)));
      } else {
        const now = new Date();
        await db
          .update(folders)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(eq(folders.tenantId, tenantId), inArray(folders.id, allFolderIds)));

        await db
          .update(files)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(eq(files.tenantId, tenantId), inArray(files.folderId, allFolderIds)));
      }

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: permanent ? 'folder.purged' : 'folder.trashed',
        resourceType: 'folder',
        resourceId: existing.id,
        metadata: { name: existing.name, affectedFolders: allFolderIds.length },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ success: true, folderId: existing.id, permanent });
    } catch (error) {
      console.error('Delete folder failed:', error);
      res.status(500).json({ error: 'Failed to delete folder.' });
    }
  },
);

// POST /api/v1/folders/:folderId/restore
router.post(
  '/:folderId/restore',
  requireAuth,
  requireTenantAccess('files.restore'),
  async (req: AuthRequest, res: Response) => {
    try {
      const folderId = req.params['folderId'];
      if (!folderId || !UUID_REGEX.test(folderId)) {
        res.status(400).json({ error: 'Invalid folder ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [existing] = await db
        .select()
        .from(folders)
        .where(and(eq(folders.id, folderId), eq(folders.tenantId, tenantId)))
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Folder not found.' });
        return;
      }

      const allFolderIds = await collectDescendantFolderIds(tenantId, existing.id);
      const now = new Date();

      await db
        .update(folders)
        .set({ deletedAt: null, updatedAt: now })
        .where(and(eq(folders.tenantId, tenantId), inArray(folders.id, allFolderIds)));

      await db
        .update(files)
        .set({ deletedAt: null, updatedAt: now })
        .where(and(eq(files.tenantId, tenantId), inArray(files.folderId, allFolderIds)));

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'folder.restored',
        resourceType: 'folder',
        resourceId: existing.id,
        metadata: { name: existing.name },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ success: true, folderId: existing.id });
    } catch (error) {
      console.error('Restore folder failed:', error);
      res.status(500).json({ error: 'Failed to restore folder.' });
    }
  },
);

export default router;
