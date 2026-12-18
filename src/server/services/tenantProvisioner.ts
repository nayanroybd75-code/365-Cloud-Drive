import crypto from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  branches,
  departments,
  folders,
  roles,
  subscriptions,
  tenantMemberships,
  tenants,
} from '../../db/schema.ts';
import { DEFAULT_PLAN_TEMPLATES, ensureSystemSeeded } from '../../db/seed.ts';

function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base || 'workspace'}-${suffix}`;
}

export async function ensurePersonalWorkspaceForUser(user: {
  id: string;
  fullName: string;
  email: string;
}) {
  await ensureSystemSeeded();

  const existing = await db
    .select({
      tenantId: tenantMemberships.tenantId,
      tenantType: tenants.type,
    })
    .from(tenantMemberships)
    .innerJoin(tenants, eq(tenantMemberships.tenantId, tenants.id))
    .where(
      and(
        eq(tenantMemberships.userId, user.id),
        eq(tenants.type, 'personal'),
        isNull(tenants.deletedAt),
      ),
    )
    .limit(1);

  if (existing.length > 0) {
    return existing[0].tenantId;
  }

  const [personalRole] = await db
    .select({ id: roles.id })
    .from(roles)
    .where(eq(roles.code, 'personal_owner'))
    .limit(1);

  if (!personalRole) {
    throw new Error('System roles not initialized');
  }

  const freePlan = DEFAULT_PLAN_TEMPLATES.free;
  const workspaceName = `${user.fullName.split(' ')[0] || 'Personal'}'s Drive`;

  const [tenant] = await db
    .insert(tenants)
    .values({
      name: workspaceName,
      slug: slugify(`${user.fullName}-personal`),
      type: 'personal',
      status: 'active',
      ownerUserId: user.id,
      storageQuotaBytes: freePlan.storageQuotaBytes,
      maxUsers: freePlan.maxUsers,
      maxTelegramAccounts: freePlan.maxTelegramAccounts,
    })
    .returning();

  await db.insert(tenantMemberships).values({
    tenantId: tenant.id,
    userId: user.id,
    roleId: personalRole.id,
    status: 'active',
  });

  await db.insert(subscriptions).values({
    tenantId: tenant.id,
    planCode: 'free',
    status: 'active',
    maxUsers: freePlan.maxUsers,
    storageQuotaBytes: freePlan.storageQuotaBytes,
    maxFileSizeBytes: freePlan.maxFileSizeBytes,
    maxTelegramAccounts: freePlan.maxTelegramAccounts,
    maxDevices: freePlan.maxDevices,
    maxShareLinks: freePlan.maxShareLinks,
    retentionDays: freePlan.retentionDays,
  });

  // Create standard starter folders
  await db.insert(folders).values([
    {
      tenantId: tenant.id,
      ownerUserId: user.id,
      name: 'Documents',
      path: '/Documents',
    },
    {
      tenantId: tenant.id,
      ownerUserId: user.id,
      name: 'Media',
      path: '/Media',
    },
  ]);

  return tenant.id;
}

export async function createCompanyWorkspace(params: {
  ownerUserId: string;
  companyName: string;
  initialDepartmentName?: string;
  initialBranchName?: string;
  initialBranchLocation?: string;
}) {
  await ensureSystemSeeded();

  const [ownerRole] = await db
    .select({ id: roles.id })
    .from(roles)
    .where(eq(roles.code, 'company_owner'))
    .limit(1);

  if (!ownerRole) {
    throw new Error('System roles not initialized');
  }

  const businessPlan = DEFAULT_PLAN_TEMPLATES.business;

  const [tenant] = await db
    .insert(tenants)
    .values({
      name: params.companyName.trim(),
      slug: slugify(params.companyName),
      type: 'company',
      status: 'active',
      ownerUserId: params.ownerUserId,
      storageQuotaBytes: businessPlan.storageQuotaBytes,
      maxUsers: businessPlan.maxUsers,
      maxTelegramAccounts: businessPlan.maxTelegramAccounts,
    })
    .returning();

  let deptId: string | null = null;
  if (params.initialDepartmentName?.trim()) {
    const [dept] = await db
      .insert(departments)
      .values({
        tenantId: tenant.id,
        name: params.initialDepartmentName.trim(),
        description: 'Primary organization department',
        managerUserId: params.ownerUserId,
      })
      .returning({ id: departments.id });
    deptId = dept?.id ?? null;
  }

  let branchId: string | null = null;
  if (params.initialBranchName?.trim()) {
    const [branch] = await db
      .insert(branches)
      .values({
        tenantId: tenant.id,
        name: params.initialBranchName.trim(),
        location: params.initialBranchLocation?.trim() || 'Headquarters',
        managerUserId: params.ownerUserId,
      })
      .returning({ id: branches.id });
    branchId = branch?.id ?? null;
  }

  await db.insert(tenantMemberships).values({
    tenantId: tenant.id,
    userId: params.ownerUserId,
    roleId: ownerRole.id,
    departmentId: deptId,
    branchId: branchId,
    status: 'active',
  });

  await db.insert(subscriptions).values({
    tenantId: tenant.id,
    planCode: 'business',
    status: 'trialing',
    maxUsers: businessPlan.maxUsers,
    storageQuotaBytes: businessPlan.storageQuotaBytes,
    maxFileSizeBytes: businessPlan.maxFileSizeBytes,
    maxTelegramAccounts: businessPlan.maxTelegramAccounts,
    maxDevices: businessPlan.maxDevices,
    maxShareLinks: businessPlan.maxShareLinks,
    retentionDays: businessPlan.retentionDays,
  });

  await db.insert(folders).values([
    {
      tenantId: tenant.id,
      ownerUserId: params.ownerUserId,
      name: 'Company Shared',
      path: '/Company Shared',
    },
    {
      tenantId: tenant.id,
      ownerUserId: params.ownerUserId,
      name: 'Policies & Operations',
      path: '/Policies & Operations',
    },
  ]);

  return tenant;
}
