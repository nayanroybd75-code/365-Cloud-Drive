import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Cloud, Download, FileText, Folder, Loader2, Lock, ShieldCheck } from 'lucide-react';
import { downloadUrlWithRangeChunks, formatBytes, formatDateTime } from '../lib/api.ts';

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
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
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

  // Direct Range-streamed preview URL (zero JS Blob buffering — supports large audio/video)
  const directPreviewUrl = useMemo(() => {
    if (!share?.unlocked || !share.file) return null;
    const params = new URLSearchParams({ inline: '1' });
    if (unlockToken) params.set('unlockToken', unlockToken);
    return `/api/v1/sharing/public/${encodeURIComponent(token)}/download?${params.toString()}`;
  }, [share, token, unlockToken]);

  // Load plain text preview only (bounded snippet)
  useEffect(() => {
    if (!share?.unlocked || !share.file || !directPreviewUrl) {
      setTextPreview(null);
      return;
    }
    const mime = share.file.mimeType.toLowerCase();
    if (mime !== 'text/plain' && mime !== 'text/csv' && mime !== 'application/json') {
      setTextPreview(null);
      return;
    }
    let active = true;
    void (async () => {
      try {
        const res = await fetch(directPreviewUrl, { headers: { Range: 'bytes=0-100000' } });
        if (!res.ok || !active) return;
        const text = await res.text();
        if (active) setTextPreview(text.slice(0, 100_000));
      } catch {
        // Optional preview
      }
    })();
    return () => {
      active = false;
    };
  }, [share, directPreviewUrl]);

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

  const handleDownload = async (fileId?: string, fileName?: string, sizeBytes?: number, mimeType?: string) => {
    const key = fileId || share?.file?.id || 'main';
    setDownloadingId(key);
    setDownloadProgress(0);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (fileId) params.set('fileId', fileId);
      if (unlockToken) params.set('unlockToken', unlockToken);
      const qs = params.toString();
      const url = `/api/v1/sharing/public/${encodeURIComponent(token)}/download${qs ? `?${qs}` : ''}`;

      await downloadUrlWithRangeChunks({
        url,
        fileName: fileName || share?.file?.name || 'download',
        sizeBytes: sizeBytes ?? share?.file?.sizeBytes ?? 0,
        mimeType: mimeType || share?.file?.mimeType,
        onProgress: (pct) => setDownloadProgress(pct),
      });

      await fetchShare(unlockToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setDownloadingId(null);
      setDownloadProgress(0);
    }
  };

  const fileMime = share?.file?.mimeType.toLowerCase() || '';

  return (
    <div className="min-h-screen glass-canvas text-slate-900 dark:text-slate-100 flex flex-col">
      <header className="sticky top-0 z-20 h-16 px-4 sm:px-6 bg-white/90 dark:bg-slate-950/90 backdrop-blur-xl border-b border-slate-200/70 dark:border-white/10 flex items-center justify-between gap-3">
        <a href="/" className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shrink-0 shadow-xs">
            <Cloud className="w-4 h-4" />
          </div>
          <span className="text-base font-bold tracking-tight text-slate-900 dark:text-white truncate">
            365 Cloud Drive
          </span>
        </a>
        <span className="text-xs text-slate-600 dark:text-slate-300 inline-flex items-center gap-1.5 shrink-0">
          <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          <span className="hidden sm:inline">Protected Shared Link</span>
          <span className="sm:hidden">Protected</span>
        </span>
      </header>

      <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
        <div className="w-full max-w-2xl rounded-3xl glass-panel p-5 sm:p-8 space-y-6">
          {loading ? (
            <div className="py-12 flex flex-col items-center gap-3 text-slate-500 dark:text-slate-400">
              <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
              <p className="text-sm">Loading shared item...</p>
            </div>
          ) : error && !share ? (
            <div className="text-center py-8 space-y-2">
              <p className="text-base font-semibold text-slate-900 dark:text-white">
                Link Unavailable
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-400">{error}</p>
            </div>
          ) : share && share.requiresPassword && !share.unlocked ? (
            <form onSubmit={handleUnlock} className="space-y-4 max-w-sm mx-auto py-4">
              <div className="text-center space-y-1.5">
                <div className="w-12 h-12 rounded-2xl bg-blue-600/10 text-blue-700 dark:text-blue-400 flex items-center justify-center mx-auto">
                  <Lock className="w-6 h-6" />
                </div>
                <h1 className="text-lg font-bold text-slate-900 dark:text-white">
                  Password Protected Share
                </h1>
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  Enter the link password to preview or download.
                </p>
              </div>
              {error && (
                <div className="p-3 rounded-2xl bg-red-500/10 border border-red-500/25 text-xs text-red-700 dark:text-red-300">
                  {error}
                </div>
              )}
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter password"
                className="w-full min-h-[46px] px-4 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/80 dark:bg-slate-950/70 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <button
                type="submit"
                disabled={unlocking}
                className="w-full min-h-[46px] text-sm font-medium rounded-2xl bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-60 transition-colors"
              >
                {unlocking ? 'Verifying...' : 'Unlock Shared Link'}
              </button>
            </form>
          ) : share?.file ? (
            <div className="space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200/60 dark:border-white/10 pb-4">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-11 h-11 rounded-2xl bg-blue-600/10 text-blue-700 dark:text-blue-400 flex items-center justify-center shrink-0">
                    <FileText className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <h1 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white break-words">
                      {share.file.name}
                    </h1>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                      {formatBytes(share.file.sizeBytes)} · Updated {formatDateTime(share.file.updatedAt)}
                    </p>
                  </div>
                </div>
                {share.permission === 'download' && (
                  <button
                    type="button"
                    disabled={downloadingId !== null}
                    onClick={() =>
                      void handleDownload(
                        undefined,
                        share.file!.name,
                        share.file!.sizeBytes,
                        share.file!.mimeType,
                      )
                    }
                    className="min-h-[44px] px-5 text-xs font-medium rounded-2xl bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center justify-center gap-2 whitespace-nowrap w-full sm:w-auto disabled:opacity-60"
                  >
                    {downloadingId ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>{downloadProgress > 0 ? `${downloadProgress}%` : 'Preparing...'}</span>
                      </>
                    ) : (
                      <>
                        <Download className="w-4 h-4" />
                        <span>Download</span>
                      </>
                    )}
                  </button>
                )}
              </div>

              {error && (
                <div className="p-3 rounded-2xl bg-red-500/10 border border-red-500/25 text-xs text-red-700 dark:text-red-300">
                  {error}
                </div>
              )}

              {/* Direct Range-Streamed Preview Area */}
              {directPreviewUrl && fileMime.startsWith('image/') && (
                <div className="rounded-2xl border border-slate-200/70 dark:border-white/10 bg-white/50 dark:bg-slate-950/60 p-3 flex justify-center">
                  <img
                    src={directPreviewUrl}
                    alt={share.file.name}
                    className="max-h-[420px] w-auto object-contain rounded-xl"
                  />
                </div>
              )}
              {directPreviewUrl && fileMime === 'application/pdf' && (
                <iframe
                  title={share.file.name}
                  src={directPreviewUrl}
                  className="w-full h-[420px] rounded-2xl border border-slate-200/70 dark:border-white/10 bg-white"
                />
              )}
              {directPreviewUrl && fileMime.startsWith('video/') && (
                <video
                  src={directPreviewUrl}
                  controls
                  playsInline
                  preload="metadata"
                  className="w-full max-h-[420px] rounded-2xl bg-black"
                />
              )}
              {directPreviewUrl && fileMime.startsWith('audio/') && (
                <div className="rounded-2xl border border-slate-200/70 dark:border-white/10 bg-white/60 dark:bg-slate-950/60 p-4">
                  <audio src={directPreviewUrl} controls preload="metadata" className="w-full" />
                </div>
              )}
              {textPreview !== null && (
                <pre className="p-4 rounded-2xl border border-slate-200/70 dark:border-white/10 bg-white/60 dark:bg-slate-950/60 text-xs font-mono overflow-auto max-h-96 whitespace-pre-wrap">
                  {textPreview}
                </pre>
              )}

              <div className="text-xs text-slate-600 dark:text-slate-400 flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-200/60 dark:border-white/10">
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
              <div className="flex items-center gap-3 border-b border-slate-200/60 dark:border-white/10 pb-4">
                <div className="w-11 h-11 rounded-2xl bg-blue-600/10 text-blue-700 dark:text-blue-400 flex items-center justify-center shrink-0">
                  <Folder className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h1 className="text-lg font-bold text-slate-900 dark:text-white truncate">
                    {share.folder.name}
                  </h1>
                  <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    {share.folder.files.length} shared file{share.folder.files.length === 1 ? '' : 's'}
                  </p>
                </div>
              </div>

              {error && (
                <div className="p-3 rounded-2xl bg-red-500/10 border border-red-500/25 text-xs text-red-700 dark:text-red-300">
                  {error}
                </div>
              )}

              <div className="divide-y divide-slate-200/50 dark:divide-white/10">
                {share.folder.files.map((f) => {
                  const busyThis = downloadingId === f.id;
                  return (
                    <div key={f.id} className="py-3 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-900 dark:text-white truncate">
                          {f.name}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          {formatBytes(f.sizeBytes)}
                        </p>
                      </div>
                      {share.permission === 'download' && (
                        <button
                          type="button"
                          disabled={downloadingId !== null}
                          onClick={() => void handleDownload(f.id, f.name, f.sizeBytes, f.mimeType)}
                          className="min-h-[42px] px-3.5 rounded-xl text-xs font-medium bg-blue-600/10 hover:bg-blue-600/20 text-blue-700 dark:text-blue-300 inline-flex items-center gap-1.5 shrink-0 disabled:opacity-60"
                        >
                          {busyThis ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          <span>{busyThis && downloadProgress > 0 ? `${downloadProgress}%` : 'Download'}</span>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </main>
    </div>
  );
};
