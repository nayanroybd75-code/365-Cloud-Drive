import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  Copy,
  Download,
  Eye,
  FileArchive,
  FileAudio,
  FileImage,
  FileText,
  FileVideo,
  Folder,
  FolderInput,
  FolderPlus,
  Grid2X2,
  History,
  List,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Share2,
  ShieldCheck,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  apiRequest,
  ApiError,
  createDownloadTicketUrl,
  downloadFileReliably,
  formatBytes,
  formatDateTime,
  uploadFileWithProgress,
} from '../lib/api.ts';
import { ShareModal } from './ShareModal.tsx';
import { VersionsModal } from './VersionsModal.tsx';
import type { NavSection, WorkspaceSummary } from '../types/index.ts';

export type FileManagerMode = 'my-files' | 'recent' | 'starred' | 'trash';

interface FolderItem {
  id: string;
  parentId: string | null;
  name: string;
  path: string;
  color: string | null;
  isStarred: boolean;
  deletedAt: string | null;
  updatedAt: string;
}

interface FileItem {
  id: string;
  folderId: string | null;
  name: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  sha256Checksum: string | null;
  storageProvider: string;
  uploadStatus: string;
  currentVersion: number;
  isStarred: boolean;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ActiveTransfer {
  localId: string;
  name: string;
  sizeBytes: number;
  progress: number;
  status: 'uploading' | 'completed' | 'failed';
  note?: string;
}

interface ServerJobRow {
  id: string;
  fileId: string | null;
  fileName: string | null;
  status: string;
  progressPercent: number;
  bytesTransferred: number;
  totalBytes: number;
  attempts: number;
  maxAttempts: number;
  errorMessage: string | null;
  createdAt: string;
}

interface FileManagerViewProps {
  mode: FileManagerMode;
  workspace: WorkspaceSummary;
  activeStorageProvider?: 'telegram' | 'local_staging';
  defaultDestinationTitle?: string | null;
  onNavigate?: (section: NavSection) => void;
  onStorageMutated: () => void;
}

const CATEGORIES = [
  { id: 'all', label: 'All' },
  { id: 'documents', label: 'Documents' },
  { id: 'images', label: 'Images' },
  { id: 'media', label: 'Media' },
  { id: 'archives', label: 'Archives' },
] as const;

function getFileIcon(mimeType: string) {
  if (mimeType.startsWith('image/')) return FileImage;
  if (mimeType.startsWith('video/')) return FileVideo;
  if (mimeType.startsWith('audio/')) return FileAudio;
  if (mimeType.includes('zip') || mimeType.includes('tar') || mimeType.includes('compressed')) {
    return FileArchive;
  }
  return FileText;
}

export const FileManagerView: React.FC<FileManagerViewProps> = ({
  mode,
  workspace,
  activeStorageProvider = 'local_staging',
  defaultDestinationTitle = null,
  onNavigate,
  onStorageMutated,
}) => {
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [breadcrumbs, setBreadcrumbs] = useState<{ id: string; name: string }[]>([]);
  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Filters, sorting, view mode
  const [searchQuery, setSearchQuery] = useState('');
  const [category, setCategory] = useState<string>('all');
  const [sortBy, setSortBy] = useState<'updatedAt' | 'name' | 'size'>('updatedAt');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');

  // Selection & context menu
  const [selectedFileIds, setSelectedFileIds] = useState<Set<string>>(new Set());
  const [selectedFolderIds, setSelectedFolderIds] = useState<Set<string>>(new Set());
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);

  // Drag-and-drop + uploads + server jobs
  const [isDragging, setIsDragging] = useState(false);
  const [transfers, setTransfers] = useState<ActiveTransfer[]>([]);
  const [jobsDrawerOpen, setJobsDrawerOpen] = useState(false);
  const [serverJobs, setServerJobs] = useState<{
    uploads: ServerJobRow[];
    downloads: ServerJobRow[];
  }>({ uploads: [], downloads: [] });
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Modals: New Folder, Rename, Move, Preview
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');

  const [renameTarget, setRenameTarget] = useState<{
    type: 'file' | 'folder';
    id: string;
    name: string;
  } | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const [moveTarget, setMoveTarget] = useState<{
    fileIds: string[];
    folderIds: string[];
    label: string;
  } | null>(null);
  const [allFoldersForMove, setAllFoldersForMove] = useState<FolderItem[]>([]);
  const [selectedMoveFolderId, setSelectedMoveFolderId] = useState<string>('');

  const [previewState, setPreviewState] = useState<{
    file: FileItem;
    url: string | null;
    textContent: string | null;
    loading: boolean;
    unsupported: boolean;
  } | null>(null);

  const [shareTarget, setShareTarget] = useState<{
    type: 'file' | 'folder';
    id: string;
    name: string;
  } | null>(null);
  const [versionsTarget, setVersionsTarget] = useState<{
    id: string;
    name: string;
    currentVersion: number;
  } | null>(null);

  const canUpload = workspace.permissions.includes('files.upload');
  const canCreateFolder = workspace.permissions.includes('folders.create');
  const canRename = workspace.permissions.includes('files.rename');
  const canDelete = workspace.permissions.includes('files.delete');
  const canRestore = workspace.permissions.includes('files.restore');
  const canDownload = workspace.permissions.includes('files.download');
  const canShare = workspace.permissions.includes('files.share');

  // Reset folder context when switching workspace or explorer mode
  useEffect(() => {
    setCurrentFolderId(null);
    setSelectedFileIds(new Set());
    setSelectedFolderIds(new Set());
    setOpenMenuId(null);
    setNotice(null);
  }, [workspace.id, mode]);

  const loadExplorer = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const folderParams = new URLSearchParams();
      if (mode === 'trash') folderParams.set('trashed', 'true');
      else if (mode === 'starred') folderParams.set('starred', 'true');
      else if (mode === 'my-files' && currentFolderId) {
        folderParams.set('parentId', currentFolderId);
      }
      if (searchQuery.trim()) folderParams.set('q', searchQuery.trim());

      const fileParams = new URLSearchParams();
      if (mode === 'trash') fileParams.set('trashed', 'true');
      else if (mode === 'starred') fileParams.set('starred', 'true');
      else if (mode === 'recent') fileParams.set('recent', 'true');
      else if (mode === 'my-files' && currentFolderId) {
        fileParams.set('folderId', currentFolderId);
      }
      if (searchQuery.trim()) fileParams.set('q', searchQuery.trim());
      if (category !== 'all') fileParams.set('category', category);
      fileParams.set('sortBy', sortBy);
      fileParams.set('sortDir', sortDir);
      fileParams.set('limit', '100');

      const [foldersRes, filesRes] = await Promise.all([
        mode === 'recent'
          ? Promise.resolve({ folders: [] as FolderItem[], breadcrumbs: [] })
          : apiRequest<{ folders: FolderItem[]; breadcrumbs: { id: string; name: string }[] }>(
              `/api/v1/folders?${folderParams.toString()}`,
              { tenantId: workspace.id },
            ),
        apiRequest<{ files: FileItem[] }>(`/api/v1/files?${fileParams.toString()}`, {
          tenantId: workspace.id,
        }),
      ]);

      setFolders(foldersRes.folders);
      setBreadcrumbs(foldersRes.breadcrumbs);
      setFiles(filesRes.files);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load workspace items.');
    } finally {
      setLoading(false);
    }
  }, [workspace.id, mode, currentFolderId, searchQuery, category, sortBy, sortDir]);

  useEffect(() => {
    void loadExplorer();
  }, [loadExplorer]);

  const loadServerJobs = useCallback(async () => {
    try {
      const res = await apiRequest<{
        uploads: ServerJobRow[];
        downloads: ServerJobRow[];
      }>('/api/v1/uploads/jobs', { tenantId: workspace.id });
      setServerJobs(res);
    } catch {
      // Ignore transient job list errors
    }
  }, [workspace.id]);

  useEffect(() => {
    if (jobsDrawerOpen) {
      void loadServerJobs();
    }
  }, [jobsDrawerOpen, loadServerJobs]);

  // Multi-file upload handler
  const handleUploadFiles = async (fileList: FileList | File[]) => {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    if (!canUpload) {
      setError('You do not have permission to upload files to this workspace.');
      return;
    }

    setError(null);
    setNotice(null);

    for (const file of incoming) {
      const localId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setTransfers((prev) => [
        {
          localId,
          name: file.name,
          sizeBytes: file.size,
          progress: 0,
          status: 'uploading',
        },
        ...prev,
      ]);

      try {
        const res = await uploadFileWithProgress({
          file,
          tenantId: workspace.id,
          folderId: mode === 'my-files' ? currentFolderId : null,
          onProgress: (pct) => {
            setTransfers((prev) =>
              prev.map((t) => (t.localId === localId ? { ...t, progress: pct } : t)),
            );
          },
        });

        const dup = res.uploaded[0]?.duplicateOf;
        setTransfers((prev) =>
          prev.map((t) =>
            t.localId === localId
              ? {
                  ...t,
                  progress: 100,
                  status: 'completed',
                  note: dup ? `Duplicate content matches "${dup.name}"` : 'Stored & verified',
                }
              : t,
          ),
        );
      } catch (err) {
        const msg = err instanceof ApiError ? err.message : 'Upload failed.';
        setTransfers((prev) =>
          prev.map((t) =>
            t.localId === localId ? { ...t, status: 'failed', note: msg } : t,
          ),
        );
      }
    }

    await loadExplorer();
    onStorageMutated();
    if (jobsDrawerOpen) {
      await loadServerJobs();
    }
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    setError(null);
    try {
      await apiRequest('/api/v1/folders', {
        method: 'POST',
        tenantId: workspace.id,
        body: {
          name: newFolderName.trim(),
          parentId: mode === 'my-files' ? currentFolderId : null,
        },
      });
      setNewFolderName('');
      setNewFolderOpen(false);
      setNotice('Folder created.');
      await loadExplorer();
      onStorageMutated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create folder.');
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget || !renameValue.trim()) return;
    setError(null);
    try {
      const endpoint =
        renameTarget.type === 'folder'
          ? `/api/v1/folders/${renameTarget.id}`
          : `/api/v1/files/${renameTarget.id}`;
      await apiRequest(endpoint, {
        method: 'PATCH',
        tenantId: workspace.id,
        body: { name: renameValue.trim() },
      });
      setRenameTarget(null);
      setNotice('Renamed successfully.');
      await loadExplorer();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Rename failed.');
    }
  };

  const openMoveModal = async (target: {
    fileIds: string[];
    folderIds: string[];
    label: string;
  }) => {
    setOpenMenuId(null);
    setMoveTarget(target);
    setSelectedMoveFolderId('');
    try {
      const res = await apiRequest<{ folders: FolderItem[] }>('/api/v1/folders?all=true', {
        tenantId: workspace.id,
      });
      setAllFoldersForMove(
        res.folders.filter((f) => !target.folderIds.includes(f.id)),
      );
    } catch {
      setAllFoldersForMove([]);
    }
  };

  const handleMoveConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!moveTarget) return;
    setError(null);
    try {
      const destinationId = selectedMoveFolderId || null;
      await apiRequest('/api/v1/files/bulk', {
        method: 'POST',
        tenantId: workspace.id,
        body: {
          action: 'move',
          fileIds: moveTarget.fileIds,
          folderIds: moveTarget.folderIds,
          targetFolderId: destinationId,
        },
      });
      setMoveTarget(null);
      setSelectedFileIds(new Set());
      setSelectedFolderIds(new Set());
      setNotice('Items moved.');
      await loadExplorer();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Move operation failed.');
    }
  };

  const handleCopyFile = async (file: FileItem) => {
    setOpenMenuId(null);
    setError(null);
    try {
      await apiRequest(`/api/v1/files/${file.id}/copy`, {
        method: 'POST',
        tenantId: workspace.id,
        body: { targetFolderId: file.folderId },
      });
      setNotice(`Copied "${file.name}".`);
      await loadExplorer();
      onStorageMutated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to copy file.');
    }
  };

  const handleToggleStar = async (type: 'file' | 'folder', id: string, current: boolean) => {
    setOpenMenuId(null);
    try {
      const endpoint = type === 'folder' ? `/api/v1/folders/${id}` : `/api/v1/files/${id}`;
      await apiRequest(endpoint, {
        method: 'PATCH',
        tenantId: workspace.id,
        body: { isStarred: !current },
      });
      await loadExplorer();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to update star status.');
    }
  };

  const handleDeleteItem = async (
    type: 'file' | 'folder',
    id: string,
    permanent = false,
  ) => {
    setOpenMenuId(null);
    setError(null);
    try {
      const endpoint =
        type === 'folder'
          ? `/api/v1/folders/${id}${permanent ? '?permanent=true' : ''}`
          : `/api/v1/files/${id}${permanent ? '?permanent=true' : ''}`;
      await apiRequest(endpoint, { method: 'DELETE', tenantId: workspace.id });
      setNotice(permanent ? 'Permanently deleted.' : 'Moved to Trash.');
      await loadExplorer();
      onStorageMutated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Delete failed.');
    }
  };

  const handleRestoreItem = async (type: 'file' | 'folder', id: string) => {
    setOpenMenuId(null);
    setError(null);
    try {
      const endpoint =
        type === 'folder' ? `/api/v1/folders/${id}/restore` : `/api/v1/files/${id}/restore`;
      await apiRequest(endpoint, { method: 'POST', tenantId: workspace.id });
      setNotice('Restored from Trash.');
      await loadExplorer();
      onStorageMutated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Restore failed.');
    }
  };

  const handleDownloadFile = async (file: FileItem) => {
    setOpenMenuId(null);
    setError(null);
    try {
      await downloadFileReliably({
        fileId: file.id,
        fileName: file.name,
        sizeBytes: file.sizeBytes,
        mimeType: file.mimeType,
        tenantId: workspace.id,
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Download failed.');
    }
  };

  const handlePreviewFile = async (file: FileItem) => {
    setOpenMenuId(null);
    const mime = file.mimeType.toLowerCase();
    const isText = mime.startsWith('text/') || mime === 'application/json';
    const isMediaOrPdf =
      mime.startsWith('image/') ||
      mime.startsWith('video/') ||
      mime.startsWith('audio/') ||
      mime === 'application/pdf';

    if (!isText && !isMediaOrPdf) {
      setPreviewState({
        file,
        url: null,
        textContent: null,
        loading: false,
        unsupported: true,
      });
      return;
    }

    setPreviewState({
      file,
      url: null,
      textContent: null,
      loading: true,
      unsupported: false,
    });

    try {
      const ticket = await createDownloadTicketUrl({
        fileId: file.id,
        tenantId: workspace.id,
        inline: true,
      });

      if (isText) {
        const res = await fetch(ticket.url, { headers: { Range: 'bytes=0-120000' } });
        if (!res.ok) throw new ApiError('Unable to load text preview.', res.status);
        const text = await res.text();
        setPreviewState({
          file,
          url: null,
          textContent: text.slice(0, 120_000),
          loading: false,
          unsupported: false,
        });
      } else {
        setPreviewState({
          file,
          url: ticket.url,
          textContent: null,
          loading: false,
          unsupported: false,
        });
      }
    } catch (err) {
      setPreviewState(null);
      setError(err instanceof ApiError ? err.message : 'Unable to preview file.');
    }
  };

  const closePreview = () => {
    if (previewState?.url) {
      URL.revokeObjectURL(previewState.url);
    }
    setPreviewState(null);
  };

  const handleVerifyIntegrity = async (file: FileItem) => {
    setOpenMenuId(null);
    setError(null);
    try {
      const res = await apiRequest<{
        integrity: { verified: boolean; reason: string | null; actualChecksum: string | null };
      }>(`/api/v1/files/${file.id}/verify`, {
        method: 'POST',
        tenantId: workspace.id,
      });
      if (res.integrity.verified) {
        setNotice(
          `Integrity verified for "${file.name}" (SHA-256: ${res.integrity.actualChecksum?.slice(0, 12)}...).`,
        );
      } else {
        setError(`Integrity issue on "${file.name}": ${res.integrity.reason || 'Mismatch'}`);
      }
      await loadExplorer();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Integrity verification failed.');
    }
  };

  const handleBulkAction = async (
    action: 'delete' | 'restore' | 'permanent_delete' | 'star' | 'unstar',
  ) => {
    setError(null);
    try {
      await apiRequest('/api/v1/files/bulk', {
        method: 'POST',
        tenantId: workspace.id,
        body: {
          action,
          fileIds: Array.from(selectedFileIds),
          folderIds: Array.from(selectedFolderIds),
        },
      });
      setSelectedFileIds(new Set());
      setSelectedFolderIds(new Set());
      setNotice('Bulk action completed.');
      await loadExplorer();
      onStorageMutated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Bulk action failed.');
    }
  };

  const handleRetryJob = async (jobId: string) => {
    try {
      const res = await apiRequest<{ message: string }>(`/api/v1/uploads/jobs/${jobId}/retry`, {
        method: 'POST',
        tenantId: workspace.id,
      });
      setNotice(res.message);
      await loadServerJobs();
      await loadExplorer();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Retry failed.');
    }
  };

  const toggleSelectFile = (id: string) => {
    setSelectedFileIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectFolder = (id: string) => {
    setSelectedFolderIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const totalSelected = selectedFileIds.size + selectedFolderIds.size;

  const modeHeaders: Record<FileManagerMode, { title: string; subtitle: string }> = {
    'my-files': {
      title: 'My Files',
      subtitle: 'Upload, organize, preview, and verify workspace files',
    },
    recent: {
      title: 'Recent Files',
      subtitle: 'Files uploaded or modified most recently across this workspace',
    },
    starred: {
      title: 'Starred',
      subtitle: 'Priority folders and files pinned for quick access',
    },
    trash: {
      title: 'Trash',
      subtitle: 'Soft-deleted items ready for restore or permanent removal',
    },
  };

  return (
    <div
      className="space-y-5 relative"
      onDragOver={(e) => {
        if (mode !== 'trash' && canUpload) {
          e.preventDefault();
          setIsDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) {
          setIsDragging(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (mode !== 'trash' && canUpload && e.dataTransfer.files?.length) {
          void handleUploadFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Hidden multi-file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) {
            void handleUploadFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />

      {/* Drag & Drop Upload Overlay */}
      {isDragging && (
        <div className="fixed inset-0 z-40 bg-blue-950/50 flex items-center justify-center p-6 pointer-events-none">
          <div className="bg-white dark:bg-slate-900 border-2 border-dashed border-blue-600 rounded-xl px-10 py-8 text-center space-y-2">
            <Upload className="w-8 h-8 text-blue-600 mx-auto" />
            <p className="text-base font-semibold text-slate-900 dark:text-white">
              Drop files to upload into {breadcrumbs[breadcrumbs.length - 1]?.name || workspace.name}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Files stream directly with SHA-256 verification and quota checks
            </p>
          </div>
        </div>
      )}

      {/* Header & Primary Actions */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            {modeHeaders[mode].title}
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
            {modeHeaders[mode].subtitle}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setJobsDrawerOpen((prev) => !prev)}
            className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
          >
            Transfer Queue
          </button>

          {mode === 'my-files' && canCreateFolder && (
            <button
              type="button"
              onClick={() => setNewFolderOpen(true)}
              className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <FolderPlus className="w-3.5 h-3.5" />
              <span>New Folder</span>
            </button>
          )}

          {mode !== 'trash' && canUpload && (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload Files</span>
            </button>
          )}
        </div>
      </div>

      {/* Active Storage Engine Strip (Telegram vs Local Staging) */}
      <div className="px-4 py-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <Send className="w-3.5 h-3.5 text-blue-700 dark:text-blue-400 shrink-0" />
          <span className="font-medium text-slate-900 dark:text-white">
            Upload Destination:
          </span>
          <span
            className={
              activeStorageProvider === 'telegram'
                ? 'font-medium text-emerald-700 dark:text-emerald-400'
                : 'text-slate-600 dark:text-slate-400'
            }
          >
            {activeStorageProvider === 'telegram'
              ? `Telegram Storage${defaultDestinationTitle ? ` (${defaultDestinationTitle})` : ''}`
              : 'Local Staging (connect a Telegram account to route uploads to Telegram)'}
          </span>
        </div>
        {onNavigate && (
          <button
            type="button"
            onClick={() => onNavigate('telegram-storage')}
            className="font-medium text-blue-700 dark:text-blue-400 hover:underline whitespace-nowrap"
          >
            {activeStorageProvider === 'telegram'
              ? 'Manage Telegram Storage'
              : 'Connect Telegram Storage'}
          </button>
        )}
      </div>

      {/* Breadcrumbs for My Files */}
      {mode === 'my-files' && (
        <nav aria-label="Folder breadcrumbs" className="flex items-center flex-wrap gap-1.5 text-xs">
          <button
            type="button"
            onClick={() => setCurrentFolderId(null)}
            className={`px-2 py-1 rounded-md transition-colors ${
              currentFolderId === null
                ? 'font-semibold text-slate-900 dark:text-white bg-slate-100 dark:bg-slate-800'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            My Files
          </button>
          {breadcrumbs.map((crumb, idx) => (
            <React.Fragment key={crumb.id}>
              <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
              <button
                type="button"
                onClick={() => setCurrentFolderId(crumb.id)}
                className={`px-2 py-1 rounded-md transition-colors ${
                  idx === breadcrumbs.length - 1
                    ? 'font-semibold text-slate-900 dark:text-white bg-slate-100 dark:bg-slate-800'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {crumb.name}
              </button>
            </React.Fragment>
          ))}
        </nav>
      )}

      {/* Search, Category Filter, Sort & View Controls */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2.5 min-w-0">
          <div className="relative w-full sm:w-64">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search files and folders..."
              className="w-full min-h-[42px] pl-9 pr-3 text-xs rounded-xl border border-slate-200/80 dark:border-white/15 bg-white/80 dark:bg-slate-900/80 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <div className="flex items-center gap-1 p-1 glass-panel rounded-xl overflow-x-auto max-w-full">
            {CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setCategory(cat.id)}
                className={`min-h-[34px] px-2.5 py-1 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                  category === cat.id
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/5'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <select
            aria-label="Sort files"
            value={`${sortBy}:${sortDir}`}
            onChange={(e) => {
              const [col, dir] = e.target.value.split(':') as [
                'updatedAt' | 'name' | 'size',
                'asc' | 'desc',
              ];
              setSortBy(col);
              setSortDir(dir);
            }}
            className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200"
          >
            <option value="updatedAt:desc">Modified (Newest)</option>
            <option value="updatedAt:asc">Modified (Oldest)</option>
            <option value="name:asc">Name (A–Z)</option>
            <option value="name:desc">Name (Z–A)</option>
            <option value="size:desc">Size (Largest)</option>
            <option value="size:asc">Size (Smallest)</option>
          </select>

          <div className="flex items-center p-0.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
            <button
              type="button"
              onClick={() => setViewMode('list')}
              aria-label="List view"
              className={`p-1.5 rounded-md transition-colors ${
                viewMode === 'list'
                  ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white'
                  : 'text-slate-500'
              }`}
            >
              <List className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setViewMode('grid')}
              aria-label="Grid view"
              className={`p-1.5 rounded-md transition-colors ${
                viewMode === 'grid'
                  ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white'
                  : 'text-slate-500'
              }`}
            >
              <Grid2X2 className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Feedback & Errors */}
      {notice && (
        <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300 flex items-center justify-between gap-3">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss notice">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="Dismiss error">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Bulk Action Toolbar */}
      {totalSelected > 0 && (
        <div className="p-3 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900 flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs font-medium text-blue-900 dark:text-blue-200">
            {totalSelected} {totalSelected === 1 ? 'item' : 'items'} selected
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {mode !== 'trash' ? (
              <>
                {canRename && (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        openMoveModal({
                          fileIds: Array.from(selectedFileIds),
                          folderIds: Array.from(selectedFolderIds),
                          label: `${totalSelected} selected items`,
                        })
                      }
                      className="px-3 py-1.5 text-xs font-medium rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50"
                    >
                      Move
                    </button>
                    <button
                      type="button"
                      onClick={() => handleBulkAction('star')}
                      className="px-3 py-1.5 text-xs font-medium rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50"
                    >
                      Star
                    </button>
                  </>
                )}
                {canDelete && (
                  <button
                    type="button"
                    onClick={() => handleBulkAction('delete')}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg bg-red-600 hover:bg-red-700 text-white"
                  >
                    Move to Trash
                  </button>
                )}
              </>
            ) : (
              <>
                {canRestore && (
                  <button
                    type="button"
                    onClick={() => handleBulkAction('restore')}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white"
                  >
                    Restore Selected
                  </button>
                )}
                {canDelete && (
                  <button
                    type="button"
                    onClick={() => handleBulkAction('permanent_delete')}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg bg-red-600 hover:bg-red-700 text-white"
                  >
                    Delete Forever
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              onClick={() => {
                setSelectedFileIds(new Set());
                setSelectedFolderIds(new Set());
              }}
              className="px-2.5 py-1.5 text-xs text-slate-600 dark:text-slate-300 hover:underline"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Active Upload Progress Strip */}
      {transfers.length > 0 && (
        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold text-slate-900 dark:text-white">
              Recent Uploads ({transfers.length})
            </h2>
            <button
              type="button"
              onClick={() => setTransfers([])}
              className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
            >
              Clear List
            </button>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {transfers.slice(0, 5).map((tr) => (
              <div key={tr.localId} className="py-2 space-y-1">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                    {tr.name}
                  </span>
                  <span
                    className={`font-mono tabular-nums shrink-0 ${
                      tr.status === 'failed'
                        ? 'text-red-600 dark:text-red-400'
                        : tr.status === 'completed'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-blue-700 dark:text-blue-400'
                    }`}
                  >
                    {tr.status === 'uploading'
                      ? `${tr.progress}%`
                      : tr.status === 'completed'
                        ? formatBytes(tr.sizeBytes)
                        : 'Failed'}
                  </span>
                </div>
                {tr.status === 'uploading' && (
                  <div className="w-full h-1 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                    <div
                      className="h-full bg-blue-600 transition-all"
                      style={{ width: `${tr.progress}%` }}
                    />
                  </div>
                )}
                {tr.note && (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">{tr.note}</p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Server Transfer Queue Panel */}
      {jobsDrawerOpen && (
        <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Background Transfer Queue (PostgreSQL Jobs)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Upload and download job execution history with retry recovery
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void loadServerJobs()}
                className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                aria-label="Refresh transfer queue"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setJobsDrawerOpen(false)}
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                aria-label="Close transfer queue"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="space-y-2">
              <h3 className="text-xs font-medium text-slate-600 dark:text-slate-400">
                Upload Jobs ({serverJobs.uploads.length})
              </h3>
              {serverJobs.uploads.length === 0 ? (
                <p className="text-xs text-slate-400 py-3">No upload jobs recorded yet.</p>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg">
                  {serverJobs.uploads.slice(0, 6).map((j) => (
                    <div key={j.id} className="p-2.5 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <p className="font-medium text-slate-900 dark:text-white truncate">
                          {j.fileName || 'File upload'}
                        </p>
                        <p className="text-[11px] text-slate-500 font-mono tabular-nums">
                          {j.status} · {formatBytes(j.bytesTransferred)} · attempt {j.attempts}/{j.maxAttempts}
                        </p>
                        {j.errorMessage && (
                          <p className="text-[11px] text-red-600 dark:text-red-400 truncate">
                            {j.errorMessage}
                          </p>
                        )}
                      </div>
                      {j.status === 'failed' && canUpload && (
                        <button
                          type="button"
                          onClick={() => handleRetryJob(j.id)}
                          className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline shrink-0"
                        >
                          Retry
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <h3 className="text-xs font-medium text-slate-600 dark:text-slate-400">
                Download Jobs ({serverJobs.downloads.length})
              </h3>
              {serverJobs.downloads.length === 0 ? (
                <p className="text-xs text-slate-400 py-3">No download jobs recorded yet.</p>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg">
                  {serverJobs.downloads.slice(0, 6).map((j) => (
                    <div key={j.id} className="p-2.5 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <p className="font-medium text-slate-900 dark:text-white truncate">
                          {j.fileName || 'File download'}
                        </p>
                        <p className="text-[11px] text-slate-500 font-mono tabular-nums">
                          {j.status} · {formatBytes(j.bytesTransferred)}
                        </p>
                      </div>
                      <span className="text-[11px] text-slate-400 font-mono tabular-nums shrink-0">
                        {formatDateTime(j.createdAt)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Main File & Folder Explorer */}
      {loading ? (
        <div className="h-56 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
      ) : folders.length === 0 && files.length === 0 ? (
        <div className="p-12 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-center space-y-3">
          <Upload className="w-7 h-7 text-slate-400 mx-auto" />
          <div className="space-y-1">
            <p className="text-sm font-semibold text-slate-900 dark:text-white">
              {mode === 'trash'
                ? 'Trash is empty'
                : mode === 'starred'
                  ? 'No starred items yet'
                  : 'This folder is empty'}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
              {mode === 'trash'
                ? 'Deleted files and folders appear here before permanent removal.'
                : 'Drag and drop files here or use the Upload Files button to store files with SHA-256 verification.'}
            </p>
          </div>
          {mode !== 'trash' && canUpload && (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white transition-colors"
            >
              Upload Your First File
            </button>
          )}
        </div>
      ) : viewMode === 'grid' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {folders.map((folder) => {
            const selected = selectedFolderIds.has(folder.id);
            return (
              <div
                key={folder.id}
                className={`p-4 rounded-xl border bg-white dark:bg-slate-900 space-y-3 relative transition-colors ${
                  selected
                    ? 'border-blue-600 ring-1 ring-blue-600'
                    : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => toggleSelectFolder(folder.id)}
                      aria-label={`Select folder ${folder.name}`}
                      className="rounded border-slate-300"
                    />
                    <Folder className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                  </label>
                  <div className="flex items-center gap-1">
                    {folder.isStarred && <Star className="w-3.5 h-3.5 text-amber-500 fill-amber-500" />}
                    <button
                      type="button"
                      onClick={() =>
                        setOpenMenuId(openMenuId === `folder:${folder.id}` ? null : `folder:${folder.id}`)
                      }
                      aria-label="Folder actions"
                      className="p-1 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <MoreHorizontal className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    if (mode === 'my-files') setCurrentFolderId(folder.id);
                  }}
                  className="text-left w-full"
                >
                  <p className="text-sm font-medium text-slate-900 dark:text-white truncate">
                    {folder.name}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-mono truncate">
                    {folder.path}
                  </p>
                </button>

                {openMenuId === `folder:${folder.id}` && (
                  <div className="absolute right-3 top-11 z-30 w-44 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-lg py-1 text-xs">
                    {mode !== 'trash' ? (
                      <>
                        {mode === 'my-files' && (
                          <button
                            type="button"
                            onClick={() => {
                              setOpenMenuId(null);
                              setCurrentFolderId(folder.id);
                            }}
                            className="w-full px-3 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                          >
                            <Folder className="w-3.5 h-3.5" /> Open
                          </button>
                        )}
                        {canRename && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setOpenMenuId(null);
                                setRenameTarget({ type: 'folder', id: folder.id, name: folder.name });
                                setRenameValue(folder.name);
                              }}
                              className="w-full px-3 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                            >
                              <Pencil className="w-3.5 h-3.5" /> Rename
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                openMoveModal({
                                  fileIds: [],
                                  folderIds: [folder.id],
                                  label: folder.name,
                                })
                              }
                              className="w-full px-3 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                            >
                              <FolderInput className="w-3.5 h-3.5" /> Move
                            </button>
                            <button
                              type="button"
                              onClick={() => handleToggleStar('folder', folder.id, folder.isStarred)}
                              className="w-full px-3 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                            >
                              <Star className="w-3.5 h-3.5" /> {folder.isStarred ? 'Unstar' : 'Star'}
                            </button>
                          </>
                        )}
                        {canDelete && (
                          <button
                            type="button"
                            onClick={() => handleDeleteItem('folder', folder.id, false)}
                            className="w-full px-3 py-2 text-left text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 flex items-center gap-2"
                          >
                            <Trash2 className="w-3.5 h-3.5" /> Move to Trash
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        {canRestore && (
                          <button
                            type="button"
                            onClick={() => handleRestoreItem('folder', folder.id)}
                            className="w-full px-3 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                          >
                            <RotateCcw className="w-3.5 h-3.5" /> Restore
                          </button>
                        )}
                        {canDelete && (
                          <button
                            type="button"
                            onClick={() => handleDeleteItem('folder', folder.id, true)}
                            className="w-full px-3 py-2 text-left text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 flex items-center gap-2"
                          >
                            <Trash2 className="w-3.5 h-3.5" /> Delete Forever
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {files.map((file) => {
            const Icon = getFileIcon(file.mimeType);
            const selected = selectedFileIds.has(file.id);
            return (
              <div
                key={file.id}
                className={`p-4 rounded-xl border bg-white dark:bg-slate-900 space-y-3 relative transition-colors ${
                  selected
                    ? 'border-blue-600 ring-1 ring-blue-600'
                    : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => toggleSelectFile(file.id)}
                      aria-label={`Select file ${file.name}`}
                      className="rounded border-slate-300"
                    />
                    <Icon className="w-5 h-5 text-slate-500" />
                  </label>
                  <div className="flex items-center gap-1">
                    {file.isStarred && <Star className="w-3.5 h-3.5 text-amber-500 fill-amber-500" />}
                    <button
                      type="button"
                      onClick={() =>
                        setOpenMenuId(openMenuId === `file:${file.id}` ? null : `file:${file.id}`)
                      }
                      aria-label="File actions"
                      className="p-1 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <MoreHorizontal className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    if (mode !== 'trash' && canDownload) void handlePreviewFile(file);
                  }}
                  className="text-left w-full"
                >
                  <p className="text-sm font-medium text-slate-900 dark:text-white truncate">
                    {file.name}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    {formatBytes(file.sizeBytes)} · v{file.currentVersion} ·{' '}
                    {file.storageProvider === 'telegram' ? 'Telegram' : 'Staging'}
                  </p>
                </button>

                {openMenuId === `file:${file.id}` && (
                  <FileContextMenu
                    file={file}
                    isTrash={mode === 'trash'}
                    canDownload={canDownload}
                    canRename={canRename}
                    canUpload={canUpload}
                    canDelete={canDelete}
                    canRestore={canRestore}
                    canShare={canShare}
                    onPreview={() => void handlePreviewFile(file)}
                    onDownload={() => void handleDownloadFile(file)}
                    onShare={() => {
                      setOpenMenuId(null);
                      setShareTarget({ type: 'file', id: file.id, name: file.name });
                    }}
                    onVersions={() => {
                      setOpenMenuId(null);
                      setVersionsTarget({
                        id: file.id,
                        name: file.name,
                        currentVersion: file.currentVersion,
                      });
                    }}
                    onRename={() => {
                      setOpenMenuId(null);
                      setRenameTarget({ type: 'file', id: file.id, name: file.name });
                      setRenameValue(file.name);
                    }}
                    onMove={() =>
                      openMoveModal({ fileIds: [file.id], folderIds: [], label: file.name })
                    }
                    onCopy={() => void handleCopyFile(file)}
                    onToggleStar={() => void handleToggleStar('file', file.id, file.isStarred)}
                    onVerify={() => void handleVerifyIntegrity(file)}
                    onDelete={() => void handleDeleteItem('file', file.id, false)}
                    onRestore={() => void handleRestoreItem('file', file.id)}
                    onPurge={() => void handleDeleteItem('file', file.id, true)}
                  />
                )}
              </div>
            );
          })}
        </div>
      ) : (
        /* List View (Dedicated Mobile Cards + Full Desktop Table) */
        <div className="glass-panel rounded-3xl overflow-hidden md:overflow-visible">
          {/* Mobile-Friendly Card List (No horizontal table clipping on phones) */}
          <div className="md:hidden divide-y divide-slate-200/50 dark:divide-white/10">
            {folders.map((folder) => (
              <div key={`m-folder-${folder.id}`} className="p-3.5 space-y-2.5">
                <div className="flex items-center gap-3 min-w-0">
                  <button
                    type="button"
                    onClick={() => {
                      if (mode === 'my-files') setCurrentFolderId(folder.id);
                    }}
                    className="flex-1 min-w-0 flex items-center gap-3 text-left"
                  >
                    <div className="w-10 h-10 rounded-xl bg-blue-600/12 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                      <Folder className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 dark:text-white truncate">
                        {folder.name}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                        Folder · {formatDateTime(folder.updatedAt)}
                      </p>
                    </div>
                  </button>
                  {mode !== 'trash' ? (
                    canRename && (
                      <button
                        type="button"
                        aria-label="Share folder"
                        onClick={() =>
                          setShareTarget({ type: 'folder', id: folder.id, name: folder.name })
                        }
                        className="min-w-[40px] min-h-[40px] rounded-xl text-slate-500 hover:bg-white/60 dark:hover:bg-white/10 flex items-center justify-center shrink-0"
                      >
                        <Share2 className="w-4 h-4" />
                      </button>
                    )
                  ) : (
                    canRestore && (
                      <button
                        type="button"
                        onClick={() => handleRestoreItem('folder', folder.id)}
                        className="min-h-[38px] px-3 text-xs font-medium rounded-xl bg-blue-600 text-white shrink-0"
                      >
                        Restore
                      </button>
                    )
                  )}
                </div>
              </div>
            ))}

            {files.map((file) => {
              const Icon = getFileIcon(file.mimeType);
              return (
                <div key={`m-file-${file.id}`} className="p-3.5 space-y-2.5">
                  <div className="flex items-center gap-3 min-w-0">
                    <button
                      type="button"
                      onClick={() => {
                        if (mode !== 'trash' && canDownload) void handlePreviewFile(file);
                      }}
                      className="flex-1 min-w-0 flex items-center gap-3 text-left"
                    >
                      <div className="w-10 h-10 rounded-xl bg-slate-200/70 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
                        <Icon className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-900 dark:text-white truncate">
                          {file.name}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          {formatBytes(file.sizeBytes)} ·{' '}
                          {file.storageProvider === 'telegram' ? 'Telegram' : 'Staging'}
                        </p>
                      </div>
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    {mode !== 'trash' ? (
                      <>
                        {canDownload && (
                          <button
                            type="button"
                            onClick={() => void handlePreviewFile(file)}
                            className="flex-1 min-h-[42px] px-3 rounded-xl text-xs font-medium bg-white/75 dark:bg-slate-800/80 border border-slate-200/70 dark:border-white/10 text-slate-800 dark:text-white inline-flex items-center justify-center gap-1.5"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>View</span>
                          </button>
                        )}
                        {canDownload && (
                          <button
                            type="button"
                            onClick={() => void handleDownloadFile(file)}
                            className="flex-1 min-h-[42px] px-3 rounded-xl text-xs font-medium bg-blue-600/12 text-blue-700 dark:text-blue-300 inline-flex items-center justify-center gap-1.5"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Download</span>
                          </button>
                        )}
                        {canShare && (
                          <button
                            type="button"
                            aria-label="Share file"
                            onClick={() =>
                              setShareTarget({ type: 'file', id: file.id, name: file.name })
                            }
                            className="min-w-[42px] min-h-[42px] rounded-xl bg-white/75 dark:bg-slate-800/80 border border-slate-200/70 dark:border-white/10 text-slate-700 dark:text-slate-200 inline-flex items-center justify-center"
                          >
                            <Share2 className="w-4 h-4" />
                          </button>
                        )}
                        {canDelete && (
                          <button
                            type="button"
                            aria-label="Move to Trash"
                            onClick={() => void handleDeleteItem('file', file.id, false)}
                            className="min-w-[42px] min-h-[42px] rounded-xl bg-red-500/10 text-red-600 dark:text-red-400 inline-flex items-center justify-center"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        {canRestore && (
                          <button
                            type="button"
                            onClick={() => void handleRestoreItem('file', file.id)}
                            className="flex-1 min-h-[42px] px-3 rounded-xl text-xs font-medium bg-blue-600 text-white inline-flex items-center justify-center gap-1.5"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>Restore</span>
                          </button>
                        )}
                        {canDelete && (
                          <button
                            type="button"
                            onClick={() => void handleDeleteItem('file', file.id, true)}
                            className="flex-1 min-h-[42px] px-3 rounded-xl text-xs font-medium bg-red-600 text-white inline-flex items-center justify-center gap-1.5"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Delete Forever</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                  <th className="py-3 px-4 w-10">
                    <input
                      type="checkbox"
                      aria-label="Select all"
                      checked={
                        folders.length + files.length > 0 &&
                        selectedFolderIds.size === folders.length &&
                        selectedFileIds.size === files.length
                      }
                      onChange={(e) => {
                        if (e.target.checked) {
                          setSelectedFolderIds(new Set(folders.map((f) => f.id)));
                          setSelectedFileIds(new Set(files.map((f) => f.id)));
                        } else {
                          setSelectedFolderIds(new Set());
                          setSelectedFileIds(new Set());
                        }
                      }}
                      className="rounded border-slate-300"
                    />
                  </th>
                  <th className="py-3 px-3 font-medium">Name</th>
                  <th className="py-3 px-3 font-medium">Type / Storage</th>
                  <th className="py-3 px-3 font-medium text-right">Size</th>
                  <th className="py-3 px-3 font-medium text-right">Modified</th>
                  <th className="py-3 px-4 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {folders.map((folder) => (
                  <tr
                    key={folder.id}
                    className="hover:bg-slate-50 dark:hover:bg-slate-800/40 relative"
                  >
                    <td className="py-2.5 px-4">
                      <input
                        type="checkbox"
                        checked={selectedFolderIds.has(folder.id)}
                        onChange={() => toggleSelectFolder(folder.id)}
                        aria-label={`Select folder ${folder.name}`}
                        className="rounded border-slate-300"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <button
                        type="button"
                        onClick={() => {
                          if (mode === 'my-files') setCurrentFolderId(folder.id);
                        }}
                        className="flex items-center gap-2.5 text-left font-medium text-slate-900 dark:text-white hover:text-blue-700 dark:hover:text-blue-400"
                      >
                        <Folder className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                        <span className="truncate max-w-xs">{folder.name}</span>
                        {folder.isStarred && (
                          <Star className="w-3.5 h-3.5 text-amber-500 fill-amber-500 shrink-0" />
                        )}
                      </button>
                    </td>
                    <td className="py-2.5 px-3 text-xs text-slate-500 dark:text-slate-400">
                      Folder
                    </td>
                    <td className="py-2.5 px-3 text-right text-xs font-mono text-slate-400">—</td>
                    <td className="py-2.5 px-3 text-right text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatDateTime(folder.updatedAt)}
                    </td>
                    <td className="py-2.5 px-4 text-right relative">
                      <div className="inline-flex items-center gap-1">
                        {mode === 'trash' ? (
                          <>
                            {canRestore && (
                              <button
                                type="button"
                                onClick={() => handleRestoreItem('folder', folder.id)}
                                className="px-2 py-1 text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline"
                              >
                                Restore
                              </button>
                            )}
                            {canDelete && (
                              <button
                                type="button"
                                onClick={() => handleDeleteItem('folder', folder.id, true)}
                                className="px-2 py-1 text-xs font-medium text-red-600 dark:text-red-400 hover:underline"
                              >
                                Delete
                              </button>
                            )}
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              setOpenMenuId(
                                openMenuId === `folder:${folder.id}` ? null : `folder:${folder.id}`,
                              )
                            }
                            aria-label="Folder actions"
                            className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                          >
                            <MoreHorizontal className="w-4 h-4" />
                          </button>
                        )}
                      </div>

                      {openMenuId === `folder:${folder.id}` && mode !== 'trash' && (
                        <div className="absolute right-4 top-10 z-30 w-44 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-lg py-1 text-xs text-left">
                          {canRename && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  setRenameTarget({
                                    type: 'folder',
                                    id: folder.id,
                                    name: folder.name,
                                  });
                                  setRenameValue(folder.name);
                                }}
                                className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                              >
                                <Pencil className="w-3.5 h-3.5" /> Rename
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  openMoveModal({
                                    fileIds: [],
                                    folderIds: [folder.id],
                                    label: folder.name,
                                  })
                                }
                                className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                              >
                                <FolderInput className="w-3.5 h-3.5" /> Move
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  handleToggleStar('folder', folder.id, folder.isStarred)
                                }
                                className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
                              >
                                <Star className="w-3.5 h-3.5" />{' '}
                                {folder.isStarred ? 'Unstar' : 'Star'}
                              </button>
                            </>
                          )}
                          {canDelete && (
                            <button
                              type="button"
                              onClick={() => handleDeleteItem('folder', folder.id, false)}
                              className="w-full px-3 py-2 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 flex items-center gap-2"
                            >
                              <Trash2 className="w-3.5 h-3.5" /> Move to Trash
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}

                {files.map((file) => {
                  const Icon = getFileIcon(file.mimeType);
                  return (
                    <tr
                      key={file.id}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40 relative"
                    >
                      <td className="py-2.5 px-4">
                        <input
                          type="checkbox"
                          checked={selectedFileIds.has(file.id)}
                          onChange={() => toggleSelectFile(file.id)}
                          aria-label={`Select file ${file.name}`}
                          className="rounded border-slate-300"
                        />
                      </td>
                      <td className="py-2.5 px-3">
                        <button
                          type="button"
                          onClick={() => {
                            if (mode !== 'trash' && canDownload) void handlePreviewFile(file);
                          }}
                          className="flex items-center gap-2.5 text-left font-medium text-slate-900 dark:text-white hover:text-blue-700 dark:hover:text-blue-400"
                        >
                          <Icon className="w-4 h-4 text-slate-400 shrink-0" />
                          <span className="truncate max-w-xs">{file.name}</span>
                          {file.isStarred && (
                            <Star className="w-3.5 h-3.5 text-amber-500 fill-amber-500 shrink-0" />
                          )}
                        </button>
                      </td>
                      <td className="py-2.5 px-3 text-xs text-slate-500 dark:text-slate-400">
                        {file.mimeType}
                        <span className="mx-1.5" aria-hidden="true">·</span>
                        {file.storageProvider === 'telegram' ? 'Telegram' : 'Staging'}
                      </td>
                      <td className="py-2.5 px-3 text-right text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        {formatBytes(file.sizeBytes)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatDateTime(mode === 'trash' ? file.deletedAt : file.updatedAt)}
                      </td>
                      <td className="py-2.5 px-4 text-right relative">
                        <div className="inline-flex items-center gap-1">
                          {mode !== 'trash' && canShare && (
                            <button
                              type="button"
                              onClick={() =>
                                setShareTarget({ type: 'file', id: file.id, name: file.name })
                              }
                              aria-label={`Share ${file.name}`}
                              className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white"
                            >
                              <Share2 className="w-4 h-4" />
                            </button>
                          )}
                          {mode !== 'trash' && canDownload && (
                            <button
                              type="button"
                              onClick={() => void handleDownloadFile(file)}
                              aria-label={`Download ${file.name}`}
                              className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white"
                            >
                              <Download className="w-4 h-4" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              setOpenMenuId(
                                openMenuId === `file:${file.id}` ? null : `file:${file.id}`,
                              )
                            }
                            aria-label="File actions"
                            className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                          >
                            <MoreHorizontal className="w-4 h-4" />
                          </button>
                        </div>

                        {openMenuId === `file:${file.id}` && (
                          <FileContextMenu
                            file={file}
                            isTrash={mode === 'trash'}
                            canDownload={canDownload}
                            canRename={canRename}
                            canUpload={canUpload}
                            canDelete={canDelete}
                            canRestore={canRestore}
                            canShare={canShare}
                            onPreview={() => void handlePreviewFile(file)}
                            onDownload={() => void handleDownloadFile(file)}
                            onShare={() => {
                              setOpenMenuId(null);
                              setShareTarget({ type: 'file', id: file.id, name: file.name });
                            }}
                            onVersions={() => {
                              setOpenMenuId(null);
                              setVersionsTarget({
                                id: file.id,
                                name: file.name,
                                currentVersion: file.currentVersion,
                              });
                            }}
                            onRename={() => {
                              setOpenMenuId(null);
                              setRenameTarget({ type: 'file', id: file.id, name: file.name });
                              setRenameValue(file.name);
                            }}
                            onMove={() =>
                              openMoveModal({
                                fileIds: [file.id],
                                folderIds: [],
                                label: file.name,
                              })
                            }
                            onCopy={() => void handleCopyFile(file)}
                            onToggleStar={() =>
                              void handleToggleStar('file', file.id, file.isStarred)
                            }
                            onVerify={() => void handleVerifyIntegrity(file)}
                            onDelete={() => void handleDeleteItem('file', file.id, false)}
                            onRestore={() => void handleRestoreItem('file', file.id)}
                            onPurge={() => void handleDeleteItem('file', file.id, true)}
                          />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* New Folder Modal */}
      {newFolderOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60">
          <form
            onSubmit={handleCreateFolder}
            className="w-full max-w-sm rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4"
          >
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">
              Create New Folder
            </h2>
            <input
              type="text"
              required
              autoFocus
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder="Folder name (e.g. Q4 Invoices)"
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setNewFolderOpen(false)}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white"
              >
                Create Folder
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Rename Modal */}
      {renameTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60">
          <form
            onSubmit={handleRenameSubmit}
            className="w-full max-w-sm rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4"
          >
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">
              Rename {renameTarget.type === 'folder' ? 'Folder' : 'File'}
            </h2>
            <input
              type="text"
              required
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white"
              >
                Save Name
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Move Modal */}
      {moveTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60">
          <form
            onSubmit={handleMoveConfirm}
            className="w-full max-w-sm rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-4"
          >
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                Move {moveTarget.label}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Select destination folder
              </p>
            </div>
            <select
              value={selectedMoveFolderId}
              onChange={(e) => setSelectedMoveFolderId(e.target.value)}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
            >
              <option value="">/ (Workspace Root)</option>
              {allFoldersForMove.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.path}
                </option>
              ))}
            </select>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setMoveTarget(null)}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white"
              >
                Move Here
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Safe Non-Executable File Preview Modal */}
      {previewState && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75">
          <div className="w-full max-w-4xl max-h-[88vh] rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                  {previewState.file.name}
                </p>
                <p className="text-xs text-slate-500 font-mono tabular-nums">
                  {previewState.file.mimeType} · {formatBytes(previewState.file.sizeBytes)}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleDownloadFile(previewState.file)}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download</span>
                </button>
                <button
                  type="button"
                  onClick={closePreview}
                  aria-label="Close preview"
                  className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto p-6 bg-slate-50 dark:bg-slate-950 flex items-center justify-center">
              {previewState.loading ? (
                <p className="text-xs text-slate-500">Loading preview...</p>
              ) : previewState.unsupported ? (
                <div className="text-center space-y-3 py-10">
                  <FileText className="w-8 h-8 text-slate-400 mx-auto" />
                  <p className="text-sm font-medium text-slate-900 dark:text-white">
                    Inline preview is not supported for this file format
                  </p>
                  <p className="text-xs text-slate-500">
                    Use the Download button above to retrieve this file safely.
                  </p>
                </div>
              ) : previewState.textContent !== null ? (
                <pre className="w-full text-xs font-mono text-slate-800 dark:text-slate-200 whitespace-pre-wrap break-words bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-4 max-h-[65vh] overflow-auto">
                  {previewState.textContent}
                </pre>
              ) : previewState.url && previewState.file.mimeType.startsWith('image/') ? (
                <img
                  src={previewState.url}
                  alt={previewState.file.name}
                  className="max-h-[68vh] max-w-full object-contain rounded-lg"
                />
              ) : previewState.url && previewState.file.mimeType.startsWith('video/') ? (
                <video
                  src={previewState.url}
                  controls
                  playsInline
                  preload="metadata"
                  className="max-h-[68vh] max-w-full rounded-xl bg-black"
                />
              ) : previewState.url && previewState.file.mimeType.startsWith('audio/') ? (
                <audio src={previewState.url} controls preload="metadata" className="w-full max-w-md" />
              ) : previewState.url && previewState.file.mimeType === 'application/pdf' ? (
                <iframe
                  src={previewState.url}
                  title={previewState.file.name}
                  className="w-full h-[68vh] rounded-lg border border-slate-200 dark:border-slate-800"
                />
              ) : null}
            </div>
          </div>
        </div>
      )}
      <ShareModal
        open={Boolean(shareTarget)}
        target={shareTarget}
        workspace={workspace}
        onClose={() => setShareTarget(null)}
      />

      <VersionsModal
        open={Boolean(versionsTarget)}
        file={versionsTarget}
        workspace={workspace}
        onClose={() => setVersionsTarget(null)}
        onUpdated={() => {
          void loadExplorer();
          onStorageMutated();
        }}
      />
    </div>
  );
};

interface FileContextMenuProps {
  file: FileItem;
  isTrash: boolean;
  canDownload: boolean;
  canRename: boolean;
  canUpload: boolean;
  canDelete: boolean;
  canRestore: boolean;
  canShare: boolean;
  onPreview: () => void;
  onDownload: () => void;
  onShare: () => void;
  onVersions: () => void;
  onRename: () => void;
  onMove: () => void;
  onCopy: () => void;
  onToggleStar: () => void;
  onVerify: () => void;
  onDelete: () => void;
  onRestore: () => void;
  onPurge: () => void;
}

const FileContextMenu: React.FC<FileContextMenuProps> = ({
  file,
  isTrash,
  canDownload,
  canRename,
  canUpload,
  canDelete,
  canRestore,
  canShare,
  onPreview,
  onDownload,
  onShare,
  onVersions,
  onRename,
  onMove,
  onCopy,
  onToggleStar,
  onVerify,
  onDelete,
  onRestore,
  onPurge,
}) => (
  <div className="absolute right-4 top-10 z-30 w-48 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-lg py-1 text-xs text-left">
    {!isTrash ? (
      <>
        {canDownload && (
          <>
            <button
              type="button"
              onClick={onPreview}
              className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
            >
              <Eye className="w-3.5 h-3.5" /> Preview
            </button>
            <button
              type="button"
              onClick={onDownload}
              className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
            >
              <Download className="w-3.5 h-3.5" /> Download
            </button>
          </>
        )}
        {canShare && (
          <button
            type="button"
            onClick={onShare}
            className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
          >
            <Share2 className="w-3.5 h-3.5" /> Share
          </button>
        )}
        <button
          type="button"
          onClick={onVersions}
          className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
        >
          <History className="w-3.5 h-3.5" /> Version History (v{file.currentVersion})
        </button>
        {canRename && (
          <>
            <button
              type="button"
              onClick={onRename}
              className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
            >
              <Pencil className="w-3.5 h-3.5" /> Rename
            </button>
            <button
              type="button"
              onClick={onMove}
              className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
            >
              <FolderInput className="w-3.5 h-3.5" /> Move
            </button>
            <button
              type="button"
              onClick={onToggleStar}
              className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
            >
              <Star className="w-3.5 h-3.5" /> {file.isStarred ? 'Unstar' : 'Star'}
            </button>
          </>
        )}
        {canUpload && (
          <button
            type="button"
            onClick={onCopy}
            className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
          >
            <Copy className="w-3.5 h-3.5" /> Copy
          </button>
        )}
        <button
          type="button"
          onClick={onVerify}
          className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
        >
          <ShieldCheck className="w-3.5 h-3.5" /> Verify Integrity
        </button>
        {canDelete && (
          <button
            type="button"
            onClick={onDelete}
            className="w-full px-3 py-2 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 flex items-center gap-2"
          >
            <Trash2 className="w-3.5 h-3.5" /> Move to Trash
          </button>
        )}
      </>
    ) : (
      <>
        {canRestore && (
          <button
            type="button"
            onClick={onRestore}
            className="w-full px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-2"
          >
            <RotateCcw className="w-3.5 h-3.5" /> Restore
          </button>
        )}
        {canDelete && (
          <button
            type="button"
            onClick={onPurge}
            className="w-full px-3 py-2 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 flex items-center gap-2"
          >
            <Trash2 className="w-3.5 h-3.5" /> Delete Forever
          </button>
        )}
      </>
    )}
  </div>
);
