import React, { useCallback, useEffect, useState } from 'react';
import {
  Cloud,
  RefreshCw,
  UploadCloud,
  DownloadCloud,
  ShieldCheck,
  AlertTriangle,
  Monitor,
  Smartphone,
  Laptop,
  Plus,
  Trash2,
  Check,
} from 'lucide-react';
import { apiRequest, ApiError, formatBytes, formatDateTime } from '../lib/api.ts';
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

interface BackupSyncViewProps {
  workspace: WorkspaceSummary;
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

  // New auto-backup policy form
  const [platform, setPlatform] = useState<'android' | 'ios' | 'windows'>('android');
  const [folderLabel, setFolderLabel] = useState('Camera Roll Backup');
  const [sourcePath, setSourcePath] = useState('/DCIM/Camera');
  const [intervalMinutes, setIntervalMinutes] = useState(30);
  const [wifiOnly, setWifiOnly] = useState(true);
  const [encryptSnapshots, setEncryptSnapshots] = useState(true);
  const [creatingRule, setCreatingRule] = useState(false);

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
      setFeedback(`Added automatic backup rule for ${platform.toUpperCase()} (${folderLabel}).`);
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
      {/* Header + Tabs (Inspired by Reference Image 5) */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-blue-700 text-white flex items-center justify-center shrink-0">
            <Cloud className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              Backup, Restore &amp; Sync
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Automatic file backup and synchronization across Android, iOS, and Windows
            </p>
          </div>
        </div>

        <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800 self-start sm:self-auto">
          {(
            [
              ['sync', 'Cross-Device Sync'],
              ['rules', `Auto-Backup Rules (${data?.policies.length ?? 0})`],
              ['history', `Snapshots (${data?.snapshots.length ?? 0})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                tab === id
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {feedback && (
        <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
          <Check className="w-4 h-4 shrink-0" />
          <span>{feedback}</span>
        </div>
      )}
      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {/* AES-256-GCM Encryption Assurance Banner */}
      <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-start gap-3">
        <ShieldCheck className="w-5 h-5 text-blue-700 dark:text-blue-400 shrink-0 mt-0.5" />
        <div>
          <p className="text-sm font-semibold text-slate-900 dark:text-white">
            AES-256-GCM Encrypted Sync Snapshots
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Device sync manifests are SHA-256 verified and encrypted at rest. Connected Android,
            iOS, and Windows clients synchronize with the same PostgreSQL index and Telegram storage
            target.
          </p>
        </div>
      </div>

      {tab === 'sync' && (
        <div className="space-y-6">
          {/* Cross-Device Sync Banner with Destination Selector & Live Progress Bar */}
          <div className="p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-lg bg-sky-100 dark:bg-sky-950/60 text-sky-700 dark:text-sky-400 flex items-center justify-center shrink-0">
                  <Cloud className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Cross-Device Sync
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Synchronize encrypted folder snapshots across your active workspace storage
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <select
                  aria-label="Sync storage destination"
                  value={destinationOverride}
                  onChange={(e) =>
                    setDestinationOverride(e.target.value as 'telegram' | 'local_staging')
                  }
                  className="px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                >
                  <option value="telegram">Telegram Cloud</option>
                  <option value="local_staging">Local Staging Vault</option>
                </select>
                <button
                  type="button"
                  onClick={() => void loadOverview()}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>
                  {syncingAction === 'push'
                    ? 'Pushing encrypted snapshot...'
                    : syncingAction === 'pull'
                      ? 'Downloading remote snapshot...'
                      : `Synchronized with ${data?.syncState.destinationTitle ?? 'Workspace Storage'}`}
                </span>
                <span className="font-mono tabular-nums">{progress}%</span>
              </div>
              <div className="w-full h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-sky-600 rounded-full transition-all duration-300"
                  style={{ width: `${progress}%` }}
                />
              </div>
            </div>
          </div>

          {/* 2-Column Split: Sync Status (Left) + Known Devices (Right) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Sync Status
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Destination: {data?.syncState.destinationTitle ?? 'Workspace Storage'}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={syncingAction !== null}
                    onClick={() => void handleTriggerSync('push')}
                    className="px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white transition-colors inline-flex items-center gap-1.5 disabled:opacity-60 whitespace-nowrap"
                  >
                    <UploadCloud className="w-3.5 h-3.5" />
                    <span>{syncingAction === 'push' ? 'Pushing...' : 'Push Now'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={syncingAction !== null}
                    onClick={() => void handleTriggerSync('pull')}
                    className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors inline-flex items-center gap-1.5 disabled:opacity-60 whitespace-nowrap"
                  >
                    <DownloadCloud className="w-3.5 h-3.5" />
                    <span>{syncingAction === 'pull' ? 'Pulling...' : 'Pull Latest'}</span>
                  </button>
                </div>
              </div>

              {data?.syncState.activeConflict && (
                <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 space-y-3">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    <div>
                      <p className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                        Conflict detected
                      </p>
                      <p className="text-xs text-amber-800 dark:text-amber-300 mt-0.5">
                        Local and remote record counts diverged (
                        {data.syncState.activeConflict.localRecordCount} local vs{' '}
                        {data.syncState.activeConflict.remoteRecordCount} remote). Choose how to
                        reconcile.
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void handleResolveConflict(data.syncState.activeConflict!.id, 'keep_local')
                      }
                      className="px-3 py-1.5 text-xs font-medium rounded-md bg-amber-700 text-white hover:bg-amber-800"
                    >
                      Keep Local
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void handleResolveConflict(data.syncState.activeConflict!.id, 'pull_remote')
                      }
                      className="px-3 py-1.5 text-xs font-medium rounded-md border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/40"
                    >
                      Pull Remote
                    </button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-4">
                <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Local Records
                  </p>
                  <p className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                    {(data?.syncState.localRecords ?? 0).toLocaleString()}
                  </p>
                </div>
                <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Remote Records
                  </p>
                  <p className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                    {(data?.syncState.remoteRecords ?? 0).toLocaleString()}
                  </p>
                </div>
                <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Last Sync
                  </p>
                  <p className="text-xs font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1.5">
                    {formatDateTime(data?.syncState.lastSyncAt)}
                  </p>
                </div>
                <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                  <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Synchronized Volume
                  </p>
                  <p className="text-xs font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1.5">
                    {formatBytes(data?.syncState.totalSyncedBytes ?? 0)}
                  </p>
                </div>
              </div>
            </div>

            {/* Right: Known Devices */}
            <div className="lg:col-span-5 p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                  Known Devices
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
                <div className="space-y-3">
                  {data!.knownDevices.map((dev) => {
                    const Icon = getDeviceIcon(dev.deviceType);
                    return (
                      <div
                        key={dev.id}
                        className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-start gap-3"
                      >
                        <Icon className="w-4 h-4 text-slate-500 mt-0.5 shrink-0" />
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
          {/* Add Auto-Backup Rule Form */}
          <form
            onSubmit={handleCreateRule}
            className="lg:col-span-5 p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4"
          >
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Add Automatic Backup Folder
            </h2>

            <div className="grid grid-cols-3 gap-2">
              {(['android', 'ios', 'windows'] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => handlePlatformPreset(p)}
                  className={`py-2 text-xs font-medium rounded-lg border capitalize transition-colors ${
                    platform === p
                      ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300'
                      : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {p === 'ios' ? 'iOS' : p}
                </button>
              ))}
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Backup Rule Name
              </label>
              <input
                type="text"
                required
                minLength={2}
                value={folderLabel}
                onChange={(e) => setFolderLabel(e.target.value)}
                className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Device Source Folder Path
              </label>
              <input
                type="text"
                required
                value={sourcePath}
                onChange={(e) => setSourcePath(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Sync Interval
              </label>
              <select
                value={intervalMinutes}
                onChange={(e) => setIntervalMinutes(Number(e.target.value))}
                className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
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
                <span>Encrypt backup metadata &amp; snapshots (AES-256-GCM)</span>
              </label>
            </div>

            <button
              type="submit"
              disabled={creatingRule}
              className="w-full py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{creatingRule ? 'Saving...' : 'Save Auto-Backup Rule'}</span>
            </button>
          </form>

          {/* Existing Rules List */}
          <div className="lg:col-span-7 p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Active Backup Policies ({data?.policies.length ?? 0})
            </h2>

            {(data?.policies.length ?? 0) === 0 ? (
              <p className="text-xs text-slate-500 py-8 text-center">
                No automatic folder backup policies configured yet. Add an Android, iOS, or Windows
                folder rule on the left.
              </p>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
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
                        className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                          p.autoBackupEnabled
                            ? 'border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400'
                            : 'border-slate-200 dark:border-slate-700 text-slate-500'
                        }`}
                      >
                        {p.autoBackupEnabled ? 'Enabled' : 'Paused'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteRule(p.id)}
                        aria-label="Delete rule"
                        className="p-1.5 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40"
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
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-3 px-4 font-medium">Direction</th>
                <th className="py-3 px-4 font-medium">Destination</th>
                <th className="py-3 px-4 font-medium text-right">Records</th>
                <th className="py-3 px-4 font-medium text-right">Volume</th>
                <th className="py-3 px-4 font-medium">Status</th>
                <th className="py-3 px-4 font-medium text-right">Timestamp</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {(data?.snapshots.length ?? 0) === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    No sync snapshots recorded yet. Click Push Now or Pull Latest to capture your
                    first snapshot.
                  </td>
                </tr>
              ) : (
                data!.snapshots.map((snap) => (
                  <tr key={snap.id}>
                    <td className="py-3 px-4 font-medium capitalize text-slate-900 dark:text-white">
                      {snap.direction}
                    </td>
                    <td className="py-3 px-4 text-slate-600 dark:text-slate-400">
                      {snap.destinationProvider === 'telegram' ? 'Telegram Cloud' : 'Local Staging'}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {snap.remoteRecordCount}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {formatBytes(snap.bytesSynced)}
                    </td>
                    <td className="py-3 px-4 capitalize">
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
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                      {formatDateTime(snap.createdAt)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
