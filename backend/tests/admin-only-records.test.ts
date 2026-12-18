/**
 * Admin-only records behind open routes, with authentication ENABLED.
 *
 * `/api/artifacts` and `/api/files` are open to every account because Tasks
 * and Cards keep their proofs and materials there. The same tables also hold
 * bookkeeping documents (invoices and statements imported from email) and the
 * document library. This file drives the real bearer middleware with a real
 * admin, a real operator and an operator API token, and checks that the closed
 * records cannot be listed, read, downloaded or changed by a non-admin through
 * any id or filter, while ordinary Task files and artifacts stay open.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { handler } from '../src/handler';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { humanBearer } from './helpers/human-bearer';
import { createUserWithId } from '../src/db/users';
import { createApiToken } from '../src/db/apiTokens';
import { createArtifactIfAbsent } from '../src/db/artifacts';
import { createIntakeItemIfAbsent } from '../src/db/intake';
import { createLibraryDocument } from '../src/db/documentLibrary';
import { setArtifactDownloadSignerForTests } from '../src/routes/artifacts';
import { adminOnlyAreaForFile } from '../src/identity/adminOnlyAreas';
import type { LambdaResponse } from '../src/types';

const ADMIN_ID = 'records-admin';
const OPERATOR_ID = 'records-operator';
const BUCKET = 'email-documents-records-test';
const UPLOAD_DIR = path.join(__dirname, '..', `test-uploads-admin-only-records-${process.pid}`);

const INVOICE_INTAKE = 'email-records-invoice';
const TODO_INTAKE = 'email-records-todo';

/** Bookkeeping documents: every one of these must stay closed to an operator. */
const CLOSED_ARTIFACTS = {
  renderedInvoice: 'email-document-records-rendered',
  invoiceAttachment: 'email-document-records-attachment',
  replacement: 'records-invoice-replacement',
  orphan: 'email-document-records-orphan',
  mislabelled: 'email-document-records-mislabelled',
};
const TODO_ARTIFACT = 'email-document-records-todo';

interface Call {
  method: string;
  path: string;
  body?: unknown;
  rawBody?: string;
  contentType?: string;
}

function parsed(response: LambdaResponse): Record<string, any> {
  try {
    return JSON.parse(response.body) || {};
  } catch {
    return {};
  }
}

function multipart(fields: Record<string, string>, filename: string, content: string): { rawBody: string; contentType: string } {
  const boundary = `----RecordsBoundary${Date.now()}${Math.random().toString(16).slice(2)}`;
  let body = '';
  for (const [key, value] of Object.entries(fields)) {
    body += `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`;
  }
  body += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n`;
  body += `--${boundary}--\r\n`;
  return { rawBody: body, contentType: `multipart/form-data; boundary=${boundary}` };
}

describe('admin-only records behind /api/artifacts and /api/files', () => {
  let client: DynamoDBDocumentClient;
  let adminToken: string;
  let operatorToken: string;
  let operatorApiToken: string;
  let taskId: string;
  let taskArtifactId: string;
  let taskFileId: string;
  let libraryDocumentId: string;
  let legacyLibraryFileId: string;
  const prior = {
    SKIP_AUTH: process.env.SKIP_AUTH,
    EMAIL_DOCUMENTS_BUCKET: process.env.EMAIL_DOCUMENTS_BUCKET,
    UPLOAD_DIR: process.env.UPLOAD_DIR,
    IS_LOCAL: process.env.IS_LOCAL,
  };

  function invoke(call: Call, headers: Record<string, string>): Promise<LambdaResponse> {
    const [reqPath, queryString] = call.path.split('?');
    return handler({
      httpMethod: call.method,
      path: reqPath,
      queryStringParameters: queryString ? Object.fromEntries(new URLSearchParams(queryString).entries()) : null,
      headers: { ...headers, ...(call.contentType ? { 'content-type': call.contentType } : {}) },
      body: call.rawBody ?? (call.body === undefined ? null : JSON.stringify(call.body)),
    }, {});
  }

  const asAdmin = (call: Call) => invoke(call, { Authorization: `Bearer ${adminToken}` });
  const asOperator = (call: Call) => invoke(call, { Authorization: `Bearer ${operatorToken}` });
  const asOperatorApiToken = (call: Call) => invoke(call, { Authorization: `Bearer ${operatorApiToken}` });
  const operatorClients: Array<[string, (call: Call) => Promise<LambdaResponse>]> = [
    ['operator session', asOperator],
    ['operator API token', asOperatorApiToken],
  ];

  function assertRefused(response: LambdaResponse, area: string, what: string): void {
    assert.strictEqual(response.statusCode, 403, `${what} -> ${response.statusCode} ${response.body.slice(0, 200)}`);
    const body = parsed(response);
    assert.deepStrictEqual(Object.keys(body), ['error', 'code', 'area'], what);
    assert.strictEqual(body.code, 'admin_only_area', what);
    assert.strictEqual(body.area, area, what);
  }

  async function emailDocument(id: string, intakeId: string, overrides: Record<string, unknown> = {}): Promise<void> {
    await createArtifactIfAbsent(client, {
      id,
      type: 'other',
      title: `${id}.pdf`,
      filename: `${id}.pdf`,
      status: 'needs-review',
      storageProvider: 's3',
      storageUri: `s3://${BUCKET}/artifacts/${intakeId}/${id}/0-${id}.pdf`,
      contentType: 'application/pdf',
      checksum: `sha256:${'a'.repeat(64)}`,
      sizeBytes: 10,
      visibility: 'sensitive',
      dataClass: 'sensitive',
      sourceType: 'system',
      tags: ['email-document', 'attachment'],
      metadata: { intakeItemId: intakeId, documentKind: 'attachment', manifestIndex: 0, importState: 'complete' },
      ...overrides,
    });
  }

  before(async () => {
    process.env.SKIP_AUTH = 'false';
    process.env.EMAIL_DOCUMENTS_BUCKET = BUCKET;
    process.env.UPLOAD_DIR = UPLOAD_DIR;
    process.env.IS_LOCAL = 'true';
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, ADMIN_ID, { name: 'Records admin', email: 'records-admin@example.test', role: 'admin' });
    await createUserWithId(client, OPERATOR_ID, { name: 'Records operator', email: 'records-operator@example.test', role: 'operator' });
    adminToken = await humanBearer(client, ADMIN_ID);
    operatorToken = await humanBearer(client, OPERATOR_ID);
    operatorApiToken = (await createApiToken(client, {
      userId: OPERATOR_ID, issuedBy: ADMIN_ID, label: 'records-test', scopes: ['cards:write'],
    })).token;
    setArtifactDownloadSignerForTests(async () => 'https://signed.example.test/private');

    for (const [id, route] of [[INVOICE_INTAKE, 'invoice'], [TODO_INTAKE, 'todo']]) {
      await createIntakeItemIfAbsent(client, {
        id, source: 'email', sourceMessageId: `${route}#<${id}@example.test>`, title: 'Email', summary: 'Email',
        receivedChannels: [`email:${route}`], dataClass: 'sensitive', tags: ['email-document'], metadata: { recipientRoute: route },
      });
    }
    await emailDocument(CLOSED_ARTIFACTS.renderedInvoice, INVOICE_INTAKE, { type: 'invoice', tags: ['email-document', 'rendered-email-pdf'] });
    await emailDocument(CLOSED_ARTIFACTS.invoiceAttachment, INVOICE_INTAKE);
    await emailDocument(CLOSED_ARTIFACTS.replacement, 'invoices', {
      type: 'invoice',
      storageUri: `s3://${BUCKET}/artifacts/invoices/invoice-1/${CLOSED_ARTIFACTS.replacement}/replacement.pdf`,
      tags: ['invoice-document'],
      metadata: { importState: 'complete', documentKind: 'invoice-replacement', invoiceId: 'invoice-1' },
    });
    await emailDocument(CLOSED_ARTIFACTS.orphan, 'email-records-missing');
    // Stored under the invoice email, labelled as if it came from the open route.
    await emailDocument(CLOSED_ARTIFACTS.mislabelled, INVOICE_INTAKE, {
      metadata: { intakeItemId: TODO_INTAKE, documentKind: 'attachment', importState: 'complete' },
    });
    await emailDocument(TODO_ARTIFACT, TODO_INTAKE, { type: 'invoice', tags: ['email-document', 'rendered-email-pdf'] });

    const task = await asOperator({ method: 'POST', path: '/api/tasks', body: { description: 'Records task', date: '2026-06-28' } });
    assert.strictEqual(task.statusCode, 201, task.body);
    taskId = parsed(task).id;

    const artifact = await asOperator({
      method: 'POST',
      path: '/api/artifacts',
      body: {
        type: 'invoice', title: 'Venue invoice', storageUri: 'https://example.com/venue-invoice', storageProvider: 'external-url',
        dataClass: 'internal', sourceType: 'manual-link', taskId,
      },
    });
    assert.strictEqual(artifact.statusCode, 201, artifact.body);
    taskArtifactId = parsed(artifact).artifact.id;

    const upload = await asOperator({ method: 'POST', path: '/api/files', ...multipart({ taskId, category: 'invoice' }, 'proof.txt', 'task proof') });
    assert.strictEqual(upload.statusCode, 201, upload.body);
    taskFileId = parsed(upload).file.id;

    const legacy = await asAdmin({ method: 'POST', path: '/api/files', ...multipart({ taskId: 'library', category: 'invoice', tags: '["shared"]' }, 'lease.txt', 'lease text') });
    assert.strictEqual(legacy.statusCode, 201, legacy.body);
    legacyLibraryFileId = parsed(legacy).file.id;

    const filed = await createLibraryDocument(client, {
      title: 'Signed agreement', dossier: 'Sponsors', docType: 'contract', lifecycle: 'active', tags: ['shared'],
      filename: 'agreement.pdf', contentType: 'application/pdf', sizeBytes: 10, sha256: 'b'.repeat(64),
      storageProvider: 's3', storagePath: 'library/agreement.pdf', storageUri: 's3://library-test/library/agreement.pdf',
      createdBy: ADMIN_ID, sourceContractId: 'contract-1',
    });
    libraryDocumentId = String(filed.id);
  });

  after(async () => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await stopLocal();
    fs.rmSync(UPLOAD_DIR, { recursive: true, force: true });
  });

  const closedArtifactIds = () => Object.values(CLOSED_ARTIFACTS);
  const closedFileIds = () => [libraryDocumentId, legacyLibraryFileId];

  describe('bookkeeping documents in /api/artifacts', () => {
    for (const [label, call] of operatorClients) {
      it(`leaves them out of every listing for an ${label}`, async () => {
        for (const query of ['', '?type=invoice', '?type=other', '?status=needs-review', '?type=invoice&status=needs-review']) {
          const response = await call({ method: 'GET', path: `/api/artifacts${query}` });
          assert.strictEqual(response.statusCode, 200, response.body);
          const ids: string[] = parsed(response).artifacts.map((artifact: { id: string }) => artifact.id);
          for (const id of closedArtifactIds()) assert.ok(!ids.includes(id), `${query || 'unfiltered'} lists ${id}`);
          for (const id of closedArtifactIds()) assert.ok(!response.body.includes(id), `${query || 'unfiltered'} mentions ${id}`);
        }
      });

      it(`refuses an ${label} the record by id`, async () => {
        for (const id of closedArtifactIds()) {
          assertRefused(await call({ method: 'GET', path: `/api/artifacts/${id}` }), 'bookkeeping', `GET ${id}`);
          assertRefused(await call({ method: 'GET', path: `/api/artifacts/${id}/` }), 'bookkeeping', `GET ${id}/`);
        }
      });

      it(`refuses an ${label} every change to the record`, async () => {
        for (const id of closedArtifactIds()) {
          assertRefused(await call({ method: 'PUT', path: `/api/artifacts/${id}`, body: { title: 'Renamed' } }), 'bookkeeping', `PUT ${id}`);
          assertRefused(await call({ method: 'PUT', path: `/api/artifacts/${id}/attach`, body: { taskId } }), 'bookkeeping', `attach ${id}`);
          assertRefused(await call({ method: 'POST', path: `/api/artifacts/${id}/attach`, body: { taskId } }), 'bookkeeping', `attach ${id}`);
          assertRefused(await call({ method: 'PUT', path: `/api/artifacts/${id}/archive`, body: {} }), 'bookkeeping', `archive ${id}`);
        }
        const task = parsed(await asAdmin({ method: 'GET', path: `/api/tasks/${taskId}` }));
        assert.ok(!JSON.stringify(task).includes(CLOSED_ARTIFACTS.renderedInvoice), 'no closed artifact was attached to the task');
      });

      it(`does not let an ${label} register or repoint an artifact at a stored bookkeeping document`, async () => {
        const storageUri = `s3://${BUCKET}/artifacts/${INVOICE_INTAKE}/${CLOSED_ARTIFACTS.invoiceAttachment}/0-${CLOSED_ARTIFACTS.invoiceAttachment}.pdf`;
        const created = await call({
          method: 'POST',
          path: '/api/artifacts',
          body: {
            type: 'other', title: 'Mine', storageUri, storageProvider: 's3', checksum: `sha256:${'a'.repeat(64)}`,
            dataClass: 'sensitive', sourceType: 'manual-upload', taskId, metadata: { intakeItemId: TODO_INTAKE },
          },
        });
        assertRefused(created, 'bookkeeping', 'POST artifact into the email documents bucket');
        const repointed = await call({
          method: 'PUT',
          path: `/api/artifacts/${taskArtifactId}`,
          body: { storageUri, storageProvider: 's3', checksum: `sha256:${'a'.repeat(64)}`, dataClass: 'sensitive' },
        });
        assertRefused(repointed, 'bookkeeping', 'PUT artifact into the email documents bucket');
      });
    }

    it('refuses an operator session the private download', async () => {
      for (const id of closedArtifactIds()) {
        assertRefused(await asOperator({ method: 'GET', path: `/api/artifacts/${id}/download` }), 'bookkeeping', `download ${id}`);
      }
    });

    it('gives an operator API token no download link either', async () => {
      for (const id of [...closedArtifactIds(), TODO_ARTIFACT]) {
        const response = await asOperatorApiToken({ method: 'GET', path: `/api/artifacts/${id}/download` });
        assert.strictEqual(response.statusCode, 403, response.body);
        assert.ok(!response.body.includes('signed.example.test'));
      }
    });

    it('keeps everything for an admin', async () => {
      const listed = await asAdmin({ method: 'GET', path: '/api/artifacts' });
      const ids: string[] = parsed(listed).artifacts.map((artifact: { id: string }) => artifact.id);
      for (const id of [...closedArtifactIds(), TODO_ARTIFACT, taskArtifactId]) assert.ok(ids.includes(id), `admin listing misses ${id}`);
      const invoices = parsed(await asAdmin({ method: 'GET', path: '/api/artifacts?type=invoice' })).artifacts.map((artifact: { id: string }) => artifact.id);
      assert.ok(invoices.includes(CLOSED_ARTIFACTS.renderedInvoice));
      for (const id of closedArtifactIds()) {
        const read = await asAdmin({ method: 'GET', path: `/api/artifacts/${id}` });
        assert.strictEqual(read.statusCode, 200, read.body);
        const download = await asAdmin({ method: 'GET', path: `/api/artifacts/${id}/download` });
        assert.deepStrictEqual(parsed(download), { downloadUrl: 'https://signed.example.test/private', expiresIn: 300 });
      }
    });

    it('keeps ordinary Task artifacts and email documents from an open route for an operator', async () => {
      const ids: string[] = parsed(await asOperator({ method: 'GET', path: '/api/artifacts' })).artifacts.map((artifact: { id: string }) => artifact.id);
      assert.ok(ids.includes(taskArtifactId));
      assert.ok(ids.includes(TODO_ARTIFACT));
      const byType: string[] = parsed(await asOperator({ method: 'GET', path: '/api/artifacts?type=invoice' })).artifacts.map((artifact: { id: string }) => artifact.id);
      assert.deepStrictEqual(byType.sort(), [taskArtifactId, TODO_ARTIFACT].sort());
      const byTask: string[] = parsed(await asOperatorApiToken({ method: 'GET', path: `/api/artifacts?taskId=${taskId}` })).artifacts.map((artifact: { id: string }) => artifact.id);
      assert.deepStrictEqual(byTask, [taskArtifactId]);

      assert.strictEqual((await asOperator({ method: 'GET', path: `/api/artifacts/${taskArtifactId}` })).statusCode, 200);
      const updated = await asOperator({ method: 'PUT', path: `/api/artifacts/${taskArtifactId}`, body: { status: 'approved' } });
      assert.strictEqual(updated.statusCode, 200, updated.body);
      const attached = await asOperator({ method: 'PUT', path: `/api/artifacts/${taskArtifactId}/attach`, body: { taskId } });
      assert.strictEqual(attached.statusCode, 200, attached.body);

      assert.strictEqual((await asOperator({ method: 'GET', path: `/api/artifacts/${TODO_ARTIFACT}` })).statusCode, 200);
      const download = await asOperator({ method: 'GET', path: `/api/artifacts/${TODO_ARTIFACT}/download` });
      assert.deepStrictEqual(parsed(download), { downloadUrl: 'https://signed.example.test/private', expiresIn: 300 });
    });

    it('answers a missing artifact the same way as before', async () => {
      const response = await asOperator({ method: 'GET', path: '/api/artifacts/no-such-artifact' });
      assert.strictEqual(response.statusCode, 404, response.body);
    });
  });

  describe('document-library files in /api/files', () => {
    for (const [label, call] of operatorClients) {
      it(`leaves them out of every listing for an ${label}`, async () => {
        for (const query of ['', '?taskId=library', '?category=invoice', '?tag=shared', '?category=invoice&tag=shared', '?limit=1']) {
          let cursor: string | undefined;
          const seen: string[] = [];
          do {
            const separator = query ? '&' : '?';
            const response = await call({ method: 'GET', path: `/api/files${query}${cursor ? `${separator}cursor=${encodeURIComponent(cursor)}` : ''}` });
            assert.strictEqual(response.statusCode, 200, response.body);
            for (const id of closedFileIds()) assert.ok(!response.body.includes(id), `${query || 'unfiltered'} mentions ${id}`);
            assert.ok(!response.body.includes('contract-1'), `${query || 'unfiltered'} mentions the source contract`);
            seen.push(...parsed(response).files.items.map((file: { id: string }) => file.id));
            cursor = parsed(response).files.nextCursor;
          } while (cursor);
          if (query === '' || query === '?category=invoice' || query === '?limit=1') assert.ok(seen.includes(taskFileId), `${query || 'unfiltered'} keeps the task file`);
          if (query === '?taskId=library') assert.deepStrictEqual(seen, []);
        }
      });

      it(`refuses an ${label} the record, its download link and its removal`, async () => {
        for (const id of closedFileIds()) {
          assertRefused(await call({ method: 'GET', path: `/api/files/${id}` }), 'documents', `GET ${id}`);
          assertRefused(await call({ method: 'GET', path: `/api/files/${id}/` }), 'documents', `GET ${id}/`);
          assertRefused(await call({ method: 'GET', path: `/api/files/${id}/download` }), 'documents', `download ${id}`);
          assertRefused(await call({ method: 'DELETE', path: `/api/files/${id}` }), 'documents', `DELETE ${id}`);
        }
      });

      it(`refuses an ${label} an upload into the library`, async () => {
        const response = await call({ method: 'POST', path: '/api/files', ...multipart({ taskId: 'library' }, 'mine.txt', 'x') });
        assertRefused(response, 'documents', 'POST /api/files taskId=library');
      });

      it(`does not let an ${label} hang an artifact on a library file`, async () => {
        for (const fileId of closedFileIds()) {
          const response = await call({
            method: 'POST',
            path: '/api/artifacts',
            body: { type: 'other', title: 'Probe', storageUri: 'https://example.com/probe', storageProvider: 'external-url', fileId },
          });
          assertRefused(response, 'documents', `POST artifact fileId=${fileId}`);
        }
      });
    }

    it('keeps everything for an admin', async () => {
      const listed = parsed(await asAdmin({ method: 'GET', path: '/api/files' })).files.items.map((file: { id: string }) => file.id);
      for (const id of [...closedFileIds(), taskFileId]) assert.ok(listed.includes(id), `admin listing misses ${id}`);
      const library = parsed(await asAdmin({ method: 'GET', path: '/api/files?taskId=library' })).files.items.map((file: { id: string }) => file.id);
      assert.deepStrictEqual(library, [legacyLibraryFileId]);
      for (const id of closedFileIds()) {
        assert.strictEqual((await asAdmin({ method: 'GET', path: `/api/files/${id}` })).statusCode, 200);
      }
      const download = await asAdmin({ method: 'GET', path: `/api/files/${legacyLibraryFileId}/download` });
      assert.strictEqual(download.statusCode, 200, download.body);
      assert.ok(parsed(download).downloadUrl);
    });

    it('keeps ordinary Task files fully open to an operator', async () => {
      const byTask = parsed(await asOperatorApiToken({ method: 'GET', path: `/api/files?taskId=${taskId}` })).files.items.map((file: { id: string }) => file.id);
      assert.deepStrictEqual(byTask, [taskFileId]);
      const metadata = await asOperator({ method: 'GET', path: `/api/files/${taskFileId}` });
      assert.strictEqual(metadata.statusCode, 200, metadata.body);
      assert.strictEqual(parsed(metadata).file.filename, 'proof.txt');
      const download = await asOperator({ method: 'GET', path: `/api/files/${taskFileId}/download` });
      assert.strictEqual(download.statusCode, 200, download.body);
      const link = new URL(parsed(download).downloadUrl, 'http://localhost');
      const content = await handler({
        httpMethod: 'GET', path: link.pathname, queryStringParameters: Object.fromEntries(link.searchParams.entries()), headers: {}, body: null,
      }, {});
      assert.strictEqual(content.statusCode, 200, content.body);
      assert.strictEqual(Buffer.from(content.body, 'base64').toString('utf8'), 'task proof');

      const second = await asOperator({ method: 'POST', path: '/api/files', ...multipart({ taskId }, 'scratch.txt', 'scratch') });
      assert.strictEqual(second.statusCode, 201, second.body);
      const removed = await asOperator({ method: 'DELETE', path: `/api/files/${parsed(second).file.id}` });
      assert.strictEqual(removed.statusCode, 204, removed.body);
    });

    it('answers a missing file the same way as before', async () => {
      const response = await asOperator({ method: 'GET', path: '/api/files/no-such-file' });
      assert.strictEqual(response.statusCode, 404, response.body);
    });
  });
});

describe('adminOnlyAreaForFile', () => {
  it('closes library records and uploads under the reserved library task id', () => {
    assert.strictEqual(adminOnlyAreaForFile({ library: true }), 'documents');
    assert.strictEqual(adminOnlyAreaForFile({ taskId: 'library' }), 'documents');
    assert.strictEqual(adminOnlyAreaForFile({ taskId: 'task-1', storagePath: 'tasks/library/abc/lease.pdf' }), 'documents');
  });

  it('leaves Task files open', () => {
    assert.strictEqual(adminOnlyAreaForFile({ taskId: 'task-1', storagePath: 'tasks/task-1/abc/proof.png' }), null);
    assert.strictEqual(adminOnlyAreaForFile({ taskId: 'library-notes', storagePath: 'tasks/library-notes/abc/proof.png' }), null);
    assert.strictEqual(adminOnlyAreaForFile({ taskId: 'task-1', library: 'yes' }), null);
  });
});
