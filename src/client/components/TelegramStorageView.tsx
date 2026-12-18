import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  AlertTriangle,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Unlink,
  X,
  ArrowUpRight,
  FolderKanban,
  Send,
  Lock,
} from 'lucide-react';
import { apiRequest, ApiError, formatBytes, formatDateTime } from '../lib/api.ts';
import type { WorkspaceSummary } from '../types/index.ts';

interface TelegramStorageViewProps {
  workspace: WorkspaceSummary;
  onStorageMutated: () => Promise<void>;
}

interface TelegramDestination {
  id: string;
  telegramConnectionId: string;
  destinationType: 'saved_messages' | 'private_channel' | 'private_group' | string;
  telegramChatId: string;
  title: string;
  isDefault: boolean;
  isHealthy: boolean;
  lastCheckedAt: string | null;
}

interface ConnectionTelemetry {
  connectionId: string;
  totalOperations: number;
  errorCount: number;
  floodWaitCount: number;
  rateLimitedUntil: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastOperationAt: string | null;
}

interface TelegramConnectionItem {
  id: string;
  label: string;
  scope: string;
  phoneMasked: string;
  telegramUserId: string | null;
  username: string | null;
  status: string;
  lastVerifiedAt: string | null;
  lastError: string | null;
  createdAt: string;
  storedFilesCount: number;
  destinations: TelegramDestination[];
  telemetry: ConnectionTelemetry;
}

interface TelegramStatusResponse {
  engine: {
    configured: boolean;
    protocol: string;
    chunkThresholdBytes: number;
    maxSinglePartBytes: number;
    sessionEncryption: string;
  };
  activeStorage: {
    provider: 'telegram' | 'local_staging';
    connectionId: string | null;
    connectionLabel: string | null;
    destinationId: string | null;
    destinationTitle: string | null;
    chatId: string | null;
  };
  quota: {
    connectedAccounts: number;
    totalAccounts: number;
    maxTelegramAccounts: number;
  };
  filesSummary: {
    telegramStoredFiles: number;
    stagedFiles: number;
    missingFiles: number;
  };
}

interface StagedFileItem {
  id: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  uploadStatus: string;
  updatedAt: string;
}

interface DialogCandidate {
  chatId: string;
  title: string;
  destinationType: 'saved_messages' | 'private_channel' | 'private_group';
}

interface ScanReport {
  scannedAt: string;
  scannedCount: number;
  verifiedCount: number;
  missingCount: number;
  results: {
    fileId: string;
    name: string;
    verified: boolean;
    verifiedParts: number | null;
    missingParts: number | null;
    reason: string | null;
  }[];
}

export const TelegramStorageView: React.FC<TelegramStorageViewProps> = ({
  workspace,
  onStorageMutated,
}) => {
  const [statusData, setStatusData] = useState<TelegramStatusResponse | null>(null);
  const [connections, setConnections] = useState<TelegramConnectionItem[]>([]);
  const [stagedFiles, setStagedFiles] = useState<StagedFileItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Connect wizard modal state
  const [connectOpen, setConnectOpen] = useState(false);
  const [authStep, setAuthStep] = useState<'phone' | 'otp' | '2fa'>('phone');
  const [pendingConnectionId, setPendingConnectionId] = useState<string | null>(null);
  const [labelInput, setLabelInput] = useState('');
  const [scopeInput, setScopeInput] = useState<'personal' | 'company'>(
    workspace.type === 'company' ? 'company' : 'personal',
  );
  const [phoneInput, setPhoneInput] = useState('');
  const [otpInput, setOtpInput] = useState('');
  const [otpViaApp, setOtpViaApp] = useState(true);
  const [twoFaPassword, setTwoFaPassword] = useState('');
  const [twoFaHint, setTwoFaHint] = useState<string | null>(null);
  const [submittingAuth, setSubmittingAuth] = useState(false);

  // Destination management drawer state
  const [managingConnId, setManagingConnId] = useState<string | null>(null);
  const [dialogs, setDialogs] = useState<DialogCandidate[]>([]);
  const [loadingDialogs, setLoadingDialogs] = useState(false);
  const [destMode, setDestMode] = useState<'create_channel' | 'link'>('create_channel');
  const [destTitle, setDestTitle] = useState('');
  const [destChatId, setDestChatId] = useState('me');
  const [destType, setDestType] = useState<'saved_messages' | 'private_channel' | 'private_group'>(
    'private_channel',
  );
  const [savingDest, setSavingDest] = useState(false);

  // Health / scan / sync action state
  const [busyConnId, setBusyConnId] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanReport, setScanReport] = useState<ScanReport | null>(null);
  const [syncingFileId, setSyncingFileId] = useState<string | null>(null);

  const canManage = workspace.permissions.includes('storage.manage');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [statusRes, connsRes] = await Promise.all([
        apiRequest<TelegramStatusResponse>('/api/v1/telegram/status', {
          tenantId: workspace.id,
        }),
        apiRequest<{
          connections: TelegramConnectionItem[];
          stagedFiles: StagedFileItem[];
        }>('/api/v1/telegram/connections', {
          tenantId: workspace.id,
        }),
      ]);
      setStatusData(statusRes);
      setConnections(connsRes.connections);
      setStagedFiles(connsRes.stagedFiles);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load Telegram storage status.');
    } finally {
      setLoading(false);
    }
  }, [workspace.id]);

  useEffect(() => {
    setManagingConnId(null);
    setScanReport(null);
    setFeedback(null);
    void loadData();
  }, [loadData]);

  const resetConnectModal = () => {
    setConnectOpen(false);
    setAuthStep('phone');
    setPendingConnectionId(null);
    setLabelInput('');
    setPhoneInput('');
    setOtpInput('');
    setTwoFaPassword('');
    setTwoFaHint(null);
    setScopeInput(workspace.type === 'company' ? 'company' : 'personal');
  };

  const handleCancelConnect = async () => {
    if (pendingConnectionId) {
      await apiRequest(`/api/v1/telegram/connections/${pendingConnectionId}/cancel`, {
        method: 'POST',
        tenantId: workspace.id,
      }).catch(() => undefined);
      await loadData();
    }
    resetConnectModal();
  };

  const handleStartPhoneAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmittingAuth(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        connectionId: string;
        status: 'pending_otp';
        phoneMasked: string;
        isCodeViaApp: boolean;
      }>('/api/v1/telegram/connections/start', {
        method: 'POST',
        tenantId: workspace.id,
        body: {
          label: labelInput.trim(),
          scope: scopeInput,
          phoneNumber: phoneInput.trim(),
        },
      });
      setPendingConnectionId(res.connectionId);
      setOtpViaApp(res.isCodeViaApp);
      setAuthStep('otp');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not send Telegram login code.');
    } finally {
      setSubmittingAuth(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingConnectionId) return;
    setSubmittingAuth(true);
    setError(null);
    try {
      const res = await apiRequest<
        | { status: 'connected'; username: string | null }
        | { status: 'pending_2fa'; passwordHint: string | null }
      >(`/api/v1/telegram/connections/${pendingConnectionId}/verify-otp`, {
        method: 'POST',
        tenantId: workspace.id,
        body: { otpCode: otpInput.trim() },
      });

      if (res.status === 'pending_2fa') {
        setTwoFaHint(res.passwordHint);
        setAuthStep('2fa');
      } else {
        resetConnectModal();
        setFeedback('Telegram storage account connected and encrypted with AES-256-GCM.');
        await Promise.all([loadData(), onStorageMutated()]);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Verification code failed.');
    } finally {
      setSubmittingAuth(false);
    }
  };

  const handleVerify2fa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingConnectionId) return;
    setSubmittingAuth(true);
    setError(null);
    try {
      await apiRequest(`/api/v1/telegram/connections/${pendingConnectionId}/verify-2fa`, {
        method: 'POST',
        tenantId: workspace.id,
        body: { password: twoFaPassword },
      });
      resetConnectModal();
      setFeedback('Two-Step Verification succeeded. Telegram session encrypted and active.');
      await Promise.all([loadData(), onStorageMutated()]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Two-Step Verification failed.');
    } finally {
      setSubmittingAuth(false);
      setTwoFaPassword('');
    }
  };

  const handleCheckHealth = async (connectionId: string) => {
    setBusyConnId(connectionId);
    setError(null);
    setFeedback(null);
    try {
      const res = await apiRequest<{
        healthy: boolean;
        destinations: { title: string; isHealthy: boolean }[];
      }>(`/api/v1/telegram/connections/${connectionId}/health`, {
        method: 'POST',
        tenantId: workspace.id,
      });
      const healthyCount = res.destinations.filter((d) => d.isHealthy).length;
      setFeedback(
        `Session verified healthy. ${healthyCount}/${res.destinations.length} storage destinations accessible.`,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Health check failed.');
      await loadData();
    } finally {
      setBusyConnId(null);
    }
  };

  const handleDisconnect = async (connectionId: string) => {
    setBusyConnId(connectionId);
    setError(null);
    setFeedback(null);
    try {
      const res = await apiRequest<{ remoteRevoked: boolean }>(
        `/api/v1/telegram/connections/${connectionId}/disconnect`,
        { method: 'POST', tenantId: workspace.id },
      );
      setFeedback(
        res.remoteRevoked
          ? 'Telegram session revoked on Telegram servers and wiped from PostgreSQL.'
          : 'Encrypted session wiped locally and marked disconnected.',
      );
      if (managingConnId === connectionId) setManagingConnId(null);
      await Promise.all([loadData(), onStorageMutated()]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to disconnect account.');
    } finally {
      setBusyConnId(null);
    }
  };

  const handleDeleteConnection = async (connectionId: string) => {
    setBusyConnId(connectionId);
    setError(null);
    try {
      await apiRequest(`/api/v1/telegram/connections/${connectionId}`, {
        method: 'DELETE',
        tenantId: workspace.id,
      });
      setFeedback('Disconnected Telegram account record removed.');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not delete connection record.');
    } finally {
      setBusyConnId(null);
    }
  };

  const handleLoadDialogs = async (connectionId: string) => {
    setLoadingDialogs(true);
    setError(null);
    try {
      const res = await apiRequest<{ dialogs: DialogCandidate[] }>(
        `/api/v1/telegram/connections/${connectionId}/dialogs`,
        { tenantId: workspace.id },
      );
      setDialogs(res.dialogs);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to fetch Telegram dialogs.');
    } finally {
      setLoadingDialogs(false);
    }
  };

  const handleAddDestination = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!managingConnId) return;
    setSavingDest(true);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/telegram/connections/${managingConnId}/destinations`, {
        method: 'POST',
        tenantId: workspace.id,
        body: {
          mode: destMode,
          destinationType: destMode === 'create_channel' ? 'private_channel' : destType,
          telegramChatId: destMode === 'create_channel' ? undefined : destChatId.trim(),
          title: destTitle.trim(),
          setAsDefault: true,
        },
      });
      setDestTitle('');
      setFeedback('Telegram storage destination configured and set as workspace default.');
      await Promise.all([loadData(), onStorageMutated()]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to configure destination.');
    } finally {
      setSavingDest(false);
    }
  };

  const handleSetDefaultDest = async (destinationId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/v1/telegram/destinations/${destinationId}/default`, {
        method: 'PATCH',
        tenantId: workspace.id,
      });
      setFeedback('Default workspace upload destination updated.');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to set default destination.');
    }
  };

  const handleDeleteDest = async (destinationId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/v1/telegram/destinations/${destinationId}`, {
        method: 'DELETE',
        tenantId: workspace.id,
      });
      setFeedback('Storage destination removed.');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to remove destination.');
    }
  };

  const handleScanReferences = async () => {
    setScanning(true);
    setError(null);
    setFeedback(null);
    try {
      const report = await apiRequest<ScanReport>('/api/v1/telegram/files/scan', {
        method: 'POST',
        tenantId: workspace.id,
        body: { limit: 30 },
      });
      setScanReport(report);
      setFeedback(
        report.scannedCount === 0
          ? 'No Telegram-stored files found to scan yet.'
          : `Scanned ${report.scannedCount} files: ${report.verifiedCount} verified, ${report.missingCount} missing.`,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Reference integrity scan failed.');
    } finally {
      setScanning(false);
    }
  };

  const handleSyncStagedFile = async (fileId: string) => {
    setSyncingFileId(fileId);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/telegram/files/${fileId}/sync-to-telegram`, {
        method: 'POST',
        tenantId: workspace.id,
      });
      setFeedback('Staged file uploaded to Telegram and verified.');
      await Promise.all([loadData(), onStorageMutated()]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to sync file to Telegram.');
    } finally {
      setSyncingFileId(null);
    }
  };

  const managingConnection = connections.find((c) => c.id === managingConnId) ?? null;

  const statusLabel = (st: string) => {
    switch (st) {
      case 'connected':
        return { text: 'Connected', cls: 'text-emerald-700 dark:text-emerald-400' };
      case 'pending_otp':
        return { text: 'Awaiting OTP', cls: 'text-amber-700 dark:text-amber-400' };
      case 'pending_2fa':
        return { text: 'Awaiting 2FA', cls: 'text-amber-700 dark:text-amber-400' };
      case 'error':
        return { text: 'Attention Needed', cls: 'text-red-700 dark:text-red-400' };
      default:
        return { text: 'Disconnected', cls: 'text-slate-500 dark:text-slate-400' };
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Telegram Storage Engine
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
            MTProto v2 user account storage, encrypted sessions, and destination routing for{' '}
            {workspace.name}
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {canManage && (
            <button
              type="button"
              onClick={handleScanReferences}
              disabled={scanning}
              className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
              <span>{scanning ? 'Scanning...' : 'Scan References'}</span>
            </button>
          )}
          {canManage && (
            <button
              type="button"
              onClick={() => {
                setError(null);
                setConnectOpen(true);
              }}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Connect Telegram Account</span>
            </button>
          )}
        </div>
      </div>

      {/* Feedback & Errors */}
      {feedback && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{feedback}</span>
        </div>
      )}
      {error && (
        <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-800 dark:text-red-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* 4-Column Metric Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1">
          <p className="text-xs text-slate-500 dark:text-slate-400">Active Upload Transport</p>
          <p className="text-base font-semibold text-slate-900 dark:text-white">
            {statusData?.activeStorage.provider === 'telegram'
              ? 'Telegram MTProto'
              : 'Local Staging Fallback'}
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
            {statusData?.activeStorage.destinationTitle
              ? `Target: ${statusData.activeStorage.destinationTitle}`
              : 'Connect a Telegram account to store directly'}
          </p>
        </div>

        <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1">
          <p className="text-xs text-slate-500 dark:text-slate-400">Connected Accounts</p>
          <p className="text-base font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
            {statusData?.quota.connectedAccounts ?? 0} /{' '}
            {statusData?.quota.maxTelegramAccounts ?? workspace.maxTelegramAccounts}
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Workspace plan quota enforced server-side
          </p>
        </div>

        <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1">
          <p className="text-xs text-slate-500 dark:text-slate-400">Stored File Distribution</p>
          <p className="text-base font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
            {statusData?.filesSummary.telegramStoredFiles ?? 0} Telegram ·{' '}
            {statusData?.filesSummary.stagedFiles ?? 0} Staged
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {statusData?.filesSummary.missingFiles
              ? `${statusData.filesSummary.missingFiles} missing reference(s) detected`
              : 'Chunk threshold: ' +
                formatBytes(statusData?.engine.chunkThresholdBytes ?? 52428800)}
          </p>
        </div>

        <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1">
          <p className="text-xs text-slate-500 dark:text-slate-400">Session Protection</p>
          <p className="text-base font-semibold text-slate-900 dark:text-white">
            AES-256-GCM at Rest
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Server-only decryption · Zero browser storage
          </p>
        </div>
      </div>

      {/* Honest Server Credential Configuration Notice */}
      {!loading && statusData && !statusData.engine.configured && (
        <div className="p-5 rounded-xl bg-amber-50/70 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-900/70 space-y-2">
          <div className="flex items-start gap-2.5">
            <Lock className="w-4 h-4 text-amber-700 dark:text-amber-400 mt-0.5 shrink-0" />
            <div className="space-y-1 text-xs">
              <p className="font-semibold text-amber-900 dark:text-amber-200">
                Server Telegram MTProto API Credentials Required
              </p>
              <p className="text-amber-800 dark:text-amber-300/90 leading-relaxed max-w-3xl">
                To authenticate live Telegram user accounts, add{' '}
                <code className="font-mono font-semibold">TELEGRAM_API_ID</code> and{' '}
                <code className="font-mono font-semibold">TELEGRAM_API_HASH</code> (obtained from{' '}
                <a
                  href="https://my.telegram.org"
                  target="_blank"
                  rel="noreferrer"
                  className="underline inline-flex items-center gap-0.5"
                >
                  my.telegram.org
                  <ArrowUpRight className="w-3 h-3" />
                </a>
                ) to your server Secrets / environment variables. Until configured, file uploads
                remain fully functional via the local staging storage adapter.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Connected Accounts Table */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Telegram Storage Accounts
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Personal and company-managed accounts authorized via official MTProto phone OTP &amp;
              Two-Step Verification
            </p>
          </div>
          <span className="text-xs font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
            {statusData?.engine.protocol ?? 'MTProto v2'}
          </span>
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            <div className="h-10 rounded-lg bg-slate-100 dark:bg-slate-800 animate-pulse" />
            <div className="h-10 rounded-lg bg-slate-100 dark:bg-slate-800 animate-pulse" />
          </div>
        ) : connections.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <Send className="w-7 h-7 text-slate-400 mx-auto" />
            <div className="space-y-1">
              <p className="text-sm font-medium text-slate-900 dark:text-white">
                No Telegram storage accounts connected yet
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Connect your personal Telegram account or a dedicated company storage account to
                stream chunked uploads directly into Saved Messages or private storage channels.
              </p>
            </div>
            {canManage && (
              <button
                type="button"
                onClick={() => setConnectOpen(true)}
                className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white transition-colors inline-flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Connect First Account</span>
              </button>
            )}
          </div>
        ) : (
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-3 px-5 font-medium">Account</th>
                <th className="py-3 px-4 font-medium">Scope</th>
                <th className="py-3 px-4 font-medium">Status</th>
                <th className="py-3 px-4 font-medium text-right">Files</th>
                <th className="py-3 px-4 font-medium text-right">Destinations</th>
                <th className="py-3 px-4 font-medium text-right">Last Verified</th>
                <th className="py-3 px-5 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {connections.map((conn) => {
                const st = statusLabel(conn.status);
                const isBusy = busyConnId === conn.id;
                const isSelected = managingConnId === conn.id;
                return (
                  <tr
                    key={conn.id}
                    className={`hover:bg-slate-50 dark:hover:bg-slate-800/40 ${
                      isSelected ? 'bg-blue-50/40 dark:bg-blue-950/20' : ''
                    }`}
                  >
                    <td className="py-3.5 px-5">
                      <p className="font-medium text-slate-900 dark:text-white">{conn.label}</p>
                      <p className="text-xs font-mono text-slate-500 dark:text-slate-400">
                        {conn.phoneMasked}
                        {conn.username ? ` · ${conn.username}` : ''}
                      </p>
                      {conn.lastError && (
                        <p className="text-xs text-red-600 dark:text-red-400 mt-0.5 max-w-xs truncate">
                          {conn.lastError}
                        </p>
                      )}
                      {conn.telemetry.rateLimitedUntil && (
                        <p className="text-xs text-amber-700 dark:text-amber-400 mt-0.5">
                          Rate limit backoff until {formatDateTime(conn.telemetry.rateLimitedUntil)}
                        </p>
                      )}
                    </td>
                    <td className="py-3.5 px-4 text-xs capitalize text-slate-600 dark:text-slate-400">
                      {conn.scope}
                    </td>
                    <td className={`py-3.5 px-4 text-xs font-medium ${st.cls}`}>{st.text}</td>
                    <td className="py-3.5 px-4 text-right text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {conn.storedFilesCount}
                    </td>
                    <td className="py-3.5 px-4 text-right text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {conn.destinations.length}
                    </td>
                    <td className="py-3.5 px-4 text-right text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatDateTime(conn.lastVerifiedAt)}
                    </td>
                    <td className="py-3.5 px-5 text-right whitespace-nowrap">
                      {canManage ? (
                        <div className="inline-flex items-center gap-3 text-xs">
                          {conn.status === 'connected' && (
                            <>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => {
                                  setManagingConnId(isSelected ? null : conn.id);
                                  setDialogs([]);
                                }}
                                className="font-medium text-blue-700 dark:text-blue-400 hover:underline"
                              >
                                {isSelected ? 'Close Destinations' : 'Destinations'}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleCheckHealth(conn.id)}
                                className="font-medium text-slate-700 dark:text-slate-300 hover:underline disabled:opacity-50"
                              >
                                Verify Health
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleDisconnect(conn.id)}
                                className="font-medium text-red-600 dark:text-red-400 hover:underline inline-flex items-center gap-1 disabled:opacity-50"
                              >
                                <Unlink className="w-3 h-3" />
                                <span>Disconnect</span>
                              </button>
                            </>
                          )}
                          {conn.status !== 'connected' && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleDeleteConnection(conn.id)}
                              className="font-medium text-red-600 dark:text-red-400 hover:underline inline-flex items-center gap-1 disabled:opacity-50"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>Remove</span>
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className="text-xs text-slate-400">Read only</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Storage Destinations Configuration Panel for Selected Account */}
      {managingConnection && canManage && (
        <div className="p-6 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
            <div className="flex items-center gap-2.5">
              <FolderKanban className="w-4 h-4 text-blue-700 dark:text-blue-400" />
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  Storage Destinations · {managingConnection.label}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Choose where uploaded file chunks are stored (Saved Messages, private channel, or
                  private group)
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void handleLoadDialogs(managingConnection.id)}
              disabled={loadingDialogs}
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              {loadingDialogs ? 'Loading Chats...' : 'Load Telegram Chats'}
            </button>
          </div>

          {/* Configured destinations list */}
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {managingConnection.destinations.length === 0 ? (
              <p className="py-3 text-xs text-slate-500">
                No storage destinations configured on this account yet.
              </p>
            ) : (
              managingConnection.destinations.map((dest) => (
                <div
                  key={dest.id}
                  className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                >
                  <div>
                    <p className="font-medium text-slate-900 dark:text-white">
                      {dest.title}
                      {dest.isDefault && (
                        <span className="ml-2 font-normal text-blue-700 dark:text-blue-400">
                          Default Upload Target
                        </span>
                      )}
                    </p>
                    <p className="text-slate-500 dark:text-slate-400 font-mono">
                      {dest.destinationType.replace('_', ' ')} · Chat ID: {dest.telegramChatId} ·{' '}
                      {dest.isHealthy ? 'Healthy' : 'Unreachable'}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    {!dest.isDefault && (
                      <button
                        type="button"
                        onClick={() => void handleSetDefaultDest(dest.id)}
                        className="font-medium text-blue-700 dark:text-blue-400 hover:underline"
                      >
                        Set as Default
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleDeleteDest(dest.id)}
                      className="font-medium text-red-600 dark:text-red-400 hover:underline"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Loaded Telegram dialogs quick-pick */}
          {dialogs.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Detected Telegram Chats (click to populate form)
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {dialogs.slice(0, 12).map((d) => (
                  <button
                    key={d.chatId}
                    type="button"
                    onClick={() => {
                      setDestMode('link');
                      setDestTitle(d.title);
                      setDestChatId(d.chatId);
                      setDestType(d.destinationType);
                    }}
                    className="p-2.5 text-left rounded-lg border border-slate-200 dark:border-slate-800 hover:border-blue-500 transition-colors"
                  >
                    <p className="text-xs font-medium text-slate-900 dark:text-white truncate">
                      {d.title}
                    </p>
                    <p className="text-[11px] font-mono text-slate-500 truncate">{d.chatId}</p>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Add / Create Destination Form */}
          <form
            onSubmit={handleAddDestination}
            className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3"
          >
            <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg w-fit">
              <button
                type="button"
                onClick={() => setDestMode('create_channel')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                  destMode === 'create_channel'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Create Dedicated Private Channel
              </button>
              <button
                type="button"
                onClick={() => setDestMode('link')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                  destMode === 'link'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Link Existing Chat / Saved Messages
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Destination Title
                </label>
                <input
                  type="text"
                  required
                  minLength={2}
                  value={destTitle}
                  onChange={(e) => setDestTitle(e.target.value)}
                  placeholder={
                    destMode === 'create_channel'
                      ? '365 Drive - Company Vault'
                      : 'Saved Messages'
                  }
                  className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                />
              </div>

              {destMode === 'link' && (
                <>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Destination Type
                    </label>
                    <select
                      value={destType}
                      onChange={(e) => {
                        const next = e.target.value as
                          | 'saved_messages'
                          | 'private_channel'
                          | 'private_group';
                        setDestType(next);
                        if (next === 'saved_messages') setDestChatId('me');
                      }}
                      className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                    >
                      <option value="saved_messages">Saved Messages</option>
                      <option value="private_channel">Private Channel</option>
                      <option value="private_group">Private Group</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Telegram Chat ID
                    </label>
                    <input
                      type="text"
                      required
                      value={destChatId}
                      onChange={(e) => setDestChatId(e.target.value)}
                      placeholder="me or -1001234567890"
                      className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                    />
                  </div>
                </>
              )}
            </div>

            <button
              type="submit"
              disabled={savingDest}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white transition-colors disabled:opacity-60"
            >
              {savingDest
                ? 'Saving...'
                : destMode === 'create_channel'
                  ? 'Create Channel & Set Default'
                  : 'Save Destination & Set Default'}
            </button>
          </form>
        </div>
      )}

      {/* Reference Integrity Scan Results */}
      {scanReport && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-blue-700 dark:text-blue-400" />
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Telegram Reference Verification Report
              </h2>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              Verified: {scanReport.verifiedCount} · Missing: {scanReport.missingCount}
            </span>
          </div>
          {scanReport.results.length > 0 && (
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-5 font-medium">File</th>
                  <th className="py-2.5 px-4 font-medium">Status</th>
                  <th className="py-2.5 px-4 font-medium text-right">Parts Verified</th>
                  <th className="py-2.5 px-5 font-medium">Diagnostic</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {scanReport.results.map((r) => (
                  <tr key={r.fileId}>
                    <td className="py-2.5 px-5 font-medium text-slate-900 dark:text-white">
                      {r.name}
                    </td>
                    <td
                      className={`py-2.5 px-4 font-medium ${
                        r.verified
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-red-700 dark:text-red-400'
                      }`}
                    >
                      {r.verified ? 'Intact' : 'Missing Content'}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                      {r.verifiedParts ?? 0} / {(r.verifiedParts ?? 0) + (r.missingParts ?? 0)}
                    </td>
                    <td className="py-2.5 px-5 text-slate-500 dark:text-slate-400">
                      {r.reason || 'All message parts verified'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* Locally Staged Files Ready for Telegram Sync */}
      {stagedFiles.length > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Locally Staged Files ({stagedFiles.length})
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Files uploaded before a Telegram account was connected can be promoted directly into
                your active Telegram destination
              </p>
            </div>
          </div>
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                <th className="py-2.5 px-5 font-medium">File Name</th>
                <th className="py-2.5 px-4 font-medium text-right">Size</th>
                <th className="py-2.5 px-4 font-medium text-right">Updated</th>
                <th className="py-2.5 px-5 font-medium text-right">Migration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {stagedFiles.map((f) => (
                <tr key={f.id}>
                  <td className="py-2.5 px-5 font-medium text-slate-900 dark:text-white">
                    {f.name}
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    {formatBytes(f.sizeBytes)}
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {formatDateTime(f.updatedAt)}
                  </td>
                  <td className="py-2.5 px-5 text-right">
                    {canManage && statusData?.activeStorage.provider === 'telegram' ? (
                      <button
                        type="button"
                        disabled={syncingFileId === f.id}
                        onClick={() => void handleSyncStagedFile(f.id)}
                        className="font-medium text-blue-700 dark:text-blue-400 hover:underline disabled:opacity-50"
                      >
                        {syncingFileId === f.id ? 'Syncing...' : 'Sync to Telegram'}
                      </button>
                    ) : (
                      <span className="text-slate-400">Connect Telegram first</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Connect Telegram Account Modal (Phone -> OTP -> Optional 2FA) */}
      {connectOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-5 shadow-xl">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  {authStep === 'phone'
                    ? 'Connect Telegram Account'
                    : authStep === 'otp'
                      ? 'Enter Telegram Login Code'
                      : 'Two-Step Verification Password'}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Step {authStep === 'phone' ? '1' : authStep === 'otp' ? '2' : '3'} of 3 ·
                  Official MTProto session encrypted with AES-256-GCM
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCancelConnect()}
                aria-label="Close modal"
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {error && (
              <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                {error}
              </div>
            )}

            {authStep === 'phone' && (
              <form onSubmit={handleStartPhoneAuth} className="space-y-4">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Account Label
                  </label>
                  <input
                    type="text"
                    required
                    minLength={2}
                    maxLength={100}
                    value={labelInput}
                    onChange={(e) => setLabelInput(e.target.value)}
                    placeholder={
                      workspace.type === 'company'
                        ? 'Company Primary Storage'
                        : 'My Personal Telegram'
                    }
                    className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Storage Scope
                  </label>
                  <select
                    value={scopeInput}
                    onChange={(e) => setScopeInput(e.target.value as 'personal' | 'company')}
                    className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                  >
                    <option value="personal">Personal Account</option>
                    {workspace.type === 'company' && (
                      <option value="company">Company-Managed Storage Account</option>
                    )}
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Telegram Phone Number (E.164)
                  </label>
                  <input
                    type="tel"
                    required
                    value={phoneInput}
                    onChange={(e) => setPhoneInput(e.target.value)}
                    placeholder="+14155552671"
                    className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                  />
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Only a masked phone preview is persisted. OTP codes and passwords are never
                    logged.
                  </p>
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => void handleCancelConnect()}
                    className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={submittingAuth}
                    className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white disabled:opacity-60"
                  >
                    {submittingAuth ? 'Requesting Code...' : 'Send Login Code'}
                  </button>
                </div>
              </form>
            )}

            {authStep === 'otp' && (
              <form onSubmit={handleVerifyOtp} className="space-y-4">
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  {otpViaApp
                    ? 'Telegram sent a verification code directly to your active Telegram app.'
                    : 'Telegram sent a verification code via SMS to your phone number.'}
                </p>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Verification Code (OTP)
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    required
                    value={otpInput}
                    onChange={(e) => setOtpInput(e.target.value)}
                    placeholder="12345"
                    className="w-full px-3 py-2 text-sm font-mono tracking-widest rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => void handleCancelConnect()}
                    className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={submittingAuth}
                    className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white disabled:opacity-60"
                  >
                    {submittingAuth ? 'Verifying...' : 'Verify Code'}
                  </button>
                </div>
              </form>
            )}

            {authStep === '2fa' && (
              <form onSubmit={handleVerify2fa} className="space-y-4">
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  This Telegram account has Two-Step Verification enabled. Enter your cloud password
                  to complete SRP authentication.
                </p>
                {twoFaHint && (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Password hint: <span className="font-medium text-slate-700 dark:text-slate-200">{twoFaHint}</span>
                  </p>
                )}

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Telegram Cloud Password
                  </label>
                  <input
                    type="password"
                    autoComplete="off"
                    required
                    value={twoFaPassword}
                    onChange={(e) => setTwoFaPassword(e.target.value)}
                    className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => void handleCancelConnect()}
                    className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={submittingAuth}
                    className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white disabled:opacity-60"
                  >
                    {submittingAuth ? 'Completing...' : 'Complete Connection'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
