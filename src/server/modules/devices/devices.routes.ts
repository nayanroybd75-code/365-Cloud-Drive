import { Router, type Response } from 'express';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../../db/index.ts';
import { devices, userSessions } from '../../../db/schema.ts';
import { extractRequestMeta, requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import { recordAuditLog } from '../../services/auditService.ts';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET /api/v1/devices
router.get('/', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.authUser!.id;
    const rows = await db
      .select({
        id: devices.id,
        deviceName: devices.deviceName,
        deviceType: devices.deviceType,
        osInfo: devices.osInfo,
        ipAddress: devices.ipAddress,
        lastActiveAt: devices.lastActiveAt,
        isRevoked: devices.isRevoked,
        createdAt: devices.createdAt,
        activeSessions: sql<number>`(
          select count(*)::int from user_sessions
          where user_sessions.device_id = ${devices.id}
            and user_sessions.revoked_at is null
            and user_sessions.expires_at > now()
        )`,
      })
      .from(devices)
      .where(eq(devices.userId, userId))
      .orderBy(desc(devices.lastActiveAt));

    res.json({
      currentDeviceId: req.authUser!.deviceId ?? null,
      devices: rows,
    });
  } catch (error) {
    console.error('List devices failed:', error);
    res.status(500).json({ error: 'Failed to load registered devices.' });
  }
});

// POST /api/v1/devices/:deviceId/revoke
router.post('/:deviceId/revoke', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const deviceId = req.params['deviceId'];
    if (!deviceId || !UUID_REGEX.test(deviceId)) {
      res.status(400).json({ error: 'Invalid device ID.' });
      return;
    }

    const userId = req.authUser!.id;
    const [target] = await db
      .select({ id: devices.id, deviceName: devices.deviceName })
      .from(devices)
      .where(and(eq(devices.id, deviceId), eq(devices.userId, userId)))
      .limit(1);

    if (!target) {
      res.status(404).json({ error: 'Device not found.' });
      return;
    }

    await db
      .update(devices)
      .set({ isRevoked: true, updatedAt: new Date() })
      .where(eq(devices.id, deviceId));

    await db
      .update(userSessions)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(userSessions.deviceId, deviceId),
          eq(userSessions.userId, userId),
          isNull(userSessions.revokedAt),
        ),
      );

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      actorUserId: userId,
      action: 'device.revoked',
      resourceType: 'device',
      resourceId: deviceId,
      metadata: { deviceName: target.deviceName },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.json({ success: true, deviceId });
  } catch (error) {
    console.error('Revoke device failed:', error);
    res.status(500).json({ error: 'Failed to revoke device.' });
  }
});

// POST /api/v1/devices/logout-all
router.post('/logout-all', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.authUser!.id;
    const now = new Date();

    await db
      .update(userSessions)
      .set({ revokedAt: now })
      .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));

    await db
      .update(devices)
      .set({ isRevoked: true, updatedAt: now })
      .where(eq(devices.userId, userId));

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      actorUserId: userId,
      action: 'device.logout_all',
      resourceType: 'user',
      resourceId: userId,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.setHeader(
      'Set-Cookie',
      'cd365_rt=; Path=/api/v1/auth; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=0',
    );
    res.json({ success: true });
  } catch (error) {
    console.error('Logout all devices failed:', error);
    res.status(500).json({ error: 'Failed to sign out from all devices.' });
  }
});

export default router;
