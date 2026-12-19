import { firebaseAuth } from '../../lib/firebase.ts';
import {
  detectClientPlatform,
  detectDefaultDeviceName,
  getApiBaseUrl,
  getNativeRefreshToken,
  isAiStudioPreviewUrl,
  isNativeShell,
  resolveApiUrl,
  setNativeRefreshToken,
} from './platform.ts';

// Strictly in-memory token store (never written to localStorage/sessionStorage)
let memoryAccessToken: string | null = null;
let activeAuthMode: 'firebase' | 'password' | null = null;

export function setPasswordSessionToken(token: string | null, nativeRefreshToken?: string | null) {
  memoryAccessToken = token;
  activeAuthMode = token ? 'password' : null;
  if (nativeRefreshToken !== undefined) {
    setNativeRefreshToken(nativeRefreshToken);
  }
}

export function setFirebaseAuthMode() {
  memoryAccessToken = null;
  activeAuthMode = 'firebase';
}

export function clearAuthTokens() {
  memoryAccessToken = null;
  activeAuthMode = null;
  setNativeRefreshToken(null);
}

function getFetchCredentials(): RequestCredentials {
  return isNativeShell() ? 'omit' : 'include';
}

function assertNativeServerConfigured(): void {
  if (!isNativeShell()) return;
  const base = getApiBaseUrl();
  if (!base) {
    throw new ApiError(
      'Server URL is not set. Enter your published 365 Cloud Drive HTTPS URL (or http://localhost:3000 for local testing) in the Server Connection box below and click Test.',
      0,
    );
  }
  if (isAiStudioPreviewUrl(base)) {
    throw new ApiError(
      'AI Studio preview URLs (ais-dev / ais-pre) require a browser Google login and block Windows/Android apps. Publish your app to a public Cloud Run URL or connect your VPS / http://localhost:3000 server instead.',
      0,
    );
  }
}

async function safeFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const base = getApiBaseUrl();
    if (isNativeShell()) {
      const targetLabel = base || 'configured server';
      throw new ApiError(
        `Cannot connect to ${targetLabel}. Verify that your 365 Cloud Drive server is running, publicly reachable over HTTPS (or http://localhost:3000 on this PC), and not behind a browser-only preview proxy.`,
        0,
      );
    }
    throw new ApiError(
      err instanceof Error && err.message && err.message !== 'Failed to fetch'
        ? err.message
        : 'Network error: unable to reach the 365 Cloud Drive server. Please check your connection and try again.',
      0,
    );
  }
}

async function resolveBearerToken(): Promise<string | null> {
  if (activeAuthMode === 'password' && memoryAccessToken) {
    return memoryAccessToken;
  }
  await firebaseAuth.authStateReady();
  const fbUser = firebaseAuth.currentUser;
  if (fbUser) {
    return fbUser.getIdToken();
  }
  return memoryAccessToken;
}

export class ApiError extends Error {
  status: number;
  details?: Record<string, string[]>;

  constructor(message: string, status: number, details?: Record<string, string[]>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    tenantId?: string | null;
    skipAuth?: boolean;
    extraHeaders?: Record<string, string>;
  } = {},
): Promise<T> {
  assertNativeServerConfigured();

  const headers = new Headers();
  headers.set('X-Device-Type', detectClientPlatform());
  headers.set('X-Device-Name', detectDefaultDeviceName());
  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }
  if (options.tenantId) {
    headers.set('X-Tenant-Id', options.tenantId);
  }
  if (options.extraHeaders) {
    for (const [k, v] of Object.entries(options.extraHeaders)) {
      headers.set(k, v);
    }
  }

  if (!options.skipAuth) {
    const token = await resolveBearerToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }

  const targetUrl = resolveApiUrl(path);
  const credentials = getFetchCredentials();
  const doFetch = () =>
    safeFetch(targetUrl, {
      method: options.method ?? 'GET',
      headers,
      credentials,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

  let response = await doFetch();

  // Attempt single automatic token rotation if password access token expired
  if (response.status === 401 && activeAuthMode === 'password' && !options.skipAuth) {
    const nativeRt = getNativeRefreshToken();
    const refreshInit: RequestInit = isNativeShell()
      ? {
          method: 'POST',
          credentials: 'omit',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: nativeRt || '' }),
        }
      : {
          method: 'POST',
          credentials: 'include',
        };

    if (!isNativeShell() || nativeRt) {
      try {
        const refreshRes = await safeFetch(resolveApiUrl('/api/v1/auth/refresh'), refreshInit);
        if (refreshRes.ok) {
          const refreshed = (await refreshRes.json()) as {
            accessToken?: string;
            refreshToken?: string;
          };
          if (refreshed.accessToken) {
            memoryAccessToken = refreshed.accessToken;
            if (refreshed.refreshToken) {
              setNativeRefreshToken(refreshed.refreshToken);
            }
            headers.set('Authorization', `Bearer ${refreshed.accessToken}`);
            response = await doFetch();
          }
        }
      } catch {
        // Proceed with original 401 response
      }
    }
  } else if (
    response.status === 401 &&
    activeAuthMode === 'firebase' &&
    !options.skipAuth &&
    firebaseAuth.currentUser
  ) {
    try {
      const freshToken = await firebaseAuth.currentUser.getIdToken(true);
      headers.set('Authorization', `Bearer ${freshToken}`);
      response = await doFetch();
    } catch {
      // Proceed with original 401 response
    }
  } else if (response.status === 503 && !options.skipAuth) {
    await new Promise((resolve) => window.setTimeout(resolve, 800));
    response = await doFetch();
  }

  const text = await response.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!response.ok) {
        throw new ApiError(
          `Server returned unexpected response (HTTP ${response.status}). Make sure the Server URL points to your live 365 Cloud Drive backend.`,
          response.status,
        );
      }
    }
  }

  if (!response.ok) {
    throw new ApiError(
      typeof data['error'] === 'string' ? data['error'] : `Request failed (HTTP ${response.status}).`,
      response.status,
      data['details'] as Record<string, string[]> | undefined,
    );
  }

  return data as T;
}

const CHUNKED_UPLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024; // Files > 4 MiB use Cloud Run-safe chunked uploads
const DEFAULT_CLIENT_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB chunks stay safely below Cloud Run's 32 MiB limit

interface UploadResponsePayload {
  uploaded: {
    id: string;
    name: string;
    sizeBytes: number;
    duplicateOf: { id: string; name: string } | null;
  }[];
  failed: { name: string; error: string }[];
}

function parseUploadErrorMessage(status: number, responseText: string): string {
  if (responseText) {
    try {
      const parsed = JSON.parse(responseText) as {
        error?: unknown;
        failed?: { error?: string }[];
      };
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        return parsed.error;
      }
      if (parsed.failed?.[0]?.error) {
        return parsed.failed[0].error;
      }
    } catch {
      // Non-JSON proxy/gateway response (e.g., HTML 413/502/504 from Cloud Run)
    }
  }
  if (status === 413) {
    return 'File chunk exceeded the server request size limit (HTTP 413). Please retry.';
  }
  if (status === 401) {
    return 'Your session expired. Please sign in again and retry the upload.';
  }
  if (status === 502 || status === 503 || status === 504) {
    return `Upload server was temporarily busy (HTTP ${status}). Please try again.`;
  }
  return status > 0
    ? `Upload failed with server error (HTTP ${status}). Please try again.`
    : 'Network error while uploading file.';
}

async function sendSingleChunkXhr(params: {
  url: string;
  tenantId: string;
  token: string | null;
  chunk: Blob;
  onChunkProgress: (loadedBytes: number) => void;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', params.url, true);
    xhr.withCredentials = !isNativeShell();
    xhr.setRequestHeader('X-Tenant-Id', params.tenantId);
    xhr.setRequestHeader('X-Device-Type', detectClientPlatform());
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (params.token) {
      xhr.setRequestHeader('Authorization', `Bearer ${params.token}`);
    }

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable) {
        params.onChunkProgress(evt.loaded);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        params.onChunkProgress(params.chunk.size);
        resolve();
        return;
      }
      reject(new ApiError(parseUploadErrorMessage(xhr.status, xhr.responseText), xhr.status));
    };

    xhr.onerror = () => reject(new ApiError('Network error while uploading file chunk.', 0));
    xhr.send(params.chunk);
  });
}

async function uploadLargeFileChunked(params: {
  file: File;
  tenantId: string;
  folderId?: string | null;
  onProgress?: (percent: number, loadedBytes: number, totalBytes: number) => void;
}): Promise<UploadResponsePayload> {
  const totalBytes = params.file.size;
  let chunkSize = DEFAULT_CLIENT_CHUNK_BYTES;
  let totalChunks = Math.max(1, Math.ceil(totalBytes / chunkSize));

  const init = await apiRequest<{
    uploadId: string;
    jobId: string;
    provider: string;
    chunkSizeBytes?: number;
  }>('/api/v1/uploads/chunked/init', {
    method: 'POST',
    tenantId: params.tenantId,
    body: {
      fileName: params.file.name,
      mimeType: params.file.type || 'application/octet-stream',
      totalSize: totalBytes,
      totalChunks,
      folderId: params.folderId ?? null,
    },
  });

  if (init.chunkSizeBytes && init.chunkSizeBytes > 0 && init.chunkSizeBytes <= chunkSize) {
    chunkSize = init.chunkSizeBytes;
    totalChunks = Math.max(1, Math.ceil(totalBytes / chunkSize));
  }

  let uploadedBytesBeforeChunk = 0;

  try {
    for (let index = 0; index < totalChunks; index++) {
      const start = index * chunkSize;
      const end = Math.min(totalBytes, start + chunkSize);
      const slice = params.file.slice(start, end);
      const chunkUrl = resolveApiUrl(
        `/api/v1/uploads/chunked/${encodeURIComponent(init.uploadId)}/chunk?index=${index}&total=${totalChunks}`,
      );

      let chunkUploaded = false;
      let lastErr: unknown;

      for (let attempt = 1; attempt <= 3 && !chunkUploaded; attempt++) {
        try {
          const token = await resolveBearerToken();
          await sendSingleChunkXhr({
            url: chunkUrl,
            tenantId: params.tenantId,
            token,
            chunk: slice,
            onChunkProgress: (loadedInChunk) => {
              const combined = Math.min(totalBytes, uploadedBytesBeforeChunk + loadedInChunk);
              const pct = totalBytes > 0 ? Math.min(98, Math.round((combined / totalBytes) * 100)) : 98;
              params.onProgress?.(pct, combined, totalBytes);
            },
          });
          chunkUploaded = true;
        } catch (err) {
          lastErr = err;
          const retryable =
            err instanceof ApiError
              ? err.status === 0 || err.status === 429 || err.status >= 500
              : true;
          if (!retryable || attempt >= 3) {
            throw err;
          }
          await new Promise((r) => setTimeout(r, attempt * 900));
        }
      }

      if (!chunkUploaded) {
        throw lastErr instanceof Error ? lastErr : new ApiError('Chunk upload failed.', 0);
      }

      uploadedBytesBeforeChunk = end;
      const pct = totalBytes > 0 ? Math.min(98, Math.round((uploadedBytesBeforeChunk / totalBytes) * 100)) : 98;
      params.onProgress?.(pct, uploadedBytesBeforeChunk, totalBytes);
    }

    const finalized = await apiRequest<UploadResponsePayload>(
      `/api/v1/uploads/chunked/${encodeURIComponent(init.uploadId)}/complete`,
      {
        method: 'POST',
        tenantId: params.tenantId,
        body: {
          totalChunks,
          jobId: init.jobId,
        },
      },
    );

    params.onProgress?.(100, totalBytes, totalBytes);
    return finalized;
  } catch (err) {
    await apiRequest(`/api/v1/uploads/chunked/${encodeURIComponent(init.uploadId)}`, {
      method: 'DELETE',
      tenantId: params.tenantId,
    }).catch(() => undefined);
    throw err;
  }
}

export async function uploadFileWithProgress(params: {
  file: File;
  tenantId: string;
  folderId?: string | null;
  onProgress?: (percent: number, loadedBytes: number, totalBytes: number) => void;
}): Promise<UploadResponsePayload> {
  assertNativeServerConfigured();

  // Automatically use resilient 8 MiB chunked uploads for files > 4 MiB (prevents Cloud Run 32 MiB 413 errors)
  if (params.file.size > CHUNKED_UPLOAD_THRESHOLD_BYTES) {
    return uploadLargeFileChunked(params);
  }

  const token = await resolveBearerToken();
  const query = params.folderId ? `?folderId=${encodeURIComponent(params.folderId)}` : '';
  const url = resolveApiUrl(`/api/v1/uploads${query}`);

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.withCredentials = !isNativeShell();
    xhr.setRequestHeader('X-Tenant-Id', params.tenantId);
    xhr.setRequestHeader('X-Device-Type', detectClientPlatform());
    if (token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        const pct = Math.min(99, Math.round((evt.loaded / evt.total) * 100));
        params.onProgress?.(pct, evt.loaded, evt.total);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed = (xhr.responseText ? JSON.parse(xhr.responseText) : {}) as UploadResponsePayload;
          params.onProgress?.(100, params.file.size, params.file.size);
          resolve(parsed);
        } catch {
          reject(new ApiError('Server returned an unexpected upload response.', xhr.status));
        }
        return;
      }

      reject(new ApiError(parseUploadErrorMessage(xhr.status, xhr.responseText), xhr.status));
    };

    xhr.onerror = () => reject(new ApiError('Network error while uploading file.', 0));

    const formData = new FormData();
    formData.append('file', params.file, params.file.name);
    xhr.send(formData);
  });
}

export async function uploadFileVersion(params: {
  fileId: string;
  file: File;
  tenantId: string;
  changeNote?: string;
}): Promise<void> {
  assertNativeServerConfigured();
  const token = await resolveBearerToken();
  const headers = new Headers();
  headers.set('X-Tenant-Id', params.tenantId);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const formData = new FormData();
  if (params.changeNote?.trim()) {
    formData.append('changeNote', params.changeNote.trim());
  }
  formData.append('file', params.file, params.file.name);

  const query = params.changeNote?.trim()
    ? `?changeNote=${encodeURIComponent(params.changeNote.trim())}`
    : '';
  const res = await safeFetch(
    resolveApiUrl(`/api/v1/files/${encodeURIComponent(params.fileId)}/versions${query}`),
    {
      method: 'POST',
      headers,
      credentials: getFetchCredentials(),
      body: formData,
    },
  );
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    throw new ApiError(data.error || 'Failed to upload new file version.', res.status);
  }
}

export async function fetchAuthenticatedBlob(params: {
  fileId: string;
  tenantId: string;
  inline?: boolean;
}): Promise<{ blob: Blob; contentType: string }> {
  assertNativeServerConfigured();
  const token = await resolveBearerToken();
  const headers = new Headers();
  headers.set('X-Tenant-Id', params.tenantId);
  headers.set('X-Device-Type', detectClientPlatform());
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const url = resolveApiUrl(
    `/api/v1/downloads/${encodeURIComponent(params.fileId)}${params.inline ? '?inline=1' : ''}`,
  );
  const res = await safeFetch(url, { headers, credentials: getFetchCredentials() });
  if (!res.ok) {
    let msg = 'Failed to download file.';
    try {
      const errBody = (await res.json()) as { error?: string };
      if (errBody.error) msg = errBody.error;
    } catch {
      // ignore non-json
    }
    throw new ApiError(msg, res.status);
  }
  const blob = await res.blob();
  return {
    blob,
    contentType: res.headers.get('content-type') || 'application/octet-stream',
  };
}

export async function createDownloadTicketUrl(params: {
  fileId: string;
  tenantId: string;
  inline?: boolean;
}): Promise<{ url: string; sizeBytes: number; mimeType: string; fileName: string }> {
  const res = await apiRequest<{
    relativeUrl: string;
    sizeBytes: number;
    mimeType: string;
    fileName: string;
  }>(`/api/v1/downloads/${encodeURIComponent(params.fileId)}/ticket`, {
    method: 'POST',
    tenantId: params.tenantId,
    body: { inline: Boolean(params.inline) },
  });
  return {
    url: resolveApiUrl(res.relativeUrl),
    sizeBytes: res.sizeBytes,
    mimeType: res.mimeType,
    fileName: res.fileName,
  };
}

const DIRECT_DOWNLOAD_LIMIT_BYTES = 16 * 1024 * 1024;
const DOWNLOAD_RANGE_CHUNK_BYTES = 8 * 1024 * 1024;

export async function downloadUrlWithRangeChunks(params: {
  url: string;
  fileName: string;
  sizeBytes?: number;
  mimeType?: string;
  onProgress?: (percent: number, loadedBytes: number, totalBytes: number) => void;
}): Promise<void> {
  const totalBytes = params.sizeBytes ?? 0;

  if (totalBytes <= DIRECT_DOWNLOAD_LIMIT_BYTES) {
    const a = document.createElement('a');
    a.href = params.url;
    a.download = params.fileName;
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
    params.onProgress?.(100, totalBytes, totalBytes);
    return;
  }

  const parts: BlobPart[] = [];
  let offset = 0;

  while (offset < totalBytes) {
    const end = Math.min(offset + DOWNLOAD_RANGE_CHUNK_BYTES - 1, totalBytes - 1);
    let chunkBuf: ArrayBuffer | null = null;
    let lastErr: unknown;

    for (let attempt = 1; attempt <= 3 && !chunkBuf; attempt++) {
      try {
        const res = await safeFetch(params.url, {
          headers: { Range: `bytes=${offset}-${end}` },
        });
        if (!res.ok && res.status !== 206) {
          let msg = `Download failed (HTTP ${res.status}).`;
          try {
            const errJson = (await res.json()) as { error?: string };
            if (errJson.error) msg = errJson.error;
          } catch {
            // ignore non-json
          }
          throw new ApiError(msg, res.status);
        }
        chunkBuf = await res.arrayBuffer();
        if (chunkBuf.byteLength === 0) {
          throw new ApiError('Received empty data chunk from server.', 502);
        }
      } catch (err) {
        lastErr = err;
        const retryable =
          err instanceof ApiError ? err.status === 0 || err.status === 429 || err.status >= 500 : true;
        if (!retryable || attempt >= 3) throw err;
        await new Promise((r) => setTimeout(r, attempt * 900));
      }
    }

    if (!chunkBuf) {
      throw lastErr instanceof Error ? lastErr : new ApiError('Chunked download failed.', 0);
    }

    parts.push(chunkBuf);
    offset += chunkBuf.byteLength;
    const pct = totalBytes > 0 ? Math.min(99, Math.round((offset / totalBytes) * 100)) : 99;
    params.onProgress?.(pct, Math.min(offset, totalBytes), totalBytes);
  }

  const blob = new Blob(parts, { type: params.mimeType || 'application/octet-stream' });
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = params.fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 15000);
  params.onProgress?.(100, totalBytes, totalBytes);
}

export async function downloadFileReliably(params: {
  fileId: string;
  fileName: string;
  sizeBytes?: number;
  mimeType?: string;
  tenantId: string;
  onProgress?: (percent: number, loadedBytes: number, totalBytes: number) => void;
}): Promise<void> {
  const ticket = await createDownloadTicketUrl({
    fileId: params.fileId,
    tenantId: params.tenantId,
    inline: false,
  });
  await downloadUrlWithRangeChunks({
    url: ticket.url,
    fileName: params.fileName || ticket.fileName,
    sizeBytes: params.sizeBytes || ticket.sizeBytes,
    mimeType: params.mimeType || ticket.mimeType,
    onProgress: params.onProgress,
  });
}

export async function uploadVaultFile(params: {
  file: File;
  tenantId: string;
  vaultToken: string;
}): Promise<void> {
  assertNativeServerConfigured();
  const token = await resolveBearerToken();
  const headers = new Headers();
  headers.set('X-Tenant-Id', params.tenantId);
  headers.set('X-Vault-Token', params.vaultToken);
  headers.set('X-Device-Type', detectClientPlatform());
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const formData = new FormData();
  formData.append('file', params.file, params.file.name);
  const res = await safeFetch(resolveApiUrl('/api/v1/vault/upload'), {
    method: 'POST',
    headers,
    credentials: getFetchCredentials(),
    body: formData,
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    throw new ApiError(data.error || 'Failed to encrypt and upload file to Private Vault.', res.status);
  }
}

export async function fetchVaultBlob(params: {
  fileId: string;
  tenantId: string;
  vaultToken: string;
  inline?: boolean;
}): Promise<{ blob: Blob; contentType: string }> {
  assertNativeServerConfigured();
  const token = await resolveBearerToken();
  const headers = new Headers();
  headers.set('X-Tenant-Id', params.tenantId);
  headers.set('X-Vault-Token', params.vaultToken);
  headers.set('X-Device-Type', detectClientPlatform());
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const url = resolveApiUrl(
    `/api/v1/vault/files/${encodeURIComponent(params.fileId)}/content${params.inline ? '?inline=1' : ''}`,
  );
  const res = await safeFetch(url, { headers, credentials: getFetchCredentials() });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(data.error || 'Failed to decrypt Private Vault file.', res.status);
  }
  return {
    blob: await res.blob(),
    contentType: res.headers.get('content-type') || 'application/octet-stream',
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, idx);
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}

export function formatRelativeAction(action: string): string {
  const labels: Record<string, string> = {
    'auth.register': 'Account registered',
    'auth.login': 'Signed in with email',
    'auth.firebase_sync': 'Signed in with Google',
    'auth.logout': 'Signed out',
    'auth.password_reset_requested': 'Password reset requested',
    'tenant.created': 'Company workspace created',
    'tenant.updated': 'Workspace settings updated',
    'device.revoked': 'Device access revoked',
    'device.logout_all': 'Signed out from all devices',
    'admin.tenant_suspended': 'Workspace suspended by admin',
    'admin.tenant_active': 'Workspace reactivated by admin',
    'folder.created': 'Folder created',
    'folder.updated': 'Folder updated',
    'folder.trashed': 'Folder moved to trash',
    'folder.purged': 'Folder permanently deleted',
    'folder.restored': 'Folder restored',
    'file.uploaded': 'File uploaded',
    'file.updated': 'File updated',
    'file.copied': 'File copied',
    'file.trashed': 'File moved to trash',
    'file.purged': 'File permanently deleted',
    'file.restored': 'File restored',
    'file.downloaded': 'File downloaded',
    'file.previewed': 'File previewed',
    'bulk.delete': 'Bulk move to trash',
    'bulk.restore': 'Bulk restore',
    'bulk.permanent_delete': 'Bulk permanent delete',
    'bulk.move': 'Bulk move items',
    'bulk.star': 'Bulk starred items',
    'bulk.unstar': 'Bulk unstarred items',
    'telegram.auth_started': 'Telegram login initiated',
    'telegram.2fa_required': 'Telegram 2FA verification requested',
    'telegram.connected': 'Telegram storage account connected',
    'telegram.disconnected': 'Telegram session revoked & disconnected',
    'telegram.destination_added': 'Telegram storage destination configured',
    'telegram.references_scanned': 'Telegram file references scanned',
    'telegram.file_synced': 'Staged file synced to Telegram',
    'business.member_invited': 'Employee added to company workspace',
    'business.member_updated': 'Employee role or assignment updated',
    'business.member_removed': 'Employee removed from workspace',
    'business.department_created': 'Department created',
    'business.department_deleted': 'Department deleted',
    'business.branch_created': 'Branch created',
    'business.branch_deleted': 'Branch deleted',
    'sharing.permission_granted': 'Internal share permission granted',
    'sharing.permission_revoked': 'Internal share permission revoked',
    'sharing.link_created': 'External share link created',
    'sharing.link_updated': 'External share link updated',
    'sharing.link_revoked': 'External share link revoked',
    'file.version_uploaded': 'New file version uploaded',
    'file.version_restored': 'Earlier file version restored',
    'billing.plan_changed': 'Workspace subscription plan updated',
    'admin.user_suspended': 'User suspended by super admin',
    'admin.user_active': 'User reactivated by super admin',
    'admin.tenant_plan_updated': 'Tenant plan overridden by super admin',
    'admin.plan_templates_updated': 'Global plan templates updated',
    'admin.backup_created': 'Platform backup snapshot created',
    'vault.initialized': 'Private Vault AES-256-GCM initialized',
    'vault.unlocked': 'Private Vault unlocked',
    'vault.file_encrypted': 'File encrypted into Private Vault',
    'vault.file_deleted': 'Encrypted file removed from Private Vault',
    'sync.policy_created': 'Automatic backup rule created',
    'sync.pushed': 'Cross-device sync snapshot pushed',
    'sync.pulled': 'Cross-device sync snapshot pulled',
    'sync.conflict_resolved': 'Sync conflict resolved',
  };
  return labels[action] || action.replace(/\./g, ' ');
}
