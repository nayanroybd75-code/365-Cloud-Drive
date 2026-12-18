import { Router, type Response } from 'express';
import { and, count, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../../db/index.ts';
import {
  fileParts,
  files,
  fileVersions,
  subscriptions,
  telegramConnections,
  telegramStorageDestinations,
  tenants,
} from '../../../db/schema.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { createRateLimiter } from '../../middleware/rateLimit.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { recordAuditLog } from '../../services/auditService.ts';
import {
  getStorageAdapter,
  resolveTenantStorageTarget,
} from '../../storage/storageManager.ts';
import {
  getTelegramEngineConfig,
  telegramClientManager,
  TelegramConfigError,
  TelegramOperationalError,
} from '../../telegram/telegramClientManager.ts';
import { backgroundJobService } from '../../workers/jobQueue.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Strict rate limiters for Telegram OTP and 2FA authentication routes
const telegramAuthLimiter = createRateLimiter({
  bucket: 'telegram_auth',
  windowMs: 15 * 60 * 1000,
  maxRequests: 15,
});

const startAuthSchema = z.object({
  label: z.string().trim().min(2).max(100),
  scope: z.enum(['personal', 'company']).default('personal'),
  phoneNumber: z
    .string()
    .trim()
    .regex(/^\+[1-9]\d{6,15}$/, 'Use international E.164 format (e.g. +14155552671).'),
});

const verifyOtpSchema = z.object({
  otpCode: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/, 'Verification code must be 4–8 digits.'),
});

const verify2faSchema = z.object({
  password: z.string().min(1).max(256),
});

const createDestinationSchema = z.object({
  mode: z.enum(['link', 'create_channel']).default('link'),
  destinationType: z
    .enum(['saved_messages', 'private_channel', 'private_group'])
    .default('private_channel'),
  telegramChatId: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().min(2).max(128),
  about: z.string().trim().max(250).optional(),
  setAsDefault: z.boolean().default(true),
});

const scanFilesSchema = z.object({
  fileId: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(50).default(25),
});

function handleTelegramError(res: Response, err: unknown, fallbackMsg: string): void {
  if (err instanceof TelegramConfigError) {
    res.status(err.statusCode).json({ error: err.message, code: 'TELEGRAM_NOT_CONFIGURED' });
    return;
  }
  if (err instanceof TelegramOperationalError) {
    if (err.retryAfterSeconds) {
      res.setHeader('Retry-After', String(err.retryAfterSeconds));
    }
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      retryAfterSeconds: err.retryAfterSeconds,
    });
    return;
  }
  // Never log raw request bodies or secrets
  console.error('Telegram API route failure:', err instanceof Error ? err.message : 'Unknown error');
  res.status(500).json({ error: fallbackMsg });
}

// GET /api/v1/telegram/status — Engine status, active storage routing, quota, and telemetry
router.get(
  '/status',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;
      const cfg = getTelegramEngineConfig();
      const activeTarget = await resolveTenantStorageTarget(tenantId);

      const [sub] = await db
        .select({ maxTelegramAccounts: subscriptions.maxTelegramAccounts })
        .from(subscriptions)
        .where(eq(subscriptions.tenantId, tenantId))
        .limit(1);
      const [tenantRow] = await db
        .select({ maxTelegramAccounts: tenants.maxTelegramAccounts })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);

      const connections = await db
        .select({ id: telegramConnections.id, status: telegramConnections.status })
        .from(telegramConnections)
        .where(eq(telegramConnections.tenantId, tenantId));

      const [telegramFilesCount] = await db
        .select({ total: count(files.id) })
        .from(files)
        .where(
          and(
            eq(files.tenantId, tenantId),
            eq(files.storageProvider, 'telegram'),
            isNull(files.deletedAt),
          ),
        );

      const [stagedFilesCount] = await db
        .select({ total: count(files.id) })
        .from(files)
        .where(
          and(
            eq(files.tenantId, tenantId),
            eq(files.storageProvider, 'local_staging'),
            isNull(files.deletedAt),
          ),
        );

      const [missingFilesCount] = await db
        .select({ total: count(files.id) })
        .from(files)
        .where(
          and(
            eq(files.tenantId, tenantId),
            eq(files.uploadStatus, 'missing'),
            isNull(files.deletedAt),
          ),
        );

      const connectedCount = connections.filter((c) => c.status === 'connected').length;

      res.json({
        engine: {
          configured: cfg.configured,
          protocol: cfg.protocol,
          chunkThresholdBytes: cfg.chunkThresholdBytes,
          maxSinglePartBytes: cfg.maxSinglePartBytes,
          sessionEncryption: 'AES-256-GCM',
        },
        activeStorage: {
          provider: activeTarget.provider,
          connectionId: activeTarget.telegramConnectionId ?? null,
          connectionLabel: activeTarget.connectionLabel ?? null,
          destinationId: activeTarget.telegramDestinationId ?? null,
          destinationTitle: activeTarget.destinationTitle ?? null,
          chatId: activeTarget.telegramChatId ?? null,
        },
        quota: {
          connectedAccounts: connectedCount,
          totalAccounts: connections.length,
          maxTelegramAccounts: sub?.maxTelegramAccounts ?? tenantRow?.maxTelegramAccounts ?? 1,
        },
        filesSummary: {
          telegramStoredFiles: Number(telegramFilesCount?.total ?? 0),
          stagedFiles: Number(stagedFilesCount?.total ?? 0),
          missingFiles: Number(missingFilesCount?.total ?? 0),
        },
        telemetry: telegramClientManager.getTenantTelemetry(connections.map((c) => c.id)),
      });
    } catch (error) {
      handleTelegramError(res, error, 'Failed to load Telegram engine status.');
    }
  },
);

// GET /api/v1/telegram/connections — Sanitized list of tenant connections + destinations
router.get(
  '/connections',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;

      // Explicitly project ONLY safe fields (NEVER encryptedSession, sessionIv, sessionAuthTag)
      const connections = await db
        .select({
          id: telegramConnections.id,
          label: telegramConnections.label,
          scope: telegramConnections.scope,
          phoneMasked: telegramConnections.phoneMasked,
          telegramUserId: telegramConnections.telegramUserId,
          username: telegramConnections.username,
          status: telegramConnections.status,
          lastVerifiedAt: telegramConnections.lastVerifiedAt,
          lastError: telegramConnections.lastError,
          createdAt: telegramConnections.createdAt,
          updatedAt: telegramConnections.updatedAt,
        })
        .from(telegramConnections)
        .where(eq(telegramConnections.tenantId, tenantId))
        .orderBy(desc(telegramConnections.createdAt));

      const destinations = await db
        .select()
        .from(telegramStorageDestinations)
        .where(eq(telegramStorageDestinations.tenantId, tenantId))
        .orderBy(desc(telegramStorageDestinations.isDefault), desc(telegramStorageDestinations.createdAt));

      const fileCounts = await db
        .select({
          telegramConnectionId: files.telegramConnectionId,
          total: count(files.id),
        })
        .from(files)
        .where(and(eq(files.tenantId, tenantId), isNull(files.deletedAt)))
        .groupBy(files.telegramConnectionId);

      const countMap = new Map<string, number>();
      for (const row of fileCounts) {
        if (row.telegramConnectionId) {
          countMap.set(row.telegramConnectionId, Number(row.total));
        }
      }

      const destByConn = new Map<string, typeof destinations>();
      for (const d of destinations) {
        const list = destByConn.get(d.telegramConnectionId) ?? [];
        list.push(d);
        destByConn.set(d.telegramConnectionId, list);
      }

      const stagedFiles = await db
        .select({
          id: files.id,
          name: files.name,
          sizeBytes: files.sizeBytes,
          mimeType: files.mimeType,
          uploadStatus: files.uploadStatus,
          updatedAt: files.updatedAt,
        })
        .from(files)
        .where(
          and(
            eq(files.tenantId, tenantId),
            eq(files.storageProvider, 'local_staging'),
            isNull(files.deletedAt),
          ),
        )
        .orderBy(desc(files.updatedAt))
        .limit(20);

      res.json({
        connections: connections.map((c) => ({
          ...c,
          storedFilesCount: countMap.get(c.id) ?? 0,
          destinations: destByConn.get(c.id) ?? [],
          telemetry: telegramClientManager.getConnectionTelemetry(c.id),
        })),
        stagedFiles: stagedFiles.map((f) => ({ ...f, sizeBytes: Number(f.sizeBytes) })),
      });
    } catch (error) {
      handleTelegramError(res, error, 'Failed to list Telegram storage connections.');
    }
  },
);

// POST /api/v1/telegram/connections/start — Step 1: Send Telegram MTProto OTP
router.post(
  '/connections/start',
  telegramAuthLimiter,
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const parsed = startAuthSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid phone number or account details.',
      });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;
    const userId = req.authUser!.id;

    try {
      const result = await telegramClientManager.startPhoneAuth({
        tenantId,
        userId,
        label: parsed.data.label,
        scope: parsed.data.scope,
        phoneNumber: parsed.data.phoneNumber,
      });

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: userId,
        action: 'telegram.auth_started',
        resourceType: 'telegram_connection',
        resourceId: result.connectionId,
        metadata: {
          label: parsed.data.label,
          scope: parsed.data.scope,
          phoneMasked: result.phoneMasked,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json(result);
    } catch (error) {
      handleTelegramError(res, error, 'Could not initiate Telegram phone verification.');
    }
  },
);

// POST /api/v1/telegram/connections/:connectionId/verify-otp — Step 2: Verify OTP
router.post(
  '/connections/:connectionId/verify-otp',
  telegramAuthLimiter,
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const connectionId = req.params['connectionId'];
    if (!connectionId || !UUID_REGEX.test(connectionId)) {
      res.status(400).json({ error: 'Invalid Telegram connection ID.' });
      return;
    }

    const parsed = verifyOtpSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid verification code.',
      });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;
    const userId = req.authUser!.id;

    try {
      const result = await telegramClientManager.verifyOtpCode({
        tenantId,
        userId,
        connectionId,
        otpCode: parsed.data.otpCode,
      });

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: userId,
        action: result.status === 'connected' ? 'telegram.connected' : 'telegram.2fa_required',
        resourceType: 'telegram_connection',
        resourceId: connectionId,
        metadata: { status: result.status },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json(result);
    } catch (error) {
      handleTelegramError(res, error, 'Failed to verify Telegram login code.');
    }
  },
);

// POST /api/v1/telegram/connections/:connectionId/verify-2fa — Step 3: Two-Step Verification SRP
router.post(
  '/connections/:connectionId/verify-2fa',
  telegramAuthLimiter,
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const connectionId = req.params['connectionId'];
    if (!connectionId || !UUID_REGEX.test(connectionId)) {
      res.status(400).json({ error: 'Invalid Telegram connection ID.' });
      return;
    }

    const parsed = verify2faSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Two-Step Verification password is required.' });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;
    const userId = req.authUser!.id;

    try {
      const result = await telegramClientManager.verifyTwoFactorPassword({
        tenantId,
        userId,
        connectionId,
        password: parsed.data.password,
      });

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: userId,
        action: 'telegram.connected',
        resourceType: 'telegram_connection',
        resourceId: connectionId,
        metadata: { status: 'connected', twoFactorVerified: true },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json(result);
    } catch (error) {
      handleTelegramError(res, error, 'Failed to complete Telegram Two-Step Verification.');
    }
  },
);

// POST /api/v1/telegram/connections/:connectionId/cancel — Cancel pending OTP/2FA login
router.post(
  '/connections/:connectionId/cancel',
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const connectionId = req.params['connectionId'];
    if (!connectionId || !UUID_REGEX.test(connectionId)) {
      res.status(400).json({ error: 'Invalid Telegram connection ID.' });
      return;
    }

    try {
      await telegramClientManager.cancelPendingAuth(req.tenantContext!.tenantId, connectionId);
      res.json({ success: true, connectionId });
    } catch (error) {
      handleTelegramError(res, error, 'Failed to cancel pending Telegram login.');
    }
  },
);

// POST /api/v1/telegram/connections/:connectionId/health — Verify live MTProto session & destinations
router.post(
  '/connections/:connectionId/health',
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const connectionId = req.params['connectionId'];
    if (!connectionId || !UUID_REGEX.test(connectionId)) {
      res.status(400).json({ error: 'Invalid Telegram connection ID.' });
      return;
    }

    try {
      const report = await telegramClientManager.checkConnectionHealth(
        req.tenantContext!.tenantId,
        connectionId,
      );
      res.json(report);
    } catch (error) {
      handleTelegramError(res, error, 'Telegram connection health check failed.');
    }
  },
);

// GET /api/v1/telegram/connections/:connectionId/dialogs — List available channels/groups/Saved Messages
router.get(
  '/connections/:connectionId/dialogs',
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const connectionId = req.params['connectionId'];
    if (!connectionId || !UUID_REGEX.test(connectionId)) {
      res.status(400).json({ error: 'Invalid Telegram connection ID.' });
      return;
    }

    try {
      const dialogs = await telegramClientManager.listAvailableDialogs(
        req.tenantContext!.tenantId,
        connectionId,
      );
      res.json({ dialogs });
    } catch (error) {
      handleTelegramError(res, error, 'Failed to load Telegram chats for this account.');
    }
  },
);

// POST /api/v1/telegram/connections/:connectionId/destinations — Add or create storage destination
router.post(
  '/connections/:connectionId/destinations',
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const connectionId = req.params['connectionId'];
    if (!connectionId || !UUID_REGEX.test(connectionId)) {
      res.status(400).json({ error: 'Invalid Telegram connection ID.' });
      return;
    }

    const parsed = createDestinationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid storage destination parameters.',
      });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;

    try {
      const [conn] = await db
        .select({ id: telegramConnections.id, status: telegramConnections.status })
        .from(telegramConnections)
        .where(
          and(
            eq(telegramConnections.id, connectionId),
            eq(telegramConnections.tenantId, tenantId),
          ),
        )
        .limit(1);

      if (!conn) {
        res.status(404).json({ error: 'Telegram connection not found in this workspace.' });
        return;
      }

      let chatId = parsed.data.telegramChatId || 'me';
      let title = parsed.data.title;
      let destType = parsed.data.destinationType;

      if (parsed.data.mode === 'create_channel') {
        const createdChannel = await telegramClientManager.createPrivateStorageChannel({
          tenantId,
          connectionId,
          title: parsed.data.title,
          about: parsed.data.about,
        });
        chatId = createdChannel.chatId;
        title = createdChannel.title;
        destType = 'private_channel';
      } else if (parsed.data.destinationType === 'saved_messages') {
        chatId = 'me';
      } else if (!parsed.data.telegramChatId) {
        res.status(400).json({ error: 'A Telegram chat or channel ID is required when linking an existing destination.' });
        return;
      }

      if (parsed.data.setAsDefault) {
        await db
          .update(telegramStorageDestinations)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(eq(telegramStorageDestinations.tenantId, tenantId));
      }

      const [destination] = await db
        .insert(telegramStorageDestinations)
        .values({
          tenantId,
          telegramConnectionId: connectionId,
          destinationType: destType,
          telegramChatId: chatId,
          title,
          isDefault: parsed.data.setAsDefault,
          isHealthy: conn.status === 'connected',
          lastCheckedAt: new Date(),
        })
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'telegram.destination_added',
        resourceType: 'telegram_destination',
        resourceId: destination.id,
        metadata: {
          title: destination.title,
          destinationType: destination.destinationType,
          isDefault: destination.isDefault,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({ destination });
    } catch (error) {
      handleTelegramError(res, error, 'Failed to configure Telegram storage destination.');
    }
  },
);

// PATCH /api/v1/telegram/destinations/:destinationId/default — Set workspace default upload destination
router.patch(
  '/destinations/:destinationId/default',
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const destinationId = req.params['destinationId'];
    if (!destinationId || !UUID_REGEX.test(destinationId)) {
      res.status(400).json({ error: 'Invalid destination ID.' });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;

    try {
      const [existing] = await db
        .select()
        .from(telegramStorageDestinations)
        .where(
          and(
            eq(telegramStorageDestinations.id, destinationId),
            eq(telegramStorageDestinations.tenantId, tenantId),
          ),
        )
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Storage destination not found in this workspace.' });
        return;
      }

      await db
        .update(telegramStorageDestinations)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(eq(telegramStorageDestinations.tenantId, tenantId));

      const [updated] = await db
        .update(telegramStorageDestinations)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(eq(telegramStorageDestinations.id, existing.id))
        .returning();

      res.json({ destination: updated });
    } catch (error) {
      handleTelegramError(res, error, 'Failed to update default storage destination.');
    }
  },
);

// DELETE /api/v1/telegram/destinations/:destinationId — Remove a storage destination
router.delete(
  '/destinations/:destinationId',
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const destinationId = req.params['destinationId'];
    if (!destinationId || !UUID_REGEX.test(destinationId)) {
      res.status(400).json({ error: 'Invalid destination ID.' });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;

    try {
      const [deleted] = await db
        .delete(telegramStorageDestinations)
        .where(
          and(
            eq(telegramStorageDestinations.id, destinationId),
            eq(telegramStorageDestinations.tenantId, tenantId),
          ),
        )
        .returning({ id: telegramStorageDestinations.id });

      if (!deleted) {
        res.status(404).json({ error: 'Storage destination not found.' });
        return;
      }

      res.json({ success: true, destinationId: deleted.id });
    } catch (error) {
      handleTelegramError(res, error, 'Failed to remove storage destination.');
    }
  },
);

// POST /api/v1/telegram/connections/:connectionId/disconnect — Revoke Telegram session & wipe ciphertext
router.post(
  '/connections/:connectionId/disconnect',
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const connectionId = req.params['connectionId'];
    if (!connectionId || !UUID_REGEX.test(connectionId)) {
      res.status(400).json({ error: 'Invalid Telegram connection ID.' });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;

    try {
      const [existing] = await db
        .select({ id: telegramConnections.id, label: telegramConnections.label })
        .from(telegramConnections)
        .where(
          and(
            eq(telegramConnections.id, connectionId),
            eq(telegramConnections.tenantId, tenantId),
          ),
        )
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Telegram connection not found in this workspace.' });
        return;
      }

      const result = await telegramClientManager.disconnectAndRevoke(tenantId, connectionId);

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'telegram.disconnected',
        resourceType: 'telegram_connection',
        resourceId: connectionId,
        metadata: { label: existing.label, remoteRevoked: result.remoteRevoked },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({
        success: true,
        connectionId,
        status: 'disconnected',
        remoteRevoked: result.remoteRevoked,
      });
    } catch (error) {
      handleTelegramError(res, error, 'Failed to disconnect Telegram session.');
    }
  },
);

// DELETE /api/v1/telegram/connections/:connectionId — Delete a disconnected/error connection record
router.delete(
  '/connections/:connectionId',
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const connectionId = req.params['connectionId'];
    if (!connectionId || !UUID_REGEX.test(connectionId)) {
      res.status(400).json({ error: 'Invalid Telegram connection ID.' });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;

    try {
      const [existing] = await db
        .select({ id: telegramConnections.id, status: telegramConnections.status })
        .from(telegramConnections)
        .where(
          and(
            eq(telegramConnections.id, connectionId),
            eq(telegramConnections.tenantId, tenantId),
          ),
        )
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Telegram connection not found.' });
        return;
      }

      if (existing.status === 'connected') {
        res.status(409).json({
          error: 'Disconnect and revoke the active Telegram session before removing this record.',
        });
        return;
      }

      await telegramClientManager.cancelPendingAuth(tenantId, connectionId);
      await db
        .delete(telegramConnections)
        .where(
          and(
            eq(telegramConnections.id, connectionId),
            eq(telegramConnections.tenantId, tenantId),
          ),
        );

      res.json({ success: true, connectionId });
    } catch (error) {
      handleTelegramError(res, error, 'Failed to delete Telegram connection record.');
    }
  },
);

// POST /api/v1/telegram/files/scan — Detect missing or inaccessible Telegram file references
router.post(
  '/files/scan',
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const parsed = scanFilesSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid scan request.' });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;

    try {
      const targetFiles = parsed.data.fileId
        ? await db
            .select({ id: files.id, name: files.name, storageProvider: files.storageProvider })
            .from(files)
            .where(
              and(
                eq(files.tenantId, tenantId),
                eq(files.id, parsed.data.fileId),
                isNull(files.deletedAt),
              ),
            )
            .limit(1)
        : await db
            .select({ id: files.id, name: files.name, storageProvider: files.storageProvider })
            .from(files)
            .where(
              and(
                eq(files.tenantId, tenantId),
                eq(files.storageProvider, 'telegram'),
                isNull(files.deletedAt),
              ),
            )
            .orderBy(desc(files.updatedAt))
            .limit(parsed.data.limit);

      const results = [];
      let verifiedCount = 0;
      let missingCount = 0;

      for (const f of targetFiles) {
        const report = await backgroundJobService.verifyFileIntegrity(tenantId, f.id);
        if (report) {
          results.push(report);
          if (report.verified) {
            verifiedCount += 1;
          } else {
            missingCount += 1;
          }
        }
      }

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'telegram.references_scanned',
        resourceType: 'workspace',
        metadata: {
          scannedCount: results.length,
          verifiedCount,
          missingCount,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({
        scannedAt: new Date().toISOString(),
        scannedCount: results.length,
        verifiedCount,
        missingCount,
        results,
      });
    } catch (error) {
      handleTelegramError(res, error, 'Failed to scan Telegram storage references.');
    }
  },
);

// POST /api/v1/telegram/files/:fileId/sync-to-telegram — Promote local_staging file into Telegram
router.post(
  '/files/:fileId/sync-to-telegram',
  requireAuth,
  requireTenantAccess('storage.manage'),
  async (req: AuthRequest, res: Response) => {
    const fileId = req.params['fileId'];
    if (!fileId || !UUID_REGEX.test(fileId)) {
      res.status(400).json({ error: 'Invalid file ID.' });
      return;
    }

    const tenantId = req.tenantContext!.tenantId;
    const userId = req.authUser!.id;

    try {
      const target = await resolveTenantStorageTarget(tenantId);
      if (target.provider !== 'telegram' || !target.telegramConnectionId || !target.telegramChatId) {
        res.status(409).json({
          error:
            'Connect a Telegram account with a healthy storage destination before syncing staged files.',
        });
        return;
      }

      const [fileRow] = await db
        .select()
        .from(files)
        .where(and(eq(files.id, fileId), eq(files.tenantId, tenantId), isNull(files.deletedAt)))
        .limit(1);

      if (!fileRow) {
        res.status(404).json({ error: 'File not found in this workspace.' });
        return;
      }

      if (fileRow.storageProvider === 'telegram') {
        res.json({
          alreadySynced: true,
          file: { ...fileRow, sizeBytes: Number(fileRow.sizeBytes) },
        });
        return;
      }

      const stagingAdapter = getStorageAdapter('local_staging');
      const tgAdapter = getStorageAdapter('telegram');
      const oldStorageKey = fileRow.telegramFileId || `${tenantId}/${fileRow.id}.bin`;

      const job = await backgroundJobService.createUploadJob({
        tenantId,
        fileId: fileRow.id,
        userId,
        totalBytes: Number(fileRow.sizeBytes),
        telegramConnectionId: target.telegramConnectionId,
      });

      try {
        const readHandle = await stagingAdapter.getReadStream({
          tenantId,
          fileId: fileRow.id,
          storageKey: oldStorageKey,
        });

        const stored = await tgAdapter.putStream({
          tenantId,
          fileId: fileRow.id,
          stream: readHandle.stream,
          maxBytes: Math.max(Number(fileRow.sizeBytes) + 1024, 1024 * 1024),
          fileName: fileRow.name,
          mimeType: fileRow.mimeType,
          telegramConnectionId: target.telegramConnectionId,
          telegramDestinationId: target.telegramDestinationId,
          telegramChatId: target.telegramChatId,
        });

        const [updated] = await db
          .update(files)
          .set({
            storageProvider: 'telegram',
            telegramConnectionId: target.telegramConnectionId,
            telegramDestinationId: target.telegramDestinationId ?? null,
            telegramChatId: target.telegramChatId,
            telegramMessageId: stored.telegramMessageId ?? null,
            telegramFileId: stored.telegramFileId ?? stored.storageKey,
            sha256Checksum: stored.sha256Checksum,
            uploadStatus: 'completed',
            currentVersion: fileRow.currentVersion + 1,
            updatedAt: new Date(),
          })
          .where(eq(files.id, fileRow.id))
          .returning();

        if (stored.parts && stored.parts.length > 0) {
          await db.delete(fileParts).where(eq(fileParts.fileId, fileRow.id));
          await db.insert(fileParts).values(
            stored.parts.map((p) => ({
              tenantId,
              fileId: fileRow.id,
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
          fileId: fileRow.id,
          versionNumber: updated.currentVersion,
          sizeBytes: stored.sizeBytes,
          sha256Checksum: stored.sha256Checksum,
          telegramMessageId: stored.telegramMessageId ?? null,
          telegramFileId: stored.telegramFileId ?? stored.storageKey,
          uploadedByUserId: userId,
          changeNote: `Synced to Telegram destination (${target.destinationTitle || target.telegramChatId})`,
        });

        await backgroundJobService.completeUploadJob(job.id, stored.sizeBytes);

        // Remove temporary local staging copy now that Telegram holds the verified binary
        await stagingAdapter
          .deleteObject({
            tenantId,
            fileId: fileRow.id,
            storageKey: oldStorageKey,
          })
          .catch(() => undefined);

        const meta = extractRequestMeta(req);
        await recordAuditLog({
          tenantId,
          actorUserId: userId,
          action: 'telegram.file_synced',
          resourceType: 'file',
          resourceId: fileRow.id,
          metadata: {
            name: fileRow.name,
            parts: stored.parts?.length ?? 1,
            destinationTitle: target.destinationTitle ?? null,
          },
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        });

        res.json({
          synced: true,
          file: { ...updated, sizeBytes: Number(updated.sizeBytes) },
          partsCount: stored.parts?.length ?? 1,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Telegram sync failed.';
        await backgroundJobService.failUploadJob(job.id, msg).catch(() => undefined);
        throw err;
      }
    } catch (error) {
      handleTelegramError(res, error, 'Failed to sync staged file to Telegram.');
    }
  },
);

export default router;
