import crypto from 'node:crypto';
import Busboy from 'busboy';
import { Router, type Response } from 'express';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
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
import { FileSizeLimitError } from '../../storage/LocalStagingAdapter.ts';
import { resolveTenantStorageTarget } from '../../storage/storageManager.ts';
import { backgroundJobService } from '../../workers/jobQueue.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeUploadedFilename(raw: string): string {
  const base = raw.split(/[/\\]/).pop() || 'untitled';
  return base.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').trim().slice(0, 200) || 'untitled';
}

// POST /api/v1/uploads?folderId=<uuid> (Streaming multipart upload via busboy)
router.post(
  '/',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.includes('multipart/form-data')) {
      res.status(400).json({ error: 'Uploads must use multipart/form-data.' });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;
    const userId = req.authUser!.id;
    const rawFolderId =
      typeof req.query['folderId'] === 'string' ? req.query['folderId'] : '';
    const folderId = rawFolderId && UUID_REGEX.test(rawFolderId) ? rawFolderId : null;

    try {
      if (folderId) {
        const [folderRow] = await db
          .select({ id: folders.id })
          .from(folders)
          .where(
            and(
              eq(folders.id, folderId),
              eq(folders.tenantId, tenantId),
              isNull(folders.deletedAt),
            ),
          )
          .limit(1);
        if (!folderRow) {
          res.status(404).json({ error: 'Target folder not found in this workspace.' });
          return;
        }
      }

      const [sub] = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.tenantId, tenantId))
        .limit(1);
      const [tenantRow] = await db
        .select({ storageQuotaBytes: tenants.storageQuotaBytes })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      const [usageRow] = await db
        .select({ used: sql<number>`coalesce(sum(${files.sizeBytes}), 0)::bigint` })
        .from(files)
        .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt)));

      const quotaBytes = Number(
        sub?.storageQuotaBytes ?? tenantRow?.storageQuotaBytes ?? 5368709120,
      );
      const maxSingleFileBytes = Number(sub?.maxFileSizeBytes ?? 524288000);
      let remainingQuotaBytes = Math.max(0, quotaBytes - Number(usageRow?.used ?? 0));

      if (remainingQuotaBytes <= 0) {
        res.status(413).json({ error: 'Workspace storage quota has been reached.' });
        return;
      }

      const storageTarget = await resolveTenantStorageTarget(tenantId);
      const adapter = storageTarget.adapter;
      const uploadedFiles: Record<string, unknown>[] = [];
      const failedFiles: { name: string; error: string }[] = [];
      const workPromises: Promise<void>[] = [];

      const busboy = Busboy({
        headers: req.headers,
        limits: { files: 20 },
      });

      busboy.on('file', (_fieldName, fileStream, info) => {
        const cleanName = sanitizeUploadedFilename(info.filename || 'untitled');
        const mimeType = (info.mimeType || 'application/octet-stream').slice(0, 120);
        const fileId = crypto.randomUUID();
        const allowedBytes = Math.min(maxSingleFileBytes, remainingQuotaBytes);

        const task = (async () => {
          const [createdFile] = await db
            .insert(files)
            .values({
              id: fileId,
              tenantId,
              folderId,
              ownerUserId: userId,
              name: cleanName,
              originalName: cleanName,
              mimeType,
              sizeBytes: 0,
              storageProvider: adapter.providerName,
              telegramConnectionId: storageTarget.telegramConnectionId ?? null,
              telegramDestinationId: storageTarget.telegramDestinationId ?? null,
              telegramChatId: storageTarget.telegramChatId ?? null,
              uploadStatus: 'uploading',
              currentVersion: 1,
            })
            .returning();

          const job = await backgroundJobService.createUploadJob({
            tenantId,
            fileId: createdFile.id,
            userId,
            totalBytes: 0,
            telegramConnectionId: storageTarget.telegramConnectionId ?? null,
          });

          try {
            const stored = await adapter.putStream({
              tenantId,
              fileId: createdFile.id,
              stream: fileStream,
              maxBytes: allowedBytes,
              fileName: cleanName,
              mimeType,
              telegramConnectionId: storageTarget.telegramConnectionId ?? null,
              telegramDestinationId: storageTarget.telegramDestinationId ?? null,
              telegramChatId: storageTarget.telegramChatId ?? null,
            });

            remainingQuotaBytes = Math.max(0, remainingQuotaBytes - stored.sizeBytes);

            // Check duplicate content in same tenant via SHA-256
            const [duplicate] = await db
              .select({ id: files.id, name: files.name })
              .from(files)
              .where(
                and(
                  eq(files.tenantId, tenantId),
                  eq(files.sha256Checksum, stored.sha256Checksum),
                  ne(files.id, createdFile.id),
                  isNull(files.deletedAt),
                ),
              )
              .limit(1);

            const [finalFile] = await db
              .update(files)
              .set({
                sizeBytes: stored.sizeBytes,
                sha256Checksum: stored.sha256Checksum,
                storageProvider: stored.provider,
                telegramConnectionId: stored.telegramConnectionId ?? storageTarget.telegramConnectionId ?? null,
                telegramDestinationId: stored.telegramDestinationId ?? storageTarget.telegramDestinationId ?? null,
                telegramChatId: stored.telegramChatId ?? storageTarget.telegramChatId ?? null,
                telegramMessageId: stored.telegramMessageId ?? null,
                telegramFileId: stored.telegramFileId ?? stored.storageKey,
                uploadStatus: 'completed',
                updatedAt: new Date(),
              })
              .where(eq(files.id, createdFile.id))
              .returning();

            if (stored.parts && stored.parts.length > 0) {
              await db.insert(fileParts).values(
                stored.parts.map((p) => ({
                  tenantId,
                  fileId: createdFile.id,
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
              fileId: createdFile.id,
              versionNumber: 1,
              sizeBytes: stored.sizeBytes,
              sha256Checksum: stored.sha256Checksum,
              telegramMessageId: stored.telegramMessageId ?? null,
              telegramFileId: stored.telegramFileId ?? stored.storageKey,
              uploadedByUserId: userId,
              changeNote:
                stored.provider === 'telegram'
                  ? `Initial Telegram upload (${stored.parts?.length ?? 1} part${(stored.parts?.length ?? 1) === 1 ? '' : 's'})`
                  : 'Initial upload',
            });

            await backgroundJobService.completeUploadJob(job.id, stored.sizeBytes);

            const meta = extractRequestMeta(req);
            await recordAuditLog({
              tenantId,
              actorUserId: userId,
              action: 'file.uploaded',
              resourceType: 'file',
              resourceId: finalFile.id,
              metadata: {
                name: finalFile.name,
                sizeBytes: stored.sizeBytes,
                provider: stored.provider,
                duplicateDetected: Boolean(duplicate),
              },
              ipAddress: meta.ipAddress,
              userAgent: meta.userAgent,
            });

            uploadedFiles.push({
              ...finalFile,
              sizeBytes: Number(finalFile.sizeBytes),
              jobId: job.id,
              duplicateOf: duplicate ?? null,
            });
          } catch (err) {
            fileStream.resume();
            const message =
              err instanceof FileSizeLimitError
                ? err.message
                : err instanceof Error
                  ? err.message
                  : 'Upload stream failed.';

            await db
              .update(files)
              .set({ uploadStatus: 'failed', updatedAt: new Date() })
              .where(eq(files.id, createdFile.id))
              .catch(() => undefined);

            await backgroundJobService.failUploadJob(job.id, message).catch(() => undefined);
            failedFiles.push({ name: cleanName, error: message });
          }
        })();

        workPromises.push(task);
      });

      await new Promise<void>((resolve, reject) => {
        busboy.on('close', () => resolve());
        busboy.on('error', (err) => reject(err));
        req.pipe(busboy);
      });

      await Promise.all(workPromises);

      if (uploadedFiles.length === 0 && failedFiles.length === 0) {
        res.status(400).json({ error: 'No files were attached to the upload request.' });
        return;
      }

      const statusCode =
        uploadedFiles.length > 0 ? 201 : failedFiles[0]?.error.includes('size') ? 413 : 400;

      res.status(statusCode).json({
        uploaded: uploadedFiles,
        failed: failedFiles,
      });
    } catch (error) {
      console.error('Upload handler failed:', error);
      res.status(500).json({ error: 'Upload processing failed.' });
    }
  },
);

// GET /api/v1/uploads/jobs
router.get(
  '/jobs',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const jobs = await backgroundJobService.listTenantJobs(req.tenantContext!.tenantId);
      res.json(jobs);
    } catch (error) {
      console.error('List transfer jobs failed:', error);
      res.status(500).json({ error: 'Failed to load transfer queue jobs.' });
    }
  },
);

// POST /api/v1/uploads/jobs/:jobId/retry
router.post(
  '/jobs/:jobId/retry',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    try {
      const jobId = req.params['jobId'];
      if (!jobId || !UUID_REGEX.test(jobId)) {
        res.status(400).json({ error: 'Invalid job ID.' });
        return;
      }

      const result = await backgroundJobService.retryFailedUploadJob(
        req.tenantContext!.tenantId,
        jobId,
      );
      if (!result) {
        res.status(404).json({ error: 'Upload job not found.' });
        return;
      }
      res.json(result);
    } catch (error) {
      console.error('Retry upload job failed:', error);
      res.status(500).json({ error: 'Failed to retry upload job.' });
    }
  },
);

// POST /api/v1/uploads/reconcile
router.post(
  '/reconcile',
  requireAuth,
  requireTenantAccess('workspace.settings'),
  async (req: AuthRequest, res: Response) => {
    try {
      const report = await backgroundJobService.reconcileTenantStorage(
        req.tenantContext!.tenantId,
      );
      res.json({ reconciliation: report });
    } catch (error) {
      console.error('Reconcile storage failed:', error);
      res.status(500).json({ error: 'Failed to reconcile workspace storage.' });
    }
  },
);

export default router;
