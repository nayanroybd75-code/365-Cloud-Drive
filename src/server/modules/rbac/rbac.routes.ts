import { Router, type Response } from 'express';
import { eq } from 'drizzle-orm';
import { db } from '../../../db/index.ts';
import { permissions, rolePermissions, roles } from '../../../db/schema.ts';
import { ensureSystemSeeded } from '../../../db/seed.ts';
import { requireAuth, type AuthRequest } from '../../middleware/auth.ts';

const router = Router();

// GET /api/v1/roles
router.get('/roles', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    await ensureSystemSeeded();
    const roleRows = await db.select().from(roles).orderBy(roles.scope, roles.name);
    const mappingRows = await db
      .select({
        roleId: rolePermissions.roleId,
        permissionCode: permissions.code,
        permissionName: permissions.name,
      })
      .from(rolePermissions)
      .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id));

    const permsByRole = new Map<string, string[]>();
    for (const m of mappingRows) {
      const list = permsByRole.get(m.roleId) ?? [];
      list.push(m.permissionCode);
      permsByRole.set(m.roleId, list);
    }

    res.json({
      roles: roleRows.map((r) => ({
        ...r,
        permissions: permsByRole.get(r.id) ?? [],
      })),
    });
  } catch (error) {
    console.error('List roles failed:', error);
    res.status(500).json({ error: 'Failed to load system roles.' });
  }
});

// GET /api/v1/permissions
router.get('/permissions', requireAuth, async (_req: AuthRequest, res: Response) => {
  try {
    await ensureSystemSeeded();
    const rows = await db
      .select()
      .from(permissions)
      .orderBy(permissions.module, permissions.code);
    res.json({ permissions: rows });
  } catch (error) {
    console.error('List permissions failed:', error);
    res.status(500).json({ error: 'Failed to load permissions.' });
  }
});

export default router;
