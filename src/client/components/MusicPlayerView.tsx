import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  Compass,
  Disc3,
  Film,
  ListMusic,
  Loader2,
  Music,
  Pause,
  Play,
  Plus,
  Repeat,
  Search,
  Shuffle,
  SkipBack,
  SkipForward,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  apiRequest,
  ApiError,
  createDownloadTicketUrl,
  formatBytes,
  uploadFileWithProgress,
} from '../lib/api.ts';
import type { WorkspaceSummary } from '../types/index.ts';

interface MusicPlayerViewProps {
  workspace: WorkspaceSummary;
  onStorageMutated: () => void;
}

interface CloudMediaFile {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  storageProvider: string;
  updatedAt: string;
}

interface AudiusTrack {
  id: string;
  title: string;
  artist: string;
  artistHandle?: string | null;
  genre: string;
  durationSec: number;
  playCount: number;
  artworkUrl: string | null;
  streamUrl: string;
}

interface AudiusPlaylist {
  id: string;
  title: string;
  isAlbum: boolean;
  artist: string;
  trackCount: number;
  artworkUrl: string | null;
}

interface PlayableTrack {
  key: string;
  source: 'audius' | 'cloud';
  id: string;
  title: string;
  artist: string;
  genre?: string;
  artworkUrl?: string | null;
  streamUrl?: string;
  fileId?: string;
  sizeBytes?: number;
  durationSec?: number;
  storageProvider?: string;
}

interface CustomPlaylist {
  id: string;
  name: string;
  tracks: PlayableTrack[];
  createdAt: string;
}

const AUDIO_EXT_RE = /\.(mp3|m4a|wav|flac|ogg|aac|opus|m4b|wma)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|webm|mkv|m4v|avi|3gp)$/i;

const GENRES = [
  'All',
  'Electronic',
  'Pop',
  'Hip-Hop/Rap',
  'Lo-Fi',
  'Acoustic',
  'Ambient',
  'Rock',
  'R&B/Soul',
] as const;

function formatSeconds(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function stripExtension(name: string): string {
  return name.replace(/\.[^.]+$/, '');
}

function audiusToPlayable(track: AudiusTrack): PlayableTrack {
  return {
    key: `audius:${track.id}`,
    source: 'audius',
    id: track.id,
    title: track.title,
    artist: track.artist,
    genre: track.genre,
    artworkUrl: track.artworkUrl,
    streamUrl: track.streamUrl,
    durationSec: track.durationSec,
  };
}

function cloudToPlayable(file: CloudMediaFile): PlayableTrack {
  return {
    key: `cloud:${file.id}`,
    source: 'cloud',
    id: file.id,
    fileId: file.id,
    title: stripExtension(file.name),
    artist: file.storageProvider === 'telegram' ? 'Telegram Cloud' : 'Cloud Drive',
    sizeBytes: file.sizeBytes,
    storageProvider: file.storageProvider,
  };
}

interface ArtworkThumbProps {
  src?: string | null;
  alt: string;
  sizeClass?: string;
  spinning?: boolean;
  icon?: 'disc' | 'music' | 'album';
}

const ArtworkThumb: React.FC<ArtworkThumbProps> = ({
  src,
  alt,
  sizeClass = 'w-11 h-11 rounded-xl',
  spinning = false,
  icon = 'music',
}) => {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (src && !failed) {
    return (
      <img
        src={src}
        alt={alt}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={`${sizeClass} object-cover shrink-0 bg-slate-200 dark:bg-slate-800`}
      />
    );
  }

  return (
    <div
      className={`${sizeClass} bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shrink-0 shadow-xs ${
        spinning ? 'animate-spin' : ''
      }`}
      style={spinning ? { animationDuration: '9s' } : undefined}
    >
      {icon === 'disc' ? (
        <Disc3 className="w-1/2 h-1/2" />
      ) : icon === 'album' ? (
        <ListMusic className="w-1/2 h-1/2" />
      ) : (
        <Music className="w-1/2 h-1/2" />
      )}
    </div>
  );
};

export const MusicPlayerView: React.FC<MusicPlayerViewProps> = ({
  workspace,
  onStorageMutated,
}) => {
  const [activeTab, setActiveTab] = useState<'discover' | 'cloud' | 'videos'>('discover');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Discover (Audius) state
  const [discoverQuery, setDiscoverQuery] = useState('');
  const [activeSearchQuery, setActiveSearchQuery] = useState('');
  const [selectedGenre, setSelectedGenre] = useState<string>('All');
  const [discoverTracks, setDiscoverTracks] = useState<AudiusTrack[]>([]);
  const [discoverPlaylists, setDiscoverPlaylists] = useState<AudiusPlaylist[]>([]);
  const [discoverLoading, setDiscoverLoading] = useState(true);
  const [openedAlbum, setOpenedAlbum] = useState<AudiusPlaylist | null>(null);
  const [openedAlbumTracks, setOpenedAlbumTracks] = useState<AudiusTrack[]>([]);
  const [albumLoading, setAlbumLoading] = useState(false);

  // Cloud Media (Telegram Audio + Video) state
  const [cloudAudioFiles, setCloudAudioFiles] = useState<CloudMediaFile[]>([]);
  const [cloudVideoFiles, setCloudVideoFiles] = useState<CloudMediaFile[]>([]);
  const [cloudLoading, setCloudLoading] = useState(true);
  const [cloudSearch, setCloudSearch] = useState('');
  const [videoSearch, setVideoSearch] = useState('');
  const [uploadingAudio, setUploadingAudio] = useState(false);
  const [uploadingVideo, setUploadingVideo] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);

  // Custom Playlists state (localStorage per workspace)
  const playlistStorageKey = `cd365_music_playlists_${workspace.id}`;
  const [playlists, setPlaylists] = useState<CustomPlaylist[]>(() => {
    if (typeof window === 'undefined') return [];
    try {
      const raw = window.localStorage.getItem(playlistStorageKey);
      return raw ? (JSON.parse(raw) as CustomPlaylist[]) : [];
    } catch {
      return [];
    }
  });
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [pickerTrack, setPickerTrack] = useState<PlayableTrack | null>(null);

  // Unified Audio Player state
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioBlobUrlRef = useRef<string | null>(null);
  const audioFileInputRef = useRef<HTMLInputElement | null>(null);
  const videoFileInputRef = useRef<HTMLInputElement | null>(null);

  const [queue, setQueue] = useState<PlayableTrack[]>([]);
  const [currentTrack, setCurrentTrack] = useState<PlayableTrack | null>(null);
  const [loadingTrackKey, setLoadingTrackKey] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(0.9);

  // Cloud Video Player state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoBlobUrlRef = useRef<string | null>(null);
  const [activeVideo, setActiveVideo] = useState<CloudMediaFile | null>(null);
  const [activeVideoUrl, setActiveVideoUrl] = useState<string | null>(null);
  const [loadingVideoId, setLoadingVideoId] = useState<string | null>(null);

  // Sync playlists when workspace changes
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(playlistStorageKey);
      setPlaylists(raw ? (JSON.parse(raw) as CustomPlaylist[]) : []);
    } catch {
      setPlaylists([]);
    }
    setSelectedPlaylistId(null);
  }, [playlistStorageKey]);

  const persistPlaylists = useCallback(
    (next: CustomPlaylist[]) => {
      setPlaylists(next);
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(playlistStorageKey, JSON.stringify(next));
      }
    },
    [playlistStorageKey],
  );

  // Cleanup Blob URLs on unmount
  useEffect(() => {
    return () => {
      if (audioBlobUrlRef.current) {
        URL.revokeObjectURL(audioBlobUrlRef.current);
        audioBlobUrlRef.current = null;
      }
      if (videoBlobUrlRef.current) {
        URL.revokeObjectURL(videoBlobUrlRef.current);
        videoBlobUrlRef.current = null;
      }
    };
  }, []);

  // Load Discover Trending / Genre tracks & playlists
  const loadTrendingCatalog = useCallback(async (genre: string) => {
    setDiscoverLoading(true);
    setError(null);
    try {
      const genreParam = genre && genre !== 'All' ? `&genre=${encodeURIComponent(genre)}` : '';
      const [tracksRes, playlistsRes] = await Promise.all([
        apiRequest<{ tracks: AudiusTrack[] }>(`/api/v1/music/trending?limit=24${genreParam}`),
        apiRequest<{ playlists: AudiusPlaylist[] }>('/api/v1/music/playlists/trending?limit=12'),
      ]);
      setDiscoverTracks(tracksRes.tracks || []);
      setDiscoverPlaylists(playlistsRes.playlists || []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load ad-free music catalog.');
    } finally {
      setDiscoverLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!activeSearchQuery) {
      void loadTrendingCatalog(selectedGenre);
    }
  }, [activeSearchQuery, loadTrendingCatalog, selectedGenre]);

  const handleDiscoverSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = discoverQuery.trim();
    setOpenedAlbum(null);
    if (!q) {
      setActiveSearchQuery('');
      return;
    }
    setActiveSearchQuery(q);
    setDiscoverLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ tracks: AudiusTrack[]; playlists: AudiusPlaylist[] }>(
        `/api/v1/music/search?q=${encodeURIComponent(q)}&limit=24`,
      );
      setDiscoverTracks(res.tracks || []);
      setDiscoverPlaylists(res.playlists || []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Music search failed.');
    } finally {
      setDiscoverLoading(false);
    }
  };

  const handleClearSearch = () => {
    setDiscoverQuery('');
    setActiveSearchQuery('');
    setOpenedAlbum(null);
  };

  const handleOpenAlbum = async (album: AudiusPlaylist) => {
    setOpenedAlbum(album);
    setOpenedAlbumTracks([]);
    setAlbumLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ tracks: AudiusTrack[] }>(
        `/api/v1/music/playlists/${encodeURIComponent(album.id)}/tracks`,
      );
      setOpenedAlbumTracks(res.tracks || []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to open album tracks.');
    } finally {
      setAlbumLoading(false);
    }
  };

  // Load Telegram Cloud Audio & Video library
  const loadCloudMedia = useCallback(async () => {
    setCloudLoading(true);
    try {
      const res = await apiRequest<{ files: CloudMediaFile[] }>(
        '/api/v1/files?recent=true&limit=100',
        { tenantId: workspace.id },
      );
      const files = res.files || [];
      setCloudAudioFiles(
        files.filter((f) => f.mimeType.startsWith('audio/') || AUDIO_EXT_RE.test(f.name)),
      );
      setCloudVideoFiles(
        files.filter((f) => f.mimeType.startsWith('video/') || VIDEO_EXT_RE.test(f.name)),
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load Telegram cloud media.');
    } finally {
      setCloudLoading(false);
    }
  }, [workspace.id]);

  useEffect(() => {
    void loadCloudMedia();
  }, [loadCloudMedia]);

  // Unified Audio Playback
  const playTrack = useCallback(
    async (track: PlayableTrack, sourceQueue?: PlayableTrack[]) => {
      setError(null);
      setLoadingTrackKey(track.key);
      if (sourceQueue && sourceQueue.length > 0) {
        setQueue(sourceQueue);
      }

      // Pause video if playing
      if (videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }

      try {
        let playbackSrc = '';
        if (track.source === 'audius' && track.streamUrl) {
          if (audioBlobUrlRef.current) {
            URL.revokeObjectURL(audioBlobUrlRef.current);
            audioBlobUrlRef.current = null;
          }
          playbackSrc = track.streamUrl;
        } else if (track.source === 'cloud' && track.fileId) {
          if (audioBlobUrlRef.current) {
            URL.revokeObjectURL(audioBlobUrlRef.current);
            audioBlobUrlRef.current = null;
          }
          const ticket = await createDownloadTicketUrl({
            fileId: track.fileId,
            tenantId: workspace.id,
            inline: true,
          });
          playbackSrc = ticket.url;
        } else {
          throw new Error('Track stream source is unavailable.');
        }

        setCurrentTrack(track);
        setCurrentTime(0);
        setDuration(track.durationSec || 0);

        const audio = audioRef.current;
        if (audio) {
          audio.src = playbackSrc;
          audio.volume = muted ? 0 : volume;
          await audio.play();
          setIsPlaying(true);
        }

        if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: track.title,
            artist: track.artist,
            album: track.source === 'audius' ? '365 Cloud Drive · Ad-Free Music' : 'Telegram Cloud Music',
            artwork: track.artworkUrl
              ? [{ src: track.artworkUrl, sizes: '480x480', type: 'image/jpeg' }]
              : undefined,
          });
        }
      } catch (err) {
        setError(
          err instanceof ApiError
            ? err.message
            : 'Unable to start audio playback. Please try another track.',
        );
      } finally {
        setLoadingTrackKey(null);
      }
    },
    [muted, volume, workspace.id],
  );

  const playStep = useCallback(
    (direction: 1 | -1) => {
      const list =
        queue.length > 0
          ? queue
          : discoverTracks.length > 0
            ? discoverTracks.map(audiusToPlayable)
            : cloudAudioFiles.map(cloudToPlayable);
      if (list.length === 0) return;

      if (shuffle && list.length > 1) {
        const candidates = list.filter((t) => t.key !== currentTrack?.key);
        const pick = candidates[Math.floor(Math.random() * candidates.length)];
        if (pick) void playTrack(pick, list);
        return;
      }

      const idx = list.findIndex((t) => t.key === currentTrack?.key);
      const nextIdx = idx < 0 ? 0 : (idx + direction + list.length) % list.length;
      const nextTrack = list[nextIdx];
      if (nextTrack) void playTrack(nextTrack, list);
    },
    [cloudAudioFiles, currentTrack?.key, discoverTracks, playTrack, queue, shuffle],
  );

  // Lock-screen / hardware media keys
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    navigator.mediaSession.setActionHandler('play', () => {
      void audioRef.current?.play();
      setIsPlaying(true);
    });
    navigator.mediaSession.setActionHandler('pause', () => {
      audioRef.current?.pause();
      setIsPlaying(false);
    });
    navigator.mediaSession.setActionHandler('nexttrack', () => playStep(1));
    navigator.mediaSession.setActionHandler('previoustrack', () => playStep(-1));
  }, [playStep]);

  const togglePlayPause = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!currentTrack) {
      const fallbackList =
        discoverTracks.length > 0
          ? discoverTracks.map(audiusToPlayable)
          : cloudAudioFiles.map(cloudToPlayable);
      if (fallbackList[0]) {
        await playTrack(fallbackList[0], fallbackList);
      }
      return;
    }
    if (isPlaying) {
      audio.pause();
      setIsPlaying(false);
    } else {
      await audio.play();
      setIsPlaying(true);
    }
  };

  // Cloud Video Playback
  const playCloudVideo = async (file: CloudMediaFile) => {
    setError(null);
    setLoadingVideoId(file.id);

    // Pause background audio when starting video
    if (audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
      setIsPlaying(false);
    }

    try {
      if (videoBlobUrlRef.current) {
        URL.revokeObjectURL(videoBlobUrlRef.current);
        videoBlobUrlRef.current = null;
      }
      const ticket = await createDownloadTicketUrl({
        fileId: file.id,
        tenantId: workspace.id,
        inline: true,
      });
      setActiveVideo(file);
      setActiveVideoUrl(ticket.url);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to stream this cloud video.');
    } finally {
      setLoadingVideoId(null);
    }
  };

  // Upload Handlers
  const handleUploadFiles = async (files: FileList | null, kind: 'audio' | 'video') => {
    if (!files || files.length === 0) return;
    setError(null);
    setNotice(null);
    if (kind === 'audio') setUploadingAudio(true);
    else setUploadingVideo(true);
    setUploadProgress(0);
    try {
      for (const file of Array.from(files)) {
        await uploadFileWithProgress({
          file,
          tenantId: workspace.id,
          onProgress: (pct) => setUploadProgress(pct),
        });
      }
      await loadCloudMedia();
      onStorageMutated();
      setNotice(
        kind === 'audio'
          ? 'Audio uploaded to your Telegram Cloud Music library.'
          : 'Video uploaded to your Telegram Cloud Video hub.',
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Failed to upload ${kind} file.`);
    } finally {
      setUploadingAudio(false);
      setUploadingVideo(false);
      setUploadProgress(0);
      if (audioFileInputRef.current) audioFileInputRef.current.value = '';
      if (videoFileInputRef.current) videoFileInputRef.current.value = '';
    }
  };

  // Custom Playlist actions
  const handleCreatePlaylist = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newPlaylistName.trim();
    if (!trimmed) return;
    const created: CustomPlaylist = {
      id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: trimmed,
      tracks: pickerTrack ? [pickerTrack] : [],
      createdAt: new Date().toISOString(),
    };
    persistPlaylists([created, ...playlists]);
    setNewPlaylistName('');
    if (pickerTrack) {
      setNotice(`Saved "${pickerTrack.title}" to "${created.name}".`);
      setPickerTrack(null);
    } else {
      setSelectedPlaylistId(created.id);
    }
  };

  const handleAddTrackToPlaylist = (playlistId: string, track: PlayableTrack) => {
    const next = playlists.map((pl) => {
      if (pl.id !== playlistId) return pl;
      if (pl.tracks.some((t) => t.key === track.key)) return pl;
      return { ...pl, tracks: [...pl.tracks, track] };
    });
    persistPlaylists(next);
    const targetName = playlists.find((p) => p.id === playlistId)?.name || 'playlist';
    setNotice(`Added "${track.title}" to "${targetName}".`);
    setPickerTrack(null);
  };

  const handleRemoveTrackFromPlaylist = (playlistId: string, trackKey: string) => {
    const next = playlists.map((pl) =>
      pl.id === playlistId ? { ...pl, tracks: pl.tracks.filter((t) => t.key !== trackKey) } : pl,
    );
    persistPlaylists(next);
  };

  const handleDeletePlaylist = (playlistId: string) => {
    persistPlaylists(playlists.filter((pl) => pl.id !== playlistId));
    if (selectedPlaylistId === playlistId) {
      setSelectedPlaylistId(null);
    }
  };

  const filteredCloudAudio = useMemo(() => {
    const q = cloudSearch.trim().toLowerCase();
    if (!q) return cloudAudioFiles;
    return cloudAudioFiles.filter((f) => f.name.toLowerCase().includes(q));
  }, [cloudAudioFiles, cloudSearch]);

  const filteredCloudVideos = useMemo(() => {
    const q = videoSearch.trim().toLowerCase();
    if (!q) return cloudVideoFiles;
    return cloudVideoFiles.filter((f) => f.name.toLowerCase().includes(q));
  }, [cloudVideoFiles, videoSearch]);

  const selectedPlaylist = playlists.find((p) => p.id === selectedPlaylistId) ?? null;

  return (
    <div className="space-y-6">
      {/* Unified HTML5 Audio Element */}
      <audio
        ref={audioRef}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          if (Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0) {
            setDuration(e.currentTarget.duration);
          }
        }}
        onEnded={() => {
          if (repeat && audioRef.current) {
            audioRef.current.currentTime = 0;
            void audioRef.current.play();
          } else {
            playStep(1);
          }
        }}
        onPause={() => setIsPlaying(false)}
        onPlay={() => setIsPlaying(true)}
      />

      {/* Header + 3-Way Segmented Switcher */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Ad-Free Music &amp; Media Hub
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Stream songs, albums &amp; playlists ad-free or play your Telegram cloud audio and videos
          </p>
        </div>

        <div className="grid grid-cols-3 sm:inline-flex items-center gap-1 p-1 rounded-2xl glass-panel w-full sm:w-auto shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('discover')}
            className={`min-h-[44px] sm:min-h-[40px] px-3 sm:px-3.5 text-xs font-medium rounded-xl transition-colors inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
              activeTab === 'discover'
                ? 'bg-blue-600 text-white shadow-xs'
                : 'text-slate-700 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/5'
            }`}
          >
            <Compass className="w-3.5 h-3.5 shrink-0" />
            <span>Discover</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('cloud')}
            className={`min-h-[44px] sm:min-h-[40px] px-3 sm:px-3.5 text-xs font-medium rounded-xl transition-colors inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
              activeTab === 'cloud'
                ? 'bg-blue-600 text-white shadow-xs'
                : 'text-slate-700 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/5'
            }`}
          >
            <Music className="w-3.5 h-3.5 shrink-0" />
            <span>Cloud Audio</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('videos')}
            className={`min-h-[44px] sm:min-h-[40px] px-3 sm:px-3.5 text-xs font-medium rounded-xl transition-colors inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
              activeTab === 'videos'
                ? 'bg-blue-600 text-white shadow-xs'
                : 'text-slate-700 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/5'
            }`}
          >
            <Film className="w-3.5 h-3.5 shrink-0" />
            <span>Cloud Videos</span>
          </button>
        </div>
      </div>

      {/* Feedback Alerts */}
      {error && (
        <div
          role="alert"
          className="p-3.5 rounded-2xl bg-red-500/10 border border-red-500/25 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3"
        >
          <span>{error}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setError(null)}
            className="p-1 rounded-lg hover:bg-red-500/15"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {notice && (
        <div className="p-3.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-800 dark:text-emerald-300 flex items-center justify-between gap-3">
          <span className="inline-flex items-center gap-2">
            <Check className="w-4 h-4 shrink-0" />
            {notice}
          </span>
          <button
            type="button"
            aria-label="Dismiss message"
            onClick={() => setNotice(null)}
            className="p-1 rounded-lg hover:bg-emerald-500/15"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Unified Now Playing Glass Deck (Visible on Discover & My Cloud Music tabs) */}
      {activeTab !== 'videos' && (
        <section className="glass-panel rounded-3xl p-5 sm:p-6 space-y-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="flex items-center gap-3.5 min-w-0">
              <ArtworkThumb
                src={currentTrack?.artworkUrl}
                alt={currentTrack?.title || 'Now Playing'}
                sizeClass="w-14 h-14 rounded-2xl"
                spinning={!currentTrack?.artworkUrl && isPlaying}
                icon="disc"
              />
              <div className="min-w-0">
                <p className="text-[11px] font-medium text-blue-700 dark:text-blue-400">
                  {currentTrack
                    ? currentTrack.source === 'audius'
                      ? 'Ad-Free Music Stream'
                      : 'Ad-Free Telegram Cloud Audio'
                    : 'Ready to Stream — Zero Ads'}
                </p>
                <h2 className="text-base font-semibold text-slate-900 dark:text-white truncate">
                  {currentTrack ? currentTrack.title : 'Pick any song, album, or cloud track'}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  {currentTrack
                    ? `${currentTrack.artist}${
                        currentTrack.sizeBytes ? ` · ${formatBytes(currentTrack.sizeBytes)}` : ''
                      }`
                    : 'Background & lock-screen playback supported on iPhone, Android & Windows'}
                </p>
              </div>
            </div>

            {/* Playback Controls */}
            <div className="flex items-center justify-between md:justify-end gap-2">
              <button
                type="button"
                aria-label="Shuffle"
                onClick={() => setShuffle((prev) => !prev)}
                className={`min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center transition-colors ${
                  shuffle
                    ? 'bg-blue-600/15 text-blue-700 dark:text-blue-300'
                    : 'text-slate-500 hover:bg-white/60 dark:hover:bg-white/5'
                }`}
              >
                <Shuffle className="w-4 h-4" />
              </button>

              <button
                type="button"
                aria-label="Previous track"
                onClick={() => playStep(-1)}
                className="min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white/60 dark:hover:bg-white/10"
              >
                <SkipBack className="w-5 h-5" />
              </button>

              <button
                type="button"
                aria-label={isPlaying ? 'Pause' : 'Play'}
                onClick={() => void togglePlayPause()}
                className="w-12 h-12 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white flex items-center justify-center shadow-md shadow-blue-600/25 transition-transform active:scale-95 shrink-0"
              >
                {loadingTrackKey ? (
                  <Loader2 className="w-5 h-5 animate-spin" />
                ) : isPlaying ? (
                  <Pause className="w-5 h-5" />
                ) : (
                  <Play className="w-5 h-5 ml-0.5" />
                )}
              </button>

              <button
                type="button"
                aria-label="Next track"
                onClick={() => playStep(1)}
                className="min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white/60 dark:hover:bg-white/10"
              >
                <SkipForward className="w-5 h-5" />
              </button>

              <button
                type="button"
                aria-label="Repeat"
                onClick={() => setRepeat((prev) => !prev)}
                className={`min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center transition-colors ${
                  repeat
                    ? 'bg-blue-600/15 text-blue-700 dark:text-blue-300'
                    : 'text-slate-500 hover:bg-white/60 dark:hover:bg-white/5'
                }`}
              >
                <Repeat className="w-4 h-4" />
              </button>

              {/* Volume on desktop */}
              <div className="hidden sm:flex items-center gap-2 pl-2 ml-1 border-l border-slate-200/60 dark:border-white/10">
                <button
                  type="button"
                  aria-label={muted ? 'Unmute' : 'Mute'}
                  onClick={() => {
                    const nextMuted = !muted;
                    setMuted(nextMuted);
                    if (audioRef.current) audioRef.current.volume = nextMuted ? 0 : volume;
                  }}
                  className="min-w-[38px] min-h-[38px] rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/10"
                >
                  {muted || volume === 0 ? (
                    <VolumeX className="w-4 h-4" />
                  ) : (
                    <Volume2 className="w-4 h-4" />
                  )}
                </button>
                <input
                  type="range"
                  aria-label="Volume"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setVolume(v);
                    setMuted(v === 0);
                    if (audioRef.current) audioRef.current.volume = v;
                  }}
                  className="w-20 accent-blue-600 cursor-pointer"
                />
              </div>
            </div>
          </div>

          {/* Seek Scrubber */}
          <div className="space-y-1">
            <input
              type="range"
              aria-label="Seek track position"
              min={0}
              max={duration || 100}
              value={Math.min(currentTime, duration || 100)}
              onChange={(e) => {
                const val = Number(e.target.value);
                setCurrentTime(val);
                if (audioRef.current) audioRef.current.currentTime = val;
              }}
              className="w-full accent-blue-600 cursor-pointer"
            />
            <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
              <span>{formatSeconds(currentTime)}</span>
              <span>{formatSeconds(duration)}</span>
            </div>
          </div>
        </section>
      )}

      {/* TAB 1: DISCOVER AD-FREE MUSIC (AUDIUS) */}
      {activeTab === 'discover' && (
        <div className="space-y-6">
          {/* Search + Genre Filter Bar */}
          <section className="glass-panel rounded-3xl p-4 sm:p-5 space-y-3.5">
            <form onSubmit={handleDiscoverSearch} className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={discoverQuery}
                  onChange={(e) => setDiscoverQuery(e.target.value)}
                  placeholder="Search songs, artists, albums or playlists..."
                  className="w-full min-h-[44px] pl-10 pr-10 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
                {(discoverQuery || activeSearchQuery) && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={handleClearSearch}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
              <button
                type="submit"
                className="min-h-[44px] px-5 text-xs font-medium rounded-2xl bg-blue-600 hover:bg-blue-700 text-white transition-colors whitespace-nowrap"
              >
                Search
              </button>
            </form>

            {!activeSearchQuery && (
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                {GENRES.map((genre) => {
                  const active = selectedGenre === genre;
                  return (
                    <button
                      key={genre}
                      type="button"
                      onClick={() => {
                        setSelectedGenre(genre);
                        setOpenedAlbum(null);
                      }}
                      className={`min-h-[36px] px-3.5 text-xs font-medium rounded-xl transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-blue-600 text-white shadow-xs'
                          : 'bg-white/60 dark:bg-slate-900/50 text-slate-700 dark:text-slate-300 border border-white/60 dark:border-white/10 hover:bg-white dark:hover:bg-slate-800'
                      }`}
                    >
                      {genre}
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* Opened Album / Playlist Detail View */}
          {openedAlbum && (
            <section className="glass-panel rounded-3xl overflow-hidden">
              <div className="p-5 border-b border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3.5 min-w-0">
                  <button
                    type="button"
                    aria-label="Back to catalog"
                    onClick={() => setOpenedAlbum(null)}
                    className="min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/10 shrink-0"
                  >
                    <ChevronLeft className="w-5 h-5" />
                  </button>
                  <ArtworkThumb
                    src={openedAlbum.artworkUrl}
                    alt={openedAlbum.title}
                    sizeClass="w-12 h-12 rounded-2xl"
                    icon="album"
                  />
                  <div className="min-w-0">
                    <p className="text-[11px] font-medium text-blue-700 dark:text-blue-400">
                      {openedAlbum.isAlbum ? 'Album' : 'Playlist'}
                    </p>
                    <h2 className="text-base font-semibold text-slate-900 dark:text-white truncate">
                      {openedAlbum.title}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                      {openedAlbum.artist} · {openedAlbumTracks.length || openedAlbum.trackCount} tracks
                    </p>
                  </div>
                </div>

                {openedAlbumTracks.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const playable = openedAlbumTracks.map(audiusToPlayable);
                      if (playable[0]) void playTrack(playable[0], playable);
                    }}
                    className="min-h-[42px] px-4 text-xs font-medium rounded-xl bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>Play All</span>
                  </button>
                )}
              </div>

              {albumLoading ? (
                <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400 inline-flex items-center justify-center gap-2 w-full">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Loading album tracks...</span>
                </div>
              ) : openedAlbumTracks.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                  No streamable tracks found in this album.
                </div>
              ) : (
                <div className="divide-y divide-slate-200/50 dark:divide-white/10 max-h-[440px] overflow-y-auto">
                  {openedAlbumTracks.map((track) => {
                    const playable = audiusToPlayable(track);
                    const active = currentTrack?.key === playable.key;
                    const loadingThis = loadingTrackKey === playable.key;
                    return (
                      <div
                        key={track.id}
                        className={`min-h-[60px] px-4 sm:px-5 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                          active
                            ? 'bg-blue-600/10 dark:bg-blue-500/15'
                            : 'hover:bg-white/50 dark:hover:bg-white/5'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            void playTrack(playable, openedAlbumTracks.map(audiusToPlayable))
                          }
                          className="flex-1 min-w-0 flex items-center gap-3 text-left"
                        >
                          <ArtworkThumb src={track.artworkUrl} alt={track.title} />
                          <div className="min-w-0">
                            <p
                              className={`text-sm truncate ${
                                active
                                  ? 'font-semibold text-blue-700 dark:text-blue-300'
                                  : 'font-medium text-slate-900 dark:text-white'
                              }`}
                            >
                              {track.title}
                            </p>
                            <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                              {track.artist}
                            </p>
                          </div>
                        </button>

                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            {loadingThis ? '...' : formatSeconds(track.durationSec)}
                          </span>
                          <button
                            type="button"
                            aria-label="Add to playlist"
                            onClick={() => setPickerTrack(playable)}
                            className="min-w-[38px] min-h-[38px] rounded-xl flex items-center justify-center text-slate-500 hover:text-blue-600 hover:bg-blue-600/10"
                          >
                            <Plus className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Trending / Matching Albums & Playlists Strip */}
          {!openedAlbum && discoverPlaylists.length > 0 && (
            <section className="space-y-3">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white px-1">
                {activeSearchQuery ? `Albums & Playlists for "${activeSearchQuery}"` : 'Trending Albums & Playlists'}
              </h2>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3.5">
                {discoverPlaylists.slice(0, 6).map((album) => (
                  <button
                    key={album.id}
                    type="button"
                    onClick={() => void handleOpenAlbum(album)}
                    className="glass-panel rounded-2xl p-3 text-left space-y-2.5 hover:ring-2 hover:ring-blue-500/40 transition-all group"
                  >
                    <ArtworkThumb
                      src={album.artworkUrl}
                      alt={album.title}
                      sizeClass="w-full aspect-square rounded-xl"
                      icon="album"
                    />
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-slate-900 dark:text-white truncate group-hover:text-blue-600 dark:group-hover:text-blue-400">
                        {album.title}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                        {album.artist}
                      </p>
                      <p className="text-[11px] font-mono tabular-nums text-slate-400 dark:text-slate-500 mt-0.5">
                        {album.isAlbum ? 'Album' : 'Playlist'}
                        {album.trackCount > 0 ? ` · ${album.trackCount} tracks` : ''}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Tracks List */}
          {!openedAlbum && (
            <section className="glass-panel rounded-3xl overflow-hidden">
              <div className="p-4 sm:p-5 border-b border-slate-200/60 dark:border-white/10 flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    {activeSearchQuery
                      ? `Songs matching "${activeSearchQuery}"`
                      : selectedGenre === 'All'
                        ? 'Trending Ad-Free Songs'
                        : `Trending ${selectedGenre}`}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Tap any song to stream instantly with zero ads
                  </p>
                </div>
                {discoverTracks.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const playable = discoverTracks.map(audiusToPlayable);
                      if (playable[0]) void playTrack(playable[0], playable);
                    }}
                    className="min-h-[38px] px-3.5 text-xs font-medium rounded-xl bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>Play All</span>
                  </button>
                )}
              </div>

              {discoverLoading ? (
                <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400 inline-flex items-center justify-center gap-2 w-full">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Loading ad-free music catalog...</span>
                </div>
              ) : discoverTracks.length === 0 ? (
                <div className="p-10 text-center space-y-2">
                  <p className="text-sm font-medium text-slate-900 dark:text-white">
                    No matching tracks found
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Try another song title, artist name, or switch genre above.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-slate-200/50 dark:divide-white/10 max-h-[520px] overflow-y-auto">
                  {discoverTracks.map((track) => {
                    const playable = audiusToPlayable(track);
                    const active = currentTrack?.key === playable.key;
                    const loadingThis = loadingTrackKey === playable.key;
                    return (
                      <div
                        key={track.id}
                        className={`min-h-[62px] px-4 sm:px-5 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                          active
                            ? 'bg-blue-600/10 dark:bg-blue-500/15'
                            : 'hover:bg-white/50 dark:hover:bg-white/5'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            void playTrack(playable, discoverTracks.map(audiusToPlayable))
                          }
                          className="flex-1 min-w-0 flex items-center gap-3 text-left"
                        >
                          <ArtworkThumb src={track.artworkUrl} alt={track.title} />
                          <div className="min-w-0">
                            <p
                              className={`text-sm truncate ${
                                active
                                  ? 'font-semibold text-blue-700 dark:text-blue-300'
                                  : 'font-medium text-slate-900 dark:text-white'
                              }`}
                            >
                              {track.title}
                            </p>
                            <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                              {track.artist} · {track.genre}
                            </p>
                          </div>
                        </button>

                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            {loadingThis
                              ? '...'
                              : active && isPlaying
                                ? 'Playing'
                                : formatSeconds(track.durationSec)}
                          </span>
                          <button
                            type="button"
                            aria-label="Save to playlist"
                            onClick={() => setPickerTrack(playable)}
                            className="min-w-[38px] min-h-[38px] rounded-xl flex items-center justify-center text-slate-500 hover:text-blue-600 hover:bg-blue-600/10"
                          >
                            <Plus className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {/* TAB 2: MY CLOUD MUSIC & CUSTOM PLAYLISTS */}
      {activeTab === 'cloud' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Custom Playlists / Albums */}
          <section className="lg:col-span-5 glass-panel rounded-3xl p-5 space-y-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                My Playlists &amp; Albums
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Mix songs from Discover and your Telegram Cloud Drive
              </p>
            </div>

            <form onSubmit={handleCreatePlaylist} className="flex items-center gap-2">
              <input
                type="text"
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.target.value)}
                placeholder="New playlist name..."
                className="flex-1 min-h-[42px] px-3.5 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <button
                type="submit"
                className="min-h-[42px] px-4 text-xs font-medium rounded-2xl bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center gap-1 whitespace-nowrap"
              >
                <Plus className="w-4 h-4" />
                <span>Create</span>
              </button>
            </form>

            {playlists.length === 0 ? (
              <div className="p-6 text-center rounded-2xl bg-white/40 dark:bg-slate-950/30 border border-white/50 dark:border-white/10">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Create a playlist above, or tap <strong>+</strong> on any song to save it.
                </p>
              </div>
            ) : (
              <div className="space-y-1.5">
                {playlists.map((pl) => {
                  const selected = selectedPlaylistId === pl.id;
                  return (
                    <div
                      key={pl.id}
                      className={`flex items-center justify-between gap-2 p-2.5 rounded-2xl transition-colors ${
                        selected
                          ? 'bg-blue-600/12 dark:bg-blue-500/20'
                          : 'hover:bg-white/60 dark:hover:bg-white/5'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedPlaylistId(selected ? null : pl.id)}
                        className="flex-1 min-w-0 flex items-center gap-3 text-left min-h-[42px]"
                      >
                        <div className="w-10 h-10 rounded-xl bg-blue-600/12 text-blue-700 dark:text-blue-300 flex items-center justify-center shrink-0">
                          <ListMusic className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-slate-900 dark:text-white truncate">
                            {pl.name}
                          </p>
                          <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            {pl.tracks.length} tracks
                          </p>
                        </div>
                      </button>

                      <div className="flex items-center gap-1 shrink-0">
                        {pl.tracks.length > 0 && (
                          <button
                            type="button"
                            aria-label={`Play ${pl.name}`}
                            onClick={() => void playTrack(pl.tracks[0], pl.tracks)}
                            className="min-w-[36px] min-h-[36px] rounded-xl flex items-center justify-center text-blue-600 dark:text-blue-400 hover:bg-blue-600/10"
                          >
                            <Play className="w-4 h-4" />
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={`Delete ${pl.name}`}
                          onClick={() => handleDeletePlaylist(pl.id)}
                          className="min-w-[36px] min-h-[36px] rounded-xl flex items-center justify-center text-slate-400 hover:text-red-600 hover:bg-red-500/10"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Selected Playlist Tracklist */}
            {selectedPlaylist && (
              <div className="pt-3 border-t border-slate-200/60 dark:border-white/10 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                    {selectedPlaylist.name} ({selectedPlaylist.tracks.length})
                  </p>
                  {selectedPlaylist.tracks.length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        void playTrack(selectedPlaylist.tracks[0], selectedPlaylist.tracks)
                      }
                      className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      Play All
                    </button>
                  )}
                </div>

                {selectedPlaylist.tracks.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400 py-2">
                    No tracks in this playlist yet.
                  </p>
                ) : (
                  <div className="space-y-1 max-h-64 overflow-y-auto">
                    {selectedPlaylist.tracks.map((track) => {
                      const active = currentTrack?.key === track.key;
                      return (
                        <div
                          key={track.key}
                          className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl ${
                            active
                              ? 'bg-blue-600/12 dark:bg-blue-500/20'
                              : 'hover:bg-white/50 dark:hover:bg-white/5'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => void playTrack(track, selectedPlaylist.tracks)}
                            className="flex-1 min-w-0 flex items-center gap-2.5 text-left"
                          >
                            <ArtworkThumb
                              src={track.artworkUrl}
                              alt={track.title}
                              sizeClass="w-8 h-8 rounded-lg"
                            />
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-slate-900 dark:text-white truncate">
                                {track.title}
                              </p>
                              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                {track.artist}
                              </p>
                            </div>
                          </button>
                          <button
                            type="button"
                            aria-label="Remove from playlist"
                            onClick={() =>
                              handleRemoveTrackFromPlaylist(selectedPlaylist.id, track.key)
                            }
                            className="min-w-[32px] min-h-[32px] rounded-lg flex items-center justify-center text-slate-400 hover:text-red-600"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Telegram Cloud Audio Library */}
          <section className="lg:col-span-7 glass-panel rounded-3xl overflow-hidden">
            <div className="p-5 border-b border-slate-200/60 dark:border-white/10 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Telegram Cloud Audio ({cloudAudioFiles.length})
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Upload MP3, M4A, FLAC, WAV or OGG for private ad-free playback
                  </p>
                </div>

                <input
                  ref={audioFileInputRef}
                  type="file"
                  accept="audio/*,.mp3,.m4a,.wav,.flac,.ogg,.aac,.opus"
                  multiple
                  className="hidden"
                  onChange={(e) => void handleUploadFiles(e.target.files, 'audio')}
                />
                <button
                  type="button"
                  disabled={uploadingAudio}
                  onClick={() => audioFileInputRef.current?.click()}
                  className="min-h-[42px] px-4 py-2 text-xs font-medium rounded-xl bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{uploadingAudio ? `Uploading ${uploadProgress}%` : 'Upload Audio'}</span>
                </button>
              </div>

              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={cloudSearch}
                  onChange={(e) => setCloudSearch(e.target.value)}
                  placeholder="Filter your cloud audio tracks..."
                  className="w-full min-h-[42px] pl-10 pr-4 text-xs rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
            </div>

            {cloudLoading ? (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                Loading your Telegram cloud audio...
              </div>
            ) : filteredCloudAudio.length === 0 ? (
              <div className="p-10 text-center space-y-2.5">
                <div className="w-12 h-12 rounded-2xl bg-blue-600/10 text-blue-600 dark:text-blue-400 flex items-center justify-center mx-auto">
                  <Music className="w-6 h-6" />
                </div>
                <p className="text-sm font-medium text-slate-900 dark:text-white">
                  {cloudSearch ? 'No matching audio files' : 'No cloud audio uploaded yet'}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">
                  Upload your favorite MP3 or M4A songs to stream ad-free across iPhone, Android, and Windows.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-200/50 dark:divide-white/10 max-h-[480px] overflow-y-auto">
                {filteredCloudAudio.map((file) => {
                  const playable = cloudToPlayable(file);
                  const active = currentTrack?.key === playable.key;
                  const loadingThis = loadingTrackKey === playable.key;
                  return (
                    <div
                      key={file.id}
                      className={`min-h-[60px] px-4 sm:px-5 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                        active
                          ? 'bg-blue-600/10 dark:bg-blue-500/15'
                          : 'hover:bg-white/50 dark:hover:bg-white/5'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          void playTrack(playable, filteredCloudAudio.map(cloudToPlayable))
                        }
                        className="flex-1 min-w-0 flex items-center gap-3 text-left"
                      >
                        <div
                          className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                            active
                              ? 'bg-blue-600 text-white'
                              : 'bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {active && isPlaying ? (
                            <Pause className="w-4 h-4" />
                          ) : (
                            <Play className="w-4 h-4 ml-0.5" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <p
                            className={`text-sm truncate ${
                              active
                                ? 'font-semibold text-blue-700 dark:text-blue-300'
                                : 'font-medium text-slate-900 dark:text-white'
                            }`}
                          >
                            {stripExtension(file.name)}
                          </p>
                          <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            {formatBytes(file.sizeBytes)} ·{' '}
                            {file.storageProvider === 'telegram' ? 'Telegram' : 'Cloud'}
                          </p>
                        </div>
                      </button>

                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-xs text-slate-500 dark:text-slate-400">
                          {loadingThis ? 'Loading...' : active && isPlaying ? 'Playing' : ''}
                        </span>
                        <button
                          type="button"
                          aria-label="Add to playlist"
                          onClick={() => setPickerTrack(playable)}
                          className="min-w-[38px] min-h-[38px] rounded-xl flex items-center justify-center text-slate-500 hover:text-blue-600 hover:bg-blue-600/10"
                        >
                          <Plus className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 3: AD-FREE TELEGRAM CLOUD VIDEO HUB */}
      {activeTab === 'videos' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Responsive 16:9 Ad-Free HTML5 Video Player */}
          <section className="lg:col-span-7 glass-panel rounded-3xl p-4 sm:p-5 space-y-4">
            <div className="aspect-video w-full rounded-2xl overflow-hidden bg-slate-950 flex items-center justify-center">
              {activeVideoUrl && activeVideo ? (
                <video
                  key={activeVideo.id}
                  ref={videoRef}
                  src={activeVideoUrl}
                  controls
                  autoPlay
                  playsInline
                  className="w-full h-full object-contain bg-black"
                />
              ) : (
                <div className="text-center p-6 space-y-2.5 text-slate-400">
                  <div className="w-12 h-12 rounded-2xl bg-blue-600/20 text-blue-400 flex items-center justify-center mx-auto">
                    <Film className="w-6 h-6" />
                  </div>
                  <p className="text-sm font-medium text-white">Ad-Free Cloud Video Player</p>
                  <p className="text-xs text-slate-400 max-w-xs mx-auto">
                    Select any video from your Telegram Cloud Drive or upload a new MP4/MOV/WebM video.
                  </p>
                </div>
              )}
            </div>

            {activeVideo && (
              <div className="flex items-center justify-between gap-3 px-1">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                    {stripExtension(activeVideo.name)}
                  </h2>
                  <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5">
                    {formatBytes(activeVideo.sizeBytes)} ·{' '}
                    {activeVideo.storageProvider === 'telegram' ? 'Telegram Cloud' : 'Cloud Drive'}
                  </p>
                </div>
              </div>
            )}
          </section>

          {/* Video Library & Upload */}
          <section className="lg:col-span-5 glass-panel rounded-3xl overflow-hidden">
            <div className="p-4 sm:p-5 border-b border-slate-200/60 dark:border-white/10 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Your Cloud Videos ({cloudVideoFiles.length})
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    MP4, MOV, WebM, MKV — private &amp; zero ads
                  </p>
                </div>

                <input
                  ref={videoFileInputRef}
                  type="file"
                  accept="video/*,.mp4,.mov,.webm,.mkv,.m4v"
                  multiple
                  className="hidden"
                  onChange={(e) => void handleUploadFiles(e.target.files, 'video')}
                />
                <button
                  type="button"
                  disabled={uploadingVideo}
                  onClick={() => videoFileInputRef.current?.click()}
                  className="min-h-[42px] px-4 py-2 text-xs font-medium rounded-xl bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{uploadingVideo ? `Uploading ${uploadProgress}%` : 'Upload Video'}</span>
                </button>
              </div>

              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={videoSearch}
                  onChange={(e) => setVideoSearch(e.target.value)}
                  placeholder="Search your cloud videos..."
                  className="w-full min-h-[42px] pl-10 pr-4 text-xs rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
            </div>

            {cloudLoading ? (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                Loading cloud videos...
              </div>
            ) : filteredCloudVideos.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <p className="text-sm font-medium text-slate-900 dark:text-white">
                  {videoSearch ? 'No matching videos' : 'No videos in your drive yet'}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Upload videos to watch them ad-free on Web, iPhone, Android, and Windows.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-200/50 dark:divide-white/10 max-h-[460px] overflow-y-auto">
                {filteredCloudVideos.map((file) => {
                  const active = activeVideo?.id === file.id;
                  const loadingThis = loadingVideoId === file.id;
                  return (
                    <button
                      key={file.id}
                      type="button"
                      onClick={() => void playCloudVideo(file)}
                      className={`w-full min-h-[60px] px-4 py-3 flex items-center justify-between gap-3 text-left transition-colors ${
                        active
                          ? 'bg-blue-600/10 dark:bg-blue-500/15'
                          : 'hover:bg-white/50 dark:hover:bg-white/5'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div
                          className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                            active
                              ? 'bg-blue-600 text-white'
                              : 'bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {loadingThis ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <Play className="w-4 h-4 ml-0.5" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <p
                            className={`text-sm truncate ${
                              active
                                ? 'font-semibold text-blue-700 dark:text-blue-300'
                                : 'font-medium text-slate-900 dark:text-white'
                            }`}
                          >
                            {stripExtension(file.name)}
                          </p>
                          <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            {formatBytes(file.sizeBytes)}
                          </p>
                        </div>
                      </div>
                      <span className="text-xs font-medium text-slate-500 dark:text-slate-400 shrink-0">
                        {loadingThis ? 'Loading...' : active ? 'Watching' : 'Watch'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Save-to-Playlist Frosted Modal */}
      {pickerTrack && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-end sm:items-center justify-center p-4"
        >
          <div className="w-full max-w-md glass-panel rounded-3xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs text-blue-700 dark:text-blue-400 font-medium">
                  Save to Playlist
                </p>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white truncate mt-0.5">
                  {pickerTrack.title}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  {pickerTrack.artist}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setPickerTrack(null)}
                className="min-w-[36px] min-h-[36px] rounded-xl flex items-center justify-center text-slate-500 hover:bg-white/60 dark:hover:bg-white/10"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {playlists.length > 0 && (
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {playlists.map((pl) => {
                  const alreadyIn = pl.tracks.some((t) => t.key === pickerTrack.key);
                  return (
                    <button
                      key={pl.id}
                      type="button"
                      disabled={alreadyIn}
                      onClick={() => handleAddTrackToPlaylist(pl.id, pickerTrack)}
                      className="w-full min-h-[44px] px-3.5 py-2 rounded-2xl bg-white/60 dark:bg-slate-900/60 hover:bg-white dark:hover:bg-slate-800 border border-white/60 dark:border-white/10 flex items-center justify-between gap-3 text-left disabled:opacity-60"
                    >
                      <span className="text-xs font-medium text-slate-900 dark:text-white truncate">
                        {pl.name}
                      </span>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400 shrink-0">
                        {alreadyIn ? 'Saved' : 'Add'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <form
              onSubmit={handleCreatePlaylist}
              className="flex items-center gap-2 pt-2 border-t border-slate-200/60 dark:border-white/10"
            >
              <input
                type="text"
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.target.value)}
                placeholder="Or create new playlist..."
                className="flex-1 min-h-[42px] px-3.5 text-xs rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <button
                type="submit"
                className="min-h-[42px] px-4 text-xs font-medium rounded-2xl bg-blue-600 hover:bg-blue-700 text-white whitespace-nowrap"
              >
                Create &amp; Save
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
