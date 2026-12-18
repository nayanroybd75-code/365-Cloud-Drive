import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Image as ImageIcon,
  Play,
  Film,
  Upload,
  Search,
  Download,
  Star,
  X,
  ChevronLeft,
  ChevronRight,
  Calendar,
} from 'lucide-react';
import {
  apiRequest,
  ApiError,
  fetchAuthenticatedBlob,
  formatBytes,
  formatDateTime,
  uploadFileWithProgress,
} from '../lib/api.ts';
import type { WorkspaceSummary } from '../types/index.ts';

interface GalleryItem {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  storageProvider: string;
  isStarred: boolean;
  createdAt: string;
  updatedAt: string;
  mediaKind: 'photo' | 'video';
  dateKey: string;
  year: string;
}

interface GalleryResponse {
  summary: {
    totalItems: number;
    photoCount: number;
    videoCount: number;
    totalBytes: number;
    years: { year: string; count: number }[];
  };
  items: GalleryItem[];
}

interface GalleryViewProps {
  workspace: WorkspaceSummary;
  onStorageMutated?: () => void;
}

function formatDateHeading(dateKey: string): string {
  const d = new Date(`${dateKey}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateKey;
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(d);
}

export const GalleryView: React.FC<GalleryViewProps> = ({ workspace, onStorageMutated }) => {
  const [filterType, setFilterType] = useState<'all' | 'photos' | 'videos'>('all');
  const [search, setSearch] = useState('');
  const [data, setData] = useState<GalleryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeYear, setActiveYear] = useState<string | null>(null);

  // Authenticated thumbnail blob cache (cleaned up on unmount/workspace switch)
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const thumbUrlsRef = useRef<Record<string, string>>({});

  // Lightbox viewer
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [lightboxMediaUrl, setLightboxMediaUrl] = useState<string | null>(null);
  const [lightboxLoading, setLightboxLoading] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadGallery = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ type: filterType });
      if (search.trim()) params.set('q', search.trim());
      const res = await apiRequest<GalleryResponse>(`/api/v1/files/gallery?${params.toString()}`, {
        tenantId: workspace.id,
      });
      setData(res);
      if (res.summary.years.length > 0 && !activeYear) {
        setActiveYear(res.summary.years[0].year);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load Photo & Video Gallery.');
    } finally {
      setLoading(false);
    }
  }, [workspace.id, filterType, search, activeYear]);

  useEffect(() => {
    void loadGallery();
  }, [workspace.id, filterType, search]);

  // Lazily fetch authenticated image thumbnails for visible photo items
  useEffect(() => {
    if (!data) return;
    let cancelled = false;
    const photosToLoad = data.items
      .filter((i) => i.mediaKind === 'photo' && !thumbUrlsRef.current[i.id])
      .slice(0, 36);

    if (photosToLoad.length === 0) return;

    void (async () => {
      for (const item of photosToLoad) {
        if (cancelled) return;
        try {
          const { blob } = await fetchAuthenticatedBlob({
            fileId: item.id,
            tenantId: workspace.id,
            inline: true,
          });
          if (cancelled) return;
          const url = URL.createObjectURL(blob);
          thumbUrlsRef.current[item.id] = url;
          setThumbUrls((prev) => ({ ...prev, [item.id]: url }));
        } catch {
          // Graceful CSS fallback handles missing/unavailable thumbnail
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [data, workspace.id]);

  // Revoke cached blob URLs on workspace switch or unmount
  useEffect(() => {
    return () => {
      for (const url of Object.values(thumbUrlsRef.current)) {
        URL.revokeObjectURL(url);
      }
      thumbUrlsRef.current = {};
    };
  }, [workspace.id]);

  // Group items chronologically by dateKey
  const groupedByDate = useMemo(() => {
    const items = data?.items ?? [];
    const groups: { dateKey: string; year: string; items: GalleryItem[] }[] = [];
    const map = new Map<string, { dateKey: string; year: string; items: GalleryItem[] }>();
    for (const item of items) {
      let grp = map.get(item.dateKey);
      if (!grp) {
        grp = { dateKey: item.dateKey, year: item.year, items: [] };
        map.set(item.dateKey, grp);
        groups.push(grp);
      }
      grp.items.push(item);
    }
    return groups;
  }, [data]);

  const activeItem =
    activeIndex !== null && data?.items[activeIndex] ? data.items[activeIndex] : null;

  // Load full media for Lightbox (photo or streaming video)
  useEffect(() => {
    if (!activeItem) {
      setLightboxMediaUrl(null);
      return;
    }
    let cancelled = false;
    let createdUrl: string | null = null;

    if (activeItem.mediaKind === 'photo' && thumbUrlsRef.current[activeItem.id]) {
      setLightboxMediaUrl(thumbUrlsRef.current[activeItem.id]);
      setLightboxLoading(false);
      return;
    }

    setLightboxLoading(true);
    void (async () => {
      try {
        const { blob } = await fetchAuthenticatedBlob({
          fileId: activeItem.id,
          tenantId: workspace.id,
          inline: true,
        });
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setLightboxMediaUrl(createdUrl);
      } catch {
        if (!cancelled) setLightboxMediaUrl(null);
      } finally {
        if (!cancelled) setLightboxLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [activeItem, workspace.id]);

  // Keyboard navigation in lightbox
  useEffect(() => {
    if (activeIndex === null || !data) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setActiveIndex(null);
      if (e.key === 'ArrowRight') {
        setActiveIndex((prev) => (prev === null ? null : Math.min(data.items.length - 1, prev + 1)));
      }
      if (e.key === 'ArrowLeft') {
        setActiveIndex((prev) => (prev === null ? null : Math.max(0, prev - 1)));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeIndex, data]);

  const handleUploadMedia = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      for (const file of Array.from(files)) {
        await uploadFileWithProgress({ file, tenantId: workspace.id });
      }
      await loadGallery();
      onStorageMutated?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Media upload failed.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDownload = async (item: GalleryItem) => {
    try {
      const { blob } = await fetchAuthenticatedBlob({
        fileId: item.id,
        tenantId: workspace.id,
        inline: false,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = item.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Download failed.');
    }
  };

  const handleToggleStar = async (item: GalleryItem) => {
    try {
      await apiRequest(`/api/v1/files/${item.id}`, {
        method: 'PATCH',
        tenantId: workspace.id,
        body: { isStarred: !item.isStarred },
      });
      await loadGallery();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update star status.');
    }
  };

  const jumpToYear = (year: string) => {
    setActiveYear(year);
    const el = document.getElementById(`gallery-year-${year}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div className="space-y-6">
      {/* Segmented Header Bar (Inspired by Reference Image 4) */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              ['all', 'Gallery', ImageIcon, data?.summary.totalItems ?? 0],
              ['photos', 'Photos', ImageIcon, data?.summary.photoCount ?? 0],
              ['videos', 'Videos', Play, data?.summary.videoCount ?? 0],
            ] as const
          ).map(([id, label, Icon, count]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilterType(id)}
              className={`px-4 py-2 text-xs font-medium rounded-lg transition-colors inline-flex items-center gap-2 whitespace-nowrap ${
                filterType === id
                  ? 'bg-sky-100 dark:bg-sky-950/70 text-sky-900 dark:text-sky-200 border border-sky-300 dark:border-sky-800'
                  : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{label}</span>
              <span className="font-mono tabular-nums opacity-70">{count}</span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2.5">
          <div className="relative flex-1 md:w-56">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search photos & videos..."
              className="w-full pl-8 pr-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*,video/*"
            multiple
            className="hidden"
            onChange={(e) => void handleUploadMedia(e.target.files)}
          />
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white transition-colors inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>{uploading ? 'Uploading...' : 'Upload Media'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {/* Main Gallery + Right Year Timeline Scrubber */}
      {loading && !data ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <div
              key={n}
              className="aspect-[16/10] rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 animate-pulse"
            />
          ))}
        </div>
      ) : (data?.items.length ?? 0) === 0 ? (
        <div className="py-16 text-center rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
          <ImageIcon className="w-8 h-8 text-slate-400 mx-auto" />
          <h2 className="text-base font-semibold text-slate-900 dark:text-white">
            No photos or videos in this workspace yet
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
            Upload images (JPG, PNG, WebP) or videos (MP4, WebM, MOV) to browse them chronologically
            with instant thumbnails, date timeline scrubbing, and video streaming.
          </p>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white"
          >
            Upload Photos or Videos
          </button>
        </div>
      ) : (
        <div className="flex gap-6 items-start">
          {/* Chronological Date Groups */}
          <div className="flex-1 min-w-0 space-y-8">
            {groupedByDate.map((group) => (
              <section
                key={group.dateKey}
                id={`gallery-year-${group.year}`}
                className="space-y-3 scroll-mt-20"
              >
                <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                    <Calendar className="w-3.5 h-3.5 text-slate-400" />
                    <span>{formatDateHeading(group.dateKey)}</span>
                  </h2>
                  <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {group.items.length} {group.items.length === 1 ? 'item' : 'items'}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
                  {group.items.map((item) => {
                    const globalIdx = data!.items.findIndex((x) => x.id === item.id);
                    const thumb = thumbUrls[item.id];
                    return (
                      <div
                        key={item.id}
                        onClick={() => setActiveIndex(globalIdx)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') setActiveIndex(globalIdx);
                        }}
                        className="group relative aspect-[16/10] rounded-2xl overflow-hidden bg-slate-900 border border-slate-200 dark:border-slate-800 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                      >
                        {item.mediaKind === 'photo' && thumb ? (
                          <img
                            src={thumb}
                            alt={item.name}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                          />
                        ) : (
                          <div className="w-full h-full bg-gradient-to-br from-slate-800 via-slate-900 to-slate-950 flex flex-col items-center justify-center gap-2 text-slate-300">
                            {item.mediaKind === 'video' ? (
                              <div className="w-12 h-12 rounded-full bg-white/15 border border-white/25 flex items-center justify-center group-hover:bg-white/25 transition-colors">
                                <Play className="w-5 h-5 text-white ml-0.5" />
                              </div>
                            ) : (
                              <ImageIcon className="w-8 h-8 text-slate-500" />
                            )}
                            <span className="text-xs text-slate-400 truncate max-w-[80%]">
                              {item.mediaKind === 'video' ? 'Stream Video' : item.name}
                            </span>
                          </div>
                        )}

                        {/* Measured Scrim Overlay */}
                        <div className="absolute inset-x-0 bottom-0 p-3 bg-gradient-to-t from-black/80 via-black/40 to-transparent flex items-end justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-xs font-medium text-white truncate">{item.name}</p>
                            <p className="text-[11px] text-slate-300 font-mono tabular-nums">
                              {formatBytes(item.sizeBytes)} ·{' '}
                              {item.mediaKind === 'video' ? 'Video' : 'Photo'} ·{' '}
                              {item.storageProvider === 'telegram' ? 'Telegram' : 'Staging'}
                            </p>
                          </div>
                          {item.mediaKind === 'video' && (
                            <Film className="w-4 h-4 text-sky-300 shrink-0" />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>

          {/* Sticky Right Year Timeline Scrubber (Inspired by Reference Image 4) */}
          {(data?.summary.years.length ?? 0) > 0 && (
            <aside className="hidden lg:flex flex-col items-center gap-2 sticky top-24 w-16 shrink-0 py-2">
              {data!.summary.years.map((y) => (
                <button
                  key={y.year}
                  type="button"
                  onClick={() => jumpToYear(y.year)}
                  className={`px-2.5 py-1 text-xs font-mono tabular-nums rounded-md transition-colors ${
                    activeYear === y.year
                      ? 'bg-sky-600 text-white font-semibold'
                      : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {y.year}
                </button>
              ))}
              <div className="flex flex-col items-center gap-1.5 mt-2">
                {Array.from({ length: 12 }).map((_, i) => (
                  <span
                    key={i}
                    className={`block h-0.5 rounded-full ${
                      i === 0
                        ? 'w-5 bg-sky-500'
                        : 'w-2.5 bg-slate-300 dark:bg-slate-700'
                    }`}
                  />
                ))}
              </div>
            </aside>
          )}
        </div>
      )}

      {/* Lightbox & Video Streaming Modal */}
      {activeItem && (
        <div className="fixed inset-0 z-50 bg-slate-950/92 flex flex-col">
          <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between gap-4 text-white">
            <div className="min-w-0">
              <p className="text-sm font-semibold truncate">{activeItem.name}</p>
              <p className="text-xs text-slate-400 font-mono tabular-nums">
                {formatBytes(activeItem.sizeBytes)} · {formatDateTime(activeItem.createdAt)} ·{' '}
                {activeItem.storageProvider === 'telegram' ? 'Telegram Storage' : 'Local Staging'}
              </p>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void handleToggleStar(activeItem)}
                className="p-2 rounded-lg hover:bg-slate-800 text-slate-300"
                aria-label="Toggle star"
              >
                <Star
                  className={`w-4 h-4 ${
                    activeItem.isStarred ? 'fill-amber-400 text-amber-400' : ''
                  }`}
                />
              </button>
              <button
                type="button"
                onClick={() => void handleDownload(activeItem)}
                className="px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-800 hover:bg-slate-700 text-white inline-flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveIndex(null)}
                aria-label="Close gallery viewer"
                className="p-2 rounded-lg hover:bg-slate-800 text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="flex-1 relative flex items-center justify-center p-6 overflow-hidden">
            {activeIndex !== null && activeIndex > 0 && (
              <button
                type="button"
                onClick={() => setActiveIndex(activeIndex - 1)}
                aria-label="Previous media"
                className="absolute left-4 z-10 p-2.5 rounded-full bg-slate-900/80 border border-slate-700 text-white hover:bg-slate-800"
              >
                <ChevronLeft className="w-5 h-5" />
              </button>
            )}

            {lightboxLoading ? (
              <p className="text-xs text-slate-400">Loading stream...</p>
            ) : lightboxMediaUrl ? (
              activeItem.mediaKind === 'video' ? (
                <video
                  key={activeItem.id}
                  src={lightboxMediaUrl}
                  controls
                  autoPlay
                  className="max-h-[78vh] max-w-full rounded-xl shadow-2xl"
                />
              ) : (
                <img
                  src={lightboxMediaUrl}
                  alt={activeItem.name}
                  referrerPolicy="no-referrer"
                  className="max-h-[78vh] max-w-full rounded-xl object-contain"
                />
              )
            ) : (
              <p className="text-xs text-slate-400">Unable to stream this media file.</p>
            )}

            {activeIndex !== null && data && activeIndex < data.items.length - 1 && (
              <button
                type="button"
                onClick={() => setActiveIndex(activeIndex + 1)}
                aria-label="Next media"
                className="absolute right-4 z-10 p-2.5 rounded-full bg-slate-900/80 border border-slate-700 text-white hover:bg-slate-800"
              >
                <ChevronRight className="w-5 h-5" />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
