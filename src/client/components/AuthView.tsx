import React, { useState } from 'react';
import { Cloud, Lock, Mail, User, ArrowRight, Moon, Sun } from 'lucide-react';
import { sendFirebasePasswordReset, signInWithGoogle } from '../../lib/firebase.ts';
import {
  apiRequest,
  ApiError,
  setFirebaseAuthMode,
  setPasswordSessionToken,
} from '../lib/api.ts';
import {
  detectClientPlatform,
  detectDefaultDeviceName,
} from '../lib/platform.ts';
import { PWAInstallButton } from './PWAInstallButton.tsx';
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);

    try {
      if (tab === 'reset') {
        let firebaseEmailSent = false;
        try {
          await sendFirebasePasswordReset(email.trim());
          firebaseEmailSent = true;
        } catch {
          // Account may be email/password-only in PostgreSQL; fall through to server handler
        }

        const res = await apiRequest<{ message: string }>(
          '/api/v1/auth/password-reset/request',
          {
            method: 'POST',
            body: { email: email.trim() },
            skipAuth: true,
          },
        );
        setNotice(
          firebaseEmailSent
            ? `Password reset link sent to ${email.trim()}. Check your inbox or spam folder.`
            : res.message,
        );
        return;
      }

      if (tab === 'register') {
        const res = await apiRequest<{
          accessToken: string;
          refreshToken?: string;
          user: UserProfile;
          workspaces: WorkspaceSummary[];
          defaultTenantId: string;
        }>('/api/v1/auth/register', {
          method: 'POST',
          skipAuth: true,
          body: {
            email: email.trim(),
            password,
            fullName: fullName.trim(),
            accountType: 'personal',
            deviceType: detectClientPlatform(),
            deviceName: detectDefaultDeviceName(),
          },
        });
        setPasswordSessionToken(res.accessToken, res.refreshToken);
        onAuthenticated({
          user: res.user,
          workspaces: res.workspaces,
          defaultTenantId: res.defaultTenantId,
        });
        return;
      }

      const res = await apiRequest<{
        accessToken: string;
        refreshToken?: string;
        user: UserProfile;
        workspaces: WorkspaceSummary[];
        defaultTenantId: string;
      }>('/api/v1/auth/login', {
        method: 'POST',
        skipAuth: true,
        body: {
          email: email.trim(),
          password,
          deviceType: detectClientPlatform(),
          deviceName: detectDefaultDeviceName(),
        },
      });
      setPasswordSessionToken(res.accessToken, res.refreshToken);
      onAuthenticated({
        user: res.user,
        workspaces: res.workspaces,
        defaultTenantId: res.defaultTenantId,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else if (err instanceof Error) {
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
      const result = await signInWithGoogle();
      // If signInWithRedirect was triggered on mobile Safari, wait for page redirect
      if (!result) return;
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
      if (msg.includes('unauthorized-domain')) {
        setError(
          'Google sign-in is blocked on this desktop shell origin. Use Email & Password above, or sign in via 365clouddrive.ai.studio in your browser.',
        );
      } else if (!msg.includes('popup-closed-by-user')) {
        setError(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-dvh glass-canvas text-slate-900 dark:text-slate-100 flex flex-col">
      {/* Minimal Frosted Header */}
      <header className="h-14 sm:h-16 pt-safe px-4 sm:px-6 border-b border-white/50 dark:border-white/10 glass-bar flex items-center justify-between gap-4 sticky top-0 z-20">
        <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
          <div className="w-8 h-8 rounded-xl bg-blue-600 text-white flex items-center justify-center shadow-sm">
            <Cloud className="w-4 h-4" />
          </div>
          <span className="text-base font-bold tracking-tight">365 Cloud Drive</span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <PWAInstallButton compact />
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label="Toggle theme"
            className="min-w-[40px] min-h-[40px] rounded-xl border border-white/60 dark:border-white/15 bg-white/60 dark:bg-slate-800/60 text-slate-700 dark:text-slate-200 hover:bg-white/90 dark:hover:bg-slate-800 transition-colors flex items-center justify-center"
          >
            {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* Centered Frosted Glass Auth Card */}
      <main className="flex-1 flex items-center justify-center px-4 py-8 sm:py-12 pb-safe">
        <div className="w-full max-w-md glass-panel rounded-3xl p-6 sm:p-8 space-y-6">
          <div className="text-center space-y-1.5">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center mx-auto shadow-md shadow-blue-600/20">
              <Cloud className="w-6 h-6" />
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white pt-1">
              365 Cloud Drive
            </h1>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              {tab === 'login'
                ? 'Sign in to your Telegram cloud drive & music'
                : tab === 'register'
                  ? 'Create an account to connect Telegram storage'
                  : 'Reset your account password'}
            </p>
          </div>

          {/* Segmented Mode Control */}
          <div className="flex items-center gap-1 p-1 bg-slate-200/60 dark:bg-slate-800/70 rounded-2xl">
            <button
              type="button"
              onClick={() => {
                setTab('login');
                setError(null);
                setNotice(null);
              }}
              className={`flex-1 min-h-[40px] px-3 text-xs font-medium rounded-xl transition-colors whitespace-nowrap ${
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
              className={`flex-1 min-h-[40px] px-3 text-xs font-medium rounded-xl transition-colors whitespace-nowrap ${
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
              className={`flex-1 min-h-[40px] px-3 text-xs font-medium rounded-xl transition-colors whitespace-nowrap ${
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
              className="p-3.5 rounded-2xl bg-red-500/10 border border-red-500/25 text-xs text-red-700 dark:text-red-300"
            >
              {error}
            </div>
          )}

          {notice && (
            <div className="p-3.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-800 dark:text-emerald-300">
              {notice}
            </div>
          )}

          <form onSubmit={handlePasswordSubmit} className="space-y-4">
            {tab === 'register' && (
              <div className="space-y-1.5">
                <label htmlFor="full-name" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Full Name
                </label>
                <div className="relative">
                  <User className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    id="full-name"
                    type="text"
                    required
                    minLength={2}
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Your full name"
                    className="w-full min-h-[46px] pl-10 pr-3.5 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="auth-email" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Email Address
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  id="auth-email"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.com"
                  className="w-full min-h-[46px] pl-10 pr-3.5 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
            </div>

            {tab !== 'reset' && (
              <div className="space-y-1.5">
                <label htmlFor="auth-password" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Password
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    id="auth-password"
                    type="password"
                    required
                    minLength={tab === 'register' ? 8 : 1}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={tab === 'register' ? 'Minimum 8 characters' : 'Enter password'}
                    className="w-full min-h-[46px] pl-10 pr-3.5 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              className="w-full min-h-[46px] px-4 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 active:scale-[0.99] disabled:opacity-60 rounded-2xl transition-all flex items-center justify-center gap-2 whitespace-nowrap shadow-sm shadow-blue-600/20"
            >
              <span>
                {busy
                  ? 'Please wait...'
                  : tab === 'login'
                    ? 'Sign In'
                    : tab === 'register'
                      ? 'Create Account'
                      : 'Send Reset Link'}
              </span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </form>

          {tab !== 'reset' && (
            <>
              <div className="relative flex items-center justify-center">
                <div className="border-t border-slate-200/80 dark:border-white/10 w-full" />
                <span className="px-3 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                  or
                </span>
                <div className="border-t border-slate-200/80 dark:border-white/10 w-full" />
              </div>

              <button
                type="button"
                disabled={busy}
                onClick={() => void handleGoogleSignIn()}
                className="w-full min-h-[46px] px-4 text-sm font-medium rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/80 dark:bg-slate-800/75 hover:bg-white dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 transition-colors flex items-center justify-center gap-2.5 whitespace-nowrap disabled:opacity-60"
              >
                <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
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
                <span>{tab === 'register' ? 'Sign up with Google' : 'Continue with Google'}</span>
              </button>
            </>
          )}
        </div>
      </main>
    </div>
  );
};
