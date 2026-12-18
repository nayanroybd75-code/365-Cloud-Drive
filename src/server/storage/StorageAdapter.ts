import type { Readable } from 'node:stream';

export interface StoredFilePartInfo {
  partIndex: number;
  sizeBytes: number;
  sha256Checksum: string;
  telegramMessageId: string;
  telegramFileId: string;
}

export interface PutStreamParams {
  tenantId: string;
  fileId: string;
  stream: Readable;
  maxBytes: number;
  fileName?: string;
  mimeType?: string;
  telegramConnectionId?: string | null;
  telegramDestinationId?: string | null;
  telegramChatId?: string | null;
  onProgress?: (bytesWritten: number) => void;
}

export interface PutStreamResult {
  provider: 'local_staging' | 'telegram';
  storageKey: string;
  sizeBytes: number;
  sha256Checksum: string;
  telegramConnectionId?: string | null;
  telegramDestinationId?: string | null;
  telegramChatId?: string | null;
  telegramMessageId?: string | null;
  telegramFileId?: string | null;
  parts?: StoredFilePartInfo[];
}

export interface ReadStreamParams {
  tenantId: string;
  fileId: string;
  storageKey: string;
  telegramConnectionId?: string | null;
  telegramChatId?: string | null;
  telegramMessageId?: string | null;
  start?: number;
  end?: number;
}

export interface ReadStreamResult {
  stream: Readable;
  sizeBytes: number;
  totalSizeBytes?: number;
  isPartial?: boolean;
}

export interface IntegrityCheckResult {
  ok: boolean;
  actualChecksum?: string;
  actualSizeBytes?: number;
  reason?: string;
  verifiedParts?: number;
  missingParts?: number;
}

/**
 * StorageProviderAdapter decouples file binary transport from PostgreSQL metadata.
 * Phase 2 provides LocalStagingAdapter; Phase 3 plugs in TelegramMTProtoAdapter
 * implementing the same contract without rewriting file/folder routes.
 */
export interface StorageProviderAdapter {
  readonly providerName: 'local_staging' | 'telegram';
  putStream(params: PutStreamParams): Promise<PutStreamResult>;
  getReadStream(params: ReadStreamParams): Promise<ReadStreamResult>;
  copyObject(params: {
    tenantId: string;
    sourceFileId: string;
    sourceStorageKey: string;
    targetFileId: string;
    fileName?: string;
    telegramConnectionId?: string | null;
    telegramDestinationId?: string | null;
    telegramChatId?: string | null;
    telegramMessageId?: string | null;
  }): Promise<PutStreamResult>;
  verifyIntegrity(params: {
    tenantId: string;
    fileId: string;
    storageKey: string;
    expectedSha256: string | null;
    telegramConnectionId?: string | null;
    telegramChatId?: string | null;
    telegramMessageId?: string | null;
  }): Promise<IntegrityCheckResult>;
  deleteObject(params: ReadStreamParams): Promise<void>;
}
