import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { backupJobs, tenants, users } from '../src/db/schema.ts';
import { createApiApp } from '../src/server/app.ts';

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

test('Phases 4-7 End-to-End: Telegram dashboard summary, Business RBAC, Sharing/Public links, File versioning, Billing & Super Admin', async () => {
  const srv = await startTestServer();
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const ownerEmail = `p47-owner-${suffix}@example.com`;
  const employeeEmail = `p47-emp-${suffix}@example.com`;
  const outsiderEmail = `p47-out-${suffix}@example.com`;
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];
  const createdBackupIds: string[] = [];

  try {
    // 1. Register Owner and Outsider
    const regOwner = await fetch(`${srv.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Phase 47 Owner',
        email: ownerEmail,
        password: 'StrongPassword#365',
      }),
    });
    assert.equal(regOwner.status, 201);
    const ownerData = (await regOwner.json()) as {
      accessToken: string;
      user: { id: string };
      workspaces: { id: string }[];
    };
    createdUserIds.push(ownerData.user.id);
    const personalTenantId = ownerData.workspaces[0].id;
    createdTenantIds.push(personalTenantId);

    const regOutsider = await fetch(`${srv.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Phase 47 Outsider',
        email: outsiderEmail,
        password: 'StrongPassword#365',
      }),
    });
    assert.equal(regOutsider.status, 201);
    const outsiderData = (await regOutsider.json()) as {
      accessToken: string;
      user: { id: string };
      workspaces: { id: string }[];
    };
    createdUserIds.push(outsiderData.user.id);
    createdTenantIds.push(outsiderData.workspaces[0].id);

    // 2. Verify Dashboard exposes Telegram storage summary prominently
    const dashRes = await fetch(`${srv.baseUrl}/api/v1/tenants/${personalTenantId}/dashboard`, {
      headers: { Authorization: `Bearer ${ownerData.accessToken}`, 'X-Tenant-Id': personalTenantId },
    });
    assert.equal(dashRes.status, 200);
    const dashJson = (await dashRes.json()) as {
      storageSummary: {
        activeProvider: string;
        telegramBytes: number;
        telegramFiles: number;
        stagedBytes: number;
        stagedFiles: number;
      };
    };
    assert.ok(dashJson.storageSummary);
    assert.equal(dashJson.storageSummary.activeProvider, 'local_staging');
    assert.equal(dashJson.storageSummary.telegramFiles, 0);

    // 3. Phase 4 — Create Company Workspace, Department, Branch, Invite Employee, Guard Last Owner
    const compRes = await fetch(`${srv.baseUrl}/api/v1/tenants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerData.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ companyName: `Acme Corp ${suffix}` }),
    });
    assert.equal(compRes.status, 201);
    const compJson = (await compRes.json()) as { tenant: { id: string; type: string } };
    const companyTenantId = compJson.tenant.id;
    createdTenantIds.push(companyTenantId);
    assert.equal(compJson.tenant.type, 'company');

    const deptRes = await fetch(`${srv.baseUrl}/api/v1/business/departments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerData.accessToken}`,
        'X-Tenant-Id': companyTenantId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Finance Operations', description: 'Billing and compliance' }),
    });
    assert.equal(deptRes.status, 201);
    const deptId = ((await deptRes.json()) as { department: { id: string } }).department.id;

    const branchRes = await fetch(`${srv.baseUrl}/api/v1/business/branches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerData.accessToken}`,
        'X-Tenant-Id': companyTenantId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Dhaka HQ', location: 'Dhaka, Bangladesh' }),
    });
    assert.equal(branchRes.status, 201);
    const branchId = ((await branchRes.json()) as { branch: { id: string } }).branch.id;

    const inviteRes = await fetch(`${srv.baseUrl}/api/v1/business/members`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerData.accessToken}`,
        'X-Tenant-Id': companyTenantId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: employeeEmail,
        fullName: 'Ayesha Rahman',
        roleCode: 'employee',
        departmentId: deptId,
        branchId,
      }),
    });
    assert.equal(inviteRes.status, 201);
    const invitedMember = (
      (await inviteRes.json()) as {
        member: { membershipId: string; userId: string; roleCode: string; provisionedAccount: boolean };
      }
    ).member;
    createdUserIds.push(invitedMember.userId);
    assert.equal(invitedMember.roleCode, 'employee');
    assert.equal(invitedMember.provisionedAccount, true);

    // Promote employee to department_manager
    const patchMemberRes = await fetch(
      `${srv.baseUrl}/api/v1/business/members/${invitedMember.membershipId}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerData.accessToken}`,
          'X-Tenant-Id': companyTenantId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ roleCode: 'department_manager' }),
      },
    );
    assert.equal(patchMemberRes.status, 200);

    // Overview lists 2 members, 1 dept, 1 branch
    const bizOverviewRes = await fetch(`${srv.baseUrl}/api/v1/business/overview`, {
      headers: { Authorization: `Bearer ${ownerData.accessToken}`, 'X-Tenant-Id': companyTenantId },
    });
    assert.equal(bizOverviewRes.status, 200);
    const bizOverview = (await bizOverviewRes.json()) as {
      members: { membershipId: string; roleCode: string }[];
      departments: { id: string; memberCount: number }[];
      branches: { id: string; memberCount: number }[];
    };
    assert.equal(bizOverview.members.length, 2);
    assert.equal(bizOverview.departments.find((d) => d.id === deptId)?.memberCount, 1);
    assert.equal(bizOverview.branches.find((b) => b.id === branchId)?.memberCount, 1);

    // Demoting or removing the last company_owner must fail with 409
    const ownerMembership = bizOverview.members.find((m) => m.roleCode === 'company_owner')!;
    const demoteOwnerRes = await fetch(
      `${srv.baseUrl}/api/v1/business/members/${ownerMembership.membershipId}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerData.accessToken}`,
          'X-Tenant-Id': companyTenantId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ roleCode: 'employee' }),
      },
    );
    assert.equal(demoteOwnerRes.status, 409);

    // Cross-tenant isolation: outsider cannot read company business overview
    const crossBizRes = await fetch(`${srv.baseUrl}/api/v1/business/overview`, {
      headers: {
        Authorization: `Bearer ${outsiderData.accessToken}`,
        'X-Tenant-Id': companyTenantId,
      },
    });
    assert.equal(crossBizRes.status, 403);

    // 4. Phase 5 — Upload file v1, internal share, password-protected external link, maxDownloads, versioning & restore
    const v1Content = '365 Cloud Drive Q4 Financial Report — Version 1';
    const form1 = new FormData();
    form1.append('file', new Blob([v1Content], { type: 'text/plain' }), 'q4-report.txt');
    const uploadRes = await fetch(`${srv.baseUrl}/api/v1/uploads`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerData.accessToken}`,
        'X-Tenant-Id': companyTenantId,
      },
      body: form1,
    });
    assert.equal(uploadRes.status, 201);
    const uploadedFileId = ((await uploadRes.json()) as { uploaded: { id: string }[] }).uploaded[0]
      .id;

    // Internal permission grant to department
    const grantRes = await fetch(`${srv.baseUrl}/api/v1/sharing/permissions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerData.accessToken}`,
        'X-Tenant-Id': companyTenantId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fileId: uploadedFileId,
        subjectType: 'department',
        subjectId: deptId,
        permissionLevel: 'download',
      }),
    });
    assert.equal(grantRes.status, 201);

    // External password-protected share link with maxDownloads = 1
    const linkRes = await fetch(`${srv.baseUrl}/api/v1/sharing/links`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerData.accessToken}`,
        'X-Tenant-Id': companyTenantId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fileId: uploadedFileId,
        permission: 'download',
        password: 'VaultPass#2026',
        maxDownloads: 1,
      }),
    });
    assert.equal(linkRes.status, 201);
    const createdLink = (
      (await linkRes.json()) as { link: { id: string; token: string; hasPassword: boolean } }
    ).link;
    assert.equal(createdLink.hasPassword, true);

    // Public lookup before unlock hides file details
    const pubLockedRes = await fetch(`${srv.baseUrl}/api/v1/sharing/public/${createdLink.token}`);
    assert.equal(pubLockedRes.status, 200);
    const pubLocked = (
      (await pubLockedRes.json()) as {
        share: { requiresPassword: boolean; unlocked: boolean; file: unknown };
      }
    ).share;
    assert.equal(pubLocked.requiresPassword, true);
    assert.equal(pubLocked.unlocked, false);
    assert.equal(pubLocked.file, null);

    // Wrong password returns 401
    const wrongPassRes = await fetch(
      `${srv.baseUrl}/api/v1/sharing/public/${createdLink.token}/unlock`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'WrongPassword' }),
      },
    );
    assert.equal(wrongPassRes.status, 401);

    // Correct password returns unlockToken
    const unlockRes = await fetch(
      `${srv.baseUrl}/api/v1/sharing/public/${createdLink.token}/unlock`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'VaultPass#2026' }),
      },
    );
    assert.equal(unlockRes.status, 200);
    const { unlockToken } = (await unlockRes.json()) as { unlockToken: string };
    assert.ok(unlockToken.length > 20);

    // Download 1 succeeds with nosniff header and exact content
    const dl1Res = await fetch(
      `${srv.baseUrl}/api/v1/sharing/public/${createdLink.token}/download`,
      {
        headers: { 'X-Share-Token': unlockToken },
      },
    );
    assert.equal(dl1Res.status, 200);
    assert.equal(dl1Res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await dl1Res.text(), v1Content);

    // Download 2 hits maxDownloads = 1 limit (410)
    const dl2Res = await fetch(
      `${srv.baseUrl}/api/v1/sharing/public/${createdLink.token}/download`,
      {
        headers: { 'X-Share-Token': unlockToken },
      },
    );
    assert.equal(dl2Res.status, 410);

    // Revoke link
    const revokeLinkRes = await fetch(`${srv.baseUrl}/api/v1/sharing/links/${createdLink.id}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${ownerData.accessToken}`,
        'X-Tenant-Id': companyTenantId,
      },
    });
    assert.equal(revokeLinkRes.status, 200);

    // Upload Version 2 of the file
    const v2Content = '365 Cloud Drive Q4 Financial Report — Version 2 (Revised)';
    const form2 = new FormData();
    form2.append('file', new Blob([v2Content], { type: 'text/plain' }), 'q4-report-v2.txt');
    const v2Res = await fetch(`${srv.baseUrl}/api/v1/files/${uploadedFileId}/versions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerData.accessToken}`,
        'X-Tenant-Id': companyTenantId,
      },
      body: form2,
    });
    assert.equal(v2Res.status, 201);
    const v2Json = (await v2Res.json()) as { version: { versionNumber: number } };
    assert.equal(v2Json.version.versionNumber, 2);

    // Restore Version 1 -> creates Version 3 with v1 bytes
    const restoreRes = await fetch(
      `${srv.baseUrl}/api/v1/files/${uploadedFileId}/versions/1/restore`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerData.accessToken}`,
          'X-Tenant-Id': companyTenantId,
        },
      },
    );
    assert.equal(restoreRes.status, 200);
    const restoreJson = (await restoreRes.json()) as { version: { versionNumber: number } };
    assert.equal(restoreJson.version.versionNumber, 3);

    const restoredDownload = await fetch(
      `${srv.baseUrl}/api/v1/downloads/${uploadedFileId}`,
      {
        headers: {
          Authorization: `Bearer ${ownerData.accessToken}`,
          'X-Tenant-Id': companyTenantId,
        },
      },
    );
    assert.equal(restoredDownload.status, 200);
    assert.equal(await restoredDownload.text(), v1Content);

    // 5. Phase 7 — Modular Billing Plan Switch, Super Admin Governance, Backups & OpenAPI 2.0.0
    const changePlanRes = await fetch(`${srv.baseUrl}/api/v1/billing/change-plan`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerData.accessToken}`,
        'X-Tenant-Id': companyTenantId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ planCode: 'business' }),
    });
    assert.equal(changePlanRes.status, 200);
    const changePlanJson = (await changePlanRes.json()) as {
      subscription: { planCode: string; maxUsers: number };
      invoice: { invoiceNumber: string; status: string };
    };
    assert.equal(changePlanJson.subscription.planCode, 'business');
    assert.ok(changePlanJson.subscription.maxUsers >= 25);
    assert.ok(changePlanJson.invoice.invoiceNumber.startsWith('INV-'));

    const billingSummaryRes = await fetch(`${srv.baseUrl}/api/v1/billing/summary`, {
      headers: { Authorization: `Bearer ${ownerData.accessToken}`, 'X-Tenant-Id': companyTenantId },
    });
    assert.equal(billingSummaryRes.status, 200);
    const billingSummary = (await billingSummaryRes.json()) as {
      subscription: { planCode: string };
      invoices: { invoiceNumber: string }[];
    };
    assert.equal(billingSummary.subscription.planCode, 'business');
    assert.ok(billingSummary.invoices.length >= 1);

    // Promote owner to Super Admin temporarily to test platform governance & backups
    await db
      .update(users)
      .set({ isSuperAdmin: true, platformRole: 'super_admin' })
      .where(eq(users.id, ownerData.user.id));

    // Self-suspension must be blocked (409)
    const selfSuspendRes = await fetch(
      `${srv.baseUrl}/api/v1/admin/users/${ownerData.user.id}/status`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerData.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status: 'suspended' }),
      },
    );
    assert.equal(selfSuspendRes.status, 409);

    // Suspend & reactivate outsider user
    const suspendOutRes = await fetch(
      `${srv.baseUrl}/api/v1/admin/users/${outsiderData.user.id}/status`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerData.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status: 'suspended' }),
      },
    );
    assert.equal(suspendOutRes.status, 200);

    const reactivateOutRes = await fetch(
      `${srv.baseUrl}/api/v1/admin/users/${outsiderData.user.id}/status`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerData.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status: 'active' }),
      },
    );
    assert.equal(reactivateOutRes.status, 200);

    // Super Admin override tenant plan -> enterprise
    const overridePlanRes = await fetch(
      `${srv.baseUrl}/api/v1/admin/tenants/${companyTenantId}/plan`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerData.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ planCode: 'enterprise' }),
      },
    );
    assert.equal(overridePlanRes.status, 200);

    // Create verified backup manifest snapshot
    const backupRes = await fetch(`${srv.baseUrl}/api/v1/admin/backups`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerData.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        backupType: 'metadata_postgres',
        notes: 'Automated verification snapshot',
      }),
    });
    assert.equal(backupRes.status, 201);
    const backupJson = (await backupRes.json()) as {
      backup: { id: string; status: string; checksum: string };
    };
    createdBackupIds.push(backupJson.backup.id);
    assert.equal(backupJson.backup.status, 'completed');
    assert.equal(backupJson.backup.checksum.length, 64);

    // Verify OpenAPI 3.1 v2.0.0 includes Phase 4-7 routes
    const docsRes = await fetch(`${srv.baseUrl}/api/v1/docs`);
    assert.equal(docsRes.status, 200);
    const docsJson = (await docsRes.json()) as {
      info: { version: string };
      paths: Record<string, unknown>;
    };
    assert.equal(docsJson.info.version, '2.0.0');
    assert.ok(docsJson.paths['/business/overview']);
    assert.ok(docsJson.paths['/sharing/links']);
    assert.ok(docsJson.paths['/billing/change-plan']);
    assert.ok(docsJson.paths['/admin/backups']);
  } finally {
    await srv.close();
    for (const bid of createdBackupIds) {
      await db.delete(backupJobs).where(eq(backupJobs.id, bid));
    }
    for (const tid of createdTenantIds) {
      await db.delete(tenants).where(eq(tenants.id, tid));
    }
    for (const uid of createdUserIds) {
      await db.delete(users).where(eq(users.id, uid));
    }
  }
});
