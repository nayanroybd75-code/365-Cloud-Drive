param(
  [Parameter(Mandatory = $false)]
  [string]$ApiUrl = "https://365clouddrive.ai.studio"
)

$ErrorActionPreference = "Stop"

Write-Host "=== 365 Cloud Drive — Android APK Builder ===" -ForegroundColor Cyan
Write-Host "Target Telegram Cloud API Server: $ApiUrl"

$RootDir = Resolve-Path "$PSScriptRoot\..\.."
Set-Location $RootDir

$env:VITE_API_BASE_URL = $ApiUrl.TrimEnd('/')

Write-Host "[1/4] Building shared UI bundle with VITE_API_BASE_URL=$($env:VITE_API_BASE_URL)..." -ForegroundColor Yellow
npm install --legacy-peer-deps
npm run build

Write-Host "[2/4] Installing Capacitor Android dependencies..." -ForegroundColor Yellow
Set-Location "$RootDir\platforms\mobile"
npm install --legacy-peer-deps

if (-Not (Test-Path "$RootDir\platforms\mobile\android")) {
  Write-Host "[3/4] Initializing Android Gradle project..." -ForegroundColor Yellow
  npx cap add android
}

Write-Host "[4/4] Syncing assets and compiling Android APK..." -ForegroundColor Yellow
npx cap sync android
Set-Location "$RootDir\platforms\mobile\android"
.\gradlew.bat assembleDebug

Write-Host ""
Write-Host "Android APK compiled successfully!" -ForegroundColor Green
Write-Host "  APK path: platforms\mobile\android\app\build\outputs\apk\debug\app-debug.apk" -ForegroundColor Green
