import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Cloud,
  DownloadCloud,
  FolderOpen,
  FolderSync,
  Laptop,
  Loader2,
  Monitor,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import {
  apiRequest,
  ApiError,
  formatBytes,
  formatDateTime,
  uploadFileWithProgress,
} from '../lib/api.ts';
import type { WorkspaceSummary } from '../types/index.ts';

interface SyncPolicyRecord {
  id: string;
  platform: 'android' | 'ios' | 'windows' | 'web' | string;
  folderLabel: string;
  sourcePath: string;
  autoBackupEnabled: boolean;
  wifiOnly: boolean;
  encryptSnapshots: boolean;
  intervalMinutes: number;
  status: string;
  lastSyncedAt: string | null;
}

interface SyncSnapshotRecord {
  id: string;
  direction: string;
  destinationProvider: string;
  localRecordCount: number;
  remoteRecordCount: number;
  filesSynced: number;
  bytesSynced: number;
  hasConflict: boolean;
  conflictResolution: string | null;
  checksum: string | null;
  status: string;
  createdAt: string;
}

interface SyncOverviewData {
  syncState: {
    destinationProvider: 'telegram' | 'local_staging' | string;
    destinationTitle: string;
    localRecords: number;
    remoteRecords: number;
    totalSyncedBytes: number;
    lastSyncAt: string | null;
    activeConflict: SyncSnapshotRecord | null;
  };
  policies: SyncPolicyRecord[];
  snapshots: SyncSnapshotRecord[];
  knownDevices: {
    id: string;
    deviceName: string;
    deviceType: string;
    osInfo: string | null;
    lastActiveAt: string;
  }[];
}

interface DirectoryHandleLike {
  name: string;
  values(): AsyncIterable<{
    kind: 'file' | 'directory';
    name: string;
    getFile?: () => Promise<File>;
  }>;
}

interface BackupSyncViewProps {
  workspace: WorkspaceSummary;
}

function fileFingerprint(file: File): string {
  return `${file.name}|${file.size}|${file.lastModified}`;
}

export const BackupSyncView: React.FC<BackupSyncViewProps> = ({ workspace }) => {
  const [tab, setTab] = useState<'sync' | 'rules' | 'history'>('sync');
  const [data, setData] = useState<SyncOverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncingAction, setSyncingAction] = useState<'push' | 'pull' | null>(null);
  const [progress, setProgress] = useState(100);
  const [destinationOverride, setDestinationOverride] = useState<'telegram' | 'local_staging'>(
    'telegram',
  );
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Real local folder auto-backup state
  const fingerprintKey = `cd365_backup_manifest_${workspace.id}`;
  const backupMetaKey = `cd365_backup_meta_${workspace.id}`;
  const [connectedDirName, setConnectedDirName] = useState<string | null>(null);
  const dirHandleRef = useRef<DirectoryHandleLike | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);

  const [autoScheduleEnabled, setAutoScheduleEnabled] = useState(true);
  const [autoScheduleMinutes, setAutoScheduleMinutes] = useState(30);
  const [isBackingUp, setIsBackingUp] = useState(false);
  const [backupStatusText, setBackupStatusText] = useState<string | null>(null);
  const [backupProgress, setBackupProgress] = useState(0);
  const [backedUpCount, setBackedUpCount] = useState<number>(() => {
    if (typeof window === 'undefined') return 0;
    try {
      const raw = window.localStorage.getItem(fingerprintKey);
      return raw ? (JSON.parse(raw) as string[]).length : 0;
    } catch {
      return 0;
    }
  });
  const [lastAutoBackupAt, setLastAutoBackupAt] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = window.localStorage.getItem(backupMetaKey);
      return raw ? ((JSON.parse(raw) as { lastBackupAt?: string }).lastBackupAt ?? null) : null;
    } catch {
      return null;
    }
  });

  // New auto-backup policy form
  const [platform, setPlatform] = useState<'android' | 'ios' | 'windows'>('windows');
  const [folderLabel, setFolderLabel] = useState('Documents & Photos Backup');
  const [sourcePath, setSourcePath] = useState('C:\\Users\\Documents\\365Backup');
  const [intervalMinutes, setIntervalMinutes] = useState(30);
  const [wifiOnly, setWifiOnly] = useState(true);
  const [encryptSnapshots, setEncryptSnapshots] = useState(true);
  const [creatingRule, setCreatingRule] = useState(false);

  const supportsDirectoryPicker =
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(fingerprintKey);
      setBackedUpCount(raw ? (JSON.parse(raw) as string[]).length : 0);
    } catch {
      setBackedUpCount(0);
    }
    try {
      const rawMeta = window.localStorage.getItem(backupMetaKey);
      setLastAutoBackupAt(
        rawMeta ? ((JSON.parse(rawMeta) as { lastBackupAt?: string }).lastBackupAt ?? null) : null,
      );
    } catch {
      setLastAutoBackupAt(null);
    }
  }, [fingerprintKey, backupMetaKey]);

  const loadManifest = useCallback((): Set<string> => {
    if (typeof window === 'undefined') return new Set();
    try {
      const raw = window.localStorage.getItem(fingerprintKey);
      return new Set(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      return new Set();
    }
  }, [fingerprintKey]);

  const saveManifest = useCallback(
    (set: Set<string>, timestamp: string) => {
      if (typeof window === 'undefined') return;
      const arr = Array.from(set).slice(-5000);
      window.localStorage.setItem(fingerprintKey, JSON.stringify(arr));
      window.localStorage.setItem(backupMetaKey, JSON.stringify({ lastBackupAt: timestamp }));
      setBackedUpCount(arr.length);
      setLastAutoBackupAt(timestamp);
    },
    [fingerprintKey, backupMetaKey],
  );

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<SyncOverviewData>('/api/v1/sync/overview', {
        tenantId: workspace.id,
      });
      setData(res);
      setDestinationOverride(
        res.syncState.destinationProvider === 'telegram' ? 'telegram' : 'local_staging',
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load Backup & Sync status.');
    } finally {
      setLoading(false);
    }
  }, [workspace.id]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const ensureBackupFolderId = useCallback(
    async (folderName: string): Promise<string | null> => {
      try {
        const listRes = await apiRequest<{
          folders?: { id: string; name: string }[];
        }>('/api/v1/folders', { tenantId: workspace.id });
        const existing = listRes.folders?.find(
          (f) => f.name.toLowerCase() === folderName.toLowerCase(),
        );
        if (existing) return existing.id;

        const created = await apiRequest<{ folder?: { id: string } }>('/api/v1/folders', {
          method: 'POST',
          tenantId: workspace.id,
          body: { name: folderName, parentId: null },
        });
        return created.folder?.id ?? null;
      } catch {
        return null;
      }
    },
    [workspace.id],
  );

  const runRealBackupBatch = useCallback(
    async (candidateFiles: File[], sourceLabel: string) => {
      if (isBackingUp) return;
      setError(null);
      setFeedback(null);

      const cleanFiles = candidateFiles.filter(
        (f) => f.size >= 0 && !f.name.startsWith('.') && f.name !== 'Thumbs.db' && f.name !== 'desktop.ini',
      );
      if (cleanFiles.length === 0) {
        setFeedback(`No eligible files found in "${sourceLabel}".`);
        return;
      }

      const manifest = loadManifest();
      const pending = cleanFiles.filter((f) => !manifest.has(fileFingerprint(f)));

      if (pending.length === 0) {
        const nowIso = new Date().toISOString();
        saveManifest(manifest, nowIso);
        setFeedback(`Everything in "${sourceLabel}" is already backed up (${cleanFiles.length} checked).`);
        return;
      }

      setIsBackingUp(true);
      setBackupProgress(0);
      let uploadedCount = 0;
      let failedCount = 0;
      let lastErrorMsg = '';

      try {
        const targetFolderId = await ensureBackupFolderId('Auto Backup');

        for (let i = 0; i < pending.length; i++) {
          const file = pending[i];
          setBackupStatusText(`Uploading ${i + 1} of ${pending.length}: ${file.name}`);
          try {
            await uploadFileWithProgress({
              file,
              tenantId: workspace.id,
              folderId: targetFolderId,
              onProgress: (pct) => {
                const overall = Math.round(((i + pct / 100) / pending.length) * 100);
                setBackupProgress(overall);
              },
            });
            manifest.add(fileFingerprint(file));
            uploadedCount += 1;
          } catch (err) {
            failedCount += 1;
            lastErrorMsg = err instanceof ApiError ? err.message : 'Upload error';
          }
        }

        const nowIso = new Date().toISOString();
        saveManifest(manifest, nowIso);
        setBackupProgress(100);

        if (uploadedCount > 0) {
          await apiRequest('/api/v1/sync/push', {
            method: 'POST',
            tenantId: workspace.id,
            body: { destinationProvider: destinationOverride },
          }).catch(() => undefined);
          await loadOverview();
        }

        if (failedCount > 0) {
          setError(
            `Backed up ${uploadedCount} file(s), but ${failedCount} failed (${lastErrorMsg}).`,
          );
        } else {
          setFeedback(
            `Auto-backup finished! Uploaded ${uploadedCount} new file(s) from "${sourceLabel}" to your Auto Backup folder.`,
          );
        }
      } finally {
        setIsBackingUp(false);
        setBackupStatusText(null);
      }
    },
    [
      destinationOverride,
      ensureBackupFolderId,
      isBackingUp,
      loadManifest,
      loadOverview,
      saveManifest,
      workspace.id,
    ],
  );

  const scanConnectedDirectory = useCallback(
    async (handle: DirectoryHandleLike): Promise<File[]> => {
      const collected: File[] = [];
      const queue: DirectoryHandleLike[] = [handle];
      let safetyLimit = 0;

      while (queue.length > 0 && safetyLimit < 200) {
        const dir = queue.shift()!;
        safetyLimit += 1;
        for await (const entry of dir.values()) {
          if (entry.kind === 'file' && typeof entry.getFile === 'function') {
            try {
              const file = await entry.getFile();
              collected.push(file);
            } catch {
              // Skip unreadable file
            }
          } else if (entry.kind === 'directory' && !entry.name.startsWith('.')) {
            queue.push(entry as unknown as DirectoryHandleLike);
          }
          if (collected.length >= 250) break;
        }
      }
      return collected;
    },
    [],
  );

  const handleConnectFolder = async () => {
    setError(null);
    if (supportsDirectoryPicker) {
      try {
        const picker = (window as unknown as {
          showDirectoryPicker: (opts?: { mode?: string }) => Promise<DirectoryHandleLike>;
        }).showDirectoryPicker;
        const handle = await picker({ mode: 'read' });
        dirHandleRef.current = handle;
        setConnectedDirName(handle.name);
        const files = await scanConnectedDirectory(handle);
        await runRealBackupBatch(files, handle.name);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError('Could not open selected folder. Please try again or pick files directly.');
      }
      return;
    }
    folderInputRef.current?.click();
  };

  const handleRunConnectedBackupNow = async () => {
    if (!dirHandleRef.current) {
      await handleConnectFolder();
      return;
    }
    const files = await scanConnectedDirectory(dirHandleRef.current);
    await runRealBackupBatch(files, dirHandleRef.current.name);
  };

  // Real interval scheduler while a Windows/Desktop folder is connected
  useEffect(() => {
    if (!autoScheduleEnabled || !dirHandleRef.current || !connectedDirName) return;
    const ms = Math.max(5, autoScheduleMinutes) * 60 * 1000;
    const timer = window.setInterval(() => {
      if (dirHandleRef.current && !isBackingUp) {
        void scanConnectedDirectory(dirHandleRef.current).then((files) =>
          runRealBackupBatch(files, dirHandleRef.current?.name || 'Connected Folder'),
        );
      }
    }, ms);
    return () => window.clearInterval(timer);
  }, [
    autoScheduleEnabled,
    autoScheduleMinutes,
    connectedDirName,
    isBackingUp,
    runRealBackupBatch,
    scanConnectedDirectory,
  ]);

  const handleInputFilesPicked = async (list: FileList | null, label: string) => {
    if (!list || list.length === 0) return;
    await runRealBackupBatch(Array.from(list), label);
    if (folderInputRef.current) folderInputRef.current.value = '';
    if (filesInputRef.current) filesInputRef.current.value = '';
  };

  const handleResetManifest = () => {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(fingerprintKey);
    }
    setBackedUpCount(0);
    setFeedback('Cleared backup history tracker. Next backup run will re-check all files.');
  };

  const handleTriggerSync = async (direction: 'push' | 'pull') => {
    setSyncingAction(direction);
    setProgress(35);
    setError(null);
    setFeedback(null);
    try {
      const res = await apiRequest<{ snapshot: SyncSnapshotRecord }>(`/api/v1/sync/${direction}`, {
        method: 'POST',
        tenantId: workspace.id,
        body: { destinationProvider: destinationOverride },
      });
      setProgress(100);
      setFeedback(
        direction === 'push'
          ? `Pushed encrypted snapshot (${res.snapshot.filesSynced} files verified).`
          : `Pulled latest workspace state (${res.snapshot.remoteRecordCount} records synchronized).`,
      );
      await loadOverview();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Failed to ${direction} sync snapshot.`);
    } finally {
      setSyncingAction(null);
    }
  };

  const handleResolveConflict = async (
    snapshotId: string,
    resolution: 'keep_local' | 'pull_remote' | 'merged',
  ) => {
    setError(null);
    setFeedback(null);
    try {
      await apiRequest('/api/v1/sync/resolve-conflict', {
        method: 'POST',
        tenantId: workspace.id,
        body: { snapshotId, resolution },
      });
      setFeedback(`Conflict resolved using "${resolution.replace('_', ' ')}" strategy.`);
      await loadOverview();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to resolve conflict.');
    }
  };

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingRule(true);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest('/api/v1/sync/policies', {
        method: 'POST',
        tenantId: workspace.id,
        body: {
          platform,
          folderLabel,
          sourcePath,
          intervalMinutes,
          wifiOnly,
          encryptSnapshots,
          autoBackupEnabled: true,
        },
      });
      setFeedback(`Added backup policy for ${platform.toUpperCase()} (${folderLabel}).`);
      await loadOverview();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create backup rule.');
    } finally {
      setCreatingRule(false);
    }
  };

  const handleToggleRule = async (policy: SyncPolicyRecord) => {
    try {
      await apiRequest(`/api/v1/sync/policies/${policy.id}`, {
        method: 'PATCH',
        tenantId: workspace.id,
        body: { autoBackupEnabled: !policy.autoBackupEnabled },
      });
      await loadOverview();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update rule.');
    }
  };

  const handleDeleteRule = async (policyId: string) => {
    try {
      await apiRequest(`/api/v1/sync/policies/${policyId}`, {
        method: 'DELETE',
        tenantId: workspace.id,
      });
      await loadOverview();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not remove rule.');
    }
  };

  const handlePlatformPreset = (nextPlatform: 'android' | 'ios' | 'windows') => {
    setPlatform(nextPlatform);
    if (nextPlatform === 'android') {
      setFolderLabel('Android Camera & Downloads');
      setSourcePath('/storage/emulated/0/DCIM/Camera');
    } else if (nextPlatform === 'ios') {
      setFolderLabel('iOS Photos & Files');
      setSourcePath('/Photos/CameraRoll');
    } else {
      setFolderLabel('Windows Documents & Desktop');
      setSourcePath('C:\\Users\\Documents\\365Sync');
    }
  };

  const getDeviceIcon = (type: string) => {
    if (type === 'android' || type === 'ios') return Smartphone;
    if (type === 'windows') return Laptop;
    return Monitor;
  };

  return (
    <div className="space-y-6">
      {/* Hidden Fallback Inputs for Mobile / Safari / Firefox */}
      <input
        ref={folderInputRef}
        type="file"
        multiple
        webkitdirectory="true"
        className="hidden"
        onChange={(e) => void handleInputFilesPicked(e.target.files, 'Selected Folder')}
      />
      <input
        ref={filesInputRef}
        type="file"
        multiple
        accept="image/*,video/*,audio/*,.pdf,.doc,.docx,.xls,.xlsx,.zip"
        className="hidden"
        onChange={(e) => void handleInputFilesPicked(e.target.files, 'Phone Media & Files')}
      />

      {/* Header + Segmented Switcher */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shrink-0 shadow-xs">
            <Cloud className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              Backup &amp; Auto-Sync
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Back up real folders &amp; phone photos automatically to your Telegram cloud
            </p>
          </div>
        </div>

        <div className="grid grid-cols-3 sm:inline-flex items-center gap-1 p-1 rounded-2xl glass-panel w-full sm:w-auto shrink-0">
          {(
            [
              ['sync', 'Live Backup'],
              ['rules', `Policies (${data?.policies.length ?? 0})`],
              ['history', `Snapshots (${data?.snapshots.length ?? 0})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`min-h-[42px] px-3 text-xs font-medium rounded-xl transition-colors whitespace-nowrap ${
                tab === id
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'text-slate-700 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/5'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {feedback && (
        <div className="p-3.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
          <Check className="w-4 h-4 shrink-0" />
          <span>{feedback}</span>
        </div>
      )}
      {error && (
        <div className="p-3.5 rounded-2xl bg-red-500/10 border border-red-500/25 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {tab === 'sync' && (
        <div className="space-y-6">
          {/* REAL LIVE FOLDER AUTO-BACKUP ENGINE */}
          <section className="glass-panel rounded-3xl p-5 sm:p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <div className="w-11 h-11 rounded-2xl bg-emerald-600/15 text-emerald-700 dark:text-emerald-400 flex items-center justify-center shrink-0">
                  <FolderSync className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                    Live Folder Auto-Backup (Actually Uploads Files)
                  </h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                    {connectedDirName
                      ? `Watching "${connectedDirName}" — new & modified files upload automatically to your Auto Backup folder.`
                      : 'Connect a folder on Windows/PC for automatic scheduled backup, or tap Back Up Photos & Files on iPhone/Android.'}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                <span>{backedUpCount} tracked</span>
                <span>·</span>
                <span>{lastAutoBackupAt ? formatDateTime(lastAutoBackupAt) : 'Not run yet'}</span>
              </div>
            </div>

            {/* Live Progress Bar when backing up */}
            {isBackingUp && (
              <div className="p-4 rounded-2xl bg-blue-600/10 border border-blue-500/20 space-y-2">
                <div className="flex items-center justify-between text-xs font-medium text-blue-800 dark:text-blue-200 gap-2">
                  <span className="inline-flex items-center gap-2 min-w-0 truncate">
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                    <span className="truncate">{backupStatusText || 'Backing up files...'}</span>
                  </span>
                  <span className="font-mono tabular-nums shrink-0">{backupProgress}%</span>
                </div>
                <div className="w-full h-2 rounded-full bg-white/70 dark:bg-slate-900/60 overflow-hidden">
                  <div
                    className="h-full bg-blue-600 rounded-full transition-all duration-200"
                    style={{ width: `${backupProgress}%` }}
                  />
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={isBackingUp}
                onClick={() => void handleConnectFolder()}
                className="min-h-[44px] px-4 text-xs font-medium rounded-2xl bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center gap-2 disabled:opacity-60"
              >
                <FolderOpen className="w-4 h-4" />
                <span>{connectedDirName ? 'Change Folder' : 'Connect & Back Up Folder'}</span>
              </button>

              {connectedDirName && (
                <button
                  type="button"
                  disabled={isBackingUp}
                  onClick={() => void handleRunConnectedBackupNow()}
                  className="min-h-[44px] px-4 text-xs font-medium rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white inline-flex items-center gap-2 disabled:opacity-60"
                >
                  <Play className="w-4 h-4" />
                  <span>Run Backup Now</span>
                </button>
              )}

              <button
                type="button"
                disabled={isBackingUp}
                onClick={() => filesInputRef.current?.click()}
                className="min-h-[44px] px-4 text-xs font-medium rounded-2xl border border-slate-200 dark:border-white/15 bg-white/75 dark:bg-slate-900/70 text-slate-800 dark:text-white inline-flex items-center gap-2 disabled:opacity-60"
              >
                <UploadCloud className="w-4 h-4" />
                <span>Back Up Photos &amp; Files (Phone)</span>
              </button>

              {backedUpCount > 0 && (
                <button
                  type="button"
                  onClick={handleResetManifest}
                  className="min-h-[44px] px-3.5 text-xs font-medium rounded-2xl text-slate-600 dark:text-slate-400 hover:bg-white/60 dark:hover:bg-white/5"
                >
                  Reset History
                </button>
              )}
            </div>

            {supportsDirectoryPicker && (
              <div className="pt-3 border-t border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-300">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoScheduleEnabled}
                    onChange={(e) => setAutoScheduleEnabled(e.target.checked)}
                    className="rounded accent-blue-600"
                  />
                  <span>Auto-check connected folder while app is open</span>
                </label>

                <select
                  aria-label="Auto-backup interval"
                  value={autoScheduleMinutes}
                  onChange={(e) => setAutoScheduleMinutes(Number(e.target.value))}
                  className="min-h-[38px] px-3 text-xs rounded-xl border border-slate-200 dark:border-white/15 bg-white/80 dark:bg-slate-950/70 text-slate-900 dark:text-white"
                >
                  <option value={5}>Every 5 minutes</option>
                  <option value={15}>Every 15 minutes</option>
                  <option value={30}>Every 30 minutes</option>
                  <option value={60}>Every hour</option>
                </select>
              </div>
            )}
          </section>

          {/* 2-Column Split: Sync Snapshot Status + Known Devices */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 glass-panel rounded-3xl p-5 sm:p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <ShieldCheck className="w-5 h-5 text-blue-600 dark:text-blue-400 shrink-0" />
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Cross-Device Sync Snapshot
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Destination: {data?.syncState.destinationTitle ?? 'Workspace Storage'}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Sync storage destination"
                    value={destinationOverride}
                    onChange={(e) =>
                      setDestinationOverride(e.target.value as 'telegram' | 'local_staging')
                    }
                    className="min-h-[40px] px-3 text-xs rounded-xl border border-slate-200 dark:border-white/15 bg-white/80 dark:bg-slate-950/70 text-slate-900 dark:text-white"
                  >
                    <option value="telegram">Telegram Cloud</option>
                    <option value="local_staging">Local Staging</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => void loadOverview()}
                    className="min-h-[40px] px-3 text-xs font-medium rounded-xl border border-slate-200 dark:border-white/15 text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={syncingAction !== null}
                  onClick={() => void handleTriggerSync('push')}
                  className="min-h-[42px] px-4 text-xs font-medium rounded-xl bg-blue-600 hover:bg-blue-700 text-white transition-colors inline-flex items-center gap-1.5 disabled:opacity-60"
                >
                  <UploadCloud className="w-3.5 h-3.5" />
                  <span>{syncingAction === 'push' ? 'Pushing...' : 'Push Snapshot'}</span>
                </button>
                <button
                  type="button"
                  disabled={syncingAction !== null}
                  onClick={() => void handleTriggerSync('pull')}
                  className="min-h-[42px] px-4 text-xs font-medium rounded-xl border border-slate-200 dark:border-white/15 bg-white/75 dark:bg-slate-900/70 text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5 disabled:opacity-60"
                >
                  <DownloadCloud className="w-3.5 h-3.5" />
                  <span>{syncingAction === 'pull' ? 'Pulling...' : 'Pull Latest'}</span>
                </button>
              </div>

              <div className="w-full h-1.5 rounded-full bg-slate-200/70 dark:bg-white/10 overflow-hidden">
                <div
                  className="h-full bg-sky-600 rounded-full transition-all duration-300"
                  style={{ width: `${progress}%` }}
                />
              </div>

              {data?.syncState.activeConflict && (
                <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 space-y-3">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                        Sync conflict detected
                      </p>
                      <p className="text-xs text-amber-800 dark:text-amber-300 mt-0.5">
                        {data.syncState.activeConflict.localRecordCount} local vs{' '}
                        {data.syncState.activeConflict.remoteRecordCount} remote records.
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void handleResolveConflict(data.syncState.activeConflict!.id, 'keep_local')
                      }
                      className="min-h-[38px] px-3 text-xs font-medium rounded-xl bg-amber-700 text-white"
                    >
                      Keep Local
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void handleResolveConflict(data.syncState.activeConflict!.id, 'pull_remote')
                      }
                      className="min-h-[38px] px-3 text-xs font-medium rounded-xl border border-amber-400 text-amber-900 dark:text-amber-200"
                    >
                      Pull Remote
                    </button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div className="p-3.5 rounded-2xl bg-white/60 dark:bg-slate-950/50 border border-slate-200/70 dark:border-white/10">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">Local Records</p>
                  <p className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                    {(data?.syncState.localRecords ?? 0).toLocaleString()}
                  </p>
                </div>
                <div className="p-3.5 rounded-2xl bg-white/60 dark:bg-slate-950/50 border border-slate-200/70 dark:border-white/10">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">Cloud Records</p>
                  <p className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                    {(data?.syncState.remoteRecords ?? 0).toLocaleString()}
                  </p>
                </div>
                <div className="p-3.5 rounded-2xl bg-white/60 dark:bg-slate-950/50 border border-slate-200/70 dark:border-white/10">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">Last Snapshot</p>
                  <p className="text-xs font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                    {formatDateTime(data?.syncState.lastSyncAt)}
                  </p>
                </div>
                <div className="p-3.5 rounded-2xl bg-white/60 dark:bg-slate-950/50 border border-slate-200/70 dark:border-white/10">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">Synced Volume</p>
                  <p className="text-xs font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                    {formatBytes(data?.syncState.totalSyncedBytes ?? 0)}
                  </p>
                </div>
              </div>
            </div>

            <div className="lg:col-span-5 glass-panel rounded-3xl p-5 sm:p-6 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                  Connected Devices
                </h3>
                <span className="text-xs font-mono tabular-nums text-slate-500">
                  {data?.knownDevices.length ?? 0} active
                </span>
              </div>

              {(data?.knownDevices.length ?? 0) === 0 ? (
                <p className="text-xs text-slate-500 py-6 text-center">
                  No active client devices registered yet.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {data!.knownDevices.map((dev) => {
                    const Icon = getDeviceIcon(dev.deviceType);
                    return (
                      <div
                        key={dev.id}
                        className="p-3.5 rounded-2xl bg-white/60 dark:bg-slate-950/50 border border-slate-200/70 dark:border-white/10 flex items-start gap-3"
                      >
                        <Icon className="w-4 h-4 text-blue-600 dark:text-blue-400 mt-0.5 shrink-0" />
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                            {dev.deviceName}
                          </p>
                          <p className="text-[11px] text-slate-500 capitalize">
                            {dev.deviceType} {dev.osInfo ? `· ${dev.osInfo}` : ''}
                          </p>
                          <p className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5">
                            Last seen {formatDateTime(dev.lastActiveAt)}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'rules' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={handleCreateRule}
            className="lg:col-span-5 glass-panel rounded-3xl p-5 sm:p-6 space-y-4"
          >
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Add Backup Policy Record
            </h2>

            <div className="grid grid-cols-3 gap-2">
              {(['android', 'ios', 'windows'] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => handlePlatformPreset(p)}
                  className={`min-h-[42px] text-xs font-medium rounded-xl border capitalize transition-colors ${
                    platform === p
                      ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:text-blue-300'
                      : 'border-slate-200 dark:border-white/15 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {p === 'ios' ? 'iOS' : p}
                </button>
              ))}
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Rule Name
              </label>
              <input
                type="text"
                required
                minLength={2}
                value={folderLabel}
                onChange={(e) => setFolderLabel(e.target.value)}
                className="w-full min-h-[42px] px-3 text-xs rounded-xl border border-slate-200 dark:border-white/15 bg-white/80 dark:bg-slate-950/70 text-slate-900 dark:text-white"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Folder Path Label
              </label>
              <input
                type="text"
                required
                value={sourcePath}
                onChange={(e) => setSourcePath(e.target.value)}
                className="w-full min-h-[42px] px-3 text-xs font-mono rounded-xl border border-slate-200 dark:border-white/15 bg-white/80 dark:bg-slate-950/70 text-slate-900 dark:text-white"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Sync Interval
              </label>
              <select
                value={intervalMinutes}
                onChange={(e) => setIntervalMinutes(Number(e.target.value))}
                className="w-full min-h-[42px] px-3 text-xs rounded-xl border border-slate-200 dark:border-white/15 bg-white/80 dark:bg-slate-950/70 text-slate-900 dark:text-white"
              >
                <option value={15}>Every 15 minutes</option>
                <option value={30}>Every 30 minutes</option>
                <option value={60}>Hourly</option>
                <option value={1440}>Daily</option>
              </select>
            </div>

            <div className="space-y-2 pt-1 text-xs text-slate-700 dark:text-slate-300">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={wifiOnly}
                  onChange={(e) => setWifiOnly(e.target.checked)}
                />
                <span>Backup over Wi-Fi only (Mobile)</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={encryptSnapshots}
                  onChange={(e) => setEncryptSnapshots(e.target.checked)}
                />
                <span>Encrypt backup snapshots (AES-256-GCM)</span>
              </label>
            </div>

            <button
              type="submit"
              disabled={creatingRule}
              className="w-full min-h-[44px] text-xs font-medium rounded-xl bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{creatingRule ? 'Saving...' : 'Save Backup Policy'}</span>
            </button>
          </form>

          <div className="lg:col-span-7 glass-panel rounded-3xl p-5 sm:p-6 space-y-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Saved Backup Policies ({data?.policies.length ?? 0})
            </h2>

            {(data?.policies.length ?? 0) === 0 ? (
              <p className="text-xs text-slate-500 py-8 text-center">
                No backup policies saved yet. Use the Live Backup tab to upload folders directly.
              </p>
            ) : (
              <div className="divide-y divide-slate-200/50 dark:divide-white/10">
                {data!.policies.map((p) => (
                  <div
                    key={p.id}
                    className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 dark:text-white">
                        {p.folderLabel}
                        <span className="ml-2 text-xs font-normal uppercase text-slate-500">
                          {p.platform}
                        </span>
                      </p>
                      <p className="text-xs font-mono text-slate-500 truncate mt-0.5">
                        {p.sourcePath}
                      </p>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        Every {p.intervalMinutes} min · {p.wifiOnly ? 'Wi-Fi only' : 'Any network'}{' '}
                        · Last synced {formatDateTime(p.lastSyncedAt)}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleToggleRule(p)}
                        className={`min-h-[38px] px-3 text-xs font-medium rounded-xl border transition-colors ${
                          p.autoBackupEnabled
                            ? 'border-emerald-400/60 text-emerald-700 dark:text-emerald-400'
                            : 'border-slate-200 dark:border-white/15 text-slate-500'
                        }`}
                      >
                        {p.autoBackupEnabled ? 'Enabled' : 'Paused'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteRule(p.id)}
                        aria-label="Delete rule"
                        className="min-w-[38px] min-h-[38px] rounded-xl text-red-600 dark:text-red-400 hover:bg-red-500/10 inline-flex items-center justify-center"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'history' && (
        <div className="glass-panel rounded-3xl overflow-hidden">
          {(data?.snapshots.length ?? 0) === 0 ? (
            <p className="py-10 px-5 text-center text-xs text-slate-500">
              No sync snapshots recorded yet. Run a backup or click Push Snapshot to record your first snapshot.
            </p>
          ) : (
            <>
              {/* Mobile Cards */}
              <div className="md:hidden divide-y divide-slate-200/50 dark:divide-white/10">
                {data!.snapshots.map((snap) => (
                  <div key={snap.id} className="p-4 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium capitalize text-slate-900 dark:text-white">
                        {snap.direction} ·{' '}
                        {snap.destinationProvider === 'telegram' ? 'Telegram Cloud' : 'Local Staging'}
                      </p>
                      <p className="text-xs font-mono tabular-nums text-slate-500 mt-0.5">
                        {snap.remoteRecordCount} items · {formatBytes(snap.bytesSynced)}
                      </p>
                      <p className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
                        {formatDateTime(snap.createdAt)}
                      </p>
                    </div>
                    <span
                      className={`text-xs font-medium capitalize shrink-0 ${
                        snap.status === 'completed'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }`}
                    >
                      {snap.status}
                    </span>
                  </div>
                ))}
              </div>

              {/* Desktop Table */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200/60 dark:border-white/10 text-slate-500 bg-white/40 dark:bg-slate-950/30">
                      <th className="py-3 px-5 font-medium">Direction</th>
                      <th className="py-3 px-5 font-medium">Destination</th>
                      <th className="py-3 px-5 font-medium text-right">Records</th>
                      <th className="py-3 px-5 font-medium text-right">Volume</th>
                      <th className="py-3 px-5 font-medium">Status</th>
                      <th className="py-3 px-5 font-medium text-right">Timestamp</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/40 dark:divide-white/10">
                    {data!.snapshots.map((snap) => (
                      <tr key={snap.id}>
                        <td className="py-3 px-5 font-medium capitalize text-slate-900 dark:text-white">
                          {snap.direction}
                        </td>
                        <td className="py-3 px-5 text-slate-600 dark:text-slate-400">
                          {snap.destinationProvider === 'telegram' ? 'Telegram Cloud' : 'Local Staging'}
                        </td>
                        <td className="py-3 px-5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {snap.remoteRecordCount}
                        </td>
                        <td className="py-3 px-5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {formatBytes(snap.bytesSynced)}
                        </td>
                        <td className="py-3 px-5 capitalize">
                          <span
                            className={
                              snap.status === 'completed'
                                ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                                : 'text-amber-600 dark:text-amber-400 font-medium'
                            }
                          >
                            {snap.status}
                          </span>
                        </td>
                        <td className="py-3 px-5 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                          {formatDateTime(snap.createdAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
