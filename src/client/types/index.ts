export type NavSection =
  | 'dashboard'
  | 'my-files'
  | 'gallery'
  | 'music'
  | 'private-vault'
  | 'backup-sync'
  | 'shared-with-me'
  | 'shared-by-me'
  | 'recent'
  | 'starred'
  | 'trash'
  | 'telegram-storage'
  | 'native-apps'
  | 'devices'
  | 'team'
  | 'activity'
  | 'billing'
  | 'settings'
  | 'help'
  | 'super-admin';

export interface UserProfile {
  id: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
  isSuperAdmin: boolean;
  platformRole: string | null;
  preferredLocale: string;
  authMethod: 'firebase' | 'password';
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  type: 'personal' | 'company' | string;
  status: 'active' | 'suspended' | string;
  storageQuotaBytes: number;
  maxUsers: number;
  maxTelegramAccounts: number;
  role: {
    code: string;
    name: string;
  };
  permissions: string[];
}

export interface DashboardData {
  tenant: {
    id: string;
    name: string;
    slug: string;
    type: string;
    status: string;
    roleCode: string;
    roleName: string;
    permissions: string[];
  };
  metrics: {
    totalStorageUsedBytes: number;
    storageQuotaBytes: number;
    availableStorageBytes: number;
    totalFiles: number;
    totalFolders: number;
    connectedTelegramAccounts: number;
    totalTelegramAccounts: number;
    activeDevices: number;
    memberCount: number;
  };
  subscription: {
    planCode: string;
    status: string;
    maxUsers: number;
    storageQuotaBytes: number;
    maxFileSizeBytes: number;
    maxTelegramAccounts: number;
    maxDevices: number;
    maxShareLinks: number;
    retentionDays: number;
    currentPeriodEnd: string | null;
  } | null;
  telegramAccounts: {
    id: string;
    label: string;
    scope: string;
    phoneMasked: string;
    username: string | null;
    status: string;
    lastVerifiedAt: string | null;
  }[];
  recentFiles: {
    id: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    storageProvider: string;
    uploadStatus: string;
    isStarred: boolean;
    updatedAt: string;
    ownerName?: string | null;
    ownerEmail?: string | null;
  }[];
  recentActivity: ActivityLogRecord[];
  uploadActivity: {
    id: string;
    status: string;
    progressPercent: number;
    bytesTransferred: number;
    totalBytes: number;
    errorMessage: string | null;
    createdAt: string;
  }[];
  storageSeries: {
    date: string;
    uploadedBytes: number;
    filesCount: number;
  }[];
  categoryBreakdown?: {
    documents: { bytes: number; count: number };
    images: { bytes: number; count: number };
    videos: { bytes: number; count: number };
    others: { bytes: number; count: number };
  };
  storageByRole?: {
    roleCode: string;
    roleName: string;
    bytes: number;
    fileCount: number;
  }[];
  vaultSummary?: {
    encryptedFiles: number;
    encryptedBytes: number;
  };
  storageSummary: {
    activeProvider: 'telegram' | 'local_staging';
    defaultDestinationTitle: string | null;
    defaultConnectionLabel: string | null;
    telegramBytes: number;
    telegramFiles: number;
    stagedBytes: number;
    stagedFiles: number;
  };
  telegramEngineConfigured: boolean;
}

export interface ActivityLogRecord {
  id: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadataJson: Record<string, unknown> | null;
  ipAddress?: string | null;
  createdAt: string;
  actorName: string | null;
  actorEmail: string | null;
}

export interface WorkspaceData {
  folders: {
    id: string;
    parentId: string | null;
    name: string;
    path: string;
    isStarred: boolean;
    updatedAt: string;
  }[];
  files: {
    id: string;
    folderId: string | null;
    name: string;
    mimeType: string;
    sizeBytes: number;
    uploadStatus: string;
    isStarred: boolean;
    updatedAt: string;
  }[];
  trashFiles: {
    id: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    deletedAt: string;
  }[];
  sharedLinks: {
    id: string;
    fileId: string | null;
    folderId: string | null;
    permission: string;
    expiresAt: string | null;
    downloadCount: number;
    isRevoked: boolean;
    createdAt: string;
  }[];
  members: {
    membershipId: string;
    userId: string;
    fullName: string;
    email: string;
    status: string;
    roleCode: string;
    roleName: string;
    departmentName: string | null;
    branchName: string | null;
    joinedAt: string;
  }[];
  departments: { id: string; name: string; description: string | null }[];
  branches: { id: string; name: string; location: string | null }[];
  telegramConnections: {
    id: string;
    label: string;
    scope: string;
    phoneMasked: string;
    username: string | null;
    status: string;
    lastVerifiedAt: string | null;
    lastError: string | null;
  }[];
  subscription: {
    planCode: string;
    status: string;
    maxUsers: number;
    storageQuotaBytes: number;
    maxFileSizeBytes: number;
    maxTelegramAccounts: number;
    maxDevices: number;
    maxShareLinks: number;
    retentionDays: number;
    currentPeriodEnd: string | null;
  } | null;
  billingRecords: {
    id: string;
    invoiceNumber: string;
    amountCents: number;
    currency: string;
    status: string;
    billingPeriodStart: string;
    billingPeriodEnd: string;
    createdAt: string;
  }[];
}

export interface DeviceRecord {
  id: string;
  deviceName: string;
  deviceType: 'web' | 'android' | 'ios' | 'windows' | string;
  osInfo: string | null;
  ipAddress: string | null;
  lastActiveAt: string;
  isRevoked: boolean;
  createdAt: string;
  activeSessions: number;
}

export interface RoleRecord {
  id: string;
  code: string;
  name: string;
  scope: string;
  description: string;
  permissions: string[];
}

export interface AdminOverviewData {
  stats: {
    totalUsers: number;
    totalCompanies: number;
    totalPersonalWorkspaces: number;
    activeSubscriptions: number;
    totalFiles: number;
    totalStorageBytes: number;
    telegramConnections: number;
    failedJobs: number;
  };
  planTemplates: Record<
    string,
    {
      name: string;
      audience: string;
      maxUsers: number;
      storageQuotaBytes: number;
      maxFileSizeBytes: number;
      maxTelegramAccounts: number;
      maxDevices: number;
      maxShareLinks: number;
      retentionDays: number;
    }
  > | null;
  recentAudit: {
    id: string;
    action: string;
    resourceType: string;
    createdAt: string;
    actorEmail: string | null;
  }[];
  telegramEngineConfigured: boolean;
}
