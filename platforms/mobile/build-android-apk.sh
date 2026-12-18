#!/usr/bin/env bash
set -euo pipefail

API_URL="${1:-${VITE_API_BASE_URL:-https://365clouddrive.ai.studio}}"

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
export VITE_API_BASE_URL="${API_URL%/}"

echo "=== 365 Cloud Drive — Android APK Builder ==="
echo "Target API Server: $VITE_API_BASE_URL"

cd "$ROOT_DIR"
npm install --legacy-peer-deps
npm run build

cd "$ROOT_DIR/platforms/mobile"
npm install --legacy-peer-deps
if [ ! -d "$ROOT_DIR/platforms/mobile/android" ]; then
  npx cap add android
fi
npx cap sync android

cd "$ROOT_DIR/platforms/mobile/android"
chmod +x ./gradlew
./gradlew assembleDebug

echo "APK ready at: platforms/mobile/android/app/build/outputs/apk/debug/app-debug.apk"
