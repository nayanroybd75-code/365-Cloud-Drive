import { firebaseAuth } from '../../lib/firebase.ts';
import {
  detectClientPlatform,
  detectDefaultDeviceName,
  resolveApiUrl,
} from './platform.ts';

// Strictly in-memory token store (never written to localStorage/sessionStorage)
let memoryAccessToken: string | null = null;
let activeAuthMode: 'firebase' | 'password' | null = null;

export function setPasswordSessionToken(token: string | null) {
  memoryAccessToken = token;
  activeAuthMode = token ? 'password' : null;
}

export function setFirebaseAuthMode() {
  memoryAccessToken = null;
  activeAuthMode = 'firebase';
}

export function clearAuthTokens() {
  memoryAccessToken = null;
  activeAuthMode = null;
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
  const doFetch = () =>
    fetch(targetUrl, {
      method: options.method ?? 'GET',
      headers,
      credentials: 'include',
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

  let response = await doFetch();

  // Attempt single automatic token rotation if password access token expired
  if (response.status === 401 && activeAuthMode === 'password' && !options.skipAuth) {
    const refreshRes = await fetch(resolveApiUrl('/api/v1/auth/refresh'), {
      method: 'POST',
      credentials: 'include',
    });
    if (refreshRes.ok) {
      const refreshed = (await refreshRes.json()) as { accessToken?: string };
      if (refreshed.accessToken) {
        memoryAccessToken = refreshed.accessToken;
        headers.set('Authorization', `Bearer ${refreshed.accessToken}`);
        response = await doFetch();
      }
    }
  }

  const text = await response.text();
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};

  if (!response.ok) {
    throw new ApiError(
      typeof data['error'] === 'string' ? data['error'] : 'Request failed.',
      response.status,
      data['details'] as Record<string, string[]> | undefined,
    );
  }

  return data as T;
}

export async function uploadFileWithProgress(params: {
  file: File;
  tenantId: string;
  folderId?: string | null;
  onProgress?: (percent: number, loadedBytes: number, totalBytes: number) => void;
}): Promise<{
  uploaded: {
    id: string;
    name: string;
    sizeBytes: number;
    duplicateOf: { id: string; name: string } | null;
  }[];
  failed: { name: string; error: string }[];
}> {
  const token = await resolveBearerToken();
  const query = params.folderId ? `?folderId=${encodeURIComponent(params.folderId)}` : '';
  const url = resolveApiUrl(`/api/v1/uploads${query}`);

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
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
      try {
        const parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {};
        if (xhr.status >= 200 && xhr.status < 300) {
          params.onProgress?.(100, params.file.size, params.file.size);
          resolve(parsed);
        } else {
          reject(
            new ApiError(
              typeof parsed.error === 'string'
                ? parsed.error
                : parsed.failed?.[0]?.error || 'Upload failed.',
              xhr.status,
            ),
          );
        }
      } catch {
        reject(new ApiError('Invalid upload response from server.', xhr.status));
      }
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
  const res = await fetch(
    resolveApiUrl(`/api/v1/files/${encodeURIComponent(params.fileId)}/versions${query}`),
    {
      method: 'POST',
      headers,
      credentials: 'include',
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
  const res = await fetch(url, { headers, credentials: 'include' });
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

export async function uploadVaultFile(params: {
  file: File;
  tenantId: string;
  vaultToken: string;
}): Promise<void> {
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
  const res = await fetch(resolveApiUrl('/api/v1/vault/upload'), {
    method: 'POST',
    headers,
    credentials: 'include',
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
  const res = await fetch(url, { headers, credentials: 'include' });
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
