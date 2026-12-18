import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Disc3,
  Music,
  Pause,
  Play,
  Plus,
  Repeat,
  Shuffle,
  SkipBack,
  SkipForward,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  Youtube,
} from 'lucide-react';
import {
  apiRequest,
  ApiError,
  fetchAuthenticatedBlob,
  formatBytes,
  uploadFileWithProgress,
} from '../lib/api.ts';
import type { WorkspaceSummary } from '../types/index.ts';

interface MusicPlayerViewProps {
  workspace: WorkspaceSummary;
  onStorageMutated: () => void;
}

interface CloudAudioTrack {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  storageProvider: string;
  updatedAt: string;
}

interface SavedYouTubeItem {
  id: string;
  title: string;
  videoId?: string;
  playlistId?: string;
  sourceUrl: string;
  addedAt: string;
}

const AUDIO_EXT_RE = /\.(mp3|m4a|wav|flac|ogg|aac|opus|m4b|wma)$/i;

function parseYouTubeTarget(rawUrl: string): { videoId?: string; playlistId?: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (
    host !== 'youtube.com' &&
    host !== 'm.youtube.com' &&
    host !== 'music.youtube.com' &&
    host !== 'youtu.be' &&
    host !== 'youtube-nocookie.com'
  ) {
    return null;
  }

  const playlistId = url.searchParams.get('list')?.trim() || undefined;
  let videoId: string | undefined;

  if (host === 'youtu.be') {
    videoId = url.pathname.replace(/^\/+/, '').split('/')[0] || undefined;
  } else if (url.pathname.startsWith('/embed/')) {
    videoId = url.pathname.slice('/embed/'.length).split('/')[0] || undefined;
  } else if (url.pathname.startsWith('/shorts/')) {
    videoId = url.pathname.slice('/shorts/'.length).split('/')[0] || undefined;
  } else {
    videoId = url.searchParams.get('v')?.trim() || undefined;
  }

  if (videoId && !/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
    videoId = undefined;
  }
  if (playlistId && !/^[A-Za-z0-9_-]{8,64}$/.test(playlistId)) {
    return videoId ? { videoId } : null;
  }

  if (!videoId && !playlistId) return null;
  return { videoId, playlistId };
}

function buildYouTubeEmbedSrc(item: SavedYouTubeItem): string {
  if (item.videoId) {
    const listParam = item.playlistId ? `&list=${encodeURIComponent(item.playlistId)}` : '';
    return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(item.videoId)}?rel=0&modestbranding=1&autoplay=1${listParam}`;
  }
  if (item.playlistId) {
    return `https://www.youtube-nocookie.com/embed/videoseries?list=${encodeURIComponent(item.playlistId)}&rel=0&modestbranding=1&autoplay=1`;
  }
  return '';
}

function formatSeconds(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

export const MusicPlayerView: React.FC<MusicPlayerViewProps> = ({
  workspace,
  onStorageMutated,
}) => {
  const [activeTab, setActiveTab] = useState<'cloud' | 'youtube'>('cloud');
  const [tracks, setTracks] = useState<CloudAudioTrack[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number>(0);

  // Cloud audio player state
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [currentTrackId, setCurrentTrackId] = useState<string | null>(null);
  const [loadingTrackId, setLoadingTrackId] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(0.9);

  // YouTube Music saved links state
  const storageKey = `cd365_yt_music_${workspace.id}`;
  const [ytItems, setYtItems] = useState<SavedYouTubeItem[]>(() => {
    if (typeof window === 'undefined') return [];
    try {
      const raw = window.localStorage.getItem(storageKey);
      return raw ? (JSON.parse(raw) as SavedYouTubeItem[]) : [];
    } catch {
      return [];
    }
  });
  const [ytUrlInput, setYtUrlInput] = useState('');
  const [ytTitleInput, setYtTitleInput] = useState('');
  const [activeYtId, setActiveYtId] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(storageKey);
      const parsed = raw ? (JSON.parse(raw) as SavedYouTubeItem[]) : [];
      setYtItems(parsed);
      setActiveYtId(parsed[0]?.id ?? null);
    } catch {
      setYtItems([]);
      setActiveYtId(null);
    }
  }, [storageKey]);

  const persistYtItems = (next: SavedYouTubeItem[]) => {
    setYtItems(next);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    }
  };

  const loadAudioTracks = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ files: CloudAudioTrack[] }>(
        '/api/v1/files?recent=true&limit=100',
        { tenantId: workspace.id },
      );
      const audioOnly = (res.files || []).filter(
        (f) => f.mimeType.startsWith('audio/') || AUDIO_EXT_RE.test(f.name),
      );
      setTracks(audioOnly);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load music library.');
    } finally {
      setLoading(false);
    }
  }, [workspace.id]);

  useEffect(() => {
    void loadAudioTracks();
  }, [loadAudioTracks]);

  useEffect(() => {
    return () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  const currentTrack = tracks.find((t) => t.id === currentTrackId) ?? null;

  const playCloudTrack = useCallback(
    async (track: CloudAudioTrack) => {
      setError(null);
      setLoadingTrackId(track.id);
      try {
        const { blob } = await fetchAuthenticatedBlob({
          fileId: track.id,
          tenantId: workspace.id,
          inline: true,
        });
        if (blobUrlRef.current) {
          URL.revokeObjectURL(blobUrlRef.current);
        }
        const nextUrl = URL.createObjectURL(blob);
        blobUrlRef.current = nextUrl;
        setCurrentTrackId(track.id);
        setCurrentTime(0);
        setDuration(0);

        const audio = audioRef.current;
        if (audio) {
          audio.src = nextUrl;
          audio.volume = muted ? 0 : volume;
          await audio.play();
          setIsPlaying(true);
        }

        if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: track.name.replace(/\.[^.]+$/, ''),
            artist: '365 Cloud Drive',
            album: 'Telegram Cloud Music',
          });
        }
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Unable to play this audio track.');
      } finally {
        setLoadingTrackId(null);
      }
    },
    [muted, volume, workspace.id],
  );

  const playStep = useCallback(
    (direction: 1 | -1) => {
      if (tracks.length === 0) return;
      if (shuffle && tracks.length > 1) {
        const candidates = tracks.filter((t) => t.id !== currentTrackId);
        const pick = candidates[Math.floor(Math.random() * candidates.length)];
        if (pick) void playCloudTrack(pick);
        return;
      }
      const idx = tracks.findIndex((t) => t.id === currentTrackId);
      const nextIdx =
        idx < 0 ? 0 : (idx + direction + tracks.length) % tracks.length;
      const nextTrack = tracks[nextIdx];
      if (nextTrack) void playCloudTrack(nextTrack);
    },
    [currentTrackId, playCloudTrack, shuffle, tracks],
  );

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
    if (!currentTrack && tracks[0]) {
      await playCloudTrack(tracks[0]);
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

  const handleUploadAudio = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setUploadProgress(0);
    setError(null);
    try {
      for (const file of Array.from(files)) {
        await uploadFileWithProgress({
          file,
          tenantId: workspace.id,
          onProgress: (pct) => setUploadProgress(pct),
        });
      }
      await loadAudioTracks();
      onStorageMutated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to upload audio track.');
    } finally {
      setUploading(false);
      setUploadProgress(0);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleAddYouTubeLink = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsed = parseYouTubeTarget(ytUrlInput);
    if (!parsed) {
      setError('Paste a valid YouTube or YouTube Music link (youtube.com, music.youtube.com, or youtu.be).');
      return;
    }
    const newItem: SavedYouTubeItem = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      title:
        ytTitleInput.trim() ||
        (parsed.playlistId && !parsed.videoId
          ? `YouTube Playlist (${parsed.playlistId.slice(0, 8)})`
          : `YouTube Track (${parsed.videoId})`),
      videoId: parsed.videoId,
      playlistId: parsed.playlistId,
      sourceUrl: ytUrlInput.trim(),
      addedAt: new Date().toISOString(),
    };
    const next = [newItem, ...ytItems];
    persistYtItems(next);
    setActiveYtId(newItem.id);
    setYtUrlInput('');
    setYtTitleInput('');
  };

  const handleDeleteYouTubeItem = (id: string) => {
    const next = ytItems.filter((item) => item.id !== id);
    persistYtItems(next);
    if (activeYtId === id) {
      setActiveYtId(next[0]?.id ?? null);
    }
  };

  const activeYtItem = ytItems.find((item) => item.id === activeYtId) ?? ytItems[0] ?? null;

  return (
    <div className="space-y-6">
      {/* Hidden HTML5 audio element for ad-free cloud streaming + iOS/Windows lock-screen controls */}
      <audio
        ref={audioRef}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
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

      {/* Header + Segmented Switcher */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Music Player
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Ad-free Telegram cloud audio &amp; saved YouTube Music playlists
          </p>
        </div>

        <div className="inline-flex items-center gap-1 p-1 rounded-2xl glass-panel self-start">
          <button
            type="button"
            onClick={() => setActiveTab('cloud')}
            className={`min-h-[40px] px-4 text-xs font-medium rounded-xl transition-colors inline-flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'cloud'
                ? 'bg-blue-600 text-white shadow-xs'
                : 'text-slate-700 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/5'
            }`}
          >
            <Music className="w-3.5 h-3.5" />
            <span>Cloud Music (Ad-Free)</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('youtube')}
            className={`min-h-[40px] px-4 text-xs font-medium rounded-xl transition-colors inline-flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'youtube'
                ? 'bg-blue-600 text-white shadow-xs'
                : 'text-slate-700 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/5'
            }`}
          >
            <Youtube className="w-3.5 h-3.5" />
            <span>YouTube Music</span>
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="p-3.5 rounded-2xl bg-red-500/10 border border-red-500/25 text-xs text-red-700 dark:text-red-300"
        >
          {error}
        </div>
      )}

      {activeTab === 'cloud' ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Now Playing Glass Deck */}
          <section className="lg:col-span-5 glass-panel rounded-3xl p-6 space-y-6">
            <div className="flex items-center gap-4">
              <div
                className={`w-16 h-16 rounded-2xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shrink-0 shadow-md shadow-blue-600/20 ${
                  isPlaying ? 'animate-spin' : ''
                }`}
                style={{ animationDuration: '9s' }}
              >
                <Disc3 className="w-8 h-8" />
              </div>
              <div className="min-w-0">
                <p className="text-xs text-blue-700 dark:text-blue-400 font-medium">
                  Ad-Free Cloud Stream
                </p>
                <h2 className="text-base font-semibold text-slate-900 dark:text-white truncate mt-0.5">
                  {currentTrack ? currentTrack.name.replace(/\.[^.]+$/, '') : 'Select a track to play'}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                  {currentTrack
                    ? `${formatBytes(currentTrack.sizeBytes)} · ${
                        currentTrack.storageProvider === 'telegram' ? 'Telegram' : 'Cloud'
                      }`
                    : `${tracks.length} tracks in library`}
                </p>
              </div>
            </div>

            {/* Seek Scrubber */}
            <div className="space-y-1.5">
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

            {/* Playback Controls */}
            <div className="flex items-center justify-between gap-2">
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

              <div className="flex items-center gap-2">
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
                  className="w-14 h-14 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white flex items-center justify-center shadow-md shadow-blue-600/25 transition-transform active:scale-95"
                >
                  {isPlaying ? <Pause className="w-6 h-6" /> : <Play className="w-6 h-6 ml-0.5" />}
                </button>

                <button
                  type="button"
                  aria-label="Next track"
                  onClick={() => playStep(1)}
                  className="min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white/60 dark:hover:bg-white/10"
                >
                  <SkipForward className="w-5 h-5" />
                </button>
              </div>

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
            </div>

            {/* Volume Control */}
            <div className="flex items-center gap-3 pt-2 border-t border-slate-200/60 dark:border-white/10">
              <button
                type="button"
                aria-label={muted ? 'Unmute' : 'Mute'}
                onClick={() => {
                  const nextMuted = !muted;
                  setMuted(nextMuted);
                  if (audioRef.current) audioRef.current.volume = nextMuted ? 0 : volume;
                }}
                className="min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/10"
              >
                {muted || volume === 0 ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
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
                className="flex-1 accent-blue-600 cursor-pointer"
              />
            </div>
          </section>

          {/* Cloud Audio Queue & Upload */}
          <section className="lg:col-span-7 glass-panel rounded-3xl overflow-hidden">
            <div className="p-5 border-b border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  Your Cloud Audio Tracks
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  MP3, M4A, FLAC, WAV, OGG — zero ads, background playback ready
                </p>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*,.mp3,.m4a,.wav,.flac,.ogg,.aac"
                multiple
                className="hidden"
                onChange={(e) => void handleUploadAudio(e.target.files)}
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="min-h-[42px] px-4 py-2 text-xs font-medium rounded-xl bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>{uploading ? `Uploading ${uploadProgress}%` : 'Upload Music'}</span>
              </button>
            </div>

            {loading ? (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                Loading your cloud music library...
              </div>
            ) : tracks.length === 0 ? (
              <div className="p-10 text-center space-y-3">
                <div className="w-12 h-12 rounded-2xl bg-blue-600/10 text-blue-600 dark:text-blue-400 flex items-center justify-center mx-auto">
                  <Music className="w-6 h-6" />
                </div>
                <p className="text-sm font-medium text-slate-900 dark:text-white">
                  No audio files in your drive yet
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">
                  Upload MP3, M4A, or FLAC files to stream them ad-free on Windows, Android, and iPhone.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-200/50 dark:divide-white/10 max-h-[480px] overflow-y-auto">
                {tracks.map((track) => {
                  const active = track.id === currentTrackId;
                  const loadingThis = track.id === loadingTrackId;
                  return (
                    <button
                      key={track.id}
                      type="button"
                      onClick={() => void playCloudTrack(track)}
                      className={`w-full min-h-[58px] px-5 py-3 flex items-center justify-between gap-3 text-left transition-colors ${
                        active
                          ? 'bg-blue-600/10 dark:bg-blue-500/15'
                          : 'hover:bg-white/50 dark:hover:bg-white/5'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div
                          className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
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
                            {track.name.replace(/\.[^.]+$/, '')}
                          </p>
                          <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                            {formatBytes(track.sizeBytes)} ·{' '}
                            {track.storageProvider === 'telegram' ? 'Telegram' : 'Cloud'}
                          </p>
                        </div>
                      </div>

                      <span className="text-xs font-medium text-slate-500 dark:text-slate-400 shrink-0">
                        {loadingThis ? 'Loading...' : active && isPlaying ? 'Playing' : 'Play'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Official Privacy-Enhanced YouTube Player */}
          <section className="lg:col-span-7 glass-panel rounded-3xl p-5 space-y-4">
            <div className="aspect-video w-full rounded-2xl overflow-hidden bg-slate-950 flex items-center justify-center">
              {activeYtItem ? (
                <iframe
                  key={activeYtItem.id}
                  src={buildYouTubeEmbedSrc(activeYtItem)}
                  title={activeYtItem.title}
                  className="w-full h-full border-0"
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  allowFullScreen
                />
              ) : (
                <div className="text-center p-6 space-y-2 text-slate-400">
                  <Youtube className="w-10 h-10 mx-auto text-red-500" />
                  <p className="text-sm font-medium text-white">Add a YouTube or YouTube Music link</p>
                  <p className="text-xs text-slate-400">
                    Paste any video or playlist URL to listen right inside your drive.
                  </p>
                </div>
              )}
            </div>

            {activeYtItem && (
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                    {activeYtItem.title}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    {activeYtItem.sourceUrl}
                  </p>
                </div>
              </div>
            )}

            <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
              YouTube controls playback and ads on official YouTube embeds. For 100% ad-free listening with lock-screen controls, upload MP3/M4A/FLAC tracks to <strong>Cloud Music</strong>.
            </p>
          </section>

          {/* Add & Manage Saved YouTube Links */}
          <section className="lg:col-span-5 glass-panel rounded-3xl p-5 space-y-5">
            <form onSubmit={handleAddYouTubeLink} className="space-y-3">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Save YouTube / YouTube Music Link
              </h2>
              <input
                type="url"
                required
                value={ytUrlInput}
                onChange={(e) => setYtUrlInput(e.target.value)}
                placeholder="https://music.youtube.com/watch?v=... or playlist"
                className="w-full min-h-[44px] px-3.5 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <input
                type="text"
                value={ytTitleInput}
                onChange={(e) => setYtTitleInput(e.target.value)}
                placeholder="Track or playlist name (optional)"
                className="w-full min-h-[44px] px-3.5 text-sm rounded-2xl border border-slate-200/80 dark:border-white/15 bg-white/75 dark:bg-slate-950/60 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <button
                type="submit"
                className="w-full min-h-[44px] px-4 text-xs font-medium rounded-2xl bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center justify-center gap-1.5"
              >
                <Plus className="w-4 h-4" />
                <span>Add &amp; Play</span>
              </button>
            </form>

            <div className="space-y-2 border-t border-slate-200/60 dark:border-white/10 pt-4">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Saved Playlist ({ytItems.length})
              </p>
              {ytItems.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400 py-4 text-center">
                  No saved YouTube links yet.
                </p>
              ) : (
                <div className="space-y-1.5 max-h-72 overflow-y-auto">
                  {ytItems.map((item) => {
                    const isCurrent = activeYtItem?.id === item.id;
                    return (
                      <div
                        key={item.id}
                        className={`flex items-center justify-between gap-2 p-2.5 rounded-2xl transition-colors ${
                          isCurrent
                            ? 'bg-blue-600/12 dark:bg-blue-500/20'
                            : 'hover:bg-white/60 dark:hover:bg-white/5'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => setActiveYtId(item.id)}
                          className="flex-1 min-w-0 flex items-center gap-2.5 text-left min-h-[40px]"
                        >
                          <Play
                            className={`w-4 h-4 shrink-0 ${
                              isCurrent ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400'
                            }`}
                          />
                          <span className="text-xs font-medium text-slate-900 dark:text-white truncate">
                            {item.title}
                          </span>
                        </button>
                        <button
                          type="button"
                          aria-label="Remove item"
                          onClick={() => handleDeleteYouTubeItem(item.id)}
                          className="min-w-[36px] min-h-[36px] rounded-xl flex items-center justify-center text-slate-400 hover:text-red-600 hover:bg-red-500/10"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
