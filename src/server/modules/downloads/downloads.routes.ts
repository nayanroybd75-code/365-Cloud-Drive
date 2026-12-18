import { Router, type Response } from 'express';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../../db/index.ts';
import { files } from '../../../db/schema.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { recordAuditLog } from '../../services/auditService.ts';
import { getStorageAdapter } from '../../storage/storageManager.ts';
import { backgroundJobService } from '../../workers/jobQueue.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Safe non-executable preview MIME types (strictly excludes HTML/SVG/JS)
const SAFE_INLINE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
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
  'text/plain',
  'text/csv',
  'application/json',
]);

function encodeContentDispositionFilename(name: string): string {
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const utf8Encoded = encodeURIComponent(name);
  return `filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

// GET /api/v1/downloads/:fileId (?inline=1)
router.get(
  '/:fileId',
  requireAuth,
  requireTenantAccess('files.download'),
  async (req: AuthRequest, res: Response) => {
    const fileId = req.params['fileId'];
    if (!fileId || !UUID_REGEX.test(fileId)) {
      res.status(400).json({ error: 'Invalid file ID.' });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;
    const userId = req.authUser!.id;

    try {
      const [fileRow] = await db
        .select()
        .from(files)
        .where(
          and(eq(files.id, fileId), eq(files.tenantId, tenantId), isNull(files.deletedAt)),
        )
        .limit(1);

      if (!fileRow) {
        res.status(404).json({ error: 'File not found in this workspace.' });
        return;
      }

      const job = await backgroundJobService.createDownloadJob({
        tenantId,
        fileId: fileRow.id,
        userId,
        totalBytes: Number(fileRow.sizeBytes),
      });

      const totalKnownBytes = Number(fileRow.sizeBytes);
      let rangeStart: number | undefined;
      let rangeEnd: number | undefined;
      const rangeHeader = typeof req.headers['range'] === 'string' ? req.headers['range'] : '';
      if (rangeHeader && rangeHeader.startsWith('bytes=') && totalKnownBytes > 0) {
        const [rawStart, rawEnd] = rangeHeader.slice(6).split('-');
        const parsedStart = rawStart ? Number.parseInt(rawStart, 10) : 0;
        const parsedEnd = rawEnd
          ? Number.parseInt(rawEnd, 10)
          : Math.min(parsedStart + 2 * 1024 * 1024 - 1, totalKnownBytes - 1);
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
      }

      const adapter = getStorageAdapter(fileRow.storageProvider);
      let readHandle;
      try {
        readHandle = await adapter.getReadStream({
          tenantId,
          fileId: fileRow.id,
          storageKey: fileRow.telegramFileId || `${tenantId}/${fileRow.id}.bin`,
          telegramConnectionId: fileRow.telegramConnectionId,
          telegramChatId: fileRow.telegramChatId,
          telegramMessageId: fileRow.telegramMessageId,
          start: rangeStart,
          end: rangeEnd,
        });
      } catch (err) {
        await backgroundJobService.failDownloadJob(
          job.id,
          err instanceof Error ? err.message : 'Stored file object unavailable',
        );
        await db
          .update(files)
          .set({ uploadStatus: 'missing', updatedAt: new Date() })
          .where(eq(files.id, fileRow.id));
        res.status(404).json({
          error: 'File content is currently unavailable in storage.',
        });
        return;
      }

      const wantsInline = req.query['inline'] === '1';
      const allowInline = wantsInline && SAFE_INLINE_MIMES.has(fileRow.mimeType.toLowerCase());
      const disposition = allowInline ? 'inline' : 'attachment';

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', allowInline ? fileRow.mimeType : 'application/octet-stream');
      res.setHeader('Content-Length', String(readHandle.sizeBytes));
      res.setHeader(
        'Content-Disposition',
        `${disposition}; ${encodeContentDispositionFilename(fileRow.name)}`,
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');

      if (readHandle.isPartial && rangeStart !== undefined && rangeEnd !== undefined) {
        const total = readHandle.totalSizeBytes ?? totalKnownBytes;
        res.setHeader('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${total}`);
        res.status(206);
      }

      let streamedBytes = 0;
      readHandle.stream.on('data', (chunk: Buffer) => {
        streamedBytes += chunk.length;
      });

      readHandle.stream.on('error', async (streamErr) => {
        console.error('Download stream error:', streamErr);
        await backgroundJobService.failDownloadJob(job.id, streamErr.message);
        if (!res.headersSent) {
          res.status(500).json({ error: 'File download stream interrupted.' });
        } else {
          res.end();
        }
      });

      readHandle.stream.on('end', async () => {
        await backgroundJobService.completeDownloadJob(job.id, streamedBytes);
        const meta = extractRequestMeta(req);
        await recordAuditLog({
          tenantId,
          actorUserId: userId,
          action: allowInline ? 'file.previewed' : 'file.downloaded',
          resourceType: 'file',
          resourceId: fileRow.id,
          metadata: { name: fileRow.name, bytes: streamedBytes },
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        });
      });

      readHandle.stream.pipe(res);
    } catch (error) {
      console.error('Download route error:', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream file download.' });
      }
    }
  },
);

export default router;
