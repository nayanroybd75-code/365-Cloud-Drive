import React, { useCallback, useEffect, useState } from 'react';
import { Copy, Check, Download, ExternalLink, Lock, Trash2, Users, Share2 } from 'lucide-react';
import {
  apiRequest,
  ApiError,
  fetchAuthenticatedBlob,
  formatBytes,
  formatDateTime,
} from '../lib/api.ts';
import { buildPublicShareUrl } from '../lib/platform.ts';
import type { WorkspaceSummary } from '../types/index.ts';

interface SharedLinkRow {
  id: string;
  token: string;
  fileId: string | null;
  folderId: string | null;
  fileName: string | null;
  fileSizeBytes: number | null;
  fileMimeType: string | null;
  folderName: string | null;
  permission: string;
  hasPassword: boolean;
  expiresAt: string | null;
  maxDownloads: number | null;
  downloadCount: number;
  isRevoked: boolean;
  createdAt: string;
  createdByEmail: string | null;
}

interface InternalGrantRow {
  id: string;
  fileId: string | null;
  folderId: string | null;
  fileName: string | null;
  folderName: string | null;
  subjectType: string;
  subjectId: string;
  permissionLevel: string;
  createdAt: string;
}

interface SharedWithMeRow {
  id: string;
  subjectType: string;
  permissionLevel: string;
  createdAt: string;
  grantedByName: string | null;
  grantedByEmail: string | null;
  fileId: string | null;
  fileName: string | null;
  fileMimeType: string | null;
  fileSizeBytes: number | null;
  fileStorageProvider: string | null;
  folderId: string | null;
  folderName: string | null;
  folderPath: string | null;
}

interface SharingViewProps {
  mode: 'shared-by-me' | 'shared-with-me';
  workspace: WorkspaceSummary;
}

export const SharingView: React.FC<SharingViewProps> = ({ mode, workspace }) => {
  const [links, setLinks] = useState<SharedLinkRow[]>([]);
  const [grants, setGrants] = useState<InternalGrantRow[]>([]);
  const [sharedWithMe, setSharedWithMe] = useState<SharedWithMeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (mode === 'shared-by-me') {
        const res = await apiRequest<{
          links: SharedLinkRow[];
          internalGrants: InternalGrantRow[];
        }>('/api/v1/sharing/by-me', { tenantId: workspace.id });
        setLinks(res.links);
        setGrants(res.internalGrants);
      } else {
        const res = await apiRequest<{ items: SharedWithMeRow[] }>('/api/v1/sharing/with-me', {
          tenantId: workspace.id,
        });
        setSharedWithMe(res.items);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load sharing records.');
    } finally {
      setLoading(false);
    }
  }, [mode, workspace.id]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const copyShareUrl = async (id: string, token: string) => {
    const url = buildPublicShareUrl(token);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      setError('Could not copy to clipboard.');
    }
  };

  const handleRevokeLink = async (linkId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/v1/sharing/links/${linkId}`, {
        method: 'DELETE',
        tenantId: workspace.id,
      });
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to revoke share link.');
    }
  };

  const handleRevokeGrant = async (permId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/v1/sharing/permissions/${permId}`, {
        method: 'DELETE',
        tenantId: workspace.id,
      });
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to revoke permission.');
    }
  };

  const handleDownloadSharedFile = async (fileId: string, fileName: string) => {
    try {
      const { blob } = await fetchAuthenticatedBlob({
        fileId,
        tenantId: workspace.id,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Download failed.');
    }
  };

  const isByMe = mode === 'shared-by-me';

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
          {isByMe ? 'Shared by Me' : 'Shared with Me'}
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
          {isByMe
            ? 'Manage external password-protected links, expiry limits, and internal team permissions'
            : 'Files and folders granted to your account, department, branch, or workspace'}
        </p>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="h-44 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
      ) : isByMe ? (
        <div className="space-y-6">
          {/* External Share Links */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Share2 className="w-4 h-4 text-blue-700 dark:text-blue-400" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  External Share Links ({links.length})
                </h2>
              </div>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Create new links from any file in My Files
              </span>
            </div>

            {links.length === 0 ? (
              <p className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No external share links created yet. Open My Files and click Share on any file to generate a link.
              </p>
            ) : (
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                    <th className="py-3 px-4 font-medium">Resource</th>
                    <th className="py-3 px-4 font-medium">Access</th>
                    <th className="py-3 px-4 font-medium">Downloads</th>
                    <th className="py-3 px-4 font-medium">Expires</th>
                    <th className="py-3 px-4 font-medium">Status</th>
                    <th className="py-3 px-4 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {links.map((link) => {
                    const expired =
                      link.expiresAt != null && new Date(link.expiresAt).getTime() < Date.now();
                    const statusLabel = link.isRevoked
                      ? 'Revoked'
                      : expired
                        ? 'Expired'
                        : 'Active';
                    return (
                      <tr key={link.id}>
                        <td className="py-3 px-4">
                          <p className="font-medium text-slate-900 dark:text-white">
                            {link.fileName || link.folderName || 'Deleted item'}
                          </p>
                          <p className="text-xs text-slate-500 font-mono">
                            /share/{link.token.slice(0, 10)}…
                            {link.fileSizeBytes != null ? ` · ${formatBytes(link.fileSizeBytes)}` : ''}
                          </p>
                        </td>
                        <td className="py-3 px-4 text-xs capitalize text-slate-600 dark:text-slate-300">
                          <span className="inline-flex items-center gap-1">
                            {link.hasPassword && <Lock className="w-3 h-3 text-slate-500" />}
                            <span>{link.permission}</span>
                          </span>
                        </td>
                        <td className="py-3 px-4 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
                          {link.downloadCount}
                          {link.maxDownloads != null ? ` / ${link.maxDownloads}` : ''}
                        </td>
                        <td className="py-3 px-4 text-xs font-mono tabular-nums text-slate-500 whitespace-nowrap">
                          {link.expiresAt ? formatDateTime(link.expiresAt) : 'Never'}
                        </td>
                        <td className="py-3 px-4 text-xs">
                          <span
                            className={
                              statusLabel === 'Active'
                                ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                                : 'text-slate-400'
                            }
                          >
                            {statusLabel}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap space-x-3">
                          {!link.isRevoked && !expired && (
                            <>
                              <button
                                type="button"
                                onClick={() => void copyShareUrl(link.id, link.token)}
                                className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                              >
                                {copiedId === link.id ? (
                                  <>
                                    <Check className="w-3.5 h-3.5" />
                                    <span>Copied</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3.5 h-3.5" />
                                    <span>Copy URL</span>
                                  </>
                                )}
                              </button>
                              <a
                                href={buildPublicShareUrl(link.token)}
                                target="_blank"
                                rel="noreferrer"
                                className="text-xs font-medium text-slate-600 dark:text-slate-300 hover:underline inline-flex items-center gap-1"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                                <span>Open</span>
                              </a>
                              <button
                                type="button"
                                onClick={() => void handleRevokeLink(link.id)}
                                className="text-xs font-medium text-red-600 dark:text-red-400 hover:underline"
                              >
                                Revoke
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {/* Internal Permission Grants */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
              <Users className="w-4 h-4 text-blue-700 dark:text-blue-400" />
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Internal Team &amp; Department Shares ({grants.length})
              </h2>
            </div>
            {grants.length === 0 ? (
              <p className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No internal workspace grants configured yet.
              </p>
            ) : (
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                    <th className="py-3 px-4 font-medium">Item</th>
                    <th className="py-3 px-4 font-medium">Target Scope</th>
                    <th className="py-3 px-4 font-medium">Permission</th>
                    <th className="py-3 px-4 font-medium text-right">Granted</th>
                    <th className="py-3 px-4 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {grants.map((g) => (
                    <tr key={g.id}>
                      <td className="py-3 px-4 font-medium text-slate-900 dark:text-white">
                        {g.fileName || g.folderName || 'Item'}
                      </td>
                      <td className="py-3 px-4 text-xs capitalize text-slate-600 dark:text-slate-300">
                        {g.subjectType}
                      </td>
                      <td className="py-3 px-4 text-xs capitalize text-slate-600 dark:text-slate-300">
                        {g.permissionLevel}
                      </td>
                      <td className="py-3 px-4 text-right text-xs font-mono tabular-nums text-slate-500">
                        {formatDateTime(g.createdAt)}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => void handleRevokeGrant(g.id)}
                          className="text-xs font-medium text-red-600 dark:text-red-400 hover:underline inline-flex items-center gap-1"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Revoke</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
          {sharedWithMe.length === 0 ? (
            <p className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">
              No files or folders have been explicitly shared with your account, department, or branch yet.
            </p>
          ) : (
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                  <th className="py-3 px-4 font-medium">Item</th>
                  <th className="py-3 px-4 font-medium">Granted Via</th>
                  <th className="py-3 px-4 font-medium">Access</th>
                  <th className="py-3 px-4 font-medium">Shared By</th>
                  <th className="py-3 px-4 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {sharedWithMe.map((item) => (
                  <tr key={item.id}>
                    <td className="py-3 px-4">
                      <p className="font-medium text-slate-900 dark:text-white">
                        {item.fileName || item.folderName}
                      </p>
                      <p className="text-xs text-slate-500">
                        {item.fileId
                          ? `${formatBytes(item.fileSizeBytes ?? 0)} · ${item.fileStorageProvider === 'telegram' ? 'Telegram' : 'Staging'}`
                          : `Folder · ${item.folderPath}`}
                      </p>
                    </td>
                    <td className="py-3 px-4 text-xs capitalize text-slate-600 dark:text-slate-300">
                      {item.subjectType}
                    </td>
                    <td className="py-3 px-4 text-xs capitalize text-slate-600 dark:text-slate-300">
                      {item.permissionLevel}
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-500">
                      {item.grantedByName || item.grantedByEmail || 'Admin'}
                    </td>
                    <td className="py-3 px-4 text-right">
                      {item.fileId && item.fileName && (
                        <button
                          type="button"
                          onClick={() => void handleDownloadSharedFile(item.fileId!, item.fileName!)}
                          className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>Download</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
};
