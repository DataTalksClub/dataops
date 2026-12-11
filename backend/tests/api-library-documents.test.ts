import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';

import { getClient } from '../src/db/client';
import { startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTables } from '../scripts/local-dynamodb';

const TEST_UPLOAD_DIR = path.join(__dirname, '..', 'test-uploads-library-' + process.pid);

function buildMultipart(fields: Record<string, string>, file?: { fieldName: string; filename: string; content: Buffer; contentType: string }): { body: string; contentType: string } {
  const boundary = '----LibraryBoundary' + Date.now();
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

  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe('API - Document library', () => {
  let handler: typeof import('../src/handler').handler;

  before(async () => {
    process.env.UPLOAD_DIR = TEST_UPLOAD_DIR;
    const localPort = await startLocal();
    await createTables(await getClient(localPort));
    process.env.IS_LOCAL = 'true';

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

  it('POST /api/files with taskId=library files a document without a Task', async () => {
    const fileContent = Buffer.from('library charter v1');
    const { body, contentType } = buildMultipart(
      { taskId: 'library', dossier: 'Company', docType: 'policy' },
      { fieldName: 'file', filename: 'charter.pdf', content: fileContent, contentType: 'application/pdf' }
    );

    const res = await handler({
      httpMethod: 'POST',
      path: '/api/files',
      headers: { 'content-type': contentType },
      body,
    }, {});

    assert.strictEqual(res.statusCode, 201, res.body);
    const parsed = JSON.parse(res.body);
    assert.strictEqual(parsed.file.taskId, 'library');
    assert.strictEqual(parsed.file.cardId, undefined);
    assert.strictEqual(parsed.file.filename, 'charter.pdf');
    assert.strictEqual(parsed.file.dossier, 'Company');
    assert.strictEqual(parsed.file.docType, 'policy');
    assert.ok(parsed.file.storagePath.startsWith('tasks/library/'), parsed.file.storagePath);
  });

  it('POST /api/files rejects an unknown docType and an unknown task', async () => {
    const badType = buildMultipart(
      { taskId: 'library', docType: 'spaceship' },
      { fieldName: 'file', filename: 'x.pdf', content: Buffer.from('x'), contentType: 'application/pdf' }
    );
    const badTypeRes = await handler({
      httpMethod: 'POST',
      path: '/api/files',
      headers: { 'content-type': badType.contentType },
      body: badType.body,
    }, {});
    assert.strictEqual(badTypeRes.statusCode, 400, badTypeRes.body);

    const badTask = buildMultipart(
      { taskId: 'no-such-task' },
      { fieldName: 'file', filename: 'y.pdf', content: Buffer.from('y'), contentType: 'application/pdf' }
    );
    const badTaskRes = await handler({
      httpMethod: 'POST',
      path: '/api/files',
      headers: { 'content-type': badTask.contentType },
      body: badTask.body,
    }, {});
    assert.strictEqual(badTaskRes.statusCode, 404, badTaskRes.body);
  });

  it('GET /api/files?taskId=library lists, downloads and deletes library files', async () => {
    const fileContent = Buffer.from('finance report bytes');
    const { body, contentType } = buildMultipart(
      { taskId: 'library', dossier: 'Finance', docType: 'report' },
      { fieldName: 'file', filename: 'report-2026.pdf', content: fileContent, contentType: 'application/pdf' }
    );
    const uploadRes = await handler({
      httpMethod: 'POST',
      path: '/api/files',
      headers: { 'content-type': contentType },
      body,
    }, {});
    assert.strictEqual(uploadRes.statusCode, 201, uploadRes.body);
    const uploaded = JSON.parse(uploadRes.body);

    const listRes = await handler({
      httpMethod: 'GET',
      path: '/api/files',
      queryStringParameters: { taskId: 'library' },
    }, {});
    assert.strictEqual(listRes.statusCode, 200, listRes.body);
    const listed = JSON.parse(listRes.body);
    const ids = listed.files.items.map((item: { id: string }) => item.id);
    assert.ok(ids.includes(uploaded.file.id), JSON.stringify(ids));

    const downloadRes = await handler({
      httpMethod: 'GET',
      path: `/api/files/${uploaded.file.id}/download`,
    }, {});
    assert.strictEqual(downloadRes.statusCode, 200, downloadRes.body);
    const link = JSON.parse(downloadRes.body);
    assert.ok(link.downloadUrl.includes(`/api/files/${uploaded.file.id}/content?`), link.downloadUrl);
    const [contentPath, contentQuery] = link.downloadUrl.split('?');
    const contentRes = await handler({
      httpMethod: 'GET',
      path: contentPath,
      queryStringParameters: Object.fromEntries(new URLSearchParams(contentQuery)),
    }, {});
    assert.strictEqual(contentRes.statusCode, 200, contentRes.body);
    assert.deepStrictEqual(Buffer.from(contentRes.body, 'base64'), fileContent);

    const deleteRes = await handler({
      httpMethod: 'DELETE',
      path: `/api/files/${uploaded.file.id}`,
    }, {});
    assert.strictEqual(deleteRes.statusCode, 204, deleteRes.body);

    const goneRes = await handler({
      httpMethod: 'GET',
      path: `/api/files/${uploaded.file.id}`,
    }, {});
    assert.strictEqual(goneRes.statusCode, 404, goneRes.body);
  });
});
