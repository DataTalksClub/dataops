import crypto from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { getFile } from '../db/files';
import {
  LIBRARY_DOC_TYPES,
  createLibraryDocument,
  findLibraryDocumentByContract,
  findLibraryDocumentBySha,
  getLibraryDocument,
  listLibraryDocumentsPage,
  setLibraryDocumentArchived,
  updateLibraryDocument,
  type LibraryDocType,
  type LibraryDocumentPatch,
} from '../db/documentLibrary';
import { getContract } from '../db/sponsorContracts';
import { getTask } from '../db/tasks';
import { CollectionCursorError, encodeCollectionCursor } from '../db/collectionPagination';
import {
  MAX_TASK_FILE_BYTES,
  createLibraryDownloadAuthorization,
  createLibraryPreviewAuthorization,
  readFile,
  readLibraryFile,
  removeLibraryFile,
  saveLibraryFile,
  validateFilename,
  verifyLocalLibraryDownloadLink,
  contentDispositionFor,
  getMimeType,
  inlineDispositionFor,
  FileStorageError,
} from '../storage';
import { parseMultipart } from './files';
import { noStoreJson as json, parseJsonObjectEvent as parse } from '../http';
import { resolveInteractiveActor } from '../identity/actor';
import { recordRequestError } from '../requestErrorLog';
import { LIBRARY_LIFECYCLES, type LambdaEvent, type LambdaResponse, type LibraryLifecycle } from '../types';

const DEFAULT_DOSSIER = 'general';
const INVALID_LIFECYCLE = { error: `lifecycle must be one of: ${LIBRARY_LIFECYCLES.join(', ')}` };

function isPreviewableType(contentType: string): boolean {
  const type = contentType.split(';')[0].trim().toLowerCase();
  return type === 'application/pdf' || type.startsWith('image/') || type.startsWith('text/');
}

function fail(error: unknown): LambdaResponse {
  if (error instanceof CollectionCursorError) return json(400, { error: 'Invalid pagination input', code: 'invalid_pagination_input' });
  if (error instanceof FileStorageError) return json(error.statusCode, { error: error.message, code: error.code });
  recordRequestError(error);
  return json(500, { error: 'Internal server error' });
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function parseTags(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null as unknown as undefined; }
  if (!Array.isArray(parsed)) return null as unknown as undefined;
  const tags = parsed.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0)
    .map((tag) => tag.trim().slice(0, 30)).slice(0, 20);
  return tags;
}

function docTypeOf(value: unknown): LibraryDocType | null {
  const docType = cleanText(value, 20).toLowerCase() || 'other';
  return (LIBRARY_DOC_TYPES as readonly string[]).includes(docType) ? (docType as LibraryDocType) : null;
}

function lifecycleOf(value: unknown): LibraryLifecycle | null {
  const lifecycle = cleanText(value, 20).toLowerCase();
  return LIBRARY_LIFECYCLES.find((option) => option === lifecycle) ?? null;
}

function sortLibrary(items: Record<string, unknown>[]): Record<string, unknown>[] {
  return [...items].sort((left, right) => (
    String(right.createdAt || '').localeCompare(String(left.createdAt || ''))
    || String(left.id || '').localeCompare(String(right.id || ''))
  ));
}

async function handleUpload(event: LambdaEvent, actorId: string, client: DynamoDBDocumentClient): Promise<LambdaResponse> {
  const contentType = event.headers?.['content-type'] || event.headers?.['Content-Type'] || '';
  if (!contentType.includes('multipart/form-data')) return json(400, { error: 'Content-Type must be multipart/form-data' });
  if (!event.body) return json(400, { error: 'Request body is required' });
  const body = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('binary') : event.body;
  const parsed = parseMultipart(body, contentType);
  if (!parsed.file || !parsed.file.filename) return json(400, { error: 'Missing required field: file' });
  try { validateFilename(parsed.file.filename); } catch (error) { return fail(error); }
  if (!parsed.file.content.length) return json(400, { error: 'The file is empty' });
  if (parsed.file.content.length > MAX_TASK_FILE_BYTES) {
    return json(413, { error: 'File exceeds the 4 MiB upload limit', code: 'file_too_large' });
  }
  const title = cleanText(parsed.fields.title, 200) || parsed.file.filename;
  if (!title) return json(400, { error: 'title must contain 1–200 characters' });
  const dossier = cleanText(parsed.fields.dossier, 80).toLowerCase() || DEFAULT_DOSSIER;
  const docType = docTypeOf(parsed.fields.docType);
  if (!docType) return json(400, { error: `docType must be one of: ${LIBRARY_DOC_TYPES.join(', ')}` });
  const lifecycle = lifecycleOf(parsed.fields.lifecycle ?? 'long-lived');
  if (!lifecycle) return json(400, INVALID_LIFECYCLE);
  const tags = parseTags(parsed.fields.tags);
  if (tags === null as unknown as undefined) return json(400, { error: 'tags must be a JSON array of strings' });

  const sha256 = crypto.createHash('sha256').update(parsed.file.content).digest('hex');
  const existing = await findLibraryDocumentBySha(client, sha256);
  if (existing) {
    if (existing.archivedAt) await setLibraryDocumentArchived(client, String(existing.id), null);
    const document = await getLibraryDocument(client, String(existing.id));
    return json(200, { document, reused: true });
  }
  let location;
  try {
    location = await saveLibraryFile(parsed.file.filename, parsed.file.content, parsed.file.contentType);
  } catch (error) { return fail(error); }
  try {
    const document = await createLibraryDocument(client, {
      title,
      dossier,
      docType,
      lifecycle,
      ...(tags ? { tags } : {}),
      filename: parsed.file.filename,
      contentType: parsed.file.contentType,
      sizeBytes: parsed.file.content.length,
      sha256,
      storageProvider: location.storageProvider,
      storagePath: location.storagePath,
      storageUri: location.storageUri,
      createdBy: actorId || 'test-bypass',
    });
    return json(201, { document, reused: false });
  } catch (error) {
    try { await removeLibraryFile(location); } catch { console.error('Failed to clean up library upload after metadata failure'); }
    throw error;
  }
}

async function handleList(actorId: string, event: LambdaEvent, client: DynamoDBDocumentClient): Promise<LambdaResponse> {
  const params = event.queryStringParameters || {};
  const q = cleanText(params.q, 200).toLowerCase();
  const archived = cleanText(params.archived, 10).toLowerCase() || 'active';
  if (!['active', 'archived', 'all'].includes(archived)) return json(400, { error: 'archived must be active, archived or all' });
  const docType = params.docType ? cleanText(params.docType, 20).toLowerCase() : undefined;
  if (docType && !(LIBRARY_DOC_TYPES as readonly string[]).includes(docType)) {
    return json(400, { error: `docType must be one of: ${LIBRARY_DOC_TYPES.join(', ')}` });
  }
  const lifecycle = params.lifecycle === undefined ? undefined : lifecycleOf(params.lifecycle);
  if (lifecycle === null) return json(400, INVALID_LIFECYCLE);
  const filters = {
    ...(params.dossier ? { dossier: cleanText(params.dossier, 80).toLowerCase() } : {}),
    ...(docType ? { docType } : {}),
    ...(lifecycle ? { lifecycle } : {}),
    ...(params.tag ? { tag: cleanText(params.tag, 30) } : {}),
    includeArchived: archived !== 'active',
  };
  const binding = {
    collection: 'library-documents',
    filters: { ...filters, archived, q: q || null },
    principal: actorId || 'test-bypass',
  };
  try {
    const page = await listLibraryDocumentsPage(client, filters, binding, params,
      q ? (item) => [item.title, item.filename, item.dossier].some((field) => String(field || '').toLowerCase().includes(q)) : undefined);
    let items = sortLibrary(page.items);
    if (archived === 'archived') items = items.filter((item) => item.archivedAt);
    const body: { documents: Record<string, unknown> } = { documents: { items } };
    if (page.nextExclusiveStartKey) {
      body.documents.nextCursor = await encodeCollectionCursor(binding, page.nextExclusiveStartKey);
    }
    return json(200, body);
  } catch (error) { return fail(error); }
}

async function handleFileFromTask(body: Record<string, unknown>, actorId: string, client: DynamoDBDocumentClient): Promise<LambdaResponse> {
  const taskId = cleanText(body.taskId, 160);
  const fileId = cleanText(body.fileId, 160);
  if (!taskId || !fileId) return json(400, { error: 'taskId and fileId are required' });
  const source = await getFile(client, fileId);
  if (!source || (source as unknown as Record<string, unknown>).taskId !== taskId) {
    return json(404, { error: 'Task file not found' });
  }
  const record = source as unknown as Record<string, unknown>;
  const title = cleanText(body.title, 200) || String(record.filename || fileId);
  const dossier = cleanText(body.dossier, 80).toLowerCase() || DEFAULT_DOSSIER;
  const docType = docTypeOf(body.docType);
  if (!docType) return json(400, { error: `docType must be one of: ${LIBRARY_DOC_TYPES.join(', ')}` });
  const lifecycle = body.lifecycle === undefined ? 'task-only' : lifecycleOf(body.lifecycle);
  if (!lifecycle) return json(400, INVALID_LIFECYCLE);
  const tags = parseTags(body.tags);
  if (tags === null as unknown as undefined) return json(400, { error: 'tags must be a JSON array of strings' });
  let bytes: Buffer;
  try { bytes = await readFile(source as unknown as Parameters<typeof readFile>[0]); }
  catch (error) { return fail(error); }
  if (!bytes.length) return json(409, { error: 'The task file is empty', code: 'file_empty' });
  if (bytes.length > MAX_TASK_FILE_BYTES) return json(413, { error: 'File exceeds the 4 MiB upload limit', code: 'file_too_large' });
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const existing = await findLibraryDocumentBySha(client, sha256);
  if (existing) {
    if (existing.archivedAt) await setLibraryDocumentArchived(client, String(existing.id), null);
    return json(200, { document: await getLibraryDocument(client, String(existing.id)), reused: true });
  }
  let location;
  try {
    location = await saveLibraryFile(String(record.filename || 'document'), bytes, String(record.contentType || getMimeType(String(record.filename || ''))));
  } catch (error) { return fail(error); }
  try {
    const document = await createLibraryDocument(client, {
      title,
      dossier,
      docType,
      lifecycle,
      ...(tags ? { tags } : {}),
      filename: String(record.filename || 'document'),
      contentType: String(record.contentType || getMimeType(String(record.filename || ''))),
      sizeBytes: bytes.length,
      sha256,
      storageProvider: location.storageProvider,
      storagePath: location.storagePath,
      storageUri: location.storageUri,
      createdBy: actorId || 'test-bypass',
      sourceTaskId: taskId,
      sourceFileId: fileId,
    });
    return json(201, { document, reused: false });
  } catch (error) {
    try { await removeLibraryFile(location); } catch { console.error('Failed to clean up library filing after metadata failure'); }
    throw error;
  }
}

async function handleFileFromContract(body: Record<string, unknown>, client: DynamoDBDocumentClient): Promise<LambdaResponse> {
  const contractId = cleanText(body.contractId, 160);
  if (!contractId) return json(400, { error: 'contractId is required' });
  const lifecycle = body.lifecycle === undefined ? 'long-lived' : lifecycleOf(body.lifecycle);
  if (!lifecycle) return json(400, INVALID_LIFECYCLE);
  const contract = await getContract(client, contractId);
  if (!contract) return json(404, { error: 'Contract not found', code: 'contract_not_found' });
  const existing = await findLibraryDocumentByContract(client, contractId);
  if (existing) {
    if (existing.archivedAt) await setLibraryDocumentArchived(client, String(existing.id), null);
    return json(200, { document: await getLibraryDocument(client, String(existing.id)), reused: true });
  }
  const signedPdf = (contract as Record<string, unknown>).signedPdf as Record<string, unknown> | undefined;
  if (!signedPdf) return json(409, { error: 'Contract has no signed PDF yet', code: 'contract_not_signed' });
  let bytes: Buffer;
  try { bytes = await readFile(signedPdf as unknown as Parameters<typeof readFile>[0]); }
  catch (error) { return fail(error); }
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  if (signedPdf.sha256 && actual !== signedPdf.sha256) {
    return json(409, { error: 'Stored signed PDF does not match the recorded hash', code: 'contract_pdf_tampered' });
  }
  const record = contract as unknown as Record<string, unknown>;
  const document = record.document as Record<string, unknown> | undefined;
  const filename = `${cleanText(document?.title, 150) || `contract-${contractId}`}.pdf`;
  const title = cleanText(body.title, 200) || String(document?.title || `Signed contract ${contractId}`);
  const dossier = cleanText(body.dossier, 80).toLowerCase() || 'signing';
  let location;
  try { location = await saveLibraryFile(filename, bytes, 'application/pdf'); }
  catch (error) { return fail(error); }
  try {
    const filed = await createLibraryDocument(client, {
      title,
      dossier,
      docType: 'contract',
      lifecycle,
      filename,
      contentType: 'application/pdf',
      sizeBytes: bytes.length,
      sha256: actual,
      storageProvider: location.storageProvider,
      storagePath: location.storagePath,
      storageUri: location.storageUri,
      createdBy: (body as Record<string, unknown>).createdBy as string || 'test-bypass',
      sourceContractId: contractId,
    });
    return json(201, {
      document: filed,
      reused: false,
      contract: { id: contractId, status: record.status, signedAt: record.signedAt },
      auditUrl: `/api/contracts/${encodeURIComponent(contractId)}/audit`,
      pdfUrl: `/api/contracts/${encodeURIComponent(contractId)}/pdf`,
    });
  } catch (error) {
    try { await removeLibraryFile(location); } catch { console.error('Failed to clean up library filing after metadata failure'); }
    throw error;
  }
}

/** Where a library record was filed from, by name: the Task or the signing request. */
async function librarySource(client: DynamoDBDocumentClient, filed: Record<string, unknown>): Promise<{ kind: string; id: string; name: string } | null> {
  if (filed.sourceContractId) {
    const id = String(filed.sourceContractId);
    const contract = await getContract(client, id);
    return contract ? { kind: 'signing-request', id, name: String(contract.document?.title || contract.terms?.company || '').trim() || 'Signing request' } : null;
  }
  if (filed.sourceTaskId) {
    const id = String(filed.sourceTaskId);
    const task = await getTask(client, id);
    return task ? { kind: 'task', id, name: String(task.description || '').trim() || 'Task' } : null;
  }
  return null;
}

/**
 * Handle all /api/document-library routes: the operations document library
 * (important documents kept independently of any Task) with a PF-style
 * archive/restore lifecycle, content-hash dedup, filing from task files and
 * signed contracts, and hash verification for retention evidence.
 */
export async function handleDocumentLibraryRoutes(
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  const method = event.httpMethod || 'GET';
  const reqPath = event.path || '/';
  if (reqPath !== '/api/document-library' && !reqPath.startsWith('/api/document-library/')) return null;
  const suffix = reqPath.slice('/api/document-library'.length);

  const contentMatch = suffix.match(/^\/([^/]+)\/content$/);
  if (contentMatch && method === 'GET') {
    const params = event.queryStringParameters || {};
    if (!verifyLocalLibraryDownloadLink(contentMatch[1], params.expires, params.mac)) {
      return json(403, { error: 'Download link is invalid or expired', code: 'file_download_link_invalid' });
    }
    const filed = await getLibraryDocument(client, contentMatch[1]);
    if (!filed) return json(404, { error: 'Document not found' });
    try {
      const content = await readLibraryFile(filed as unknown as Parameters<typeof readLibraryFile>[0]);
      const contentType = String(filed.contentType || getMimeType(String(filed.filename || '')));
      const preview = params.preview === '1' && isPreviewableType(contentType);
      return {
        statusCode: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Disposition': preview
            ? inlineDispositionFor(String(filed.filename || 'download'))
            : contentDispositionFor(String(filed.filename || 'download')),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
        body: content.toString('base64'),
        isBase64Encoded: true,
      };
    } catch (error) { return fail(error); }
  }

  const auth = await resolveInteractiveActor(client, event, method === 'GET' ? 'work-read' : 'work-write');
  if (!auth.ok) return auth.response;
  const actorId = auth.actor.id;

  try {
    if ((suffix === '' || suffix === '/') && method === 'POST') return await handleUpload(event, actorId, client);
    if ((suffix === '' || suffix === '/') && method === 'GET') return await handleList(actorId, event, client);
    if (suffix === '/file-from-task' && method === 'POST') {
      const body = parse(event);
      if (!body) return json(400, { error: 'Invalid JSON' });
      return await handleFileFromTask(body, actorId, client);
    }
    if (suffix === '/file-from-contract' && method === 'POST') {
      const body = parse(event);
      if (!body) return json(400, { error: 'Invalid JSON' });
      return await handleFileFromContract({ ...body, createdBy: actorId }, client);
    }

    const idMatch = suffix.match(/^\/([^/]+)(\/[^/]+)?\/?$/);
    const id = idMatch?.[1];
    const action = (idMatch?.[2] || '').replace(/\/+$/, '');
    if (!id || id.includes('/')) return json(404, { error: 'Not found' });

    if (!action && method === 'GET') {
      const filed = await getLibraryDocument(client, id);
      if (!filed) return json(404, { error: 'Document not found' });
      const source = await librarySource(client, filed);
      return json(200, { document: filed, ...(source ? { source } : {}) });
    }
    if (!action && (method === 'PATCH' || method === 'PUT')) {
      const body = parse(event);
      if (!body) return json(400, { error: 'Invalid JSON' });
      const patch: LibraryDocumentPatch = {};
      if (body.title !== undefined) {
        const title = cleanText(body.title, 200);
        if (!title) return json(400, { error: 'title must contain 1–200 characters' });
        patch.title = title;
      }
      if (body.dossier !== undefined) {
        const dossier = cleanText(body.dossier, 80).toLowerCase();
        if (!dossier) return json(400, { error: 'dossier must contain 1–80 characters' });
        patch.dossier = dossier;
      }
      if (body.docType !== undefined) {
        const docType = docTypeOf(body.docType);
        if (!docType) return json(400, { error: `docType must be one of: ${LIBRARY_DOC_TYPES.join(', ')}` });
        patch.docType = docType;
      }
      if (body.lifecycle !== undefined) {
        const lifecycle = lifecycleOf(body.lifecycle);
        if (!lifecycle) return json(400, INVALID_LIFECYCLE);
        patch.lifecycle = lifecycle;
      }
      if (body.tags !== undefined) {
        const tags = parseTags(body.tags);
        if (tags === null as unknown as undefined) return json(400, { error: 'tags must be a JSON array of strings' });
        patch.tags = tags || [];
      }
      if (Object.keys(patch).length === 0) return json(400, { error: 'No updatable fields' });
      const filed = await updateLibraryDocument(client, id, patch);
      return filed ? json(200, { document: filed }) : json(404, { error: 'Document not found' });
    }
    if (action === '/archive' && method === 'POST') {
      const body = parse(event) || {};
      const filed = await setLibraryDocumentArchived(client, id, {
        archivedAt: new Date().toISOString(),
        ...(cleanText(body.reason, 200) ? { archivedReason: cleanText(body.reason, 200) } : {}),
      });
      return filed ? json(200, { document: filed }) : json(404, { error: 'Document not found' });
    }
    if (action === '/restore' && method === 'POST') {
      const filed = await setLibraryDocumentArchived(client, id, null);
      return filed ? json(200, { document: filed }) : json(404, { error: 'Document not found' });
    }
    if (action === '/download' && method === 'GET') {
      const filed = await getLibraryDocument(client, id);
      if (!filed) return json(404, { error: 'Document not found' });
      try {
        const authorization = await createLibraryDownloadAuthorization(filed as unknown as Parameters<typeof createLibraryDownloadAuthorization>[0]);
        return json(200, { downloadUrl: authorization.url, expiresIn: authorization.expiresIn });
      } catch (error) { return fail(error); }
    }
    if (action === '/preview' && method === 'GET') {
      const filed = await getLibraryDocument(client, id);
      if (!filed) return json(404, { error: 'Document not found' });
      if (!isPreviewableType(String(filed.contentType || getMimeType(String(filed.filename || ''))))) {
        return json(409, { error: 'This file type has no browser preview; download it instead', code: 'preview_unavailable' });
      }
      try {
        const authorization = await createLibraryPreviewAuthorization(filed as unknown as Parameters<typeof createLibraryPreviewAuthorization>[0]);
        return json(200, { previewUrl: authorization.url, expiresIn: authorization.expiresIn, contentType: filed.contentType, filename: filed.filename });
      } catch (error) { return fail(error); }
    }
    if (action === '/verify' && (method === 'GET' || method === 'POST')) {
      const filed = await getLibraryDocument(client, id);
      if (!filed) return json(404, { error: 'Document not found' });
      try {
        const bytes = await readLibraryFile(filed as unknown as Parameters<typeof readLibraryFile>[0]);
        const actual = crypto.createHash('sha256').update(bytes).digest('hex');
        return json(200, { intact: actual === filed.sha256, expected: filed.sha256, actual, sizeBytes: bytes.length });
      } catch (error) { return fail(error); }
    }
    return json(404, { error: 'Not found' });
  } catch (error) { return fail(error); }
}
