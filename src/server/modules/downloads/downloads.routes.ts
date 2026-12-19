import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../../db/index.ts';
import { files, tenantMemberships, tenants, users } from '../../../db/schema.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { signScopedToken, verifyScopedToken } from '../../security/crypto.ts';
import { recordAuditLog } from '../../services/auditService.ts';
import { getStorageAdapter } from '../../storage/storageManager.ts';
import { backgroundJobService } from '../../workers/jobQueue.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOWNLOAD_TICKET_PURPOSE = 'download_ticket';
const DOWNLOAD_TICKET_TTL_SECONDS = 20 * 60; // 20 minutes
const DEFAULT_STREAM_RANGE_BYTES = 4 * 1024 * 1024; // 4 MiB smooth audio/video streaming chunk
const MAX_SINGLE_RESPONSE_BYTES = 16 * 1024 * 1024; // 16 MiB safely under Cloud Run's 32 MiB cap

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

interface DownloadTicketPayload extends Record<string, unknown> {
  fileId: string;
  tenantId: string;
  userId: string;
  inline: boolean;
}

function encodeContentDispositionFilename(name: string): string {
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const utf8Encoded = encodeURIComponent(name);
  return `filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

function isDefinitelyMissingStorageError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return (
    code === 'ENOENT' ||
    code === 'TELEGRAM_CONTENT_MISSING' ||
    code === 'MISSING_TELEGRAM_REFERENCE' ||
    code === 'MISSING_TELEGRAM_MESSAGES'
  );
}

// Authenticates either via short-lived HMAC ticket (?ticket=...) for native <audio>/<video>/browser downloads
// OR falls back to normal Bearer token + tenant RBAC.
async function authenticateDownloadRequest(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const rawTicket = typeof req.query['ticket'] === 'string' ? req.query['ticket'].trim() : '';
  if (!rawTicket) {
    requireAuth(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      void requireTenantAccess('files.download')(req, res, next);
    });
    return;
  }

  const fileId = req.params['fileId'];
  const decoded = verifyScopedToken<DownloadTicketPayload>(DOWNLOAD_TICKET_PURPOSE, rawTicket);
  if (!decoded || !fileId || decoded.fileId !== fileId) {
    res.status(401).json({ error: 'Download ticket expired or invalid.' });
    return;
  }

  try {
    const [user] = await db
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        avatarUrl: users.avatarUrl,
        status: users.status,
        isSuperAdmin: users.isSuperAdmin,
        platformRole: users.platformRole,
        preferredLocale: users.preferredLocale,
      })
      .from(users)
      .where(and(eq(users.id, decoded.userId), isNull(users.deletedAt)))
      .limit(1);

    if (!user || user.status !== 'active') {
      res.status(403).json({ error: 'Account is unavailable.' });
      return;
    }

    const [tenant] = await db
      .select({
        id: tenants.id,
        name: tenants.name,
        type: tenants.type,
        status: tenants.status,
      })
      .from(tenants)
      .where(eq(tenants.id, decoded.tenantId))
      .limit(1);

    if (!tenant || tenant.status !== 'active') {
      res.status(403).json({ error: 'Workspace is unavailable.' });
      return;
    }

    const [membership] = await db
      .select({ id: tenantMemberships.id })
      .from(tenantMemberships)
      .where(
        and(
          eq(tenantMemberships.tenantId, decoded.tenantId),
          eq(tenantMemberships.userId, decoded.userId),
          eq(tenantMemberships.status, 'active'),
        ),
      )
      .limit(1);

    if (!membership && !user.isSuperAdmin) {
      res.status(403).json({ error: 'Workspace access revoked.' });
      return;
    }

    req.authUser = {
      ...user,
      authMethod: 'password',
    };
    req.tenantContext = {
      tenantId: tenant.id,
      tenantName: tenant.name,
      tenantType: tenant.type,
      tenantStatus: tenant.status,
      roleCode: 'ticket',
      roleName: 'Signed Download',
      permissions: new Set(['files.download']),
    };
    next();
  } catch (err) {
    console.error('Download ticket verification error:', err);
    res.status(500).json({ error: 'Failed to verify download ticket.' });
  }
}

// POST /api/v1/downloads/:fileId/ticket
// Issues a short-lived signed URL so <audio>, <video>, <img>, and browser downloads stream with HTTP 206 Range
router.post(
  '/:fileId/ticket',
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
    const inline = Boolean(req.body?.inline);

    try {
      const [fileRow] = await db
        .select({
          id: files.id,
          name: files.name,
          mimeType: files.mimeType,
          sizeBytes: files.sizeBytes,
        })
        .from(files)
        .where(
          and(eq(files.id, fileId), eq(files.tenantId, tenantId), isNull(files.deletedAt)),
        )
        .limit(1);

      if (!fileRow) {
        res.status(404).json({ error: 'File not found in this workspace.' });
        return;
      }

      const ticket = signScopedToken<DownloadTicketPayload>(
        DOWNLOAD_TICKET_PURPOSE,
        {
          fileId: fileRow.id,
          tenantId,
          userId,
          inline,
        },
        DOWNLOAD_TICKET_TTL_SECONDS,
      );

      const expiresAt = new Date(Date.now() + DOWNLOAD_TICKET_TTL_SECONDS * 1000).toISOString();
      const query = new URLSearchParams({ ticket });
      if (inline) query.set('inline', '1');
      const relativeUrl = `/api/v1/downloads/${encodeURIComponent(fileRow.id)}?${query.toString()}`;

      res.json({
        ticket,
        expiresAt,
        relativeUrl,
        sizeBytes: Number(fileRow.sizeBytes),
        mimeType: fileRow.mimeType,
        fileName: fileRow.name,
      });
    } catch (error) {
      console.error('Issue download ticket error:', error);
      res.status(500).json({ error: 'Failed to prepare file stream.' });
    }
  },
);

async function handleDownloadOrHead(req: Request, res: Response, isHead: boolean): Promise<void> {
  const authReq = req as AuthRequest;
  const fileId = authReq.params['fileId'];
  if (!fileId || !UUID_REGEX.test(fileId)) {
    res.status(400).json({ error: 'Invalid file ID.' });
    return;
  }

  const tenantId = authReq.tenantContext!.tenantId;
  const userId = authReq.authUser!.id;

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

    const totalKnownBytes = Number(fileRow.sizeBytes);
    const wantsInline = authReq.query['inline'] === '1';
    const allowInline = wantsInline && SAFE_INLINE_MIMES.has(fileRow.mimeType.toLowerCase());
    const disposition = allowInline ? 'inline' : 'attachment';

    if (isHead) {
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', allowInline ? fileRow.mimeType : 'application/octet-stream');
      if (totalKnownBytes > 0) {
        res.setHeader('Content-Length', String(totalKnownBytes));
      }
      res.setHeader(
        'Content-Disposition',
        `${disposition}; ${encodeContentDispositionFilename(fileRow.name)}`,
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).end();
      return;
    }

    let rangeStart: number | undefined;
    let rangeEnd: number | undefined;
    const rangeHeader = typeof authReq.headers['range'] === 'string' ? authReq.headers['range'] : '';

    if (rangeHeader && rangeHeader.startsWith('bytes=') && totalKnownBytes > 0) {
      const [rawStart, rawEnd] = rangeHeader.slice(6).split('-');
      let parsedStart: number;
      let parsedEnd: number;

      if (!rawStart && rawEnd) {
        // Suffix byte range: bytes=-N
        const suffix = Number.parseInt(rawEnd, 10);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          res.setHeader('Content-Range', `bytes */${totalKnownBytes}`);
          res.status(416).json({ error: 'Requested byte range is not satisfiable.' });
          return;
        }
        parsedStart = Math.max(0, totalKnownBytes - Math.min(suffix, MAX_SINGLE_RESPONSE_BYTES));
        parsedEnd = totalKnownBytes - 1;
      } else {
        parsedStart = rawStart ? Number.parseInt(rawStart, 10) : 0;
        const requestedEnd = rawEnd
          ? Number.parseInt(rawEnd, 10)
          : parsedStart + DEFAULT_STREAM_RANGE_BYTES - 1;
        parsedEnd = Math.min(
          requestedEnd,
          parsedStart + MAX_SINGLE_RESPONSE_BYTES - 1,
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
    } else if (allowInline && totalKnownBytes > MAX_SINGLE_RESPONSE_BYTES) {
      // Keep non-ranged media preview requests safely under Cloud Run's 32 MiB ceiling
      rangeStart = 0;
      rangeEnd = DEFAULT_STREAM_RANGE_BYTES - 1;
    }

    const job = await backgroundJobService.createDownloadJob({
      tenantId,
      fileId: fileRow.id,
      userId,
      totalBytes:
        rangeStart !== undefined && rangeEnd !== undefined
          ? rangeEnd - rangeStart + 1
          : totalKnownBytes,
    });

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
      if (isDefinitelyMissingStorageError(err)) {
        await db
          .update(files)
          .set({ uploadStatus: 'missing', updatedAt: new Date() })
          .where(eq(files.id, fileRow.id))
          .catch(() => undefined);
      }
      res.status(isDefinitelyMissingStorageError(err) ? 404 : 502).json({
        error:
          err instanceof Error && err.message
            ? err.message
            : 'File content is currently unavailable in storage.',
      });
      return;
    }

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
    const onClientClose = () => {
      if (!readHandle.stream.destroyed) {
        readHandle.stream.destroy();
      }
    };
    res.on('close', onClientClose);

    readHandle.stream.on('data', (chunk: Buffer) => {
      streamedBytes += chunk.length;
    });

    readHandle.stream.on('error', async (streamErr) => {
      res.off('close', onClientClose);
      console.error('Download stream error:', streamErr);
      await backgroundJobService.failDownloadJob(job.id, streamErr.message).catch(() => undefined);
      if (!res.headersSent) {
        res.status(500).json({ error: 'File download stream interrupted.' });
      } else {
        res.end();
      }
    });

    readHandle.stream.on('end', () => {
      res.off('close', onClientClose);
      void backgroundJobService.completeDownloadJob(job.id, streamedBytes).catch(() => undefined);
      const meta = extractRequestMeta(authReq);
      void recordAuditLog({
        tenantId,
        actorUserId: userId,
        action: allowInline ? 'file.previewed' : 'file.downloaded',
        resourceType: 'file',
        resourceId: fileRow.id,
        metadata: { name: fileRow.name, bytes: streamedBytes, partial: Boolean(readHandle.isPartial) },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      }).catch(() => undefined);
    });

    readHandle.stream.pipe(res);
  } catch (error) {
    console.error('Download route error:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to stream file download.' });
    }
  }
}

router.head('/:fileId', authenticateDownloadRequest, (req: Request, res: Response) => {
  void handleDownloadOrHead(req, res, true);
});

router.get('/:fileId', authenticateDownloadRequest, (req: Request, res: Response) => {
  void handleDownloadOrHead(req, res, false);
});

export default router;

