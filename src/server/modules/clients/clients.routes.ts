import { Router, type Request, type Response } from 'express';
import { eq, isNull, and } from 'drizzle-orm';
import { db } from '../../../db/index.ts';
import { users } from '../../../db/schema.ts';
import { requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { getTelegramEngineConfig } from '../../telegram/telegramClientManager.ts';
import { computeWebDavDriveKey } from '../webdav/webdav.routes.ts';

const router = Router();

// GET /api/v1/clients/manifest
// Public native client discovery endpoint for Windows Desktop (Tauri 2) and Android APK (Capacitor 6)
router.get('/manifest', (req: Request, res: Response) => {
  const tgConfig = getTelegramEngineConfig();
  const protocol = req.headers['x-forwarded-proto']?.toString().split(',')[0]?.trim() || req.protocol || 'https';
  const host = req.headers['x-forwarded-host']?.toString().split(',')[0]?.trim() || req.get('host') || 'localhost:3000';
  const envUrl = process.env['APP_URL']?.trim();
  const apiBaseUrl =
    envUrl && envUrl !== 'MY_APP_URL' && /^https?:\/\//i.test(envUrl)
      ? envUrl.replace(/\/+$/, '')
      : `${protocol}://${host}`;

  res.json({
    productName: '365 Cloud Drive',
    apiVersion: 'v1',
    apiBaseUrl,
    storageMode: tgConfig.configured ? 'telegram_mtproto' : 'staging_until_telegram_configured',
    telegram: {
      engineConfigured: tgConfig.configured,
      protocol: tgConfig.protocol,
      authFlow: ['phone_number', 'otp_code', 'optional_2fa'],
      destinations: ['saved_messages', 'private_channel', 'private_group'],
    },
    clients: {
      windows: {
        framework: 'Tauri 2 (WebView2)',
        packageFormats: ['exe (NSIS)', 'msi'],
        deviceType: 'windows',
        buildScript: 'platforms/desktop/build-windows.ps1',
        ciWorkflow: '.github/workflows/build-native-apps.yml',
      },
      android: {
        framework: 'Capacitor 6 (Android Gradle)',
        packageFormats: ['apk'],
        deviceType: 'android',
        buildScript: 'platforms/mobile/build-android-apk.ps1',
        ciWorkflow: '.github/workflows/build-native-apps.yml',
      },
    },
  });
});

// GET /api/v1/clients/webdav-config
// Authenticated credentials for mounting 365 Cloud Drive as a Windows PC Drive (e.g., Z:\)
router.get(
  '/webdav-config',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;
      const userId = req.authUser!.id;
      const [user] = await db
        .select({
          email: users.email,
          passwordHash: users.passwordHash,
          firebaseUid: users.firebaseUid,
        })
        .from(users)
        .where(and(eq(users.id, userId), isNull(users.deletedAt)))
        .limit(1);

      if (!user) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }

      const protocol =
        req.headers['x-forwarded-proto']?.toString().split(',')[0]?.trim() || req.protocol || 'https';
      const host =
        req.headers['x-forwarded-host']?.toString().split(',')[0]?.trim() ||
        req.get('host') ||
        '365clouddrive.ai.studio';
      const envUrl = process.env['APP_URL']?.trim();
      const baseOrigin =
        envUrl && envUrl !== 'MY_APP_URL' && /^https?:\/\//i.test(envUrl)
          ? envUrl.replace(/\/+$/, '')
          : `${protocol}://${host}`;

      const driveKey = computeWebDavDriveKey(
        userId,
        tenantId,
        user.passwordHash || user.firebaseUid || 'v1',
      );
      const webdavUrl = `${baseOrigin}/webdav/${tenantId}`;

      res.json({
        webdavUrl,
        username: user.email,
        driveKey,
        recommendedDriveLetter: 'Z:',
        mountCommand: `net use Z: "${webdavUrl}" /user:"${user.email}" "${driveKey}" /persistent:yes`,
      });
    } catch (error) {
      console.error('WebDAV config error:', error);
      res.status(500).json({ error: 'Failed to prepare Windows Drive Mode credentials.' });
    }
  },
);

export default router;

