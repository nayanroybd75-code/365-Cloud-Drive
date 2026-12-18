import { Router, type Request, type Response } from 'express';
import { getTelegramEngineConfig } from '../../telegram/telegramClientManager.ts';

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

export default router;
