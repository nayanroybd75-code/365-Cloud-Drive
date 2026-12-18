# 365 Cloud Drive — Mobile Clients (Android & iOS)

365 Cloud Drive ships a shared **Capacitor 6** mobile wrapper so Android and iOS apps reuse the exact same React/TypeScript workspace UI and `/api/v1` REST API without duplicating business logic or storage adapters.

## Architecture
- **Shared Web Bundle:** Built via `npm run build` into `/dist`.
- **Single Backend:** Connects to your deployed `365 Cloud Drive` HTTPS server (`/api/v1/*`) using Bearer tokens and device registration (`deviceType: 'android' | 'ios'`).
- **Security:** Never stores Telegram MTProto sessions or plaintext credentials on device; Telegram encryption and chunk transfers execute strictly on the backend.
- **Deep Linking:** Universal Links (iOS) and App Links (Android) map `/share/:token` directly into the app's public share screen.

## Quick Setup (Local Workstation)

```bash
# 1. Build the shared web bundle from repository root
npm run build

# 2. Install Capacitor CLI & native platforms inside /platforms/mobile
cd platforms/mobile
npm init -y
npm install @capacitor/core @capacitor/cli @capacitor/android @capacitor/ios @capacitor/filesystem @capacitor/share

# 3. Add Android and/or iOS native projects
npx cap add android
npx cap add ios

# 4. Sync compiled dist/ assets into native projects
npx cap sync

# 5. Open in Android Studio or Xcode
npx cap open android
npx cap open ios
```

## Required Native Capabilities
- **Android (`AndroidManifest.xml`):** `INTERNET`, `READ_MEDIA_IMAGES`, `READ_MEDIA_VIDEO`, `READ_MEDIA_AUDIO` (scoped storage — no legacy broad storage access).
- **iOS (`Info.plist`):** `NSPhotoLibraryUsageDescription`, `UISupportsDocumentBrowser`, and Associated Domains (`applinks:your-domain.com`) for `/share/*`.
