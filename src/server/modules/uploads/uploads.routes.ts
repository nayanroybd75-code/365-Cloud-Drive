import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import Busboy from 'busboy';
import express, { Router, type Response } from 'express';
import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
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
import { getStorageAdapter, resolveTenantStorageTarget } from '../../storage/storageManager.ts';
import { TelegramMTProtoAdapter } from '../../storage/TelegramMTProtoAdapter.ts';
import { backgroundJobService } from '../../workers/jobQueue.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHUNK_TEMP_ROOT = path.resolve(process.cwd(), '.storage_staging', '_chunked_uploads');
const DEFAULT_CHUNK_SIZE_BYTES = 8 * 1024 * 1024; // 8 MiB (safely under Cloud Run's 32 MiB HTTP/1.1 limit)
const MAX_CHUNK_SIZE_BYTES = 10 * 1024 * 1024;
const MAX_CHUNKS_PER_FILE = 300;

function sanitizeUploadedFilename(raw: string): string {
  const base = raw.split(/[/\\]/).pop() || 'untitled';
  return base.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').trim().slice(0, 200) || 'untitled';
}

function resolveConfinedChunkDir(tenantId: string, uploadId: string): string {
  if (!UUID_REGEX.test(tenantId) || !UUID_REGEX.test(uploadId)) {
    throw new Error('Invalid chunk upload session identifier.');
  }
  const dir = path.resolve(CHUNK_TEMP_ROOT, tenantId, uploadId);
  if (!dir.startsWith(CHUNK_TEMP_ROOT + path.sep)) {
    throw new Error('Blocked unsafe chunk directory path.');
  }
  return dir;
}

function resolveConfinedChunkFile(tenantId: string, uploadId: string, partIndex: number): string {
  if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= MAX_CHUNKS_PER_FILE) {
    throw new Error('Invalid chunk index.');
  }
  const dir = resolveConfinedChunkDir(tenantId, uploadId);
  const filePath = path.resolve(dir, `part_${partIndex}.bin`);
  if (!filePath.startsWith(dir + path.sep)) {
    throw new Error('Blocked unsafe chunk file path.');
  }
  return filePath;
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

// POST /api/v1/uploads/chunked/init — Start a Cloud Run-safe multi-chunk upload session
router.post(
  '/chunked/init',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    const tenantId = req.tenantContext!.tenantId;
    const userId = req.authUser!.id;
    const body = (req.body ?? {}) as {
      fileName?: unknown;
      mimeType?: unknown;
      totalSize?: unknown;
      totalChunks?: unknown;
      folderId?: unknown;
    };

    const cleanName = sanitizeUploadedFilename(
      typeof body.fileName === 'string' ? body.fileName : 'untitled',
    );
    const mimeType = (
      typeof body.mimeType === 'string' && body.mimeType.trim()
        ? body.mimeType.trim()
        : 'application/octet-stream'
    ).slice(0, 120);
    const totalSize = Number(body.totalSize);
    const totalChunks = Number(body.totalChunks);
    const rawFolderId = typeof body.folderId === 'string' ? body.folderId.trim() : '';
    const folderId = rawFolderId && UUID_REGEX.test(rawFolderId) ? rawFolderId : null;

    if (!Number.isFinite(totalSize) || totalSize < 0) {
      res.status(400).json({ error: 'Invalid total file size.' });
      return;
    }
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS_PER_FILE) {
      res.status(400).json({ error: 'Invalid chunk count for file upload.' });
      return;
    }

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
      const remainingQuotaBytes = Math.max(0, quotaBytes - Number(usageRow?.used ?? 0));

      if (totalSize > maxSingleFileBytes) {
        res.status(413).json({
          error: `File exceeds the maximum allowed single-file limit (${Math.round(maxSingleFileBytes / (1024 * 1024))} MB).`,
        });
        return;
      }
      if (totalSize > remainingQuotaBytes) {
        res.status(413).json({ error: 'Workspace storage quota has been reached.' });
        return;
      }

      const storageTarget = await resolveTenantStorageTarget(tenantId);
      const fileId = crypto.randomUUID();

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
          storageProvider: storageTarget.adapter.providerName,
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
        totalBytes: totalSize,
        telegramConnectionId: storageTarget.telegramConnectionId ?? null,
      });

      res.status(201).json({
        uploadId: createdFile.id,
        jobId: job.id,
        provider: storageTarget.adapter.providerName,
        chunkSizeBytes: DEFAULT_CHUNK_SIZE_BYTES,
      });
    } catch (error) {
      console.error('Chunked upload init failed:', error);
      res.status(500).json({ error: 'Unable to initialize file upload.' });
    }
  },
);

// POST /api/v1/uploads/chunked/:uploadId/chunk?index=<n>&total=<N>
router.post(
  '/chunked/:uploadId/chunk',
  requireAuth,
  requireTenantAccess('files.upload'),
  express.raw({ type: 'application/octet-stream', limit: '10mb' }),
  async (req: AuthRequest, res: Response) => {
    const tenantId = req.tenantContext!.tenantId;
    const uploadId = req.params['uploadId'];
    const partIndex = Number(req.query['index']);
    const totalChunks = Number(req.query['total']);

    if (!uploadId || !UUID_REGEX.test(uploadId)) {
      res.status(400).json({ error: 'Invalid upload session ID.' });
      return;
    }
    if (
      !Number.isInteger(partIndex) ||
      !Number.isInteger(totalChunks) ||
      totalChunks < 1 ||
      totalChunks > MAX_CHUNKS_PER_FILE ||
      partIndex < 0 ||
      partIndex >= totalChunks
    ) {
      res.status(400).json({ error: 'Invalid chunk index or total chunk count.' });
      return;
    }

    const chunkBuffer = Buffer.isBuffer(req.body) ? req.body : null;
    if (!chunkBuffer || chunkBuffer.length > MAX_CHUNK_SIZE_BYTES) {
      res.status(400).json({ error: 'Chunk payload is missing or exceeds 10 MB limit.' });
      return;
    }

    try {
      const [fileRow] = await db
        .select()
        .from(files)
        .where(
          and(
            eq(files.id, uploadId),
            eq(files.tenantId, tenantId),
            eq(files.uploadStatus, 'uploading'),
            isNull(files.deletedAt),
          ),
        )
        .limit(1);

      if (!fileRow) {
        res.status(404).json({ error: 'Upload session not found or already closed.' });
        return;
      }

      // Enforce per-file and workspace quota on actual uploaded chunk bytes (prevents init totalSize spoofing)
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
      const allowedBytes = Math.min(
        maxSingleFileBytes,
        Math.max(0, quotaBytes - Number(usageRow?.used ?? 0)),
      );

      if (fileRow.storageProvider === 'telegram') {
        if (!fileRow.telegramConnectionId || !fileRow.telegramChatId) {
          res.status(409).json({
            error: 'Telegram storage connection is missing for this upload session.',
          });
          return;
        }

        // Idempotency guard for retries
        const [existingPart] = await db
          .select({ id: fileParts.id, sizeBytes: fileParts.sizeBytes })
          .from(fileParts)
          .where(
            and(
              eq(fileParts.tenantId, tenantId),
              eq(fileParts.fileId, uploadId),
              eq(fileParts.partIndex, partIndex),
            ),
          )
          .limit(1);

        if (existingPart) {
          res.json({
            ok: true,
            partIndex,
            sizeBytes: Number(existingPart.sizeBytes),
            skipped: true,
          });
          return;
        }

        const [partsSumRow] = await db
          .select({ used: sql<number>`coalesce(sum(${fileParts.sizeBytes}), 0)::bigint` })
          .from(fileParts)
          .where(and(eq(fileParts.tenantId, tenantId), eq(fileParts.fileId, uploadId)));
        if (Number(partsSumRow?.used ?? 0) + chunkBuffer.length > allowedBytes) {
          res.status(413).json({
            error: 'Uploaded file exceeds workspace storage quota or single-file size limit.',
          });
          return;
        }

        const adapter = getStorageAdapter('telegram');
        if (!(adapter instanceof TelegramMTProtoAdapter)) {
          res.status(500).json({ error: 'Telegram storage adapter unavailable.' });
          return;
        }

        const storedPart = await adapter.uploadSingleChunkPart({
          tenantId,
          fileId: uploadId,
          partIndex,
          totalParts: totalChunks,
          fileName: fileRow.name,
          buffer: chunkBuffer,
          telegramConnectionId: fileRow.telegramConnectionId,
          telegramChatId: fileRow.telegramChatId,
        });

        await db.insert(fileParts).values({
          tenantId,
          fileId: uploadId,
          partIndex: storedPart.partIndex,
          sizeBytes: storedPart.sizeBytes,
          sha256Checksum: storedPart.sha256Checksum,
          telegramMessageId: storedPart.telegramMessageId,
          telegramFileId: storedPart.telegramFileId,
          status: 'uploaded',
        });

        res.json({
          ok: true,
          partIndex: storedPart.partIndex,
          sizeBytes: storedPart.sizeBytes,
        });
        return;
      }

      // Local staging chunk write (path-confined + quota-checked)
      const chunkDir = resolveConfinedChunkDir(tenantId, uploadId);
      await fsp.mkdir(chunkDir, { recursive: true });
      const existingChunkFiles = await fsp.readdir(chunkDir).catch(() => [] as string[]);
      let stagedBytes = 0;
      for (const name of existingChunkFiles) {
        if (name === `part_${partIndex}.bin`) continue;
        const st = await fsp.stat(path.resolve(chunkDir, name)).catch(() => null);
        if (st) stagedBytes += st.size;
      }
      if (stagedBytes + chunkBuffer.length > allowedBytes) {
        res.status(413).json({
          error: 'Uploaded file exceeds workspace storage quota or single-file size limit.',
        });
        return;
      }

      const chunkPath = resolveConfinedChunkFile(tenantId, uploadId, partIndex);
      await fsp.writeFile(chunkPath, chunkBuffer);

      res.json({
        ok: true,
        partIndex,
        sizeBytes: chunkBuffer.length,
      });
    } catch (error) {
      console.error('Chunk upload failed:', error);
      const message =
        error instanceof Error && error.message ? error.message : 'Failed to store upload chunk.';
      res.status(502).json({ error: message });
    }
  },
);

// POST /api/v1/uploads/chunked/:uploadId/complete — Finalize a chunked upload session
router.post(
  '/chunked/:uploadId/complete',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    const tenantId = req.tenantContext!.tenantId;
    const userId = req.authUser!.id;
    const uploadId = req.params['uploadId'];
    const body = (req.body ?? {}) as { totalChunks?: unknown; jobId?: unknown };
    const totalChunks = Number(body.totalChunks);
    const jobId =
      typeof body.jobId === 'string' && UUID_REGEX.test(body.jobId) ? body.jobId : null;

    if (!uploadId || !UUID_REGEX.test(uploadId)) {
      res.status(400).json({ error: 'Invalid upload session ID.' });
      return;
    }
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS_PER_FILE) {
      res.status(400).json({ error: 'Invalid total chunk count.' });
      return;
    }

    try {
      const [fileRow] = await db
        .select()
        .from(files)
        .where(
          and(
            eq(files.id, uploadId),
            eq(files.tenantId, tenantId),
            eq(files.uploadStatus, 'uploading'),
            isNull(files.deletedAt),
          ),
        )
        .limit(1);

      if (!fileRow) {
        res.status(404).json({ error: 'Upload session not found or already finalized.' });
        return;
      }

      let finalSizeBytes = 0;
      let finalSha256 = '';
      let finalTelegramMsgId: string | null = null;
      let finalTelegramFileId: string | null = null;
      let partsCount = totalChunks;

      if (fileRow.storageProvider === 'telegram') {
        const parts = await db
          .select()
          .from(fileParts)
          .where(and(eq(fileParts.tenantId, tenantId), eq(fileParts.fileId, uploadId)))
          .orderBy(asc(fileParts.partIndex));

        if (parts.length !== totalChunks) {
          res.status(400).json({
            error: `Upload incomplete: received ${parts.length} of ${totalChunks} parts.`,
          });
          return;
        }
        for (let i = 0; i < totalChunks; i++) {
          if (parts[i]?.partIndex !== i) {
            res.status(400).json({ error: `Upload part #${i + 1} is missing.` });
            return;
          }
        }

        finalSizeBytes = parts.reduce((sum, p) => sum + Number(p.sizeBytes), 0);
        finalSha256 =
          parts.length === 1 && parts[0].sha256Checksum
            ? parts[0].sha256Checksum
            : crypto
                .createHash('sha256')
                .update(parts.map((p) => p.sha256Checksum || '').join(':'))
                .digest('hex');
        finalTelegramMsgId = parts[0]?.telegramMessageId ?? null;
        finalTelegramFileId = parts[0]?.telegramFileId ?? null;
        partsCount = parts.length;
      } else {
        // Assemble local_staging chunks sequentially into LocalStagingAdapter
        const chunkDir = resolveConfinedChunkDir(tenantId, uploadId);
        const chunkPaths: string[] = [];
        let totalAssembledSize = 0;
        for (let i = 0; i < totalChunks; i++) {
          const p = resolveConfinedChunkFile(tenantId, uploadId, i);
          try {
            const st = await fsp.stat(p);
            totalAssembledSize += st.size;
            chunkPaths.push(p);
          } catch {
            res.status(400).json({ error: `Upload chunk #${i + 1} is missing.` });
            return;
          }
        }

        const adapter = getStorageAdapter('local_staging');
        const combinedStream = Readable.from(
          (async function* () {
            for (const p of chunkPaths) {
              for await (const buf of fs.createReadStream(p)) {
                yield buf;
              }
            }
          })(),
        );

        try {
          const stored = await adapter.putStream({
            tenantId,
            fileId: uploadId,
            stream: combinedStream,
            maxBytes: Math.max(totalAssembledSize + 1024, 1024),
            fileName: fileRow.name,
            mimeType: fileRow.mimeType,
          });
          finalSizeBytes = stored.sizeBytes;
          finalSha256 = stored.sha256Checksum;
          finalTelegramFileId = stored.storageKey;
          partsCount = 1;
        } finally {
          await fsp.rm(chunkDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }

      const [duplicate] = await db
        .select({ id: files.id, name: files.name })
        .from(files)
        .where(
          and(
            eq(files.tenantId, tenantId),
            eq(files.sha256Checksum, finalSha256),
            ne(files.id, uploadId),
            isNull(files.deletedAt),
          ),
        )
        .limit(1);

      const [finalFile] = await db
        .update(files)
        .set({
          sizeBytes: finalSizeBytes,
          sha256Checksum: finalSha256,
          telegramMessageId: finalTelegramMsgId,
          telegramFileId: finalTelegramFileId,
          uploadStatus: 'completed',
          updatedAt: new Date(),
        })
        .where(eq(files.id, uploadId))
        .returning();

      await db.insert(fileVersions).values({
        tenantId,
        fileId: uploadId,
        versionNumber: 1,
        sizeBytes: finalSizeBytes,
        sha256Checksum: finalSha256,
        telegramMessageId: finalTelegramMsgId,
        telegramFileId: finalTelegramFileId,
        uploadedByUserId: userId,
        changeNote:
          fileRow.storageProvider === 'telegram'
            ? `Chunked Telegram upload (${partsCount} part${partsCount === 1 ? '' : 's'})`
            : 'Chunked upload',
      });

      if (jobId) {
        await backgroundJobService.completeUploadJob(jobId, finalSizeBytes).catch(() => undefined);
      }

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: userId,
        action: 'file.uploaded',
        resourceType: 'file',
        resourceId: finalFile.id,
        metadata: {
          name: finalFile.name,
          sizeBytes: finalSizeBytes,
          provider: fileRow.storageProvider,
          chunked: true,
          partsCount,
          duplicateDetected: Boolean(duplicate),
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({
        uploaded: [
          {
            ...finalFile,
            sizeBytes: Number(finalFile.sizeBytes),
            jobId,
            duplicateOf: duplicate ?? null,
          },
        ],
        failed: [],
      });
    } catch (error) {
      console.error('Chunked upload complete failed:', error);
      await db
        .update(files)
        .set({ uploadStatus: 'failed', updatedAt: new Date() })
        .where(and(eq(files.id, uploadId), eq(files.tenantId, tenantId)))
        .catch(() => undefined);
      if (jobId) {
        await backgroundJobService
          .failUploadJob(jobId, error instanceof Error ? error.message : 'Finalize failed')
          .catch(() => undefined);
      }
      res.status(500).json({ error: 'Unable to finalize uploaded file.' });
    }
  },
);

// DELETE /api/v1/uploads/chunked/:uploadId — Abort & clean up failed chunked upload
router.delete(
  '/chunked/:uploadId',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    const tenantId = req.tenantContext!.tenantId;
    const uploadId = req.params['uploadId'];
    if (!uploadId || !UUID_REGEX.test(uploadId)) {
      res.status(400).json({ error: 'Invalid upload session ID.' });
      return;
    }

    try {
      const [fileRow] = await db
        .select()
        .from(files)
        .where(
          and(
            eq(files.id, uploadId),
            eq(files.tenantId, tenantId),
            eq(files.uploadStatus, 'uploading'),
          ),
        )
        .limit(1);

      if (fileRow) {
        await db
          .update(files)
          .set({ uploadStatus: 'failed', deletedAt: new Date(), updatedAt: new Date() })
          .where(eq(files.id, uploadId));

        if (fileRow.storageProvider === 'telegram') {
          const adapter = getStorageAdapter('telegram');
          await adapter
            .deleteObject({
              tenantId,
              fileId: uploadId,
              storageKey: fileRow.telegramFileId || '',
              telegramConnectionId: fileRow.telegramConnectionId,
              telegramChatId: fileRow.telegramChatId,
              telegramMessageId: fileRow.telegramMessageId,
            })
            .catch(() => undefined);
        } else {
          const chunkDir = resolveConfinedChunkDir(tenantId, uploadId);
          await fsp.rm(chunkDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }

      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to clean up aborted upload.' });
    }
  },
);

export default router;
