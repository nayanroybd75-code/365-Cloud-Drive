import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Lock,
  Unlock,
  ShieldCheck,
  Upload,
  Search,
  Download,
  Eye,
  Trash2,
  FileText,
  Image as ImageIcon,
  Film,
  File as FileIcon,
  X,
} from 'lucide-react';
import {
  apiRequest,
  ApiError,
  fetchVaultBlob,
  formatBytes,
  formatDateTime,
  uploadVaultFile,
} from '../lib/api.ts';
import type { WorkspaceSummary } from '../types/index.ts';

interface VaultStatusData {
  configured: boolean;
  unlocked: boolean;
  cipher: string;
  kdf: string;
  autoLockMinutes: number;
  counts: { all: number; photo: number; video: number; document: number; file: number };
  totalEncryptedBytes: number;
}

interface VaultFileItem {
  id: string;
  name: string;
  mimeType: string;
  category: 'photo' | 'video' | 'document' | 'file' | string;
  originalSizeBytes: number;
  encryptedSizeBytes: number;
  storageProvider: string;
  cipher: string;
  createdAt: string;
}

interface PrivateVaultViewProps {
  workspace: WorkspaceSummary;
  onStorageMutated?: () => void;
}

const LOCKED_GRADIENTS = [
  'from-sky-600/40 via-indigo-700/35 to-slate-900',
  'from-violet-600/40 via-blue-700/30 to-slate-900',
  'from-amber-500/35 via-rose-600/30 to-slate-900',
  'from-emerald-600/35 via-teal-700/30 to-slate-900',
  'from-cyan-600/35 via-blue-800/35 to-slate-900',
  'from-indigo-600/40 via-slate-700/35 to-slate-900',
];

export const PrivateVaultView: React.FC<PrivateVaultViewProps> = ({
  workspace,
  onStorageMutated,
}) => {
  // Strictly in React memory — never stored in localStorage/sessionStorage
  const [vaultToken, setVaultToken] = useState<string | null>(null);
  const [status, setStatus] = useState<VaultStatusData | null>(null);
  const [files, setFiles] = useState<VaultFileItem[]>([]);
  const [category, setCategory] = useState<'all' | 'photo' | 'video' | 'document' | 'file'>('all');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Setup / Unlock form state
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [autoLockMinutes, setAutoLockMinutes] = useState(15);
  const [submittingGate, setSubmittingGate] = useState(false);

  // Upload & Preview state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [previewItem, setPreviewItem] = useState<{
    file: VaultFileItem;
    objectUrl: string;
    contentType: string;
  } | null>(null);

  const loadStatus = useCallback(
    async (activeToken: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const res = await apiRequest<VaultStatusData>('/api/v1/vault/status', {
          tenantId: workspace.id,
          extraHeaders: activeToken ? { 'X-Vault-Token': activeToken } : undefined,
        });
        setStatus(res);
        if (!res.unlocked && activeToken) {
          setVaultToken(null);
        }
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Unable to load Private Vault.');
      } finally {
        setLoading(false);
      }
    },
    [workspace.id],
  );

  const loadVaultFiles = useCallback(
    async (activeToken: string, cat: string, query: string) => {
      try {
        const params = new URLSearchParams();
        if (cat !== 'all') params.set('category', cat);
        if (query.trim()) params.set('q', query.trim());
        const res = await apiRequest<{ files: VaultFileItem[] }>(
          `/api/v1/vault/files?${params.toString()}`,
          {
            tenantId: workspace.id,
            extraHeaders: { 'X-Vault-Token': activeToken },
          },
        );
        setFiles(res.files);
      } catch (err) {
        if (err instanceof ApiError && err.status === 423) {
          setVaultToken(null);
          setFiles([]);
          setError('Private Vault session locked. Please unlock again.');
        } else {
          setError(err instanceof ApiError ? err.message : 'Failed to list encrypted files.');
        }
      }
    },
    [workspace.id],
  );

  useEffect(() => {
    setVaultToken(null);
    setFiles([]);
    void loadStatus(null);
  }, [workspace.id, loadStatus]);

  useEffect(() => {
    if (vaultToken) {
      void loadVaultFiles(vaultToken, category, search);
    }
  }, [vaultToken, category, search, loadVaultFiles]);

  useEffect(() => {
    return () => {
      if (previewItem?.objectUrl) {
        URL.revokeObjectURL(previewItem.objectUrl);
      }
    };
  }, [previewItem]);

  const handleSetupVault = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setFeedback(null);
    if (passcode.length < 6) {
      setError('Vault password must be at least 6 characters.');
      return;
    }
    if (passcode !== confirmPasscode) {
      setError('Passwords do not match.');
      return;
    }
    setSubmittingGate(true);
    try {
      const res = await apiRequest<{ vaultToken: string }>('/api/v1/vault/setup', {
        method: 'POST',
        tenantId: workspace.id,
        body: { passcode, autoLockMinutes },
      });
      setVaultToken(res.vaultToken);
      setPasscode('');
      setConfirmPasscode('');
      setFeedback('Private Vault initialized with AES-256-GCM encryption.');
      await loadStatus(res.vaultToken);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to initialize Private Vault.');
    } finally {
      setSubmittingGate(false);
    }
  };

  const handleUnlockVault = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setFeedback(null);
    setSubmittingGate(true);
    try {
      const res = await apiRequest<{ vaultToken: string }>('/api/v1/vault/unlock', {
        method: 'POST',
        tenantId: workspace.id,
        body: { passcode },
      });
      setVaultToken(res.vaultToken);
      setPasscode('');
      await loadStatus(res.vaultToken);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Incorrect vault password.');
    } finally {
      setSubmittingGate(false);
    }
  };

  const handleLockVault = async () => {
    if (vaultToken) {
      await apiRequest('/api/v1/vault/lock', {
        method: 'POST',
        tenantId: workspace.id,
        extraHeaders: { 'X-Vault-Token': vaultToken },
      }).catch(() => undefined);
    }
    setVaultToken(null);
    setFiles([]);
    setFeedback('Private Vault locked and decryption key wiped from session memory.');
    await loadStatus(null);
  };

  const handleUploadEncrypted = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || !vaultToken) return;
    setUploading(true);
    setError(null);
    setFeedback(null);
    try {
      for (const file of Array.from(fileList)) {
        await uploadVaultFile({ file, tenantId: workspace.id, vaultToken });
      }
      setFeedback(`Encrypted ${fileList.length} file(s) with AES-256-GCM and stored securely.`);
      await loadStatus(vaultToken);
      await loadVaultFiles(vaultToken, category, search);
      onStorageMutated?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Encrypted upload failed.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handlePreviewDecrypted = async (item: VaultFileItem) => {
    if (!vaultToken) return;
    setError(null);
    try {
      const { blob, contentType } = await fetchVaultBlob({
        fileId: item.id,
        tenantId: workspace.id,
        vaultToken,
        inline: true,
      });
      if (previewItem?.objectUrl) URL.revokeObjectURL(previewItem.objectUrl);
      const objectUrl = URL.createObjectURL(blob);
      setPreviewItem({ file: item, objectUrl, contentType });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not decrypt file preview.');
    }
  };

  const handleDownloadDecrypted = async (item: VaultFileItem) => {
    if (!vaultToken) return;
    setError(null);
    try {
      const { blob } = await fetchVaultBlob({
        fileId: item.id,
        tenantId: workspace.id,
        vaultToken,
        inline: false,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = item.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not decrypt and download file.');
    }
  };

  const handleDeleteVaultFile = async (item: VaultFileItem) => {
    if (!vaultToken) return;
    setError(null);
    try {
      await apiRequest(`/api/v1/vault/files/${item.id}`, {
        method: 'DELETE',
        tenantId: workspace.id,
        extraHeaders: { 'X-Vault-Token': vaultToken },
      });
      setFeedback(`Removed ${item.name} from Private Vault.`);
      await loadStatus(vaultToken);
      await loadVaultFiles(vaultToken, category, search);
      onStorageMutated?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to delete encrypted file.');
    }
  };

  const renderCategoryIcon = (cat: string) => {
    if (cat === 'photo') return ImageIcon;
    if (cat === 'video') return Film;
    if (cat === 'document') return FileText;
    return FileIcon;
  };

  if (loading && !status) {
    return (
      <div className="h-96 rounded-2xl bg-slate-950 border border-slate-800 animate-pulse" />
    );
  }

  const isUnlocked = Boolean(vaultToken && status?.unlocked);
  const lockedTileCount = Math.max(6, Math.min(9, status?.counts.all ?? 6));

  return (
    <div className="rounded-2xl bg-slate-950 text-slate-100 border border-slate-800 p-6 sm:p-8 space-y-6">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-sky-500/15 border border-sky-400/30 flex items-center justify-center text-sky-400 shrink-0">
            {isUnlocked ? <Unlock className="w-5 h-5" /> : <Lock className="w-5 h-5" />}
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight text-white">Private Vault</h1>
            <p className="text-xs text-slate-400 mt-0.5">
              AES-256-GCM encrypted file storage
              <span className="mx-1.5" aria-hidden="true">·</span>
              {status?.counts.all ?? 0} protected items
              <span className="mx-1.5" aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {formatBytes(status?.totalEncryptedBytes ?? 0)}
              </span>
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {isUnlocked && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => void handleUploadEncrypted(e.target.files)}
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="px-4 py-2 text-xs font-medium rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>{uploading ? 'Encrypting...' : 'Encrypt & Upload'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleLockVault()}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700 text-slate-200 hover:bg-slate-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Lock className="w-3.5 h-3.5" />
                <span>Lock Vault</span>
              </button>
            </>
          )}
        </div>
      </div>

      {feedback && (
        <div className="p-3 rounded-lg bg-emerald-950/60 border border-emerald-800/70 text-xs text-emerald-300 flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 shrink-0" />
          <span>{feedback}</span>
        </div>
      )}
      {error && (
        <div className="p-3 rounded-lg bg-red-950/60 border border-red-800/70 text-xs text-red-300">
          {error}
        </div>
      )}

      {/* Segmented Category Bar + Search */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-900 border border-slate-800 self-start">
          {(
            [
              ['all', `All (${status?.counts.all ?? 0})`],
              ['photo', `Photos (${status?.counts.photo ?? 0})`],
              ['video', `Videos (${status?.counts.video ?? 0})`],
              ['document', `Documents (${status?.counts.document ?? 0})`],
              ['file', `Files (${status?.counts.file ?? 0})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setCategory(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                category === id
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {isUnlocked && (
          <div className="relative w-full md:w-64">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search encrypted files..."
              className="w-full pl-8 pr-3 py-2 text-xs rounded-lg bg-slate-900 border border-slate-800 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-sky-500"
            />
          </div>
        )}
      </div>

      {/* Locked / Setup Gate vs Unlocked Vault Grid */}
      {!isUnlocked ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-center pt-2">
          {/* Left: Blurred Locked Vault Visual Grid (Inspired by Reference Image 2) */}
          <div className="lg:col-span-6 grid grid-cols-3 gap-3">
            {Array.from({ length: lockedTileCount }).map((_, idx) => (
              <div
                key={idx}
                className={`relative aspect-square rounded-2xl border border-slate-700/80 bg-gradient-to-br ${
                  LOCKED_GRADIENTS[idx % LOCKED_GRADIENTS.length]
                } overflow-hidden flex items-center justify-center`}
              >
                <div className="absolute inset-0 backdrop-blur-md bg-slate-950/35" />
                <div className="relative z-10 w-9 h-9 rounded-xl bg-sky-400/20 border border-sky-300/40 text-sky-300 flex items-center justify-center">
                  <Lock className="w-4 h-4" />
                </div>
              </div>
            ))}
          </div>

          {/* Right: Password Setup or Unlock Form */}
          <div className="lg:col-span-6 rounded-xl bg-slate-900/90 border border-slate-800 p-6 space-y-5">
            <div className="space-y-1">
              <h2 className="text-lg font-semibold text-white">
                {status?.configured ? 'Unlock Private Vault' : 'Create Private Vault Password'}
              </h2>
              <p className="text-xs text-slate-400 leading-relaxed">
                {status?.configured
                  ? 'Enter your vault password to unwrap your AES-256-GCM master key in server memory. Your key is automatically zeroed when locked or expired.'
                  : 'Protect sensitive photos, videos, and legal documents with a dedicated vault password. Files are encrypted with unique 96-bit IVs before reaching Telegram or staging storage.'}
              </p>
            </div>

            <form
              onSubmit={status?.configured ? handleUnlockVault : handleSetupVault}
              className="space-y-4"
            >
              <div className="space-y-1.5">
                <label htmlFor="vault-pass" className="block text-xs font-medium text-slate-300">
                  Vault Password
                </label>
                <input
                  id="vault-pass"
                  type="password"
                  required
                  minLength={status?.configured ? 1 : 6}
                  value={passcode}
                  onChange={(e) => setPasscode(e.target.value)}
                  placeholder="Enter strong vault password"
                  className="w-full px-3.5 py-2.5 text-sm rounded-lg bg-slate-950 border border-slate-700 text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>

              {!status?.configured && (
                <>
                  <div className="space-y-1.5">
                    <label
                      htmlFor="vault-confirm"
                      className="block text-xs font-medium text-slate-300"
                    >
                      Confirm Vault Password
                    </label>
                    <input
                      id="vault-confirm"
                      type="password"
                      required
                      minLength={6}
                      value={confirmPasscode}
                      onChange={(e) => setConfirmPasscode(e.target.value)}
                      placeholder="Re-enter vault password"
                      className="w-full px-3.5 py-2.5 text-sm rounded-lg bg-slate-950 border border-slate-700 text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-sky-500"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label
                      htmlFor="vault-autolock"
                      className="block text-xs font-medium text-slate-300"
                    >
                      Auto-Lock Timeout
                    </label>
                    <select
                      id="vault-autolock"
                      value={autoLockMinutes}
                      onChange={(e) => setAutoLockMinutes(Number(e.target.value))}
                      className="w-full px-3 py-2 text-xs rounded-lg bg-slate-950 border border-slate-700 text-white"
                    >
                      <option value={5}>5 minutes</option>
                      <option value={15}>15 minutes (Recommended)</option>
                      <option value={30}>30 minutes</option>
                      <option value={60}>60 minutes</option>
                    </select>
                  </div>
                </>
              )}

              <button
                type="submit"
                disabled={submittingGate}
                className="w-full py-2.5 text-xs font-semibold rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 transition-colors disabled:opacity-60"
              >
                {submittingGate
                  ? 'Verifying...'
                  : status?.configured
                    ? 'Unlock with AES-256-GCM Key'
                    : 'Initialize Encrypted Vault'}
              </button>
            </form>

            <div className="pt-3 border-t border-slate-800 flex items-center justify-between text-[11px] text-slate-400">
              <span>Cipher: AES-256-GCM</span>
              <span>Key Derivation: Argon2id + scrypt</span>
            </div>
          </div>
        </div>
      ) : files.length === 0 ? (
        <div className="py-16 text-center space-y-3 rounded-xl border border-dashed border-slate-800 bg-slate-900/40">
          <ShieldCheck className="w-8 h-8 text-sky-400 mx-auto" />
          <p className="text-sm font-medium text-white">Your Private Vault is unlocked and empty</p>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            Upload photos, videos, passports, contracts, or keys. Every byte is authenticated and
            encrypted with AES-256-GCM before storage.
          </p>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="px-4 py-2 text-xs font-medium rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 transition-colors"
          >
            Upload First Encrypted File
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {files.map((item) => {
            const Icon = renderCategoryIcon(item.category);
            return (
              <div
                key={item.id}
                className="p-4 rounded-xl bg-slate-900 border border-slate-800 hover:border-sky-500/50 transition-colors flex flex-col justify-between gap-4"
              >
                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 rounded-lg bg-sky-500/15 text-sky-400 flex items-center justify-center shrink-0">
                    <Icon className="w-5 h-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-white truncate">{item.name}</p>
                    <p className="text-[11px] text-slate-400 mt-0.5 font-mono tabular-nums">
                      {formatBytes(item.originalSizeBytes)} · AES-256-GCM ·{' '}
                      {item.storageProvider === 'telegram' ? 'Telegram' : 'Staging'}
                    </p>
                    <p className="text-[11px] text-slate-500 mt-0.5 font-mono tabular-nums">
                      {formatDateTime(item.createdAt)}
                    </p>
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-800">
                  <button
                    type="button"
                    onClick={() => void handlePreviewDecrypted(item)}
                    className="px-2.5 py-1.5 text-xs rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 inline-flex items-center gap-1"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>Decrypt</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownloadDecrypted(item)}
                    className="px-2.5 py-1.5 text-xs rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 inline-flex items-center gap-1"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Save</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteVaultFile(item)}
                    aria-label="Delete encrypted file"
                    className="p-1.5 text-xs rounded-md text-red-400 hover:bg-red-950/60"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Decrypted Preview Lightbox */}
      {previewItem && (
        <div className="fixed inset-0 z-50 bg-slate-950/85 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-4xl w-full max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white truncate">{previewItem.file.name}</p>
                <p className="text-[11px] text-slate-400">
                  Decrypted in memory · AES-256-GCM Verified
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  URL.revokeObjectURL(previewItem.objectUrl);
                  setPreviewItem(null);
                }}
                aria-label="Close decrypted preview"
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-auto p-6 flex items-center justify-center bg-slate-950">
              {previewItem.contentType.startsWith('image/') ? (
                <img
                  src={previewItem.objectUrl}
                  alt={previewItem.file.name}
                  referrerPolicy="no-referrer"
                  className="max-h-[70vh] max-w-full rounded-lg object-contain"
                />
              ) : previewItem.contentType.startsWith('video/') ? (
                <video
                  src={previewItem.objectUrl}
                  controls
                  className="max-h-[70vh] max-w-full rounded-lg"
                />
              ) : previewItem.contentType === 'application/pdf' ||
                previewItem.contentType.startsWith('text/') ? (
                <iframe
                  src={previewItem.objectUrl}
                  title={previewItem.file.name}
                  className="w-full h-[70vh] rounded-lg bg-white"
                />
              ) : (
                <div className="text-center space-y-3 py-10">
                  <FileIcon className="w-10 h-10 text-slate-400 mx-auto" />
                  <p className="text-sm text-slate-300">
                    Decryption succeeded. Download to inspect this file format locally.
                  </p>
                  <button
                    type="button"
                    onClick={() => void handleDownloadDecrypted(previewItem.file)}
                    className="px-4 py-2 text-xs font-medium rounded-lg bg-sky-500 text-slate-950"
                  >
                    Download Decrypted File
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
