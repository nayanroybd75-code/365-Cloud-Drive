import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { db, pool } from '../src/db/index.ts';
import { tenants, users } from '../src/db/schema.ts';
import { createApiApp } from '../src/server/app.ts';
import {
  decryptSensitiveData,
  encryptSensitiveData,
  hashPassword,
  redactMetadata,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
} from '../src/server/security/crypto.ts';

// --- Unit Tests: Cryptography & Security Primitives ---

test('Argon2id password hashing verifies valid passwords and rejects wrong ones', () => {
  const hash = hashPassword('Str0ng!Passphrase#2026');
  assert.ok(hash.startsWith('$argon2id$v=19$'));
  assert.equal(verifyPassword('Str0ng!Passphrase#2026', hash), true);
  assert.equal(verifyPassword('WrongPassword', hash), false);
});

test('AES-256-GCM encrypts, decrypts, and rejects tampered ciphertext', () => {
  const secret = '1BVtsOHwBu-simulated-telegram-session-string';
  const encrypted = encryptSensitiveData(secret);
  assert.notEqual(encrypted.ciphertext, secret);
  assert.equal(decryptSensitiveData(encrypted), secret);

  assert.throws(() => {
    decryptSensitiveData({
      ...encrypted,
      authTag: Buffer.alloc(16, 0).toString('base64'),
    });
  });
});

test('Signed JWT access tokens validate signature and expiration', () => {
  const token = signAccessToken({
    sub: crypto.randomUUID(),
    email: 'security-test@365clouddrive.local',
    jti: crypto.randomUUID(),
    sid: crypto.randomUUID(),
  });
  const payload = verifyAccessToken(token);
  assert.ok(payload);
  assert.equal(payload.email, 'security-test@365clouddrive.local');

  const tampered = `${token.slice(0, -4)}AAAA`;
  assert.equal(verifyAccessToken(tampered), null);
});

test('Audit metadata redactor strips passwords, OTPs, and session tokens', () => {
  const redacted = redactMetadata({
    action: 'telegram_auth',
    otpCode: '12345',
    password: 'secret',
    nested: { sessionToken: 'abc', safeField: 'ok' },
  });
  assert.equal(redacted['otpCode'], '[REDACTED]');
  assert.equal(redacted['password'], '[REDACTED]');
  assert.equal((redacted['nested'] as Record<string, unknown>)['sessionToken'], '[REDACTED]');
  assert.equal((redacted['nested'] as Record<string, unknown>)['safeField'], 'ok');
});

// --- API & PostgreSQL Integration Tests ---

test('Phase 1 end-to-end API, Auth, Multi-Tenant Isolation, RBAC, and Device Revocation', async () => {
  const app = createApiApp();
  const server: Server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const suffix = crypto.randomBytes(4).toString('hex');
  const emailA = `tenant-a-${suffix}@test.365clouddrive.local`;
  const emailB = `tenant-b-${suffix}@test.365clouddrive.local`;
  const createdUserIds: string[] = [];

  try {
    // 1. Health check & OpenAPI docs
    const healthRes = await fetch(`${baseUrl}/api/v1/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { status: string; database: string };
    assert.equal(health.status, 'healthy');
    assert.equal(health.database, 'connected');

    const docsRes = await fetch(`${baseUrl}/api/v1/docs`);
    assert.equal(docsRes.status, 200);
    const docs = (await docsRes.json()) as { openapi: string };
    assert.equal(docs.openapi, '3.1.0');

    // 2. Register User A (with Company Workspace)
    const regARes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: emailA,
        password: 'PasswordA!2026',
        fullName: 'Alice Architect',
        accountType: 'company',
        companyName: `Acme Cloud ${suffix}`,
        deviceType: 'web',
      }),
    });
    assert.equal(regARes.status, 201);
    const regA = (await regARes.json()) as {
      accessToken: string;
      refreshToken: string;
      deviceId: string;
      user: { id: string; email: string };
      workspaces: { id: string; type: string; role: { code: string } }[];
      defaultTenantId: string;
    };
    createdUserIds.push(regA.user.id);
    assert.equal(regA.workspaces.length, 2); // Personal + Company

    // 3. Duplicate registration rejected with 409
    const dupRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: emailA,
        password: 'PasswordA!2026',
        fullName: 'Duplicate',
        accountType: 'personal',
      }),
    });
    assert.equal(dupRes.status, 409);

    // 4. Invalid login rejected with 401
    const badLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailA, password: 'WrongPassword!' }),
    });
    assert.equal(badLogin.status, 401);

    // 5. Refresh Token Rotation
    const refreshRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: regA.refreshToken }),
    });
    assert.equal(refreshRes.status, 200);
    const rotated = (await refreshRes.json()) as { accessToken: string; refreshToken: string };
    assert.notEqual(rotated.refreshToken, regA.refreshToken);

    // Old refresh token must fail now
    const replayRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: regA.refreshToken }),
    });
    assert.equal(replayRefresh.status, 401);

    // 6. User A fetches their own dashboard & RBAC roles
    const dashARes = await fetch(
      `${baseUrl}/api/v1/tenants/${regA.defaultTenantId}/dashboard`,
      { headers: { Authorization: `Bearer ${rotated.accessToken}` } },
    );
    assert.equal(dashARes.status, 200);
    const dashA = (await dashARes.json()) as {
      metrics: { totalFolders: number };
      tenant: { id: string };
    };
    assert.equal(dashA.tenant.id, regA.defaultTenantId);
    assert.ok(dashA.metrics.totalFolders >= 2);

    const rolesRes = await fetch(`${baseUrl}/api/v1/roles`, {
      headers: { Authorization: `Bearer ${rotated.accessToken}` },
    });
    assert.equal(rolesRes.status, 200);
    const rolesJson = (await rolesRes.json()) as { roles: { code: string }[] };
    assert.ok(rolesJson.roles.length >= 9);

    // 7. Register User B and verify STRICT cross-tenant isolation
    const regBRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: emailB,
        password: 'PasswordB!2026',
        fullName: 'Bob External',
        accountType: 'personal',
      }),
    });
    assert.equal(regBRes.status, 201);
    const regB = (await regBRes.json()) as {
      accessToken: string;
      deviceId: string;
      user: { id: string };
    };
    createdUserIds.push(regB.user.id);

    // User B tries to access User A's tenant dashboard -> 403 Forbidden
    const crossTenantDash = await fetch(
      `${baseUrl}/api/v1/tenants/${regA.defaultTenantId}/dashboard`,
      { headers: { Authorization: `Bearer ${regB.accessToken}` } },
    );
    assert.equal(crossTenantDash.status, 403);

    // User B tries to modify User A's workspace settings -> 403 Forbidden
    const crossTenantPatch = await fetch(
      `${baseUrl}/api/v1/tenants/${regA.defaultTenantId}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${regB.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'Hijacked' }),
      },
    );
    assert.equal(crossTenantPatch.status, 403);

    // User B tries to access Super Admin overview -> 403 Forbidden
    const adminAttempt = await fetch(`${baseUrl}/api/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${regB.accessToken}` },
    });
    assert.equal(adminAttempt.status, 403);

    // 8. Device revocation immediately invalidates User B's session token
    const revokeRes = await fetch(`${baseUrl}/api/v1/devices/${regB.deviceId}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${regB.accessToken}` },
    });
    assert.equal(revokeRes.status, 200);

    const postRevokeMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${regB.accessToken}` },
    });
    assert.equal(postRevokeMe.status, 401);
  } finally {
    // Cleanup test tenants and users from PostgreSQL
    for (const userId of createdUserIds) {
      await db.delete(tenants).where(eq(tenants.ownerUserId, userId));
      await db.delete(users).where(eq(users.id, userId));
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  }
});
