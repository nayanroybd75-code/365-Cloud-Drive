import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../../db/index.ts';
import {
  devices,
  permissions,
  rolePermissions,
  roles,
  tenantMemberships,
  tenants,
  userSessions,
  users,
} from '../../../db/schema.ts';
import { ensureSystemSeeded } from '../../../db/seed.ts';
import {
  extractRequestMeta,
  requireAuth,
  type AuthRequest,
} from '../../middleware/auth.ts';
import {
  checkLoginLockout,
  clearFailedLogin,
  createRateLimiter,
  recordFailedLogin,
} from '../../middleware/rateLimit.ts';
import {
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  signAccessToken,
  verifyPassword,
} from '../../security/crypto.ts';
import { recordAuditLog } from '../../services/auditService.ts';
import {
  createCompanyWorkspace,
  ensurePersonalWorkspaceForUser,
} from '../../services/tenantProvisioner.ts';

const router = Router();

const authRateLimiter = createRateLimiter({
  bucket: 'auth_endpoints',
  windowMs: 60 * 1000,
  maxRequests: 25,
  blockDurationMs: 2 * 60 * 1000,
});

const registerSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128),
  fullName: z.string().trim().min(2).max(120),
  accountType: z.enum(['personal', 'company']).default('personal'),
  companyName: z.string().trim().min(2).max(120).optional(),
  deviceName: z.string().trim().max(120).optional(),
  deviceType: z.enum(['web', 'android', 'ios', 'windows']).default('web'),
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(128),
  deviceName: z.string().trim().max(120).optional(),
  deviceType: z.enum(['web', 'android', 'ios', 'windows']).default('web'),
});

const passwordResetRequestSchema = z.object({
  email: z.string().trim().email(),
});

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const result: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      result[key] = decodeURIComponent(val);
    }
  }
  return result;
}

function setRefreshCookie(res: Response, token: string): void {
  const cookieParts = [
    `cd365_rt=${encodeURIComponent(token)}`,
    'Path=/api/v1/auth',
    'HttpOnly',
    'SameSite=None',
    'Secure',
    'Partitioned',
    `Max-Age=${14 * 24 * 60 * 60}`,
  ];
  res.setHeader('Set-Cookie', cookieParts.join('; '));
}

function clearRefreshCookie(res: Response): void {
  res.setHeader(
    'Set-Cookie',
    'cd365_rt=; Path=/api/v1/auth; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=0',
  );
}

function inferDeviceName(userAgent: string, provided?: string): string {
  if (provided?.trim()) return provided.trim().slice(0, 100);
  if (/Windows/i.test(userAgent)) return 'Windows Browser';
  if (/Macintosh|Mac OS/i.test(userAgent)) return 'macOS Browser';
  if (/Android/i.test(userAgent)) return 'Android Device';
  if (/iPhone|iPad/i.test(userAgent)) return 'iOS Device';
  if (/Linux/i.test(userAgent)) return 'Linux Browser';
  return 'Web Browser';
}

async function createDeviceAndSession(params: {
  userId: string;
  email: string;
  tenantId: string | null;
  deviceName?: string;
  deviceType: 'web' | 'android' | 'ios' | 'windows';
  ipAddress: string;
  userAgent: string;
}) {
  const resolvedDeviceName = inferDeviceName(params.userAgent, params.deviceName);
  const [device] = await db
    .insert(devices)
    .values({
      userId: params.userId,
      deviceName: resolvedDeviceName,
      deviceType: params.deviceType,
      osInfo: params.userAgent.slice(0, 120),
      userAgent: params.userAgent,
      ipAddress: params.ipAddress,
      lastActiveAt: new Date(),
      isRevoked: false,
    })
    .returning();

  const refreshToken = generateOpaqueToken(32);
  const refreshTokenHash = sha256Hex(refreshToken);
  const accessTokenJti = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);

  const [session] = await db
    .insert(userSessions)
    .values({
      userId: params.userId,
      tenantId: params.tenantId,
      deviceId: device.id,
      refreshTokenHash,
      accessTokenJti,
      expiresAt,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    })
    .returning();

  const accessToken = signAccessToken({
    sub: params.userId,
    email: params.email,
    jti: accessTokenJti,
    sid: session.id,
    did: device.id,
  });

  return { device, session, accessToken, refreshToken };
}

async function loadUserWorkspaces(userId: string) {
  const rows = await db
    .select({
      tenantId: tenants.id,
      name: tenants.name,
      slug: tenants.slug,
      type: tenants.type,
      status: tenants.status,
      storageQuotaBytes: tenants.storageQuotaBytes,
      maxUsers: tenants.maxUsers,
      maxTelegramAccounts: tenants.maxTelegramAccounts,
      roleId: roles.id,
      roleCode: roles.code,
      roleName: roles.name,
      membershipStatus: tenantMemberships.status,
    })
    .from(tenantMemberships)
    .innerJoin(tenants, eq(tenantMemberships.tenantId, tenants.id))
    .innerJoin(roles, eq(tenantMemberships.roleId, roles.id))
    .where(and(eq(tenantMemberships.userId, userId), isNull(tenants.deletedAt)))
    .orderBy(desc(tenants.createdAt));

  const enriched = await Promise.all(
    rows.map(async (row) => {
      const perms = await db
        .select({ code: permissions.code })
        .from(rolePermissions)
        .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
        .where(eq(rolePermissions.roleId, row.roleId));

      return {
        id: row.tenantId,
        name: row.name,
        slug: row.slug,
        type: row.type,
        status: row.status,
        storageQuotaBytes: Number(row.storageQuotaBytes),
        maxUsers: row.maxUsers,
        maxTelegramAccounts: row.maxTelegramAccounts,
        role: {
          code: row.roleCode,
          name: row.roleName,
        },
        permissions: perms.map((p) => p.code),
      };
    }),
  );

  return enriched;
}

// POST /api/v1/auth/register
router.post('/register', authRateLimiter, async (req: Request, res: Response) => {
  try {
    await ensureSystemSeeded();
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Validation failed.',
        details: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const { email, password, fullName, accountType, companyName, deviceName, deviceType } =
      parsed.data;
    const normalizedEmail = email.toLowerCase();

    if (accountType === 'company' && !companyName) {
      res.status(400).json({ error: 'Company name is required for business workspaces.' });
      return;
    }

    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1);

    if (existing.length > 0) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }

    const configuredSuperAdmin = (process.env['SUPER_ADMIN_EMAIL'] || 'nayanroybd75@gmail.com')
      .toLowerCase()
      .trim();
    const isSuperAdmin = normalizedEmail === configuredSuperAdmin;

    const passwordHash = hashPassword(password);
    const [createdUser] = await db
      .insert(users)
      .values({
        email: normalizedEmail,
        passwordHash,
        fullName,
        emailVerified: false,
        status: 'active',
        isSuperAdmin,
        platformRole: isSuperAdmin ? 'super_admin' : null,
        lastLoginAt: new Date(),
      })
      .returning();

    const personalTenantId = await ensurePersonalWorkspaceForUser(createdUser);
    let primaryTenantId = personalTenantId;

    if (accountType === 'company' && companyName) {
      const companyTenant = await createCompanyWorkspace({
        ownerUserId: createdUser.id,
        companyName,
        initialDepartmentName: 'Operations',
        initialBranchName: 'Headquarters',
      });
      primaryTenantId = companyTenant.id;
    }

    const meta = extractRequestMeta(req);
    const { accessToken, refreshToken, device } = await createDeviceAndSession({
      userId: createdUser.id,
      email: createdUser.email,
      tenantId: primaryTenantId,
      deviceName,
      deviceType,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    setRefreshCookie(res, refreshToken);

    await recordAuditLog({
      tenantId: primaryTenantId,
      actorUserId: createdUser.id,
      action: 'auth.register',
      resourceType: 'user',
      resourceId: createdUser.id,
      metadata: { accountType, deviceType },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    const workspaces = await loadUserWorkspaces(createdUser.id);
    res.status(201).json({
      accessToken,
      refreshToken,
      deviceId: device.id,
      user: {
        id: createdUser.id,
        email: createdUser.email,
        fullName: createdUser.fullName,
        avatarUrl: createdUser.avatarUrl,
        isSuperAdmin: createdUser.isSuperAdmin,
        platformRole: createdUser.platformRole,
        preferredLocale: createdUser.preferredLocale,
        authMethod: 'password',
      },
      workspaces,
      defaultTenantId: primaryTenantId,
    });
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({ error: 'Unable to complete registration.' });
  }
});

// POST /api/v1/auth/login
router.post('/login', authRateLimiter, async (req: Request, res: Response) => {
  try {
    await ensureSystemSeeded();
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Validation failed.',
        details: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const { email, password, deviceName, deviceType } = parsed.data;
    const normalizedEmail = email.toLowerCase();
    const meta = extractRequestMeta(req);
    const lockoutKey = `${normalizedEmail}:${meta.ipAddress}`;

    const lockedFor = checkLoginLockout(lockoutKey);
    if (lockedFor > 0) {
      res.status(429).json({
        error: `Account sign-in temporarily locked due to failed attempts. Try again in ${lockedFor}s.`,
      });
      return;
    }

    const [user] = await db
      .select()
      .from(users)
      .where(and(eq(users.email, normalizedEmail), isNull(users.deletedAt)))
      .limit(1);

    if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
      recordFailedLogin(lockoutKey);
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    if (user.status !== 'active') {
      res.status(403).json({ error: 'This account has been suspended.' });
      return;
    }

    clearFailedLogin(lockoutKey);
    const personalTenantId = await ensurePersonalWorkspaceForUser(user);

    await db
      .update(users)
      .set({ lastLoginAt: new Date(), updatedAt: new Date() })
      .where(eq(users.id, user.id));

    const { accessToken, refreshToken, device } = await createDeviceAndSession({
      userId: user.id,
      email: user.email,
      tenantId: personalTenantId,
      deviceName,
      deviceType,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    setRefreshCookie(res, refreshToken);

    await recordAuditLog({
      tenantId: personalTenantId,
      actorUserId: user.id,
      action: 'auth.login',
      resourceType: 'session',
      resourceId: device.id,
      metadata: { method: 'password', deviceType },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    const workspaces = await loadUserWorkspaces(user.id);
    res.json({
      accessToken,
      refreshToken,
      deviceId: device.id,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        avatarUrl: user.avatarUrl,
        isSuperAdmin: user.isSuperAdmin,
        platformRole: user.platformRole,
        preferredLocale: user.preferredLocale,
        authMethod: 'password',
      },
      workspaces,
      defaultTenantId: workspaces[0]?.id ?? personalTenantId,
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Unable to sign in right now.' });
  }
});

// POST /api/v1/auth/firebase-sync
router.post('/firebase-sync', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    await ensureSystemSeeded();
    const user = req.authUser!;
    const personalTenantId = await ensurePersonalWorkspaceForUser(user);
    const meta = extractRequestMeta(req);

    // Resolve client platform (windows, android, ios, web) from native headers
    const rawHeaderType = req.headers['x-device-type']?.toString().trim().toLowerCase();
    const resolvedDeviceType: 'web' | 'android' | 'ios' | 'windows' =
      rawHeaderType === 'windows' ||
      rawHeaderType === 'android' ||
      rawHeaderType === 'ios' ||
      rawHeaderType === 'web'
        ? rawHeaderType
        : 'web';
    const resolvedDeviceName = inferDeviceName(
      meta.userAgent,
      req.headers['x-device-name']?.toString(),
    );

    const existingDevices = await db
      .select({ id: devices.id })
      .from(devices)
      .where(
        and(
          eq(devices.userId, user.id),
          eq(devices.deviceType, resolvedDeviceType),
          eq(devices.isRevoked, false),
        ),
      )
      .limit(1);

    let activeDeviceId = existingDevices[0]?.id;
    if (!activeDeviceId) {
      const [createdDevice] = await db
        .insert(devices)
        .values({
          userId: user.id,
          deviceName: resolvedDeviceName,
          deviceType: resolvedDeviceType,
          osInfo: meta.userAgent.slice(0, 120),
          userAgent: meta.userAgent,
          ipAddress: meta.ipAddress,
          lastActiveAt: new Date(),
        })
        .returning({ id: devices.id });
      activeDeviceId = createdDevice.id;
    } else {
      await db
        .update(devices)
        .set({ lastActiveAt: new Date(), ipAddress: meta.ipAddress, updatedAt: new Date() })
        .where(eq(devices.id, activeDeviceId));
    }

    await recordAuditLog({
      tenantId: personalTenantId,
      actorUserId: user.id,
      action: 'auth.firebase_sync',
      resourceType: 'user',
      resourceId: user.id,
      metadata: { method: 'google_firebase' },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    const workspaces = await loadUserWorkspaces(user.id);
    res.json({
      user,
      workspaces,
      defaultTenantId: workspaces[0]?.id ?? personalTenantId,
      deviceId: activeDeviceId,
    });
  } catch (error) {
    console.error('Firebase sync error:', error);
    res.status(500).json({ error: 'Failed to synchronize authenticated workspace.' });
  }
});

// POST /api/v1/auth/refresh (Refresh Token Rotation)
router.post('/refresh', authRateLimiter, async (req: Request, res: Response) => {
  try {
    const cookies = parseCookies(req);
    const rawRefresh =
      cookies['cd365_rt'] ||
      (typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : '');

    if (!rawRefresh) {
      res.status(401).json({ error: 'Refresh token missing.' });
      return;
    }

    const tokenHash = sha256Hex(rawRefresh);
    const [existingSession] = await db
      .select()
      .from(userSessions)
      .where(eq(userSessions.refreshTokenHash, tokenHash))
      .limit(1);

    if (!existingSession || existingSession.revokedAt || existingSession.expiresAt <= new Date()) {
      clearRefreshCookie(res);
      res.status(401).json({ error: 'Refresh token is invalid or expired.' });
      return;
    }

    const [user] = await db
      .select()
      .from(users)
      .where(and(eq(users.id, existingSession.userId), isNull(users.deletedAt)))
      .limit(1);

    if (!user || user.status !== 'active') {
      res.status(403).json({ error: 'Account unavailable.' });
      return;
    }

    // Revoke previous refresh token and issue a rotated pair
    await db
      .update(userSessions)
      .set({ revokedAt: new Date() })
      .where(eq(userSessions.id, existingSession.id));

    const newRefresh = generateOpaqueToken(32);
    const newJti = crypto.randomUUID();
    const newExpiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
    const meta = extractRequestMeta(req);

    const [newSession] = await db
      .insert(userSessions)
      .values({
        userId: user.id,
        tenantId: existingSession.tenantId,
        deviceId: existingSession.deviceId,
        refreshTokenHash: sha256Hex(newRefresh),
        accessTokenJti: newJti,
        expiresAt: newExpiresAt,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      })
      .returning();

    const accessToken = signAccessToken({
      sub: user.id,
      email: user.email,
      jti: newJti,
      sid: newSession.id,
      did: newSession.deviceId ?? undefined,
    });

    setRefreshCookie(res, newRefresh);
    const workspaces = await loadUserWorkspaces(user.id);
    res.json({
      accessToken,
      refreshToken: newRefresh,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        avatarUrl: user.avatarUrl,
        isSuperAdmin: user.isSuperAdmin,
        platformRole: user.platformRole,
        preferredLocale: user.preferredLocale,
        authMethod: 'password',
      },
      workspaces,
    });
  } catch (error) {
    console.error('Token refresh error:', error);
    res.status(500).json({ error: 'Could not refresh session.' });
  }
});

// POST /api/v1/auth/logout
router.post('/logout', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (req.authUser?.sessionId) {
      await db
        .update(userSessions)
        .set({ revokedAt: new Date() })
        .where(eq(userSessions.id, req.authUser.sessionId));
    }
    clearRefreshCookie(res);

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      actorUserId: req.authUser!.id,
      action: 'auth.logout',
      resourceType: 'session',
      resourceId: req.authUser?.sessionId ?? null,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.json({ success: true });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({ error: 'Logout failed.' });
  }
});

// POST /api/v1/auth/password-reset/request
router.post('/password-reset/request', authRateLimiter, async (req: Request, res: Response) => {
  const parsed = passwordResetRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Please enter a valid email address.' });
    return;
  }

  const meta = extractRequestMeta(req);
  await recordAuditLog({
    action: 'auth.password_reset_requested',
    resourceType: 'user',
    metadata: { emailDomain: parsed.data.email.split('@')[1] || 'unknown' },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  // Non-enumerating security response
  res.json({
    message:
      'Password reset instructions have been processed. If your account uses Google Sign-In, you can also sign in with Google and set a new password anytime in Settings.',
  });
});

// POST /api/v1/auth/change-password
const changePasswordSchema = z.object({
  currentPassword: z.string().max(128).optional().default(''),
  newPassword: z.string().min(8, 'New password must be at least 8 characters').max(128),
});

router.post('/change-password', requireAuth, authRateLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Validation failed.',
      });
      return;
    }

    const { currentPassword, newPassword } = parsed.data;
    const [existingUser] = await db
      .select()
      .from(users)
      .where(and(eq(users.id, req.authUser!.id), isNull(users.deletedAt)))
      .limit(1);

    if (!existingUser) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }

    // Password-authenticated sessions must verify the existing password;
    // Google-verified sessions can set or reset their password directly.
    const isFirebaseVerified = req.authUser?.authMethod === 'firebase';
    if (!isFirebaseVerified && existingUser.passwordHash) {
      if (!currentPassword || !verifyPassword(currentPassword, existingUser.passwordHash)) {
        res.status(401).json({ error: 'Current password is incorrect.' });
        return;
      }
    }

    const updatedHash = hashPassword(newPassword);
    await db
      .update(users)
      .set({ passwordHash: updatedHash, updatedAt: new Date() })
      .where(eq(users.id, existingUser.id));

    const meta = extractRequestMeta(req);
    await recordAuditLog({
      actorUserId: existingUser.id,
      action: 'auth.password_changed',
      resourceType: 'user',
      resourceId: existingUser.id,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    res.json({ success: true, message: 'Password updated successfully.' });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Unable to update password right now.' });
  }
});

// GET /api/v1/auth/me
router.get('/me', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    await ensureSystemSeeded();
    const user = req.authUser!;
    await ensurePersonalWorkspaceForUser(user);
    const workspaces = await loadUserWorkspaces(user.id);
    res.json({ user, workspaces });
  } catch (error) {
    console.error('Fetch current user error:', error);
    res.status(500).json({ error: 'Failed to load user profile.' });
  }
});

export default router;
