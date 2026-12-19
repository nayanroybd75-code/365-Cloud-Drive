import { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  FolderOpen,
  Images,
  LogOut,
  Menu,
  Moon,
  Music,
  Send,
  Settings,
  Sun,
} from 'lucide-react';
import {
  firebaseAuth,
  resolveGoogleRedirectResult,
  signOutFirebase,
} from './lib/firebase.ts';
import {
  apiRequest,
  ApiError,
  clearAuthTokens,
  setFirebaseAuthMode,
  setPasswordSessionToken,
} from './client/lib/api.ts';
import {
  getApiBaseUrl,
  getNativeRefreshToken,
  isNativeShell,
  resolveApiUrl,
  setNativeRefreshToken,
} from './client/lib/platform.ts';
import { AdminView } from './client/components/AdminView.tsx';
import { AuthView } from './client/components/AuthView.tsx';
import { DashboardView } from './client/components/DashboardView.tsx';
import { OfflineIndicator, PWAInstallButton } from './client/components/PWAInstallButton.tsx';
import { PublicShareView } from './client/components/PublicShareView.tsx';
import { Sidebar } from './client/components/Sidebar.tsx';
import { WorkspaceSections } from './client/components/WorkspaceSections.tsx';
import type {
  DashboardData,
  NavSection,
  UserProfile,
  WorkspaceSummary,
} from './client/types/index.ts';

const SECTION_LABELS: Record<NavSection, string> = {
  dashboard: 'Dashboard',
  'my-files': 'My Files',
  gallery: 'Gallery',
  music: 'Music',
  'private-vault': 'Private Vault',
  'backup-sync': 'Backup & Sync',
  'shared-with-me': 'Shared with Me',
  'shared-by-me': 'Shared by Me',
  recent: 'Recent Files',
  starred: 'Starred',
  trash: 'Trash',
  'telegram-storage': 'Telegram Storage',
  'native-apps': 'PC Drive & Apps',
  devices: 'Devices',
  team: 'Team & Members',
  activity: 'Activity Logs',
  billing: 'Subscription & Billing',
  settings: 'Settings',
  help: 'Help & Support',
  'super-admin': 'Super Admin',
};

const MOBILE_TABS: {
  id: NavSection;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: 'telegram-storage', label: 'Telegram', icon: Send },
  { id: 'my-files', label: 'Files', icon: FolderOpen },
  { id: 'music', label: 'Music', icon: Music },
  { id: 'gallery', label: 'Gallery', icon: Images },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export default function App() {
  const publicShareToken =
    typeof window !== 'undefined' && window.location.pathname.startsWith('/share/')
      ? decodeURIComponent(window.location.pathname.slice('/share/'.length).split('/')[0] || '')
      : '';

  const [booting, setBooting] = useState(!publicShareToken);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<NavSection>('telegram-storage');
  const [dashboardData, setDashboardData] = useState<DashboardData | null>(null);
  const [dashboardRange, setDashboardRange] = useState<'7d' | '30d' | '12m'>('7d');
  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem('cd365_theme') === 'dark';
  });

  useEffect(() => {
    const root = document.documentElement;
    if (isDark) {
      root.classList.add('dark');
      window.localStorage.setItem('cd365_theme', 'dark');
    } else {
      root.classList.remove('dark');
      window.localStorage.setItem('cd365_theme', 'light');
    }
  }, [isDark]);

  // Restore session on mount: resolve mobile Google redirect, check Firebase Auth, then refresh session
  useEffect(() => {
    if (publicShareToken) return;
    let active = true;

    void resolveGoogleRedirectResult().catch(() => {
      // No pending redirect sign-in
    });

    const unsubscribe = onAuthStateChanged(firebaseAuth, async (fbUser) => {
      if (!active) return;

      if (fbUser && (!isNativeShell() || getApiBaseUrl())) {
        try {
          setFirebaseAuthMode();
          const syncSession = () =>
            apiRequest<{
              user: UserProfile;
              workspaces: WorkspaceSummary[];
              defaultTenantId: string;
            }>('/api/v1/auth/firebase-sync', { method: 'POST' });

          let res;
          try {
            res = await syncSession();
          } catch (firstErr) {
            const status = firstErr instanceof ApiError ? firstErr.status : -1;
            if (status === 503 || status === 0) {
              await new Promise((resolve) => window.setTimeout(resolve, 1200));
              res = await syncSession();
            } else {
              throw firstErr;
            }
          }
          if (!active) return;
          setUser(res.user);
          setWorkspaces(res.workspaces);
          setActiveWorkspaceId((prev) => prev ?? res.defaultTenantId ?? res.workspaces[0]?.id ?? null);
        } catch (err) {
          console.error('Firebase session restore failed:', err);
        } finally {
          if (active) setBooting(false);
        }
        return;
      }

      const nativeShell = isNativeShell();
      const nativeRt = getNativeRefreshToken();
      if (nativeShell && (!getApiBaseUrl() || !nativeRt)) {
        if (active) setBooting(false);
        return;
      }

      try {
        const res = await fetch(
          resolveApiUrl('/api/v1/auth/refresh'),
          nativeShell
            ? {
                method: 'POST',
                credentials: 'omit',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ refreshToken: nativeRt }),
              }
            : {
                method: 'POST',
                credentials: 'include',
              },
        );
        if (res.ok && active) {
          const data = (await res.json()) as {
            accessToken: string;
            refreshToken?: string;
            user: UserProfile;
            workspaces: WorkspaceSummary[];
          };
          setPasswordSessionToken(data.accessToken, data.refreshToken);
          setUser(data.user);
          setWorkspaces(data.workspaces);
          setActiveWorkspaceId((prev) => prev ?? data.workspaces[0]?.id ?? null);
        } else if (nativeShell) {
          setNativeRefreshToken(null);
        }
      } catch {
        // No active session
      } finally {
        if (active) setBooting(false);
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [publicShareToken]);

  const fetchDashboard = useCallback(
    async (tenantId: string, range: '7d' | '30d' | '12m' = dashboardRange) => {
      setDashboardLoading(true);
      setDashboardError(null);
      try {
        const res = await apiRequest<DashboardData>(
          `/api/v1/tenants/${tenantId}/dashboard?range=${range}`,
        );
        setDashboardData(res);
      } catch (err) {
        setDashboardError(err instanceof ApiError ? err.message : 'Failed to load dashboard.');
      } finally {
        setDashboardLoading(false);
      }
    },
    [dashboardRange],
  );

  useEffect(() => {
    if (user && activeWorkspaceId) {
      void fetchDashboard(activeWorkspaceId, dashboardRange);
    }
  }, [user, activeWorkspaceId, dashboardRange, fetchDashboard]);

  const reloadUserProfile = useCallback(
    async (selectTenantId?: string) => {
      const res = await apiRequest<{
        user: UserProfile;
        workspaces: WorkspaceSummary[];
      }>('/api/v1/auth/me');
      setUser(res.user);
      setWorkspaces(res.workspaces);
      const targetId = selectTenantId ?? activeWorkspaceId ?? res.workspaces[0]?.id ?? null;
      setActiveWorkspaceId(targetId);
      if (targetId) {
        await fetchDashboard(targetId);
      }
    },
    [activeWorkspaceId, fetchDashboard],
  );

  const handleSignOut = async () => {
    try {
      await apiRequest('/api/v1/auth/logout', { method: 'POST' });
    } catch {
      // Proceed with local sign-out even if session already expired
    }
    try {
      await signOutFirebase();
    } catch {
      // Ignore if not signed in via Firebase
    }
    clearAuthTokens();
    setUser(null);
    setWorkspaces([]);
    setActiveWorkspaceId(null);
    setDashboardData(null);
    setActiveSection('telegram-storage');
  };

  if (publicShareToken) {
    return <PublicShareView token={publicShareToken} />;
  }

  if (booting) {
    return (
      <div className="min-h-dvh glass-canvas flex items-center justify-center">
        <div className="glass-panel rounded-2xl px-6 py-4 text-sm text-slate-600 dark:text-slate-300">
          Loading 365 Cloud Drive...
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <>
        <AuthView
          isDark={isDark}
          onToggleTheme={() => setIsDark((prev) => !prev)}
          onAuthenticated={({ user: authedUser, workspaces: wsList, defaultTenantId }) => {
            setUser(authedUser);
            setWorkspaces(wsList);
            setActiveWorkspaceId(defaultTenantId ?? wsList[0]?.id ?? null);
            setActiveSection('telegram-storage');
          }}
        />
        <OfflineIndicator />
      </>
    );
  }

  const activeWorkspace =
    workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0] ?? null;

  return (
    <div className="min-h-dvh glass-canvas text-slate-900 dark:text-slate-100 flex">
      <Sidebar
        user={user}
        workspaces={workspaces}
        activeWorkspace={activeWorkspace}
        activeSection={activeSection}
        storageUsedBytes={dashboardData?.metrics.totalStorageUsedBytes ?? 0}
        storageQuotaBytes={
          dashboardData?.metrics.storageQuotaBytes ??
          activeWorkspace?.storageQuotaBytes ??
          5368709120
        }
        telegramConnectedCount={dashboardData?.metrics.connectedTelegramAccounts ?? 0}
        activeStorageProvider={dashboardData?.storageSummary?.activeProvider ?? 'local_staging'}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        onSelectSection={setActiveSection}
        onSelectWorkspace={(wsId) => {
          setActiveWorkspaceId(wsId);
          if (activeSection === 'super-admin') {
            setActiveSection('dashboard');
          }
        }}
        onOpenCreateCompany={() => undefined}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        {/* Compact Frosted Glass Top Bar */}
        <header className="h-14 sm:h-16 pt-safe px-4 sm:px-6 lg:px-8 border-b border-slate-200/80 dark:border-white/10 glass-bar flex items-center justify-between gap-3 sticky top-0 z-30 shadow-xs">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation"
              className="lg:hidden min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white/60 dark:hover:bg-white/10"
            >
              <Menu className="w-5 h-5" />
            </button>

            <span className="text-sm sm:text-base font-semibold text-slate-900 dark:text-white truncate">
              {SECTION_LABELS[activeSection]}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <PWAInstallButton compact />

            <span className="hidden md:inline text-xs text-slate-600 dark:text-slate-300 truncate max-w-[160px]">
              {user.fullName}
            </span>

            <button
              type="button"
              onClick={() => setIsDark((prev) => !prev)}
              aria-label="Toggle theme"
              className="min-w-[40px] min-h-[40px] rounded-xl border border-slate-200/80 dark:border-white/15 bg-white/80 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 transition-colors flex items-center justify-center"
            >
              {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>

            <button
              type="button"
              onClick={handleSignOut}
              aria-label="Sign Out"
              className="min-h-[40px] px-3 py-2 text-xs font-medium rounded-xl border border-slate-200/80 dark:border-white/15 bg-white/80 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Sign Out</span>
            </button>
          </div>
        </header>

        {/* Main Workspace Viewport (with bottom padding for iPhone/Android tab bar) */}
        <main className="flex-1 p-4 sm:p-6 lg:p-8 pb-24 lg:pb-10 max-w-[1360px] w-full mx-auto min-w-0">
          {activeSection === 'super-admin' && user.isSuperAdmin ? (
            <AdminView />
          ) : activeSection === 'dashboard' ? (
            <DashboardView
              data={dashboardData}
              loading={dashboardLoading}
              error={dashboardError}
              range={dashboardRange}
              onChangeRange={(nextRange) => setDashboardRange(nextRange)}
              onNavigate={setActiveSection}
              onRefresh={() => {
                if (activeWorkspaceId) void fetchDashboard(activeWorkspaceId, dashboardRange);
              }}
            />
          ) : activeWorkspace ? (
            <WorkspaceSections
              section={activeSection as Exclude<NavSection, 'dashboard' | 'super-admin'>}
              user={user}
              workspace={activeWorkspace}
              telegramConfigured={dashboardData?.telegramEngineConfigured ?? false}
              activeStorageProvider={dashboardData?.storageSummary?.activeProvider ?? 'local_staging'}
              defaultDestinationTitle={dashboardData?.storageSummary?.defaultDestinationTitle ?? null}
              isDark={isDark}
              onToggleTheme={() => setIsDark((prev) => !prev)}
              onNavigate={setActiveSection}
              onWorkspaceUpdated={() => reloadUserProfile()}
              onForceSignedOut={handleSignOut}
            />
          ) : null}
        </main>
      </div>

      {/* Mobile / iPhone Frosted Glass Bottom Tab Bar */}
      <nav
        aria-label="Mobile navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 glass-bar border-t border-white/60 dark:border-white/10 pb-safe"
      >
        <div className="grid grid-cols-5 items-center h-15 px-1">
          {MOBILE_TABS.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeSection === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveSection(tab.id)}
                className={`min-h-[48px] flex flex-col items-center justify-center gap-0.5 rounded-xl transition-colors ${
                  isActive
                    ? 'text-blue-600 dark:text-blue-400 font-semibold'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <Icon className="w-5 h-5" />
                <span className="text-[10px] leading-tight whitespace-nowrap">{tab.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      <OfflineIndicator />
    </div>
  );
}
