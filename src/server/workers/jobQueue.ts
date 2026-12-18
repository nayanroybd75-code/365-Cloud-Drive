import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { downloadJobs, files, uploadJobs } from '../../db/schema.ts';
import { getStorageAdapter } from '../storage/storageManager.ts';

/**
 * Transactional PostgreSQL-backed job service for uploads, downloads,
 * integrity verification, failed-job recovery, and storage reconciliation.
 * Designed around an adapter pattern so Redis/BullMQ workers can consume
 * the same job records in multi-node Docker deployments.
 */
export class BackgroundJobService {
  async createUploadJob(params: {
    tenantId: string;
    fileId: string;
    userId: string;
    totalBytes: number;
    telegramConnectionId?: string | null;
  }) {
    const [job] = await db
      .insert(uploadJobs)
      .values({
        tenantId: params.tenantId,
        fileId: params.fileId,
        userId: params.userId,
        telegramConnectionId: params.telegramConnectionId ?? null,
        status: 'processing',
        progressPercent: 0,
        bytesTransferred: 0,
        totalBytes: params.totalBytes,
        attempts: 1,
        maxAttempts: 3,
        startedAt: new Date(),
      })
      .returning();
    return job;
  }

  async completeUploadJob(jobId: string, sizeBytes: number) {
    const [updated] = await db
      .update(uploadJobs)
      .set({
        status: 'completed',
        progressPercent: 100,
        bytesTransferred: sizeBytes,
        totalBytes: sizeBytes,
        errorMessage: null,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(uploadJobs.id, jobId))
      .returning();
    return updated;
  }

  async failUploadJob(jobId: string, errorMessage: string) {
    const [updated] = await db
      .update(uploadJobs)
      .set({
        status: 'failed',
        errorMessage: errorMessage.slice(0, 500),
        updatedAt: new Date(),
      })
      .where(eq(uploadJobs.id, jobId))
      .returning();
    return updated;
  }

  async createDownloadJob(params: {
    tenantId: string;
    fileId: string;
    userId: string;
    totalBytes: number;
  }) {
    const [job] = await db
      .insert(downloadJobs)
      .values({
        tenantId: params.tenantId,
        fileId: params.fileId,
        userId: params.userId,
        status: 'processing',
        progressPercent: 0,
        bytesTransferred: 0,
        totalBytes: params.totalBytes,
        attempts: 1,
        maxAttempts: 3,
        startedAt: new Date(),
      })
      .returning();
    return job;
  }

  async completeDownloadJob(jobId: string, bytesTransferred: number) {
    await db
      .update(downloadJobs)
      .set({
        status: 'completed',
        progressPercent: 100,
        bytesTransferred,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(downloadJobs.id, jobId));
  }

  async failDownloadJob(jobId: string, errorMessage: string) {
    await db
      .update(downloadJobs)
      .set({
        status: 'failed',
        errorMessage: errorMessage.slice(0, 500),
        updatedAt: new Date(),
      })
      .where(eq(downloadJobs.id, jobId));
  }

  async listTenantJobs(tenantId: string, limit = 30) {
    const [uploads, downloads] = await Promise.all([
      db
        .select({
          id: uploadJobs.id,
          fileId: uploadJobs.fileId,
          fileName: files.name,
          status: uploadJobs.status,
          progressPercent: uploadJobs.progressPercent,
          bytesTransferred: uploadJobs.bytesTransferred,
          totalBytes: uploadJobs.totalBytes,
          attempts: uploadJobs.attempts,
          maxAttempts: uploadJobs.maxAttempts,
          errorMessage: uploadJobs.errorMessage,
          startedAt: uploadJobs.startedAt,
          completedAt: uploadJobs.completedAt,
          createdAt: uploadJobs.createdAt,
        })
        .from(uploadJobs)
        .leftJoin(files, eq(uploadJobs.fileId, files.id))
        .where(eq(uploadJobs.tenantId, tenantId))
        .orderBy(desc(uploadJobs.createdAt))
        .limit(limit),
      db
        .select({
          id: downloadJobs.id,
          fileId: downloadJobs.fileId,
          fileName: files.name,
          status: downloadJobs.status,
          progressPercent: downloadJobs.progressPercent,
          bytesTransferred: downloadJobs.bytesTransferred,
          totalBytes: downloadJobs.totalBytes,
          attempts: downloadJobs.attempts,
          maxAttempts: downloadJobs.maxAttempts,
          errorMessage: downloadJobs.errorMessage,
          startedAt: downloadJobs.startedAt,
          completedAt: downloadJobs.completedAt,
          createdAt: downloadJobs.createdAt,
        })
        .from(downloadJobs)
        .leftJoin(files, eq(downloadJobs.fileId, files.id))
        .where(eq(downloadJobs.tenantId, tenantId))
        .orderBy(desc(downloadJobs.createdAt))
        .limit(limit),
    ]);

    return {
      uploads: uploads.map((j) => ({
        ...j,
        bytesTransferred: Number(j.bytesTransferred),
        totalBytes: Number(j.totalBytes),
      })),
      downloads: downloads.map((j) => ({
        ...j,
        bytesTransferred: Number(j.bytesTransferred),
        totalBytes: Number(j.totalBytes),
      })),
    };
  }

  async verifyFileIntegrity(tenantId: string, fileId: string) {
    const [fileRow] = await db
      .select()
      .from(files)
      .where(and(eq(files.id, fileId), eq(files.tenantId, tenantId)))
      .limit(1);

    if (!fileRow) {
      return null;
    }

    const adapter = getStorageAdapter(fileRow.storageProvider);
    const result = await adapter.verifyIntegrity({
      tenantId,
      fileId: fileRow.id,
      storageKey: fileRow.telegramFileId || `${tenantId}/${fileRow.id}.bin`,
      expectedSha256: fileRow.sha256Checksum,
      telegramConnectionId: fileRow.telegramConnectionId,
      telegramChatId: fileRow.telegramChatId,
      telegramMessageId: fileRow.telegramMessageId,
    });

    const nextStatus = result.ok ? 'completed' : 'missing';
    await db
      .update(files)
      .set({ uploadStatus: nextStatus, updatedAt: new Date() })
      .where(eq(files.id, fileRow.id));

    return {
      fileId: fileRow.id,
      name: fileRow.name,
      storageProvider: fileRow.storageProvider,
      uploadStatus: nextStatus,
      verified: result.ok,
      expectedChecksum: fileRow.sha256Checksum,
      actualChecksum: result.actualChecksum ?? null,
      actualSizeBytes: result.actualSizeBytes ?? null,
      verifiedParts: result.verifiedParts ?? null,
      missingParts: result.missingParts ?? null,
      reason: result.reason ?? null,
    };
  }

  async retryFailedUploadJob(tenantId: string, jobId: string) {
    const [job] = await db
      .select()
      .from(uploadJobs)
      .where(and(eq(uploadJobs.id, jobId), eq(uploadJobs.tenantId, tenantId)))
      .limit(1);

    if (!job) return null;
    if (job.status !== 'failed') {
      return { job, recovered: job.status === 'completed', message: `Job is already ${job.status}.` };
    }

    if (job.attempts >= job.maxAttempts) {
      return {
        job,
        recovered: false,
        message: 'Maximum retry attempts reached. Please re-upload the file.',
      };
    }

    const nextAttempts = job.attempts + 1;

    // Attempt recovery by verifying whether staged binary already exists and matches integrity
    if (job.fileId) {
      const check = await this.verifyFileIntegrity(tenantId, job.fileId);
      if (check?.verified) {
        const [updated] = await db
          .update(uploadJobs)
          .set({
            status: 'completed',
            progressPercent: 100,
            attempts: nextAttempts,
            errorMessage: null,
            completedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(uploadJobs.id, job.id))
          .returning();
        return {
          job: updated,
          recovered: true,
          message: 'File binary verified and upload job recovered.',
        };
      }
    }

    const [updated] = await db
      .update(uploadJobs)
      .set({
        status: 'failed',
        attempts: nextAttempts,
        errorMessage: 'Binary payload incomplete or missing. Please re-upload the source file.',
        updatedAt: new Date(),
      })
      .where(eq(uploadJobs.id, job.id))
      .returning();

    return {
      job: updated,
      recovered: false,
      message: 'Staged payload not recoverable; please re-upload the file.',
    };
  }

  async reconcileTenantStorage(tenantId: string) {
    const [activeStats] = await db
      .select({
        activeFiles: sql<number>`count(*)::int`,
        activeBytes: sql<number>`coalesce(sum(${files.sizeBytes}), 0)::bigint`,
      })
      .from(files)
      .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt)));

    const [trashStats] = await db
      .select({
        trashedFiles: sql<number>`count(*)::int`,
        trashedBytes: sql<number>`coalesce(sum(${files.sizeBytes}), 0)::bigint`,
      })
      .from(files)
      .where(and(eq(files.tenantId, tenantId), sql`${files.deletedAt} is not null`));

    return {
      tenantId,
      activeFiles: Number(activeStats?.activeFiles ?? 0),
      activeBytes: Number(activeStats?.activeBytes ?? 0),
      trashedFiles: Number(trashStats?.trashedFiles ?? 0),
      trashedBytes: Number(trashStats?.trashedBytes ?? 0),
      reconciledAt: new Date().toISOString(),
    };
  }
}

export const backgroundJobService = new BackgroundJobService();
