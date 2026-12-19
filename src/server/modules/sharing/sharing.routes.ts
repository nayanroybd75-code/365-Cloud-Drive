import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { and, count, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../../db/index.ts';
import {
  branches,
  departments,
  filePermissions,
  files,
  folders,
  sharedLinks,
  subscriptions,
  tenantMemberships,
  users,
} from '../../../db/schema.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { createRateLimiter } from '../../middleware/rateLimit.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { hashPassword, verifyPassword } from '../../security/crypto.ts';
import { recordAuditLog } from '../../services/auditService.ts';
import { getStorageAdapter } from '../../storage/storageManager.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SAFE_INLINE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/json',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
  'video/x-m4v',
  'video/x-matroska',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/flac',
  'audio/webm',
  'audio/wav',
  'audio/ogg',
]);

const DEFAULT_SHARE_RANGE_BYTES = 4 * 1024 * 1024;
const MAX_SHARE_RESPONSE_BYTES = 16 * 1024 * 1024;

const shareUnlockSecret =
  process.env['JWT_SECRET'] ||
  process.env['SESSION_ENCRYPTION_KEY'] ||
  crypto.randomBytes(32).toString('hex');

function signShareUnlockToken(linkId: string): string {
  const exp = Math.floor(Date.now() / 1000) + 900; // 15 minutes
  const payload = `${linkId}.${exp}`;
  const sig = crypto.createHmac('sha256', shareUnlockSecret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyShareUnlockToken(token: string | undefined, expectedLinkId: string): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [linkId, expStr, sig] = parts;
  if (linkId !== expectedLinkId) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expectedSig = crypto
    .createHmac('sha256', shareUnlockSecret)
    .update(`${linkId}.${expStr}`)
    .digest('base64url');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig));
  } catch {
    return false;
  }
}

function encodeShareDispositionFilename(name: string): string {
  const safe = name.replace(/["\\\r\n]/g, '_').slice(0, 180) || 'download';
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, '_');
  return `filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

const createPermissionSchema = z
  .object({
    fileId: z.string().uuid().nullable().optional(),
    folderId: z.string().uuid().nullable().optional(),
    subjectType: z.enum(['user', 'department', 'branch', 'tenant']),
    subjectId: z.string().uuid(),
    permissionLevel: z.enum(['view', 'download', 'edit', 'manage']).default('view'),
  })
  .refine((v) => Boolean(v.fileId) !== Boolean(v.folderId), {
    message: 'Specify either fileId or folderId (not both).',
  });

const createLinkSchema = z
  .object({
    fileId: z.string().uuid().nullable().optional(),
    folderId: z.string().uuid().nullable().optional(),
    permission: z.enum(['view', 'download']).default('download'),
    password: z.string().min(4).max(128).optional().or(z.literal('')),
    expiresAt: z.string().datetime().nullable().optional(),
    maxDownloads: z.number().int().min(1).max(100000).nullable().optional(),
  })
  .refine((v) => Boolean(v.fileId) !== Boolean(v.folderId), {
    message: 'Specify either fileId or folderId (not both).',
  });

const updateLinkSchema = z.object({
  permission: z.enum(['view', 'download']).optional(),
  isRevoked: z.boolean().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  maxDownloads: z.number().int().min(1).max(100000).nullable().optional(),
});

const publicRateLimiter = createRateLimiter({
  bucket: 'public_share_access',
  windowMs: 60 * 1000,
  maxRequests: 40,
});

const unlockRateLimiter = createRateLimiter({
  bucket: 'public_share_unlock',
  windowMs: 15 * 60 * 1000,
  maxRequests: 15,
});

// ============================================================================
// INTERNAL WORKSPACE PERMISSIONS
// ============================================================================

// GET /api/v1/sharing/permissions?fileId=...&folderId=...
router.get(
  '/permissions',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;
      const fileId = typeof req.query['fileId'] === 'string' ? req.query['fileId'] : null;
      const folderId = typeof req.query['folderId'] === 'string' ? req.query['folderId'] : null;

      const conditions = [eq(filePermissions.tenantId, tenantId)];
      if (fileId && UUID_REGEX.test(fileId)) conditions.push(eq(filePermissions.fileId, fileId));
      if (folderId && UUID_REGEX.test(folderId))
        conditions.push(eq(filePermissions.folderId, folderId));

      const rows = await db
        .select({
          id: filePermissions.id,
          fileId: filePermissions.fileId,
          folderId: filePermissions.folderId,
          subjectType: filePermissions.subjectType,
          subjectId: filePermissions.subjectId,
          permissionLevel: filePermissions.permissionLevel,
          createdAt: filePermissions.createdAt,
          grantedByEmail: users.email,
        })
        .from(filePermissions)
        .leftJoin(users, eq(filePermissions.grantedByUserId, users.id))
        .where(and(...conditions))
        .orderBy(desc(filePermissions.createdAt))
        .limit(100);

      // Hydrate subject names cleanly
      const userIds = rows.filter((r) => r.subjectType === 'user').map((r) => r.subjectId);
      const deptIds = rows.filter((r) => r.subjectType === 'department').map((r) => r.subjectId);
      const branchIds = rows.filter((r) => r.subjectType === 'branch').map((r) => r.subjectId);

      const [uRows, dRows, bRows] = await Promise.all([
        userIds.length
          ? db
              .select({ id: users.id, name: users.fullName, email: users.email })
              .from(users)
              .where(inArray(users.id, userIds))
          : Promise.resolve([]),
        deptIds.length
          ? db
              .select({ id: departments.id, name: departments.name })
              .from(departments)
              .where(and(eq(departments.tenantId, tenantId), inArray(departments.id, deptIds)))
          : Promise.resolve([]),
        branchIds.length
          ? db
              .select({ id: branches.id, name: branches.name })
              .from(branches)
              .where(and(eq(branches.tenantId, tenantId), inArray(branches.id, branchIds)))
          : Promise.resolve([]),
      ]);

      const uMap = new Map(uRows.map((u) => [u.id, `${u.name} (${u.email})`]));
      const dMap = new Map(dRows.map((d) => [d.id, d.name]));
      const bMap = new Map(bRows.map((b) => [b.id, b.name]));

      res.json({
        permissions: rows.map((r) => ({
          ...r,
          subjectLabel:
            r.subjectType === 'user'
              ? uMap.get(r.subjectId) || r.subjectId
              : r.subjectType === 'department'
                ? dMap.get(r.subjectId) || 'Department'
                : r.subjectType === 'branch'
                  ? bMap.get(r.subjectId) || 'Branch'
                  : 'Entire Workspace',
        })),
      });
    } catch (error) {
      console.error('List internal permissions failed:', error);
      res.status(500).json({ error: 'Failed to load sharing permissions.' });
    }
  },
);

// POST /api/v1/sharing/permissions
router.post(
  '/permissions',
  requireAuth,
  requireTenantAccess('files.share'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = createPermissionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid permission payload.',
          details: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const { fileId, folderId, subjectType, subjectId, permissionLevel } = parsed.data;

      if (fileId) {
        const [f] = await db
          .select({ id: files.id })
          .from(files)
          .where(and(eq(files.id, fileId), eq(files.tenantId, tenantId), isNull(files.deletedAt)))
          .limit(1);
        if (!f) {
          res.status(404).json({ error: 'File not found in this workspace.' });
          return;
        }
      }

      if (folderId) {
        const [dir] = await db
          .select({ id: folders.id })
          .from(folders)
          .where(
            and(eq(folders.id, folderId), eq(folders.tenantId, tenantId), isNull(folders.deletedAt)),
          )
          .limit(1);
        if (!dir) {
          res.status(404).json({ error: 'Folder not found in this workspace.' });
          return;
        }
      }

      if (subjectType === 'tenant' && subjectId !== tenantId) {
        res.status(400).json({ error: 'Tenant subject must match the active workspace.' });
        return;
      }

      if (subjectType === 'user') {
        const [member] = await db
          .select({ id: tenantMemberships.id })
          .from(tenantMemberships)
          .where(and(eq(tenantMemberships.tenantId, tenantId), eq(tenantMemberships.userId, subjectId)))
          .limit(1);
        if (!member) {
          res.status(404).json({ error: 'Target user is not a member of this workspace.' });
          return;
        }
      } else if (subjectType === 'department') {
        const [dept] = await db
          .select({ id: departments.id })
          .from(departments)
          .where(and(eq(departments.id, subjectId), eq(departments.tenantId, tenantId)))
          .limit(1);
        if (!dept) {
          res.status(404).json({ error: 'Department not found in this workspace.' });
          return;
        }
      } else if (subjectType === 'branch') {
        const [br] = await db
          .select({ id: branches.id })
          .from(branches)
          .where(and(eq(branches.id, subjectId), eq(branches.tenantId, tenantId)))
          .limit(1);
        if (!br) {
          res.status(404).json({ error: 'Branch not found in this workspace.' });
          return;
        }
      }

      const [created] = await db
        .insert(filePermissions)
        .values({
          tenantId,
          fileId: fileId ?? null,
          folderId: folderId ?? null,
          subjectType,
          subjectId,
          permissionLevel,
          grantedByUserId: req.authUser!.id,
        })
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'sharing.permission_granted',
        resourceType: fileId ? 'file' : 'folder',
        resourceId: fileId ?? folderId ?? created.id,
        metadata: { subjectType, subjectId, permissionLevel },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({ permission: created });
    } catch (error) {
      console.error('Grant internal permission failed:', error);
      res.status(500).json({ error: 'Failed to grant internal share permission.' });
    }
  },
);

// DELETE /api/v1/sharing/permissions/:permissionId
router.delete(
  '/permissions/:permissionId',
  requireAuth,
  requireTenantAccess('files.share'),
  async (req: AuthRequest, res: Response) => {
    try {
      const permissionId = req.params['permissionId'];
      if (!permissionId || !UUID_REGEX.test(permissionId)) {
        res.status(400).json({ error: 'Invalid permission ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [deleted] = await db
        .delete(filePermissions)
        .where(and(eq(filePermissions.id, permissionId), eq(filePermissions.tenantId, tenantId)))
        .returning({ id: filePermissions.id });

      if (!deleted) {
        res.status(404).json({ error: 'Permission grant not found.' });
        return;
      }

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'sharing.permission_revoked',
        resourceType: 'file_permission',
        resourceId: deleted.id,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ success: true, permissionId: deleted.id });
    } catch (error) {
      console.error('Revoke internal permission failed:', error);
      res.status(500).json({ error: 'Failed to revoke permission.' });
    }
  },
);

// ============================================================================
// WORKSPACE SHARED BY ME / SHARED WITH ME
// ============================================================================

// GET /api/v1/sharing/by-me
router.get(
  '/by-me',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;

      const [linkRows, grantRows] = await Promise.all([
        db
          .select({
            id: sharedLinks.id,
            token: sharedLinks.token,
            fileId: sharedLinks.fileId,
            folderId: sharedLinks.folderId,
            fileName: files.name,
            fileSizeBytes: files.sizeBytes,
            fileMimeType: files.mimeType,
            folderName: folders.name,
            permission: sharedLinks.permission,
            hasPassword: sql<boolean>`${sharedLinks.passwordHash} is not null`,
            expiresAt: sharedLinks.expiresAt,
            maxDownloads: sharedLinks.maxDownloads,
            downloadCount: sharedLinks.downloadCount,
            isRevoked: sharedLinks.isRevoked,
            createdAt: sharedLinks.createdAt,
            createdByEmail: users.email,
          })
          .from(sharedLinks)
          .leftJoin(files, eq(sharedLinks.fileId, files.id))
          .leftJoin(folders, eq(sharedLinks.folderId, folders.id))
          .leftJoin(users, eq(sharedLinks.createdByUserId, users.id))
          .where(eq(sharedLinks.tenantId, tenantId))
          .orderBy(desc(sharedLinks.createdAt))
          .limit(100),
        db
          .select({
            id: filePermissions.id,
            fileId: filePermissions.fileId,
            folderId: filePermissions.folderId,
            fileName: files.name,
            folderName: folders.name,
            subjectType: filePermissions.subjectType,
            subjectId: filePermissions.subjectId,
            permissionLevel: filePermissions.permissionLevel,
            createdAt: filePermissions.createdAt,
          })
          .from(filePermissions)
          .leftJoin(files, eq(filePermissions.fileId, files.id))
          .leftJoin(folders, eq(filePermissions.folderId, folders.id))
          .where(eq(filePermissions.tenantId, tenantId))
          .orderBy(desc(filePermissions.createdAt))
          .limit(100),
      ]);

      res.json({
        links: linkRows.map((l) => ({
          ...l,
          fileSizeBytes: l.fileSizeBytes != null ? Number(l.fileSizeBytes) : null,
        })),
        internalGrants: grantRows,
      });
    } catch (error) {
      console.error('List shared-by-me failed:', error);
      res.status(500).json({ error: 'Failed to load shared links.' });
    }
  },
);

// GET /api/v1/sharing/with-me
router.get(
  '/with-me',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [membership] = await db
        .select({
          departmentId: tenantMemberships.departmentId,
          branchId: tenantMemberships.branchId,
        })
        .from(tenantMemberships)
        .where(and(eq(tenantMemberships.tenantId, tenantId), eq(tenantMemberships.userId, userId)))
        .limit(1);

      const subjectClauses = [
        and(eq(filePermissions.subjectType, 'user'), eq(filePermissions.subjectId, userId)),
        and(eq(filePermissions.subjectType, 'tenant'), eq(filePermissions.subjectId, tenantId)),
      ];
      if (membership?.departmentId) {
        subjectClauses.push(
          and(
            eq(filePermissions.subjectType, 'department'),
            eq(filePermissions.subjectId, membership.departmentId),
          ),
        );
      }
      if (membership?.branchId) {
        subjectClauses.push(
          and(
            eq(filePermissions.subjectType, 'branch'),
            eq(filePermissions.subjectId, membership.branchId),
          ),
        );
      }

      const rows = await db
        .select({
          id: filePermissions.id,
          subjectType: filePermissions.subjectType,
          permissionLevel: filePermissions.permissionLevel,
          createdAt: filePermissions.createdAt,
          grantedByName: users.fullName,
          grantedByEmail: users.email,
          fileId: files.id,
          fileName: files.name,
          fileMimeType: files.mimeType,
          fileSizeBytes: files.sizeBytes,
          fileStorageProvider: files.storageProvider,
          folderId: folders.id,
          folderName: folders.name,
          folderPath: folders.path,
        })
        .from(filePermissions)
        .leftJoin(users, eq(filePermissions.grantedByUserId, users.id))
        .leftJoin(files, and(eq(filePermissions.fileId, files.id), isNull(files.deletedAt)))
        .leftJoin(folders, and(eq(filePermissions.folderId, folders.id), isNull(folders.deletedAt)))
        .where(and(eq(filePermissions.tenantId, tenantId), or(...subjectClauses)!))
        .orderBy(desc(filePermissions.createdAt))
        .limit(100);

      res.json({
        items: rows
          .filter((r) => r.fileId || r.folderId)
          .map((r) => ({
            ...r,
            fileSizeBytes: r.fileSizeBytes != null ? Number(r.fileSizeBytes) : null,
          })),
      });
    } catch (error) {
      console.error('List shared-with-me failed:', error);
      res.status(500).json({ error: 'Failed to load items shared with you.' });
    }
  },
);

// ============================================================================
// EXTERNAL SHARE LINKS (CRUD)
// ============================================================================

// POST /api/v1/sharing/links
router.post(
  '/links',
  requireAuth,
  requireTenantAccess('files.share'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = createLinkSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid share link configuration.',
          details: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const { fileId, folderId, permission, password, expiresAt, maxDownloads } = parsed.data;

      // Enforce workspace maxShareLinks quota
      const [sub] = await db
        .select({ maxShareLinks: subscriptions.maxShareLinks })
        .from(subscriptions)
        .where(eq(subscriptions.tenantId, tenantId))
        .limit(1);
      const [activeCount] = await db
        .select({ total: count(sharedLinks.id) })
        .from(sharedLinks)
        .where(and(eq(sharedLinks.tenantId, tenantId), eq(sharedLinks.isRevoked, false)));

      const maxShareLinks = Number(sub?.maxShareLinks ?? 10);
      if (Number(activeCount?.total ?? 0) >= maxShareLinks) {
        res.status(409).json({
          error: `Active share link quota reached (${maxShareLinks}). Revoke an existing link or upgrade your plan.`,
        });
        return;
      }

      if (fileId) {
        const [f] = await db
          .select({ id: files.id })
          .from(files)
          .where(and(eq(files.id, fileId), eq(files.tenantId, tenantId), isNull(files.deletedAt)))
          .limit(1);
        if (!f) {
          res.status(404).json({ error: 'File not found.' });
          return;
        }
      }
      if (folderId) {
        const [dir] = await db
          .select({ id: folders.id })
          .from(folders)
          .where(
            and(eq(folders.id, folderId), eq(folders.tenantId, tenantId), isNull(folders.deletedAt)),
          )
          .limit(1);
        if (!dir) {
          res.status(404).json({ error: 'Folder not found.' });
          return;
        }
      }

      const token = crypto.randomBytes(24).toString('base64url');
      const passwordHash =
        password && password.length >= 4 ? hashPassword(password) : null;

      const [created] = await db
        .insert(sharedLinks)
        .values({
          tenantId,
          fileId: fileId ?? null,
          folderId: folderId ?? null,
          createdByUserId: req.authUser!.id,
          token,
          permission,
          passwordHash,
          expiresAt: expiresAt ? new Date(expiresAt) : null,
          maxDownloads: maxDownloads ?? null,
          downloadCount: 0,
          isRevoked: false,
        })
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'sharing.link_created',
        resourceType: 'shared_link',
        resourceId: created.id,
        metadata: {
          fileId: created.fileId,
          folderId: created.folderId,
          permission: created.permission,
          hasPassword: Boolean(passwordHash),
          expiresAt: created.expiresAt,
          maxDownloads: created.maxDownloads,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({
        link: {
          id: created.id,
          token: created.token,
          sharePath: `/share/${created.token}`,
          fileId: created.fileId,
          folderId: created.folderId,
          permission: created.permission,
          hasPassword: Boolean(passwordHash),
          expiresAt: created.expiresAt,
          maxDownloads: created.maxDownloads,
          downloadCount: created.downloadCount,
          isRevoked: created.isRevoked,
          createdAt: created.createdAt,
        },
      });
    } catch (error) {
      console.error('Create share link failed:', error);
      res.status(500).json({ error: 'Failed to create share link.' });
    }
  },
);

// PATCH /api/v1/sharing/links/:linkId
router.patch(
  '/links/:linkId',
  requireAuth,
  requireTenantAccess('files.share'),
  async (req: AuthRequest, res: Response) => {
    try {
      const linkId = req.params['linkId'];
      if (!linkId || !UUID_REGEX.test(linkId)) {
        res.status(400).json({ error: 'Invalid link ID.' });
        return;
      }

      const parsed = updateLinkSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid share link update payload.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [existing] = await db
        .select()
        .from(sharedLinks)
        .where(and(eq(sharedLinks.id, linkId), eq(sharedLinks.tenantId, tenantId)))
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Share link not found.' });
        return;
      }

      const [updated] = await db
        .update(sharedLinks)
        .set({
          permission: parsed.data.permission ?? existing.permission,
          isRevoked: parsed.data.isRevoked ?? existing.isRevoked,
          expiresAt:
            parsed.data.expiresAt !== undefined
              ? parsed.data.expiresAt
                ? new Date(parsed.data.expiresAt)
                : null
              : existing.expiresAt,
          maxDownloads:
            parsed.data.maxDownloads !== undefined
              ? parsed.data.maxDownloads
              : existing.maxDownloads,
          updatedAt: new Date(),
        })
        .where(eq(sharedLinks.id, existing.id))
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: updated.isRevoked ? 'sharing.link_revoked' : 'sharing.link_updated',
        resourceType: 'shared_link',
        resourceId: updated.id,
        metadata: { isRevoked: updated.isRevoked, permission: updated.permission },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({
        link: {
          id: updated.id,
          token: updated.token,
          permission: updated.permission,
          hasPassword: Boolean(updated.passwordHash),
          expiresAt: updated.expiresAt,
          maxDownloads: updated.maxDownloads,
          downloadCount: updated.downloadCount,
          isRevoked: updated.isRevoked,
        },
      });
    } catch (error) {
      console.error('Update share link failed:', error);
      res.status(500).json({ error: 'Failed to update share link.' });
    }
  },
);

// DELETE /api/v1/sharing/links/:linkId
router.delete(
  '/links/:linkId',
  requireAuth,
  requireTenantAccess('files.share'),
  async (req: AuthRequest, res: Response) => {
    try {
      const linkId = req.params['linkId'];
      if (!linkId || !UUID_REGEX.test(linkId)) {
        res.status(400).json({ error: 'Invalid link ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [revoked] = await db
        .update(sharedLinks)
        .set({ isRevoked: true, updatedAt: new Date() })
        .where(and(eq(sharedLinks.id, linkId), eq(sharedLinks.tenantId, tenantId)))
        .returning({ id: sharedLinks.id });

      if (!revoked) {
        res.status(404).json({ error: 'Share link not found.' });
        return;
      }

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'sharing.link_revoked',
        resourceType: 'shared_link',
        resourceId: revoked.id,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ success: true, linkId: revoked.id });
    } catch (error) {
      console.error('Revoke share link failed:', error);
      res.status(500).json({ error: 'Failed to revoke share link.' });
    }
  },
);

// ============================================================================
// PUBLIC SHARE ENDPOINTS (UNAUTHENTICATED, STRICT VALIDATION)
// ============================================================================

async function loadActivePublicLink(
  token: string,
): Promise<
  | { errorStatus: number; error: string }
  | { link: typeof sharedLinks.$inferSelect }
> {
  const [link] = await db
    .select()
    .from(sharedLinks)
    .where(eq(sharedLinks.token, token))
    .limit(1);

  if (!link) return { errorStatus: 404, error: 'Share link not found.' };
  if (link.isRevoked) return { errorStatus: 410, error: 'This share link has been revoked.' };
  if (link.expiresAt && link.expiresAt.getTime() < Date.now()) {
    return { errorStatus: 410, error: 'This share link has expired.' };
  }
  if (link.maxDownloads != null && link.downloadCount >= link.maxDownloads) {
    return { errorStatus: 410, error: 'This share link has reached its download limit.' };
  }
  return { link };
}

// GET /api/v1/sharing/public/:token
router.get('/public/:token', publicRateLimiter, async (req: Request, res: Response) => {
  try {
    const token = req.params['token']?.trim();
    if (!token || token.length < 16) {
      res.status(404).json({ error: 'Share link not found.' });
      return;
    }

    const result = await loadActivePublicLink(token);
    if ('error' in result) {
      res.status(result.errorStatus).json({ error: result.error });
      return;
    }

    const { link } = result;
    const requiresPassword = Boolean(link.passwordHash);
    const unlockHeader =
      typeof req.headers['x-share-token'] === 'string'
        ? req.headers['x-share-token']
        : typeof req.query['unlockToken'] === 'string'
          ? req.query['unlockToken']
          : undefined;
    const unlocked = !requiresPassword || verifyShareUnlockToken(unlockHeader, link.id);

    let fileInfo: {
      id: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
      storageProvider: string;
      updatedAt: Date;
    } | null = null;
    let folderInfo: {
      id: string;
      name: string;
      files: { id: string; name: string; mimeType: string; sizeBytes: number }[];
    } | null = null;

    if (unlocked) {
      if (link.fileId) {
        const [f] = await db
          .select({
            id: files.id,
            name: files.name,
            mimeType: files.mimeType,
            sizeBytes: files.sizeBytes,
            storageProvider: files.storageProvider,
            updatedAt: files.updatedAt,
          })
          .from(files)
          .where(
            and(eq(files.id, link.fileId), eq(files.tenantId, link.tenantId), isNull(files.deletedAt)),
          )
          .limit(1);
        if (!f) {
          res.status(404).json({ error: 'Shared file is no longer available.' });
          return;
        }
        fileInfo = { ...f, sizeBytes: Number(f.sizeBytes) };
      } else if (link.folderId) {
        const [dir] = await db
          .select({ id: folders.id, name: folders.name })
          .from(folders)
          .where(
            and(
              eq(folders.id, link.folderId),
              eq(folders.tenantId, link.tenantId),
              isNull(folders.deletedAt),
            ),
          )
          .limit(1);
        if (!dir) {
          res.status(404).json({ error: 'Shared folder is no longer available.' });
          return;
        }
        const childFiles = await db
          .select({
            id: files.id,
            name: files.name,
            mimeType: files.mimeType,
            sizeBytes: files.sizeBytes,
          })
          .from(files)
          .where(
            and(
              eq(files.tenantId, link.tenantId),
              eq(files.folderId, dir.id),
              isNull(files.deletedAt),
            ),
          )
          .limit(100);
        folderInfo = {
          id: dir.id,
          name: dir.name,
          files: childFiles.map((cf) => ({ ...cf, sizeBytes: Number(cf.sizeBytes) })),
        };
      }
    }

    res.json({
      share: {
        token: link.token,
        permission: link.permission,
        requiresPassword,
        unlocked,
        expiresAt: link.expiresAt,
        maxDownloads: link.maxDownloads,
        downloadCount: link.downloadCount,
        targetType: link.fileId ? 'file' : 'folder',
        file: fileInfo,
        folder: folderInfo,
      },
    });
  } catch (error) {
    console.error('Public share lookup failed:', error);
    res.status(500).json({ error: 'Failed to inspect shared link.' });
  }
});

// POST /api/v1/sharing/public/:token/unlock
router.post('/public/:token/unlock', unlockRateLimiter, async (req: Request, res: Response) => {
  try {
    const token = req.params['token']?.trim();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!token || !password) {
      res.status(400).json({ error: 'Share password is required.' });
      return;
    }

    const result = await loadActivePublicLink(token);
    if ('error' in result) {
      res.status(result.errorStatus).json({ error: result.error });
      return;
    }

    const { link } = result;
    if (!link.passwordHash) {
      res.json({ unlockToken: signShareUnlockToken(link.id), expiresInSeconds: 900 });
      return;
    }

    const valid = verifyPassword(password, link.passwordHash);
    if (!valid) {
      res.status(401).json({ error: 'Incorrect share password.' });
      return;
    }

    res.json({ unlockToken: signShareUnlockToken(link.id), expiresInSeconds: 900 });
  } catch (error) {
    console.error('Unlock public share failed:', error);
    res.status(500).json({ error: 'Failed to verify share password.' });
  }
});

async function handlePublicShareStream(req: Request, res: Response, isHead: boolean): Promise<void> {
  try {
    const token = req.params['token']?.trim();
    if (!token || token.length < 16) {
      res.status(404).json({ error: 'Share link not found.' });
      return;
    }

    const result = await loadActivePublicLink(token);
    if ('error' in result) {
      res.status(result.errorStatus).json({ error: result.error });
      return;
    }

    const { link } = result;
    const inline = req.query['inline'] === '1';

    if (link.permission === 'view' && !inline) {
      res.status(403).json({ error: 'This link allows view-only previews; downloading is disabled.' });
      return;
    }

    if (link.passwordHash) {
      const unlockHeader =
        typeof req.headers['x-share-token'] === 'string'
          ? req.headers['x-share-token']
          : typeof req.query['unlockToken'] === 'string'
            ? req.query['unlockToken']
            : undefined;
      if (!verifyShareUnlockToken(unlockHeader, link.id)) {
        res.status(401).json({ error: 'Password unlock required.' });
        return;
      }
    }

    const requestedFileId =
      typeof req.query['fileId'] === 'string' && UUID_REGEX.test(req.query['fileId'])
        ? req.query['fileId']
        : null;

    let targetFile;
    if (link.fileId) {
      const [f] = await db
        .select()
        .from(files)
        .where(
          and(eq(files.id, link.fileId), eq(files.tenantId, link.tenantId), isNull(files.deletedAt)),
        )
        .limit(1);
      targetFile = f;
    } else if (link.folderId && requestedFileId) {
      const [f] = await db
        .select()
        .from(files)
        .where(
          and(
            eq(files.id, requestedFileId),
            eq(files.folderId, link.folderId),
            eq(files.tenantId, link.tenantId),
            isNull(files.deletedAt),
          ),
        )
        .limit(1);
      targetFile = f;
    }

    if (!targetFile) {
      res.status(404).json({ error: 'Shared file not found.' });
      return;
    }

    const totalKnownBytes = Number(targetFile.sizeBytes);
    const isSafeInline = inline && SAFE_INLINE_MIMES.has(targetFile.mimeType.toLowerCase());
    const contentDisposition = `${isSafeInline ? 'inline' : 'attachment'}; ${encodeShareDispositionFilename(targetFile.name)}`;

    if (isHead) {
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', isSafeInline ? targetFile.mimeType : 'application/octet-stream');
      res.setHeader('Content-Disposition', contentDisposition);
      if (totalKnownBytes > 0) {
        res.setHeader('Content-Length', String(totalKnownBytes));
      }
      res.status(200).end();
      return;
    }

    let rangeStart: number | undefined;
    let rangeEnd: number | undefined;
    const rangeHeader = typeof req.headers['range'] === 'string' ? req.headers['range'] : '';

    if (rangeHeader && rangeHeader.startsWith('bytes=') && totalKnownBytes > 0) {
      const [rawStart, rawEnd] = rangeHeader.slice(6).split('-');
      let parsedStart: number;
      let parsedEnd: number;

      if (!rawStart && rawEnd) {
        const suffix = Number.parseInt(rawEnd, 10);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          res.setHeader('Content-Range', `bytes */${totalKnownBytes}`);
          res.status(416).json({ error: 'Requested byte range is not satisfiable.' });
          return;
        }
        parsedStart = Math.max(0, totalKnownBytes - Math.min(suffix, MAX_SHARE_RESPONSE_BYTES));
        parsedEnd = totalKnownBytes - 1;
      } else {
        parsedStart = rawStart ? Number.parseInt(rawStart, 10) : 0;
        const requestedEnd = rawEnd
          ? Number.parseInt(rawEnd, 10)
          : parsedStart + DEFAULT_SHARE_RANGE_BYTES - 1;
        parsedEnd = Math.min(
          requestedEnd,
          parsedStart + MAX_SHARE_RESPONSE_BYTES - 1,
          totalKnownBytes - 1,
        );
      }

      if (
        !Number.isFinite(parsedStart) ||
        !Number.isFinite(parsedEnd) ||
        parsedStart < 0 ||
        parsedStart >= totalKnownBytes ||
        parsedEnd < parsedStart
      ) {
        res.setHeader('Content-Range', `bytes */${totalKnownBytes}`);
        res.status(416).json({ error: 'Requested byte range is not satisfiable.' });
        return;
      }
      rangeStart = parsedStart;
      rangeEnd = Math.min(parsedEnd, totalKnownBytes - 1);
    } else if (isSafeInline && totalKnownBytes > MAX_SHARE_RESPONSE_BYTES) {
      rangeStart = 0;
      rangeEnd = DEFAULT_SHARE_RANGE_BYTES - 1;
    }

    const adapter = getStorageAdapter(targetFile.storageProvider);
    const readHandle = await adapter.getReadStream({
      tenantId: link.tenantId,
      fileId: targetFile.id,
      storageKey: targetFile.telegramFileId || `${link.tenantId}/${targetFile.id}.bin`,
      telegramConnectionId: targetFile.telegramConnectionId,
      telegramChatId: targetFile.telegramChatId,
      telegramMessageId: targetFile.telegramMessageId,
      start: rangeStart,
      end: rangeEnd,
    });

    // Count chunked downloads once (when starting at byte 0 or non-ranged)
    if (!inline && (rangeStart === undefined || rangeStart === 0)) {
      await db
        .update(sharedLinks)
        .set({
          downloadCount: sql`${sharedLinks.downloadCount} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(sharedLinks.id, link.id));
    }

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', isSafeInline ? targetFile.mimeType : 'application/octet-stream');
    res.setHeader('Content-Disposition', contentDisposition);
    if (readHandle.sizeBytes > 0) {
      res.setHeader('Content-Length', String(readHandle.sizeBytes));
    }

    if (readHandle.isPartial && rangeStart !== undefined && rangeEnd !== undefined) {
      const total = readHandle.totalSizeBytes ?? totalKnownBytes;
      res.setHeader('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${total}`);
      res.status(206);
    }

    const onClientClose = () => {
      if (!readHandle.stream.destroyed) {
        readHandle.stream.destroy();
      }
    };
    res.on('close', onClientClose);

    readHandle.stream.on('error', (err) => {
      res.off('close', onClientClose);
      console.error('Public share stream error:', err);
      if (!res.headersSent) {
        res.status(502).json({ error: 'Failed to stream shared file.' });
      } else {
        res.destroy();
      }
    });

    readHandle.stream.on('end', () => {
      res.off('close', onClientClose);
    });

    readHandle.stream.pipe(res);
  } catch (error) {
    console.error('Public share download failed:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to download shared file.' });
    }
  }
}

// HEAD /api/v1/sharing/public/:token/download
router.head('/public/:token/download', publicRateLimiter, (req: Request, res: Response) => {
  void handlePublicShareStream(req, res, true);
});

// GET /api/v1/sharing/public/:token/download
router.get('/public/:token/download', publicRateLimiter, (req: Request, res: Response) => {
  void handlePublicShareStream(req, res, false);
});

export default router;
