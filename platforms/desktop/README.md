# 365 Cloud Drive — Windows Desktop Client (Tauri 2)

The Windows Desktop client packages the shared 365 Cloud Drive web application inside a lightweight native **Tauri 2 + WebView2** shell (`MSI` and `NSIS` installers), registering itself as a `windows` device in `/api/v1/devices`.

## Prerequisites (Windows 10/11)
1. Node.js 22+
2. Rust toolchain (`rustup` with MSVC `x86_64-pc-windows-msvc`)
3. Microsoft Visual Studio C++ Build Tools & Edge WebView2 Runtime

## Build & Run Commands

```powershell
# From repository root:
npm install
npm run build

# Install Tauri CLI globally or locally
cargo install tauri-cli --version "^2"

# Launch desktop window in dev mode against localhost:3000
cd platforms/desktop
cargo tauri dev

# Produce signed/unsigned Windows installers (.msi and .exe)
cargo tauri build
```

## Security Posture
- Strict Content Security Policy (`tauri.conf.json`) with no Node.js remote code execution surface exposed to the renderer.
- All Telegram MTProto operations, encrypted sessions, RBAC checks, and PostgreSQL metadata remain server-side via HTTPS `/api/v1`.
