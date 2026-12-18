import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { and, asc, count, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../../db/index.ts';
import {
  branches,
  departments,
  roles,
  subscriptions,
  tenantMemberships,
  tenants,
  users,
} from '../../../db/schema.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';
import { hashPassword } from '../../security/crypto.ts';
import { recordAuditLog } from '../../services/auditService.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const inviteMemberSchema = z.object({
  email: z.string().trim().email().max(180),
  fullName: z.string().trim().min(2).max(120).optional(),
  roleCode: z
    .enum([
      'company_owner',
      'company_admin',
      'department_manager',
      'branch_manager',
      'employee',
      'viewer',
    ])
    .default('employee'),
  departmentId: z.string().uuid().nullable().optional(),
  branchId: z.string().uuid().nullable().optional(),
});

const updateMemberSchema = z.object({
  roleCode: z
    .enum([
      'company_owner',
      'company_admin',
      'department_manager',
      'branch_manager',
      'employee',
      'viewer',
    ])
    .optional(),
  departmentId: z.string().uuid().nullable().optional(),
  branchId: z.string().uuid().nullable().optional(),
  status: z.enum(['active', 'suspended']).optional(),
});

const departmentSchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).nullable().optional(),
  managerUserId: z.string().uuid().nullable().optional(),
});

const branchSchema = z.object({
  name: z.string().trim().min(2).max(80),
  location: z.string().trim().max(160).nullable().optional(),
  managerUserId: z.string().uuid().nullable().optional(),
});

async function countActiveOwners(tenantId: string): Promise<number> {
  const [row] = await db
    .select({ total: count(tenantMemberships.id) })
    .from(tenantMemberships)
    .innerJoin(roles, eq(tenantMemberships.roleId, roles.id))
    .where(
      and(
        eq(tenantMemberships.tenantId, tenantId),
        eq(roles.code, 'company_owner'),
        eq(tenantMemberships.status, 'active'),
      ),
    );
  return Number(row?.total ?? 0);
}

// GET /api/v1/business/overview
router.get(
  '/overview',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;

      const [tenantRow, subRow, memberRows, deptRows, branchRows, companyRoles] =
        await Promise.all([
          db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1),
          db.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1),
          db
            .select({
              membershipId: tenantMemberships.id,
              userId: users.id,
              fullName: users.fullName,
              email: users.email,
              status: tenantMemberships.status,
              roleId: roles.id,
              roleCode: roles.code,
              roleName: roles.name,
              departmentId: tenantMemberships.departmentId,
              departmentName: departments.name,
              branchId: tenantMemberships.branchId,
              branchName: branches.name,
              joinedAt: tenantMemberships.joinedAt,
            })
            .from(tenantMemberships)
            .innerJoin(users, eq(tenantMemberships.userId, users.id))
            .innerJoin(roles, eq(tenantMemberships.roleId, roles.id))
            .leftJoin(departments, eq(tenantMemberships.departmentId, departments.id))
            .leftJoin(branches, eq(tenantMemberships.branchId, branches.id))
            .where(eq(tenantMemberships.tenantId, tenantId))
            .orderBy(desc(tenantMemberships.joinedAt)),
          db
            .select({
              id: departments.id,
              name: departments.name,
              description: departments.description,
              managerUserId: departments.managerUserId,
              managerName: users.fullName,
              managerEmail: users.email,
              createdAt: departments.createdAt,
            })
            .from(departments)
            .leftJoin(users, eq(departments.managerUserId, users.id))
            .where(and(eq(departments.tenantId, tenantId), isNull(departments.deletedAt)))
            .orderBy(asc(departments.name)),
          db
            .select({
              id: branches.id,
              name: branches.name,
              location: branches.location,
              managerUserId: branches.managerUserId,
              managerName: users.fullName,
              managerEmail: users.email,
              createdAt: branches.createdAt,
            })
            .from(branches)
            .leftJoin(users, eq(branches.managerUserId, users.id))
            .where(and(eq(branches.tenantId, tenantId), isNull(branches.deletedAt)))
            .orderBy(asc(branches.name)),
          db
            .select({
              id: roles.id,
              code: roles.code,
              name: roles.name,
              scope: roles.scope,
              description: roles.description,
            })
            .from(roles)
            .where(eq(roles.scope, 'company'))
            .orderBy(asc(roles.name)),
        ]);

      const deptCounts = new Map<string, number>();
      const branchCounts = new Map<string, number>();
      for (const m of memberRows) {
        if (m.departmentId) deptCounts.set(m.departmentId, (deptCounts.get(m.departmentId) ?? 0) + 1);
        if (m.branchId) branchCounts.set(m.branchId, (branchCounts.get(m.branchId) ?? 0) + 1);
      }

      const maxUsers = Number(subRow[0]?.maxUsers ?? tenantRow[0]?.maxUsers ?? 1);

      res.json({
        tenantType: tenantRow[0]?.type ?? 'personal',
        seatQuota: {
          used: memberRows.length,
          maxUsers,
          remaining: Math.max(0, maxUsers - memberRows.length),
        },
        members: memberRows,
        departments: deptRows.map((d) => ({
          ...d,
          memberCount: deptCounts.get(d.id) ?? 0,
        })),
        branches: branchRows.map((b) => ({
          ...b,
          memberCount: branchCounts.get(b.id) ?? 0,
        })),
        assignableRoles: companyRoles,
      });
    } catch (error) {
      console.error('Business overview failed:', error);
      res.status(500).json({ error: 'Failed to load business workspace overview.' });
    }
  },
);

// POST /api/v1/business/members (Invite / Add Employee)
router.post(
  '/members',
  requireAuth,
  requireTenantAccess('users.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = inviteMemberSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid member invitation payload.',
          details: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [tenantRow] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
      if (!tenantRow || tenantRow.type !== 'company') {
        res.status(400).json({
          error: 'Members can only be added to Company Workspaces. Create a company workspace first.',
        });
        return;
      }

      const [subRow] = await db
        .select({ maxUsers: subscriptions.maxUsers })
        .from(subscriptions)
        .where(eq(subscriptions.tenantId, tenantId))
        .limit(1);
      const [memberCountRow] = await db
        .select({ total: count(tenantMemberships.id) })
        .from(tenantMemberships)
        .where(eq(tenantMemberships.tenantId, tenantId));

      const maxUsers = Number(subRow?.maxUsers ?? tenantRow.maxUsers ?? 1);
      if (Number(memberCountRow?.total ?? 0) >= maxUsers) {
        res.status(409).json({
          error: `Seat quota reached (${maxUsers} users). Upgrade your workspace plan to add more employees.`,
        });
        return;
      }

      const [roleRow] = await db
        .select()
        .from(roles)
        .where(and(eq(roles.code, parsed.data.roleCode), eq(roles.scope, 'company')))
        .limit(1);
      if (!roleRow) {
        res.status(400).json({ error: 'Invalid company role code.' });
        return;
      }

      if (parsed.data.departmentId) {
        const [dept] = await db
          .select({ id: departments.id })
          .from(departments)
          .where(
            and(
              eq(departments.id, parsed.data.departmentId),
              eq(departments.tenantId, tenantId),
              isNull(departments.deletedAt),
            ),
          )
          .limit(1);
        if (!dept) {
          res.status(404).json({ error: 'Department not found in this workspace.' });
          return;
        }
      }

      if (parsed.data.branchId) {
        const [branch] = await db
          .select({ id: branches.id })
          .from(branches)
          .where(
            and(
              eq(branches.id, parsed.data.branchId),
              eq(branches.tenantId, tenantId),
              isNull(branches.deletedAt),
            ),
          )
          .limit(1);
        if (!branch) {
          res.status(404).json({ error: 'Branch not found in this workspace.' });
          return;
        }
      }

      const normalizedEmail = parsed.data.email.toLowerCase();
      let [targetUser] = await db
        .select()
        .from(users)
        .where(eq(users.email, normalizedEmail))
        .limit(1);

      let provisionedAccount = false;
      if (!targetUser) {
        const randomSecret = crypto.randomBytes(24).toString('base64url');
        const passwordHash = hashPassword(randomSecret);
        const fallbackName =
          parsed.data.fullName?.trim() ||
          normalizedEmail
            .split('@')[0]
            .replace(/[._-]+/g, ' ')
            .replace(/\b\w/g, (c) => c.toUpperCase());

        [targetUser] = await db
          .insert(users)
          .values({
            email: normalizedEmail,
            fullName: fallbackName,
            passwordHash,
            emailVerified: false,
            status: 'active',
          })
          .returning();
        provisionedAccount = true;
      }

      const [existingMembership] = await db
        .select({ id: tenantMemberships.id })
        .from(tenantMemberships)
        .where(
          and(eq(tenantMemberships.tenantId, tenantId), eq(tenantMemberships.userId, targetUser.id)),
        )
        .limit(1);

      if (existingMembership) {
        res.status(409).json({ error: 'This user is already a member of the workspace.' });
        return;
      }

      const [created] = await db
        .insert(tenantMemberships)
        .values({
          tenantId,
          userId: targetUser.id,
          roleId: roleRow.id,
          departmentId: parsed.data.departmentId ?? null,
          branchId: parsed.data.branchId ?? null,
          status: 'active',
          invitedByUserId: req.authUser!.id,
        })
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'business.member_invited',
        resourceType: 'membership',
        resourceId: created.id,
        metadata: {
          email: targetUser.email,
          roleCode: roleRow.code,
          provisionedAccount,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({
        member: {
          membershipId: created.id,
          userId: targetUser.id,
          fullName: targetUser.fullName,
          email: targetUser.email,
          status: created.status,
          roleCode: roleRow.code,
          roleName: roleRow.name,
          departmentId: created.departmentId,
          branchId: created.branchId,
          joinedAt: created.joinedAt,
          provisionedAccount,
        },
      });
    } catch (error) {
      console.error('Invite member failed:', error);
      res.status(500).json({ error: 'Failed to add workspace member.' });
    }
  },
);

// PATCH /api/v1/business/members/:membershipId
router.patch(
  '/members/:membershipId',
  requireAuth,
  requireTenantAccess('users.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const membershipId = req.params['membershipId'];
      if (!membershipId || !UUID_REGEX.test(membershipId)) {
        res.status(400).json({ error: 'Invalid membership ID.' });
        return;
      }

      const parsed = updateMemberSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid member update payload.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [existing] = await db
        .select({
          id: tenantMemberships.id,
          userId: tenantMemberships.userId,
          roleId: tenantMemberships.roleId,
          roleCode: roles.code,
          status: tenantMemberships.status,
          departmentId: tenantMemberships.departmentId,
          branchId: tenantMemberships.branchId,
        })
        .from(tenantMemberships)
        .innerJoin(roles, eq(tenantMemberships.roleId, roles.id))
        .where(and(eq(tenantMemberships.id, membershipId), eq(tenantMemberships.tenantId, tenantId)))
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Workspace member not found.' });
        return;
      }

      let nextRoleId = existing.roleId;
      let nextRoleCode = existing.roleCode;
      if (parsed.data.roleCode) {
        const [newRole] = await db
          .select()
          .from(roles)
          .where(and(eq(roles.code, parsed.data.roleCode), eq(roles.scope, 'company')))
          .limit(1);
        if (!newRole) {
          res.status(400).json({ error: 'Invalid role code.' });
          return;
        }
        nextRoleId = newRole.id;
        nextRoleCode = newRole.code;
      }

      const nextStatus = parsed.data.status ?? existing.status;

      // Guard against demoting or suspending the last active company_owner
      if (
        existing.roleCode === 'company_owner' &&
        (nextRoleCode !== 'company_owner' || nextStatus !== 'active')
      ) {
        const ownerCount = await countActiveOwners(tenantId);
        if (ownerCount <= 1) {
          res.status(409).json({
            error: 'Cannot demote or suspend the last active Company Owner.',
          });
          return;
        }
      }

      if (parsed.data.departmentId) {
        const [dept] = await db
          .select({ id: departments.id })
          .from(departments)
          .where(
            and(
              eq(departments.id, parsed.data.departmentId),
              eq(departments.tenantId, tenantId),
              isNull(departments.deletedAt),
            ),
          )
          .limit(1);
        if (!dept) {
          res.status(404).json({ error: 'Department not found.' });
          return;
        }
      }

      if (parsed.data.branchId) {
        const [branch] = await db
          .select({ id: branches.id })
          .from(branches)
          .where(
            and(
              eq(branches.id, parsed.data.branchId),
              eq(branches.tenantId, tenantId),
              isNull(branches.deletedAt),
            ),
          )
          .limit(1);
        if (!branch) {
          res.status(404).json({ error: 'Branch not found.' });
          return;
        }
      }

      const [updated] = await db
        .update(tenantMemberships)
        .set({
          roleId: nextRoleId,
          departmentId:
            parsed.data.departmentId !== undefined
              ? parsed.data.departmentId
              : existing.departmentId,
          branchId:
            parsed.data.branchId !== undefined ? parsed.data.branchId : existing.branchId,
          status: nextStatus,
          updatedAt: new Date(),
        })
        .where(eq(tenantMemberships.id, existing.id))
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'business.member_updated',
        resourceType: 'membership',
        resourceId: updated.id,
        metadata: {
          roleCode: nextRoleCode,
          status: nextStatus,
          departmentId: updated.departmentId,
          branchId: updated.branchId,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ membership: updated });
    } catch (error) {
      console.error('Update member failed:', error);
      res.status(500).json({ error: 'Failed to update member.' });
    }
  },
);

// DELETE /api/v1/business/members/:membershipId
router.delete(
  '/members/:membershipId',
  requireAuth,
  requireTenantAccess('users.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const membershipId = req.params['membershipId'];
      if (!membershipId || !UUID_REGEX.test(membershipId)) {
        res.status(400).json({ error: 'Invalid membership ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [existing] = await db
        .select({
          id: tenantMemberships.id,
          userId: tenantMemberships.userId,
          roleCode: roles.code,
        })
        .from(tenantMemberships)
        .innerJoin(roles, eq(tenantMemberships.roleId, roles.id))
        .where(and(eq(tenantMemberships.id, membershipId), eq(tenantMemberships.tenantId, tenantId)))
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Workspace member not found.' });
        return;
      }

      if (existing.roleCode === 'company_owner') {
        const ownerCount = await countActiveOwners(tenantId);
        if (ownerCount <= 1) {
          res.status(409).json({ error: 'Cannot remove the last active Company Owner.' });
          return;
        }
      }

      await db.delete(tenantMemberships).where(eq(tenantMemberships.id, existing.id));

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'business.member_removed',
        resourceType: 'membership',
        resourceId: existing.id,
        metadata: { removedUserId: existing.userId },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ success: true, membershipId: existing.id });
    } catch (error) {
      console.error('Remove member failed:', error);
      res.status(500).json({ error: 'Failed to remove workspace member.' });
    }
  },
);

// POST /api/v1/business/departments
router.post(
  '/departments',
  requireAuth,
  requireTenantAccess('users.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = departmentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Department name must be between 2 and 80 characters.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [dup] = await db
        .select({ id: departments.id })
        .from(departments)
        .where(and(eq(departments.tenantId, tenantId), eq(departments.name, parsed.data.name)))
        .limit(1);
      if (dup) {
        res.status(409).json({ error: 'A department with this name already exists.' });
        return;
      }

      const [created] = await db
        .insert(departments)
        .values({
          tenantId,
          name: parsed.data.name,
          description: parsed.data.description ?? null,
          managerUserId: parsed.data.managerUserId ?? null,
        })
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'business.department_created',
        resourceType: 'department',
        resourceId: created.id,
        metadata: { name: created.name },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({ department: created });
    } catch (error) {
      console.error('Create department failed:', error);
      res.status(500).json({ error: 'Failed to create department.' });
    }
  },
);

// PATCH /api/v1/business/departments/:departmentId
router.patch(
  '/departments/:departmentId',
  requireAuth,
  requireTenantAccess('users.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const departmentId = req.params['departmentId'];
      if (!departmentId || !UUID_REGEX.test(departmentId)) {
        res.status(400).json({ error: 'Invalid department ID.' });
        return;
      }

      const parsed = departmentSchema.partial().safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid department update payload.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [existing] = await db
        .select()
        .from(departments)
        .where(
          and(
            eq(departments.id, departmentId),
            eq(departments.tenantId, tenantId),
            isNull(departments.deletedAt),
          ),
        )
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Department not found.' });
        return;
      }

      const [updated] = await db
        .update(departments)
        .set({
          name: parsed.data.name ?? existing.name,
          description:
            parsed.data.description !== undefined ? parsed.data.description : existing.description,
          managerUserId:
            parsed.data.managerUserId !== undefined
              ? parsed.data.managerUserId
              : existing.managerUserId,
          updatedAt: new Date(),
        })
        .where(eq(departments.id, existing.id))
        .returning();

      res.json({ department: updated });
    } catch (error) {
      console.error('Update department failed:', error);
      res.status(500).json({ error: 'Failed to update department.' });
    }
  },
);

// DELETE /api/v1/business/departments/:departmentId
router.delete(
  '/departments/:departmentId',
  requireAuth,
  requireTenantAccess('users.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const departmentId = req.params['departmentId'];
      if (!departmentId || !UUID_REGEX.test(departmentId)) {
        res.status(400).json({ error: 'Invalid department ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [deleted] = await db
        .delete(departments)
        .where(and(eq(departments.id, departmentId), eq(departments.tenantId, tenantId)))
        .returning({ id: departments.id, name: departments.name });

      if (!deleted) {
        res.status(404).json({ error: 'Department not found.' });
        return;
      }

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'business.department_deleted',
        resourceType: 'department',
        resourceId: deleted.id,
        metadata: { name: deleted.name },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ success: true, departmentId: deleted.id });
    } catch (error) {
      console.error('Delete department failed:', error);
      res.status(500).json({ error: 'Failed to delete department.' });
    }
  },
);

// POST /api/v1/business/branches
router.post(
  '/branches',
  requireAuth,
  requireTenantAccess('users.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = branchSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Branch name must be between 2 and 80 characters.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [dup] = await db
        .select({ id: branches.id })
        .from(branches)
        .where(and(eq(branches.tenantId, tenantId), eq(branches.name, parsed.data.name)))
        .limit(1);
      if (dup) {
        res.status(409).json({ error: 'A branch with this name already exists.' });
        return;
      }

      const [created] = await db
        .insert(branches)
        .values({
          tenantId,
          name: parsed.data.name,
          location: parsed.data.location ?? null,
          managerUserId: parsed.data.managerUserId ?? null,
        })
        .returning();

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'business.branch_created',
        resourceType: 'branch',
        resourceId: created.id,
        metadata: { name: created.name, location: created.location },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.status(201).json({ branch: created });
    } catch (error) {
      console.error('Create branch failed:', error);
      res.status(500).json({ error: 'Failed to create branch.' });
    }
  },
);

// PATCH /api/v1/business/branches/:branchId
router.patch(
  '/branches/:branchId',
  requireAuth,
  requireTenantAccess('users.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const branchId = req.params['branchId'];
      if (!branchId || !UUID_REGEX.test(branchId)) {
        res.status(400).json({ error: 'Invalid branch ID.' });
        return;
      }

      const parsed = branchSchema.partial().safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid branch update payload.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [existing] = await db
        .select()
        .from(branches)
        .where(
          and(
            eq(branches.id, branchId),
            eq(branches.tenantId, tenantId),
            isNull(branches.deletedAt),
          ),
        )
        .limit(1);

      if (!existing) {
        res.status(404).json({ error: 'Branch not found.' });
        return;
      }

      const [updated] = await db
        .update(branches)
        .set({
          name: parsed.data.name ?? existing.name,
          location: parsed.data.location !== undefined ? parsed.data.location : existing.location,
          managerUserId:
            parsed.data.managerUserId !== undefined
              ? parsed.data.managerUserId
              : existing.managerUserId,
          updatedAt: new Date(),
        })
        .where(eq(branches.id, existing.id))
        .returning();

      res.json({ branch: updated });
    } catch (error) {
      console.error('Update branch failed:', error);
      res.status(500).json({ error: 'Failed to update branch.' });
    }
  },
);

// DELETE /api/v1/business/branches/:branchId
router.delete(
  '/branches/:branchId',
  requireAuth,
  requireTenantAccess('users.manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const branchId = req.params['branchId'];
      if (!branchId || !UUID_REGEX.test(branchId)) {
        res.status(400).json({ error: 'Invalid branch ID.' });
        return;
      }

      const tenantId = req.tenantContext!.tenantId;
      const [deleted] = await db
        .delete(branches)
        .where(and(eq(branches.id, branchId), eq(branches.tenantId, tenantId)))
        .returning({ id: branches.id, name: branches.name });

      if (!deleted) {
        res.status(404).json({ error: 'Branch not found.' });
        return;
      }

      const meta = extractRequestMeta(req);
      await recordAuditLog({
        tenantId,
        actorUserId: req.authUser!.id,
        action: 'business.branch_deleted',
        resourceType: 'branch',
        resourceId: deleted.id,
        metadata: { name: deleted.name },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      res.json({ success: true, branchId: deleted.id });
    } catch (error) {
      console.error('Delete branch failed:', error);
      res.status(500).json({ error: 'Failed to delete branch.' });
    }
  },
);

export default router;
