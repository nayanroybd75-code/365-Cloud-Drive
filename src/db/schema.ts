import { relations } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

// 1. users
export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    firebaseUid: text('firebase_uid').unique(),
    email: text('email').notNull().unique(),
    passwordHash: text('password_hash'),
    fullName: text('full_name').notNull(),
    avatarUrl: text('avatar_url'),
    emailVerified: boolean('email_verified').notNull().default(false),
    status: text('status').notNull().default('active'), // active | suspended
    isSuperAdmin: boolean('is_super_admin').notNull().default(false),
    platformRole: text('platform_role'), // super_admin | platform_support_admin | null
    preferredLocale: text('preferred_locale').notNull().default('en'),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_users_status').on(table.status),
    index('idx_users_created_at').on(table.createdAt),
  ],
);

// 2. tenants
export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    type: text('type').notNull().default('personal'), // personal | company
    status: text('status').notNull().default('active'), // active | suspended
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    storageQuotaBytes: bigint('storage_quota_bytes', { mode: 'number' })
      .notNull()
      .default(5368709120), // 5 GiB default free quota
    maxUsers: integer('max_users').notNull().default(1),
    maxTelegramAccounts: integer('max_telegram_accounts').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_tenants_owner_user_id').on(table.ownerUserId),
    index('idx_tenants_type_status').on(table.type, table.status),
  ],
);

// 3. roles
export const roles = pgTable(
  'roles',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    scope: text('scope').notNull(), // platform | company | personal
    description: text('description').notNull(),
    isSystem: boolean('is_system').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_roles_scope').on(table.scope)],
);

// 4. permissions
export const permissions = pgTable(
  'permissions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    module: text('module').notNull(),
    description: text('description').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_permissions_module').on(table.module)],
);

// 5. role_permissions
export const rolePermissions = pgTable(
  'role_permissions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    permissionId: uuid('permission_id')
      .notNull()
      .references(() => permissions.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_role_permissions_pair').on(table.roleId, table.permissionId),
  ],
);

// 6. departments
export const departments = pgTable(
  'departments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    managerUserId: uuid('manager_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_departments_tenant_id').on(table.tenantId),
    uniqueIndex('uq_departments_tenant_name').on(table.tenantId, table.name),
  ],
);

// 7. branches
export const branches = pgTable(
  'branches',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    location: text('location'),
    managerUserId: uuid('manager_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_branches_tenant_id').on(table.tenantId),
    uniqueIndex('uq_branches_tenant_name').on(table.tenantId, table.name),
  ],
);

// 8. tenant_memberships
export const tenantMemberships = pgTable(
  'tenant_memberships',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'restrict' }),
    departmentId: uuid('department_id').references(() => departments.id, {
      onDelete: 'set null',
    }),
    branchId: uuid('branch_id').references(() => branches.id, {
      onDelete: 'set null',
    }),
    status: text('status').notNull().default('active'), // active | invited | suspended
    invitedByUserId: uuid('invited_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_tenant_memberships_tenant_user').on(table.tenantId, table.userId),
    index('idx_tenant_memberships_user_id').on(table.userId),
    index('idx_tenant_memberships_tenant_id').on(table.tenantId),
  ],
);

// 9. devices
export const devices = pgTable(
  'devices',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    deviceName: text('device_name').notNull(),
    deviceType: text('device_type').notNull().default('web'), // web | android | ios | windows
    osInfo: text('os_info'),
    userAgent: text('user_agent'),
    ipAddress: text('ip_address'),
    lastActiveAt: timestamp('last_active_at', { withTimezone: true }).notNull().defaultNow(),
    isRevoked: boolean('is_revoked').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_devices_user_id').on(table.userId),
    index('idx_devices_revoked').on(table.userId, table.isRevoked),
  ],
);

// 10. user_sessions
export const userSessions = pgTable(
  'user_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'set null' }),
    deviceId: uuid('device_id').references(() => devices.id, { onDelete: 'cascade' }),
    refreshTokenHash: text('refresh_token_hash').notNull().unique(),
    accessTokenJti: text('access_token_jti').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_user_sessions_user_id').on(table.userId),
    index('idx_user_sessions_device_id').on(table.deviceId),
    index('idx_user_sessions_jti').on(table.accessTokenJti),
  ],
);

// 11. telegram_connections
export const telegramConnections = pgTable(
  'telegram_connections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    scope: text('scope').notNull().default('personal'), // personal | company
    phoneMasked: text('phone_masked').notNull(),
    telegramUserId: text('telegram_user_id'),
    username: text('username'),
    encryptedSession: text('encrypted_session'),
    sessionIv: text('session_iv'),
    sessionAuthTag: text('session_auth_tag'),
    status: text('status').notNull().default('disconnected'), // pending_otp | pending_2fa | connected | disconnected | error
    lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_telegram_connections_tenant_id').on(table.tenantId),
    index('idx_telegram_connections_user_id').on(table.userId),
  ],
);

// 12. telegram_storage_destinations
export const telegramStorageDestinations = pgTable(
  'telegram_storage_destinations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    telegramConnectionId: uuid('telegram_connection_id')
      .notNull()
      .references(() => telegramConnections.id, { onDelete: 'cascade' }),
    destinationType: text('destination_type').notNull().default('saved_messages'), // saved_messages | private_channel | private_group
    telegramChatId: text('telegram_chat_id').notNull(),
    title: text('title').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    isHealthy: boolean('is_healthy').notNull().default(true),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_tg_destinations_tenant_id').on(table.tenantId),
    index('idx_tg_destinations_connection_id').on(table.telegramConnectionId),
  ],
);

// 13. folders
export const folders = pgTable(
  'folders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id').references((): AnyPgColumn => folders.id, {
      onDelete: 'cascade',
    }),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    path: text('path').notNull(),
    color: text('color'),
    isStarred: boolean('is_starred').notNull().default(false),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_folders_tenant_parent').on(table.tenantId, table.parentId),
    index('idx_folders_tenant_deleted').on(table.tenantId, table.deletedAt),
  ],
);

// 14. files
export const files = pgTable(
  'files',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    folderId: uuid('folder_id').references(() => folders.id, { onDelete: 'set null' }),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    originalName: text('original_name').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    sha256Checksum: text('sha256_checksum'),
    storageProvider: text('storage_provider').notNull().default('telegram'), // telegram | local_staging
    telegramConnectionId: uuid('telegram_connection_id').references(
      () => telegramConnections.id,
      { onDelete: 'set null' },
    ),
    telegramDestinationId: uuid('telegram_destination_id').references(
      () => telegramStorageDestinations.id,
      { onDelete: 'set null' },
    ),
    telegramChatId: text('telegram_chat_id'),
    telegramMessageId: text('telegram_message_id'),
    telegramFileId: text('telegram_file_id'),
    uploadStatus: text('upload_status').notNull().default('pending'), // pending | uploading | completed | failed | missing
    currentVersion: integer('current_version').notNull().default(1),
    isStarred: boolean('is_starred').notNull().default(false),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_files_tenant_folder').on(table.tenantId, table.folderId),
    index('idx_files_tenant_deleted').on(table.tenantId, table.deletedAt),
    index('idx_files_tenant_checksum').on(table.tenantId, table.sha256Checksum),
    index('idx_files_upload_status').on(table.tenantId, table.uploadStatus),
  ],
);

// 15. file_parts
export const fileParts = pgTable(
  'file_parts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    partIndex: integer('part_index').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256Checksum: text('sha256_checksum'),
    telegramMessageId: text('telegram_message_id'),
    telegramFileId: text('telegram_file_id'),
    status: text('status').notNull().default('pending'), // pending | uploaded | verified | missing
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_file_parts_file_part_index').on(table.fileId, table.partIndex),
    index('idx_file_parts_tenant_id').on(table.tenantId),
  ],
);

// 16. file_versions
export const fileVersions = pgTable(
  'file_versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    versionNumber: integer('version_number').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256Checksum: text('sha256_checksum'),
    telegramMessageId: text('telegram_message_id'),
    telegramFileId: text('telegram_file_id'),
    uploadedByUserId: uuid('uploaded_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    changeNote: text('change_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_file_versions_file_num').on(table.fileId, table.versionNumber),
    index('idx_file_versions_tenant_id').on(table.tenantId),
  ],
);

// 17. file_permissions
export const filePermissions = pgTable(
  'file_permissions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id').references(() => files.id, { onDelete: 'cascade' }),
    folderId: uuid('folder_id').references(() => folders.id, { onDelete: 'cascade' }),
    subjectType: text('subject_type').notNull(), // user | department | branch | tenant
    subjectId: uuid('subject_id').notNull(),
    permissionLevel: text('permission_level').notNull().default('view'), // view | download | edit | manage
    grantedByUserId: uuid('granted_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_file_permissions_tenant_id').on(table.tenantId),
    index('idx_file_permissions_subject').on(table.subjectType, table.subjectId),
  ],
);

// 18. shared_links
export const sharedLinks = pgTable(
  'shared_links',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id').references(() => files.id, { onDelete: 'cascade' }),
    folderId: uuid('folder_id').references(() => folders.id, { onDelete: 'cascade' }),
    createdByUserId: uuid('created_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    token: text('token').notNull().unique(),
    permission: text('permission').notNull().default('view'), // view | download
    passwordHash: text('password_hash'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    maxDownloads: integer('max_downloads'),
    downloadCount: integer('download_count').notNull().default(0),
    isRevoked: boolean('is_revoked').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_shared_links_tenant_id').on(table.tenantId),
    index('idx_shared_links_expires_at').on(table.expiresAt),
  ],
);

// 19. subscriptions
export const subscriptions = pgTable(
  'subscriptions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .unique()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    planCode: text('plan_code').notNull().default('free'), // free | personal | business | enterprise
    status: text('status').notNull().default('active'), // active | trialing | past_due | canceled
    maxUsers: integer('max_users').notNull().default(1),
    storageQuotaBytes: bigint('storage_quota_bytes', { mode: 'number' })
      .notNull()
      .default(5368709120),
    maxFileSizeBytes: bigint('max_file_size_bytes', { mode: 'number' })
      .notNull()
      .default(524288000), // 500 MiB default free single-file cap
    maxTelegramAccounts: integer('max_telegram_accounts').notNull().default(1),
    maxDevices: integer('max_devices').notNull().default(3),
    maxShareLinks: integer('max_share_links').notNull().default(10),
    retentionDays: integer('retention_days').notNull().default(30),
    currentPeriodStart: timestamp('current_period_start', { withTimezone: true })
      .notNull()
      .defaultNow(),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_subscriptions_plan_status').on(table.planCode, table.status)],
);

// 20. billing_records
export const billingRecords = pgTable(
  'billing_records',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    subscriptionId: uuid('subscription_id')
      .notNull()
      .references(() => subscriptions.id, { onDelete: 'cascade' }),
    invoiceNumber: text('invoice_number').notNull().unique(),
    amountCents: integer('amount_cents').notNull().default(0),
    currency: text('currency').notNull().default('USD'),
    status: text('status').notNull().default('draft'), // draft | paid | failed | void
    billingPeriodStart: timestamp('billing_period_start', { withTimezone: true }).notNull(),
    billingPeriodEnd: timestamp('billing_period_end', { withTimezone: true }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    externalProvider: text('external_provider'),
    externalReference: text('external_reference'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_billing_records_tenant_id').on(table.tenantId)],
);

// 21. activity_logs
export const activityLogs = pgTable(
  'activity_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id'),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().default({}),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_activity_logs_tenant_created').on(table.tenantId, table.createdAt),
    index('idx_activity_logs_actor').on(table.actorUserId),
  ],
);

// 22. upload_jobs
export const uploadJobs = pgTable(
  'upload_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id').references(() => files.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    telegramConnectionId: uuid('telegram_connection_id').references(
      () => telegramConnections.id,
      { onDelete: 'set null' },
    ),
    status: text('status').notNull().default('queued'), // queued | processing | completed | failed | retrying
    progressPercent: integer('progress_percent').notNull().default(0),
    bytesTransferred: bigint('bytes_transferred', { mode: 'number' }).notNull().default(0),
    totalBytes: bigint('total_bytes', { mode: 'number' }).notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    errorMessage: text('error_message'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_upload_jobs_tenant_status').on(table.tenantId, table.status),
  ],
);

// 23. download_jobs
export const downloadJobs = pgTable(
  'download_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('queued'), // queued | processing | completed | failed | retrying
    progressPercent: integer('progress_percent').notNull().default(0),
    bytesTransferred: bigint('bytes_transferred', { mode: 'number' }).notNull().default(0),
    totalBytes: bigint('total_bytes', { mode: 'number' }).notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    errorMessage: text('error_message'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_download_jobs_tenant_status').on(table.tenantId, table.status),
  ],
);

// 24. backup_jobs
export const backupJobs = pgTable(
  'backup_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    initiatedByUserId: uuid('initiated_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    backupType: text('backup_type').notNull(), // metadata_postgres | encrypted_sessions | config_snapshot
    status: text('status').notNull().default('queued'), // queued | running | completed | failed
    artifactPath: text('artifact_path'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).default(0),
    checksum: text('checksum'),
    notes: text('notes'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_backup_jobs_status').on(table.status)],
);

// 25. system_settings
export const systemSettings = pgTable('system_settings', {
  id: uuid('id').defaultRandom().primaryKey(),
  key: text('key').notNull().unique(),
  valueJson: jsonb('value_json').$type<Record<string, unknown>>().notNull(),
  description: text('description').notNull(),
  updatedByUserId: uuid('updated_by_user_id').references(() => users.id, {
    onDelete: 'set null',
  }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// 26. vault_configs (Per-user Private Vault AES-256-GCM key wrapping & passcode hash)
export const vaultConfigs = pgTable(
  'vault_configs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    passcodeHash: text('passcode_hash').notNull(),
    kdfSalt: text('kdf_salt').notNull(),
    wrappedKeyCiphertext: text('wrapped_key_ciphertext').notNull(),
    wrappedKeyIv: text('wrapped_key_iv').notNull(),
    wrappedKeyAuthTag: text('wrapped_key_auth_tag').notNull(),
    autoLockMinutes: integer('auto_lock_minutes').notNull().default(15),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_vault_configs_tenant_user').on(table.tenantId, table.userId),
  ],
);

// 27. vault_files (AES-256-GCM encrypted files stored in Private Vault)
export const vaultFiles = pgTable(
  'vault_files',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    mimeType: text('mime_type').notNull(),
    category: text('category').notNull().default('file'), // photo | video | document | file
    originalSizeBytes: bigint('original_size_bytes', { mode: 'number' }).notNull().default(0),
    encryptedSizeBytes: bigint('encrypted_size_bytes', { mode: 'number' }).notNull().default(0),
    sha256Checksum: text('sha256_checksum'),
    encryptionIv: text('encryption_iv').notNull(),
    encryptionAuthTag: text('encryption_auth_tag').notNull(),
    storageProvider: text('storage_provider').notNull().default('local_staging'),
    telegramConnectionId: uuid('telegram_connection_id').references(
      () => telegramConnections.id,
      { onDelete: 'set null' },
    ),
    telegramChatId: text('telegram_chat_id'),
    telegramMessageId: text('telegram_message_id'),
    telegramFileId: text('telegram_file_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_vault_files_tenant_owner').on(table.tenantId, table.ownerUserId),
    index('idx_vault_files_category').on(table.tenantId, table.ownerUserId, table.category),
  ],
);

// 28. sync_policies (Automatic Backup & Sync rules for Android, iOS, Windows, Web)
export const syncPolicies = pgTable(
  'sync_policies',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    deviceId: uuid('device_id').references(() => devices.id, { onDelete: 'set null' }),
    platform: text('platform').notNull().default('windows'), // android | ios | windows | web
    folderLabel: text('folder_label').notNull(),
    sourcePath: text('source_path').notNull(),
    targetFolderId: uuid('target_folder_id').references(() => folders.id, {
      onDelete: 'set null',
    }),
    autoBackupEnabled: boolean('auto_backup_enabled').notNull().default(true),
    wifiOnly: boolean('wifi_only').notNull().default(true),
    encryptSnapshots: boolean('encrypt_snapshots').notNull().default(true),
    intervalMinutes: integer('interval_minutes').notNull().default(30),
    status: text('status').notNull().default('synced'), // synced | syncing | paused | conflict
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_sync_policies_tenant_user').on(table.tenantId, table.userId),
  ],
);

// 29. sync_snapshots (Cross-device push/pull/conflict audit snapshots)
export const syncSnapshots = pgTable(
  'sync_snapshots',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    deviceId: uuid('device_id').references(() => devices.id, { onDelete: 'set null' }),
    direction: text('direction').notNull().default('push'), // push | pull | auto_backup
    destinationProvider: text('destination_provider').notNull().default('telegram'),
    localRecordCount: integer('local_record_count').notNull().default(0),
    remoteRecordCount: integer('remote_record_count').notNull().default(0),
    filesSynced: integer('files_synced').notNull().default(0),
    bytesSynced: bigint('bytes_synced', { mode: 'number' }).notNull().default(0),
    hasConflict: boolean('has_conflict').notNull().default(false),
    conflictResolution: text('conflict_resolution'), // keep_local | pull_remote | merged | null
    checksum: text('checksum'),
    status: text('status').notNull().default('completed'), // completed | conflict | failed
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_sync_snapshots_tenant_created').on(table.tenantId, table.createdAt),
  ],
);

// Drizzle Relations
export const usersRelations = relations(users, ({ many }) => ({
  memberships: many(tenantMemberships),
  devices: many(devices),
  sessions: many(userSessions),
}));

export const tenantsRelations = relations(tenants, ({ one, many }) => ({
  owner: one(users, {
    fields: [tenants.ownerUserId],
    references: [users.id],
  }),
  memberships: many(tenantMemberships),
  departments: many(departments),
  branches: many(branches),
  folders: many(folders),
  files: many(files),
  subscription: one(subscriptions),
}));

export const tenantMembershipsRelations = relations(tenantMemberships, ({ one }) => ({
  tenant: one(tenants, {
    fields: [tenantMemberships.tenantId],
    references: [tenants.id],
  }),
  user: one(users, {
    fields: [tenantMemberships.userId],
    references: [users.id],
  }),
  role: one(roles, {
    fields: [tenantMemberships.roleId],
    references: [roles.id],
  }),
  department: one(departments, {
    fields: [tenantMemberships.departmentId],
    references: [departments.id],
  }),
  branch: one(branches, {
    fields: [tenantMemberships.branchId],
    references: [branches.id],
  }),
}));

export const rolesRelations = relations(roles, ({ many }) => ({
  rolePermissions: many(rolePermissions),
}));

export const permissionsRelations = relations(permissions, ({ many }) => ({
  rolePermissions: many(rolePermissions),
}));

export const rolePermissionsRelations = relations(rolePermissions, ({ one }) => ({
  role: one(roles, {
    fields: [rolePermissions.roleId],
    references: [roles.id],
  }),
  permission: one(permissions, {
    fields: [rolePermissions.permissionId],
    references: [permissions.id],
  }),
}));
