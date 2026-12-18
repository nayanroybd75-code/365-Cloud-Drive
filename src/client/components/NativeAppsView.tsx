import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Laptop,
  RefreshCw,
  Send,
  Server,
  ShieldCheck,
  Smartphone,
  Terminal,
} from 'lucide-react';
import { apiRequest, ApiError, formatDateTime } from '../lib/api.ts';
import { detectClientPlatform } from '../lib/platform.ts';
import type { DeviceRecord, NavSection, WorkspaceSummary } from '../types/index.ts';

interface ClientManifestResponse {
  productName: string;
  apiVersion: string;
  apiBaseUrl: string;
  storageMode: string;
  telegram: {
    engineConfigured: boolean;
    protocol: string;
    authFlow: string[];
    destinations: string[];
  };
  clients: {
    windows: {
      framework: string;
      packageFormats: string[];
      deviceType: string;
      buildScript: string;
      ciWorkflow: string;
    };
    android: {
      framework: string;
      packageFormats: string[];
      deviceType: string;
      buildScript: string;
      ciWorkflow: string;
    };
  };
}

interface NativeAppsViewProps {
  workspace: WorkspaceSummary;
  activeStorageProvider: 'telegram' | 'local_staging';
  defaultDestinationTitle: string | null;
  onNavigate: (section: NavSection) => void;
}

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export const NativeAppsView: React.FC<NativeAppsViewProps> = ({
  workspace,
  activeStorageProvider,
  defaultDestinationTitle,
  onNavigate,
}) => {
  const [manifest, setManifest] = useState<ClientManifestResponse | null>(null);
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [serverUrl, setServerUrl] = useState(() =>
    typeof window !== 'undefined' ? window.location.origin : '',
  );
  const [loading, setLoading] = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const currentPlatform = detectClientPlatform();

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [manifestRes, devicesRes] = await Promise.all([
        apiRequest<ClientManifestResponse>('/api/v1/clients/manifest', { skipAuth: true }),
        apiRequest<{ devices: DeviceRecord[] }>('/api/v1/devices'),
      ]);
      setManifest(manifestRes);
      setDevices(devicesRes.devices);
      if (manifestRes.apiBaseUrl) {
        setServerUrl(manifestRes.apiBaseUrl);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load client manifest.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData, workspace.id]);

  const cleanServerUrl = (serverUrl.trim() || manifest?.apiBaseUrl || 'https://your-server.com').replace(
    /\/+$/,
    '',
  );

  const windowsCmd = `.\\platforms\\desktop\\build-windows.ps1 -ApiUrl "${cleanServerUrl}"`;
  const androidWinCmd = `.\\platforms\\mobile\\build-android-apk.ps1 -ApiUrl "${cleanServerUrl}"`;
  const androidUnixCmd = `./platforms/mobile/build-android-apk.sh "${cleanServerUrl}"`;

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      setError('Clipboard access unavailable. Please copy the command manually.');
    }
  };

  const handleVerifyServer = async () => {
    setVerifying(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch(`${cleanServerUrl}/api/v1/clients/manifest`);
      if (!res.ok) {
        throw new Error(`Server returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as ClientManifestResponse;
      setManifest(data);
      setFeedback(
        `Verified ${data.productName} API v1 at ${cleanServerUrl} · Telegram MTProto: ${
          data.telegram.engineConfigured ? 'Configured & Ready' : 'Needs API credentials'
        }`,
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? `Could not verify ${cleanServerUrl}: ${err.message}`
          : 'Could not reach target API server.',
      );
    } finally {
      setVerifying(false);
    }
  };

  const nativeDevices = devices.filter(
    (d) => d.deviceType === 'windows' || d.deviceType === 'android' || d.deviceType === 'ios',
  );

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Windows Software &amp; Android APK
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
            Run 365 Cloud Drive natively on Windows PCs (.exe / .msi) and Android phones (.apk) backed by your connected Telegram account
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onNavigate('telegram-storage')}
            className="px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Send className="w-3.5 h-3.5" />
            <span>Configure Telegram</span>
          </button>
          <button
            type="button"
            onClick={() => void loadData()}
            className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
        </div>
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

      {/* Telegram Storage & Runtime Readiness Strip */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1.5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Telegram MTProto Engine
          </p>
          <p
            className={`text-base font-semibold ${
              manifest?.telegram.engineConfigured
                ? 'text-emerald-700 dark:text-emerald-400'
                : 'text-amber-700 dark:text-amber-400'
            }`}
          >
            {loading
              ? 'Checking...'
              : manifest?.telegram.engineConfigured
                ? 'Configured & Ready'
                : 'Set TELEGRAM_API_ID & HASH'}
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {manifest?.telegram.protocol || 'MTProto v2 (GramJS)'} · Phone + OTP + 2FA
          </p>
        </div>

        <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1.5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Active Storage Transport
          </p>
          <p className="text-base font-semibold text-slate-900 dark:text-white">
            {activeStorageProvider === 'telegram' ? 'Telegram Cloud Storage' : 'Local Staging Mode'}
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
            {activeStorageProvider === 'telegram'
              ? `Destination: ${defaultDestinationTitle || 'Saved Messages'}`
              : 'Connect a Telegram account to route all Windows & Android uploads to Telegram'}
          </p>
        </div>

        <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1.5">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Current Client Runtime
          </p>
          <p className="text-base font-semibold capitalize text-slate-900 dark:text-white">
            {currentPlatform === 'windows'
              ? 'Windows Desktop App'
              : currentPlatform === 'android'
                ? 'Android APK App'
                : 'Control Console (Web)'}
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {nativeDevices.length} native Windows/Android {nativeDevices.length === 1 ? 'device' : 'devices'} linked
          </p>
        </div>
      </section>

      {/* Server API Endpoint Selector for Building Native Clients */}
      <section className="p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-blue-700 dark:text-blue-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Target Cloud Server URL (Embedded into Windows .exe &amp; Android .apk)
            </h2>
          </div>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            CORS enabled for Tauri 2 &amp; Capacitor 6
          </span>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
          <input
            type="url"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            placeholder="https://your-365-cloud-server.com"
            className="flex-1 min-w-0 px-3.5 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
          />
          <button
            type="button"
            disabled={verifying}
            onClick={() => void handleVerifyServer()}
            className="px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-700 hover:bg-slate-800 dark:hover:bg-blue-800 text-white whitespace-nowrap disabled:opacity-60"
          >
            {verifying ? 'Verifying...' : 'Verify Endpoint'}
          </button>
          <button
            type="button"
            onClick={() => void handleCopy('serverUrl', cleanServerUrl)}
            className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
          >
            {copiedKey === 'serverUrl' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copiedKey === 'serverUrl' ? 'Copied' : 'Copy URL'}</span>
          </button>
        </div>
      </section>

      {/* 2-Column Native Build Cards: Windows Software & Android APK */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Windows Desktop Software */}
        <div className="p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col justify-between gap-5">
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-400 flex items-center justify-center shrink-0">
                  <Laptop className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                    Windows Desktop Software
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Tauri 2 (WebView2) · NSIS .exe &amp; .msi Installers
                  </p>
                </div>
              </div>
            </div>

            <ul className="space-y-2 text-xs text-slate-600 dark:text-slate-400">
              <li>• Connects directly to your Telegram storage via Phone + OTP + 2FA</li>
              <li>• Full Cloud File Manager, AES-256-GCM Private Vault &amp; Gallery player</li>
              <li>• Automatic Windows folder Backup &amp; Sync with conflict resolution</li>
              <li>• Registers automatically as a Windows device with session revocation</li>
            </ul>

            <div className="space-y-1.5">
              <p className="text-xs font-medium text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                <Terminal className="w-3.5 h-3.5 text-slate-400" />
                <span>Windows PowerShell Build Command</span>
              </p>
              <pre className="p-3 rounded-lg bg-slate-950 text-slate-100 text-[11px] font-mono overflow-x-auto">
                {windowsCmd}
              </pre>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
            <button
              type="button"
              onClick={() => void handleCopy('winCmd', windowsCmd)}
              className="px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              {copiedKey === 'winCmd' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedKey === 'winCmd' ? 'Command Copied' : 'Copy Windows Build Command'}</span>
            </button>
            <button
              type="button"
              onClick={() =>
                downloadTextFile(
                  '365-cloud-drive-windows.env',
                  `# Place in repository root before building Windows .exe/.msi\nVITE_API_BASE_URL="${cleanServerUrl}"\n`,
                )
              }
              className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download .env Config</span>
            </button>
          </div>
        </div>

        {/* Android APK App */}
        <div className="p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col justify-between gap-5">
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 flex items-center justify-center shrink-0">
                  <Smartphone className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                    Android Mobile App (.apk)
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Capacitor 6 · Native Android Gradle APK
                  </p>
                </div>
              </div>
            </div>

            <ul className="space-y-2 text-xs text-slate-600 dark:text-slate-400">
              <li>• Date-grouped Photo &amp; Video Gallery with HTTP 206 video streaming</li>
              <li>• Automatic Android Camera Roll &amp; Documents backup to Telegram</li>
              <li>• Password-locked AES-256-GCM Private Vault for sensitive media</li>
              <li>• Zero Telegram session secrets stored on phone (server-encrypted)</li>
            </ul>

            <div className="space-y-1.5">
              <p className="text-xs font-medium text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                <Terminal className="w-3.5 h-3.5 text-slate-400" />
                <span>Android APK Build Command (Windows / Linux)</span>
              </p>
              <pre className="p-3 rounded-lg bg-slate-950 text-slate-100 text-[11px] font-mono overflow-x-auto">
                {`${androidWinCmd}\n# Or on Linux / macOS:\n${androidUnixCmd}`}
              </pre>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
            <button
              type="button"
              onClick={() => void handleCopy('apkCmd', androidWinCmd)}
              className="px-3.5 py-2 text-xs font-medium rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              {copiedKey === 'apkCmd' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedKey === 'apkCmd' ? 'Command Copied' : 'Copy Android APK Command'}</span>
            </button>
            <button
              type="button"
              onClick={() =>
                downloadTextFile(
                  '365-cloud-drive-android.env',
                  `# Place in repository root before building Android APK\nVITE_API_BASE_URL="${cleanServerUrl}"\n`,
                )
              }
              className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download .env Config</span>
            </button>
          </div>
        </div>
      </section>

      {/* Automated Cloud Build (GitHub Actions) */}
      <section className="p-6 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-blue-700 dark:text-blue-400" />
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
            Cloud Auto-Builder (No Rust or Android Studio Needed Locally)
          </h2>
        </div>
        <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
          A ready-to-run GitHub Actions workflow is included at{' '}
          <code className="font-mono text-slate-800 dark:text-slate-200">
            .github/workflows/build-native-apps.yml
          </code>
          . Sync this project to GitHub, open the <strong>Actions</strong> tab, run{' '}
          <strong>Build Windows Software (EXE/MSI) &amp; Android APK</strong> with your Server URL (
          <code className="font-mono">{cleanServerUrl}</code>), and download both the compiled Windows{' '}
          <code className="font-mono">.exe</code> installer and Android{' '}
          <code className="font-mono">.apk</code> directly from the build artifacts.
        </p>
      </section>

      {/* Registered Native Devices */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
            Connected Windows &amp; Android Devices ({nativeDevices.length})
          </h2>
          <button
            type="button"
            onClick={() => onNavigate('devices')}
            className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline whitespace-nowrap"
          >
            Manage All Devices
          </button>
        </div>

        {nativeDevices.length === 0 ? (
          <p className="p-6 text-xs text-slate-500 dark:text-slate-400">
            No Windows Desktop or Android APK devices have signed in yet. Once you install the Windows .exe or Android .apk and sign in, they appear here automatically for session tracking and Backup &amp; Sync.
          </p>
        ) : (
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                <th className="py-3 px-5 font-medium">Device</th>
                <th className="py-3 px-5 font-medium">Platform</th>
                <th className="py-3 px-5 font-medium">Status</th>
                <th className="py-3 px-5 font-medium text-right">Last Active</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {nativeDevices.map((d) => (
                <tr key={d.id}>
                  <td className="py-3 px-5 font-medium text-slate-900 dark:text-white">
                    {d.deviceName}
                  </td>
                  <td className="py-3 px-5 capitalize text-slate-600 dark:text-slate-400">
                    {d.deviceType}
                  </td>
                  <td className="py-3 px-5">
                    <span
                      className={
                        d.isRevoked
                          ? 'text-red-600 dark:text-red-400'
                          : 'text-emerald-700 dark:text-emerald-400 font-medium'
                      }
                    >
                      {d.isRevoked ? 'Revoked' : 'Active'}
                    </span>
                  </td>
                  <td className="py-3 px-5 text-right font-mono tabular-nums text-slate-500">
                    {formatDateTime(d.lastActiveAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
};
