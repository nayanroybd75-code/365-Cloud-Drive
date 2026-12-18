import { and, count, eq, ne } from 'drizzle-orm';
import { Api, Logger, TelegramClient, password as tgPassword, sessions } from 'telegram';
import { LogLevel } from 'telegram/extensions/Logger.js';
import { db } from '../../db/index.ts';
import {
  subscriptions,
  telegramConnections,
  telegramStorageDestinations,
  tenants,
} from '../../db/schema.ts';
import {
  decryptSensitiveData,
  encryptSensitiveData,
  maskPhoneNumber,
} from '../security/crypto.ts';

const { StringSession } = sessions;

const PENDING_AUTH_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_CHUNK_THRESHOLD_BYTES = 50 * 1024 * 1024; // 50 MiB per Telegram document part
const MAX_SINGLE_PART_BYTES = 1900 * 1024 * 1024; // Safe ceiling under Telegram's 2 GiB standard limit

export class TelegramConfigError extends Error {
  readonly statusCode = 503;
  constructor(message: string) {
    super(message);
    this.name = 'TelegramConfigError';
  }
}

export class TelegramOperationalError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(message: string, statusCode = 400, code = 'TELEGRAM_ERROR', retryAfterSeconds?: number) {
    super(message);
    this.name = 'TelegramOperationalError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface TelegramEngineConfig {
  configured: boolean;
  protocol: string;
  apiId: number | null;
  apiHash: string | null;
  chunkThresholdBytes: number;
  maxSinglePartBytes: number;
}

export interface ConnectionTelemetry {
  connectionId: string;
  totalOperations: number;
  errorCount: number;
  floodWaitCount: number;
  rateLimitedUntil: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastOperationAt: string | null;
}

interface PendingTelegramAuth {
  connectionId: string;
  tenantId: string;
  userId: string;
  phoneNumber: string; // Stored strictly in RAM during 10-min handshake, never logged or saved
  phoneCodeHash: string;
  client: TelegramClient;
  expiresAt: number;
}

export function getTelegramEngineConfig(): TelegramEngineConfig {
  const rawId = process.env['TELEGRAM_API_ID']?.trim();
  const rawHash = process.env['TELEGRAM_API_HASH']?.trim();
  const parsedId = rawId ? Number(rawId) : NaN;
  const configured = Number.isInteger(parsedId) && parsedId > 0 && Boolean(rawHash && rawHash.length >= 16);

  const envChunk = Number(process.env['TELEGRAM_CHUNK_THRESHOLD_BYTES']);
  const chunkThresholdBytes =
    Number.isFinite(envChunk) && envChunk >= 1024 * 1024 && envChunk <= MAX_SINGLE_PART_BYTES
      ? Math.floor(envChunk)
      : DEFAULT_CHUNK_THRESHOLD_BYTES;

  return {
    configured,
    protocol: 'MTProto v2 (GramJS)',
    apiId: configured ? parsedId : null,
    apiHash: configured ? rawHash! : null,
    chunkThresholdBytes,
    maxSinglePartBytes: MAX_SINGLE_PART_BYTES,
  };
}

export function parseTelegramError(err: unknown): {
  code: string;
  message: string;
  statusCode: number;
  retryAfterSeconds?: number;
} {
  const rawMsg = err instanceof Error ? err.message : String(err ?? 'Unknown Telegram error');
  const errObj = err as { errorMessage?: string; seconds?: number; code?: number };
  const rpcCode = (errObj?.errorMessage || '').toUpperCase();

  if (rpcCode.includes('FLOOD_WAIT') || /FLOOD_WAIT_(\d+)/i.test(rawMsg)) {
    const match = rawMsg.match(/FLOOD_WAIT_(\d+)/i);
    const seconds = Number(errObj?.seconds || match?.[1] || 30);
    return {
      code: 'FLOOD_WAIT',
      message: `Telegram rate limit active. Please wait ${seconds} seconds before retrying.`,
      statusCode: 429,
      retryAfterSeconds: seconds,
    };
  }

  if (rpcCode === 'SESSION_PASSWORD_NEEDED' || rawMsg.includes('SESSION_PASSWORD_NEEDED')) {
    return {
      code: 'SESSION_PASSWORD_NEEDED',
      message: 'Telegram Two-Step Verification password is required to complete sign-in.',
      statusCode: 200,
    };
  }

  if (rpcCode === 'PHONE_NUMBER_INVALID' || rawMsg.includes('PHONE_NUMBER_INVALID')) {
    return {
      code: 'PHONE_NUMBER_INVALID',
      message: 'The phone number format was rejected by Telegram. Use international E.164 format (e.g. +14155552671).',
      statusCode: 400,
    };
  }

  if (rpcCode === 'PHONE_CODE_INVALID' || rawMsg.includes('PHONE_CODE_INVALID')) {
    return {
      code: 'PHONE_CODE_INVALID',
      message: 'The verification code is invalid. Please double-check the code sent by Telegram.',
      statusCode: 400,
    };
  }

  if (rpcCode === 'PHONE_CODE_EXPIRED' || rawMsg.includes('PHONE_CODE_EXPIRED')) {
    return {
      code: 'PHONE_CODE_EXPIRED',
      message: 'The verification code has expired. Please start a new connection request.',
      statusCode: 400,
    };
  }

  if (rpcCode === 'PASSWORD_HASH_INVALID' || rawMsg.includes('PASSWORD_HASH_INVALID')) {
    return {
      code: 'PASSWORD_HASH_INVALID',
      message: 'Incorrect Telegram Two-Step Verification password.',
      statusCode: 400,
    };
  }

  if (
    rpcCode === 'AUTH_KEY_UNREGISTERED' ||
    rpcCode === 'SESSION_REVOKED' ||
    rpcCode === 'USER_DEACTIVATED_BAN' ||
    rawMsg.includes('AUTH_KEY_UNREGISTERED') ||
    rawMsg.includes('SESSION_REVOKED')
  ) {
    return {
      code: 'SESSION_REVOKED',
      message: 'Telegram session is no longer valid or was terminated in Telegram settings. Please reconnect.',
      statusCode: 401,
    };
  }

  if (rpcCode === 'CHANNEL_PRIVATE' || rpcCode === 'CHAT_WRITE_FORBIDDEN') {
    return {
      code: rpcCode,
      message: 'The connected Telegram account does not have write access to this storage destination.',
      statusCode: 403,
    };
  }

  if (rpcCode === 'API_ID_INVALID' || rawMsg.includes('API_ID_INVALID')) {
    return {
      code: 'API_ID_INVALID',
      message: 'Server TELEGRAM_API_ID or TELEGRAM_API_HASH is invalid.',
      statusCode: 503,
    };
  }

  return {
    code: rpcCode || 'TELEGRAM_RPC_ERROR',
    message: 'Telegram MTProto operation failed. Please verify account health and try again.',
    statusCode: 502,
  };
}

function createSilentLogger(): Logger {
  return new Logger(LogLevel.NONE);
}

class TelegramClientManager {
  private readonly pendingAuths = new Map<string, PendingTelegramAuth>();
  private readonly activeClients = new Map<string, TelegramClient>();
  private readonly telemetry = new Map<string, ConnectionTelemetry>();

  private getOrCreateTelemetry(connectionId: string): ConnectionTelemetry {
    let record = this.telemetry.get(connectionId);
    if (!record) {
      record = {
        connectionId,
        totalOperations: 0,
        errorCount: 0,
        floodWaitCount: 0,
        rateLimitedUntil: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        lastOperationAt: null,
      };
      this.telemetry.set(connectionId, record);
    }
    return record;
  }

  recordSuccess(connectionId: string): void {
    const rec = this.getOrCreateTelemetry(connectionId);
    rec.totalOperations += 1;
    rec.lastOperationAt = new Date().toISOString();
    if (rec.rateLimitedUntil && Date.parse(rec.rateLimitedUntil) <= Date.now()) {
      rec.rateLimitedUntil = null;
    }
  }

  recordError(connectionId: string, err: unknown): ReturnType<typeof parseTelegramError> {
    const parsed = parseTelegramError(err);
    const rec = this.getOrCreateTelemetry(connectionId);
    rec.totalOperations += 1;
    rec.errorCount += 1;
    rec.lastErrorCode = parsed.code;
    rec.lastErrorMessage = parsed.message;
    rec.lastOperationAt = new Date().toISOString();
    if (parsed.code === 'FLOOD_WAIT' && parsed.retryAfterSeconds) {
      rec.floodWaitCount += 1;
      rec.rateLimitedUntil = new Date(Date.now() + parsed.retryAfterSeconds * 1000).toISOString();
    }
    return parsed;
  }

  getConnectionTelemetry(connectionId: string): ConnectionTelemetry {
    return { ...this.getOrCreateTelemetry(connectionId) };
  }

  getTenantTelemetry(connectionIds: string[]): ConnectionTelemetry[] {
    return connectionIds.map((id) => this.getConnectionTelemetry(id));
  }

  private async cleanupExpiredPending(): Promise<void> {
    const now = Date.now();
    for (const [id, entry] of this.pendingAuths.entries()) {
      if (entry.expiresAt <= now) {
        this.pendingAuths.delete(id);
        await entry.client.disconnect().catch(() => undefined);
      }
    }
  }

  private requireConfigured(): { apiId: number; apiHash: string } {
    const cfg = getTelegramEngineConfig();
    if (!cfg.configured || !cfg.apiId || !cfg.apiHash) {
      throw new TelegramConfigError(
        'Telegram MTProto credentials are not configured on this server. Set TELEGRAM_API_ID and TELEGRAM_API_HASH from https://my.telegram.org in server environment secrets.',
      );
    }
    return { apiId: cfg.apiId, apiHash: cfg.apiHash };
  }

  async startPhoneAuth(params: {
    tenantId: string;
    userId: string;
    label: string;
    scope: 'personal' | 'company';
    phoneNumber: string;
  }): Promise<{
    connectionId: string;
    status: 'pending_otp';
    phoneMasked: string;
    isCodeViaApp: boolean;
  }> {
    await this.cleanupExpiredPending();
    const { apiId, apiHash } = this.requireConfigured();

    // Enforce workspace Telegram account quota
    const [sub] = await db
      .select({ maxTelegramAccounts: subscriptions.maxTelegramAccounts })
      .from(subscriptions)
      .where(eq(subscriptions.tenantId, params.tenantId))
      .limit(1);
    const [tenantRow] = await db
      .select({ maxTelegramAccounts: tenants.maxTelegramAccounts })
      .from(tenants)
      .where(eq(tenants.id, params.tenantId))
      .limit(1);

    const maxAllowed = sub?.maxTelegramAccounts ?? tenantRow?.maxTelegramAccounts ?? 1;

    const [activeCountRow] = await db
      .select({ total: count(telegramConnections.id) })
      .from(telegramConnections)
      .where(
        and(
          eq(telegramConnections.tenantId, params.tenantId),
          ne(telegramConnections.status, 'disconnected'),
        ),
      );

    if (Number(activeCountRow?.total ?? 0) >= maxAllowed) {
      throw new TelegramOperationalError(
        `Workspace limit reached: maximum ${maxAllowed} active Telegram storage account${maxAllowed === 1 ? '' : 's'} allowed on this plan.`,
        403,
        'QUOTA_EXCEEDED',
      );
    }

    const phoneMasked = maskPhoneNumber(params.phoneNumber);
    const [conn] = await db
      .insert(telegramConnections)
      .values({
        tenantId: params.tenantId,
        userId: params.userId,
        label: params.label.trim().slice(0, 100),
        scope: params.scope,
        phoneMasked,
        status: 'pending_otp',
      })
      .returning();

    const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
      connectionRetries: 3,
      useWSS: false,
      baseLogger: createSilentLogger(),
    });

    try {
      await client.connect();
      const sendCodeRes = await client.sendCode({ apiId, apiHash }, params.phoneNumber);

      this.pendingAuths.set(conn.id, {
        connectionId: conn.id,
        tenantId: params.tenantId,
        userId: params.userId,
        phoneNumber: params.phoneNumber,
        phoneCodeHash: sendCodeRes.phoneCodeHash,
        client,
        expiresAt: Date.now() + PENDING_AUTH_TTL_MS,
      });

      this.recordSuccess(conn.id);
      return {
        connectionId: conn.id,
        status: 'pending_otp',
        phoneMasked,
        isCodeViaApp: Boolean(sendCodeRes.isCodeViaApp),
      };
    } catch (err) {
      await client.disconnect().catch(() => undefined);
      const parsed = this.recordError(conn.id, err);
      await db
        .update(telegramConnections)
        .set({ status: 'error', lastError: parsed.message, updatedAt: new Date() })
        .where(eq(telegramConnections.id, conn.id));
      throw new TelegramOperationalError(
        parsed.message,
        parsed.statusCode,
        parsed.code,
        parsed.retryAfterSeconds,
      );
    }
  }

  private async finalizeAuthenticatedConnection(pending: PendingTelegramAuth): Promise<{
    connectionId: string;
    status: 'connected';
    telegramUserId: string;
    username: string | null;
    defaultDestinationId: string;
  }> {
    const sessionString = pending.client.session.save() as unknown as string;
    if (!sessionString) {
      throw new TelegramOperationalError('Telegram did not return a valid session key.', 500, 'EMPTY_SESSION');
    }

    const me = (await pending.client.getMe()) as Api.User;
    const telegramUserId = String(me.id);
    const username = me.username ? `@${me.username}` : null;

    // Encrypt session at rest with AES-256-GCM (never stored plaintext, never sent to client)
    const encrypted = encryptSensitiveData(sessionString);

    await db
      .update(telegramConnections)
      .set({
        telegramUserId,
        username,
        encryptedSession: encrypted.ciphertext,
        sessionIv: encrypted.iv,
        sessionAuthTag: encrypted.authTag,
        status: 'connected',
        lastVerifiedAt: new Date(),
        lastError: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(telegramConnections.id, pending.connectionId),
          eq(telegramConnections.tenantId, pending.tenantId),
        ),
      );

    // Ensure a default Saved Messages destination exists if tenant has no default yet
    const [existingDefault] = await db
      .select({ id: telegramStorageDestinations.id })
      .from(telegramStorageDestinations)
      .where(
        and(
          eq(telegramStorageDestinations.tenantId, pending.tenantId),
          eq(telegramStorageDestinations.isDefault, true),
        ),
      )
      .limit(1);

    const [createdDest] = await db
      .insert(telegramStorageDestinations)
      .values({
        tenantId: pending.tenantId,
        telegramConnectionId: pending.connectionId,
        destinationType: 'saved_messages',
        telegramChatId: 'me',
        title: 'Saved Messages',
        isDefault: !existingDefault,
        isHealthy: true,
        lastCheckedAt: new Date(),
      })
      .returning();

    this.pendingAuths.delete(pending.connectionId);
    this.activeClients.set(pending.connectionId, pending.client);
    this.recordSuccess(pending.connectionId);

    return {
      connectionId: pending.connectionId,
      status: 'connected',
      telegramUserId,
      username,
      defaultDestinationId: existingDefault?.id ?? createdDest.id,
    };
  }

  async verifyOtpCode(params: {
    tenantId: string;
    userId: string;
    connectionId: string;
    otpCode: string;
  }): Promise<
    | {
        status: 'connected';
        connectionId: string;
        telegramUserId: string;
        username: string | null;
        defaultDestinationId: string;
      }
    | {
        status: 'pending_2fa';
        connectionId: string;
        passwordHint: string | null;
      }
  > {
    await this.cleanupExpiredPending();
    const pending = this.pendingAuths.get(params.connectionId);
    if (!pending || pending.tenantId !== params.tenantId || pending.userId !== params.userId) {
      throw new TelegramOperationalError(
        'This login session has expired or does not exist. Please start connecting again.',
        404,
        'AUTH_SESSION_EXPIRED',
      );
    }

    try {
      await pending.client.invoke(
        new Api.auth.SignIn({
          phoneNumber: pending.phoneNumber,
          phoneCodeHash: pending.phoneCodeHash,
          phoneCode: params.otpCode.trim(),
        }),
      );

      return await this.finalizeAuthenticatedConnection(pending);
    } catch (err) {
      const parsed = parseTelegramError(err);
      if (parsed.code === 'SESSION_PASSWORD_NEEDED') {
        let hint: string | null = null;
        try {
          const pwdInfo = await pending.client.invoke(new Api.account.GetPassword());
          hint = pwdInfo.hint || null;
        } catch {
          hint = null;
        }

        await db
          .update(telegramConnections)
          .set({ status: 'pending_2fa', lastError: null, updatedAt: new Date() })
          .where(eq(telegramConnections.id, pending.connectionId));

        // Extend handshake window slightly for 2FA password entry
        pending.expiresAt = Date.now() + PENDING_AUTH_TTL_MS;

        return {
          status: 'pending_2fa',
          connectionId: pending.connectionId,
          passwordHint: hint,
        };
      }

      this.recordError(pending.connectionId, err);
      await db
        .update(telegramConnections)
        .set({ lastError: parsed.message, updatedAt: new Date() })
        .where(eq(telegramConnections.id, pending.connectionId));

      throw new TelegramOperationalError(
        parsed.message,
        parsed.statusCode,
        parsed.code,
        parsed.retryAfterSeconds,
      );
    }
  }

  async verifyTwoFactorPassword(params: {
    tenantId: string;
    userId: string;
    connectionId: string;
    password: string;
  }): Promise<{
    status: 'connected';
    connectionId: string;
    telegramUserId: string;
    username: string | null;
    defaultDestinationId: string;
  }> {
    await this.cleanupExpiredPending();
    const pending = this.pendingAuths.get(params.connectionId);
    if (!pending || pending.tenantId !== params.tenantId || pending.userId !== params.userId) {
      throw new TelegramOperationalError(
        'This Two-Step Verification session has expired. Please start connecting again.',
        404,
        'AUTH_SESSION_EXPIRED',
      );
    }

    try {
      const passwordSrpResult = await pending.client.invoke(new Api.account.GetPassword());
      const passwordSrpCheck = await tgPassword.computeCheck(passwordSrpResult, params.password);
      await pending.client.invoke(new Api.auth.CheckPassword({ password: passwordSrpCheck }));

      return await this.finalizeAuthenticatedConnection(pending);
    } catch (err) {
      const parsed = this.recordError(pending.connectionId, err);
      await db
        .update(telegramConnections)
        .set({ lastError: parsed.message, updatedAt: new Date() })
        .where(eq(telegramConnections.id, pending.connectionId));

      throw new TelegramOperationalError(
        parsed.message,
        parsed.statusCode,
        parsed.code,
        parsed.retryAfterSeconds,
      );
    }
  }

  async cancelPendingAuth(tenantId: string, connectionId: string): Promise<void> {
    const pending = this.pendingAuths.get(connectionId);
    if (pending && pending.tenantId === tenantId) {
      this.pendingAuths.delete(connectionId);
      await pending.client.disconnect().catch(() => undefined);
    }

    await db
      .update(telegramConnections)
      .set({
        status: 'disconnected',
        encryptedSession: null,
        sessionIv: null,
        sessionAuthTag: null,
        lastError: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(telegramConnections.id, connectionId),
          eq(telegramConnections.tenantId, tenantId),
        ),
      );
  }

  /**
   * Decrypts and returns an authorized MTProto TelegramClient strictly scoped
   * to the verified tenantId and connectionId.
   */
  async getAuthorizedClient(tenantId: string, connectionId: string): Promise<TelegramClient> {
    const { apiId, apiHash } = this.requireConfigured();

    const [conn] = await db
      .select()
      .from(telegramConnections)
      .where(
        and(
          eq(telegramConnections.id, connectionId),
          eq(telegramConnections.tenantId, tenantId),
        ),
      )
      .limit(1);

    if (!conn || conn.status !== 'connected') {
      throw new TelegramOperationalError(
        'Telegram storage account is not connected in this workspace.',
        409,
        'CONNECTION_NOT_CONNECTED',
      );
    }

    if (!conn.encryptedSession || !conn.sessionIv || !conn.sessionAuthTag) {
      throw new TelegramOperationalError(
        'Encrypted Telegram session is missing. Please reconnect this account.',
        409,
        'SESSION_MISSING',
      );
    }

    const existing = this.activeClients.get(connectionId);
    if (existing) {
      if (!existing.connected) {
        await existing.connect();
      }
      return existing;
    }

    let decryptedSession: string;
    try {
      decryptedSession = decryptSensitiveData({
        ciphertext: conn.encryptedSession,
        iv: conn.sessionIv,
        authTag: conn.sessionAuthTag,
      });
    } catch {
      await db
        .update(telegramConnections)
        .set({
          status: 'error',
          lastError: 'Unable to decrypt session with current ENCRYPTION_MASTER_KEY.',
          updatedAt: new Date(),
        })
        .where(eq(telegramConnections.id, connectionId));
      throw new TelegramOperationalError(
        'Unable to decrypt stored Telegram session. Check ENCRYPTION_MASTER_KEY or reconnect the account.',
        500,
        'SESSION_DECRYPT_FAILED',
      );
    }

    const client = new TelegramClient(new StringSession(decryptedSession), apiId, apiHash, {
      connectionRetries: 3,
      useWSS: false,
      baseLogger: createSilentLogger(),
    });

    try {
      await client.connect();
      this.activeClients.set(connectionId, client);
      this.recordSuccess(connectionId);
      return client;
    } catch (err) {
      await client.disconnect().catch(() => undefined);
      const parsed = this.recordError(connectionId, err);
      await db
        .update(telegramConnections)
        .set({
          status: parsed.code === 'SESSION_REVOKED' ? 'error' : conn.status,
          lastError: parsed.message,
          updatedAt: new Date(),
        })
        .where(eq(telegramConnections.id, connectionId));
      throw new TelegramOperationalError(
        parsed.message,
        parsed.statusCode,
        parsed.code,
        parsed.retryAfterSeconds,
      );
    }
  }

  async checkConnectionHealth(tenantId: string, connectionId: string) {
    const client = await this.getAuthorizedClient(tenantId, connectionId);
    try {
      const me = (await client.getMe()) as Api.User;
      const now = new Date();

      await db
        .update(telegramConnections)
        .set({
          telegramUserId: String(me.id),
          username: me.username ? `@${me.username}` : null,
          status: 'connected',
          lastVerifiedAt: now,
          lastError: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(telegramConnections.id, connectionId),
            eq(telegramConnections.tenantId, tenantId),
          ),
        );

      const destinations = await db
        .select()
        .from(telegramStorageDestinations)
        .where(
          and(
            eq(telegramStorageDestinations.tenantId, tenantId),
            eq(telegramStorageDestinations.telegramConnectionId, connectionId),
          ),
        );

      const destinationResults = [];
      for (const dest of destinations) {
        let healthy = false;
        let detail = 'Accessible';
        try {
          await client.getInputEntity(dest.telegramChatId);
          healthy = true;
        } catch (destErr) {
          healthy = false;
          detail = parseTelegramError(destErr).message;
        }
        await db
          .update(telegramStorageDestinations)
          .set({ isHealthy: healthy, lastCheckedAt: now, updatedAt: now })
          .where(eq(telegramStorageDestinations.id, dest.id));
        destinationResults.push({
          id: dest.id,
          title: dest.title,
          telegramChatId: dest.telegramChatId,
          isHealthy: healthy,
          detail,
        });
      }

      this.recordSuccess(connectionId);
      return {
        healthy: true,
        telegramUserId: String(me.id),
        username: me.username ? `@${me.username}` : null,
        checkedAt: now.toISOString(),
        destinations: destinationResults,
        telemetry: this.getConnectionTelemetry(connectionId),
      };
    } catch (err) {
      const parsed = this.recordError(connectionId, err);
      await db
        .update(telegramConnections)
        .set({
          status: parsed.code === 'SESSION_REVOKED' ? 'error' : 'connected',
          lastError: parsed.message,
          updatedAt: new Date(),
        })
        .where(eq(telegramConnections.id, connectionId));

      throw new TelegramOperationalError(
        parsed.message,
        parsed.statusCode,
        parsed.code,
        parsed.retryAfterSeconds,
      );
    }
  }

  async listAvailableDialogs(tenantId: string, connectionId: string) {
    const client = await this.getAuthorizedClient(tenantId, connectionId);
    try {
      const dialogs = await client.getDialogs({ limit: 50 });
      const results: {
        chatId: string;
        title: string;
        destinationType: 'saved_messages' | 'private_channel' | 'private_group';
      }[] = [
        {
          chatId: 'me',
          title: 'Saved Messages',
          destinationType: 'saved_messages',
        },
      ];

      for (const d of dialogs) {
        if (!d.id || !d.title) continue;
        if (d.isChannel) {
          results.push({
            chatId: String(d.id),
            title: d.title,
            destinationType: 'private_channel',
          });
        } else if (d.isGroup) {
          results.push({
            chatId: String(d.id),
            title: d.title,
            destinationType: 'private_group',
          });
        }
      }

      this.recordSuccess(connectionId);
      return results;
    } catch (err) {
      const parsed = this.recordError(connectionId, err);
      throw new TelegramOperationalError(
        parsed.message,
        parsed.statusCode,
        parsed.code,
        parsed.retryAfterSeconds,
      );
    }
  }

  async createPrivateStorageChannel(params: {
    tenantId: string;
    connectionId: string;
    title: string;
    about?: string;
  }): Promise<{ chatId: string; title: string }> {
    const client = await this.getAuthorizedClient(params.tenantId, params.connectionId);
    try {
      const updates = (await client.invoke(
        new Api.channels.CreateChannel({
          title: params.title.trim().slice(0, 128),
          about: (params.about || '365 Cloud Drive dedicated encrypted cloud storage destination').slice(0, 250),
          broadcast: true,
        }),
      )) as Api.Updates;

      const channel = updates.chats?.find((c) => c instanceof Api.Channel) as Api.Channel | undefined;
      if (!channel) {
        throw new TelegramOperationalError(
          'Telegram created the channel but did not return its identifier.',
          502,
          'CHANNEL_CREATE_INCOMPLETE',
        );
      }

      // Telegram supergroup/channel peer ID convention: -100<channelId>
      const chatId = `-100${String(channel.id)}`;
      this.recordSuccess(params.connectionId);
      return { chatId, title: channel.title || params.title };
    } catch (err) {
      if (err instanceof TelegramOperationalError) throw err;
      const parsed = this.recordError(params.connectionId, err);
      throw new TelegramOperationalError(
        parsed.message,
        parsed.statusCode,
        parsed.code,
        parsed.retryAfterSeconds,
      );
    }
  }

  async disconnectAndRevoke(tenantId: string, connectionId: string): Promise<{ remoteRevoked: boolean }> {
    let remoteRevoked = false;

    const pending = this.pendingAuths.get(connectionId);
    if (pending && pending.tenantId === tenantId) {
      this.pendingAuths.delete(connectionId);
      await pending.client.disconnect().catch(() => undefined);
    }

    // Best-effort remote session logout via Telegram MTProto
    try {
      const cfg = getTelegramEngineConfig();
      if (cfg.configured) {
        const client = await this.getAuthorizedClient(tenantId, connectionId);
        await client.invoke(new Api.auth.LogOut());
        remoteRevoked = true;
      }
    } catch {
      remoteRevoked = false;
    }

    const active = this.activeClients.get(connectionId);
    if (active) {
      this.activeClients.delete(connectionId);
      await active.disconnect().catch(() => undefined);
    }

    await db
      .update(telegramConnections)
      .set({
        encryptedSession: null,
        sessionIv: null,
        sessionAuthTag: null,
        status: 'disconnected',
        lastError: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(telegramConnections.id, connectionId),
          eq(telegramConnections.tenantId, tenantId),
        ),
      );

    await db
      .update(telegramStorageDestinations)
      .set({ isDefault: false, isHealthy: false, updatedAt: new Date() })
      .where(
        and(
          eq(telegramStorageDestinations.tenantId, tenantId),
          eq(telegramStorageDestinations.telegramConnectionId, connectionId),
        ),
      );

    return { remoteRevoked };
  }
}

export const telegramClientManager = new TelegramClientManager();
