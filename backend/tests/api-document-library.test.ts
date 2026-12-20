import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { PDFDocument } from 'pdf-lib';

import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import type { LambdaResponse } from '../src/types';
import { setContractEmailDepsForTests } from '../src/sponsorContracts/emailDelivery';
import { createUploadedEsign } from './helpers/esign-fixture';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

const TEST_UPLOAD_DIR = path.join(__dirname, '..', 'test-uploads-doclib-' + process.pid);
const TEST_SIGNER = 'dev@example.test';

function buildMultipart(fields: Record<string, string>, file?: { fieldName: string; filename: string; content: Buffer; contentType: string }): { body: string; contentType: string } {
  const boundary = '----DocLibBoundary' + Date.now();
  let body = '';
  for (const [key, value] of Object.entries(fields)) {
    body += `--${boundary}\r\n`;
    body += `Content-Disposition: form-data; name="${key}"\r\n\r\n`;
    body += `${value}\r\n`;
  }
  if (file) {
    body += `--${boundary}\r\n`;
    body += `Content-Disposition: form-data; name="${file.fieldName}"; filename="${file.filename}"\r\n`;
    body += `Content-Type: ${file.contentType}\r\n\r\n`;
    body += file.content.toString('binary');
    body += '\r\n';
  }
  body += `--${boundary}--\r\n`;
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

async function samplePdf(text: string): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText(text);
  return Buffer.from(await pdf.save());
}

describe('API - Document library', () => {
  let handler: typeof import('../src/handler').handler;
  let client: DynamoDBDocumentClient;
  const sentMail: any[] = [];

  const invoke = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const url = new URL(path, 'http://doclib.test');
    return handler({
      httpMethod: method,
      path: url.pathname,
      headers: headers || {},
      queryStringParameters: Object.fromEntries(url.searchParams),
      body: body === undefined ? null : JSON.stringify(body),
    }, {});
  };
  const data = (response: LambdaResponse) => JSON.parse(response.body);

  before(async () => {
    process.env.UPLOAD_DIR = TEST_UPLOAD_DIR;
    const localPort = await startLocal();
    client = await getClient(localPort);
    await createTables(client);
    process.env.IS_LOCAL = 'true';
    process.env.DAPIER_API_TOKEN = 'test-token';
    setContractEmailDepsForTests({ fetchImpl: (async (url: any, init: any) => {
      if (String(url).includes('/api/agent/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      sentMail.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'gmail-' + sentMail.length }), { status: 200 });
    }) as any });

    const mod = await import('../src/handler');
    handler = mod.handler;
    const warmUp = await handler({ httpMethod: 'GET', path: '/api/health' }, {});
    assert.strictEqual(warmUp.statusCode, 200);
  });

  after(async () => {
    if (fs.existsSync(TEST_UPLOAD_DIR)) {
      fs.rmSync(TEST_UPLOAD_DIR, { recursive: true, force: true });
    }
    await stopLocal();
    delete process.env.IS_LOCAL;
    delete process.env.UPLOAD_DIR;
  });

  it('uploads a document and deduplicates the same bytes without a second object', async () => {
    const pdf = await samplePdf('AZAV dossier - tax certificate copy');
    const { body, contentType } = buildMultipart(
      { title: 'Tax certificate', dossier: 'azav', docType: 'certificate', tags: JSON.stringify(['tax', 'azav']) },
      { fieldName: 'file', filename: 'tax-certificate.pdf', content: pdf, contentType: 'application/pdf' },
    );
    const first = await handler({
      httpMethod: 'POST', path: '/api/document-library', headers: { 'content-type': contentType }, body, isBase64Encoded: false,
    }, {});
    assert.equal(first.statusCode, 201, first.body);
    const created = data(first);
    assert.equal(created.reused, false);
    assert.equal(created.document.title, 'Tax certificate');
    assert.equal(created.document.dossier, 'azav');
    assert.equal(created.document.docType, 'certificate');
    assert.equal(created.document.lifecycle, 'long-lived');
    assert.ok(created.document.storagePath.startsWith('library/'));

    const second = await handler({
      httpMethod: 'POST', path: '/api/document-library', headers: { 'content-type': contentType }, body, isBase64Encoded: false,
    }, {});
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(data(second).reused, true);
    assert.equal(data(second).document.id, created.document.id);

    const list = data(await invoke('GET', '/api/document-library'));
    assert.equal(list.documents.items.length, 1);
  });

  it('lists, searches and filters; archives and restores reversibly', async () => {
    const pdf = await samplePdf('second document');
    const { body, contentType } = buildMultipart(
      { title: 'Operating policy', dossier: 'operations', docType: 'policy', lifecycle: 'task-only' },
      { fieldName: 'file', filename: 'policy.pdf', content: pdf, contentType: 'application/pdf' },
    );
    const uploaded = data(await handler({
      httpMethod: 'POST', path: '/api/document-library', headers: { 'content-type': contentType }, body, isBase64Encoded: false,
    }, {}));
    assert.equal(uploaded.document.dossier, 'operations');
    assert.equal(uploaded.document.lifecycle, 'task-only');

    const byDossier = data(await invoke('GET', '/api/document-library?dossier=azav'));
    assert.equal(byDossier.documents.items.length, 1);
    assert.equal(byDossier.documents.items[0].title, 'Tax certificate');

    const byQuery = data(await invoke('GET', '/api/document-library?q=policy'));
    assert.equal(byQuery.documents.items.length, 1);

    const byType = data(await invoke('GET', '/api/document-library?docType=certificate'));
    assert.equal(byType.documents.items.length, 1);

    const taskOnly = data(await invoke('GET', '/api/document-library?dossier=operations&lifecycle=task-only'));
    assert.deepEqual(taskOnly.documents.items.map((item: any) => item.id), [uploaded.document.id]);
    const noMatches = data(await invoke('GET', '/api/document-library?dossier=operations&lifecycle=long-lived'));
    assert.deepEqual(noMatches.documents.items, []);

    const archived = data(await invoke('POST', `/api/document-library/${uploaded.document.id}/archive`, { reason: 'superseded' }));
    assert.ok(archived.document.archivedAt);
    assert.equal(archived.document.lifecycle, 'task-only');
    const active = data(await invoke('GET', '/api/document-library'));
    assert.ok(active.documents.items.every((item: any) => !item.archivedAt));
    const onlyArchived = data(await invoke('GET', '/api/document-library?archived=archived'));
    assert.ok(onlyArchived.documents.items.some((item: any) => item.id === uploaded.document.id));

    const restored = data(await invoke('POST', `/api/document-library/${uploaded.document.id}/restore`));
    assert.equal(restored.document.archivedAt, undefined);
    const verify = data(await invoke('GET', `/api/document-library/${uploaded.document.id}/verify`));
    assert.equal(verify.intact, true);
    assert.equal(verify.expected, uploaded.document.sha256);
  });

  it('edits metadata without touching the stored bytes', async () => {
    const list = data(await invoke('GET', '/api/document-library?q=policy'));
    const id = list.documents.items[0].id;
    const before = data(await invoke('GET', `/api/document-library/${id}`));
    const updated = data(await invoke('PATCH', `/api/document-library/${id}`, { title: 'Operating policy v2', dossier: 'azav', docType: 'report', lifecycle: 'long-lived' }));
    assert.equal(updated.document.title, 'Operating policy v2');
    assert.equal(updated.document.dossier, 'azav');
    assert.equal(updated.document.docType, 'report');
    assert.equal(updated.document.lifecycle, 'long-lived');
    const matching = data(await invoke('GET', '/api/document-library?dossier=azav&docType=report&lifecycle=long-lived'));
    assert.deepEqual(matching.documents.items.map((item: any) => item.id), [id]);
    assert.equal(updated.document.sha256, before.document.sha256);
    assert.equal(updated.document.storagePath, before.document.storagePath);
  });

  it('downloads through a signed link and verifies integrity', async () => {
    const list = data(await invoke('GET', '/api/document-library?q=certificate'));
    const id = list.documents.items[0].id;
    const download = data(await invoke('GET', `/api/document-library/${id}/download`));
    assert.ok(download.downloadUrl.includes(`/api/document-library/${id}/content?`));
    assert.equal(typeof download.expiresIn, 'number');
    // The signed local-dev link carries its own HMAC proof.
    const served = await invoke('GET', download.downloadUrl);
    assert.equal(served.statusCode, 200);
    assert.ok((served as LambdaResponse).isBase64Encoded);
    const preview = data(await invoke('GET', `/api/document-library/${id}/preview`));
    assert.ok(preview.previewUrl.includes(`/api/document-library/${id}/content?`));
    assert.ok(preview.previewUrl.includes('preview=1'));
  });

  it('files an existing task attachment without breaking the original', async () => {
    const task = data(await invoke('POST', '/api/tasks', { description: 'AZAV evidence task', date: '2026-12-01' }));
    const pdf = await samplePdf('task evidence bytes');
    const { body, contentType } = buildMultipart(
      { taskId: task.id },
      { fieldName: 'file', filename: 'evidence.pdf', content: pdf, contentType: 'application/pdf' },
    );
    const uploaded = data(await handler({
      httpMethod: 'POST', path: '/api/files', headers: { 'content-type': contentType }, body, isBase64Encoded: false,
    }, {}));
    const fileId = uploaded.file.id;

    const filed = await invoke('POST', '/api/document-library/file-from-task', {
      taskId: task.id, fileId, title: 'AZAV evidence', dossier: 'azav', docType: 'evidence',
    });
    assert.equal(filed.statusCode, 201, filed.body);
    const filedBody = data(filed);
    assert.equal(filedBody.document.sourceTaskId, task.id);
    assert.equal(filedBody.document.sourceFileId, fileId);
    assert.equal(filedBody.document.lifecycle, 'task-only');
    assert.ok(filedBody.document.storagePath.startsWith('library/'));
    // One record read by id names the Task it was filed from.
    const read = data(await invoke('GET', `/api/document-library/${filedBody.document.id}`));
    assert.deepEqual(read.source, { kind: 'task', id: task.id, name: task.description });

    // The original task file still serves.
    const original = data(await invoke('GET', `/api/files/${fileId}`));
    assert.equal(original.file.id, fileId);

    // Filing the same bytes again reuses the library record.
    const again = data(await invoke('POST', '/api/document-library/file-from-task', { taskId: task.id, fileId, lifecycle: 'long-lived' }));
    assert.equal(again.reused, true);
    assert.equal(again.document.id, filedBody.document.id);
    assert.equal(again.document.lifecycle, 'task-only');
  });

  it('files a signed contract once and keeps the audit trail on the contract', async () => {
    const pdf = await samplePdf('Honorarvertrag - signed by Alexey');
    const created = data(await createUploadedEsign(client, {
      filename: 'honorarvertrag.pdf', pdfBase64: pdf.toString('base64'),
      title: 'Test Honorarvertrag', signers: [{ email: TEST_SIGNER, name: 'Test Signer' }], send: true,
    }));
    const token = new URL(created.link).searchParams.get('token');
    process.env.SKIP_AUTH = 'false';
    try {
      const signed = await invoke('POST', `/api/contracts/${created.id}/sign`, { token, typedName: 'Test Signer', consent: true });
      assert.equal(signed.statusCode, 200, signed.body);
    } finally {
      process.env.SKIP_AUTH = 'true';
    }

    const filed = await invoke('POST', '/api/document-library/file-from-contract', { contractId: created.id });
    assert.equal(filed.statusCode, 201, filed.body);
    const filedBody = data(filed);
    assert.equal(filedBody.document.sourceContractId, created.id);
    assert.equal(filedBody.document.docType, 'contract');
    assert.equal(filedBody.document.lifecycle, 'long-lived');
    assert.equal(filedBody.document.dossier, 'signing');
    assert.ok(filedBody.auditUrl.endsWith(`/api/contracts/${created.id}/audit`));
    assert.ok(filedBody.pdfUrl.endsWith(`/api/contracts/${created.id}/pdf`));

    // A retry files nothing twice.
    const retry = await invoke('POST', '/api/document-library/file-from-contract', { contractId: created.id });
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(data(retry).document.id, filedBody.document.id);
    const all = data(await invoke('GET', '/api/document-library?archived=all'));
    assert.equal(all.documents.items.filter((item: any) => item.sourceContractId === created.id).length, 1);

    // The signing audit evidence still reads from the contract.
    const audit = data(await invoke('GET', `/api/contracts/${created.id}/audit`));
    assert.ok(audit.items.some((event: any) => event.action === 'completed'));
    const verify = data(await invoke('GET', `/api/document-library/${filedBody.document.id}/verify`));
    assert.equal(verify.intact, true);
  });

  it('rejects invalid input without storing anything', async () => {
    assert.equal((await invoke('GET', '/api/document-library/no-such-id')).statusCode, 404);
    assert.equal((await invoke('GET', '/api/document-library?lifecycle=forever')).statusCode, 400);
    assert.equal((await invoke('PATCH', '/api/document-library/no-such-id', { lifecycle: null })).statusCode, 400);
    const missing = await invoke('POST', '/api/document-library/file-from-task', { taskId: 'nope', fileId: 'nope' });
    assert.equal(missing.statusCode, 404);
    const unsigned = data(await createUploadedEsign(client, {
      filename: 'unsigned.pdf', pdfBase64: (await samplePdf('unsigned')).toString('base64'),
      signers: [{ email: TEST_SIGNER }], send: true,
    }));
    const premature = await invoke('POST', '/api/document-library/file-from-contract', { contractId: unsigned.id });
    assert.equal(premature.statusCode, 409);
    const badType = buildMultipart({ docType: 'tax-return' },
      { fieldName: 'file', filename: 'x.pdf', content: Buffer.from('%PDF-fake'), contentType: 'application/pdf' });
    const rejected = await handler({
      httpMethod: 'POST', path: '/api/document-library', headers: { 'content-type': badType.contentType }, body: badType.body, isBase64Encoded: false,
    }, {});
    assert.equal(rejected.statusCode, 400);
  });
});
