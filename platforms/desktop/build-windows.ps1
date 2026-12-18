param(
  [Parameter(Mandatory = $false)]
  [string]$ApiUrl = "https://365clouddrive.ai.studio"
)

$ErrorActionPreference = "Stop"

Write-Host "=== 365 Cloud Drive — Windows Desktop (.exe / .msi) Builder ===" -ForegroundColor Cyan
Write-Host "Target Telegram Cloud API Server: $ApiUrl"

$RootDir = Resolve-Path "$PSScriptRoot\..\.."
Set-Location $RootDir

$env:VITE_API_BASE_URL = $ApiUrl.TrimEnd('/')

Write-Host "[1/3] Installing Node.js dependencies..." -ForegroundColor Yellow
npm install --legacy-peer-deps

Write-Host "[2/3] Building shared UI bundle with VITE_API_BASE_URL=$($env:VITE_API_BASE_URL)..." -ForegroundColor Yellow
npm run build

Write-Host "[3/3] Compiling Windows Installer (.exe NSIS & .msi) with Tauri 2..." -ForegroundColor Yellow
Set-Location "$RootDir\platforms\desktop"
npx --yes @tauri-apps/cli@2 build

Write-Host ""
Write-Host "Build complete! Installers are located at:" -ForegroundColor Green
Write-Host "  - platforms\desktop\src-tauri\target\release\bundle\nsis\" -ForegroundColor Green
Write-Host "  - platforms\desktop\src-tauri\target\release\bundle\msi\" -ForegroundColor Green
