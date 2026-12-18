import { Router, type Request, type Response } from 'express';
import { sql } from 'drizzle-orm';
import { db } from '../../../db/index.ts';

const router = Router();

// GET /api/v1/health
router.get('/health', async (_req: Request, res: Response) => {
  try {
    await db.execute(sql`SELECT 1`);
    res.json({
      status: 'healthy',
      service: '365-cloud-drive-api',
      apiVersion: 'v1',
      database: 'connected',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Health check database query failed:', error);
    res.status(503).json({
      status: 'degraded',
      service: '365-cloud-drive-api',
      apiVersion: 'v1',
      database: 'unavailable',
      timestamp: new Date().toISOString(),
    });
  }
});

// GET /api/v1/docs (OpenAPI 3.1 specification)
router.get('/docs', (_req: Request, res: Response) => {
  res.json({
    openapi: '3.1.0',
    info: {
      title: '365 Cloud Drive API',
      version: '2.0.0',
      description:
        'Multi-tenant, Telegram-powered business and personal cloud storage SaaS REST API (Phases 1–7).',
    },
    servers: [{ url: '/api/v1', description: 'API v1' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT / Firebase ID Token',
        },
      },
    },
    paths: {
      '/health': { get: { summary: 'API and PostgreSQL health check', tags: ['Health'] } },
      '/clients/manifest': {
        get: {
          summary: 'Public Windows Desktop (Tauri 2) and Android APK (Capacitor 6) client manifest & Telegram readiness',
          tags: ['Clients'],
        },
      },
      '/auth/register': { post: { summary: 'Register account with Email & Password (Argon2id)', tags: ['Auth'] } },
      '/auth/login': { post: { summary: 'Sign in with Email & Password', tags: ['Auth'] } },
      '/auth/firebase-sync': { post: { summary: 'Sync Firebase Auth user & provision default workspace', tags: ['Auth'] } },
      '/auth/refresh': { post: { summary: 'Rotate refresh token and issue new access token', tags: ['Auth'] } },
      '/auth/logout': { post: { summary: 'Revoke current session', tags: ['Auth'] } },
      '/auth/password-reset/request': { post: { summary: 'Request password recovery', tags: ['Auth'] } },
      '/auth/me': { get: { summary: 'Get authenticated user profile and workspaces', tags: ['Auth'] } },
      '/tenants': {
        get: { summary: 'List workspaces the user belongs to', tags: ['Tenants'] },
        post: { summary: 'Create a new Company workspace', tags: ['Tenants'] },
      },
      '/tenants/{tenantId}': {
        patch: { summary: 'Update workspace settings (requires workspace.settings)', tags: ['Tenants'] },
      },
      '/tenants/{tenantId}/dashboard': {
        get: { summary: 'Get real-time PostgreSQL workspace storage & activity metrics', tags: ['Tenants'] },
      },
      '/tenants/{tenantId}/workspace-data': {
        get: { summary: 'Get tenant-scoped folders, files, members, departments, branches, and billing', tags: ['Tenants'] },
      },
      '/folders': {
        get: { summary: 'List tenant folders and breadcrumb trail', tags: ['Folders'] },
        post: { summary: 'Create a new folder', tags: ['Folders'] },
      },
      '/folders/{folderId}': {
        patch: { summary: 'Rename, move, or star a folder', tags: ['Folders'] },
        delete: { summary: 'Soft-delete or permanently purge a folder and its contents', tags: ['Folders'] },
      },
      '/folders/{folderId}/restore': {
        post: { summary: 'Restore a trashed folder and its contents', tags: ['Folders'] },
      },
      '/files': {
        get: { summary: 'List, search, filter, and sort tenant files', tags: ['Files'] },
      },
      '/files/gallery': {
        get: { summary: 'List date-grouped photos and videos with year timeline counts', tags: ['Gallery'] },
      },
      '/files/{fileId}': {
        get: { summary: 'Get file metadata and version history', tags: ['Files'] },
        patch: { summary: 'Rename, move, or star a file', tags: ['Files'] },
        delete: { summary: 'Soft-delete or permanently purge a file', tags: ['Files'] },
      },
      '/files/{fileId}/copy': { post: { summary: 'Copy a file to a target folder', tags: ['Files'] } },
      '/files/{fileId}/restore': { post: { summary: 'Restore a trashed file', tags: ['Files'] } },
      '/files/{fileId}/verify': { post: { summary: 'Verify stored file SHA-256 integrity', tags: ['Files'] } },
      '/files/{fileId}/versions': { post: { summary: 'Upload a new version of an existing file', tags: ['Versions'] } },
      '/files/{fileId}/versions/{versionNumber}/restore': { post: { summary: 'Restore an earlier file version as the current head', tags: ['Versions'] } },
      '/files/bulk': { post: { summary: 'Perform bulk delete, restore, move, or star operations', tags: ['Files'] } },
      '/uploads': { post: { summary: 'Stream multipart file uploads with quota and SHA-256 duplicate detection', tags: ['Uploads'] } },
      '/uploads/jobs': { get: { summary: 'List tenant upload and download background jobs', tags: ['Uploads'] } },
      '/uploads/jobs/{jobId}/retry': { post: { summary: 'Retry and recover a failed upload job', tags: ['Uploads'] } },
      '/uploads/reconcile': { post: { summary: 'Reconcile workspace storage usage totals', tags: ['Uploads'] } },
      '/downloads/{fileId}': { get: { summary: 'Stream authenticated file download or HTTP Range 206 video/media preview', tags: ['Downloads'] } },
      '/vault/status': { get: { summary: 'Check Private Vault configuration, lock state, and encrypted file counts', tags: ['Private Vault'] } },
      '/vault/setup': { post: { summary: 'Initialize Private Vault with Argon2id password and wrapped AES-256-GCM master key', tags: ['Private Vault'] } },
      '/vault/unlock': { post: { summary: 'Verify Vault password and issue in-memory unlock session token', tags: ['Private Vault'] } },
      '/vault/lock': { post: { summary: 'Zero in-memory Vault Master Key and lock Private Vault', tags: ['Private Vault'] } },
      '/vault/files': { get: { summary: 'List encrypted Private Vault items (requires unlock token)', tags: ['Private Vault'] } },
      '/vault/upload': { post: { summary: 'Encrypt file with AES-256-GCM and store ciphertext in Telegram or staging', tags: ['Private Vault'] } },
      '/vault/files/{fileId}/content': { get: { summary: 'Verify GCM auth tag and return decrypted Private Vault file', tags: ['Private Vault'] } },
      '/vault/files/{fileId}': { delete: { summary: 'Permanently erase an encrypted Private Vault file', tags: ['Private Vault'] } },
      '/sync/overview': { get: { summary: 'Get cross-device sync state, known devices, auto-backup policies, and snapshot history', tags: ['Backup & Sync'] } },
      '/sync/policies': { post: { summary: 'Create an automatic Android, iOS, or Windows folder backup policy', tags: ['Backup & Sync'] } },
      '/sync/policies/{policyId}': {
        patch: { summary: 'Toggle or update an automatic backup policy', tags: ['Backup & Sync'] },
        delete: { summary: 'Delete an automatic backup policy', tags: ['Backup & Sync'] },
      },
      '/sync/push': { post: { summary: 'Push a verified workspace backup snapshot with conflict detection', tags: ['Backup & Sync'] } },
      '/sync/pull': { post: { summary: 'Pull the latest synchronized remote workspace state', tags: ['Backup & Sync'] } },
      '/sync/resolve-conflict': { post: { summary: 'Resolve an active sync conflict (Keep Local or Pull Remote)', tags: ['Backup & Sync'] } },
      '/telegram/status': { get: { summary: 'Get Telegram MTProto engine status, active storage routing, quota, and telemetry', tags: ['Telegram'] } },
      '/telegram/connections': { get: { summary: 'List tenant Telegram accounts and storage destinations (sanitized)', tags: ['Telegram'] } },
      '/telegram/connections/start': { post: { summary: 'Initiate Telegram MTProto phone OTP login handshake', tags: ['Telegram'] } },
      '/telegram/connections/{connectionId}/verify-otp': { post: { summary: 'Verify Telegram OTP code (or transition to 2FA)', tags: ['Telegram'] } },
      '/telegram/connections/{connectionId}/verify-2fa': { post: { summary: 'Complete Telegram Two-Step Verification (SRP) and encrypt session at rest', tags: ['Telegram'] } },
      '/telegram/connections/{connectionId}/cancel': { post: { summary: 'Cancel pending Telegram login handshake', tags: ['Telegram'] } },
      '/telegram/connections/{connectionId}/health': { post: { summary: 'Verify live Telegram session and destination health', tags: ['Telegram'] } },
      '/telegram/connections/{connectionId}/dialogs': { get: { summary: 'List available Saved Messages, private channels, and private groups', tags: ['Telegram'] } },
      '/telegram/connections/{connectionId}/destinations': { post: { summary: 'Link an existing destination or create a dedicated private Telegram storage channel', tags: ['Telegram'] } },
      '/telegram/destinations/{destinationId}/default': { patch: { summary: 'Set workspace default Telegram upload destination', tags: ['Telegram'] } },
      '/telegram/destinations/{destinationId}': { delete: { summary: 'Remove a configured Telegram storage destination', tags: ['Telegram'] } },
      '/telegram/connections/{connectionId}/disconnect': { post: { summary: 'Revoke remote Telegram session and wipe encrypted session data', tags: ['Telegram'] } },
      '/telegram/connections/{connectionId}': { delete: { summary: 'Delete a disconnected or failed Telegram connection record', tags: ['Telegram'] } },
      '/telegram/files/scan': { post: { summary: 'Scan Telegram-stored files to detect missing or inaccessible content', tags: ['Telegram'] } },
      '/telegram/files/{fileId}/sync-to-telegram': { post: { summary: 'Stream-migrate a locally staged file into the active Telegram storage destination', tags: ['Telegram'] } },
      '/business/overview': { get: { summary: 'Get company seat quota, members, departments, branches, and assignable roles', tags: ['Business'] } },
      '/business/members': { post: { summary: 'Add or invite an employee to a company workspace', tags: ['Business'] } },
      '/business/members/{membershipId}': {
        patch: { summary: 'Update employee role, department, branch, or active/suspended status', tags: ['Business'] },
        delete: { summary: 'Remove an employee from a company workspace', tags: ['Business'] },
      },
      '/business/departments': { post: { summary: 'Create a company department', tags: ['Business'] } },
      '/business/departments/{departmentId}': {
        patch: { summary: 'Update a department', tags: ['Business'] },
        delete: { summary: 'Delete a department', tags: ['Business'] },
      },
      '/business/branches': { post: { summary: 'Create a company branch', tags: ['Business'] } },
      '/business/branches/{branchId}': {
        patch: { summary: 'Update a branch', tags: ['Business'] },
        delete: { summary: 'Delete a branch', tags: ['Business'] },
      },
      '/sharing/permissions': {
        get: { summary: 'List internal file/folder permission grants', tags: ['Sharing'] },
        post: { summary: 'Grant internal user, department, branch, or workspace access', tags: ['Sharing'] },
      },
      '/sharing/permissions/{permissionId}': { delete: { summary: 'Revoke an internal share permission', tags: ['Sharing'] } },
      '/sharing/by-me': { get: { summary: 'List external share links and internal grants created in this workspace', tags: ['Sharing'] } },
      '/sharing/with-me': { get: { summary: 'List files and folders shared with the current user', tags: ['Sharing'] } },
      '/sharing/links': { post: { summary: 'Create an external share link with optional Argon2id password, expiry, and download cap', tags: ['Sharing'] } },
      '/sharing/links/{linkId}': {
        patch: { summary: 'Update or revoke an external share link', tags: ['Sharing'] },
        delete: { summary: 'Revoke an external share link', tags: ['Sharing'] },
      },
      '/sharing/public/{token}': { get: { summary: 'Inspect public shared link metadata (unauthenticated, rate-limited)', tags: ['Public Sharing'] } },
      '/sharing/public/{token}/unlock': { post: { summary: 'Unlock a password-protected share link', tags: ['Public Sharing'] } },
      '/sharing/public/{token}/download': { get: { summary: 'Stream a shared file download or safe preview', tags: ['Public Sharing'] } },
      '/billing/summary': { get: { summary: 'Get active workspace subscription, configurable plan tiers, and invoice history', tags: ['Billing'] } },
      '/billing/change-plan': { post: { summary: 'Switch workspace subscription tier and synchronize quotas', tags: ['Billing'] } },
      '/roles': { get: { summary: 'List system RBAC roles and mapped permissions', tags: ['RBAC'] } },
      '/permissions': { get: { summary: 'List granular permission definitions', tags: ['RBAC'] } },
      '/devices': { get: { summary: 'List registered user devices and active sessions', tags: ['Devices'] } },
      '/devices/{deviceId}/revoke': { post: { summary: 'Revoke a device and invalidate its sessions', tags: ['Devices'] } },
      '/devices/logout-all': { post: { summary: 'Revoke all sessions and devices for current user', tags: ['Devices'] } },
      '/activity': { get: { summary: 'List paginated tenant activity audit logs', tags: ['Activity'] } },
      '/admin/overview': { get: { summary: 'Super Admin platform metrics & health overview', tags: ['Admin'] } },
      '/admin/tenants': { get: { summary: 'Super Admin list all tenants', tags: ['Admin'] } },
      '/admin/tenants/{tenantId}/status': { patch: { summary: 'Suspend or activate a tenant', tags: ['Admin'] } },
      '/admin/tenants/{tenantId}/plan': { patch: { summary: 'Override a tenant subscription tier and quotas', tags: ['Admin'] } },
      '/admin/users': { get: { summary: 'Super Admin list all platform users', tags: ['Admin'] } },
      '/admin/users/{userId}/status': { patch: { summary: 'Suspend or activate a platform user', tags: ['Admin'] } },
      '/admin/plan-templates': { put: { summary: 'Update global configurable plan quota templates', tags: ['Admin'] } },
      '/admin/backups': {
        get: { summary: 'List platform disaster recovery backup snapshots', tags: ['Admin'] },
        post: { summary: 'Create a verified metadata, session, or configuration backup snapshot', tags: ['Admin'] },
      },
    },
  });
});

export default router;
