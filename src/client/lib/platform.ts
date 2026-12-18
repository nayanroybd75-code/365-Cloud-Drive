export type ClientPlatform = 'windows' | 'android' | 'ios' | 'web';

const SERVER_URL_STORAGE_KEY = 'cd365_api_server_url';
const NATIVE_REFRESH_TOKEN_KEY = 'cd365_native_rt';

interface NativeWindowHints {
  __TAURI__?: unknown;
  __TAURI_INTERNALS__?: unknown;
  Capacitor?: {
    isNativePlatform?: () => boolean;
    getPlatform?: () => string;
  };
}

export function detectClientPlatform(): ClientPlatform {
  if (typeof window === 'undefined') return 'web';
  const w = window as unknown as NativeWindowHints;

  if (w.__TAURI__ || w.__TAURI_INTERNALS__) {
    return 'windows';
  }

  if (w.Capacitor?.isNativePlatform?.()) {
    const capPlatform = w.Capacitor.getPlatform?.();
    if (capPlatform === 'ios') return 'ios';
    return 'android';
  }

  return 'web';
}

export function isNativeShell(): boolean {
  return detectClientPlatform() !== 'web';
}

export function isAiStudioPreviewUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return /^ais-(dev|pre)-[a-z0-9-]+\.run\.app$/i.test(host);
  } catch {
    return false;
  }
}

export function detectDefaultDeviceName(): string {
  const platform = detectClientPlatform();
  if (platform === 'windows') return '365 Cloud Drive (Windows Desktop)';
  if (platform === 'android') return '365 Cloud Drive (Android APK)';
  if (platform === 'ios') return '365 Cloud Drive (iOS App)';
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent;
    if (/Windows/i.test(ua)) return 'Windows Client';
    if (/Android/i.test(ua)) return 'Android Client';
    if (/Mac OS/i.test(ua)) return 'macOS Client';
  }
  return 'Web Client';
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Enter a valid server URL starting with https:// or http://localhost:3000');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only https:// or local http:// server URLs are supported.');
  }
  if (
    parsed.protocol === 'http:' &&
    !['localhost', '127.0.0.1'].includes(parsed.hostname) &&
    !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(parsed.hostname)
  ) {
    throw new Error('Remote servers must use https:// for encrypted Telegram & account transport.');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export const BUILT_IN_API_BASE_URL = 'https://365clouddrive.ai.studio';

export function getApiBaseUrl(): string {
  // Web clients communicate directly with their own origin
  if (!isNativeShell()) {
    return '';
  }

  // Must use static dot-access so Vite replaces VITE_API_BASE_URL at build time
  const envUrl = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim();
  if (envUrl && /^https?:\/\//i.test(envUrl) && !isAiStudioPreviewUrl(envUrl)) {
    return envUrl.replace(/\/+$/, '');
  }

  return BUILT_IN_API_BASE_URL;
}

export function setApiBaseUrl(rawUrl: string): string {
  if (typeof window === 'undefined') return BUILT_IN_API_BASE_URL;
  const cleaned = rawUrl.trim();
  if (!cleaned) {
    window.localStorage.removeItem(SERVER_URL_STORAGE_KEY);
    return BUILT_IN_API_BASE_URL;
  }
  const normalized = normalizeServerUrl(cleaned);
  window.localStorage.setItem(SERVER_URL_STORAGE_KEY, normalized);
  return normalized;
}

export function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const base = getApiBaseUrl();
  if (!base) return path;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

export function buildPublicShareUrl(tokenOrPath: string): string {
  const cleanPath = tokenOrPath.startsWith('/share/')
    ? tokenOrPath
    : `/share/${encodeURIComponent(tokenOrPath.replace(/^\/+/, ''))}`;

  if (typeof window !== 'undefined' && !isNativeShell()) {
    const { origin, hostname, protocol } = window.location;
    const isLocalHost =
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname.endsWith('.localhost') ||
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname);

    if (protocol === 'https:' && !isLocalHost && !isAiStudioPreviewUrl(origin)) {
      return `${origin}${cleanPath}`;
    }
  }

  return `${BUILT_IN_API_BASE_URL}${cleanPath}`;
}

/**
 * Native shells (Tauri Windows / Capacitor Android) cannot reliably store
 * cross-origin HttpOnly cookies. Refresh tokens are only persisted on native
 * shells; web browsers strictly rely on HttpOnly cookies.
 */
export function getNativeRefreshToken(): string | null {
  if (typeof window === 'undefined' || !isNativeShell()) return null;
  return window.localStorage.getItem(NATIVE_REFRESH_TOKEN_KEY);
}

export function setNativeRefreshToken(token: string | null): void {
  if (typeof window === 'undefined' || !isNativeShell()) return;
  if (!token) {
    window.localStorage.removeItem(NATIVE_REFRESH_TOKEN_KEY);
  } else {
    window.localStorage.setItem(NATIVE_REFRESH_TOKEN_KEY, token);
  }
}
