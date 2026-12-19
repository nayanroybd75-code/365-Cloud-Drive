import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, Link2, Lock, Share2, Trash2, Users, X } from 'lucide-react';
import { apiRequest, ApiError, formatDateTime } from '../lib/api.ts';
import { buildPublicShareUrl } from '../lib/platform.ts';
import type { WorkspaceSummary } from '../types/index.ts';

interface ShareTarget {
  type: 'file' | 'folder';
  id: string;
  name: string;
}

interface ShareModalProps {
  open: boolean;
  target: ShareTarget | null;
  workspace: WorkspaceSummary;
  onClose: () => void;
}

interface InternalPerm {
  id: string;
  subjectType: string;
  subjectId: string;
  subjectLabel: string;
  permissionLevel: string;
  createdAt: string;
}

interface BusinessChoice {
  members: { userId: string; fullName: string; email: string }[];
  departments: { id: string; name: string }[];
  branches: { id: string; name: string }[];
}

export const ShareModal: React.FC<ShareModalProps> = ({ open, target, workspace, onClose }) => {
  const [tab, setTab] = useState<'link' | 'internal'>('link');
  const [permission, setPermission] = useState<'download' | 'view'>('download');
  const [password, setPassword] = useState('');
  const [expiresHours, setExpiresHours] = useState('0');
  const [maxDownloads, setMaxDownloads] = useState('');
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Internal share state
  const [choices, setChoices] = useState<BusinessChoice | null>(null);
  const [internalPerms, setInternalPerms] = useState<InternalPerm[]>([]);
  const [subjectType, setSubjectType] = useState<'user' | 'department' | 'branch' | 'tenant'>('tenant');
  const [subjectId, setSubjectId] = useState<string>(workspace.id);
  const [internalLevel, setInternalLevel] = useState<'view' | 'download' | 'edit' | 'manage'>('download');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadInternal = useCallback(async () => {
    if (!target) return;
    try {
      const q = target.type === 'file' ? `fileId=${target.id}` : `folderId=${target.id}`;
      const [permsRes, bizRes] = await Promise.all([
        apiRequest<{ permissions: InternalPerm[] }>(`/api/v1/sharing/permissions?${q}`, {
          tenantId: workspace.id,
        }),
        apiRequest<BusinessChoice>('/api/v1/business/overview', { tenantId: workspace.id }),
      ]);
      setInternalPerms(permsRes.permissions);
      setChoices(bizRes);
    } catch {
      // Non-fatal
    }
  }, [target, workspace.id]);

  useEffect(() => {
    if (open && target) {
      setCreatedUrl(null);
      setError(null);
      setPassword('');
      setMaxDownloads('');
      setExpiresHours('0');
      setSubjectType('tenant');
      setSubjectId(workspace.id);
      void loadInternal();
    }
  }, [open, target, workspace.id, loadInternal]);

  if (!open || !target) return null;

  const handleCreateLink = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const hours = Number(expiresHours);
      const expiresAt =
        hours > 0 ? new Date(Date.now() + hours * 3600 * 1000).toISOString() : null;
      const maxDl = maxDownloads.trim() ? Number(maxDownloads.trim()) : null;

      const res = await apiRequest<{ link: { token: string; sharePath: string } }>(
        '/api/v1/sharing/links',
        {
          method: 'POST',
          tenantId: workspace.id,
          body: {
            fileId: target.type === 'file' ? target.id : null,
            folderId: target.type === 'folder' ? target.id : null,
            permission,
            password: password.trim() || undefined,
            expiresAt,
            maxDownloads: maxDl && Number.isFinite(maxDl) ? maxDl : null,
          },
        },
      );
      setCreatedUrl(buildPublicShareUrl(res.link.sharePath));
      setPassword('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create share link.');
    } finally {
      setBusy(false);
    }
  };

  const handleGrantInternal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subjectId) return;
    setBusy(true);
    setError(null);
    try {
      await apiRequest('/api/v1/sharing/permissions', {
        method: 'POST',
        tenantId: workspace.id,
        body: {
          fileId: target.type === 'file' ? target.id : null,
          folderId: target.type === 'folder' ? target.id : null,
          subjectType,
          subjectId,
          permissionLevel: internalLevel,
        },
      });
      await loadInternal();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to grant internal access.');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInternal = async (permId: string) => {
    try {
      await apiRequest(`/api/v1/sharing/permissions/${permId}`, {
        method: 'DELETE',
        tenantId: workspace.id,
      });
      await loadInternal();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to revoke access.');
    }
  };

  const handleCopy = async () => {
    if (!createdUrl) return;
    try {
      await navigator.clipboard.writeText(createdUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback for older browsers / HTTP contexts
      const input = document.createElement('input');
      input.value = createdUrl;
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      input.remove();
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleNativeShare = async () => {
    if (!createdUrl || typeof navigator === 'undefined' || !navigator.share) return;
    try {
      await navigator.share({
        title: target.name,
        text: `Shared via 365 Cloud Drive: ${target.name}`,
        url: createdUrl,
      });
    } catch {
      // User dismissed share sheet
    }
  };

  const canNativeShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/60 backdrop-blur-xs p-0 sm:p-4">
      <div className="w-full max-w-lg rounded-t-3xl sm:rounded-3xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-xl border border-slate-200/80 dark:border-white/10 shadow-2xl overflow-hidden max-h-[92vh] overflow-y-auto">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white truncate">
              Share {target.name}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Create external protected links or grant internal team access
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close share dialog"
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex border-b border-slate-200 dark:border-slate-800 px-5 gap-4">
          <button
            type="button"
            onClick={() => setTab('link')}
            className={`py-2.5 text-xs font-medium border-b-2 inline-flex items-center gap-1.5 ${
              tab === 'link'
                ? 'border-blue-700 text-blue-700 dark:text-blue-400 dark:border-blue-400'
                : 'border-transparent text-slate-500'
            }`}
          >
            <Link2 className="w-3.5 h-3.5" />
            <span>External Link</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('internal')}
            className={`py-2.5 text-xs font-medium border-b-2 inline-flex items-center gap-1.5 ${
              tab === 'internal'
                ? 'border-blue-700 text-blue-700 dark:text-blue-400 dark:border-blue-400'
                : 'border-transparent text-slate-500'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            <span>Internal Team ({internalPerms.length})</span>
          </button>
        </div>

        <div className="p-5 space-y-4">
          {error && (
            <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          {tab === 'link' ? (
            <form onSubmit={handleCreateLink} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Permission
                  </label>
                  <select
                    value={permission}
                    onChange={(e) => setPermission(e.target.value as 'download' | 'view')}
                    className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                  >
                    <option value="download">View &amp; Download</option>
                    <option value="view">View Only (Preview)</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Link Expiration
                  </label>
                  <select
                    value={expiresHours}
                    onChange={(e) => setExpiresHours(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                  >
                    <option value="0">Never expires</option>
                    <option value="24">24 hours</option>
                    <option value="168">7 days</option>
                    <option value="720">30 days</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-slate-700 dark:text-slate-300 inline-flex items-center gap-1">
                    <Lock className="w-3 h-3" />
                    <span>Password (optional)</span>
                  </label>
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    minLength={4}
                    placeholder="Min 4 chars"
                    className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Max Downloads (optional)
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={maxDownloads}
                    onChange={(e) => setMaxDownloads(e.target.value)}
                    placeholder="Unlimited"
                    className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={busy}
                className="w-full py-2.5 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white disabled:opacity-60"
              >
                {busy ? 'Generating Link...' : 'Generate Secure Share Link'}
              </button>

              {createdUrl && (
                <div className="p-3.5 rounded-2xl bg-slate-50/90 dark:bg-slate-950/80 border border-slate-200/80 dark:border-white/10 space-y-2.5">
                  <p className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                    Share link ready — works on phone &amp; PC
                  </p>
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                    <input
                      type="text"
                      readOnly
                      value={createdUrl}
                      className="flex-1 min-h-[42px] px-3 text-xs font-mono rounded-xl border border-slate-200 dark:border-white/15 bg-white dark:bg-slate-900 text-slate-900 dark:text-white"
                    />
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleCopy()}
                        className="flex-1 sm:flex-none min-h-[42px] px-3.5 text-xs font-medium rounded-xl bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center justify-center gap-1.5"
                      >
                        {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copied ? 'Copied' : 'Copy'}</span>
                      </button>
                      {canNativeShare && (
                        <button
                          type="button"
                          onClick={() => void handleNativeShare()}
                          className="min-h-[42px] px-3.5 text-xs font-medium rounded-xl border border-slate-200 dark:border-white/15 bg-white dark:bg-slate-800 text-slate-800 dark:text-white inline-flex items-center justify-center gap-1.5"
                        >
                          <Share2 className="w-3.5 h-3.5" />
                          <span>Share</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </form>
          ) : (
            <div className="space-y-4">
              <form onSubmit={handleGrantInternal} className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <select
                  aria-label="Share Scope"
                  value={subjectType}
                  onChange={(e) => {
                    const nextType = e.target.value as 'user' | 'department' | 'branch' | 'tenant';
                    setSubjectType(nextType);
                    if (nextType === 'tenant') setSubjectId(workspace.id);
                    else if (nextType === 'user') setSubjectId(choices?.members[0]?.userId ?? '');
                    else if (nextType === 'department') setSubjectId(choices?.departments[0]?.id ?? '');
                    else setSubjectId(choices?.branches[0]?.id ?? '');
                  }}
                  className="px-2.5 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                >
                  <option value="tenant">Entire Workspace</option>
                  <option value="user">Specific Member</option>
                  <option value="department">Department</option>
                  <option value="branch">Branch</option>
                </select>

                {subjectType === 'tenant' ? (
                  <input
                    type="text"
                    disabled
                    value={workspace.name}
                    className="px-2.5 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-500"
                  />
                ) : (
                  <select
                    aria-label="Target Subject"
                    value={subjectId}
                    onChange={(e) => setSubjectId(e.target.value)}
                    className="px-2.5 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                  >
                    {subjectType === 'user' &&
                      (choices?.members ?? []).map((m) => (
                        <option key={m.userId} value={m.userId}>
                          {m.fullName} ({m.email})
                        </option>
                      ))}
                    {subjectType === 'department' &&
                      (choices?.departments ?? []).map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    {subjectType === 'branch' &&
                      (choices?.branches ?? []).map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                  </select>
                )}

                <div className="flex gap-2">
                  <select
                    aria-label="Access Level"
                    value={internalLevel}
                    onChange={(e) =>
                      setInternalLevel(e.target.value as 'view' | 'download' | 'edit' | 'manage')
                    }
                    className="flex-1 px-2.5 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                  >
                    <option value="view">View</option>
                    <option value="download">Download</option>
                    <option value="edit">Edit</option>
                    <option value="manage">Manage</option>
                  </select>
                  <button
                    type="submit"
                    disabled={busy || !subjectId}
                    className="px-3 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white disabled:opacity-50"
                  >
                    Grant
                  </button>
                </div>
              </form>

              <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-48 overflow-y-auto border-t border-slate-100 dark:border-slate-800">
                {internalPerms.length === 0 ? (
                  <p className="py-5 text-center text-xs text-slate-500">
                    No internal share permissions granted yet.
                  </p>
                ) : (
                  internalPerms.map((p) => (
                    <div key={p.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                      <div className="min-w-0">
                        <p className="font-medium text-slate-900 dark:text-white truncate">
                          {p.subjectLabel}
                        </p>
                        <p className="text-slate-500 capitalize">
                          {p.subjectType} · {p.permissionLevel} · {formatDateTime(p.createdAt)}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRevokeInternal(p.id)}
                        className="p-1.5 text-slate-400 hover:text-red-600"
                        aria-label="Revoke permission"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
