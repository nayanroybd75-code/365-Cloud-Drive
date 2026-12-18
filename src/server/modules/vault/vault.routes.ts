import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import Busboy from 'busboy';
import { Router, type Response } from 'express';
import { and, desc, eq, ilike } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../../db/index.ts';
import { subscriptions, vaultConfigs, vaultFiles } from '../../../db/schema.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { createRateLimiter } from '../../middleware/rateLimit.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { hashPassword, verifyPassword } from '../../security/crypto.ts';
import { recordAuditLog } from '../../services/auditService.ts';
import { getStorageAdapter, resolveTenantStorageTarget } from '../../storage/storageManager.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SAFE_INLINE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/wav',
  'text/plain',
]);

// Server-side in-memory unlocked Vault Master Key (VMK) sessions with automatic TTL zeroization.
// VMKs are never sent to clients or persisted in plaintext.
interface VaultSessionEntry {
  userId: string;
  tenantId: string;
  vmk: Buffer;
  expiresAt: number;
}

const vaultSessions = new Map<string, VaultSessionEntry>();
const vaultTokenSecret =
  process.env['APP_SESSION_SECRET'] ||
  process.env['ENCRYPTION_MASTER_KEY'] ||
  crypto.randomBytes(32).toString('hex');

// Sweep expired vault sessions every 60s and zero out keys
setInterval(() => {
  const now = Date.now();
  for (const [sid, entry] of vaultSessions.entries()) {
    if (entry.expiresAt <= now) {
      entry.vmk.fill(0);
      vaultSessions.delete(sid);
    }
  }
}, 60 * 1000).unref();

function deriveKek(passcode: string, saltHex: string): Buffer {
  return crypto.scryptSync(passcode, Buffer.from(saltHex, 'hex'), 32, {
    N: 16384,
    r: 8,
    p: 1,
  });
}

function wrapVaultKey(vmk: Buffer, passcode: string, saltHex: string) {
  const kek = deriveKek(passcode, saltHex);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
  const ciphertext = Buffer.concat([cipher.update(vmk), cipher.final()]);
  const authTag = cipher.getAuthTag();
  kek.fill(0);
  return {
    wrappedKeyCiphertext: ciphertext.toString('base64'),
    wrappedKeyIv: iv.toString('base64'),
    wrappedKeyAuthTag: authTag.toString('base64'),
  };
}

function unwrapVaultKey(
  cfg: {
    kdfSalt: string;
    wrappedKeyCiphertext: string;
    wrappedKeyIv: string;
    wrappedKeyAuthTag: string;
  },
  passcode: string,
): Buffer {
  const kek = deriveKek(passcode, cfg.kdfSalt);
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      kek,
      Buffer.from(cfg.wrappedKeyIv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(cfg.wrappedKeyAuthTag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(cfg.wrappedKeyCiphertext, 'base64')),
      decipher.final(),
    ]);
  } finally {
    kek.fill(0);
  }
}

function createVaultSession(userId: string, tenantId: string, vmk: Buffer, autoLockMinutes: number) {
  const sid = crypto.randomBytes(18).toString('base64url');
  const ttlSeconds = Math.max(300, Math.min(3600, autoLockMinutes * 60));
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  vaultSessions.set(sid, {
    userId,
    tenantId,
    vmk,
    expiresAt: exp * 1000,
  });
  const payload = `${sid}.${exp}`;
  const sig = crypto.createHmac('sha256', vaultTokenSecret).update(payload).digest('base64url');
  return { vaultToken: `${payload}.${sig}`, expiresInSeconds: ttlSeconds };
}

function resolveVaultSession(
  req: AuthRequest,
): { sid: string; entry: VaultSessionEntry } | null {
  const rawToken =
    typeof req.headers['x-vault-token'] === 'string'
      ? req.headers['x-vault-token']
      : typeof req.query['vaultToken'] === 'string'
        ? req.query['vaultToken']
        : '';
  if (!rawToken) return null;
  const parts = rawToken.split('.');
  if (parts.length !== 3) return null;
  const [sid, expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return null;

  const expectedSig = crypto
    .createHmac('sha256', vaultTokenSecret)
    .update(`${sid}.${expStr}`)
    .digest('base64url');
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
      return null;
    }
  } catch {
    return null;
  }

  const entry = vaultSessions.get(sid);
  if (!entry || entry.expiresAt <= Date.now()) {
    if (entry) {
      entry.vmk.fill(0);
      vaultSessions.delete(sid);
    }
    return null;
  }
  if (entry.userId !== req.authUser?.id || entry.tenantId !== req.tenantContext?.tenantId) {
    return null;
  }
  return { sid, entry };
}

function classifyVaultCategory(mimeType: string): 'photo' | 'video' | 'document' | 'file' {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith('image/')) return 'photo';
  if (lower.startsWith('video/')) return 'video';
  if (
    lower === 'application/pdf' ||
    lower.startsWith('text/') ||
    lower.includes('word') ||
    lower.includes('sheet') ||
    lower.includes('presentation') ||
    lower.includes('json')
  ) {
    return 'document';
  }
  return 'file';
}

function sanitizeFileName(raw: string): string {
  const base = raw.split(/[/\\]/).pop() || 'vault-file';
  return base.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').trim().slice(0, 180) || 'vault-file';
}

const setupSchema = z.object({
  passcode: z.string().min(6).max(128),
  autoLockMinutes: z.number().int().min(5).max(60).optional(),
});

const unlockSchema = z.object({
  passcode: z.string().min(1).max(128),
});

const unlockRateLimiter = createRateLimiter({
  bucket: 'private_vault_unlock',
  windowMs: 15 * 60 * 1000,
  maxRequests: 12,
});

// GET /api/v1/vault/status
router.get(
  '/status',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [[cfg], rows] = await Promise.all([
        db
          .select({
            id: vaultConfigs.id,
            autoLockMinutes: vaultConfigs.autoLockMinutes,
            createdAt: vaultConfigs.createdAt,
          })
          .from(vaultConfigs)
          .where(and(eq(vaultConfigs.tenantId, tenantId), eq(vaultConfigs.userId, userId)))
          .limit(1),
        db
          .select({
            id: vaultFiles.id,
            category: vaultFiles.category,
            encryptedSizeBytes: vaultFiles.encryptedSizeBytes,
          })
          .from(vaultFiles)
          .where(and(eq(vaultFiles.tenantId, tenantId), eq(vaultFiles.ownerUserId, userId))),
      ]);

      const counts = { all: rows.length, photo: 0, video: 0, document: 0, file: 0 };
      let totalEncryptedBytes = 0;
      for (const r of rows) {
        totalEncryptedBytes += Number(r.encryptedSizeBytes);
        if (r.category === 'photo') counts.photo += 1;
        else if (r.category === 'video') counts.video += 1;
        else if (r.category === 'document') counts.document += 1;
        else counts.file += 1;
      }

      const activeSession = resolveVaultSession(req);

      res.json({
        configured: Boolean(cfg),
        unlocked: Boolean(activeSession),
        cipher: 'AES-256-GCM',
        kdf: 'Argon2id + scrypt key wrapping',
        autoLockMinutes: cfg?.autoLockMinutes ?? 15,
        counts,
        totalEncryptedBytes,
      });
    } catch (error) {
      console.error('Vault status failed:', error);
      res.status(500).json({ error: 'Failed to load Private Vault status.' });
    }
  },
);

// POST /api/v1/vault/setup
router.post(
  '/setup',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = setupSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Vault password must be at least 6 characters.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [existing] = await db
        .select({ id: vaultConfigs.id })
        .from(vaultConfigs)
        .where(and(eq(vaultConfigs.tenantId, tenantId), eq(vaultConfigs.userId, userId)))
        .limit(1);

      if (existing) {
        res.status(409).json({ error: 'Private Vault is already initialized for this workspace.' });
        return;
      }

      const kdfSalt = crypto.randomBytes(16).toString('hex');
      const vmk = crypto.randomBytes(32);
      const wrapped = wrapVaultKey(vmk, parsed.data.passcode, kdfSalt);
      const passcodeHash = hashPassword(parsed.data.passcode);
      const autoLockMinutes = parsed.data.autoLockMinutes ?? 15;

      await db.insert(vaultConfigs).values({
        tenantId,
        userId,
        passcodeHash,
        kdfSalt,
        wrappedKeyCiphertext: wrapped.wrappedKeyCiphertext,
        wrappedKeyIv: wrapped.wrappedKeyIv,
        wrappedKeyAuthTag: wrapped.wrappedKeyAuthTag,
        autoLockMinutes,
      });

      const session = createVaultSession(userId, tenantId, vmk, autoLockMinutes);

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: userId,
        action: 'vault.initialized',
        resourceType: 'vault',
        metadata: { cipher: 'AES-256-GCM', autoLockMinutes },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({
        configured: true,
        unlocked: true,
        vaultToken: session.vaultToken,
        expiresInSeconds: session.expiresInSeconds,
      });
    } catch (error) {
      console.error('Vault setup failed:', error);
      res.status(500).json({ error: 'Failed to initialize Private Vault.' });
    }
  },
);

// POST /api/v1/vault/unlock
router.post(
  '/unlock',
  unlockRateLimiter,
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = unlockSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Vault password is required.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [cfg] = await db
        .select()
        .from(vaultConfigs)
        .where(and(eq(vaultConfigs.tenantId, tenantId), eq(vaultConfigs.userId, userId)))
        .limit(1);

      if (!cfg) {
        res.status(404).json({ error: 'Private Vault has not been set up yet.' });
        return;
      }

      if (!verifyPassword(parsed.data.passcode, cfg.passcodeHash)) {
        res.status(401).json({ error: 'Incorrect Private Vault password.' });
        return;
      }

      const vmk = unwrapVaultKey(cfg, parsed.data.passcode);
      const session = createVaultSession(userId, tenantId, vmk, cfg.autoLockMinutes);

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: userId,
        action: 'vault.unlocked',
        resourceType: 'vault',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({
        unlocked: true,
        vaultToken: session.vaultToken,
        expiresInSeconds: session.expiresInSeconds,
      });
    } catch (error) {
      console.error('Vault unlock failed:', error);
      res.status(401).json({ error: 'Unable to unlock Private Vault.' });
    }
  },
);

// POST /api/v1/vault/lock
router.post(
  '/lock',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    const active = resolveVaultSession(req);
    if (active) {
      active.entry.vmk.fill(0);
      vaultSessions.delete(active.sid);
    }
    res.json({ unlocked: false });
  },
);

// GET /api/v1/vault/files
router.get(
  '/files',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const session = resolveVaultSession(req);
      if (!session) {
        res.status(423).json({ error: 'Private Vault is locked. Unlock with your vault password.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;
      const category = typeof req.query['category'] === 'string' ? req.query['category'] : 'all';
      const q = typeof req.query['q'] === 'string' ? req.query['q'].trim() : '';

      const conditions = [
        eq(vaultFiles.tenantId, tenantId),
        eq(vaultFiles.ownerUserId, userId),
      ];
      if (category && category !== 'all') {
        conditions.push(eq(vaultFiles.category, category));
      }
      if (q) {
        conditions.push(ilike(vaultFiles.name, `%${q}%`));
      }

      const rows = await db
        .select({
          id: vaultFiles.id,
          name: vaultFiles.name,
          mimeType: vaultFiles.mimeType,
          category: vaultFiles.category,
          originalSizeBytes: vaultFiles.originalSizeBytes,
          encryptedSizeBytes: vaultFiles.encryptedSizeBytes,
          sha256Checksum: vaultFiles.sha256Checksum,
          storageProvider: vaultFiles.storageProvider,
          createdAt: vaultFiles.createdAt,
        })
        .from(vaultFiles)
        .where(and(...conditions))
        .orderBy(desc(vaultFiles.createdAt))
        .limit(200);

      res.json({
        files: rows.map((r) => ({
          ...r,
          originalSizeBytes: Number(r.originalSizeBytes),
          encryptedSizeBytes: Number(r.encryptedSizeBytes),
          cipher: 'AES-256-GCM',
        })),
      });
    } catch (error) {
      console.error('List vault files failed:', error);
      res.status(500).json({ error: 'Failed to load Private Vault files.' });
    }
  },
);

// POST /api/v1/vault/upload (Streaming AES-256-GCM encryption into StorageAdapter)
router.post(
  '/upload',
  requireAuth,
  requireTenantAccess('files.upload'),
  async (req: AuthRequest, res: Response) => {
    try {
      const session = resolveVaultSession(req);
      if (!session) {
        res.status(423).json({ error: 'Private Vault is locked. Unlock before uploading.' });
        return;
      }

      const contentType = req.headers['content-type'] || '';
      if (!contentType.includes('multipart/form-data')) {
        res.status(400).json({ error: 'Vault uploads require multipart/form-data.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [sub] = await db
        .select({ maxFileSizeBytes: subscriptions.maxFileSizeBytes })
        .from(subscriptions)
        .where(eq(subscriptions.tenantId, tenantId))
        .limit(1);
      const maxFileSizeBytes = Number(sub?.maxFileSizeBytes ?? 524288000);
      const storageTarget = await resolveTenantStorageTarget(tenantId);

      const uploadedItems: Record<string, unknown>[] = [];
      const failedItems: { name: string; error: string }[] = [];
      const workPromises: Promise<void>[] = [];

      const bb = Busboy({
        headers: req.headers,
        limits: { files: 10, fileSize: maxFileSizeBytes },
      });

      bb.on('file', (_fieldName, fileStream, info) => {
        const cleanName = sanitizeFileName(info.filename || 'vault-item');
        const mimeType = info.mimeType || 'application/octet-stream';
        const category = classifyVaultCategory(mimeType);
        const vaultFileId = crypto.randomUUID();
        const fileIv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', session.entry.vmk, fileIv);
        const plainHash = crypto.createHash('sha256');
        let originalSizeBytes = 0;

        const encryptedPass = new PassThrough();

        fileStream.on('data', (chunk: Buffer) => {
          originalSizeBytes += chunk.length;
          plainHash.update(chunk);
        });

        fileStream.pipe(cipher).pipe(encryptedPass);

        const task = (async () => {
          try {
            const stored = await storageTarget.adapter.putStream({
              tenantId,
              fileId: vaultFileId,
              fileName: `${vaultFileId}.enc`,
              mimeType: 'application/octet-stream',
              stream: encryptedPass,
              maxBytes: maxFileSizeBytes + 1024 * 64,
              telegramConnectionId: storageTarget.telegramConnectionId ?? null,
              telegramDestinationId: storageTarget.telegramDestinationId ?? null,
              telegramChatId: storageTarget.telegramChatId ?? null,
            });

            const authTag = cipher.getAuthTag().toString('base64');
            const sha256Checksum = plainHash.digest('hex');

            const [created] = await db
              .insert(vaultFiles)
              .values({
                id: vaultFileId,
                tenantId,
                ownerUserId: userId,
                name: cleanName,
                mimeType,
                category,
                originalSizeBytes,
                encryptedSizeBytes: stored.sizeBytes,
                sha256Checksum,
                encryptionIv: fileIv.toString('base64'),
                encryptionAuthTag: authTag,
                storageProvider: stored.provider,
                telegramConnectionId: stored.telegramConnectionId ?? storageTarget.telegramConnectionId ?? null,
                telegramChatId: stored.telegramChatId ?? storageTarget.telegramChatId ?? null,
                telegramMessageId: stored.telegramMessageId ?? null,
                telegramFileId: stored.telegramFileId ?? stored.storageKey,
              })
              .returning();

            const meta = extractRequestMeta(req);
            await recordAuditLog({
              tenantId,
              actorUserId: userId,
              action: 'vault.file_encrypted',
              resourceType: 'vault_file',
              resourceId: created.id,
              metadata: {
                category,
                originalSizeBytes,
                encryptedSizeBytes: stored.sizeBytes,
                provider: stored.provider,
              },
              ipAddress: meta.ipAddress,
              userAgent: meta.userAgent,
            });

            uploadedItems.push({
              id: created.id,
              name: created.name,
              mimeType: created.mimeType,
              category: created.category,
              originalSizeBytes: Number(created.originalSizeBytes),
              encryptedSizeBytes: Number(created.encryptedSizeBytes),
              storageProvider: created.storageProvider,
              cipher: 'AES-256-GCM',
              createdAt: created.createdAt,
            });
          } catch (err) {
            fileStream.resume();
            failedItems.push({
              name: cleanName,
              error: err instanceof Error ? err.message : 'Encryption upload failed.',
            });
          }
        })();

        workPromises.push(task);
      });

      await new Promise<void>((resolve, reject) => {
        bb.on('close', resolve);
        bb.on('error', reject);
        req.pipe(bb);
      });
      await Promise.all(workPromises);

      if (uploadedItems.length === 0 && failedItems.length === 0) {
        res.status(400).json({ error: 'No files attached for Private Vault upload.' });
        return;
      }

      res.status(uploadedItems.length > 0 ? 201 : 400).json({
        uploaded: uploadedItems,
        failed: failedItems,
      });
    } catch (error) {
      console.error('Vault upload failed:', error);
      res.status(500).json({ error: 'Failed to encrypt and store Private Vault file.' });
    }
  },
);

// GET /api/v1/vault/files/:fileId/content (?inline=1)
router.get(
  '/files/:fileId/content',
  requireAuth,
  requireTenantAccess('files.download'),
  async (req: AuthRequest, res: Response) => {
    try {
      const session = resolveVaultSession(req);
      if (!session) {
        res.status(423).json({ error: 'Private Vault is locked.' });
        return;
      }

      const fileId = req.params['fileId'];
      if (!fileId || !UUID_REGEX.test(fileId)) {
        res.status(400).json({ error: 'Invalid vault file ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [vf] = await db
        .select()
        .from(vaultFiles)
        .where(
          and(
            eq(vaultFiles.id, fileId),
            eq(vaultFiles.tenantId, tenantId),
            eq(vaultFiles.ownerUserId, userId),
          ),
        )
        .limit(1);

      if (!vf) {
        res.status(404).json({ error: 'Encrypted file not found in Private Vault.' });
        return;
      }

      const adapter = getStorageAdapter(vf.storageProvider);
      const readHandle = await adapter.getReadStream({
        tenantId,
        fileId: vf.id,
        storageKey: vf.telegramFileId || `${tenantId}/${vf.id}.bin`,
        telegramConnectionId: vf.telegramConnectionId,
        telegramChatId: vf.telegramChatId,
        telegramMessageId: vf.telegramMessageId,
      });

      // Buffer + authenticate GCM authTag BEFORE sending decrypted bytes so tampered ciphertext never leaks
      const chunks: Buffer[] = [];
      for await (const chunk of readHandle.stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const ciphertextBuf = Buffer.concat(chunks);

      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        session.entry.vmk,
        Buffer.from(vf.encryptionIv, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(vf.encryptionAuthTag, 'base64'));

      let plaintext: Buffer;
      try {
        plaintext = Buffer.concat([decipher.update(ciphertextBuf), decipher.final()]);
      } catch {
        res.status(422).json({ error: 'AES-256-GCM integrity verification failed; file may be corrupted.' });
        return;
      }

      const wantsInline = req.query['inline'] === '1';
      const allowInline = wantsInline && SAFE_INLINE_MIMES.has(vf.mimeType.toLowerCase());
      const safeName = vf.name.replace(/["\\\r\n]/g, '_');

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', allowInline ? vf.mimeType : 'application/octet-stream');
      res.setHeader('Content-Length', String(plaintext.length));
      res.setHeader(
        'Content-Disposition',
        `${allowInline ? 'inline' : 'attachment'}; filename="${safeName}"`,
      );
      res.send(plaintext);
    } catch (error) {
      console.error('Vault decrypt failed:', error);
      res.status(500).json({ error: 'Failed to decrypt Private Vault file.' });
    }
  },
);

// DELETE /api/v1/vault/files/:fileId
router.delete(
  '/files/:fileId',
  requireAuth,
  requireTenantAccess('files.delete'),
  async (req: AuthRequest, res: Response) => {
    try {
      const session = resolveVaultSession(req);
      if (!session) {
        res.status(423).json({ error: 'Private Vault is locked.' });
        return;
      }

      const fileId = req.params['fileId'];
      if (!fileId || !UUID_REGEX.test(fileId)) {
        res.status(400).json({ error: 'Invalid vault file ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;

      const [vf] = await db
        .select()
        .from(vaultFiles)
        .where(
          and(
            eq(vaultFiles.id, fileId),
            eq(vaultFiles.tenantId, tenantId),
            eq(vaultFiles.ownerUserId, userId),
          ),
        )
        .limit(1);

      if (!vf) {
        res.status(404).json({ error: 'Encrypted file not found.' });
        return;
      }

      const adapter = getStorageAdapter(vf.storageProvider);
      await adapter
        .deleteObject({
          tenantId,
          fileId: vf.id,
          storageKey: vf.telegramFileId || `${tenantId}/${vf.id}.bin`,
          telegramConnectionId: vf.telegramConnectionId,
          telegramChatId: vf.telegramChatId,
          telegramMessageId: vf.telegramMessageId,
        })
        .catch(() => undefined);

      await db.delete(vaultFiles).where(eq(vaultFiles.id, vf.id));

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: userId,
        action: 'vault.file_deleted',
        resourceType: 'vault_file',
        resourceId: vf.id,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ success: true, fileId: vf.id });
    } catch (error) {
      console.error('Vault delete failed:', error);
      res.status(500).json({ error: 'Failed to delete Private Vault file.' });
    }
  },
);

export default router;
