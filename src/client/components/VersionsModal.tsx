import React, { useCallback, useEffect, useRef, useState } from 'react';
import { History, RotateCcw, Upload, X } from 'lucide-react';
import { apiRequest, ApiError, formatBytes, formatDateTime, uploadFileVersion } from '../lib/api.ts';
import type { WorkspaceSummary } from '../types/index.ts';

interface VersionRecord {
  id: string;
  versionNumber: number;
  sizeBytes: number;
  sha256Checksum: string | null;
  changeNote: string | null;
  createdAt: string;
}

interface VersionsModalProps {
  open: boolean;
  file: { id: string; name: string; currentVersion: number } | null;
  workspace: WorkspaceSummary;
  onClose: () => void;
  onUpdated: () => void;
}

export const VersionsModal: React.FC<VersionsModalProps> = ({
  open,
  file,
  workspace,
  onClose,
  onUpdated,
}) => {
  const [versions, setVersions] = useState<VersionRecord[]>([]);
  const [currentVersion, setCurrentVersion] = useState<number>(1);
  const [changeNote, setChangeNote] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadVersions = useCallback(async () => {
    if (!file) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{
        file: { currentVersion: number };
        versions: VersionRecord[];
      }>(`/api/v1/files/${file.id}`, { tenantId: workspace.id });
      setVersions(res.versions);
      setCurrentVersion(res.file.currentVersion);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load version history.');
    } finally {
      setLoading(false);
    }
  }, [file, workspace.id]);

  useEffect(() => {
    if (open && file) {
      setChangeNote('');
      void loadVersions();
    }
  }, [open, file, loadVersions]);

  if (!open || !file) return null;

  const handleUploadNewVersion = async (selectedFile: File) => {
    setBusy(true);
    setError(null);
    try {
      await uploadFileVersion({
        fileId: file.id,
        file: selectedFile,
        tenantId: workspace.id,
        changeNote,
      });
      setChangeNote('');
      await loadVersions();
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload new version.');
    } finally {
      setBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRestore = async (versionNumber: number) => {
    setBusy(true);
    setError(null);
    try {
      await apiRequest(`/api/v1/files/${file.id}/versions/${versionNumber}/restore`, {
        method: 'POST',
        tenantId: workspace.id,
      });
      await loadVersions();
      onUpdated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to restore version.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
      <div className="w-full max-w-lg rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <History className="w-4 h-4 text-blue-700 dark:text-blue-400 shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                Version History · {file.name}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Current version: v{currentVersion}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close versions dialog"
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {error && (
            <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          {workspace.permissions.includes('files.upload') && (
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pb-4 border-b border-slate-100 dark:border-slate-800">
              <input
                type="text"
                value={changeNote}
                onChange={(e) => setChangeNote(e.target.value)}
                placeholder="Change note (optional)"
                className="flex-1 px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
              />
              <input
                ref={fileInputRef}
                type="file"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleUploadNewVersion(f);
                }}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
                className="px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-60"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>{busy ? 'Uploading...' : 'Upload New Version'}</span>
              </button>
            </div>
          )}

          {loading ? (
            <p className="text-xs text-slate-500 text-center py-6">Loading versions...</p>
          ) : versions.length === 0 ? (
            <p className="text-xs text-slate-500 text-center py-6">No version records found.</p>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-72 overflow-y-auto">
              {versions.map((v) => {
                const isCurrent = v.versionNumber === currentVersion;
                return (
                  <div key={v.id} className="py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-slate-900 dark:text-white">
                        v{v.versionNumber}
                        {isCurrent && (
                          <span className="ml-2 text-emerald-700 dark:text-emerald-400 font-medium">
                            Current
                          </span>
                        )}
                      </p>
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {v.changeNote || 'Uploaded'} · {formatBytes(v.sizeBytes)} ·{' '}
                        {formatDateTime(v.createdAt)}
                      </p>
                    </div>
                    {!isCurrent && workspace.permissions.includes('files.upload') && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRestore(v.versionNumber)}
                        className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Restore</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
