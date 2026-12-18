import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
  IntegrityCheckResult,
  PutStreamParams,
  PutStreamResult,
  ReadStreamParams,
  ReadStreamResult,
  StorageProviderAdapter,
} from './StorageAdapter.ts';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class FileSizeLimitError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`File exceeds the maximum allowed size of ${maxBytes} bytes.`);
    this.maxBytes = maxBytes;
  }
}

export class LocalStagingAdapter implements StorageProviderAdapter {
  readonly providerName = 'local_staging' as const;
  private readonly baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir = path.resolve(baseDir || path.join(process.cwd(), '.storage_staging'));
  }

  private resolveSafeObjectPath(tenantId: string, fileId: string): string {
    if (!UUID_REGEX.test(tenantId) || !UUID_REGEX.test(fileId)) {
      throw new Error('Invalid tenant or file identifier for storage path.');
    }
    const tenantDir = path.resolve(this.baseDir, tenantId);
    const fullPath = path.resolve(tenantDir, `${fileId}.bin`);
    const baseBoundary = this.baseDir + path.sep;
    if (!tenantDir.startsWith(baseBoundary) || !fullPath.startsWith(tenantDir + path.sep)) {
      throw new Error('Storage path escapes allowed staging directory.');
    }
    return fullPath;
  }

  async putStream(params: PutStreamParams): Promise<PutStreamResult> {
    const finalPath = this.resolveSafeObjectPath(params.tenantId, params.fileId);
    const tenantDir = path.dirname(finalPath);
    await fsp.mkdir(tenantDir, { recursive: true });

    const tempPath = `${finalPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const hash = crypto.createHash('sha256');
    let bytesWritten = 0;

    const meterAndHash = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytesWritten += chunk.length;
        if (bytesWritten > params.maxBytes) {
          callback(new FileSizeLimitError(params.maxBytes));
          return;
        }
        hash.update(chunk);
        params.onProgress?.(bytesWritten);
        callback(null, chunk);
      },
    });

    const writeStream = fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });

    try {
      await pipeline(params.stream, meterAndHash, writeStream);
      await fsp.rename(tempPath, finalPath);
      return {
        provider: this.providerName,
        storageKey: `${params.tenantId}/${params.fileId}.bin`,
        sizeBytes: bytesWritten,
        sha256Checksum: hash.digest('hex'),
      };
    } catch (error) {
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async getReadStream(params: ReadStreamParams): Promise<ReadStreamResult> {
    const objectPath = this.resolveSafeObjectPath(params.tenantId, params.fileId);
    const stat = await fsp.stat(objectPath);
    if (!stat.isFile()) {
      throw new Error('Stored file object not found.');
    }
    const totalSize = stat.size;
    if (
      params.start !== undefined &&
      params.end !== undefined &&
      totalSize > 0 &&
      params.start >= 0 &&
      params.end >= params.start &&
      params.end < totalSize
    ) {
      const stream = fs.createReadStream(objectPath, {
        start: params.start,
        end: params.end,
        highWaterMark: 64 * 1024,
      });
      return {
        stream,
        sizeBytes: params.end - params.start + 1,
        totalSizeBytes: totalSize,
        isPartial: true,
      };
    }

    const stream = fs.createReadStream(objectPath, { highWaterMark: 64 * 1024 });
    return {
      stream,
      sizeBytes: totalSize,
      totalSizeBytes: totalSize,
      isPartial: false,
    };
  }

  async copyObject(params: {
    tenantId: string;
    sourceFileId: string;
    sourceStorageKey: string;
    targetFileId: string;
  }): Promise<PutStreamResult> {
    const { stream, sizeBytes } = await this.getReadStream({
      tenantId: params.tenantId,
      fileId: params.sourceFileId,
      storageKey: params.sourceStorageKey,
    });
    return this.putStream({
      tenantId: params.tenantId,
      fileId: params.targetFileId,
      stream,
      maxBytes: Math.max(sizeBytes + 1024, 1024),
    });
  }

  async verifyIntegrity(params: {
    tenantId: string;
    fileId: string;
    storageKey: string;
    expectedSha256: string | null;
  }): Promise<IntegrityCheckResult> {
    try {
      const { stream, sizeBytes } = await this.getReadStream({
        tenantId: params.tenantId,
        fileId: params.fileId,
        storageKey: params.storageKey,
      });

      const hash = crypto.createHash('sha256');
      for await (const chunk of stream) {
        hash.update(chunk as Buffer);
      }
      const actualChecksum = hash.digest('hex');

      if (params.expectedSha256 && actualChecksum !== params.expectedSha256) {
        return {
          ok: false,
          actualChecksum,
          actualSizeBytes: sizeBytes,
          reason: 'SHA-256 checksum mismatch detected.',
        };
      }

      return {
        ok: true,
        actualChecksum,
        actualSizeBytes: sizeBytes,
      };
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : 'Stored file object is inaccessible.',
      };
    }
  }

  async deleteObject(params: ReadStreamParams): Promise<void> {
    const objectPath = this.resolveSafeObjectPath(params.tenantId, params.fileId);
    await fsp.rm(objectPath, { force: true });
  }
}
