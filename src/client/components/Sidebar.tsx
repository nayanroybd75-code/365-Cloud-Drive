import React from 'react';
import {
  LayoutDashboard,
  FolderOpen,
  Clock,
  Star,
  Trash2,
  Send,
  MonitorSmartphone,
  Settings,
  Cloud,
  X,
  Images,
  Lock,
  RefreshCw,
} from 'lucide-react';
import { formatBytes } from '../lib/api.ts';
import type { NavSection, UserProfile, WorkspaceSummary } from '../types/index.ts';

interface SidebarProps {
  user: UserProfile;
  workspaces: WorkspaceSummary[];
  activeWorkspace: WorkspaceSummary | null;
  activeSection: NavSection;
  storageUsedBytes: number;
  storageQuotaBytes: number;
  telegramConnectedCount: number;
  activeStorageProvider: 'telegram' | 'local_staging';
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectSection: (section: NavSection) => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenCreateCompany: () => void;
}

const NAV_GROUPS: {
  label: string;
  items: { id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }[];
}[] = [
  {
    label: 'Cloud Drive',
    items: [
      { id: 'telegram-storage', label: 'Telegram Storage', icon: Send },
      { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
      { id: 'my-files', label: 'My Files', icon: FolderOpen },
      { id: 'gallery', label: 'Photo & Video Gallery', icon: Images },
      { id: 'private-vault', label: 'Private Vault', icon: Lock },
      { id: 'recent', label: 'Recent Files', icon: Clock },
      { id: 'starred', label: 'Starred', icon: Star },
      { id: 'trash', label: 'Trash', icon: Trash2 },
    ],
  },
  {
    label: 'Sync & Settings',
    items: [
      { id: 'backup-sync', label: 'Backup & Sync', icon: RefreshCw },
      { id: 'devices', label: 'Devices', icon: MonitorSmartphone },
      { id: 'settings', label: 'Settings', icon: Settings },
    ],
  },
];

export const Sidebar: React.FC<SidebarProps> = ({
  activeSection,
  storageUsedBytes,
  storageQuotaBytes,
  telegramConnectedCount,
  activeStorageProvider,
  mobileOpen,
  onCloseMobile,
  onSelectSection,
}) => {
  const usedPercent =
    storageQuotaBytes > 0
      ? Math.min(100, Math.round((storageUsedBytes / storageQuotaBytes) * 100))
      : 0;

  const content = (
    <div className="flex flex-col h-full bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 w-[256px]">
      {/* Brand Row */}
      <div className="h-16 px-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between shrink-0">
        <button
          type="button"
          onClick={() => {
            onSelectSection('telegram-storage');
            onCloseMobile();
          }}
          className="flex items-center gap-2.5 whitespace-nowrap shrink-0 text-left"
        >
          <div className="w-8 h-8 rounded-lg bg-blue-700 text-white flex items-center justify-center">
            <Cloud className="w-4 h-4" />
          </div>
          <span className="text-base font-bold tracking-tight text-slate-900 dark:text-white">
            365 Cloud Drive
          </span>
        </button>

        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation"
          className="lg:hidden p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Navigation Links */}
      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
        {NAV_GROUPS.map((group) => (
          <div key={group.label} className="space-y-1">
            <p className="px-3 pb-1 text-[11px] font-medium text-slate-500 dark:text-slate-400">
              {group.label}
            </p>
            {group.items.map((item) => {
              const Icon = item.icon;
              const isActive = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    onSelectSection(item.id);
                    onCloseMobile();
                  }}
                  className={`w-full px-3 py-2 rounded-lg text-sm flex items-center gap-2.5 transition-colors whitespace-nowrap ${
                    isActive
                      ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-medium'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        ))}
      </nav>

      {/* Telegram Connection & Storage Footer */}
      <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-3 shrink-0">
        <button
          type="button"
          onClick={() => {
            onSelectSection('telegram-storage');
            onCloseMobile();
          }}
          className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors flex items-center justify-between gap-2 text-left"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Send className="w-3.5 h-3.5 text-blue-700 dark:text-blue-400 shrink-0" />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                Telegram Storage
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {activeStorageProvider === 'telegram'
                  ? `${telegramConnectedCount} connected · Active`
                  : telegramConnectedCount > 0
                    ? `${telegramConnectedCount} linked · Set destination`
                    : 'Tap to connect'}
              </p>
            </div>
          </div>
          <span
            className={`text-[11px] font-medium shrink-0 ${
              activeStorageProvider === 'telegram'
                ? 'text-emerald-700 dark:text-emerald-400'
                : 'text-blue-700 dark:text-blue-400'
            }`}
          >
            {activeStorageProvider === 'telegram' ? 'Live' : 'Connect'}
          </span>
        </button>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-700 dark:text-slate-300">Used Storage</span>
            <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {formatBytes(storageUsedBytes)}
            </span>
          </div>
          <div className="w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              className="h-full bg-blue-700 dark:bg-blue-500 rounded-full transition-all"
              style={{ width: `${Math.max(usedPercent, storageUsedBytes > 0 ? 2 : 0)}%` }}
            />
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop persistent sidebar */}
      <aside className="hidden lg:block shrink-0 h-screen sticky top-0">{content}</aside>

      {/* Mobile slide-over drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/50"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-10 h-full">{content}</div>
        </div>
      )}
    </>
  );
};
