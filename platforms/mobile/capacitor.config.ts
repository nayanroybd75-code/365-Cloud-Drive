/**
 * 365 Cloud Drive — Capacitor 6 Configuration (Android APK & iOS)
 * Packages the compiled frontend (`../../dist`) inside a native Android APK
 * that connects directly to your Telegram-powered 365 Cloud Drive HTTPS API server.
 */
const config = {
  appId: 'com.cloud365drive.app',
  appName: '365 Cloud Drive',
  webDir: '../../dist',
  server: {
    androidScheme: 'https',
    iosScheme: 'https',
    // Allow navigation to your HTTPS backend & Google/Firebase auth endpoints
    allowNavigation: ['*'],
    ...(process.env['CAPACITOR_SERVER_URL']
      ? { url: process.env['CAPACITOR_SERVER_URL'], cleartext: false }
      : {}),
  },
  android: {
    allowMixedContent: false,
    captureInput: true,
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 1200,
      backgroundColor: '#0f172a',
      showSpinner: false,
    },
    Keyboard: {
      resize: 'body',
      resizeOnFullScreen: true,
    },
  },
};

export default config;
