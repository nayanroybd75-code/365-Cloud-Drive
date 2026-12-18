import { Router, type Response } from 'express';
import { requireAuth, type AuthRequest } from '../../middleware/auth.ts';

const router = Router();

const AUDIUS_APP_NAME = '365CloudDrive';
const AUDIUS_HOSTS = [
  'https://api.audius.co',
  'https://discoveryprovider.audius.co',
];

const SAFE_ID_RE = /^[A-Za-z0-9_-]{2,48}$/;

interface AudiusRawArtwork {
  '150x150'?: string;
  '480x480'?: string;
  '1000x1000'?: string;
}

interface AudiusRawUser {
  id?: string;
  name?: string;
  handle?: string;
}

interface AudiusRawTrack {
  id?: string;
  title?: string;
  genre?: string;
  mood?: string | null;
  duration?: number;
  play_count?: number;
  favorite_count?: number;
  artwork?: AudiusRawArtwork | null;
  user?: AudiusRawUser | null;
  is_stream_gated?: boolean;
}

interface AudiusRawPlaylist {
  id?: string;
  playlist_name?: string;
  is_album?: boolean;
  description?: string | null;
  artwork?: AudiusRawArtwork | null;
  user?: AudiusRawUser | null;
  playlist_contents?: unknown[];
  total_play_count?: number;
}

async function fetchAudiusJson<T>(pathAndQuery: string): Promise<T> {
  let lastError: Error | null = null;
  for (const host of AUDIUS_HOSTS) {
    const separator = pathAndQuery.includes('?') ? '&' : '?';
    const url = `${host}${pathAndQuery}${separator}app_name=${encodeURIComponent(AUDIUS_APP_NAME)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) {
        lastError = new Error(`Audius upstream HTTP ${res.status}`);
        continue;
      }
      const json = (await res.json()) as { data?: T };
      if (json && json.data !== undefined) {
        return json.data;
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error('Audius fetch failed');
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new Error('Unable to reach Audius music catalog.');
}

function normalizeTrack(raw: AudiusRawTrack) {
  const id = String(raw.id || '').trim();
  if (!id || !SAFE_ID_RE.test(id) || raw.is_stream_gated) return null;
  const artwork =
    raw.artwork?.['480x480'] || raw.artwork?.['150x150'] || raw.artwork?.['1000x1000'] || null;
  return {
    id,
    title: raw.title || 'Untitled Track',
    artist: raw.user?.name || raw.user?.handle || 'Independent Artist',
    artistHandle: raw.user?.handle || null,
    genre: raw.genre || 'Music',
    durationSec: typeof raw.duration === 'number' && Number.isFinite(raw.duration) ? raw.duration : 0,
    playCount: typeof raw.play_count === 'number' ? raw.play_count : 0,
    artworkUrl: artwork,
    streamUrl: `https://api.audius.co/v1/tracks/${encodeURIComponent(id)}/stream?app_name=${encodeURIComponent(AUDIUS_APP_NAME)}`,
  };
}

function normalizePlaylist(raw: AudiusRawPlaylist) {
  const id = String(raw.id || '').trim();
  if (!id || !SAFE_ID_RE.test(id)) return null;
  const artwork =
    raw.artwork?.['480x480'] || raw.artwork?.['150x150'] || raw.artwork?.['1000x1000'] || null;
  return {
    id,
    title: raw.playlist_name || 'Untitled Playlist',
    isAlbum: Boolean(raw.is_album),
    artist: raw.user?.name || raw.user?.handle || 'Curated Playlist',
    trackCount: Array.isArray(raw.playlist_contents) ? raw.playlist_contents.length : 0,
    artworkUrl: artwork,
  };
}

// GET /api/v1/music/trending
router.get('/trending', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const genre = typeof req.query['genre'] === 'string' ? req.query['genre'].trim().slice(0, 40) : '';
    const time =
      req.query['time'] === 'week' || req.query['time'] === 'month' || req.query['time'] === 'allTime'
        ? req.query['time']
        : 'week';
    const limit = Math.min(40, Math.max(4, Number(req.query['limit']) || 24));

    const params = new URLSearchParams({ time, limit: String(limit) });
    if (genre && genre.toLowerCase() !== 'all') {
      params.set('genre', genre);
    }

    const rawTracks = await fetchAudiusJson<AudiusRawTrack[]>(
      `/v1/tracks/trending?${params.toString()}`,
    );
    const tracks = (Array.isArray(rawTracks) ? rawTracks : [])
      .map(normalizeTrack)
      .filter((t): t is NonNullable<typeof t> => Boolean(t));

    res.json({ tracks });
  } catch (error) {
    console.error('Audius trending error:', error);
    res.status(502).json({ error: 'Unable to load trending music right now.' });
  }
});

// GET /api/v1/music/playlists/trending
router.get('/playlists/trending', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const limit = Math.min(24, Math.max(4, Number(req.query['limit']) || 12));
    const rawPlaylists = await fetchAudiusJson<AudiusRawPlaylist[]>(
      `/v1/playlists/trending?time=week&limit=${limit}`,
    );
    const playlists = (Array.isArray(rawPlaylists) ? rawPlaylists : [])
      .map(normalizePlaylist)
      .filter((p): p is NonNullable<typeof p> => Boolean(p));

    res.json({ playlists });
  } catch (error) {
    console.error('Audius trending playlists error:', error);
    res.status(502).json({ error: 'Unable to load albums and playlists right now.' });
  }
});

// GET /api/v1/music/search?q=...
router.get('/search', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const q = typeof req.query['q'] === 'string' ? req.query['q'].trim().slice(0, 100) : '';
    if (!q) {
      res.json({ tracks: [], playlists: [] });
      return;
    }
    const limit = Math.min(30, Math.max(4, Number(req.query['limit']) || 20));
    const encoded = encodeURIComponent(q);

    const [rawTracks, rawPlaylists] = await Promise.all([
      fetchAudiusJson<AudiusRawTrack[]>(`/v1/tracks/search?query=${encoded}&limit=${limit}`).catch(
        () => [] as AudiusRawTrack[],
      ),
      fetchAudiusJson<AudiusRawPlaylist[]>(
        `/v1/playlists/search?query=${encoded}&limit=10`,
      ).catch(() => [] as AudiusRawPlaylist[]),
    ]);

    const tracks = (Array.isArray(rawTracks) ? rawTracks : [])
      .map(normalizeTrack)
      .filter((t): t is NonNullable<typeof t> => Boolean(t));
    const playlists = (Array.isArray(rawPlaylists) ? rawPlaylists : [])
      .map(normalizePlaylist)
      .filter((p): p is NonNullable<typeof p> => Boolean(p));

    res.json({ tracks, playlists });
  } catch (error) {
    console.error('Audius search error:', error);
    res.status(502).json({ error: 'Music search failed. Please try again.' });
  }
});

// GET /api/v1/music/playlists/:playlistId/tracks
router.get('/playlists/:playlistId/tracks', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const playlistId = String(req.params['playlistId'] || '').trim();
    if (!SAFE_ID_RE.test(playlistId)) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }

    const rawTracks = await fetchAudiusJson<AudiusRawTrack[]>(
      `/v1/playlists/${encodeURIComponent(playlistId)}/tracks`,
    );
    const tracks = (Array.isArray(rawTracks) ? rawTracks : [])
      .map(normalizeTrack)
      .filter((t): t is NonNullable<typeof t> => Boolean(t));

    res.json({ tracks });
  } catch (error) {
    console.error('Audius playlist tracks error:', error);
    res.status(502).json({ error: 'Unable to load album tracks right now.' });
  }
});

export default router;
