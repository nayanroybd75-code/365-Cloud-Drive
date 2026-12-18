import React, { useEffect, useState } from 'react';
import {
  Monitor,
  Smartphone,
  Laptop,
  Shield,
  LogOut,
  ExternalLink,
  Check,
  CreditCard,
} from 'lucide-react';
import {
  apiRequest,
  ApiError,
  formatBytes,
  formatDateTime,
  formatRelativeAction,
} from '../lib/api.ts';
import { LOCALES } from '../lib/i18n.ts';
import { BackupSyncView } from './BackupSyncView.tsx';
import { FileManagerView } from './FileManagerView.tsx';
import { GalleryView } from './GalleryView.tsx';
import { MusicPlayerView } from './MusicPlayerView.tsx';
import { NativeAppsView } from './NativeAppsView.tsx';
import { PrivateVaultView } from './PrivateVaultView.tsx';
import { SharingView } from './SharingView.tsx';
import { TeamWorkspaceView } from './TeamWorkspaceView.tsx';
import { TelegramStorageView } from './TelegramStorageView.tsx';
import type {
  ActivityLogRecord,
  DeviceRecord,
  NavSection,
  UserProfile,
  WorkspaceSummary,
} from '../types/index.ts';

interface PlanTemplateSummary {
  name: string;
  audience: string;
  maxUsers: number;
  storageQuotaBytes: number;
  maxFileSizeBytes: number;
  maxTelegramAccounts: number;
  maxDevices: number;
  maxShareLinks: number;
  retentionDays: number;
}

interface BillingSummaryData {
  provider: string;
  subscription: {
    planCode: string;
    status: string;
    maxUsers: number;
    storageQuotaBytes: number;
    maxFileSizeBytes: number;
    maxTelegramAccounts: number;
    maxDevices: number;
    maxShareLinks: number;
    retentionDays: number;
    currentPeriodEnd: string | null;
  } | null;
  planTemplates: Record<string, PlanTemplateSummary>;
  invoices: {
    id: string;
    invoiceNumber: string;
    amountCents: number;
    currency: string;
    status: string;
    externalProvider: string | null;
    createdAt: string;
  }[];
}

interface WorkspaceSectionsProps {
  section: Exclude<NavSection, 'dashboard' | 'super-admin'>;
  user: UserProfile;
  workspace: WorkspaceSummary;
  telegramConfigured: boolean;
  activeStorageProvider: 'telegram' | 'local_staging';
  defaultDestinationTitle: string | null;
  isDark: boolean;
  onToggleTheme: () => void;
  onNavigate: (section: NavSection) => void;
  onWorkspaceUpdated: () => Promise<void>;
  onForceSignedOut: () => void;
}

export const WorkspaceSections: React.FC<WorkspaceSectionsProps> = ({
  section,
  user,
  workspace,
  activeStorageProvider,
  defaultDestinationTitle,
  isDark,
  onToggleTheme,
  onNavigate,
  onWorkspaceUpdated,
  onForceSignedOut,
}) => {
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const [logs, setLogs] = useState<ActivityLogRecord[]>([]);
  const [logsTotal, setLogsTotal] = useState(0);
  const [billingData, setBillingData] = useState<BillingSummaryData | null>(null);
  const [switchingPlan, setSwitchingPlan] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Settings form
  const [workspaceNameInput, setWorkspaceNameInput] = useState(workspace.name);
  const [savingSettings, setSavingSettings] = useState(false);
  const [currentPasswordInput, setCurrentPasswordInput] = useState('');
  const [newPasswordInput, setNewPasswordInput] = useState('');
  const [confirmPasswordInput, setConfirmPasswordInput] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);

  useEffect(() => {
    setWorkspaceNameInput(workspace.name);
  }, [workspace.name]);

  const loadSectionData = async () => {
    setError(null);
    try {
      if (section === 'devices') {
        const res = await apiRequest<{
          currentDeviceId: string | null;
          devices: DeviceRecord[];
        }>('/api/v1/devices');
        setDevices(res.devices);
        setCurrentDeviceId(res.currentDeviceId);
      } else if (section === 'activity') {
        const query = searchQuery.trim()
          ? `?limit=50&q=${encodeURIComponent(searchQuery.trim())}`
          : '?limit=50';
        const res = await apiRequest<{
          total: number;
          logs: ActivityLogRecord[];
        }>(`/api/v1/activity${query}`, { tenantId: workspace.id });
        setLogs(res.logs);
        setLogsTotal(res.total);
      } else if (section === 'billing') {
        const res = await apiRequest<BillingSummaryData>('/api/v1/billing/summary', {
          tenantId: workspace.id,
        });
        setBillingData(res);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load workspace data.');
    }
  };

  useEffect(() => {
    setFeedback(null);
    void loadSectionData();
  }, [section, workspace.id]);

  const handleRevokeDevice = async (deviceId: string) => {
    setError(null);
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/devices/${deviceId}/revoke`, { method: 'POST' });
      setFeedback('Device session revoked.');
      if (deviceId === currentDeviceId) {
        onForceSignedOut();
        return;
      }
      await loadSectionData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not revoke device.');
    }
  };

  const handleLogoutAllDevices = async () => {
    setError(null);
    try {
      await apiRequest('/api/v1/devices/logout-all', { method: 'POST' });
      onForceSignedOut();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not sign out all devices.');
    }
  };

  const handleChangePlan = async (planCode: string) => {
    setSwitchingPlan(planCode);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest('/api/v1/billing/change-plan', {
        method: 'POST',
        tenantId: workspace.id,
        body: { planCode },
      });
      setFeedback(`Workspace plan switched to ${planCode.toUpperCase()} tier and quotas updated.`);
      await loadSectionData();
      await onWorkspaceUpdated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to change subscription plan.');
    } finally {
      setSwitchingPlan(null);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/tenants/${workspace.id}`, {
        method: 'PATCH',
        body: { name: workspaceNameInput },
      });
      await onWorkspaceUpdated();
      setFeedback('Drive settings saved successfully.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to update settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setFeedback(null);
    if (newPasswordInput.length < 8) {
      setError('New password must be at least 8 characters.');
      return;
    }
    if (newPasswordInput !== confirmPasswordInput) {
      setError('New password and confirmation do not match.');
      return;
    }
    setSavingPassword(true);
    try {
      await apiRequest('/api/v1/auth/change-password', {
        method: 'POST',
        body: {
          currentPassword: currentPasswordInput,
          newPassword: newPasswordInput,
        },
      });
      setCurrentPasswordInput('');
      setNewPasswordInput('');
      setConfirmPasswordInput('');
      setFeedback('Account password updated successfully.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to update password.');
    } finally {
      setSavingPassword(false);
    }
  };

  const handleResetLocalSession = () => {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem('cd365_api_server_url');
      window.localStorage.removeItem('cd365_theme');
    }
    onForceSignedOut();
  };

  // Phase 2 + 3 + 5 Interactive File Manager
  if (
    section === 'my-files' ||
    section === 'recent' ||
    section === 'starred' ||
    section === 'trash'
  ) {
    return (
      <FileManagerView
        mode={section}
        workspace={workspace}
        activeStorageProvider={activeStorageProvider}
        defaultDestinationTitle={defaultDestinationTitle}
        onNavigate={onNavigate}
        onStorageMutated={() => void onWorkspaceUpdated()}
      />
    );
  }

  // Photo & Video Gallery (Date-grouped + HTTP Range video streaming)
  if (section === 'gallery') {
    return (
      <GalleryView
        workspace={workspace}
        onStorageMutated={() => void onWorkspaceUpdated()}
      />
    );
  }

  // Ad-Free Audius Music + Telegram Cloud Audio & Video Hub
  if (section === 'music') {
    return (
      <MusicPlayerView
        workspace={workspace}
        onStorageMutated={() => void onWorkspaceUpdated()}
      />
    );
  }

  // AES-256-GCM Password-Protected Private Vault
  if (section === 'private-vault') {
    return (
      <PrivateVaultView
        workspace={workspace}
        onStorageMutated={() => void onWorkspaceUpdated()}
      />
    );
  }

  // Automatic Cross-Device Backup & Sync
  if (section === 'backup-sync') {
    return <BackupSyncView workspace={workspace} />;
  }

  // Windows Software (.exe/.msi) & Android APK Hub
  if (section === 'native-apps') {
    return (
      <NativeAppsView
        workspace={workspace}
        activeStorageProvider={activeStorageProvider}
        defaultDestinationTitle={defaultDestinationTitle}
        onNavigate={onNavigate}
      />
    );
  }

  // Phase 5 Live Sharing views
  if (section === 'shared-with-me' || section === 'shared-by-me') {
    return <SharingView mode={section} workspace={workspace} />;
  }

  // Phase 3 Live Telegram MTProto Storage Console
  if (section === 'telegram-storage') {
    return (
      <TelegramStorageView
        workspace={workspace}
        onStorageMutated={onWorkspaceUpdated}
      />
    );
  }

  // Phase 4 Live Business Workspace (Members, Departments, Branches, RBAC)
  if (section === 'team') {
    return (
      <TeamWorkspaceView
        workspace={workspace}
        onWorkspaceMutated={onWorkspaceUpdated}
      />
    );
  }

  // Devices & Multi-Platform Clients
  if (section === 'devices') {
    const getDeviceIcon = (type: string) => {
      if (type === 'android' || type === 'ios') return Smartphone;
      if (type === 'windows') return Laptop;
      return Monitor;
    };

    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              Registered Devices &amp; Sessions
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
              Monitor active Web, Android, iOS, and Windows sessions for {user.email}
            </p>
          </div>

          <button
            type="button"
            onClick={handleLogoutAllDevices}
            className="px-4 py-2 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 bg-white dark:bg-slate-900 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors inline-flex items-center gap-2 whitespace-nowrap self-start sm:self-auto"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Log Out All Devices</span>
          </button>
        </div>

        {feedback && (
          <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
            {feedback}
          </div>
        )}
        {error && (
          <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-3 px-4 font-medium">Device</th>
                <th className="py-3 px-4 font-medium">Platform</th>
                <th className="py-3 px-4 font-medium">IP Address</th>
                <th className="py-3 px-4 font-medium text-right">Active Sessions</th>
                <th className="py-3 px-4 font-medium text-right">Last Active</th>
                <th className="py-3 px-4 font-medium text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {devices.map((d) => {
                const Icon = getDeviceIcon(d.deviceType);
                const isCurrent = d.id === currentDeviceId;
                return (
                  <tr key={d.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-2.5">
                        <Icon className="w-4 h-4 text-slate-500 shrink-0" />
                        <div>
                          <p className="font-medium text-slate-900 dark:text-white">
                            {d.deviceName}
                            {isCurrent && (
                              <span className="ml-2 text-xs font-normal text-blue-700 dark:text-blue-400">
                                Current
                              </span>
                            )}
                          </p>
                          <p className="text-xs text-slate-500 dark:text-slate-400">
                            {d.isRevoked ? 'Revoked' : 'Active'}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="py-3 px-4 text-xs capitalize text-slate-600 dark:text-slate-400">
                      {d.deviceType}
                    </td>
                    <td className="py-3 px-4 text-xs font-mono text-slate-600 dark:text-slate-400">
                      {d.ipAddress || '—'}
                    </td>
                    <td className="py-3 px-4 text-right text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {d.activeSessions}
                    </td>
                    <td className="py-3 px-4 text-right text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {formatDateTime(d.lastActiveAt)}
                    </td>
                    <td className="py-3 px-4 text-right">
                      {!d.isRevoked ? (
                        <button
                          type="button"
                          onClick={() => handleRevokeDevice(d.id)}
                          className="text-xs font-medium text-red-600 dark:text-red-400 hover:underline whitespace-nowrap"
                        >
                          Revoke
                        </button>
                      ) : (
                        <span className="text-xs text-slate-400">Revoked</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Phase 6 Multi-Platform Client Architecture */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {[
            ['Web Application', 'Active', 'Responsive React + Vite SPA served over HTTPS /api/v1'],
            ['Android & iOS (Capacitor)', 'Ready to Build', 'Shared mobile bundle in /platforms/mobile with deep-link /share/* support'],
            ['Windows Desktop (Tauri 2)', 'Ready to Build', 'Native WebView2 MSI/NSIS client in /platforms/desktop using the same /api/v1 backend'],
          ].map(([title, status, detail]) => (
            <div
              key={title}
              className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-slate-900 dark:text-white">{title}</p>
                <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
                  {status}
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">{detail}</p>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // Activity Logs
  if (section === 'activity') {
    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              Activity &amp; Audit Logs
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
              Immutable tenant-scoped security and file audit trail ({logsTotal} total events)
            </p>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadSectionData();
            }}
            className="flex items-center gap-2"
          >
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter by action..."
              className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white w-52 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <button
              type="submit"
              className="px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-700 text-white hover:bg-blue-800 whitespace-nowrap"
            >
              Filter
            </button>
          </form>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-3 px-4 font-medium">Event</th>
                <th className="py-3 px-4 font-medium">Actor</th>
                <th className="py-3 px-4 font-medium">Resource</th>
                <th className="py-3 px-4 font-medium">IP</th>
                <th className="py-3 px-4 font-medium text-right">Timestamp</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {logs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-xs text-slate-500">
                    No activity logs match your filter.
                  </td>
                </tr>
              ) : (
                logs.map((entry) => (
                  <tr key={entry.id}>
                    <td className="py-3 px-4 font-medium text-slate-900 dark:text-white">
                      {formatRelativeAction(entry.action)}
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-600 dark:text-slate-400">
                      {entry.actorEmail || 'System'}
                    </td>
                    <td className="py-3 px-4 text-xs font-mono text-slate-500 dark:text-slate-400">
                      {entry.resourceType}
                    </td>
                    <td className="py-3 px-4 text-xs font-mono text-slate-500 dark:text-slate-400">
                      {entry.ipAddress || '—'}
                    </td>
                    <td className="py-3 px-4 text-right text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatDateTime(entry.createdAt)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  // Phase 7 Live Subscription & Modular Billing
  if (section === 'billing') {
    const sub = billingData?.subscription;
    const canManageBilling = workspace.permissions.includes('workspace.settings');

    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Subscription &amp; Billing
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
            Modular quota tiers and gateway-agnostic invoicing ({billingData?.provider || 'internal_modular'})
          </p>
        </div>

        {feedback && (
          <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
            {feedback}
          </div>
        )}
        {error && (
          <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        {sub && (
          <div className="p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-100 dark:border-slate-800 pb-4">
              <div>
                <p className="text-xs text-slate-500 dark:text-slate-400">Active Workspace Plan</p>
                <h2 className="text-xl font-bold capitalize text-slate-900 dark:text-white">
                  {sub.planCode} Tier · {sub.status}
                </h2>
              </div>
              <span className="text-xs text-slate-500 dark:text-slate-400 inline-flex items-center gap-1.5">
                <CreditCard className="w-3.5 h-3.5" />
                <span>Pricing configured per deployment via BillingProvider</span>
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
              <div>
                <p className="text-xs text-slate-500 dark:text-slate-400">Storage Quota</p>
                <p className="text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                  {formatBytes(sub.storageQuotaBytes)}
                </p>
              </div>
              <div>
                <p className="text-xs text-slate-500 dark:text-slate-400">Max File Size</p>
                <p className="text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                  {formatBytes(sub.maxFileSizeBytes)}
                </p>
              </div>
              <div>
                <p className="text-xs text-slate-500 dark:text-slate-400">User Seats</p>
                <p className="text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                  {sub.maxUsers}
                </p>
              </div>
              <div>
                <p className="text-xs text-slate-500 dark:text-slate-400">Telegram Accounts</p>
                <p className="text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                  {sub.maxTelegramAccounts}
                </p>
              </div>
              <div>
                <p className="text-xs text-slate-500 dark:text-slate-400">Share Links</p>
                <p className="text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                  {sub.maxShareLinks}
                </p>
              </div>
              <div>
                <p className="text-xs text-slate-500 dark:text-slate-400">Retention</p>
                <p className="text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                  {sub.retentionDays} days
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Plan Selector Grid */}
        {billingData?.planTemplates && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {Object.entries(billingData.planTemplates).map(([code, tpl]) => {
              const isCurrent = sub?.planCode === code;
              return (
                <div
                  key={code}
                  className={`p-5 rounded-xl bg-white dark:bg-slate-900 border flex flex-col justify-between gap-4 ${
                    isCurrent
                      ? 'border-blue-600 ring-1 ring-blue-600'
                      : 'border-slate-200 dark:border-slate-800'
                  }`}
                >
                  <div className="space-y-3">
                    <div>
                      <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                        {tpl.name}
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">{tpl.audience}</p>
                    </div>
                    <dl className="space-y-1.5 text-xs pt-2 border-t border-slate-100 dark:border-slate-800">
                      <div className="flex justify-between">
                        <dt className="text-slate-500">Storage</dt>
                        <dd className="font-mono tabular-nums text-slate-900 dark:text-white">
                          {formatBytes(tpl.storageQuotaBytes)}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-500">Seats</dt>
                        <dd className="font-mono tabular-nums text-slate-900 dark:text-white">
                          {tpl.maxUsers}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-500">Telegram Accounts</dt>
                        <dd className="font-mono tabular-nums text-slate-900 dark:text-white">
                          {tpl.maxTelegramAccounts}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-500">Share Links</dt>
                        <dd className="font-mono tabular-nums text-slate-900 dark:text-white">
                          {tpl.maxShareLinks}
                        </dd>
                      </div>
                    </dl>
                  </div>

                  {canManageBilling && (
                    <button
                      type="button"
                      disabled={isCurrent || switchingPlan !== null}
                      onClick={() => void handleChangePlan(code)}
                      className={`w-full py-2 text-xs font-medium rounded-lg transition-colors ${
                        isCurrent
                          ? 'bg-slate-100 dark:bg-slate-800 text-slate-500 cursor-default'
                          : 'bg-blue-700 hover:bg-blue-800 text-white disabled:opacity-60'
                      }`}
                    >
                      {isCurrent
                        ? 'Current Plan'
                        : switchingPlan === code
                          ? 'Updating...'
                          : `Select ${tpl.name}`}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Billing &amp; Plan Change Records ({billingData?.invoices.length ?? 0})
            </h2>
          </div>
          {(billingData?.invoices ?? []).length === 0 ? (
            <p className="p-6 text-xs text-slate-500 dark:text-slate-400">
              No invoices have been issued for this workspace yet.
            </p>
          ) : (
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-5 font-medium">Invoice</th>
                  <th className="py-3 px-5 font-medium">Gateway</th>
                  <th className="py-3 px-5 font-medium">Status</th>
                  <th className="py-3 px-5 font-medium text-right">Amount</th>
                  <th className="py-3 px-5 font-medium text-right">Issued</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {billingData!.invoices.map((rec) => (
                  <tr key={rec.id}>
                    <td className="py-3 px-5 font-mono text-slate-900 dark:text-white">
                      {rec.invoiceNumber}
                    </td>
                    <td className="py-3 px-5 font-mono text-slate-500">
                      {rec.externalProvider || 'internal_modular'}
                    </td>
                    <td className="py-3 px-5 capitalize text-slate-700 dark:text-slate-300">
                      {rec.status}
                    </td>
                    <td className="py-3 px-5 text-right font-mono tabular-nums text-slate-900 dark:text-white">
                      {rec.currency} {(rec.amountCents / 100).toFixed(2)}
                    </td>
                    <td className="py-3 px-5 text-right font-mono tabular-nums text-slate-500">
                      {formatDateTime(rec.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    );
  }

  // Settings
  if (section === 'settings') {
    const canEditWorkspace = workspace.permissions.includes('workspace.settings');
    const isGoogleAccount = user.authMethod === 'firebase';
    return (
      <div className="space-y-6 max-w-2xl">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Settings
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Manage your account, password, Telegram connection, and glass theme preferences
          </p>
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

        {/* Account & Drive Name */}
        <form
          onSubmit={handleSaveSettings}
          className="p-6 rounded-3xl glass-panel space-y-4"
        >
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
            Account &amp; Drive Profile
          </h2>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <div className="p-3.5 rounded-2xl bg-white/50 dark:bg-slate-950/50 border border-white/60 dark:border-white/10">
              <p className="text-slate-500 dark:text-slate-400">Account Name</p>
              <p className="font-medium text-slate-900 dark:text-white mt-0.5">{user.fullName}</p>
            </div>
            <div className="p-3.5 rounded-2xl bg-white/50 dark:bg-slate-950/50 border border-white/60 dark:border-white/10">
              <p className="text-slate-500 dark:text-slate-400">Email</p>
              <p className="font-medium text-slate-900 dark:text-white mt-0.5 truncate">{user.email}</p>
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="ws-name"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              Drive Name
            </label>
            <input
              id="ws-name"
              type="text"
              required
              minLength={2}
              disabled={!canEditWorkspace}
              value={workspaceNameInput}
              onChange={(e) => setWorkspaceNameInput(e.target.value)}
              className="w-full min-h-[44px] px-3.5 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white disabled:opacity-60 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          {canEditWorkspace && (
            <button
              type="submit"
              disabled={savingSettings}
              className="min-h-[44px] px-5 py-2 text-xs font-medium rounded-2xl bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-60"
            >
              {savingSettings ? 'Saving...' : 'Save Changes'}
            </button>
          )}
        </form>

        {/* Change / Reset Password */}
        <form
          onSubmit={handleChangePassword}
          className="p-6 rounded-3xl glass-panel space-y-4"
        >
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              {isGoogleAccount ? 'Set or Reset Password' : 'Change Password'}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              {isGoogleAccount
                ? 'Signed in with Google — set a password to also sign in with email on Windows or Android'
                : 'Update your sign-in password securely'}
            </p>
          </div>

          <div className="space-y-3">
            {!isGoogleAccount && (
              <div className="space-y-1">
                <label htmlFor="cur-pass" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Current Password
                </label>
                <input
                  id="cur-pass"
                  type="password"
                  required
                  value={currentPasswordInput}
                  onChange={(e) => setCurrentPasswordInput(e.target.value)}
                  placeholder="Enter current password"
                  className="w-full min-h-[44px] px-3.5 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="new-pass" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  New Password
                </label>
                <input
                  id="new-pass"
                  type="password"
                  required
                  minLength={8}
                  value={newPasswordInput}
                  onChange={(e) => setNewPasswordInput(e.target.value)}
                  placeholder="Min 8 characters"
                  className="w-full min-h-[44px] px-3.5 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="confirm-pass" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Confirm New Password
                </label>
                <input
                  id="confirm-pass"
                  type="password"
                  required
                  minLength={8}
                  value={confirmPasswordInput}
                  onChange={(e) => setConfirmPasswordInput(e.target.value)}
                  placeholder="Repeat new password"
                  className="w-full min-h-[44px] px-3.5 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
            </div>
          </div>

          <button
            type="submit"
            disabled={savingPassword}
            className="min-h-[44px] px-5 py-2 text-xs font-medium rounded-2xl bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-60"
          >
            {savingPassword ? 'Updating...' : 'Update Password'}
          </button>
        </form>

        {/* Telegram & Appearance */}
        <div className="p-6 rounded-3xl glass-panel space-y-5">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
            Preferences &amp; Reset
          </h2>

          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-sm font-medium text-slate-900 dark:text-white">Telegram Connection</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {activeStorageProvider === 'telegram'
                  ? `Connected (${defaultDestinationTitle || 'Active destination'})`
                  : 'Connect your Telegram account for cloud storage'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('telegram-storage')}
              className="min-h-[42px] px-4 py-2 text-xs font-medium rounded-xl bg-blue-600 hover:bg-blue-700 text-white whitespace-nowrap"
            >
              Manage Telegram
            </button>
          </div>

          <div className="flex items-center justify-between gap-4 pt-4 border-t border-slate-200/60 dark:border-white/10">
            <div>
              <p className="text-sm font-medium text-slate-900 dark:text-white">Glass Theme Mode</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Switch between frosted light and dark glass
              </p>
            </div>
            <button
              type="button"
              onClick={onToggleTheme}
              className="min-h-[42px] px-4 py-2 text-xs font-medium rounded-xl border border-white/60 dark:border-white/15 bg-white/70 dark:bg-slate-800/70 text-slate-800 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 whitespace-nowrap"
            >
              {isDark ? 'Switch to Light' : 'Switch to Dark'}
            </button>
          </div>

          <div className="flex items-center justify-between gap-4 pt-4 border-t border-slate-200/60 dark:border-white/10">
            <div>
              <p className="text-sm font-medium text-slate-900 dark:text-white">Reset App Session</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Clear local cache and sign out on this device
              </p>
            </div>
            <button
              type="button"
              onClick={handleResetLocalSession}
              className="min-h-[42px] px-4 py-2 text-xs font-medium rounded-xl border border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300 hover:bg-red-500/15 whitespace-nowrap"
            >
              Reset &amp; Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Help & Architecture Reference (All 7 Phases Active)
  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
          Help, Architecture &amp; API Reference
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
          365 Cloud Drive full platform capabilities and REST API reference
        </p>
      </div>

      <div className="p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <Shield className="w-4 h-4 text-blue-700 dark:text-blue-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              OpenAPI 3.1 Specification (v2.0.0)
            </h2>
          </div>
          <a
            href="/api/v1/docs"
            target="_blank"
            rel="noreferrer"
            className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
          >
            <span>Open /api/v1/docs</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
        <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
          All Web, Android (Capacitor), iOS (Capacitor), and Windows (Tauri) clients communicate with the same versioned <code className="font-mono">/api/v1</code> REST API. PostgreSQL stores metadata and permissions separately from Telegram binary file payloads.
        </p>
      </div>

      <div className="p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
          Platform Modules (Phases 1–7)
        </h2>
        <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
          {[
            ['Phase 1 — Foundation', 'Active', 'PostgreSQL 25-table schema, Auth (Email/Password + Google), Multi-Tenant RBAC, Devices, Audit Logs, Dashboard'],
            ['Phase 2 — File Management', 'Active', 'Folders, streaming uploads/downloads, grid/list explorer, bulk actions, trash & restore, job queues'],
            ['Phase 3 — Telegram Integration', 'Active', 'MTProto phone/OTP/2FA auth, AES-256-GCM sessions, multi-account destinations, chunking & recovery'],
            ['Phase 4 — Business Workspace', 'Active', 'Employee invites, seat quotas, department & branch governance, company shared storage'],
            ['Phase 5 — Advanced Features', 'Active', 'Password-protected & expiring /share/* links, internal permissions, safe previews, version history & restore'],
            ['Phase 6 — Mobile & Desktop', 'Active', 'Capacitor (Android/iOS) & Tauri 2 (Windows) client scaffolds sharing /api/v1'],
            ['Phase 7 — SaaS & Deployment', 'Active', 'Modular billing gateway, Super Admin backups & governance, Dockerfile, Docker Compose, Nginx & Coolify DR guide'],
          ].map(([phase, status, desc]) => (
            <div key={phase} className="py-3 flex flex-col sm:flex-row sm:items-baseline justify-between gap-2">
              <div>
                <p className="font-medium text-slate-900 dark:text-white">{phase}</p>
                <p className="text-slate-500 dark:text-slate-400 mt-0.5">{desc}</p>
              </div>
              <span className="font-medium shrink-0 text-emerald-700 dark:text-emerald-400">
                {status}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
