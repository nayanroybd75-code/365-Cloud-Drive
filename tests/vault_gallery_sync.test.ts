import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { tenants, users } from '../src/db/schema.ts';
import { createApiApp } from '../src/server/app.ts';

const STAGING_ROOT = path.resolve(process.cwd(), '.storage_staging');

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
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

test('Private Vault (AES-256-GCM), Photo & Video Gallery (HTTP 206 Range), Automatic Backup & Sync, and Dashboard Analytics', async () => {
  const srv = await startTestServer();
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const email = `vgs-${suffix}@example.com`;
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];

  try {
    // 1. Register test user & workspace
    const regRes = await fetch(`${srv.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Vault Gallery Sync Tester',
        email,
        password: 'StrongPassword#365',
      }),
    });
    assert.equal(regRes.status, 201);
    const regData = (await regRes.json()) as {
      accessToken: string;
      user: { id: string };
      workspaces: { id: string }[];
    };
    createdUserIds.push(regData.user.id);
    const tenantId = regData.workspaces[0].id;
    createdTenantIds.push(tenantId);

    const authHeaders = {
      Authorization: `Bearer ${regData.accessToken}`,
      'X-Tenant-Id': tenantId,
    };

    // =========================================================================
    // A. PRIVATE VAULT (AES-256-GCM ENCRYPTION & LOCK/UNLOCK)
    // =========================================================================
    const initialStatus = await fetch(`${srv.baseUrl}/api/v1/vault/status`, {
      headers: authHeaders,
    });
    assert.equal(initialStatus.status, 200);
    const initialStatusJson = (await initialStatus.json()) as {
      configured: boolean;
      unlocked: boolean;
    };
    assert.equal(initialStatusJson.configured, false);
    assert.equal(initialStatusJson.unlocked, false);

    // Setup vault
    const setupRes = await fetch(`${srv.baseUrl}/api/v1/vault/setup`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'VaultMasterPassword#99', autoLockMinutes: 15 }),
    });
    assert.equal(setupRes.status, 201);
    const setupJson = (await setupRes.json()) as { vaultToken: string; configured: boolean };
    assert.equal(setupJson.configured, true);
    assert.ok(setupJson.vaultToken.length > 20);
    let vaultToken = setupJson.vaultToken;

    // Upload secret document into Private Vault
    const secretText = 'TOP-SECRET-365-VAULT-PAYLOAD-CONFIDENTIAL-2026';
    const vaultForm = new FormData();
    vaultForm.append(
      'file',
      new Blob([secretText], { type: 'text/plain' }),
      'secret-passport-notes.txt',
    );
    const vaultUploadRes = await fetch(`${srv.baseUrl}/api/v1/vault/upload`, {
      method: 'POST',
      headers: { ...authHeaders, 'X-Vault-Token': vaultToken },
      body: vaultForm,
    });
    assert.equal(vaultUploadRes.status, 201);
    const vaultUploadJson = (await vaultUploadRes.json()) as {
      uploaded: { id: string; cipher: string; name: string; storageProvider: string }[];
    };
    const uploadedVaultFile = vaultUploadJson.uploaded[0];
    assert.ok(uploadedVaultFile);
    assert.equal(uploadedVaultFile.cipher, 'AES-256-GCM');
    assert.equal(uploadedVaultFile.name, 'secret-passport-notes.txt');

    // Verify stored ciphertext on disk is NOT plaintext
    const storedOnDisk = await fs.readFile(
      path.join(STAGING_ROOT, tenantId, `${uploadedVaultFile.id}.bin`),
    );
    assert.equal(storedOnDisk.toString('utf8').includes(secretText), false);

    // List vault files while unlocked
    const listVaultRes = await fetch(`${srv.baseUrl}/api/v1/vault/files`, {
      headers: { ...authHeaders, 'X-Vault-Token': vaultToken },
    });
    assert.equal(listVaultRes.status, 200);
    const listVaultJson = (await listVaultRes.json()) as { files: { id: string }[] };
    assert.equal(listVaultJson.files.length, 1);

    // Decrypt and verify exact plaintext + security headers
    const decryptRes = await fetch(
      `${srv.baseUrl}/api/v1/vault/files/${uploadedVaultFile.id}/content?inline=1`,
      {
        headers: { ...authHeaders, 'X-Vault-Token': vaultToken },
      },
    );
    assert.equal(decryptRes.status, 200);
    assert.equal(decryptRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(decryptRes.headers.get('cache-control') || '', /no-store/i);
    assert.equal(await decryptRes.text(), secretText);

    // Lock vault and confirm access is blocked (423)
    const lockRes = await fetch(`${srv.baseUrl}/api/v1/vault/lock`, {
      method: 'POST',
      headers: { ...authHeaders, 'X-Vault-Token': vaultToken },
    });
    assert.equal(lockRes.status, 200);

    const lockedListRes = await fetch(`${srv.baseUrl}/api/v1/vault/files`, {
      headers: { ...authHeaders, 'X-Vault-Token': vaultToken },
    });
    assert.equal(lockedListRes.status, 423);

    // Wrong password rejected (401)
    const badUnlockRes = await fetch(`${srv.baseUrl}/api/v1/vault/unlock`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'WrongPassword#00' }),
    });
    assert.equal(badUnlockRes.status, 401);

    // Correct password unlocks again (200)
    const unlockRes = await fetch(`${srv.baseUrl}/api/v1/vault/unlock`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'VaultMasterPassword#99' }),
    });
    assert.equal(unlockRes.status, 200);
    const unlockJson = (await unlockRes.json()) as { vaultToken: string };
    vaultToken = unlockJson.vaultToken;

    // Delete encrypted file
    const delVaultRes = await fetch(
      `${srv.baseUrl}/api/v1/vault/files/${uploadedVaultFile.id}`,
      {
        method: 'DELETE',
        headers: { ...authHeaders, 'X-Vault-Token': vaultToken },
      },
    );
    assert.equal(delVaultRes.status, 200);

    // =========================================================================
    // B. PHOTO & VIDEO GALLERY + HTTP 206 RANGE VIDEO STREAMING
    // =========================================================================
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex');
    const photoForm = new FormData();
    photoForm.append('file', new Blob([pngBytes], { type: 'image/png' }), 'sunset-beach.png');
    const photoUpRes = await fetch(`${srv.baseUrl}/api/v1/uploads`, {
      method: 'POST',
      headers: authHeaders,
      body: photoForm,
    });
    assert.equal(photoUpRes.status, 201);

    const videoPayload = Buffer.from(
      '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!@',
      'utf8',
    );
    assert.equal(videoPayload.length, 64);
    const videoForm = new FormData();
    videoForm.append('file', new Blob([videoPayload], { type: 'video/mp4' }), 'product-demo.mp4');
    const videoUpRes = await fetch(`${srv.baseUrl}/api/v1/uploads`, {
      method: 'POST',
      headers: authHeaders,
      body: videoForm,
    });
    assert.equal(videoUpRes.status, 201);
    const videoUpJson = (await videoUpRes.json()) as { uploaded: { id: string }[] };
    const uploadedVideoId = videoUpJson.uploaded[0].id;

    // Query Gallery endpoint
    const galleryRes = await fetch(`${srv.baseUrl}/api/v1/files/gallery`, {
      headers: authHeaders,
    });
    assert.equal(galleryRes.status, 200);
    const galleryJson = (await galleryRes.json()) as {
      summary: { totalItems: number; photoCount: number; videoCount: number; years: { year: string; count: number }[] };
      items: { id: string; mediaKind: string; dateKey: string }[];
    };
    assert.equal(galleryJson.summary.totalItems, 2);
    assert.equal(galleryJson.summary.photoCount, 1);
    assert.equal(galleryJson.summary.videoCount, 1);
    assert.ok(galleryJson.summary.years.length >= 1);

    // Verify RFC 7233 HTTP 206 Partial Content Range streaming
    const rangeRes = await fetch(
      `${srv.baseUrl}/api/v1/downloads/${uploadedVideoId}?inline=1`,
      {
        headers: { ...authHeaders, Range: 'bytes=0-9' },
      },
    );
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(rangeRes.headers.get('content-range'), 'bytes 0-9/64');
    assert.equal(await rangeRes.text(), '0123456789');

    // Out-of-bounds range returns 416
    const badRangeRes = await fetch(
      `${srv.baseUrl}/api/v1/downloads/${uploadedVideoId}?inline=1`,
      {
        headers: { ...authHeaders, Range: 'bytes=500-600' },
      },
    );
    assert.equal(badRangeRes.status, 416);

    // =========================================================================
    // C. AUTOMATIC BACKUP & SYNC + CONFLICT RESOLUTION
    // =========================================================================
    // Reject path traversal in sourcePath
    const badPolicyRes = await fetch(`${srv.baseUrl}/api/v1/sync/policies`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'windows',
        folderLabel: 'Bad Path',
        sourcePath: '../../../etc/passwd',
      }),
    });
    assert.equal(badPolicyRes.status, 400);

    // Create valid Android Camera Roll backup policy
    const policyRes = await fetch(`${srv.baseUrl}/api/v1/sync/policies`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'android',
        folderLabel: 'Camera Roll Auto-Backup',
        sourcePath: '/DCIM/Camera',
        intervalMinutes: 15,
        wifiOnly: true,
        encryptSnapshots: true,
      }),
    });
    assert.equal(policyRes.status, 201);

    // Clean Push snapshot
    const pushRes = await fetch(`${srv.baseUrl}/api/v1/sync/push`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ destinationProvider: 'local_staging' }),
    });
    assert.equal(pushRes.status, 201);
    const pushJson = (await pushRes.json()) as {
      snapshot: { status: string; hasConflict: boolean };
    };
    assert.equal(pushJson.snapshot.status, 'completed');
    assert.equal(pushJson.snapshot.hasConflict, false);

    // Trigger Conflict via mismatched clientRecordCount
    const conflictPushRes = await fetch(`${srv.baseUrl}/api/v1/sync/push`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientRecordCount: 999, destinationProvider: 'local_staging' }),
    });
    assert.equal(conflictPushRes.status, 201);
    const conflictPushJson = (await conflictPushRes.json()) as {
      snapshot: { id: string; status: string; hasConflict: boolean };
    };
    assert.equal(conflictPushJson.snapshot.status, 'conflict');
    assert.equal(conflictPushJson.snapshot.hasConflict, true);

    // Resolve conflict
    const resolveRes = await fetch(`${srv.baseUrl}/api/v1/sync/resolve-conflict`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        snapshotId: conflictPushJson.snapshot.id,
        resolution: 'pull_remote',
      }),
    });
    assert.equal(resolveRes.status, 200);
    const resolveJson = (await resolveRes.json()) as {
      snapshot: { status: string; hasConflict: boolean; conflictResolution: string };
    };
    assert.equal(resolveJson.snapshot.status, 'completed');
    assert.equal(resolveJson.snapshot.hasConflict, false);
    assert.equal(resolveJson.snapshot.conflictResolution, 'pull_remote');

    // Sync overview reflects clean state + policy
    const syncOverviewRes = await fetch(`${srv.baseUrl}/api/v1/sync/overview`, {
      headers: authHeaders,
    });
    assert.equal(syncOverviewRes.status, 200);
    const syncOverviewJson = (await syncOverviewRes.json()) as {
      syncState: { activeConflict: unknown };
      policies: { folderLabel: string }[];
      snapshots: unknown[];
    };
    assert.equal(syncOverviewJson.syncState.activeConflict, null);
    assert.equal(syncOverviewJson.policies.length, 1);
    assert.ok(syncOverviewJson.snapshots.length >= 2);

    // =========================================================================
    // D. UPGRADED DASHBOARD ANALYTICS (30D RANGE, CATEGORIES, ROLE CONSUMPTION)
    // =========================================================================
    const dashRes = await fetch(
      `${srv.baseUrl}/api/v1/tenants/${tenantId}/dashboard?range=30d`,
      { headers: authHeaders },
    );
    assert.equal(dashRes.status, 200);
    const dashJson = (await dashRes.json()) as {
      storageSeries: unknown[];
      categoryBreakdown: {
        images: { count: number };
        videos: { count: number };
      };
      storageByRole: { roleName: string; fileCount: number }[];
      vaultSummary: { encryptedFiles: number };
      recentFiles: { ownerEmail: string }[];
    };
    assert.equal(dashJson.storageSeries.length, 30);
    assert.equal(dashJson.categoryBreakdown.images.count, 1);
    assert.equal(dashJson.categoryBreakdown.videos.count, 1);
    assert.ok(dashJson.storageByRole.length >= 1);
    assert.equal(dashJson.vaultSummary.encryptedFiles, 0);
    assert.equal(dashJson.recentFiles[0]?.ownerEmail, email);

    // =========================================================================
    // E. WINDOWS (.EXE) & ANDROID (.APK) NATIVE CLIENT CORS + MANIFEST + LOGIN
    // =========================================================================
    const preflightWin = await fetch(`${srv.baseUrl}/api/v1/clients/manifest`, {
      method: 'OPTIONS',
      headers: { Origin: 'tauri://localhost' },
    });
    assert.equal(preflightWin.status, 204);
    assert.equal(preflightWin.headers.get('access-control-allow-origin'), 'tauri://localhost');
    assert.equal(preflightWin.headers.get('access-control-allow-credentials'), 'true');

    const manifestAndroid = await fetch(`${srv.baseUrl}/api/v1/clients/manifest`, {
      headers: { Origin: 'https://localhost' },
    });
    assert.equal(manifestAndroid.status, 200);
    assert.equal(manifestAndroid.headers.get('access-control-allow-origin'), 'https://localhost');
    const manifestJson = (await manifestAndroid.json()) as {
      clients: { windows: { deviceType: string }; android: { deviceType: string } };
      telegram: { protocol: string };
    };
    assert.equal(manifestJson.clients.windows.deviceType, 'windows');
    assert.equal(manifestJson.clients.android.deviceType, 'android');
    assert.match(manifestJson.telegram.protocol, /MTProto/i);

    // Native Windows & Android logins register accurate platform types
    for (const [deviceType, deviceName] of [
      ['windows', 'Workstation PC'],
      ['android', 'Samsung Galaxy S24'],
    ] as const) {
      const loginRes = await fetch(`${srv.baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          password: 'StrongPassword#365',
          deviceType,
          deviceName,
        }),
      });
      assert.equal(loginRes.status, 200);
      const loginJson = (await loginRes.json()) as { refreshToken: string };
      assert.ok(loginJson.refreshToken);
    }

    const devRes = await fetch(`${srv.baseUrl}/api/v1/devices`, { headers: authHeaders });
    assert.equal(devRes.status, 200);
    const devJson = (await devRes.json()) as { devices: { deviceType: string }[] };
    const types = new Set(devJson.devices.map((d) => d.deviceType));
    assert.ok(types.has('windows'));
    assert.ok(types.has('android'));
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
