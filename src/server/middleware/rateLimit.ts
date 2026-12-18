import type { NextFunction, Request, Response } from 'express';

interface RateWindow {
  count: number;
  resetAt: number;
  blockedUntil?: number;
}

const stores = new Map<string, Map<string, RateWindow>>();

export interface RateLimitOptions {
  bucket: string;
  windowMs: number;
  maxRequests: number;
  blockDurationMs?: number;
  keyGenerator?: (req: Request) => string;
}

export function createRateLimiter(options: RateLimitOptions) {
  let store = stores.get(options.bucket);
  if (!store) {
    store = new Map<string, RateWindow>();
    stores.set(options.bucket, store);
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const key = options.keyGenerator
      ? options.keyGenerator(req)
      : req.ip || req.socket.remoteAddress || 'unknown';

    let entry = store!.get(key);

    if (entry?.blockedUntil && entry.blockedUntil > now) {
      const retryAfter = Math.ceil((entry.blockedUntil - now) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: 'Too many attempts. Please wait before trying again.',
        retryAfterSeconds: retryAfter,
      });
      return;
    }

    if (!entry || entry.resetAt <= now) {
      entry = { count: 1, resetAt: now + options.windowMs };
      store!.set(key, entry);
      next();
      return;
    }

    entry.count += 1;
    if (entry.count > options.maxRequests) {
      if (options.blockDurationMs) {
        entry.blockedUntil = now + options.blockDurationMs;
      }
      const retryAfter = Math.ceil(((entry.blockedUntil ?? entry.resetAt) - now) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: 'Rate limit exceeded. Please try again later.',
        retryAfterSeconds: retryAfter,
      });
      return;
    }

    next();
  };
}

// Brute-force login failure tracker per email+IP
const failedLogins = new Map<string, { attempts: number; lockedUntil: number }>();

export function checkLoginLockout(identifier: string): number {
  const entry = failedLogins.get(identifier.toLowerCase());
  if (!entry) return 0;
  const now = Date.now();
  if (entry.lockedUntil > now) {
    return Math.ceil((entry.lockedUntil - now) / 1000);
  }
  return 0;
}

export function recordFailedLogin(identifier: string): void {
  const key = identifier.toLowerCase();
  const entry = failedLogins.get(key) ?? { attempts: 0, lockedUntil: 0 };
  entry.attempts += 1;
  if (entry.attempts >= 5) {
    entry.lockedUntil = Date.now() + 5 * 60 * 1000; // 5-minute cooldown
  }
  failedLogins.set(key, entry);
}

export function clearFailedLogin(identifier: string): void {
  failedLogins.delete(identifier.toLowerCase());
}
