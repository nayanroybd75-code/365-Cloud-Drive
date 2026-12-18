import React, { useEffect, useState } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Cell,
} from 'recharts';
import { Database, ShieldCheck } from 'lucide-react';
import {
  apiRequest,
  ApiError,
  formatBytes,
  formatDateTime,
  formatRelativeAction,
} from '../lib/api.ts';
import type { AdminOverviewData } from '../types/index.ts';

interface AdminTenantRow {
  id: string;
  name: string;
  slug: string;
  type: string;
  status: string;
  storageQuotaBytes: number;
  maxUsers: number;
  createdAt: string;
  ownerEmail: string;
  planCode: string | null;
  subscriptionStatus: string | null;
}

interface AdminUserRow {
  id: string;
  email: string;
  fullName: string;
  status: string;
  isSuperAdmin: boolean;
  platformRole: string | null;
  lastLoginAt: string | null;
  createdAt: string;
}

interface BackupJobRow {
  id: string;
  backupType: string;
  status: string;
  artifactPath: string | null;
  sizeBytes: number;
  checksum: string | null;
  notes: string | null;
  createdAt: string;
  initiatedByEmail: string | null;
}

export const AdminView: React.FC = () => {
  const [overview, setOverview] = useState<AdminOverviewData | null>(null);
  const [tenants, setTenants] = useState<AdminTenantRow[]>([]);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [backups, setBackups] = useState<BackupJobRow[]>([]);
  const [tab, setTab] = useState<'tenants' | 'users' | 'analytics' | 'plans' | 'backups'>('tenants');
  const [loading, setLoading] = useState(true);
  const [busyBackup, setBusyBackup] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const loadAdmin = async () => {
    setLoading(true);
    setError(null);
    try {
      const [ov, tRes, uRes, bRes] = await Promise.all([
        apiRequest<AdminOverviewData>('/api/v1/admin/overview'),
        apiRequest<{ tenants: AdminTenantRow[] }>('/api/v1/admin/tenants'),
        apiRequest<{ users: AdminUserRow[] }>('/api/v1/admin/users'),
        apiRequest<{ backups: BackupJobRow[] }>('/api/v1/admin/backups'),
      ]);
      setOverview(ov);
      setTenants(tRes.tenants);
      setUsers(uRes.users);
      setBackups(bRes.backups);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load platform governance data.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAdmin();
  }, []);

  const toggleTenantStatus = async (tenant: AdminTenantRow) => {
    setError(null);
    setFeedback(null);
    const nextStatus = tenant.status === 'active' ? 'suspended' : 'active';
    try {
      await apiRequest(`/api/v1/admin/tenants/${tenant.id}/status`, {
        method: 'PATCH',
        body: { status: nextStatus },
      });
      setFeedback(`Workspace ${tenant.name} marked ${nextStatus}.`);
      await loadAdmin();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update tenant status.');
    }
  };

  const assignTenantPlan = async (tenantId: string, planCode: string) => {
    setError(null);
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/admin/tenants/${tenantId}/plan`, {
        method: 'PATCH',
        body: { planCode },
      });
      setFeedback(`Tenant plan updated to ${planCode.toUpperCase()}.`);
      await loadAdmin();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not assign plan.');
    }
  };

  const toggleUserStatus = async (u: AdminUserRow) => {
    setError(null);
    setFeedback(null);
    const nextStatus = u.status === 'active' ? 'suspended' : 'active';
    try {
      await apiRequest(`/api/v1/admin/users/${u.id}/status`, {
        method: 'PATCH',
        body: { status: nextStatus },
      });
      setFeedback(`User ${u.email} marked ${nextStatus}.`);
      await loadAdmin();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update user status.');
    }
  };

  const triggerBackup = async (
    backupType: 'metadata_postgres' | 'encrypted_sessions' | 'config_snapshot',
  ) => {
    setBusyBackup(true);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest('/api/v1/admin/backups', {
        method: 'POST',
        body: { backupType },
      });
      setFeedback(`Verified ${backupType.replace(/_/g, ' ')} snapshot recorded.`);
      await loadAdmin();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not run backup snapshot.');
    } finally {
      setBusyBackup(false);
    }
  };

  if (loading && !overview) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="h-24 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse"
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
          SaaS Super Admin Console
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
          Platform-wide tenant governance, user directory, subscription policies, and disaster recovery backups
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

      {overview && (
        <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <p className="text-xs text-slate-500 dark:text-slate-400">Registered Users</p>
            <p className="text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
              {overview.stats.totalUsers}
            </p>
          </div>
          <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <p className="text-xs text-slate-500 dark:text-slate-400">Companies / Personal</p>
            <p className="text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
              {overview.stats.totalCompanies} / {overview.stats.totalPersonalWorkspaces}
            </p>
          </div>
          <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <p className="text-xs text-slate-500 dark:text-slate-400">Platform Storage Used</p>
            <p className="text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
              {formatBytes(overview.stats.totalStorageBytes)}
            </p>
          </div>
          <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <p className="text-xs text-slate-500 dark:text-slate-400">Telegram Links / Failed Jobs</p>
            <p className="text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
              {overview.stats.telegramConnections} / {overview.stats.failedJobs}
            </p>
          </div>
        </section>
      )}

      {/* Segmented View Selector */}
      <div className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg overflow-x-auto max-w-full">
        {(
          [
            ['tenants', `Workspaces (${tenants.length})`],
            ['users', `Users (${users.length})`],
            ['analytics', 'Storage Analytics & Audit'],
            ['plans', 'Plan Templates'],
            ['backups', `Backups & DR (${backups.length})`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              tab === key
                ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'tenants' && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-3 px-4 font-medium">Workspace</th>
                <th className="py-3 px-4 font-medium">Type</th>
                <th className="py-3 px-4 font-medium">Assigned Plan</th>
                <th className="py-3 px-4 font-medium">Owner</th>
                <th className="py-3 px-4 font-medium text-right">Quota</th>
                <th className="py-3 px-4 font-medium">Status</th>
                <th className="py-3 px-4 font-medium text-right">Governance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {tenants.map((t) => (
                <tr key={t.id}>
                  <td className="py-3 px-4">
                    <p className="font-medium text-slate-900 dark:text-white">{t.name}</p>
                    <p className="text-xs font-mono text-slate-500">{t.slug}</p>
                  </td>
                  <td className="py-3 px-4 text-xs capitalize text-slate-600 dark:text-slate-400">
                    {t.type}
                  </td>
                  <td className="py-3 px-4 text-xs">
                    <select
                      aria-label={`Plan for ${t.name}`}
                      value={t.planCode || 'free'}
                      onChange={(e) => void assignTenantPlan(t.id, e.target.value)}
                      className="px-2 py-1 text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white capitalize"
                    >
                      <option value="free">Free</option>
                      <option value="personal">Personal</option>
                      <option value="business">Business</option>
                      <option value="enterprise">Enterprise</option>
                    </select>
                  </td>
                  <td className="py-3 px-4 text-xs text-slate-600 dark:text-slate-400">
                    {t.ownerEmail}
                  </td>
                  <td className="py-3 px-4 text-right text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    {formatBytes(t.storageQuotaBytes)}
                  </td>
                  <td className="py-3 px-4 text-xs">
                    <span
                      className={
                        t.status === 'active'
                          ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                          : 'text-red-600 dark:text-red-400 font-medium'
                      }
                    >
                      {t.status === 'active' ? 'Active' : 'Suspended'}
                    </span>
                  </td>
                  <td className="py-3 px-4 text-right">
                    <button
                      type="button"
                      onClick={() => void toggleTenantStatus(t)}
                      className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline whitespace-nowrap"
                    >
                      {t.status === 'active' ? 'Suspend' : 'Activate'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'users' && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-3 px-4 font-medium">User</th>
                <th className="py-3 px-4 font-medium">Platform Role</th>
                <th className="py-3 px-4 font-medium">Status</th>
                <th className="py-3 px-4 font-medium text-right">Last Login</th>
                <th className="py-3 px-4 font-medium text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {users.map((u) => (
                <tr key={u.id}>
                  <td className="py-3 px-4">
                    <p className="font-medium text-slate-900 dark:text-white">{u.fullName}</p>
                    <p className="text-xs text-slate-500">{u.email}</p>
                  </td>
                  <td className="py-3 px-4 text-xs text-slate-600 dark:text-slate-400">
                    {u.platformRole || 'Standard User'}
                  </td>
                  <td className="py-3 px-4 text-xs capitalize">
                    <span
                      className={
                        u.status === 'active'
                          ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                          : 'text-red-600 dark:text-red-400 font-medium'
                      }
                    >
                      {u.status}
                    </span>
                  </td>
                  <td className="py-3 px-4 text-right text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {formatDateTime(u.lastLoginAt)}
                  </td>
                  <td className="py-3 px-4 text-right">
                    {!u.isSuperAdmin ? (
                      <button
                        type="button"
                        onClick={() => void toggleUserStatus(u)}
                        className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline whitespace-nowrap"
                      >
                        {u.status === 'active' ? 'Suspend' : 'Activate'}
                      </button>
                    ) : (
                      <span className="text-xs text-slate-400">Protected</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'analytics' && overview && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Workspaces by Subscription Tier */}
            <div className="lg:col-span-6 p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  Workspaces by Subscription Plan
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Active tenant distribution across SaaS tiers
                </p>
              </div>
              <div className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={['free', 'personal', 'business', 'enterprise'].map((tier) => ({
                      tier: tier.charAt(0).toUpperCase() + tier.slice(1),
                      workspaces: tenants.filter((t) => (t.planCode || 'free') === tier).length,
                    }))}
                    margin={{ top: 8, right: 8, left: -16, bottom: 0 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} />
                    <XAxis dataKey="tier" tick={{ fontSize: 11, fill: '#64748b' }} axisLine={false} tickLine={false} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#64748b' }} axisLine={false} tickLine={false} />
                    <Tooltip
                      contentStyle={{ borderRadius: '8px', border: '1px solid #cbd5e1', fontSize: '12px' }}
                    />
                    <Bar dataKey="workspaces" name="Workspaces" radius={[6, 6, 0, 0]} maxBarSize={44}>
                      {['#64748b', '#0284c7', '#1d4ed8', '#059669'].map((color, idx) => (
                        <Cell key={idx} fill={color} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            {/* Platform Capacity & Health Summary */}
            <div className="lg:col-span-6 p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  Platform Storage &amp; Governance Summary
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Real-time telemetry across all isolated tenants
                </p>
              </div>
              <dl className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {[
                  ['Total Indexed Files', overview.stats.totalFiles.toLocaleString()],
                  ['Total Stored Payload', formatBytes(overview.stats.totalStorageBytes)],
                  ['Active Subscriptions', overview.stats.activeSubscriptions.toLocaleString()],
                  ['Connected Telegram Accounts', overview.stats.telegramConnections.toLocaleString()],
                  ['Failed Transfer Jobs', overview.stats.failedJobs.toLocaleString()],
                  ['MTProto Storage Engine', overview.telegramEngineConfigured ? 'Configured' : 'Staging Mode'],
                ].map(([label, val]) => (
                  <div key={label} className="py-2.5 flex items-center justify-between gap-2">
                    <dt className="text-slate-500 dark:text-slate-400">{label}</dt>
                    <dd className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                      {val}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>

          {/* Platform-Wide Security Audit Logs */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Platform-Wide Audit Logs ({overview.recentAudit.length})
              </h2>
            </div>
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                  <th className="py-3 px-4 font-medium">Event</th>
                  <th className="py-3 px-4 font-medium">Resource</th>
                  <th className="py-3 px-4 font-medium">Actor</th>
                  <th className="py-3 px-4 font-medium text-right">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {overview.recentAudit.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-8 text-center text-slate-500">
                      No platform audit events recorded yet.
                    </td>
                  </tr>
                ) : (
                  overview.recentAudit.map((ev) => (
                    <tr key={ev.id}>
                      <td className="py-3 px-4 font-medium text-slate-900 dark:text-white">
                        {formatRelativeAction(ev.action)}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-500">{ev.resourceType}</td>
                      <td className="py-3 px-4 text-slate-600 dark:text-slate-400">
                        {ev.actorEmail || 'System'}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                        {formatDateTime(ev.createdAt)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'plans' && overview?.planTemplates && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {Object.entries(overview.planTemplates).map(([code, tpl]) => (
            <div
              key={code}
              className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3"
            >
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                  {tpl.name}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">{tpl.audience}</p>
              </div>
              <dl className="space-y-1.5 text-xs pt-2 border-t border-slate-100 dark:border-slate-800">
                <div className="flex justify-between">
                  <dt className="text-slate-500">Storage Quota</dt>
                  <dd className="font-mono tabular-nums text-slate-900 dark:text-white">
                    {formatBytes(tpl.storageQuotaBytes)}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-slate-500">Max File Size</dt>
                  <dd className="font-mono tabular-nums text-slate-900 dark:text-white">
                    {formatBytes(tpl.maxFileSizeBytes)}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-slate-500">Max Users</dt>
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
                  <dt className="text-slate-500">Retention</dt>
                  <dd className="font-mono tabular-nums text-slate-900 dark:text-white">
                    {tpl.retentionDays}d
                  </dd>
                </div>
              </dl>
            </div>
          ))}
        </div>
      )}

      {tab === 'backups' && (
        <div className="space-y-4">
          <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Database className="w-4 h-4 text-blue-700 dark:text-blue-400" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  Disaster Recovery Snapshots
                </h2>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Record verified SHA-256 metadata, encrypted Telegram session, and configuration checkpoints.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busyBackup}
                onClick={() => void triggerBackup('metadata_postgres')}
                className="px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white disabled:opacity-60"
              >
                Snapshot PostgreSQL
              </button>
              <button
                type="button"
                disabled={busyBackup}
                onClick={() => void triggerBackup('encrypted_sessions')}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60"
              >
                Snapshot Encrypted Sessions
              </button>
              <button
                type="button"
                disabled={busyBackup}
                onClick={() => void triggerBackup('config_snapshot')}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60"
              >
                Config Checkpoint
              </button>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
            {backups.length === 0 ? (
              <p className="p-8 text-center text-xs text-slate-500">
                No backup snapshots recorded yet. Run a snapshot above to generate a verified manifest.
              </p>
            ) : (
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                    <th className="py-3 px-4 font-medium">Type &amp; Artifact</th>
                    <th className="py-3 px-4 font-medium">SHA-256 Checksum</th>
                    <th className="py-3 px-4 font-medium">Notes</th>
                    <th className="py-3 px-4 font-medium text-right">Created</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {backups.map((b) => (
                    <tr key={b.id}>
                      <td className="py-3 px-4">
                        <p className="font-medium text-slate-900 dark:text-white inline-flex items-center gap-1.5">
                          <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span>{b.backupType}</span>
                        </p>
                        <p className="font-mono text-[11px] text-slate-500">{b.artifactPath}</p>
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                        {b.checksum ? `${b.checksum.slice(0, 16)}…` : '—'}
                      </td>
                      <td className="py-3 px-4 text-slate-600 dark:text-slate-400">{b.notes}</td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                        {formatDateTime(b.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
