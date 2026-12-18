import React, { useCallback, useEffect, useState } from 'react';
import { Cloud, Download, FileText, Folder, Lock, ShieldCheck } from 'lucide-react';
import { formatBytes, formatDateTime } from '../lib/api.ts';

interface PublicSharePayload {
  token: string;
  permission: 'view' | 'download';
  requiresPassword: boolean;
  unlocked: boolean;
  expiresAt: string | null;
  maxDownloads: number | null;
  downloadCount: number;
  targetType: 'file' | 'folder';
  file: {
    id: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    storageProvider: string;
    updatedAt: string;
  } | null;
  folder: {
    id: string;
    name: string;
    files: { id: string; name: string; mimeType: string; sizeBytes: number }[];
  } | null;
}

interface PublicShareViewProps {
  token: string;
}

export const PublicShareView: React.FC<PublicShareViewProps> = ({ token }) => {
  const [share, setShare] = useState<PublicSharePayload | null>(null);
  const [unlockToken, setUnlockToken] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(true);
  const [unlocking, setUnlocking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [textPreview, setTextPreview] = useState<string | null>(null);

  const fetchShare = useCallback(
    async (activeUnlockToken?: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const headers: Record<string, string> = {};
        if (activeUnlockToken) {
          headers['X-Share-Token'] = activeUnlockToken;
        }
        const res = await fetch(`/api/v1/sharing/public/${encodeURIComponent(token)}`, { headers });
        const data = (await res.json()) as { share?: PublicSharePayload; error?: string };
        if (!res.ok || !data.share) {
          throw new Error(data.error || 'This shared link is unavailable.');
        }
        setShare(data.share);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load shared link.');
      } finally {
        setLoading(false);
      }
    },
    [token],
  );

  useEffect(() => {
    void fetchShare(null);
  }, [fetchShare]);

  // Safe inline preview loader for single unlocked file
  useEffect(() => {
    if (!share?.unlocked || !share.file) return;
    const mime = share.file.mimeType;
    const previewable =
      mime.startsWith('image/') ||
      mime === 'application/pdf' ||
      mime === 'text/plain' ||
      mime === 'video/mp4' ||
      mime.startsWith('audio/');
    if (!previewable) return;

    let objectUrl: string | null = null;
    let active = true;

    const loadPreview = async () => {
      try {
        const headers: Record<string, string> = {};
        if (unlockToken) headers['X-Share-Token'] = unlockToken;
        const res = await fetch(
          `/api/v1/sharing/public/${encodeURIComponent(token)}/download?inline=1`,
          { headers },
        );
        if (!res.ok || !active) return;
        const blob = await res.blob();
        if (mime === 'text/plain') {
          const text = await blob.text();
          if (active) setTextPreview(text.slice(0, 100_000));
        } else {
          objectUrl = URL.createObjectURL(blob);
          if (active) setPreviewUrl(objectUrl);
        }
      } catch {
        // Preview optional
      }
    };

    void loadPreview();
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [share, token, unlockToken]);

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setUnlocking(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/sharing/public/${encodeURIComponent(token)}/unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const data = (await res.json()) as { unlockToken?: string; error?: string };
      if (!res.ok || !data.unlockToken) {
        throw new Error(data.error || 'Incorrect password.');
      }
      setUnlockToken(data.unlockToken);
      setPassword('');
      await fetchShare(data.unlockToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unlock link.');
    } finally {
      setUnlocking(false);
    }
  };

  const handleDownload = async (fileId?: string, fileName?: string) => {
    setError(null);
    try {
      const headers: Record<string, string> = {};
      if (unlockToken) headers['X-Share-Token'] = unlockToken;
      const query = fileId ? `?fileId=${encodeURIComponent(fileId)}` : '';
      const res = await fetch(
        `/api/v1/sharing/public/${encodeURIComponent(token)}/download${query}`,
        { headers },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || 'Download failed.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName || share?.file?.name || 'download';
      a.click();
      URL.revokeObjectURL(url);
      await fetchShare(unlockToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed.');
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col">
      <header className="h-16 px-6 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between">
        <a href="/" className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-blue-700 text-white flex items-center justify-center">
            <Cloud className="w-4 h-4" />
          </div>
          <span className="text-base font-bold tracking-tight text-slate-900 dark:text-white">
            365 Cloud Drive
          </span>
        </a>
        <span className="text-xs text-slate-500 dark:text-slate-400 inline-flex items-center gap-1.5">
          <ShieldCheck className="w-4 h-4 text-emerald-600" />
          <span>Secure Shared Link</span>
        </span>
      </header>

      <main className="flex-1 flex items-center justify-center p-6">
        <div className="w-full max-w-2xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-8 space-y-6">
          {loading ? (
            <p className="text-sm text-slate-500 text-center py-8">Loading shared item...</p>
          ) : error && !share ? (
            <div className="text-center py-6 space-y-2">
              <p className="text-base font-semibold text-slate-900 dark:text-white">
                Link Unavailable
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">{error}</p>
            </div>
          ) : share && share.requiresPassword && !share.unlocked ? (
            <form onSubmit={handleUnlock} className="space-y-4 max-w-sm mx-auto py-4">
              <div className="text-center space-y-1.5">
                <Lock className="w-6 h-6 text-blue-700 dark:text-blue-400 mx-auto" />
                <h1 className="text-lg font-bold text-slate-900 dark:text-white">
                  Password Protected Share
                </h1>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Enter the link password to unlock access.
                </p>
              </div>
              {error && (
                <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                  {error}
                </div>
              )}
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter password"
                className="w-full px-3.5 py-2.5 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
              />
              <button
                type="submit"
                disabled={unlocking}
                className="w-full py-2.5 text-sm font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white disabled:opacity-60"
              >
                {unlocking ? 'Verifying...' : 'Unlock Shared Link'}
              </button>
            </form>
          ) : share?.file ? (
            <div className="space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 dark:border-slate-800 pb-4">
                <div className="flex items-center gap-3 min-w-0">
                  <FileText className="w-6 h-6 text-blue-700 dark:text-blue-400 shrink-0" />
                  <div className="min-w-0">
                    <h1 className="text-lg font-bold text-slate-900 dark:text-white truncate">
                      {share.file.name}
                    </h1>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                      {formatBytes(share.file.sizeBytes)} · {share.file.mimeType} · Updated{' '}
                      {formatDateTime(share.file.updatedAt)}
                    </p>
                  </div>
                </div>
                {share.permission === 'download' && (
                  <button
                    type="button"
                    onClick={() => void handleDownload()}
                    className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white inline-flex items-center gap-1.5 whitespace-nowrap self-start sm:self-auto"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download File</span>
                  </button>
                )}
              </div>

              {error && (
                <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                  {error}
                </div>
              )}

              {/* Safe Preview Area */}
              {previewUrl && share.file.mimeType.startsWith('image/') && (
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3 flex justify-center">
                  <img
                    src={previewUrl}
                    alt={share.file.name}
                    className="max-h-96 object-contain rounded"
                  />
                </div>
              )}
              {previewUrl && share.file.mimeType === 'application/pdf' && (
                <iframe
                  title={share.file.name}
                  src={previewUrl}
                  className="w-full h-96 rounded-lg border border-slate-200 dark:border-slate-800"
                />
              )}
              {previewUrl && share.file.mimeType === 'video/mp4' && (
                <video
                  src={previewUrl}
                  controls
                  className="w-full max-h-96 rounded-lg bg-black"
                />
              )}
              {previewUrl && share.file.mimeType.startsWith('audio/') && (
                <audio src={previewUrl} controls className="w-full" />
              )}
              {textPreview !== null && (
                <pre className="p-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-mono overflow-auto max-h-96 whitespace-pre-wrap">
                  {textPreview}
                </pre>
              )}

              <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <span>
                  Access: {share.permission === 'download' ? 'View & Download' : 'View Only'}
                </span>
                <span className="font-mono tabular-nums">
                  Downloads: {share.downloadCount}
                  {share.maxDownloads != null ? ` / ${share.maxDownloads}` : ''}
                  {share.expiresAt ? ` · Expires ${formatDateTime(share.expiresAt)}` : ''}
                </span>
              </div>
            </div>
          ) : share?.folder ? (
            <div className="space-y-4">
              <div className="flex items-center gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
                <Folder className="w-6 h-6 text-blue-700 dark:text-blue-400" />
                <div>
                  <h1 className="text-lg font-bold text-slate-900 dark:text-white">
                    {share.folder.name}
                  </h1>
                  <p className="text-xs text-slate-500">
                    {share.folder.files.length} shared files
                  </p>
                </div>
              </div>
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {share.folder.files.map((f) => (
                  <div key={f.id} className="py-2.5 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 dark:text-white truncate">
                        {f.name}
                      </p>
                      <p className="text-xs text-slate-500 font-mono tabular-nums">
                        {formatBytes(f.sizeBytes)}
                      </p>
                    </div>
                    {share.permission === 'download' && (
                      <button
                        type="button"
                        onClick={() => void handleDownload(f.id, f.name)}
                        className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Download</span>
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </main>
    </div>
  );
};
