import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../../db/index.ts';
import {
  fileParts,
  files,
  fileVersions,
  folders,
  subscriptions,
  tenantMemberships,
  tenants,
  users,
} from '../../../db/schema.ts';
import { deriveScopedKeyHex } from '../../security/crypto.ts';
import { getStorageAdapter, resolveTenantStorageTarget } from '../../storage/storageManager.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_WEBDAV_RANGE_BYTES = 4 * 1024 * 1024;
const MAX_WEBDAV_RESPONSE_BYTES = 16 * 1024 * 1024;

export function computeWebDavDriveKey(
  userId: string,
  tenantId: string,
  credentialFingerprint: string,
): string {
  return deriveScopedKeyHex(
    'webdav_drive_v1',
    `${userId}:${tenantId}:${credentialFingerprint || 'v1'}`,
  ).slice(0, 32);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function encodeDavPathSegments(segments: string[]): string {
  return segments.map((s) => encodeURIComponent(s)).join('/');
}

function sanitizeSegment(raw: string): string | null {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const cleaned = decoded.replace(/[\x00-\x1f\x7f<>:"\\|?*]/g, '_').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
    return null;
  }
  return cleaned.slice(0, 200);
}

function parseDavPath(rawWildcard: string): string[] | null {
  const trimmed = rawWildcard.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return [];
  const rawParts = trimmed.split('/').filter(Boolean);
  const safeParts: string[] = [];
  for (const part of rawParts) {
    const clean = sanitizeSegment(part);
    if (!clean) return null;
    safeParts.push(clean);
  }
  return safeParts;
}

function guessMimeType(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  const map: Record<string, string> = {
    pdf: 'application/pdf',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    wav: 'audio/wav',
    flac: 'audio/flac',
    ogg: 'audio/ogg',
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    zip: 'application/zip',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  };
  return map[ext] || 'application/octet-stream';
}

interface DavAuthContext {
  userId: string;
  email: string;
  tenantId: string;
}

async function authenticateWebDav(
  req: Request,
  res: Response,
  tenantId: string,
): Promise<DavAuthContext | null> {
  if (!UUID_REGEX.test(tenantId)) {
    res.status(404).end();
    return null;
  }

  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="365 Cloud Drive"');
    res.status(401).send('Authentication required for Windows Drive Mode.');
    return null;
  }

  let decoded = '';
  try {
    decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  } catch {
    res.setHeader('WWW-Authenticate', 'Basic realm="365 Cloud Drive"');
    res.status(401).end();
    return null;
  }

  const sep = decoded.indexOf(':');
  if (sep <= 0) {
    res.setHeader('WWW-Authenticate', 'Basic realm="365 Cloud Drive"');
    res.status(401).end();
    return null;
  }

  const email = decoded.slice(0, sep).trim().toLowerCase();
  const providedKey = decoded.slice(sep + 1).trim();
  if (!email || !providedKey) {
    res.setHeader('WWW-Authenticate', 'Basic realm="365 Cloud Drive"');
    res.status(401).end();
    return null;
  }

  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      status: users.status,
      isSuperAdmin: users.isSuperAdmin,
      passwordHash: users.passwordHash,
      firebaseUid: users.firebaseUid,
    })
    .from(users)
    .where(and(eq(users.email, email), isNull(users.deletedAt)))
    .limit(1);

  if (!user || user.status !== 'active') {
    res.setHeader('WWW-Authenticate', 'Basic realm="365 Cloud Drive"');
    res.status(401).end();
    return null;
  }

  const expectedKey = computeWebDavDriveKey(
    user.id,
    tenantId,
    user.passwordHash || user.firebaseUid || 'v1',
  );
  const providedBuf = Buffer.from(providedKey);
  const expectedBuf = Buffer.from(expectedKey);
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    res.setHeader('WWW-Authenticate', 'Basic realm="365 Cloud Drive"');
    res.status(401).end();
    return null;
  }

  const [tenant] = await db
    .select({ id: tenants.id, status: tenants.status })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  if (!tenant || tenant.status !== 'active') {
    res.status(403).end();
    return null;
  }

  const [membership] = await db
    .select({ id: tenantMemberships.id })
    .from(tenantMemberships)
    .where(
      and(
        eq(tenantMemberships.tenantId, tenantId),
        eq(tenantMemberships.userId, user.id),
        eq(tenantMemberships.status, 'active'),
      ),
    )
    .limit(1);

  if (!membership && !user.isSuperAdmin) {
    res.status(403).end();
    return null;
  }

  return { userId: user.id, email: user.email, tenantId: tenant.id };
}

async function resolveFolderBySegments(
  tenantId: string,
  segments: string[],
): Promise<{ id: string | null; name: string; updatedAt: Date } | null> {
  if (segments.length === 0) {
    return { id: null, name: '365 Cloud Drive', updatedAt: new Date() };
  }
  let parentId: string | null = null;
  let current: { id: string; name: string; updatedAt: Date } | null = null;

  for (const seg of segments) {
    const activeParentId: string | null = parentId;
    const cond = activeParentId
      ? and(
          eq(folders.tenantId, tenantId),
          eq(folders.parentId, activeParentId),
          eq(folders.name, seg),
          isNull(folders.deletedAt),
        )
      : and(
          eq(folders.tenantId, tenantId),
          isNull(folders.parentId),
          eq(folders.name, seg),
          isNull(folders.deletedAt),
        );
    const rows: Array<{ id: string; name: string; updatedAt: Date }> = await db
      .select({ id: folders.id, name: folders.name, updatedAt: folders.updatedAt })
      .from(folders)
      .where(cond)
      .limit(1);
    const found = rows[0];
    if (!found) return null;
    current = found;
    parentId = found.id;
  }
  return current;
}

function buildDavPropResponse(params: {
  href: string;
  displayName: string;
  isCollection: boolean;
  sizeBytes?: number;
  contentType?: string;
  lastModified: Date;
}): string {
  const escapedHref = escapeXml(params.href);
  const escapedName = escapeXml(params.displayName);
  const httpDate = params.lastModified.toUTCString();
  if (params.isCollection) {
    return `<d:response>
  <d:href>${escapedHref}</d:href>
  <d:propstat>
    <d:prop>
      <d:displayname>${escapedName}</d:displayname>
      <d:resourcetype><d:collection/></d:resourcetype>
      <d:getlastmodified>${httpDate}</d:getlastmodified>
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`;
  }
  return `<d:response>
  <d:href>${escapedHref}</d:href>
  <d:propstat>
    <d:prop>
      <d:displayname>${escapedName}</d:displayname>
      <d:resourcetype/>
      <d:getcontentlength>${Math.max(0, params.sizeBytes ?? 0)}</d:getcontentlength>
      <d:getcontenttype>${escapeXml(params.contentType || 'application/octet-stream')}</d:getcontenttype>
      <d:getlastmodified>${httpDate}</d:getlastmodified>
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`;
}

// Match all WebDAV requests under /webdav/:tenantId and /webdav/:tenantId/*
router.all(['/:tenantId', '/:tenantId/*'], async (req: Request, res: Response) => {
  const tenantId = req.params['tenantId'] || '';
  const wildcard = req.params['0'] || '';

  if (req.method === 'OPTIONS') {
    res.setHeader('DAV', '1, 2');
    res.setHeader('MS-Author-Via', 'DAV');
    res.setHeader('Allow', 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, MOVE, PROPFIND');
    res.status(204).end();
    return;
  }

  const auth = await authenticateWebDav(req, res, tenantId);
  if (!auth) return;

  const segments = parseDavPath(wildcard);
  if (segments === null) {
    res.status(400).send('Invalid WebDAV path.');
    return;
  }

  const baseHref = `/webdav/${encodeURIComponent(auth.tenantId)}`;

  try {
    // PROPFIND (Windows Explorer folder listing & drive info)
    if (req.method === 'PROPFIND') {
      const depth = String(req.headers['depth'] ?? '1').trim();
      const responses: string[] = [];

      const folderMatch = await resolveFolderBySegments(auth.tenantId, segments);
      if (folderMatch) {
        const selfHref =
          segments.length > 0
            ? `${baseHref}/${encodeDavPathSegments(segments)}/`
            : `${baseHref}/`;
        responses.push(
          buildDavPropResponse({
            href: selfHref,
            displayName: folderMatch.name,
            isCollection: true,
            lastModified: folderMatch.updatedAt,
          }),
        );

        if (depth !== '0') {
          const folderCond = folderMatch.id
            ? and(
                eq(folders.tenantId, auth.tenantId),
                eq(folders.parentId, folderMatch.id),
                isNull(folders.deletedAt),
              )
            : and(
                eq(folders.tenantId, auth.tenantId),
                isNull(folders.parentId),
                isNull(folders.deletedAt),
              );

          const fileCond = folderMatch.id
            ? and(
                eq(files.tenantId, auth.tenantId),
                eq(files.folderId, folderMatch.id),
                isNull(files.deletedAt),
              )
            : and(
                eq(files.tenantId, auth.tenantId),
                isNull(files.folderId),
                isNull(files.deletedAt),
              );

          const [childFolders, childFiles] = await Promise.all([
            db
              .select({ name: folders.name, updatedAt: folders.updatedAt })
              .from(folders)
              .where(folderCond),
            db
              .select({
                name: files.name,
                sizeBytes: files.sizeBytes,
                mimeType: files.mimeType,
                updatedAt: files.updatedAt,
              })
              .from(files)
              .where(fileCond),
          ]);

          for (const f of childFolders) {
            responses.push(
              buildDavPropResponse({
                href: `${selfHref}${encodeURIComponent(f.name)}/`,
                displayName: f.name,
                isCollection: true,
                lastModified: f.updatedAt,
              }),
            );
          }

          for (const file of childFiles) {
            responses.push(
              buildDavPropResponse({
                href: `${selfHref}${encodeURIComponent(file.name)}`,
                displayName: file.name,
                isCollection: false,
                sizeBytes: Number(file.sizeBytes),
                contentType: file.mimeType,
                lastModified: file.updatedAt,
              }),
            );
          }
        }
      } else if (segments.length > 0) {
        const parentSegments = segments.slice(0, -1);
        const fileName = segments[segments.length - 1];
        const parentFolder = await resolveFolderBySegments(auth.tenantId, parentSegments);
        if (!parentFolder) {
          res.status(404).end();
          return;
        }
        const fileCond = parentFolder.id
          ? and(
              eq(files.tenantId, auth.tenantId),
              eq(files.folderId, parentFolder.id),
              eq(files.name, fileName),
              isNull(files.deletedAt),
            )
          : and(
              eq(files.tenantId, auth.tenantId),
              isNull(files.folderId),
              eq(files.name, fileName),
              isNull(files.deletedAt),
            );
        const [fileRow] = await db
          .select({
            name: files.name,
            sizeBytes: files.sizeBytes,
            mimeType: files.mimeType,
            updatedAt: files.updatedAt,
          })
          .from(files)
          .where(fileCond)
          .limit(1);

        if (!fileRow) {
          res.status(404).end();
          return;
        }
        responses.push(
          buildDavPropResponse({
            href: `${baseHref}/${encodeDavPathSegments(segments)}`,
            displayName: fileRow.name,
            isCollection: false,
            sizeBytes: Number(fileRow.sizeBytes),
            contentType: fileRow.mimeType,
            lastModified: fileRow.updatedAt,
          }),
        );
      } else {
        res.status(404).end();
        return;
      }

      const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
${responses.join('\n')}
</d:multistatus>`;
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(207).send(xml);
      return;
    }

    // MKCOL (Create folder from Windows Explorer)
    if (req.method === 'MKCOL') {
      if (segments.length === 0) {
        res.status(405).end();
        return;
      }
      const parentSegments = segments.slice(0, -1);
      const folderName = segments[segments.length - 1];
      const parentFolder = await resolveFolderBySegments(auth.tenantId, parentSegments);
      if (!parentFolder) {
        res.status(409).end();
        return;
      }
      const existing = await resolveFolderBySegments(auth.tenantId, segments);
      if (existing) {
        res.status(405).end();
        return;
      }
      const fullPath = `/${segments.join('/')}`;
      await db.insert(folders).values({
        tenantId: auth.tenantId,
        parentId: parentFolder.id,
        ownerUserId: auth.userId,
        name: folderName,
        path: fullPath,
      });
      res.status(201).end();
      return;
    }

    // GET / HEAD (Read file into Windows Explorer / apps with HTTP 206 Range support)
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (segments.length === 0) {
        res.status(200).send('365 Cloud Drive WebDAV Endpoint');
        return;
      }
      const parentSegments = segments.slice(0, -1);
      const fileName = segments[segments.length - 1];
      const parentFolder = await resolveFolderBySegments(auth.tenantId, parentSegments);
      if (!parentFolder) {
        res.status(404).end();
        return;
      }
      const fileCond = parentFolder.id
        ? and(
            eq(files.tenantId, auth.tenantId),
            eq(files.folderId, parentFolder.id),
            eq(files.name, fileName),
            isNull(files.deletedAt),
          )
        : and(
            eq(files.tenantId, auth.tenantId),
            isNull(files.folderId),
            eq(files.name, fileName),
            isNull(files.deletedAt),
          );
      const [fileRow] = await db.select().from(files).where(fileCond).limit(1);
      if (!fileRow) {
        res.status(404).end();
        return;
      }

      const totalKnownBytes = Number(fileRow.sizeBytes);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', fileRow.mimeType || 'application/octet-stream');
      res.setHeader('Last-Modified', fileRow.updatedAt.toUTCString());

      if (req.method === 'HEAD') {
        res.setHeader('Content-Length', String(totalKnownBytes));
        res.status(200).end();
        return;
      }

      let rangeStart: number | undefined;
      let rangeEnd: number | undefined;
      const rangeHeader = typeof req.headers['range'] === 'string' ? req.headers['range'] : '';
      if (rangeHeader && rangeHeader.startsWith('bytes=') && totalKnownBytes > 0) {
        const [rawStart, rawEnd] = rangeHeader.slice(6).split('-');
        const parsedStart = rawStart ? Number.parseInt(rawStart, 10) : 0;
        const requestedEnd = rawEnd
          ? Number.parseInt(rawEnd, 10)
          : parsedStart + DEFAULT_WEBDAV_RANGE_BYTES - 1;
        const parsedEnd = Math.min(
          requestedEnd,
          parsedStart + MAX_WEBDAV_RESPONSE_BYTES - 1,
          totalKnownBytes - 1,
        );
        if (
          !Number.isFinite(parsedStart) ||
          !Number.isFinite(parsedEnd) ||
          parsedStart < 0 ||
          parsedStart >= totalKnownBytes ||
          parsedEnd < parsedStart
        ) {
          res.setHeader('Content-Range', `bytes */${totalKnownBytes}`);
          res.status(416).end();
          return;
        }
        rangeStart = parsedStart;
        rangeEnd = parsedEnd;
      }

      const adapter = getStorageAdapter(fileRow.storageProvider);
      const readHandle = await adapter.getReadStream({
        tenantId: auth.tenantId,
        fileId: fileRow.id,
        storageKey: fileRow.telegramFileId || `${auth.tenantId}/${fileRow.id}.bin`,
        telegramConnectionId: fileRow.telegramConnectionId,
        telegramChatId: fileRow.telegramChatId,
        telegramMessageId: fileRow.telegramMessageId,
        start: rangeStart,
        end: rangeEnd,
      });

      res.setHeader('Content-Length', String(readHandle.sizeBytes));
      if (readHandle.isPartial && rangeStart !== undefined && rangeEnd !== undefined) {
        res.setHeader(
          'Content-Range',
          `bytes ${rangeStart}-${rangeEnd}/${readHandle.totalSizeBytes ?? totalKnownBytes}`,
        );
        res.status(206);
      }

      res.on('close', () => {
        if (!readHandle.stream.destroyed) {
          readHandle.stream.destroy();
        }
      });
      readHandle.stream.on('error', () => {
        if (!res.headersSent) res.status(502).end();
        else res.destroy();
      });
      readHandle.stream.pipe(res);
      return;
    }

    // PUT (Upload / save file directly from Windows Explorer)
    if (req.method === 'PUT') {
      if (segments.length === 0) {
        res.status(405).end();
        return;
      }
      const parentSegments = segments.slice(0, -1);
      const fileName = segments[segments.length - 1];
      const parentFolder = await resolveFolderBySegments(auth.tenantId, parentSegments);
      if (!parentFolder) {
        res.status(409).end();
        return;
      }

      const [sub] = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.tenantId, auth.tenantId))
        .limit(1);
      const [tenantRow] = await db
        .select({ storageQuotaBytes: tenants.storageQuotaBytes })
        .from(tenants)
        .where(eq(tenants.id, auth.tenantId))
        .limit(1);
      const [usageRow] = await db
        .select({ used: sql<number>`coalesce(sum(${files.sizeBytes}), 0)::bigint` })
        .from(files)
        .where(and(eq(files.tenantId, auth.tenantId), isNull(files.deletedAt)));

      const quotaBytes = Number(sub?.storageQuotaBytes ?? tenantRow?.storageQuotaBytes ?? 5368709120);
      const maxSingleFileBytes = Number(sub?.maxFileSizeBytes ?? 524288000);
      const remainingQuota = Math.max(0, quotaBytes - Number(usageRow?.used ?? 0));
      const allowedMax = Math.min(maxSingleFileBytes, remainingQuota);
      if (allowedMax <= 0) {
        res.status(507).send('Workspace storage quota exceeded.');
        return;
      }

      const storageTarget = await resolveTenantStorageTarget(auth.tenantId);
      const fileId = crypto.randomUUID();
      const mimeType = guessMimeType(fileName);

      const stored = await storageTarget.adapter.putStream({
        tenantId: auth.tenantId,
        fileId,
        stream: req,
        maxBytes: allowedMax,
        fileName,
        mimeType,
        telegramConnectionId: storageTarget.telegramConnectionId,
        telegramDestinationId: storageTarget.telegramDestinationId,
        telegramChatId: storageTarget.telegramChatId,
      });

      const existingCond = parentFolder.id
        ? and(
            eq(files.tenantId, auth.tenantId),
            eq(files.folderId, parentFolder.id),
            eq(files.name, fileName),
            isNull(files.deletedAt),
          )
        : and(
            eq(files.tenantId, auth.tenantId),
            isNull(files.folderId),
            eq(files.name, fileName),
            isNull(files.deletedAt),
          );
      const [existingFile] = await db
        .select({ id: files.id, currentVersion: files.currentVersion })
        .from(files)
        .where(existingCond)
        .limit(1);

      if (existingFile) {
        await db
          .update(files)
          .set({
            deletedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(files.id, existingFile.id));
      }

      const [inserted] = await db
        .insert(files)
        .values({
          id: fileId,
          tenantId: auth.tenantId,
          folderId: parentFolder.id,
          ownerUserId: auth.userId,
          name: fileName,
          originalName: fileName,
          mimeType,
          sizeBytes: stored.sizeBytes,
          sha256Checksum: stored.sha256Checksum,
          storageProvider: stored.provider,
          telegramConnectionId: stored.telegramConnectionId ?? null,
          telegramDestinationId: stored.telegramDestinationId ?? null,
          telegramChatId: stored.telegramChatId ?? null,
          telegramMessageId: stored.telegramMessageId ?? null,
          telegramFileId: stored.telegramFileId ?? null,
          uploadStatus: 'completed',
          currentVersion: 1,
        })
        .returning();

      if (stored.parts && stored.parts.length > 0) {
        await db.insert(fileParts).values(
          stored.parts.map((part) => ({
            tenantId: auth.tenantId,
            fileId: inserted.id,
            partIndex: part.partIndex,
            sizeBytes: part.sizeBytes,
            sha256Checksum: part.sha256Checksum,
            telegramMessageId: part.telegramMessageId,
            telegramFileId: part.telegramFileId,
            status: 'uploaded',
          })),
        );
      }

      await db.insert(fileVersions).values({
        tenantId: auth.tenantId,
        fileId: inserted.id,
        versionNumber: 1,
        sizeBytes: stored.sizeBytes,
        sha256Checksum: stored.sha256Checksum,
        telegramMessageId: stored.telegramMessageId ?? null,
        telegramFileId: stored.telegramFileId ?? null,
        uploadedByUserId: auth.userId,
        changeNote: 'Saved via Windows PC Drive Mode',
      });

      res.status(existingFile ? 204 : 201).end();
      return;
    }

    // DELETE (Soft-delete to Trash for safety)
    if (req.method === 'DELETE') {
      if (segments.length === 0) {
        res.status(405).end();
        return;
      }
      const folderMatch = await resolveFolderBySegments(auth.tenantId, segments);
      if (folderMatch && folderMatch.id) {
        await db
          .update(folders)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(folders.id, folderMatch.id), eq(folders.tenantId, auth.tenantId)));
        res.status(204).end();
        return;
      }

      const parentSegments = segments.slice(0, -1);
      const fileName = segments[segments.length - 1];
      const parentFolder = await resolveFolderBySegments(auth.tenantId, parentSegments);
      if (!parentFolder) {
        res.status(404).end();
        return;
      }
      const fileCond = parentFolder.id
        ? and(
            eq(files.tenantId, auth.tenantId),
            eq(files.folderId, parentFolder.id),
            eq(files.name, fileName),
            isNull(files.deletedAt),
          )
        : and(
            eq(files.tenantId, auth.tenantId),
            isNull(files.folderId),
            eq(files.name, fileName),
            isNull(files.deletedAt),
          );
      const [fileRow] = await db.select({ id: files.id }).from(files).where(fileCond).limit(1);
      if (!fileRow) {
        res.status(404).end();
        return;
      }
      await db
        .update(files)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(files.id, fileRow.id));
      res.status(204).end();
      return;
    }

    // MOVE (Rename or move file/folder inside Windows Explorer)
    if (req.method === 'MOVE') {
      const destHeader = typeof req.headers['destination'] === 'string' ? req.headers['destination'].trim() : '';
      if (!destHeader || segments.length === 0) {
        res.status(400).end();
        return;
      }
      let destPathname = destHeader;
      try {
        if (/^https?:\/\//i.test(destHeader)) {
          destPathname = new URL(destHeader).pathname;
        }
      } catch {
        res.status(400).end();
        return;
      }
      const prefix = `/webdav/${auth.tenantId}`;
      if (!destPathname.startsWith(prefix)) {
        res.status(403).end();
        return;
      }
      const destSegments = parseDavPath(destPathname.slice(prefix.length));
      if (!destSegments || destSegments.length === 0) {
        res.status(400).end();
        return;
      }
      const destParent = await resolveFolderBySegments(auth.tenantId, destSegments.slice(0, -1));
      if (!destParent) {
        res.status(409).end();
        return;
      }
      const newName = destSegments[destSegments.length - 1];

      const folderMatch = await resolveFolderBySegments(auth.tenantId, segments);
      if (folderMatch && folderMatch.id) {
        await db
          .update(folders)
          .set({
            parentId: destParent.id,
            name: newName,
            path: `/${destSegments.join('/')}`,
            updatedAt: new Date(),
          })
          .where(and(eq(folders.id, folderMatch.id), eq(folders.tenantId, auth.tenantId)));
        res.status(204).end();
        return;
      }

      const srcParent = await resolveFolderBySegments(auth.tenantId, segments.slice(0, -1));
      if (!srcParent) {
        res.status(404).end();
        return;
      }
      const srcFileName = segments[segments.length - 1];
      const srcCond = srcParent.id
        ? and(
            eq(files.tenantId, auth.tenantId),
            eq(files.folderId, srcParent.id),
            eq(files.name, srcFileName),
            isNull(files.deletedAt),
          )
        : and(
            eq(files.tenantId, auth.tenantId),
            isNull(files.folderId),
            eq(files.name, srcFileName),
            isNull(files.deletedAt),
          );
      const [fileRow] = await db.select({ id: files.id }).from(files).where(srcCond).limit(1);
      if (!fileRow) {
        res.status(404).end();
        return;
      }
      await db
        .update(files)
        .set({
          folderId: destParent.id,
          name: newName,
          updatedAt: new Date(),
        })
        .where(eq(files.id, fileRow.id));
      res.status(204).end();
      return;
    }

    res.status(405).end();
  } catch (err) {
    console.error('WebDAV route error:', err);
    if (!res.headersSent) {
      res.status(500).send('WebDAV operation failed.');
    }
  }
});

export default router;
