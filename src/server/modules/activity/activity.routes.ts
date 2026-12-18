import { Router, type Response } from 'express';
import { and, count, desc, eq, ilike, or } from 'drizzle-orm';
import { db } from '../../../db/index.ts';
import { activityLogs, users } from '../../../db/schema.ts';
import { requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { requireTenantAccess } from '../../middleware/rbac.ts';

const router = Router();

// GET /api/v1/activity?page=1&limit=25&action=...&q=...
router.get(
  '/',
  requireAuth,
  requireTenantAccess('files.view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const tenantId = req.tenantContext!.tenantId;
      const page = Math.max(1, Number(req.query['page']) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query['limit']) || 25));
      const offset = (page - 1) * limit;
      const actionFilter = typeof req.query['action'] === 'string' ? req.query['action'].trim() : '';
      const search = typeof req.query['q'] === 'string' ? req.query['q'].trim() : '';

      const conditions = [eq(activityLogs.tenantId, tenantId)];
      if (actionFilter) {
        conditions.push(eq(activityLogs.action, actionFilter));
      }
      if (search) {
        const pattern = `%${search}%`;
        conditions.push(
          or(
            ilike(activityLogs.action, pattern),
            ilike(activityLogs.resourceType, pattern),
          )!,
        );
      }

      const whereClause = and(...conditions);

      const [totalRow] = await db
        .select({ total: count(activityLogs.id) })
        .from(activityLogs)
        .where(whereClause);

      const logs = await db
        .select({
          id: activityLogs.id,
          action: activityLogs.action,
          resourceType: activityLogs.resourceType,
          resourceId: activityLogs.resourceId,
          metadataJson: activityLogs.metadataJson,
          ipAddress: activityLogs.ipAddress,
          createdAt: activityLogs.createdAt,
          actorName: users.fullName,
          actorEmail: users.email,
        })
        .from(activityLogs)
        .leftJoin(users, eq(activityLogs.actorUserId, users.id))
        .where(whereClause)
        .orderBy(desc(activityLogs.createdAt))
        .limit(limit)
        .offset(offset);

      res.json({
        page,
        limit,
        total: Number(totalRow?.total ?? 0),
        logs,
      });
    } catch (error) {
      console.error('Activity log query failed:', error);
      res.status(500).json({ error: 'Failed to load activity logs.' });
    }
  },
);

export default router;
