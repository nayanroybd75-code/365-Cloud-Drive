import { eq } from 'drizzle-orm';
import { db } from './index.ts';
import { permissions, rolePermissions, roles, systemSettings } from './schema.ts';

export const SYSTEM_PERMISSIONS = [
  { code: 'files.view', name: 'View Files', module: 'files', description: 'View files and folder listings inside the workspace' },
  { code: 'files.upload', name: 'Upload Files', module: 'files', description: 'Upload new files and versions to workspace storage' },
  { code: 'files.download', name: 'Download Files', module: 'files', description: 'Download files stored in workspace storage' },
  { code: 'folders.create', name: 'Create Folders', module: 'folders', description: 'Create and organize folders inside the workspace' },
  { code: 'files.rename', name: 'Rename & Move Files', module: 'files', description: 'Rename, move, and copy files and folders' },
  { code: 'files.delete', name: 'Delete Files', module: 'files', description: 'Move files and folders to trash or delete permanently' },
  { code: 'files.restore', name: 'Restore Files', module: 'files', description: 'Restore deleted files and folders from trash' },
  { code: 'files.share', name: 'Share Files', module: 'sharing', description: 'Share files internally or create external shared links' },
  { code: 'users.manage', name: 'Manage Users & Teams', module: 'members', description: 'Invite members, assign roles, departments, and branches' },
  { code: 'storage.manage', name: 'Manage Storage Connections', module: 'telegram', description: 'Connect, configure, and disconnect Telegram storage accounts' },
  { code: 'workspace.settings', name: 'Manage Workspace Settings', module: 'tenants', description: 'Update workspace configuration, quotas, and policies' },
  { code: 'platform.admin', name: 'Platform Administration', module: 'admin', description: 'Manage platform tenants, subscriptions, users, and system settings' },
] as const;

export const SYSTEM_ROLES = [
  {
    code: 'super_admin',
    name: 'Super Admin',
    scope: 'platform',
    description: 'Full platform governance across all tenants, users, subscriptions, and settings.',
    permissions: SYSTEM_PERMISSIONS.map((p) => p.code),
  },
  {
    code: 'platform_support_admin',
    name: 'Platform Support Admin',
    scope: 'platform',
    description: 'Operational support access for tenant health, audits, and user troubleshooting.',
    permissions: ['files.view', 'platform.admin'],
  },
  {
    code: 'company_owner',
    name: 'Company Owner',
    scope: 'company',
    description: 'Full administrative control over a company workspace, billing, storage, and employees.',
    permissions: [
      'files.view', 'files.upload', 'files.download', 'folders.create',
      'files.rename', 'files.delete', 'files.restore', 'files.share',
      'users.manage', 'storage.manage', 'workspace.settings',
    ],
  },
  {
    code: 'company_admin',
    name: 'Company Admin',
    scope: 'company',
    description: 'Manages employees, departments, branches, company Telegram accounts, and shared storage.',
    permissions: [
      'files.view', 'files.upload', 'files.download', 'folders.create',
      'files.rename', 'files.delete', 'files.restore', 'files.share',
      'users.manage', 'storage.manage', 'workspace.settings',
    ],
  },
  {
    code: 'department_manager',
    name: 'Department Manager',
    scope: 'company',
    description: 'Manages files, folders, sharing, and team access within assigned departments.',
    permissions: [
      'files.view', 'files.upload', 'files.download', 'folders.create',
      'files.rename', 'files.delete', 'files.restore', 'files.share',
      'users.manage',
    ],
  },
  {
    code: 'branch_manager',
    name: 'Branch Manager',
    scope: 'company',
    description: 'Manages branch files, sharing permissions, and branch team members.',
    permissions: [
      'files.view', 'files.upload', 'files.download', 'folders.create',
      'files.rename', 'files.delete', 'files.restore', 'files.share',
      'users.manage',
    ],
  },
  {
    code: 'employee',
    name: 'Employee',
    scope: 'company',
    description: 'Standard company member with file upload, download, folder, and sharing access.',
    permissions: [
      'files.view', 'files.upload', 'files.download', 'folders.create',
      'files.rename', 'files.delete', 'files.restore', 'files.share',
    ],
  },
  {
    code: 'read_only_user',
    name: 'Read-only User',
    scope: 'company',
    description: 'View and download authorized files without modifying workspace contents.',
    permissions: ['files.view', 'files.download'],
  },
  {
    code: 'personal_owner',
    name: 'Personal Account Owner',
    scope: 'personal',
    description: 'Full control over personal cloud workspace, personal Telegram connections, and private shares.',
    permissions: [
      'files.view', 'files.upload', 'files.download', 'folders.create',
      'files.rename', 'files.delete', 'files.restore', 'files.share',
      'storage.manage', 'workspace.settings',
    ],
  },
] as const;

export const DEFAULT_PLAN_TEMPLATES = {
  free: {
    name: 'Free',
    audience: 'For individual evaluation',
    maxUsers: 1,
    storageQuotaBytes: 5 * 1024 * 1024 * 1024, // 5 GiB
    maxFileSizeBytes: 500 * 1024 * 1024, // 500 MiB
    maxTelegramAccounts: 1,
    maxDevices: 3,
    maxShareLinks: 10,
    retentionDays: 30,
  },
  personal: {
    name: 'Personal',
    audience: 'For individual power users',
    maxUsers: 1,
    storageQuotaBytes: 100 * 1024 * 1024 * 1024, // 100 GiB
    maxFileSizeBytes: 2 * 1024 * 1024 * 1024, // 2 GiB (Telegram standard limit)
    maxTelegramAccounts: 2,
    maxDevices: 6,
    maxShareLinks: 100,
    retentionDays: 90,
  },
  business: {
    name: 'Business',
    audience: 'For growing teams and departments',
    maxUsers: 25,
    storageQuotaBytes: 1024 * 1024 * 1024 * 1024, // 1 TiB
    maxFileSizeBytes: 2 * 1024 * 1024 * 1024, // 2 GiB
    maxTelegramAccounts: 5,
    maxDevices: 50,
    maxShareLinks: 500,
    retentionDays: 180,
  },
  enterprise: {
    name: 'Enterprise',
    audience: 'For multi-branch organizations',
    maxUsers: 250,
    storageQuotaBytes: 10 * 1024 * 1024 * 1024 * 1024, // 10 TiB
    maxFileSizeBytes: 4 * 1024 * 1024 * 1024, // 4 GiB (Telegram Premium accounts)
    maxTelegramAccounts: 25,
    maxDevices: 500,
    maxShareLinks: 5000,
    retentionDays: 365,
  },
};

let seedPromise: Promise<void> | null = null;

export async function ensureSystemSeeded(): Promise<void> {
  if (!seedPromise) {
    seedPromise = runSeed().catch((err) => {
      seedPromise = null;
      throw err;
    });
  }
  return seedPromise;
}

async function runSeed(): Promise<void> {
  // Upsert permissions
  const permIdByCode = new Map<string, string>();
  for (const perm of SYSTEM_PERMISSIONS) {
    const [row] = await db
      .insert(permissions)
      .values(perm)
      .onConflictDoUpdate({
        target: permissions.code,
        set: {
          name: perm.name,
          module: perm.module,
          description: perm.description,
        },
      })
      .returning({ id: permissions.id, code: permissions.code });
    if (row) {
      permIdByCode.set(row.code, row.id);
    }
  }

  // Upsert roles & mappings
  for (const roleDef of SYSTEM_ROLES) {
    const [roleRow] = await db
      .insert(roles)
      .values({
        code: roleDef.code,
        name: roleDef.name,
        scope: roleDef.scope,
        description: roleDef.description,
        isSystem: true,
      })
      .onConflictDoUpdate({
        target: roles.code,
        set: {
          name: roleDef.name,
          scope: roleDef.scope,
          description: roleDef.description,
          updatedAt: new Date(),
        },
      })
      .returning({ id: roles.id });

    if (roleRow) {
      for (const permCode of roleDef.permissions) {
        const permissionId = permIdByCode.get(permCode);
        if (permissionId) {
          await db
            .insert(rolePermissions)
            .values({ roleId: roleRow.id, permissionId })
            .onConflictDoNothing();
        }
      }
    }
  }

  // Upsert default system settings (configurable subscription quotas, no hardcoded prices)
  const existingSetting = await db
    .select({ id: systemSettings.id })
    .from(systemSettings)
    .where(eq(systemSettings.key, 'subscription_plan_templates'))
    .limit(1);

  if (existingSetting.length === 0) {
    await db
      .insert(systemSettings)
      .values({
        key: 'subscription_plan_templates',
        valueJson: DEFAULT_PLAN_TEMPLATES as unknown as Record<string, unknown>,
        description: 'Configurable quota templates for Free, Personal, Business, and Enterprise plans. Pricing is configured via the billing module.',
      })
      .onConflictDoNothing();
  }
}
