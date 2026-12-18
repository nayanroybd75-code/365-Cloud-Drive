# 365 Cloud Drive — Deployment & Disaster Recovery Guide

## 1. Local Development (Windows 10/11)

1. Install **Node.js 22+**, **PostgreSQL 16**, and copy `.env.example` to `.env`.
2. Configure structured PostgreSQL variables (`SQL_HOST`, `SQL_PORT`, `SQL_USER`, `SQL_PASSWORD`, `SQL_DATABASE`), `JWT_SECRET`, and a 32-byte hex `SESSION_ENCRYPTION_KEY`.
3. Optional: obtain Telegram API credentials from `https://my.telegram.org` and set `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`.
4. Push the 25-table schema and start the server:
   ```powershell
   npm install
   npx drizzle-kit push --config src/db/drizzle.config.ts
   npm run dev
   ```
5. Open `http://localhost:3000` (API health: `/api/v1/health`, OpenAPI 3.1 docs: `/api/v1/docs`).

---

## 2. Production Deployment (Linux VPS & Coolify)

### Option A — Coolify (Recommended)
1. Create a new **Docker Compose** or **Dockerfile** resource pointing at this repository.
2. Attach a managed **PostgreSQL 16** database (or let `docker-compose.yml` provision one) and set the required environment secrets (`SQL_*`, `JWT_SECRET`, `SESSION_ENCRYPTION_KEY`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `APP_URL`).
3. Configure HTTPS/TLS termination on your domain (`drive.yourcompany.com`) with request body limit >= `4G` and `proxy_request_buffering off`.
4. Set the healthcheck path to `/api/v1/health` on port `3000`.

### Option B — Standalone Docker Compose
```bash
cp .env.example .env
# Populate SQL_PASSWORD, JWT_SECRET, SESSION_ENCRYPTION_KEY, TELEGRAM_API_ID, TELEGRAM_API_HASH
docker compose up -d --build
```

---

## 3. Backup & Disaster Recovery Runbook

365 Cloud Drive strictly separates **metadata & encrypted sessions (PostgreSQL)** from **binary file payloads (Telegram MTProto / staging storage)**.

### Daily Automated Backups
1. **PostgreSQL Metadata Dump (includes `files`, `file_parts`, `file_versions`, `shared_links`, `telegram_connections` encrypted columns, RBAC, and audit logs):**
   ```bash
   pg_dump -h "$SQL_HOST" -U "$SQL_USER" -d "$SQL_DATABASE" -Fc -f "/backups/cloud365_$(date +%F).dump"
   ```
2. **Encryption Key Escrow:** Store `SESSION_ENCRYPTION_KEY` in an offline vault or cloud KMS. **Without `SESSION_ENCRYPTION_KEY`, encrypted Telegram sessions cannot be decrypted after a restore.**
3. **In-App Audit Checkpoints:** Super Admins can trigger verified SHA-256 metadata/session/config snapshot records from **Super Admin → Backups & DR** (`POST /api/v1/admin/backups`).

### Recovery Procedure
1. Restore PostgreSQL from the latest verified dump:
   ```bash
   pg_restore -h "$SQL_HOST" -U "$SQL_USER" -d "$SQL_DATABASE" --clean --if-exists /backups/cloud365_latest.dump
   ```
2. Restore the exact `SESSION_ENCRYPTION_KEY` and `TELEGRAM_API_ID`/`TELEGRAM_API_HASH` into your environment.
3. Start the application container and verify `/api/v1/health` returns `healthy`.
4. Run **Telegram Storage → Scan File References** (`POST /api/v1/telegram/files/scan`) to verify all Telegram message references remain accessible.
