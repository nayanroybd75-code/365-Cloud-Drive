import express, { type NextFunction, type Request, type Response } from 'express';
import { createRateLimiter } from './middleware/rateLimit.ts';
import activityRoutes from './modules/activity/activity.routes.ts';
import adminRoutes from './modules/admin/admin.routes.ts';
import authRoutes from './modules/auth/auth.routes.ts';
import billingRoutes from './modules/billing/billing.routes.ts';
import businessRoutes from './modules/business/business.routes.ts';
import clientsRoutes from './modules/clients/clients.routes.ts';
import devicesRoutes from './modules/devices/devices.routes.ts';
import docsRoutes from './modules/docs/openapi.routes.ts';
import downloadsRoutes from './modules/downloads/downloads.routes.ts';
import filesRoutes from './modules/files/files.routes.ts';
import foldersRoutes from './modules/folders/folders.routes.ts';
import musicRoutes from './modules/music/music.routes.ts';
import rbacRoutes from './modules/rbac/rbac.routes.ts';
import sharingRoutes from './modules/sharing/sharing.routes.ts';
import syncRoutes from './modules/sync/sync.routes.ts';
import telegramRoutes from './modules/telegram/telegram.routes.ts';
import tenantsRoutes from './modules/tenants/tenants.routes.ts';
import uploadsRoutes from './modules/uploads/uploads.routes.ts';
import vaultRoutes from './modules/vault/vault.routes.ts';
import webdavRoutes from './modules/webdav/webdav.routes.ts';

function isAllowedClientOrigin(origin: string): boolean {
  const staticAllowed = new Set([
    'https://365clouddrive.ai.studio',
    'tauri://localhost',
    'http://tauri.localhost',
    'https://tauri.localhost',
    'capacitor://localhost',
    'http://localhost',
    'https://localhost',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ]);
  if (staticAllowed.has(origin)) return true;

  const appUrl = process.env['APP_URL']?.trim();
  if (appUrl && /^https?:\/\//i.test(appUrl)) {
    try {
      if (new URL(appUrl).origin === origin) return true;
    } catch {
      // ignore invalid APP_URL
    }
  }

  const extraOrigins = (process.env['ALLOWED_CLIENT_ORIGINS'] || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (extraOrigins.includes(origin)) return true;

  return false;
}

export function createApiApp() {
  const app = express();
  app.set('trust proxy', 1);

  // Strict allow-listed CORS for Windows Desktop (Tauri 2) and Android APK (Capacitor 6) clients
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && isAllowedClientOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      );
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, X-Tenant-Id, X-Vault-Token, X-Device-Type, X-Device-Name, Range',
      );
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Range, Accept-Ranges, Content-Length, Content-Disposition, Retry-After',
      );
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    // Baseline security headers (preserving AI Studio iframe compatibility: no X-Frame-Options)
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  // Mount WebDAV before JSON body parser so Windows PC Drive Mode PUT requests stream raw file bytes
  app.use('/webdav', webdavRoutes);

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));

  // General API rate limit
  const apiLimiter = createRateLimiter({
    bucket: 'api_v1_general',
    windowMs: 60 * 1000,
    maxRequests: 240,
  });

  const apiV1 = express.Router();
  apiV1.use(apiLimiter);

  apiV1.use('/', docsRoutes);
  apiV1.use('/clients', clientsRoutes);
  apiV1.use('/auth', authRoutes);
  apiV1.use('/tenants', tenantsRoutes);
  apiV1.use('/folders', foldersRoutes);
  apiV1.use('/files', filesRoutes);
  apiV1.use('/uploads', uploadsRoutes);
  apiV1.use('/downloads', downloadsRoutes);
  apiV1.use('/music', musicRoutes);
  apiV1.use('/telegram', telegramRoutes);
  apiV1.use('/business', businessRoutes);
  apiV1.use('/sharing', sharingRoutes);
  apiV1.use('/vault', vaultRoutes);
  apiV1.use('/sync', syncRoutes);
  apiV1.use('/billing', billingRoutes);
  apiV1.use('/', rbacRoutes);
  apiV1.use('/devices', devicesRoutes);
  apiV1.use('/activity', activityRoutes);
  apiV1.use('/admin', adminRoutes);

  // Clean 404 for unknown API routes
  apiV1.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use('/api/v1', apiV1);

  // Centralized error handler (never leaks stack traces or DB internals)
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('Unhandled API error:', err);
    res.status(500).json({ error: 'An unexpected server error occurred.' });
  });

  return app;
}
