import type { NextFunction, Response } from 'express';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  permissions,
  rolePermissions,
  roles,
  tenantMemberships,
  tenants,
} from '../../db/schema.ts';
import type { AuthRequest } from './auth.ts';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getTenantPermissionsForUser(userId: string, tenantId: string) {
  const [membership] = await db
    .select({
      membershipStatus: tenantMemberships.status,
      tenantId: tenants.id,
      tenantName: tenants.name,
      tenantType: tenants.type,
      tenantStatus: tenants.status,
      roleId: roles.id,
      roleCode: roles.code,
      roleName: roles.name,
    })
    .from(tenantMemberships)
    .innerJoin(tenants, eq(tenantMemberships.tenantId, tenants.id))
    .innerJoin(roles, eq(tenantMemberships.roleId, roles.id))
    .where(
      and(
        eq(tenantMemberships.userId, userId),
        eq(tenantMemberships.tenantId, tenantId),
        isNull(tenants.deletedAt),
      ),
    )
    .limit(1);

  if (!membership) {
    return null;
  }

  const permRows = await db
    .select({ code: permissions.code })
    .from(rolePermissions)
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
    .where(eq(rolePermissions.roleId, membership.roleId));

  return {
    ...membership,
    permissions: new Set(permRows.map((p) => p.code)),
  };
}

export function requireTenantAccess(requiredPermission?: string) {
  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    if (!req.authUser) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const rawTenantId =
      (req.params['tenantId'] as string | undefined) ||
      (req.headers['x-tenant-id'] as string | undefined) ||
      (req.query['tenantId'] as string | undefined);

    if (!rawTenantId || !UUID_REGEX.test(rawTenantId)) {
      res.status(400).json({ error: 'A valid workspace tenant ID is required.' });
      return;
    }

    try {
      const ctx = await getTenantPermissionsForUser(req.authUser.id, rawTenantId);
      if (!ctx) {
        res.status(403).json({ error: 'Access denied to this workspace.' });
        return;
      }

      if (ctx.membershipStatus !== 'active') {
        res.status(403).json({ error: 'Your membership in this workspace is not active.' });
        return;
      }

      if (ctx.tenantStatus !== 'active') {
        res.status(403).json({ error: 'This workspace is currently suspended.' });
        return;
      }

      if (requiredPermission && !ctx.permissions.has(requiredPermission)) {
        res.status(403).json({
          error: `Permission denied: requires '${requiredPermission}'.`,
        });
        return;
      }

      req.tenantContext = {
        tenantId: ctx.tenantId,
        tenantName: ctx.tenantName,
        tenantType: ctx.tenantType,
        tenantStatus: ctx.tenantStatus,
        roleCode: ctx.roleCode,
        roleName: ctx.roleName,
        permissions: ctx.permissions,
      };
      next();
    } catch (error) {
      console.error('Tenant authorization check failed:', error);
      res.status(500).json({ error: 'Authorization check failed.' });
    }
  };
}

export function requirePlatformAdmin(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  if (!req.authUser) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  if (
    !req.authUser.isSuperAdmin &&
    req.authUser.platformRole !== 'super_admin' &&
    req.authUser.platformRole !== 'platform_support_admin'
  ) {
    res.status(403).json({ error: 'Platform administrator privileges required.' });
    return;
  }

  next();
}
