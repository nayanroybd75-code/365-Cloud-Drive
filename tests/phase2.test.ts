import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { db, pool } from '../src/db/index.ts';
import { tenants, users } from '../src/db/schema.ts';
import { createApiApp } from '../src/server/app.ts';
import { LocalStagingAdapter } from '../src/server/storage/LocalStagingAdapter.ts';

test('LocalStagingAdapter blocks path traversal identifiers', async () => {
  const adapter = new LocalStagingAdapter();
  await assert.rejects(
    adapter.putStream({
      tenantId: '../../etc',
      fileId: 'passwd',
      stream: Readable.from([Buffer.from('blocked')]),
      maxBytes: 1024,
    }),
    /Invalid tenant or file identifier/,
  );
});

test('Phase 2 end-to-end folders, streaming uploads/downloads, duplicates, integrity, bulk actions, and tenant isolation', async () => {
  const app = createApiApp();
  const server: Server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const suffix = crypto.randomBytes(4).toString('hex');
  const emailA = `p2-a-${suffix}@test.365clouddrive.local`;
  const emailB = `p2-b-${suffix}@test.365clouddrive.local`;
  const createdUserIds: string[] = [];

  try {
    // Register User A & User B
    const regARes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: emailA,
        password: 'Phase2!PasswordA',
        fullName: 'Phase Two Owner',
        accountType: 'personal',
      }),
    });
    assert.equal(regARes.status, 201);
    const regA = (await regARes.json()) as {
      accessToken: string;
      user: { id: string };
      defaultTenantId: string;
    };
    createdUserIds.push(regA.user.id);
    const headersA = {
      Authorization: `Bearer ${regA.accessToken}`,
      'X-Tenant-Id': regA.defaultTenantId,
    };

    const regBRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: emailB,
        password: 'Phase2!PasswordB',
        fullName: 'Phase Two Outsider',
        accountType: 'personal',
      }),
    });
    assert.equal(regBRes.status, 201);
    const regB = (await regBRes.json()) as {
      accessToken: string;
      user: { id: string };
      defaultTenantId: string;
    };
    createdUserIds.push(regB.user.id);

    // 1. Create nested folders & test duplicate/cycle guards
    const f1Res = await fetch(`${baseUrl}/api/v1/folders`, {
      method: 'POST',
      headers: { ...headersA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Projects' }),
    });
    assert.equal(f1Res.status, 201);
    const { folder: projectsFolder } = (await f1Res.json()) as {
      folder: { id: string; path: string };
    };
    assert.equal(projectsFolder.path, '/Projects');

    // Duplicate sibling folder rejected
    const dupFolderRes = await fetch(`${baseUrl}/api/v1/folders`, {
      method: 'POST',
      headers: { ...headersA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Projects' }),
    });
    assert.equal(dupFolderRes.status, 409);

    const f2Res = await fetch(`${baseUrl}/api/v1/folders`, {
      method: 'POST',
      headers: { ...headersA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Q4 Specs', parentId: projectsFolder.id }),
    });
    assert.equal(f2Res.status, 201);
    const { folder: childFolder } = (await f2Res.json()) as {
      folder: { id: string; path: string };
    };
    assert.equal(childFolder.path, '/Projects/Q4 Specs');

    // Cycle move guard: cannot move parent into child
    const cycleRes = await fetch(`${baseUrl}/api/v1/folders/${projectsFolder.id}`, {
      method: 'PATCH',
      headers: { ...headersA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentId: childFolder.id }),
    });
    assert.equal(cycleRes.status, 400);

    // Breadcrumbs check
    const crumbRes = await fetch(
      `${baseUrl}/api/v1/folders?parentId=${childFolder.id}`,
      { headers: headersA },
    );
    assert.equal(crumbRes.status, 200);
    const crumbJson = (await crumbRes.json()) as {
      breadcrumbs: { id: string; name: string }[];
    };
    assert.deepEqual(
      crumbJson.breadcrumbs.map((b) => b.name),
      ['Projects', 'Q4 Specs'],
    );

    // 2. Streaming multipart upload + duplicate SHA-256 detection
    const sampleBody = `365 Cloud Drive Phase 2 integrity test payload ${suffix}`;
    const form1 = new FormData();
    form1.append('file', new Blob([sampleBody], { type: 'text/plain' }), 'architecture.txt');

    const up1Res = await fetch(
      `${baseUrl}/api/v1/uploads?folderId=${childFolder.id}`,
      {
        method: 'POST',
        headers: headersA,
        body: form1,
      },
    );
    assert.equal(up1Res.status, 201);
    const up1 = (await up1Res.json()) as {
      uploaded: { id: string; name: string; sizeBytes: number; duplicateOf: null | { id: string } }[];
    };
    assert.equal(up1.uploaded.length, 1);
    const uploadedFileId = up1.uploaded[0].id;
    assert.equal(up1.uploaded[0].sizeBytes, Buffer.byteLength(sampleBody));
    assert.equal(up1.uploaded[0].duplicateOf, null);

    // Upload identical content -> duplicateOf should point to first file
    const formDup = new FormData();
    formDup.append('file', new Blob([sampleBody], { type: 'text/plain' }), 'architecture-dup.txt');
    const upDupRes = await fetch(
      `${baseUrl}/api/v1/uploads?folderId=${childFolder.id}`,
      { method: 'POST', headers: headersA, body: formDup },
    );
    assert.equal(upDupRes.status, 201);
    const upDup = (await upDupRes.json()) as {
      uploaded: { id: string; duplicateOf: { id: string; name: string } | null }[];
    };
    assert.equal(upDup.uploaded[0].duplicateOf?.id, uploadedFileId);
    const dupFileId = upDup.uploaded[0].id;

    // Upload HTML file -> inline preview MUST force attachment (never execute HTML)
    const formHtml = new FormData();
    formHtml.append('file', new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), 'unsafe.html');
    const upHtmlRes = await fetch(`${baseUrl}/api/v1/uploads`, {
      method: 'POST',
      headers: headersA,
      body: formHtml,
    });
    assert.equal(upHtmlRes.status, 201);
    const htmlFileId = ((await upHtmlRes.json()) as { uploaded: { id: string }[] }).uploaded[0].id;

    const htmlDownloadRes = await fetch(`${baseUrl}/api/v1/downloads/${htmlFileId}?inline=1`, {
      headers: headersA,
    });
    assert.equal(htmlDownloadRes.status, 200);
    assert.ok(htmlDownloadRes.headers.get('content-disposition')?.startsWith('attachment;'));
    assert.equal(htmlDownloadRes.headers.get('x-content-type-options'), 'nosniff');

    // 3. Streaming download & content verification
    const dlRes = await fetch(`${baseUrl}/api/v1/downloads/${uploadedFileId}`, {
      headers: headersA,
    });
    assert.equal(dlRes.status, 200);
    const dlText = await dlRes.text();
    assert.equal(dlText, sampleBody);

    // 4. File integrity check (SHA-256)
    const verifyRes = await fetch(`${baseUrl}/api/v1/files/${uploadedFileId}/verify`, {
      method: 'POST',
      headers: headersA,
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = (await verifyRes.json()) as { integrity: { verified: boolean } };
    assert.equal(verifyJson.integrity.verified, true);

    // 5. Copy, Rename & Move
    const copyRes = await fetch(`${baseUrl}/api/v1/files/${uploadedFileId}/copy`, {
      method: 'POST',
      headers: { ...headersA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetFolderId: projectsFolder.id }),
    });
    assert.equal(copyRes.status, 201);
    const { file: copiedFile } = (await copyRes.json()) as { file: { id: string; name: string } };
    assert.ok(copiedFile.name.includes('(Copy)'));

    const renameRes = await fetch(`${baseUrl}/api/v1/files/${copiedFile.id}`, {
      method: 'PATCH',
      headers: { ...headersA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'final-spec.txt', isStarred: true }),
    });
    assert.equal(renameRes.status, 200);

    // 6. Strict cross-tenant isolation: User B cannot view, download, or delete User A's files
    const outsiderHeaders = {
      Authorization: `Bearer ${regB.accessToken}`,
      'X-Tenant-Id': regA.defaultTenantId,
    };
    const crossList = await fetch(`${baseUrl}/api/v1/files`, { headers: outsiderHeaders });
    assert.equal(crossList.status, 403);

    const crossDl = await fetch(`${baseUrl}/api/v1/downloads/${uploadedFileId}`, {
      headers: outsiderHeaders,
    });
    assert.equal(crossDl.status, 403);

    // 7. Transfer jobs queue & storage reconciliation
    const jobsRes = await fetch(`${baseUrl}/api/v1/uploads/jobs`, { headers: headersA });
    assert.equal(jobsRes.status, 200);
    const jobsJson = (await jobsRes.json()) as {
      uploads: { status: string }[];
      downloads: { status: string }[];
    };
    assert.ok(jobsJson.uploads.length >= 3);
    assert.ok(jobsJson.downloads.length >= 2);

    const reconRes = await fetch(`${baseUrl}/api/v1/uploads/reconcile`, {
      method: 'POST',
      headers: headersA,
    });
    assert.equal(reconRes.status, 200);
    const reconJson = (await reconRes.json()) as { reconciliation: { activeFiles: number } };
    assert.equal(reconJson.reconciliation.activeFiles, 4);

    // 8. Bulk trash -> restore -> permanent delete
    const bulkTrashRes = await fetch(`${baseUrl}/api/v1/files/bulk`, {
      method: 'POST',
      headers: { ...headersA, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'delete',
        fileIds: [uploadedFileId, dupFileId, copiedFile.id, htmlFileId],
      }),
    });
    assert.equal(bulkTrashRes.status, 200);

    const restoreRes = await fetch(`${baseUrl}/api/v1/files/${uploadedFileId}/restore`, {
      method: 'POST',
      headers: headersA,
    });
    assert.equal(restoreRes.status, 200);

    const bulkPurgeRes = await fetch(`${baseUrl}/api/v1/files/bulk`, {
      method: 'POST',
      headers: { ...headersA, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'permanent_delete',
        fileIds: [uploadedFileId, dupFileId, copiedFile.id, htmlFileId],
        folderIds: [projectsFolder.id],
      }),
    });
    assert.equal(bulkPurgeRes.status, 200);

    // 9. Cloud Run-safe multi-chunk upload -> download integrity check
    const partA = Buffer.from('CHUNK-PART-0-AUDIO-HEADER-');
    const partB = Buffer.from('CHUNK-PART-1-AUDIO-PAYLOAD-END');
    const combined = Buffer.concat([partA, partB]);

    const chunkInitRes = await fetch(`${baseUrl}/api/v1/uploads/chunked/init`, {
      method: 'POST',
      headers: { ...headersA, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'coke-studio-bangla-mix.mp3',
        mimeType: 'audio/mpeg',
        totalSize: combined.length,
        totalChunks: 2,
      }),
    });
    assert.equal(chunkInitRes.status, 201);
    const chunkInitJson = (await chunkInitRes.json()) as { uploadId: string; jobId: string };

    const putChunk0 = await fetch(
      `${baseUrl}/api/v1/uploads/chunked/${chunkInitJson.uploadId}/chunk?index=0&total=2`,
      {
        method: 'POST',
        headers: { ...headersA, 'Content-Type': 'application/octet-stream' },
        body: partA,
      },
    );
    assert.equal(putChunk0.status, 200);

    const putChunk1 = await fetch(
      `${baseUrl}/api/v1/uploads/chunked/${chunkInitJson.uploadId}/chunk?index=1&total=2`,
      {
        method: 'POST',
        headers: { ...headersA, 'Content-Type': 'application/octet-stream' },
        body: partB,
      },
    );
    assert.equal(putChunk1.status, 200);

    const chunkCompleteRes = await fetch(
      `${baseUrl}/api/v1/uploads/chunked/${chunkInitJson.uploadId}/complete`,
      {
        method: 'POST',
        headers: { ...headersA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ totalChunks: 2, jobId: chunkInitJson.jobId }),
      },
    );
    assert.equal(chunkCompleteRes.status, 201);
    const chunkCompleteJson = (await chunkCompleteRes.json()) as {
      uploaded: { id: string; sizeBytes: number }[];
    };
    assert.equal(chunkCompleteJson.uploaded.length, 1);
    assert.equal(chunkCompleteJson.uploaded[0].sizeBytes, combined.length);

    const chunkDlRes = await fetch(
      `${baseUrl}/api/v1/downloads/${chunkCompleteJson.uploaded[0].id}?inline=1`,
      { headers: headersA },
    );
    assert.equal(chunkDlRes.status, 200);
    const downloadedBuf = Buffer.from(await chunkDlRes.arrayBuffer());
    assert.equal(downloadedBuf.toString('utf8'), combined.toString('utf8'));
  } finally {
    for (const userId of createdUserIds) {
      await db.delete(tenants).where(eq(tenants.ownerUserId, userId));
      await db.delete(users).where(eq(users.id, userId));
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  }
});
