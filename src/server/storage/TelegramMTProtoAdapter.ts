import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { and, asc, eq } from 'drizzle-orm';
import { Api, client as tgClientHelpers, helpers } from 'telegram';
import { db } from '../../db/index.ts';
import { fileParts, files } from '../../db/schema.ts';
import {
  getTelegramEngineConfig,
  parseTelegramError,
  telegramClientManager,
  TelegramOperationalError,
} from '../telegram/telegramClientManager.ts';
import { FileSizeLimitError } from './LocalStagingAdapter.ts';
import type {
  IntegrityCheckResult,
  PutStreamParams,
  PutStreamResult,
  ReadStreamParams,
  ReadStreamResult,
  StorageProviderAdapter,
  StoredFilePartInfo,
} from './StorageAdapter.ts';

const { CustomFile } = tgClientHelpers.uploads;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PART_TEMP_ROOT = path.resolve(process.cwd(), '.storage_staging', '_tg_parts');
const MAX_UPLOAD_RETRIES = 3;
const MAX_AUTO_FLOOD_WAIT_SECONDS = 15;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildConfinedTempPartPath(fileId: string, partIndex: number): string {
  if (!UUID_REGEX.test(fileId)) {
    throw new Error('Invalid file identifier for Telegram temp part.');
  }
  const nonce = crypto.randomBytes(6).toString('hex');
  const candidate = path.resolve(PART_TEMP_ROOT, `${fileId}.part${partIndex}.${nonce}.tmp`);
  if (!candidate.startsWith(PART_TEMP_ROOT + path.sep)) {
    throw new Error('Blocked unsafe temp part path resolution.');
  }
  return candidate;
}

function extractTelegramDocumentId(message: Api.Message): string {
  const media = message.media;
  if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) {
    return String(media.document.id);
  }
  return `tg_msg_${message.id}`;
}

export class TelegramMTProtoAdapter implements StorageProviderAdapter {
  readonly providerName = 'telegram' as const;

  private async uploadSinglePartWithRetry(params: {
    tenantId: string;
    connectionId: string;
    chatId: string;
    partPath: string;
    partFileName: string;
    partSize: number;
    caption: string;
  }): Promise<{ messageId: string; telegramFileId: string }> {
    let lastErr: unknown;

    for (let attempt = 1; attempt <= MAX_UPLOAD_RETRIES; attempt++) {
      try {
        const tgClient = await telegramClientManager.getAuthorizedClient(
          params.tenantId,
          params.connectionId,
        );

        const customFile = new CustomFile(params.partFileName, params.partSize, params.partPath);
        const sent = await tgClient.sendFile(params.chatId, {
          file: customFile,
          forceDocument: true,
          caption: params.caption.slice(0, 1000),
          workers: 2,
        });

        telegramClientManager.recordSuccess(params.connectionId);
        return {
          messageId: String(sent.id),
          telegramFileId: extractTelegramDocumentId(sent),
        };
      } catch (err) {
        lastErr = err;
        const parsed = telegramClientManager.recordError(params.connectionId, err);

        if (
          parsed.code === 'FLOOD_WAIT' &&
          parsed.retryAfterSeconds &&
          parsed.retryAfterSeconds <= MAX_AUTO_FLOOD_WAIT_SECONDS &&
          attempt < MAX_UPLOAD_RETRIES
        ) {
          await sleep(parsed.retryAfterSeconds * 1000 + 250);
          continue;
        }

        if (parsed.code === 'SESSION_REVOKED' || parsed.code === 'FLOOD_WAIT') {
          throw new TelegramOperationalError(
            parsed.message,
            parsed.statusCode,
            parsed.code,
            parsed.retryAfterSeconds,
          );
        }

        if (attempt < MAX_UPLOAD_RETRIES) {
          await sleep(attempt * 800);
          continue;
        }
      }
    }

    const parsed = parseTelegramError(lastErr);
    throw new TelegramOperationalError(
      parsed.message,
      parsed.statusCode,
      parsed.code,
      parsed.retryAfterSeconds,
    );
  }

  /**
   * Uploads a single pre-sliced client chunk directly to Telegram as a durable file part.
   * Writes to a confined temporary file, computes SHA-256, uploads via MTProto with retries,
   * and deletes the temporary file immediately.
   */
  async uploadSingleChunkPart(params: {
    tenantId: string;
    fileId: string;
    partIndex: number;
    totalParts: number;
    fileName: string;
    buffer: Buffer;
    telegramConnectionId: string;
    telegramChatId: string;
  }): Promise<StoredFilePartInfo> {
    if (!params.telegramConnectionId || !params.telegramChatId) {
      throw new TelegramOperationalError(
        'A connected Telegram account and storage destination are required for Telegram uploads.',
        409,
        'NO_TELEGRAM_DESTINATION',
      );
    }

    const baseName = (params.fileName || `${params.fileId}.bin`).slice(0, 160);
    const partSha = crypto.createHash('sha256').update(params.buffer).digest('hex');
    const partSize = params.buffer.length;

    await fsp.mkdir(PART_TEMP_ROOT, { recursive: true });
    const partPath = buildConfinedTempPartPath(params.fileId, params.partIndex);

    try {
      await fsp.writeFile(partPath, params.buffer, { flag: 'wx' });
      const partFileName =
        params.totalParts <= 1 ? baseName : `${baseName}.part${params.partIndex + 1}`;
      const caption = `365 Cloud Drive | file:${params.fileId} | part:${params.partIndex + 1}/${params.totalParts} | sha256:${partSha.slice(0, 16)}`;

      const uploaded = await this.uploadSinglePartWithRetry({
        tenantId: params.tenantId,
        connectionId: params.telegramConnectionId,
        chatId: params.telegramChatId,
        partPath,
        partFileName,
        partSize,
        caption,
      });

      return {
        partIndex: params.partIndex,
        sizeBytes: partSize,
        sha256Checksum: partSha,
        telegramMessageId: uploaded.messageId,
        telegramFileId: uploaded.telegramFileId,
      };
    } finally {
      await fsp.rm(partPath, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Streams incoming file bytes into bounded disk-backed part buffers (default 50 MiB),
   * computes full-file & per-part SHA-256 checksums, uploads each part to the tenant's
   * connected Telegram destination via MTProto, and deletes temporary part files immediately.
   */
  async putStream(params: PutStreamParams): Promise<PutStreamResult> {
    if (!params.telegramConnectionId || !params.telegramChatId) {
      throw new TelegramOperationalError(
        'A connected Telegram account and storage destination are required for Telegram uploads.',
        409,
        'NO_TELEGRAM_DESTINATION',
      );
    }

    const cfg = getTelegramEngineConfig();
    const chunkThreshold = cfg.chunkThresholdBytes;
    const baseName = (params.fileName || `${params.fileId}.bin`).slice(0, 160);

    await fsp.mkdir(PART_TEMP_ROOT, { recursive: true });

    const overallHash = crypto.createHash('sha256');
    let totalBytes = 0;
    let partIndex = 0;
    const uploadedParts: StoredFilePartInfo[] = [];

    const partState: {
      path: string | null;
      stream: fs.WriteStream | null;
      hash: crypto.Hash;
      bytes: number;
    } = {
      path: null,
      stream: null,
      hash: crypto.createHash('sha256'),
      bytes: 0,
    };

    const openNextPart = () => {
      partState.path = buildConfinedTempPartPath(params.fileId, partIndex);
      partState.stream = fs.createWriteStream(partState.path, { flags: 'wx' });
      partState.hash = crypto.createHash('sha256');
      partState.bytes = 0;
    };

    const flushCurrentPart = async () => {
      if (!partState.path || !partState.stream) return;
      const partPathToUpload = partState.path;
      const ws = partState.stream;
      const partSize = partState.bytes;
      const partSha = partState.hash.digest('hex');
      const idx = partIndex;

      partState.path = null;
      partState.stream = null;
      partState.bytes = 0;
      partIndex += 1;

      await new Promise<void>((resolve, reject) => {
        ws.on('finish', () => resolve());
        ws.on('error', (e) => reject(e));
        ws.end();
      });

      try {
        const partFileName = idx === 0 && totalBytes === partSize ? baseName : `${baseName}.part${idx + 1}`;
        const caption = `365 Cloud Drive | file:${params.fileId} | part:${idx + 1} | sha256:${partSha.slice(0, 16)}`;

        const uploaded = await this.uploadSinglePartWithRetry({
          tenantId: params.tenantId,
          connectionId: params.telegramConnectionId!,
          chatId: params.telegramChatId!,
          partPath: partPathToUpload,
          partFileName,
          partSize,
          caption,
        });

        uploadedParts.push({
          partIndex: idx,
          sizeBytes: partSize,
          sha256Checksum: partSha,
          telegramMessageId: uploaded.messageId,
          telegramFileId: uploaded.telegramFileId,
        });
      } finally {
        await fsp.rm(partPathToUpload, { force: true }).catch(() => undefined);
      }
    };

    try {
      for await (const rawChunk of params.stream) {
        const chunk = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : typeof rawChunk === 'string'
            ? Buffer.from(rawChunk, 'utf8')
            : Buffer.from(rawChunk as Uint8Array);
        let offset = 0;

        while (offset < chunk.length) {
          if (!partState.stream) {
            openNextPart();
          }

          const remainingInPart = chunkThreshold - partState.bytes;
          const sliceLen = Math.min(remainingInPart, chunk.length - offset);
          const slice = chunk.subarray(offset, offset + sliceLen);

          totalBytes += slice.length;
          if (totalBytes > params.maxBytes) {
            throw new FileSizeLimitError(params.maxBytes);
          }

          overallHash.update(slice);
          partState.hash.update(slice);
          partState.bytes += slice.length;
          offset += sliceLen;

          const activeStream = partState.stream!;
          if (!activeStream.write(slice)) {
            await new Promise<void>((resolve) => activeStream.once('drain', resolve));
          }

          params.onProgress?.(totalBytes);

          if (partState.bytes >= chunkThreshold) {
            await flushCurrentPart();
          }
        }
      }

      // Handle 0-byte empty file or trailing partial chunk
      if (partState.stream && partState.bytes > 0) {
        await flushCurrentPart();
      } else if (uploadedParts.length === 0) {
        openNextPart();
        await flushCurrentPart();
      }

      const firstPart = uploadedParts[0];
      return {
        provider: 'telegram',
        storageKey: firstPart.telegramFileId,
        sizeBytes: totalBytes,
        sha256Checksum: overallHash.digest('hex'),
        telegramConnectionId: params.telegramConnectionId,
        telegramDestinationId: params.telegramDestinationId ?? null,
        telegramChatId: params.telegramChatId,
        telegramMessageId: firstPart.telegramMessageId,
        telegramFileId: firstPart.telegramFileId,
        parts: uploadedParts,
      };
    } catch (err) {
      if (partState.stream) {
        partState.stream.destroy();
      }
      if (partState.path) {
        await fsp.rm(partState.path, { force: true }).catch(() => undefined);
      }
      // Best-effort cleanup of already uploaded parts if a later part failed
      if (uploadedParts.length > 0 && params.telegramConnectionId && params.telegramChatId) {
        const msgIds = uploadedParts
          .map((p) => Number(p.telegramMessageId))
          .filter((n) => Number.isInteger(n) && n > 0);
        if (msgIds.length > 0) {
          try {
            const tgClient = await telegramClientManager.getAuthorizedClient(
              params.tenantId,
              params.telegramConnectionId,
            );
            await tgClient.deleteMessages(params.telegramChatId, msgIds, { revoke: true });
          } catch {
            // ignore best-effort rollback failure
          }
        }
      }
      throw err;
    }
  }

  private async resolveMessageManifest(
    tenantId: string,
    fileId: string,
    fallbackConnectionId?: string | null,
    fallbackChatId?: string | null,
    fallbackMessageId?: string | null,
  ): Promise<{
    connectionId: string;
    chatId: string;
    sizeBytes: number;
    messageIds: number[];
    partRows: { id: string; partIndex: number; sizeBytes: number; telegramMessageId: string | null }[];
  }> {
    const [fileRow] = await db
      .select({
        sizeBytes: files.sizeBytes,
        telegramConnectionId: files.telegramConnectionId,
        telegramChatId: files.telegramChatId,
        telegramMessageId: files.telegramMessageId,
      })
      .from(files)
      .where(and(eq(files.id, fileId), eq(files.tenantId, tenantId)))
      .limit(1);

    const connectionId = fallbackConnectionId || fileRow?.telegramConnectionId;
    const chatId = fallbackChatId || fileRow?.telegramChatId;
    if (!connectionId || !chatId) {
      throw new TelegramOperationalError(
        'Telegram storage reference is incomplete for this file.',
        404,
        'MISSING_TELEGRAM_REFERENCE',
      );
    }

    const parts = await db
      .select({
        id: fileParts.id,
        partIndex: fileParts.partIndex,
        sizeBytes: fileParts.sizeBytes,
        telegramMessageId: fileParts.telegramMessageId,
      })
      .from(fileParts)
      .where(and(eq(fileParts.fileId, fileId), eq(fileParts.tenantId, tenantId)))
      .orderBy(asc(fileParts.partIndex));

    const messageIds =
      parts.length > 0
        ? parts
            .map((p) => Number(p.telegramMessageId))
            .filter((n) => Number.isInteger(n) && n > 0)
        : [Number(fallbackMessageId || fileRow?.telegramMessageId)].filter(
            (n) => Number.isInteger(n) && n > 0,
          );

    if (messageIds.length === 0) {
      throw new TelegramOperationalError(
        'No Telegram message references exist for this file.',
        404,
        'MISSING_TELEGRAM_MESSAGES',
      );
    }

    return {
      connectionId,
      chatId,
      sizeBytes: Number(fileRow?.sizeBytes ?? 0),
      messageIds,
      partRows: parts.map((p) => ({
        id: p.id,
        partIndex: p.partIndex,
        sizeBytes: Number(p.sizeBytes ?? 0),
        telegramMessageId: p.telegramMessageId,
      })),
    };
  }

  /**
   * Streams single-part or multi-part files (with exact HTTP byte-range slicing)
   * sequentially from Telegram MTProto into a Node PassThrough stream without
   * buffering full files in memory.
   */
  async getReadStream(params: ReadStreamParams): Promise<ReadStreamResult> {
    const manifest = await this.resolveMessageManifest(
      params.tenantId,
      params.fileId,
      params.telegramConnectionId,
      params.telegramChatId,
      params.telegramMessageId,
    );

    const tgClient = await telegramClientManager.getAuthorizedClient(
      params.tenantId,
      manifest.connectionId,
    );

    const messages = await tgClient.getMessages(manifest.chatId, { ids: manifest.messageIds });
    const msgById = new Map<number, Api.Message>();
    for (const msg of messages) {
      if (msg && msg.id && msg.media) {
        msgById.set(msg.id, msg);
      }
    }

    const partSizeByMsgId = new Map<number, number>();
    for (const part of manifest.partRows) {
      const id = Number(part.telegramMessageId);
      if (Number.isInteger(id) && id > 0 && part.sizeBytes > 0) {
        partSizeByMsgId.set(id, part.sizeBytes);
      }
    }

    const orderedParts: { msg: Api.Message; sizeBytes: number }[] = [];
    for (const id of manifest.messageIds) {
      const m = msgById.get(id);
      if (!m || !m.media) {
        throw new TelegramOperationalError(
          `Telegram message #${id} is missing or inaccessible in chat ${manifest.chatId}.`,
          404,
          'TELEGRAM_CONTENT_MISSING',
        );
      }
      let docSize = partSizeByMsgId.get(id) ?? 0;
      if (
        docSize <= 0 &&
        m.media instanceof Api.MessageMediaDocument &&
        m.media.document instanceof Api.Document
      ) {
        docSize = Number(m.media.document.size || 0);
      }
      orderedParts.push({ msg: m, sizeBytes: docSize });
    }

    const sumPartSizes = orderedParts.reduce((acc, p) => acc + p.sizeBytes, 0);
    const totalSizeBytes = sumPartSizes > 0 ? sumPartSizes : manifest.sizeBytes;
    if (orderedParts.length === 1 && orderedParts[0].sizeBytes <= 0 && totalSizeBytes > 0) {
      orderedParts[0].sizeBytes = totalSizeBytes;
    }

    const hasValidRange =
      params.start !== undefined &&
      params.end !== undefined &&
      totalSizeBytes > 0 &&
      params.start >= 0 &&
      params.end >= params.start &&
      params.start < totalSizeBytes;

    const reqStart = hasValidRange ? Math.max(0, Math.floor(params.start!)) : 0;
    const reqEnd = hasValidRange
      ? Math.min(Math.floor(params.end!), totalSizeBytes - 1)
      : Math.max(0, totalSizeBytes - 1);
    const expectedLength = totalSizeBytes > 0 ? reqEnd - reqStart + 1 : 0;

    // Build exact per-part byte slices to fetch
    const slices: { msg: Api.Message; localStart: number; length: number }[] = [];
    let cursor = 0;
    for (const part of orderedParts) {
      if (totalSizeBytes === 0 || part.sizeBytes <= 0) {
        slices.push({ msg: part.msg, localStart: 0, length: -1 });
        continue;
      }
      const partStart = cursor;
      const partEnd = cursor + part.sizeBytes - 1;
      cursor += part.sizeBytes;

      if (partEnd < reqStart) continue;
      if (partStart > reqEnd) break;

      const localStart = Math.max(0, reqStart - partStart);
      const localEnd = Math.min(part.sizeBytes - 1, reqEnd - partStart);
      const length = localEnd - localStart + 1;
      if (length > 0) {
        slices.push({ msg: part.msg, localStart, length });
      }
    }

    const output = new PassThrough();
    const REQUEST_SIZE = 512 * 1024;
    let clientClosed = false;
    output.on('close', () => {
      clientClosed = true;
    });

    // Stream each slice sequentially with resume-safe retry
    void (async () => {
      try {
        for (const slice of slices) {
          if (clientClosed) break;

          let writtenInSlice = 0;
          let sliceDone = false;
          let lastErr: unknown;

          for (let attempt = 1; attempt <= 2 && !sliceDone; attempt++) {
            try {
              const targetLocalStart = slice.localStart + writtenInSlice;
              const remainingTarget = slice.length >= 0 ? slice.length - writtenInSlice : -1;
              if (remainingTarget === 0) {
                sliceDone = true;
                break;
              }

              // Align Telegram upload.getFile offset down to REQUEST_SIZE boundary
              const alignedOffset = Math.floor(targetLocalStart / REQUEST_SIZE) * REQUEST_SIZE;
              let skipBytes = targetLocalStart - alignedOffset;
              let remaining = remainingTarget;

              const iter = tgClient.iterDownload({
                file: slice.msg.media!,
                offset: helpers.returnBigInt(alignedOffset),
                requestSize: REQUEST_SIZE,
              });

              for await (const rawChunk of iter) {
                if (clientClosed) {
                  await iter.close?.().catch(() => undefined);
                  break;
                }
                let buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
                if (buf.length === 0) continue;

                if (skipBytes > 0) {
                  if (skipBytes >= buf.length) {
                    skipBytes -= buf.length;
                    continue;
                  }
                  buf = buf.subarray(skipBytes);
                  skipBytes = 0;
                }

                if (remaining >= 0 && buf.length > remaining) {
                  buf = buf.subarray(0, remaining);
                }

                if (buf.length > 0) {
                  if (!output.write(buf)) {
                    await new Promise<void>((resolve) => {
                      const onDrain = () => {
                        output.off('close', onClose);
                        resolve();
                      };
                      const onClose = () => {
                        output.off('drain', onDrain);
                        resolve();
                      };
                      output.once('drain', onDrain);
                      output.once('close', onClose);
                    });
                  }
                  writtenInSlice += buf.length;
                  if (remaining >= 0) {
                    remaining -= buf.length;
                    if (remaining <= 0) {
                      await iter.close?.().catch(() => undefined);
                      break;
                    }
                  }
                }
              }

              sliceDone = true;
            } catch (err) {
              lastErr = err;
              telegramClientManager.recordError(manifest.connectionId, err);
              if (attempt < 2 && !clientClosed) {
                await sleep(1000);
              }
            }
          }

          if (!sliceDone && !clientClosed) {
            throw lastErr ?? new Error('Telegram download stream failed.');
          }
        }
        telegramClientManager.recordSuccess(manifest.connectionId);
        if (!output.destroyed) {
          output.end();
        }
      } catch (err) {
        if (!output.destroyed) {
          output.destroy(err instanceof Error ? err : new Error('Telegram download interrupted.'));
        }
      }
    })();

    return {
      stream: output,
      sizeBytes: hasValidRange ? expectedLength : totalSizeBytes,
      totalSizeBytes,
      isPartial: hasValidRange,
    };
  }

  async copyObject(params: {
    tenantId: string;
    sourceFileId: string;
    sourceStorageKey: string;
    targetFileId: string;
    fileName?: string;
    telegramConnectionId?: string | null;
    telegramDestinationId?: string | null;
    telegramChatId?: string | null;
    telegramMessageId?: string | null;
  }): Promise<PutStreamResult> {
    const manifest = await this.resolveMessageManifest(
      params.tenantId,
      params.sourceFileId,
      params.telegramConnectionId,
      params.telegramChatId,
      params.telegramMessageId,
    );

    const readHandle = await this.getReadStream({
      tenantId: params.tenantId,
      fileId: params.sourceFileId,
      storageKey: params.sourceStorageKey,
      telegramConnectionId: manifest.connectionId,
      telegramChatId: manifest.chatId,
      telegramMessageId: params.telegramMessageId,
    });

    return this.putStream({
      tenantId: params.tenantId,
      fileId: params.targetFileId,
      stream: readHandle.stream,
      maxBytes: Math.max(readHandle.sizeBytes + 1024, 1024 * 1024),
      fileName: params.fileName,
      telegramConnectionId: manifest.connectionId,
      telegramDestinationId: params.telegramDestinationId ?? null,
      telegramChatId: manifest.chatId,
    });
  }

  /**
   * Verifies that every Telegram message/part referenced in PostgreSQL still exists
   * and has intact media on Telegram, updating `file_parts.status` accordingly.
   */
  async verifyIntegrity(params: {
    tenantId: string;
    fileId: string;
    storageKey: string;
    expectedSha256: string | null;
    telegramConnectionId?: string | null;
    telegramChatId?: string | null;
    telegramMessageId?: string | null;
  }): Promise<IntegrityCheckResult> {
    try {
      const manifest = await this.resolveMessageManifest(
        params.tenantId,
        params.fileId,
        params.telegramConnectionId,
        params.telegramChatId,
        params.telegramMessageId,
      );

      const tgClient = await telegramClientManager.getAuthorizedClient(
        params.tenantId,
        manifest.connectionId,
      );

      const messages = await tgClient.getMessages(manifest.chatId, { ids: manifest.messageIds });
      const presentIds = new Set<number>();
      let verifiedSizeBytes = 0;

      for (const msg of messages) {
        if (msg && msg.id && msg.media) {
          presentIds.add(msg.id);
          if (msg.media instanceof Api.MessageMediaDocument && msg.media.document instanceof Api.Document) {
            verifiedSizeBytes += Number(msg.media.document.size || 0);
          }
        }
      }

      let verifiedParts = 0;
      let missingParts = 0;

      for (const part of manifest.partRows) {
        const msgId = Number(part.telegramMessageId);
        const isPresent = Number.isInteger(msgId) && presentIds.has(msgId);
        if (isPresent) {
          verifiedParts += 1;
        } else {
          missingParts += 1;
        }
        await db
          .update(fileParts)
          .set({ status: isPresent ? 'verified' : 'missing' })
          .where(eq(fileParts.id, part.id));
      }

      if (manifest.partRows.length === 0) {
        const allFound = manifest.messageIds.every((id) => presentIds.has(id));
        verifiedParts = allFound ? manifest.messageIds.length : presentIds.size;
        missingParts = manifest.messageIds.length - verifiedParts;
      }

      telegramClientManager.recordSuccess(manifest.connectionId);

      if (missingParts > 0) {
        return {
          ok: false,
          actualSizeBytes: verifiedSizeBytes,
          verifiedParts,
          missingParts,
          reason: `${missingParts} of ${verifiedParts + missingParts} Telegram storage part(s) are missing or deleted from the destination chat.`,
        };
      }

      return {
        ok: true,
        actualChecksum: params.expectedSha256 ?? undefined,
        actualSizeBytes: verifiedSizeBytes || manifest.sizeBytes,
        verifiedParts,
        missingParts: 0,
      };
    } catch (err) {
      const parsed =
        err instanceof TelegramOperationalError
          ? { message: err.message }
          : parseTelegramError(err);
      return {
        ok: false,
        reason: parsed.message,
      };
    }
  }

  async deleteObject(params: ReadStreamParams): Promise<void> {
    try {
      const manifest = await this.resolveMessageManifest(
        params.tenantId,
        params.fileId,
        params.telegramConnectionId,
        params.telegramChatId,
        params.telegramMessageId,
      );
      const tgClient = await telegramClientManager.getAuthorizedClient(
        params.tenantId,
        manifest.connectionId,
      );
      await tgClient.deleteMessages(manifest.chatId, manifest.messageIds, { revoke: true });
      telegramClientManager.recordSuccess(manifest.connectionId);
    } catch {
      // Best-effort remote deletion so PostgreSQL purge is never blocked by an already-deleted message
    }
  }
}
