import type { NextFunction, Request, Response } from 'express';
import { and, eq, isNull } from 'drizzle-orm';
import { db, isTransientDbError, withDbRetry } from '../../db/index.ts';
import { devices, userSessions, users } from '../../db/schema.ts';
import { adminAuth } from '../../lib/firebase-admin.ts';
import { verifyAccessToken } from '../security/crypto.ts';

export interface AuthenticatedUser {
  id: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
  status: string;
  isSuperAdmin: boolean;
  platformRole: string | null;
  preferredLocale: string;
  authMethod: 'firebase' | 'password';
  sessionId?: string;
  deviceId?: string;
}

export interface AuthRequest extends Request {
  authUser?: AuthenticatedUser;
  tenantContext?: {
    tenantId: string;
    tenantName: string;
    tenantType: string;
    tenantStatus: string;
    roleCode: string;
    roleName: string;
    permissions: Set<string>;
  };
}

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

export function extractRequestMeta(req: Request) {
  return {
    ipAddress: getClientIp(req),
    userAgent: (req.headers['user-agent'] || 'Unknown Client').slice(0, 300),
  };
}

export async function requireAuth(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Authentication token is empty.' });
    return;
  }

  // Path A: Internal Email/Password signed JWT access token
  const localPayload = verifyAccessToken(token);
  if (localPayload) {
    try {
      const [session] = await withDbRetry(() =>
        db
          .select({
            id: userSessions.id,
            revokedAt: userSessions.revokedAt,
            expiresAt: userSessions.expiresAt,
            deviceId: userSessions.deviceId,
          })
          .from(userSessions)
          .where(
            and(
              eq(userSessions.id, localPayload.sid),
              eq(userSessions.userId, localPayload.sub),
              eq(userSessions.accessTokenJti, localPayload.jti),
            ),
          )
          .limit(1),
      );

      if (!session || session.revokedAt || session.expiresAt <= new Date()) {
        res.status(401).json({ error: 'Session expired or revoked.' });
        return;
      }

      if (session.deviceId) {
        const [device] = await withDbRetry(() =>
          db
            .select({ isRevoked: devices.isRevoked })
            .from(devices)
            .where(eq(devices.id, session.deviceId!))
            .limit(1),
        );
        if (device?.isRevoked) {
          res.status(401).json({ error: 'This device has been revoked.' });
          return;
        }
      }

      const [user] = await withDbRetry(() =>
        db
          .select()
          .from(users)
          .where(and(eq(users.id, localPayload.sub), isNull(users.deletedAt)))
          .limit(1),
      );

      if (!user || user.status !== 'active') {
        res.status(403).json({ error: 'Account is suspended or unavailable.' });
        return;
      }

      req.authUser = {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        avatarUrl: user.avatarUrl,
        status: user.status,
        isSuperAdmin: user.isSuperAdmin,
        platformRole: user.platformRole,
        preferredLocale: user.preferredLocale,
        authMethod: 'password',
        sessionId: session.id,
        deviceId: session.deviceId ?? undefined,
      };
      next();
      return;
    } catch (error) {
      console.error('Error verifying session token:', error);
      if (isTransientDbError(error)) {
        res.status(503).json({ error: 'Database is waking up, please try again in a moment.' });
        return;
      }
      res.status(500).json({ error: 'Authentication check failed.' });
      return;
    }
  }

  // Path B: Firebase ID Token verification (isolated from DB errors)
  let decoded;
  try {
    decoded = await adminAuth.verifyIdToken(token);
  } catch (error) {
    console.error('Bearer token verification failed:', error instanceof Error ? error.message : 'invalid');
    res.status(401).json({ error: 'Invalid or expired authentication token.' });
    return;
  }

  const email = (decoded.email || '').toLowerCase().trim();
  if (!email) {
    res.status(401).json({ error: 'Authenticated identity missing email.' });
    return;
  }

  try {
    const dbUser = await withDbRetry(async () => {
      const [existingUser] = await db
        .select()
        .from(users)
        .where(and(eq(users.firebaseUid, decoded.uid), isNull(users.deletedAt)))
        .limit(1);

      if (existingUser) return existingUser;

      // Check if an email account already exists to link safely
      const [byEmail] = await db
        .select()
        .from(users)
        .where(and(eq(users.email, email), isNull(users.deletedAt)))
        .limit(1);

      if (byEmail) {
        const [updated] = await db
          .update(users)
          .set({
            firebaseUid: decoded.uid,
            emailVerified: Boolean(decoded.email_verified) || byEmail.emailVerified,
            avatarUrl: byEmail.avatarUrl || decoded.picture || null,
            lastLoginAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(users.id, byEmail.id))
          .returning();
        return updated;
      }

      const configuredSuperAdmin = (process.env['SUPER_ADMIN_EMAIL'] || 'nayanroybd75@gmail.com')
        .toLowerCase()
        .trim();
      const isSuperAdmin = email === configuredSuperAdmin;
      const [inserted] = await db
        .insert(users)
        .values({
          firebaseUid: decoded.uid,
          email,
          fullName: decoded.name || email.split('@')[0],
          avatarUrl: decoded.picture || null,
          emailVerified: Boolean(decoded.email_verified),
          status: 'active',
          isSuperAdmin,
          platformRole: isSuperAdmin ? 'super_admin' : null,
          lastLoginAt: new Date(),
        })
        .onConflictDoUpdate({
          target: users.email,
          set: {
            firebaseUid: decoded.uid,
            lastLoginAt: new Date(),
            updatedAt: new Date(),
          },
        })
        .returning();
      return inserted;
    });

    if (!dbUser || dbUser.status !== 'active') {
      res.status(403).json({ error: 'Account is suspended or unavailable.' });
      return;
    }

    req.authUser = {
      id: dbUser.id,
      email: dbUser.email,
      fullName: dbUser.fullName,
      avatarUrl: dbUser.avatarUrl,
      status: dbUser.status,
      isSuperAdmin: dbUser.isSuperAdmin,
      platformRole: dbUser.platformRole,
      preferredLocale: dbUser.preferredLocale,
      authMethod: 'firebase',
    };
    next();
  } catch (error) {
    const causeMsg =
      error && typeof error === 'object' && 'cause' in error && (error as { cause?: Error }).cause
        ? (error as { cause?: Error }).cause?.message
        : undefined;
    console.error(
      'Database lookup during Firebase auth failed:',
      causeMsg || (error instanceof Error ? error.message : 'unknown error'),
    );
    if (isTransientDbError(error)) {
      res.status(503).json({ error: 'Database is waking up, please try again in a moment.' });
      return;
    }
    res.status(500).json({ error: 'Unable to load account profile right now.' });
  }
}
