import React, { useState } from 'react';
import { Cloud, Lock, Mail, Building2, User, ArrowRight, ShieldCheck, Layers, Server } from 'lucide-react';
import { signInWithGoogle } from '../../lib/firebase.ts';
import {
  apiRequest,
  ApiError,
  setFirebaseAuthMode,
  setPasswordSessionToken,
} from '../lib/api.ts';
import {
  detectClientPlatform,
  detectDefaultDeviceName,
  getApiBaseUrl,
  isNativeShell,
  setApiBaseUrl,
} from '../lib/platform.ts';
import type { UserProfile, WorkspaceSummary } from '../types/index.ts';

interface AuthViewProps {
  onAuthenticated: (payload: {
    user: UserProfile;
    workspaces: WorkspaceSummary[];
    defaultTenantId?: string;
  }) => void;
  isDark: boolean;
  onToggleTheme: () => void;
}

type AuthTab = 'login' | 'register' | 'reset';

export const AuthView: React.FC<AuthViewProps> = ({
  onAuthenticated,
  isDark,
  onToggleTheme,
}) => {
  const [tab, setTab] = useState<AuthTab>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [accountType, setAccountType] = useState<'personal' | 'company'>('personal');
  const [companyName, setCompanyName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [serverConfigOpen, setServerConfigOpen] = useState(() => isNativeShell());
  const [serverUrlInput, setServerUrlInput] = useState(() => getApiBaseUrl());
  const [testingServer, setTestingServer] = useState(false);
  const [serverStatus, setServerStatus] = useState<string | null>(null);

  const clientPlatform = detectClientPlatform();

  const handleSaveAndTestServer = async () => {
    setTestingServer(true);
    setError(null);
    setServerStatus(null);
    try {
      const saved = setApiBaseUrl(serverUrlInput);
      setServerUrlInput(saved);
      const manifest = await apiRequest<{
        productName: string;
        telegram: { engineConfigured: boolean; protocol: string };
      }>('/api/v1/clients/manifest', { skipAuth: true });
      setServerStatus(
        `Connected to ${manifest.productName} · Telegram Engine: ${
          manifest.telegram.engineConfigured ? 'Ready' : 'Awaiting API keys'
        }`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reach 365 Cloud Drive server.');
    } finally {
      setTestingServer(false);
    }
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);

    try {
      if (tab === 'reset') {
        const res = await apiRequest<{ message: string }>(
          '/api/v1/auth/password-reset/request',
          {
            method: 'POST',
            body: { email },
            skipAuth: true,
          },
        );
        setNotice(res.message);
        return;
      }

      if (tab === 'register') {
        const res = await apiRequest<{
          accessToken: string;
          user: UserProfile;
          workspaces: WorkspaceSummary[];
          defaultTenantId: string;
        }>('/api/v1/auth/register', {
          method: 'POST',
          skipAuth: true,
          body: {
            email,
            password,
            fullName,
            accountType,
            companyName: accountType === 'company' ? companyName : undefined,
            deviceType: detectClientPlatform(),
            deviceName: detectDefaultDeviceName(),
          },
        });
        setPasswordSessionToken(res.accessToken);
        onAuthenticated({
          user: res.user,
          workspaces: res.workspaces,
          defaultTenantId: res.defaultTenantId,
        });
        return;
      }

      const res = await apiRequest<{
        accessToken: string;
        user: UserProfile;
        workspaces: WorkspaceSummary[];
        defaultTenantId: string;
      }>('/api/v1/auth/login', {
        method: 'POST',
        skipAuth: true,
        body: {
          email,
          password,
          deviceType: detectClientPlatform(),
          deviceName: detectDefaultDeviceName(),
        },
      });
      setPasswordSessionToken(res.accessToken);
      onAuthenticated({
        user: res.user,
        workspaces: res.workspaces,
        defaultTenantId: res.defaultTenantId,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError('Unable to complete request. Please try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await signInWithGoogle();
      setFirebaseAuthMode();
      const res = await apiRequest<{
        user: UserProfile;
        workspaces: WorkspaceSummary[];
        defaultTenantId: string;
      }>('/api/v1/auth/firebase-sync', {
        method: 'POST',
      });
      onAuthenticated({
        user: res.user,
        workspaces: res.workspaces,
        defaultTenantId: res.defaultTenantId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign-in failed.';
      if (!msg.includes('popup-closed-by-user')) {
        setError(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col">
      {/* Clean 3-zone top bar */}
      <header className="h-16 px-6 lg:px-10 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-8">
        <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
          <div className="w-8 h-8 rounded-lg bg-blue-700 text-white flex items-center justify-center">
            <Cloud className="w-4 h-4" />
          </div>
          <span className="text-base font-bold tracking-tight">365 Cloud Drive</span>
        </div>

        <nav className="hidden md:flex items-center gap-6 text-sm text-slate-600 dark:text-slate-400">
          <a href="#security" className="hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0">
            Security
          </a>
          <a href="#workspaces" className="hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0">
            Workspaces
          </a>
          <a href="/api/v1/docs" target="_blank" rel="noreferrer" className="hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0">
            API Spec
          </a>
        </nav>

        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={onToggleTheme}
            className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0"
          >
            {isDark ? 'Light Mode' : 'Dark Mode'}
          </button>
        </div>
      </header>

      <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 max-w-[1360px] w-full mx-auto px-6 lg:px-10 py-10 lg:py-16 gap-12 items-center">
        {/* Left: Product Overview */}
        <section id="workspaces" className="lg:col-span-7 space-y-8">
          <div className="space-y-4 max-w-2xl">
            <p className="text-sm font-medium text-blue-700 dark:text-blue-400">
              Multi-Tenant Cloud Storage Platform
            </p>
            <h1 className="text-3xl sm:text-4xl lg:text-5xl font-bold tracking-tight leading-[1.15] text-slate-900 dark:text-white">
              Enterprise file governance backed by Telegram storage
            </h1>
            <p className="text-base text-slate-600 dark:text-slate-400 leading-relaxed max-w-xl">
              Organize personal and company files with strict PostgreSQL tenant isolation, role-based access control, device session management, and encrypted Telegram storage connections.
            </p>
          </div>

          <div id="security" className="grid grid-cols-1 sm:grid-cols-3 gap-6 pt-4 border-t border-slate-200 dark:border-slate-800">
            <div className="space-y-2">
              <div className="w-9 h-9 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-center text-slate-700 dark:text-slate-300">
                <Layers className="w-4 h-4" />
              </div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Strict Tenant Isolation
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                Separate Personal and Company workspaces with department, branch, and granular role permissions.
              </p>
            </div>

            <div className="space-y-2">
              <div className="w-9 h-9 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-center text-slate-700 dark:text-slate-300">
                <ShieldCheck className="w-4 h-4" />
              </div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Hardened Sessions
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                Argon2id credential hashing, rotating refresh tokens, Google sign-in, and revocable device controls.
              </p>
            </div>

            <div className="space-y-2">
              <div className="w-9 h-9 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-center text-slate-700 dark:text-slate-300">
                <Server className="w-4 h-4" />
              </div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Decoupled Storage Layer
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                PostgreSQL indexes metadata and audit logs while binary file transport runs through modular storage adapters.
              </p>
            </div>
          </div>
        </section>

        {/* Right: Authentication Card */}
        <section className="lg:col-span-5">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 sm:p-8 space-y-6">
            {/* Segmented Mode Control */}
            <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
              <button
                type="button"
                onClick={() => {
                  setTab('login');
                  setError(null);
                  setNotice(null);
                }}
                className={`flex-1 py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  tab === 'login'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab('register');
                  setError(null);
                  setNotice(null);
                }}
                className={`flex-1 py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  tab === 'register'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Create Account
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab('reset');
                  setError(null);
                  setNotice(null);
                }}
                className={`flex-1 py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  tab === 'reset'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Reset
              </button>
            </div>

            {error && (
              <div
                role="alert"
                className="p-3 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300"
              >
                {error}
              </div>
            )}

            {notice && (
              <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
                {notice}
              </div>
            )}

            <form onSubmit={handlePasswordSubmit} className="space-y-4">
              {tab === 'register' && (
                <>
                  <div className="space-y-1.5">
                    <label htmlFor="full-name" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Full Name
                    </label>
                    <div className="relative">
                      <User className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        id="full-name"
                        type="text"
                        required
                        minLength={2}
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        placeholder="Alex Morgan"
                        className="w-full pl-9 pr-3 py-2.5 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Initial Workspace Type
                    </span>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setAccountType('personal')}
                        className={`py-2 px-3 text-xs font-medium rounded-lg border text-left transition-colors ${
                          accountType === 'personal'
                            ? 'border-blue-600 bg-blue-50/70 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                            : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
                        }`}
                      >
                        Personal Drive
                      </button>
                      <button
                        type="button"
                        onClick={() => setAccountType('company')}
                        className={`py-2 px-3 text-xs font-medium rounded-lg border text-left transition-colors ${
                          accountType === 'company'
                            ? 'border-blue-600 bg-blue-50/70 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                            : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
                        }`}
                      >
                        Company Workspace
                      </button>
                    </div>
                  </div>

                  {accountType === 'company' && (
                    <div className="space-y-1.5">
                      <label htmlFor="company-name" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Company Name
                      </label>
                      <div className="relative">
                        <Building2 className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          id="company-name"
                          type="text"
                          required
                          minLength={2}
                          value={companyName}
                          onChange={(e) => setCompanyName(e.target.value)}
                          placeholder="Acme Logistics Ltd."
                          className="w-full pl-9 pr-3 py-2.5 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                      </div>
                    </div>
                  )}
                </>
              )}

              <div className="space-y-1.5">
                <label htmlFor="auth-email" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Work or Personal Email
                </label>
                <div className="relative">
                  <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    id="auth-email"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@company.com"
                    className="w-full pl-9 pr-3 py-2.5 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
              </div>

              {tab !== 'reset' && (
                <div className="space-y-1.5">
                  <label htmlFor="auth-password" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Password
                  </label>
                  <div className="relative">
                    <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      id="auth-password"
                      type="password"
                      required
                      minLength={tab === 'register' ? 8 : 1}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={tab === 'register' ? 'Minimum 8 characters' : 'Enter password'}
                      className="w-full pl-9 pr-3 py-2.5 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>
                </div>
              )}

              <button
                type="submit"
                disabled={busy}
                className="w-full py-2.5 px-4 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-60 rounded-lg transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
              >
                <span>
                  {busy
                    ? 'Processing...'
                    : tab === 'login'
                      ? 'Sign In'
                      : tab === 'register'
                        ? 'Create Account'
                        : 'Send Recovery Instructions'}
                </span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>

            {tab !== 'reset' && (
              <>
                <div className="relative flex items-center justify-center">
                  <div className="border-t border-slate-200 dark:border-slate-800 w-full" />
                  <span className="px-3 text-xs text-slate-500 bg-white dark:bg-slate-900 whitespace-nowrap">
                    or continue with
                  </span>
                  <div className="border-t border-slate-200 dark:border-slate-800 w-full" />
                </div>

                <button
                  type="button"
                  disabled={busy}
                  onClick={handleGoogleSignIn}
                  className="w-full py-2.5 px-4 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 transition-colors flex items-center justify-center gap-2.5 whitespace-nowrap disabled:opacity-60"
                >
                  <svg className="w-4 h-4" viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="#4285F4"
                      d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
                    />
                    <path
                      fill="#34A853"
                      d="M12.255 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96h-3.98v3.09C3.515 21.3 7.565 24 12.255 24z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M5.525 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62h-3.98a11.86 11.86 0 000 10.76l3.98-3.09z"
                    />
                    <path
                      fill="#EA4335"
                      d="M12.255 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C18.205 1.19 15.495 0 12.255 0c-4.69 0-8.74 2.7-10.71 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
                    />
                  </svg>
                  <span>Continue with Google</span>
                </button>
              </>
            )}

            {/* Native Windows / Android Server Endpoint Selector */}
            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-slate-500 dark:text-slate-400">
                  Client: <strong className="capitalize text-slate-700 dark:text-slate-300">{clientPlatform}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => setServerConfigOpen((prev) => !prev)}
                  className="font-medium text-blue-700 dark:text-blue-400 hover:underline"
                >
                  {serverConfigOpen ? 'Hide Server URL' : 'Server Connection'}
                </button>
              </div>

              {serverConfigOpen && (
                <div className="space-y-2 pt-1">
                  <div className="flex items-center gap-2">
                    <input
                      type="url"
                      value={serverUrlInput}
                      onChange={(e) => setServerUrlInput(e.target.value)}
                      placeholder="https://your-365-cloud-server.com (blank = current host)"
                      className="flex-1 min-w-0 px-3 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                    <button
                      type="button"
                      disabled={testingServer}
                      onClick={() => void handleSaveAndTestServer()}
                      className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap disabled:opacity-60"
                    >
                      {testingServer ? 'Testing...' : 'Test'}
                    </button>
                  </div>
                  {serverStatus && (
                    <p className="text-[11px] text-emerald-700 dark:text-emerald-400">{serverStatus}</p>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>
      </main>
    </div>
  );
};
