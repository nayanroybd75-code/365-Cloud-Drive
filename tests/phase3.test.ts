import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import {
  telegramConnections,
  telegramStorageDestinations,
  tenants,
  users,
} from '../src/db/schema.ts';
import { createApiApp } from '../src/server/app.ts';
import {
  decryptSensitiveData,
  encryptSensitiveData,
  maskPhoneNumber,
  redactMetadata,
} from '../src/server/security/crypto.ts';
import {
  getTelegramEngineConfig,
  parseTelegramError,
} from '../src/server/telegram/telegramClientManager.ts';

async function startTestServer() {
  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind test server');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

test('Phase 3 Security: AES-256-GCM Telegram session encryption, tamper detection, phone masking, and MTProto error parser', () => {
  const fakeSession = '1BVtsOHwBu9_SAMPLE_MTPROTO_SESSION_STRING_DO_NOT_LOG_9876543210';
  const encrypted = encryptSensitiveData(fakeSession);

  assert.notEqual(encrypted.ciphertext, fakeSession);
  assert.ok(encrypted.iv.length > 0);
  assert.ok(encrypted.authTag.length > 0);

  const decrypted = decryptSensitiveData(encrypted);
  assert.equal(decrypted, fakeSession);

  // Tampered authTag must fail authentication
  assert.throws(() => {
    decryptSensitiveData({
      ...encrypted,
      authTag: Buffer.alloc(16, 1).toString('base64'),
    });
  });

  // Phone masking and secret redaction
  assert.equal(maskPhoneNumber('+14155552671'), '+14****71');
  const redacted = redactMetadata({
    otpCode: '12345',
    password: 'my-2fa-password',
    encryptedSession: 'cipher',
    label: 'Finance Account',
  });
  assert.equal(redacted['otpCode'], '[REDACTED]');
  assert.equal(redacted['password'], '[REDACTED]');
  assert.equal(redacted['encryptedSession'], '[REDACTED]');
  assert.equal(redacted['label'], 'Finance Account');

  // MTProto error parsing
  const flood = parseTelegramError({ errorMessage: 'FLOOD_WAIT_42', seconds: 42 });
  assert.equal(flood.code, 'FLOOD_WAIT');
  assert.equal(flood.statusCode, 429);
  assert.equal(flood.retryAfterSeconds, 42);

  const twoFa = parseTelegramError({ errorMessage: 'SESSION_PASSWORD_NEEDED' });
  assert.equal(twoFa.code, 'SESSION_PASSWORD_NEEDED');

  const revoked = parseTelegramError({ errorMessage: 'AUTH_KEY_UNREGISTERED' });
  assert.equal(revoked.code, 'SESSION_REVOKED');
  assert.equal(revoked.statusCode, 401);

  const invalidOtp = parseTelegramError({ errorMessage: 'PHONE_CODE_INVALID' });
  assert.equal(invalidOtp.code, 'PHONE_CODE_INVALID');
  assert.equal(invalidOtp.statusCode, 400);
});

test('Phase 3 End-to-End: Telegram APIs, secret sanitization, destinations, revocation, scan, and cross-tenant isolation', async () => {
  const srv = await startTestServer();
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const emailA = `p3-owner-${suffix}@example.com`;
  const emailB = `p3-other-${suffix}@example.com`;
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];

  try {
    // 1. Register Tenant A and Tenant B
    const regA = await fetch(`${srv.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Phase3 Owner',
        email: emailA,
        password: 'StrongPassword#365',
      }),
    });
    assert.equal(regA.status, 201);
    const dataA = (await regA.json()) as {
      accessToken: string;
      user: { id: string };
      workspaces: { id: string }[];
    };
    createdUserIds.push(dataA.user.id);
    const tenantA = dataA.workspaces[0].id;
    createdTenantIds.push(tenantA);

    const regB = await fetch(`${srv.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Phase3 Outsider',
        email: emailB,
        password: 'StrongPassword#365',
      }),
    });
    assert.equal(regB.status, 201);
    const dataB = (await regB.json()) as {
      accessToken: string;
      user: { id: string };
      workspaces: { id: string }[];
    };
    createdUserIds.push(dataB.user.id);
    const tenantB = dataB.workspaces[0].id;
    createdTenantIds.push(tenantB);

    // 2. Verify OpenAPI 3.1 includes Phase 3 endpoints
    const docsRes = await fetch(`${srv.baseUrl}/api/v1/docs`);
    assert.equal(docsRes.status, 200);
    const docsJson = (await docsRes.json()) as {
      info: { version: string };
      paths: Record<string, unknown>;
    };
    assert.equal(docsJson.info.version, '2.0.0');
    assert.ok(docsJson.paths['/telegram/connections/start']);
    assert.ok(docsJson.paths['/telegram/files/scan']);

    // 3. Check Telegram engine status endpoint
    const statusRes = await fetch(`${srv.baseUrl}/api/v1/telegram/status`, {
      headers: { Authorization: `Bearer ${dataA.accessToken}`, 'X-Tenant-Id': tenantA },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      engine: { configured: boolean; protocol: string; sessionEncryption: string };
      activeStorage: { provider: string };
      quota: { connectedAccounts: number; maxTelegramAccounts: number };
    };
    assert.equal(statusBody.engine.protocol, 'MTProto v2 (GramJS)');
    assert.equal(statusBody.engine.sessionEncryption, 'AES-256-GCM');
    assert.equal(statusBody.quota.connectedAccounts, 0);

    // 4. Reject invalid phone format cleanly (400)
    const badPhoneRes = await fetch(`${srv.baseUrl}/api/v1/telegram/connections/start`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${dataA.accessToken}`,
        'X-Tenant-Id': tenantA,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        label: 'Primary Storage',
        scope: 'personal',
        phoneNumber: 'not-a-phone',
      }),
    });
    assert.equal(badPhoneRes.status, 400);

    // 5. If server TELEGRAM_API_ID/HASH are not configured, start returns honest 503
    if (!getTelegramEngineConfig().configured) {
      const uncfgRes = await fetch(`${srv.baseUrl}/api/v1/telegram/connections/start`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${dataA.accessToken}`,
          'X-Tenant-Id': tenantA,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          label: 'Primary Storage',
          scope: 'personal',
          phoneNumber: '+14155552671',
        }),
      });
      assert.equal(uncfgRes.status, 503);
      const uncfgBody = (await uncfgRes.json()) as { code: string };
      assert.equal(uncfgBody.code, 'TELEGRAM_NOT_CONFIGURED');
    }

    // 6. Seed an encrypted connection for Tenant A to verify API sanitization, destinations, isolation & revocation
    const enc = encryptSensitiveData('SAMPLE_ENCRYPTED_TELEGRAM_SESSION_TOKEN');
    const [seededConn] = await db
      .insert(telegramConnections)
      .values({
        tenantId: tenantA,
        userId: dataA.user.id,
        label: 'Test Encrypted Vault',
        scope: 'personal',
        phoneMasked: '+14****71',
        telegramUserId: '100001234',
        username: '@vault_tester',
        encryptedSession: enc.ciphertext,
        sessionIv: enc.iv,
        sessionAuthTag: enc.authTag,
        status: 'connected',
        lastVerifiedAt: new Date(),
      })
      .returning();

    // 7. GET /connections must NEVER return encryptedSession, sessionIv, or sessionAuthTag
    const listRes = await fetch(`${srv.baseUrl}/api/v1/telegram/connections`, {
      headers: { Authorization: `Bearer ${dataA.accessToken}`, 'X-Tenant-Id': tenantA },
    });
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.ok(!listText.includes(enc.ciphertext), 'Ciphertext leaked in API response');
    assert.ok(!listText.includes('encryptedSession'), 'encryptedSession key leaked');
    assert.ok(!listText.includes('sessionAuthTag'), 'sessionAuthTag key leaked');
    const listJson = JSON.parse(listText) as { connections: { id: string; phoneMasked: string }[] };
    assert.equal(listJson.connections.length, 1);
    assert.equal(listJson.connections[0].phoneMasked, '+14****71');

    // 8. Configure storage destinations (Saved Messages + Private Channel) and switch default
    const addDest1 = await fetch(
      `${srv.baseUrl}/api/v1/telegram/connections/${seededConn.id}/destinations`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${dataA.accessToken}`,
          'X-Tenant-Id': tenantA,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mode: 'link',
          destinationType: 'saved_messages',
          title: 'Saved Messages',
          setAsDefault: true,
        }),
      },
    );
    assert.equal(addDest1.status, 201);
    const dest1 = ((await addDest1.json()) as { destination: { id: string; isDefault: boolean } })
      .destination;
    assert.equal(dest1.isDefault, true);

    const addDest2 = await fetch(
      `${srv.baseUrl}/api/v1/telegram/connections/${seededConn.id}/destinations`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${dataA.accessToken}`,
          'X-Tenant-Id': tenantA,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mode: 'link',
          destinationType: 'private_channel',
          telegramChatId: '-1001999888777',
          title: 'Private Archive Channel',
          setAsDefault: false,
        }),
      },
    );
    assert.equal(addDest2.status, 201);
    const dest2 = ((await addDest2.json()) as { destination: { id: string } }).destination;

    const setDefRes = await fetch(
      `${srv.baseUrl}/api/v1/telegram/destinations/${dest2.id}/default`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${dataA.accessToken}`, 'X-Tenant-Id': tenantA },
      },
    );
    assert.equal(setDefRes.status, 200);

    // 9. Cross-tenant isolation: Tenant B cannot access Tenant A's workspace or connection
    const crossTenantList = await fetch(`${srv.baseUrl}/api/v1/telegram/connections`, {
      headers: { Authorization: `Bearer ${dataB.accessToken}`, 'X-Tenant-Id': tenantA },
    });
    assert.equal(crossTenantList.status, 403);

    const crossTenantDisconnect = await fetch(
      `${srv.baseUrl}/api/v1/telegram/connections/${seededConn.id}/disconnect`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${dataB.accessToken}`, 'X-Tenant-Id': tenantB },
      },
    );
    assert.equal(crossTenantDisconnect.status, 404);

    // 10. Reference scan succeeds cleanly
    const scanRes = await fetch(`${srv.baseUrl}/api/v1/telegram/files/scan`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${dataA.accessToken}`,
        'X-Tenant-Id': tenantA,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ limit: 10 }),
    });
    assert.equal(scanRes.status, 200);
    const scanJson = (await scanRes.json()) as { scannedCount: number };
    assert.equal(scanJson.scannedCount, 0);

    // 11. Disconnect must wipe encryptedSession, sessionIv, sessionAuthTag in PostgreSQL
    const discRes = await fetch(
      `${srv.baseUrl}/api/v1/telegram/connections/${seededConn.id}/disconnect`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${dataA.accessToken}`, 'X-Tenant-Id': tenantA },
      },
    );
    assert.equal(discRes.status, 200);

    const [wipedRow] = await db
      .select()
      .from(telegramConnections)
      .where(eq(telegramConnections.id, seededConn.id))
      .limit(1);
    assert.equal(wipedRow.status, 'disconnected');
    assert.equal(wipedRow.encryptedSession, null);
    assert.equal(wipedRow.sessionIv, null);
    assert.equal(wipedRow.sessionAuthTag, null);

    // Verify destinations were marked non-default
    const destRows = await db
      .select()
      .from(telegramStorageDestinations)
      .where(eq(telegramStorageDestinations.telegramConnectionId, seededConn.id));
    assert.ok(destRows.every((d) => !d.isDefault));

    // 12. Delete disconnected connection record
    const delConnRes = await fetch(
      `${srv.baseUrl}/api/v1/telegram/connections/${seededConn.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${dataA.accessToken}`, 'X-Tenant-Id': tenantA },
      },
    );
    assert.equal(delConnRes.status, 200);
  } finally {
    await srv.close();
    for (const tid of createdTenantIds) {
      await db.delete(tenants).where(eq(tenants.id, tid));
    }
    for (const uid of createdUserIds) {
      await db.delete(users).where(eq(users.id, uid));
    }
  }
});
