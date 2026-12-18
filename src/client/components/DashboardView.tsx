import React from 'react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Cell,
} from 'recharts';
import {
  ArrowUpRight,
  Download,
  FileArchive,
  FileText,
  Film,
  Image as ImageIcon,
  Laptop,
  Lock,
  RefreshCw,
  Send,
  UploadCloud,
} from 'lucide-react';
import { formatBytes, formatDateTime, formatRelativeAction } from '../lib/api.ts';
import type { DashboardData, NavSection } from '../types/index.ts';

interface DashboardViewProps {
  data: DashboardData | null;
  loading: boolean;
  error: string | null;
  range: '7d' | '30d' | '12m';
  onChangeRange: (range: '7d' | '30d' | '12m') => void;
  onNavigate: (section: NavSection) => void;
  onRefresh: () => void;
}

const ROLE_BAR_COLORS = ['#059669', '#1d4ed8', '#0284c7', '#7c3aed', '#d97706', '#475569'];

function escapeCsvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  data,
  loading,
  error,
  range,
  onChangeRange,
  onNavigate,
  onRefresh,
}) => {
  if (loading && !data) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((idx) => (
            <div
              key={idx}
              className="h-28 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse"
            />
          ))}
        </div>
        <div className="h-28 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-7 h-72 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
          <div className="lg:col-span-5 h-72 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-6 rounded-xl border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 flex items-center justify-between gap-4">
        <p className="text-sm text-red-700 dark:text-red-300">{error}</p>
        <button
          type="button"
          onClick={onRefresh}
          className="px-4 py-2 text-xs font-medium rounded-lg bg-red-700 text-white hover:bg-red-800 transition-colors whitespace-nowrap"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data) return null;

  const {
    metrics,
    subscription,
    storageSeries,
    telegramAccounts,
    recentFiles,
    recentActivity,
    uploadActivity,
    categoryBreakdown,
    storageByRole,
    vaultSummary,
  } = data;

  const docs = categoryBreakdown?.documents ?? { bytes: 0, count: 0 };
  const imgs = categoryBreakdown?.images ?? { bytes: 0, count: 0 };
  const vids = categoryBreakdown?.videos ?? { bytes: 0, count: 0 };
  const others = categoryBreakdown?.others ?? { bytes: 0, count: 0 };
  const vaultBytes = vaultSummary?.encryptedBytes ?? 0;
  const vaultFilesCount = vaultSummary?.encryptedFiles ?? 0;

  const totalCombinedUsed = metrics.totalStorageUsedBytes + vaultBytes;
  const quotaBytes = Math.max(metrics.storageQuotaBytes, 1);
  const quotaPercent = Math.min(100, (totalCombinedUsed / quotaBytes) * 100);

  const segmentWidth = (bytes: number) =>
    bytes > 0 ? Math.max(1.5, Math.min(100, (bytes / quotaBytes) * 100)) : 0;

  const chartData = storageSeries.map((point) => ({
    label: range === '12m' ? point.date : point.date.slice(5),
    megabytes: Number((point.uploadedBytes / (1024 * 1024)).toFixed(2)),
    filesCount: point.filesCount,
  }));

  const roleChartData = (storageByRole ?? []).map((item) => ({
    role: item.roleName,
    megabytes: Number((item.bytes / (1024 * 1024)).toFixed(2)),
    fileCount: item.fileCount,
    bytes: item.bytes,
  }));

  const handleExportCsv = () => {
    const headers = ['File Name', 'Uploader Name', 'Uploader Email', 'Storage Provider', 'Size (Bytes)', 'Date Uploaded'];
    const rows = recentFiles.map((file) => [
      escapeCsvCell(file.name),
      escapeCsvCell(file.ownerName || 'Workspace Member'),
      escapeCsvCell(file.ownerEmail || ''),
      escapeCsvCell(file.storageProvider === 'telegram' ? 'Telegram' : 'Local Staging'),
      String(file.sizeBytes),
      escapeCsvCell(file.updatedAt),
    ]);
    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${data.tenant.slug}-uploads-report.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const categoryCards = [
    {
      label: 'Documents',
      bytes: docs.bytes,
      count: docs.count,
      icon: FileText,
      iconColor: 'text-blue-700 dark:text-blue-400',
      dotColor: 'bg-blue-600',
      target: 'my-files' as NavSection,
    },
    {
      label: 'Images',
      bytes: imgs.bytes,
      count: imgs.count,
      icon: ImageIcon,
      iconColor: 'text-emerald-700 dark:text-emerald-400',
      dotColor: 'bg-emerald-500',
      target: 'gallery' as NavSection,
    },
    {
      label: 'Videos',
      bytes: vids.bytes,
      count: vids.count,
      icon: Film,
      iconColor: 'text-amber-600 dark:text-amber-400',
      dotColor: 'bg-amber-500',
      target: 'gallery' as NavSection,
    },
    {
      label: 'Others',
      bytes: others.bytes,
      count: others.count,
      icon: FileArchive,
      iconColor: 'text-slate-600 dark:text-slate-400',
      dotColor: 'bg-slate-500',
      target: 'my-files' as NavSection,
    },
  ];

  return (
    <div className="space-y-6">
      {/* Page Intro */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            {data.tenant.name}
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
            {data.tenant.type === 'company' ? 'Company Workspace' : 'Personal Workspace'}
            <span className="mx-2" aria-hidden="true">·</span>
            {data.tenant.roleName}
            <span className="mx-2" aria-hidden="true">·</span>
            Plan:{' '}
            {subscription?.planCode
              ? subscription.planCode.charAt(0).toUpperCase() + subscription.planCode.slice(1)
              : 'Free'}
            <span className="mx-2" aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {metrics.totalFiles.toLocaleString()} files · {metrics.totalFolders.toLocaleString()} folders
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onNavigate('native-apps')}
            className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Laptop className="w-3.5 h-3.5" />
            <span>Windows &amp; Android Apps</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('private-vault')}
            className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Lock className="w-3.5 h-3.5" />
            <span>Private Vault</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('telegram-storage')}
            className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Send className="w-3.5 h-3.5" />
            <span>Telegram Storage</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('my-files')}
            className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white transition-colors whitespace-nowrap"
          >
            Open My Files
          </button>
        </div>
      </div>

      {/* 4-Column Category Breakdown KPI Strip (Cloudy / MY CLOUD inspired) */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {categoryCards.map((card) => {
          const Icon = card.icon;
          const sharePct =
            metrics.totalStorageUsedBytes > 0
              ? Math.round((card.bytes / metrics.totalStorageUsedBytes) * 100)
              : 0;
          return (
            <button
              key={card.label}
              type="button"
              onClick={() => onNavigate(card.target)}
              className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-blue-400 dark:hover:border-blue-700 transition-colors text-left space-y-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Icon className={`w-4 h-4 ${card.iconColor}`} />
                  <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
                    {card.label}
                  </span>
                </div>
                <span className="text-xs font-mono tabular-nums text-slate-400 dark:text-slate-500">
                  {sharePct}%
                </span>
              </div>
              <p className="text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                {formatBytes(card.bytes)}
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                {card.count.toLocaleString()} {card.count === 1 ? 'file' : 'files'} indexed
              </p>
            </button>
          );
        })}
      </section>

      {/* Workspace Storage Segmented Distribution Bar */}
      <section className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              {data.tenant.name} Storage Capacity
            </h2>
            <span className="text-xs text-slate-400" aria-hidden="true">·</span>
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {metrics.memberCount} {metrics.memberCount === 1 ? 'member' : 'members'} · {metrics.activeDevices} active {metrics.activeDevices === 1 ? 'device' : 'devices'}
            </span>
          </div>
          <p className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
            Using <strong className="text-slate-900 dark:text-white">{formatBytes(totalCombinedUsed)}</strong> of{' '}
            {formatBytes(metrics.storageQuotaBytes)} ({quotaPercent.toFixed(1)}%)
          </p>
        </div>

        {/* Multi-segment progress track */}
        <div className="w-full h-3 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden flex gap-0.5">
          {docs.bytes > 0 && (
            <div
              className="h-full bg-blue-600 transition-all"
              style={{ width: `${segmentWidth(docs.bytes)}%` }}
              title={`Documents: ${formatBytes(docs.bytes)}`}
            />
          )}
          {imgs.bytes > 0 && (
            <div
              className="h-full bg-emerald-500 transition-all"
              style={{ width: `${segmentWidth(imgs.bytes)}%` }}
              title={`Images: ${formatBytes(imgs.bytes)}`}
            />
          )}
          {vids.bytes > 0 && (
            <div
              className="h-full bg-amber-500 transition-all"
              style={{ width: `${segmentWidth(vids.bytes)}%` }}
              title={`Videos: ${formatBytes(vids.bytes)}`}
            />
          )}
          {others.bytes > 0 && (
            <div
              className="h-full bg-slate-500 transition-all"
              style={{ width: `${segmentWidth(others.bytes)}%` }}
              title={`Others: ${formatBytes(others.bytes)}`}
            />
          )}
          {vaultBytes > 0 && (
            <div
              className="h-full bg-violet-600 transition-all"
              style={{ width: `${segmentWidth(vaultBytes)}%` }}
              title={`Private Vault (AES-256-GCM): ${formatBytes(vaultBytes)}`}
            />
          )}
        </div>

        {/* Clean Unboxed Legend + Quick Actions */}
        <div className="flex flex-wrap items-center justify-between gap-4 text-xs">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-slate-600 dark:text-slate-400">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-blue-600" />
              <span>Documents</span>
              <span className="font-mono tabular-nums text-slate-900 dark:text-white">
                {formatBytes(docs.bytes)}
              </span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-emerald-500" />
              <span>Images</span>
              <span className="font-mono tabular-nums text-slate-900 dark:text-white">
                {formatBytes(imgs.bytes)}
              </span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-amber-500" />
              <span>Videos</span>
              <span className="font-mono tabular-nums text-slate-900 dark:text-white">
                {formatBytes(vids.bytes)}
              </span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-violet-600" />
              <span>Private Vault</span>
              <span className="font-mono tabular-nums text-slate-900 dark:text-white">
                {formatBytes(vaultBytes)} ({vaultFilesCount})
              </span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-slate-300 dark:bg-slate-600" />
              <span>Available</span>
              <span className="font-mono tabular-nums text-slate-900 dark:text-white">
                {formatBytes(Math.max(0, metrics.storageQuotaBytes - totalCombinedUsed))}
              </span>
            </span>
          </div>

          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => onNavigate('backup-sync')}
              className="font-medium text-blue-700 dark:text-blue-400 hover:underline inline-flex items-center gap-1 whitespace-nowrap"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Backup &amp; Sync</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('billing')}
              className="font-medium text-slate-700 dark:text-slate-300 hover:underline whitespace-nowrap"
            >
              Upgrade Quota
            </button>
          </div>
        </div>
      </section>

      {/* Main Analytics Row: User Upload Activity + Storage by User Role */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* User Upload Activity */}
        <div className="lg:col-span-7 p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                User Upload Activity
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Ingested volume (MB) ·{' '}
                <span className="font-mono tabular-nums">{uploadActivity.length}</span> tracked jobs
              </p>
            </div>

            {/* Interactive Range Segmented Control */}
            <div className="inline-flex items-center p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
              {(
                [
                  ['12m', '12 Months'],
                  ['30d', '30 Days'],
                  ['7d', '7 Days'],
                ] as const
              ).map(([code, label]) => (
                <button
                  key={code}
                  type="button"
                  onClick={() => onChangeRange(code)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    range === code
                      ? 'bg-slate-900 dark:bg-blue-700 text-white'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="h-60 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 8, right: 8, left: -14, bottom: 0 }}>
                <defs>
                  <linearGradient id="storageGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#1d4ed8" stopOpacity={0.22} />
                    <stop offset="95%" stopColor="#1d4ed8" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} />
                <XAxis
                  dataKey="label"
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  axisLine={false}
                  tickLine={false}
                  unit=" MB"
                />
                <Tooltip
                  contentStyle={{
                    borderRadius: '8px',
                    border: '1px solid #cbd5e1',
                    fontSize: '12px',
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="megabytes"
                  name="Uploaded (MB)"
                  stroke="#1d4ed8"
                  strokeWidth={2}
                  fill="url(#storageGrad)"
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Storage Consumption by User Role */}
        <div className="lg:col-span-5 p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-5 flex flex-col justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">
              Storage Consumption by User Role
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Workspace bytes attributed across RBAC roles
            </p>
          </div>

          {roleChartData.length === 0 ? (
            <div className="h-52 flex flex-col items-center justify-center text-center border-t border-slate-100 dark:border-slate-800">
              <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                No role usage recorded yet
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-xs">
                Upload files in My Files or Photo &amp; Video Gallery to track consumption by member role.
              </p>
            </div>
          ) : (
            <div className="h-52 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={roleChartData} margin={{ top: 8, right: 8, left: -14, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} />
                  <XAxis
                    dataKey="role"
                    tick={{ fontSize: 11, fill: '#64748b' }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fontSize: 11, fill: '#64748b' }}
                    axisLine={false}
                    tickLine={false}
                    unit=" MB"
                  />
                  <Tooltip
                    formatter={(val, _name, props) => {
                      const payload = (props as { payload?: { bytes?: number; fileCount?: number } })?.payload;
                      const numericVal = typeof val === 'number' ? val : Number(val ?? 0);
                      return [
                        `${formatBytes(payload?.bytes ?? numericVal * 1024 * 1024)} (${payload?.fileCount ?? 0} files)`,
                        'Storage',
                      ];
                    }}
                    contentStyle={{
                      borderRadius: '8px',
                      border: '1px solid #cbd5e1',
                      fontSize: '12px',
                    }}
                  />
                  <Bar dataKey="megabytes" radius={[6, 6, 0, 0]} maxBarSize={44}>
                    {roleChartData.map((entry, idx) => (
                      <Cell key={entry.role} fill={ROLE_BAR_COLORS[idx % ROLE_BAR_COLORS.length]} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}

          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Max file size: {formatBytes(subscription?.maxFileSizeBytes ?? 524288000)}</span>
            <button
              type="button"
              onClick={() => onNavigate('team')}
              className="font-medium text-blue-700 dark:text-blue-400 hover:underline"
            >
              Manage Roles
            </button>
          </div>
        </div>
      </section>

      {/* Recent Uploads Table + Telegram Storage Engine Row */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Recent Uploads with Uploader Info + CSV Report */}
        <div className="lg:col-span-8 p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                Recent Uploads
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Latest files indexed in this workspace
              </p>
            </div>

            <div className="flex items-center gap-2.5">
              {recentFiles.length > 0 && (
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export CSV</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onNavigate('my-files')}
                className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline whitespace-nowrap"
              >
                View All Files
              </button>
            </div>
          </div>

          {recentFiles.length === 0 ? (
            <div className="py-10 text-center space-y-2 border-t border-slate-100 dark:border-slate-800">
              <UploadCloud className="w-6 h-6 text-slate-400 mx-auto" />
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                Your workspace has {metrics.totalFolders} folders and 0 files
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Open My Files to drag-and-drop upload files, organize nested folders, preview photos and videos, or sync to Telegram storage.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                    <th className="pb-2.5 font-medium">Name</th>
                    <th className="pb-2.5 font-medium">Uploader</th>
                    <th className="pb-2.5 font-medium">Storage</th>
                    <th className="pb-2.5 font-medium text-right">Date Uploaded</th>
                    <th className="pb-2.5 font-medium text-right">Size</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {recentFiles.map((file) => (
                    <tr key={file.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <td className="py-3 pr-3">
                        <div className="flex items-center gap-2 min-w-0">
                          <FileText className="w-4 h-4 text-slate-400 shrink-0" />
                          <span className="truncate font-medium text-slate-900 dark:text-white max-w-[200px]">
                            {file.name}
                          </span>
                        </div>
                      </td>
                      <td className="py-3 pr-3">
                        <p className="text-xs font-medium text-slate-800 dark:text-slate-200 truncate max-w-[160px]">
                          {file.ownerName || 'Workspace Member'}
                        </p>
                        {file.ownerEmail && (
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[160px]">
                            {file.ownerEmail}
                          </p>
                        )}
                      </td>
                      <td className="py-3 pr-3 text-xs whitespace-nowrap">
                        <span
                          className={
                            file.storageProvider === 'telegram'
                              ? 'text-blue-700 dark:text-blue-400 font-medium'
                              : 'text-slate-500 dark:text-slate-400'
                          }
                        >
                          {file.storageProvider === 'telegram' ? 'Telegram' : 'Staging'}
                        </span>
                      </td>
                      <td className="py-3 pr-3 text-right font-mono tabular-nums text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatDateTime(file.updatedAt)}
                      </td>
                      <td className="py-3 text-right font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {formatBytes(file.sizeBytes)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Telegram Storage Engine & Accounts */}
        <div className="lg:col-span-4 p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col justify-between gap-4">
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Send className="w-4 h-4 text-blue-700 dark:text-blue-400 shrink-0" />
                <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                  Telegram Storage
                </h2>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('telegram-storage')}
                className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline inline-flex items-center gap-1 whitespace-nowrap"
              >
                <span>Open Console</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Active Upload Transport & Provider Breakdown */}
            <div className="py-3 border-y border-slate-100 dark:border-slate-800 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400">Active Upload Engine</span>
                <span
                  className={`font-medium ${
                    data.storageSummary?.activeProvider === 'telegram'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-slate-700 dark:text-slate-300'
                  }`}
                >
                  {data.storageSummary?.activeProvider === 'telegram'
                    ? 'Telegram MTProto'
                    : 'Local Staging'}
                </span>
              </div>
              {data.storageSummary?.defaultDestinationTitle && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500 dark:text-slate-400">Destination</span>
                  <span className="font-medium text-slate-900 dark:text-white truncate max-w-[170px]">
                    {data.storageSummary.defaultDestinationTitle}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400">Stored on Telegram</span>
                <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
                  {formatBytes(data.storageSummary?.telegramBytes ?? 0)} · {data.storageSummary?.telegramFiles ?? 0} files
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400">Local Staging</span>
                <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400">
                  {formatBytes(data.storageSummary?.stagedBytes ?? 0)} · {data.storageSummary?.stagedFiles ?? 0} files
                </span>
              </div>
            </div>

            {telegramAccounts.length === 0 ? (
              <div className="py-3 text-center space-y-2.5">
                <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  No Telegram account linked yet
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  Connect your personal or company Telegram account via phone, OTP, and optional 2FA to store files in Saved Messages or private channels.
                </p>
                <button
                  type="button"
                  onClick={() => onNavigate('telegram-storage')}
                  className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white transition-colors inline-flex items-center gap-1.5"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Connect Telegram Account</span>
                </button>
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {telegramAccounts.map((acc) => (
                  <div key={acc.id} className="py-2 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 dark:text-white truncate">
                        {acc.label}
                      </p>
                      <p className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                        {acc.phoneMasked} · {acc.scope}
                      </p>
                    </div>
                    <span
                      className={`text-xs font-medium shrink-0 capitalize ${
                        acc.status === 'connected'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {acc.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>
              Quota:{' '}
              <strong className="font-mono tabular-nums text-slate-700 dark:text-slate-300">
                {metrics.totalTelegramAccounts}/{subscription?.maxTelegramAccounts ?? 1}
              </strong>{' '}
              accounts
            </span>
            <span>MTProto: {data.telegramEngineConfigured ? 'Ready' : 'Env keys needed'}</span>
          </div>
        </div>
      </section>

      {/* Recent Audit Activity Strip */}
      <section className="p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-base font-semibold text-slate-900 dark:text-white">
            Recent Workspace Activity
          </h2>
          <button
            type="button"
            onClick={() => onNavigate('activity')}
            className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline whitespace-nowrap"
          >
            View Full Audit Trail
          </button>
        </div>

        {recentActivity.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-slate-400 py-6 text-center border-t border-slate-100 dark:border-slate-800">
            No activity recorded in this workspace yet.
          </p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-x-6 divide-y md:divide-y-0 border-t border-slate-100 dark:border-slate-800 pt-3">
            {recentActivity.slice(0, 6).map((entry) => (
              <div key={entry.id} className="py-2 space-y-0.5">
                <p className="text-sm text-slate-800 dark:text-slate-200 truncate">
                  {formatRelativeAction(entry.action)}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  {entry.actorName || entry.actorEmail || 'System'}
                  <span className="mx-1.5" aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">{formatDateTime(entry.createdAt)}</span>
                </p>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
