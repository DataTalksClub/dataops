import fs from 'fs/promises';
import path from 'path';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectVersionsCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { FileRecord } from './types';

export const MAX_TASK_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_DEAL_ATTACHMENT_BYTES = MAX_TASK_FILE_BYTES;
export const DOWNLOAD_URL_SECONDS = 300;
type FileLocation = Pick<FileRecord, 'storagePath' | 'storageProvider' | 'storageUri'>;
export type StoredFile = FileLocation & { storageProvider: 's3' | 'local-dev'; storageUri: string };
let s3: Pick<S3Client, 'send'> | undefined;

export class FileStorageError extends Error {
  constructor(message: string, readonly statusCode: number, readonly code: string) { super(message); }
}

export function setFileStorageClientForTests(value?: Pick<S3Client, 'send'>): void { s3 = value; }
function client(): Pick<S3Client, 'send'> { return s3 ||= new S3Client({}); }
export function getUploadDir(): string { return process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'); }

export function isLocalFilesystemStorageAllowed(): boolean {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) return false;
  return process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'local'
    || process.env.IS_LOCAL === 'true' || process.env.IS_LOCAL === '1'
    || process.env.DATAOPS_FILE_STORAGE_PROVIDER === 'local-dev';
}

function bucket(): string {
  const value = process.env.TASK_FILES_BUCKET?.trim();
  if (!value) throw new FileStorageError('TASK_FILES_BUCKET is not configured', 503, 'file_storage_unavailable');
  return value;
}

function localPath(key: string): string {
  const root = path.resolve(getUploadDir());
  const target = path.resolve(root, key);
  if (!key || path.isAbsolute(key) || target === root || !target.startsWith(root + path.sep)) {
    throw new FileStorageError('Invalid file storage path', 400, 'invalid_file_path');
  }
  return target;
}

export function validateFilename(filename: string): void {
  if (!filename.trim() || filename.length > 255 || /[\x00-\x1f\x7f/\\]/.test(filename) || filename === '.' || filename === '..') {
    throw new FileStorageError('Filename must be a plain filename without path separators or control characters', 400, 'invalid_filename');
  }
}

function isTaskFileKey(key: string): boolean {
  return key.startsWith('tasks/') && !key.split('/').some(part => !part || part === '.' || part === '..');
}

/** Restore the URI of a legacy, backend-owned job file written by saveFile. */
export function restoreTaskFileLocation(file: FileLocation, taskId: string): StoredFile {
  const { storageProvider, storagePath } = file;
  const prefix = `tasks/${encodeURIComponent(taskId)}/`;
  if (!isTaskFileKey(storagePath) || !storagePath.startsWith(prefix) || /[\\\x00-\x1f\x7f]/.test(storagePath)) {
    throw new FileStorageError('File does not belong to this task', 409, 'file_storage_mismatch');
  }
  if (storageProvider === 's3') {
    return { storageProvider, storagePath, storageUri: `s3://${bucket()}/${storagePath}` };
  }
  if (storageProvider === 'local-dev' && isLocalFilesystemStorageAllowed()) {
    return { storageProvider, storagePath, storageUri: `local-dev://${storagePath}` };
  }
  throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
}

function s3Key(file: FileLocation): string {
  const key = file.storagePath;
  if (!isTaskFileKey(key) || file.storageUri !== `s3://${bucket()}/${key}`) {
    throw new FileStorageError('File does not belong to the configured task storage', 409, 'file_storage_mismatch');
  }
  return key;
}

export async function saveFile(taskId: string, filename: string, data: Buffer, contentType: string): Promise<StoredFile> {
  validateFilename(filename);
  if (data.length > MAX_TASK_FILE_BYTES) throw new FileStorageError('File exceeds the 4 MiB upload limit', 413, 'file_too_large');
  // Every upload is immutable: another proof with the same name cannot replace this one.
  const key = `tasks/${encodeURIComponent(taskId)}/${randomUUID()}/${encodeURIComponent(filename)}`;
  const provider = process.env.DATAOPS_FILE_STORAGE_PROVIDER;
  if (provider && provider !== 's3' && provider !== 'local-dev') {
    throw new FileStorageError('Unsupported DATAOPS_FILE_STORAGE_PROVIDER', 503, 'file_storage_unavailable');
  }
  if (provider === 's3' || process.env.TASK_FILES_BUCKET) {
    const name = bucket();
    await client().send(new PutObjectCommand({ Bucket: name, Key: key, Body: data, ContentType: contentType, IfNoneMatch: '*' }));
    return { storageProvider: 's3', storagePath: key, storageUri: `s3://${name}/${key}` };
  }
  if (!isLocalFilesystemStorageAllowed()) throw new FileStorageError('TASK_FILES_BUCKET is not configured; local filesystem file storage is disabled', 503, 'file_storage_unavailable');
  const target = localPath(key);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, data, { flag: 'wx' });
  return { storageProvider: 'local-dev', storagePath: key, storageUri: `local-dev://${key}` };
}

export async function readFile(file: FileLocation): Promise<Buffer> {
  if (file.storageProvider === 's3') {
    try {
      const result = await client().send(new GetObjectCommand({ Bucket: bucket(), Key: s3Key(file) }));
      if (!result.Body) throw new FileStorageError('Stored file has no content', 404, 'file_not_found');
      return Buffer.from(await result.Body.transformToByteArray());
    } catch (error) {
      if ((error as { name?: string }).name === 'NoSuchKey') throw new FileStorageError('Stored file not found', 404, 'file_not_found');
      throw error;
    }
  }
  if (file.storageProvider !== 'local-dev' || !isLocalFilesystemStorageAllowed()) throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
  try { return await fs.readFile(localPath(file.storagePath)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new FileStorageError('Stored file not found', 404, 'file_not_found');
    throw error;
  }
}

export async function removeFile(file: FileLocation): Promise<void> {
  if (file.storageProvider === 's3') {
    await client().send(new DeleteObjectCommand({ Bucket: bucket(), Key: s3Key(file) }));
    return;
  }
  if (file.storageProvider !== 'local-dev' || !isLocalFilesystemStorageAllowed()) throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
  await fs.rm(localPath(file.storagePath), { force: true });
}

/** Remove the isolated storage prefix owned by a permanently purged signature request. */
export async function purgeContractFiles(contractId: string): Promise<void> {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(contractId)) {
    throw new FileStorageError('Invalid signing document id', 409, 'file_storage_mismatch');
  }
  const prefix = `tasks/${contractId}/`;
  if (process.env.DATAOPS_FILE_STORAGE_PROVIDER !== 's3' && !process.env.TASK_FILES_BUCKET) {
    if (!isLocalFilesystemStorageAllowed()) throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
    await fs.rm(localPath(prefix), { recursive: true, force: true });
    return;
  }
  const name = bucket();
  for (;;) {
    const page = await client().send(new ListObjectVersionsCommand({ Bucket: name, Prefix: prefix }));
    const entries = [...(page.Versions || []), ...(page.DeleteMarkers || [])];
    if (!entries.length) return;
    const objects = entries.map(({ Key, VersionId }) => {
      if (!Key?.startsWith(prefix) || !VersionId) throw new FileStorageError('Unexpected signing object version', 409, 'file_storage_mismatch');
      return { Key, VersionId };
    });
    const result = await client().send(new DeleteObjectsCommand({ Bucket: name, Delete: { Objects: objects, Quiet: true } }));
    if (result.Errors?.length) throw new Error('Failed to purge one or more signing document object versions');
  }
}

/**
 * Determine MIME type from filename extension.
 */
export function getMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const mimeTypes: Record<string, string> = {
    '.txt': 'text/plain',
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.csv': 'text/csv',
    '.xml': 'application/xml',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  };
  return mimeTypes[ext] || 'application/octet-stream';
}

/** RFC 5987 encoding for a filename in a Content-Disposition header value. */
export function encodeFilename(filename: string): string {
  return encodeURIComponent(filename).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function contentDispositionFor(filename: string): string {
  return `attachment; filename="download"; filename*=UTF-8''${encodeFilename(filename)}`;
}

export function inlineDispositionFor(filename: string): string {
  return `inline; filename="download"; filename*=UTF-8''${encodeFilename(filename)}`;
}

export interface FileDownloadAuthorization {
  /** Absolute https (S3) or API-relative (local-dev) URL for the object. */
  url: string;
  expiresIn: number;
}

type DownloadSigner = (
  client: Pick<S3Client, 'send'>,
  command: GetObjectCommand,
  options: { expiresIn: number },
) => Promise<string>;
let signDownloadUrl: DownloadSigner = getSignedUrl as unknown as DownloadSigner;
export function setFileDownloadSignerForTests(value?: DownloadSigner): void { signDownloadUrl = value ?? (getSignedUrl as unknown as DownloadSigner); }

// Local-dev delivery links are signed with a per-process key: only the server
// process that minted a link accepts it, and no secret reaches deployment or
// infrastructure. Production never takes this path (local-dev storage is
// disabled there).
let localDownloadKey: Buffer | undefined;
function localKey(): Buffer { return localDownloadKey ||= randomBytes(32); }
export function setLocalDownloadKeyForTests(value?: Buffer): void { localDownloadKey = value; }

function localDownloadMac(fileId: string, expires: number): string {
  return createHmac('sha256', localKey()).update(`${fileId}:${expires}`).digest('hex');
}

export function localDownloadUrl(fileId: string, atMs: number = Date.now()): string {
  const expires = Math.floor(atMs / 1000) + DOWNLOAD_URL_SECONDS;
  return `/api/files/${encodeURIComponent(fileId)}/content?expires=${expires}&mac=${localDownloadMac(fileId, expires)}`;
}

export function verifyLocalDownloadLink(fileId: string, expires: unknown, mac: unknown): boolean {
  const seconds = Number(expires);
  if (!Number.isSafeInteger(seconds) || seconds * 1000 <= Date.now() || typeof mac !== 'string') return false;
  const expected = Buffer.from(localDownloadMac(fileId, seconds), 'hex');
  const provided = Buffer.from(mac, 'hex');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

/**
 * Authorize one download of a stored file without moving its bytes through
 * the Lambda: S3 objects get a short-lived presigned GET; local-dev objects
 * (test/offline only) get a signed link to the scoped content route. Callers
 * must have authorized the download already; this never persists the link.
 */
export async function createFileDownloadAuthorization(file: FileRecord): Promise<FileDownloadAuthorization> {
  if (file.storageProvider === 's3') {
    const url = await signDownloadUrl(client(), new GetObjectCommand({
      Bucket: bucket(),
      Key: s3Key(file),
      ResponseContentType: file.contentType || getMimeType(file.filename),
      ResponseContentDisposition: contentDispositionFor(file.filename),
    }), { expiresIn: DOWNLOAD_URL_SECONDS });
    return { url, expiresIn: DOWNLOAD_URL_SECONDS };
  }
  if (file.storageProvider !== 'local-dev' || !isLocalFilesystemStorageAllowed()) {
    throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
  }
  return { url: localDownloadUrl(file.id), expiresIn: DOWNLOAD_URL_SECONDS };
}

function dealAttachmentS3Key(file: FileLocation): string {
  const key = file.storagePath;
  if (!key.startsWith('crm-deals/') || key.split('/').some(part => !part || part === '.' || part === '..')
      || file.storageUri !== `s3://${bucket()}/${key}`) {
    throw new FileStorageError('Attachment does not belong to the configured deal storage', 409, 'file_storage_mismatch');
  }
  return key;
}

export async function saveDealAttachment(
  dealId: string,
  filename: string,
  data: Buffer,
  contentType: string,
): Promise<StoredFile> {
  validateFilename(filename);
  if (data.length > MAX_DEAL_ATTACHMENT_BYTES) {
    throw new FileStorageError('File exceeds the 4 MiB upload limit', 413, 'file_too_large');
  }
  const key = `crm-deals/${encodeURIComponent(dealId)}/${randomUUID()}/${encodeURIComponent(filename)}`;
  const provider = process.env.DATAOPS_FILE_STORAGE_PROVIDER;
  if (provider && provider !== 's3' && provider !== 'local-dev') {
    throw new FileStorageError('Unsupported DATAOPS_FILE_STORAGE_PROVIDER', 503, 'file_storage_unavailable');
  }
  if (provider === 's3' || process.env.TASK_FILES_BUCKET) {
    const name = bucket();
    await client().send(new PutObjectCommand({ Bucket: name, Key: key, Body: data, ContentType: contentType, IfNoneMatch: '*' }));
    return { storageProvider: 's3', storagePath: key, storageUri: `s3://${name}/${key}` };
  }
  if (!isLocalFilesystemStorageAllowed()) {
    throw new FileStorageError('TASK_FILES_BUCKET is not configured; local filesystem file storage is disabled', 503, 'file_storage_unavailable');
  }
  const target = localPath(key);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, data, { flag: 'wx' });
  return { storageProvider: 'local-dev', storagePath: key, storageUri: `local-dev://${key}` };
}

export async function readDealAttachment(file: FileLocation): Promise<Buffer> {
  if (file.storageProvider === 's3') {
    try {
      const result = await client().send(new GetObjectCommand({ Bucket: bucket(), Key: dealAttachmentS3Key(file) }));
      if (!result.Body) throw new FileStorageError('Stored file has no content', 404, 'file_not_found');
      return Buffer.from(await result.Body.transformToByteArray());
    } catch (error) {
      if ((error as { name?: string }).name === 'NoSuchKey') throw new FileStorageError('Stored file not found', 404, 'file_not_found');
      throw error;
    }
  }
  if (file.storageProvider !== 'local-dev' || !isLocalFilesystemStorageAllowed()) {
    throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
  }
  try { return await fs.readFile(localPath(file.storagePath)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new FileStorageError('Stored file not found', 404, 'file_not_found');
    throw error;
  }
}

export async function removeDealAttachment(file: FileLocation): Promise<void> {
  if (file.storageProvider === 's3') {
    await client().send(new DeleteObjectCommand({ Bucket: bucket(), Key: dealAttachmentS3Key(file) }));
    return;
  }
  if (file.storageProvider !== 'local-dev' || !isLocalFilesystemStorageAllowed()) {
    throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
  }
  await fs.rm(localPath(file.storagePath), { force: true });
}

function localDealAttachmentMac(dealId: string, attachmentId: string, expires: number): string {
  return createHmac('sha256', localKey()).update(`deal-attachment:${dealId}:${attachmentId}:${expires}`).digest('hex');
}

export function localDealAttachmentDownloadUrl(dealId: string, attachmentId: string, atMs: number = Date.now()): string {
  const expires = Math.floor(atMs / 1000) + DOWNLOAD_URL_SECONDS;
  return `/api/sponsor-crm/deals/${encodeURIComponent(dealId)}/attachments/${encodeURIComponent(attachmentId)}/content?expires=${expires}&mac=${localDealAttachmentMac(dealId, attachmentId, expires)}`;
}

export function verifyLocalDealAttachmentDownloadLink(
  dealId: string,
  attachmentId: string,
  expires: unknown,
  mac: unknown,
): boolean {
  const seconds = Number(expires);
  if (!Number.isSafeInteger(seconds) || seconds * 1000 <= Date.now() || typeof mac !== 'string') return false;
  const expected = Buffer.from(localDealAttachmentMac(dealId, attachmentId, seconds), 'hex');
  const provided = Buffer.from(mac, 'hex');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

export async function createDealAttachmentDownloadAuthorization(
  dealId: string,
  attachment: FileLocation & { id: string; filename: string; contentType?: string },
): Promise<FileDownloadAuthorization> {
  if (attachment.storageProvider === 's3') {
    const url = await signDownloadUrl(client(), new GetObjectCommand({
      Bucket: bucket(),
      Key: dealAttachmentS3Key(attachment),
      ResponseContentType: attachment.contentType || getMimeType(attachment.filename),
      ResponseContentDisposition: contentDispositionFor(attachment.filename),
    }), { expiresIn: DOWNLOAD_URL_SECONDS });
    return { url, expiresIn: DOWNLOAD_URL_SECONDS };
  }
  if (attachment.storageProvider !== 'local-dev' || !isLocalFilesystemStorageAllowed()) {
    throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
  }
  return { url: localDealAttachmentDownloadUrl(dealId, attachment.id), expiresIn: DOWNLOAD_URL_SECONDS };
}

// ── Document library (important operations documents) ──────────────────────
// Library objects live under `library/` in the same TaskFilesBucket as task
// files and deal attachments, so the bucket's durability and backup posture
// covers them; the Lambda role needs the matching `library/*` grant in
// infra/template.full.yaml. Metadata reuses the files table with
// `library: true` (see db/documentLibrary.ts), never the task-file shape, so
// a library record exists independently of any Task.

function libraryS3Key(file: FileLocation): string {
  const key = file.storagePath;
  if (!key.startsWith('library/') || key.split('/').some(part => !part || part === '.' || part === '..')
      || file.storageUri !== `s3://${bucket()}/${key}`) {
    throw new FileStorageError('Object does not belong to the document library storage', 409, 'file_storage_mismatch');
  }
  return key;
}

export async function saveLibraryFile(
  filename: string,
  data: Buffer,
  contentType: string,
): Promise<StoredFile> {
  validateFilename(filename);
  if (data.length > MAX_TASK_FILE_BYTES) {
    throw new FileStorageError('File exceeds the 4 MiB upload limit', 413, 'file_too_large');
  }
  const key = `library/${randomUUID()}/${encodeURIComponent(filename)}`;
  const provider = process.env.DATAOPS_FILE_STORAGE_PROVIDER;
  if (provider && provider !== 's3' && provider !== 'local-dev') {
    throw new FileStorageError('Unsupported DATAOPS_FILE_STORAGE_PROVIDER', 503, 'file_storage_unavailable');
  }
  if (provider === 's3' || process.env.TASK_FILES_BUCKET) {
    const name = bucket();
    await client().send(new PutObjectCommand({ Bucket: name, Key: key, Body: data, ContentType: contentType, IfNoneMatch: '*' }));
    return { storageProvider: 's3', storagePath: key, storageUri: `s3://${name}/${key}` };
  }
  if (!isLocalFilesystemStorageAllowed()) {
    throw new FileStorageError('TASK_FILES_BUCKET is not configured; local filesystem file storage is disabled', 503, 'file_storage_unavailable');
  }
  const target = localPath(key);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, data, { flag: 'wx' });
  return { storageProvider: 'local-dev', storagePath: key, storageUri: `local-dev://${key}` };
}

export async function readLibraryFile(file: FileLocation): Promise<Buffer> {
  if (file.storageProvider === 's3') {
    try {
      const result = await client().send(new GetObjectCommand({ Bucket: bucket(), Key: libraryS3Key(file) }));
      if (!result.Body) throw new FileStorageError('Stored file has no content', 404, 'file_not_found');
      return Buffer.from(await result.Body.transformToByteArray());
    } catch (error) {
      if ((error as { name?: string }).name === 'NoSuchKey') throw new FileStorageError('Stored file not found', 404, 'file_not_found');
      throw error;
    }
  }
  if (file.storageProvider !== 'local-dev' || !isLocalFilesystemStorageAllowed()) {
    throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
  }
  try { return await fs.readFile(localPath(file.storagePath)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new FileStorageError('Stored file not found', 404, 'file_not_found');
    throw error;
  }
}

export async function removeLibraryFile(file: FileLocation): Promise<void> {
  if (file.storageProvider === 's3') {
    await client().send(new DeleteObjectCommand({ Bucket: bucket(), Key: libraryS3Key(file) }));
    return;
  }
  if (file.storageProvider !== 'local-dev' || !isLocalFilesystemStorageAllowed()) {
    throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
  }
  await fs.rm(localPath(file.storagePath), { force: true });
}

function localLibraryDownloadMac(fileId: string, expires: number): string {
  return createHmac('sha256', localKey()).update(`library:${fileId}:${expires}`).digest('hex');
}

export function localLibraryDownloadUrl(fileId: string, atMs: number = Date.now()): string {
  const expires = Math.floor(atMs / 1000) + DOWNLOAD_URL_SECONDS;
  return `/api/document-library/${encodeURIComponent(fileId)}/content?expires=${expires}&mac=${localLibraryDownloadMac(fileId, expires)}`;
}

export function verifyLocalLibraryDownloadLink(
  fileId: string,
  expires: unknown,
  mac: unknown,
): boolean {
  const seconds = Number(expires);
  if (!Number.isSafeInteger(seconds) || seconds * 1000 <= Date.now() || typeof mac !== 'string') return false;
  const expected = Buffer.from(localLibraryDownloadMac(fileId, seconds), 'hex');
  const provided = Buffer.from(mac, 'hex');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

export async function createLibraryDownloadAuthorization(
  file: FileLocation & { id: string; filename: string; contentType?: string },
): Promise<FileDownloadAuthorization> {
  if (file.storageProvider === 's3') {
    const url = await signDownloadUrl(client(), new GetObjectCommand({
      Bucket: bucket(),
      Key: libraryS3Key(file),
      ResponseContentType: file.contentType || getMimeType(file.filename),
      ResponseContentDisposition: contentDispositionFor(file.filename),
    }), { expiresIn: DOWNLOAD_URL_SECONDS });
    return { url, expiresIn: DOWNLOAD_URL_SECONDS };
  }
  if (file.storageProvider !== 'local-dev' || !isLocalFilesystemStorageAllowed()) {
    throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
  }
  return { url: localLibraryDownloadUrl(file.id), expiresIn: DOWNLOAD_URL_SECONDS };
}

/** A short-lived inline (preview) link: S3 presigns with an inline
 * disposition; local-dev reuses the HMAC content link with `preview=1`, which
 * the content route serves inline for previewable types. */
export async function createLibraryPreviewAuthorization(
  file: FileLocation & { id: string; filename: string; contentType?: string },
): Promise<FileDownloadAuthorization> {
  if (file.storageProvider === 's3') {
    const url = await signDownloadUrl(client(), new GetObjectCommand({
      Bucket: bucket(),
      Key: libraryS3Key(file),
      ResponseContentType: file.contentType || getMimeType(file.filename),
      ResponseContentDisposition: inlineDispositionFor(file.filename),
    }), { expiresIn: DOWNLOAD_URL_SECONDS });
    return { url, expiresIn: DOWNLOAD_URL_SECONDS };
  }
  if (file.storageProvider !== 'local-dev' || !isLocalFilesystemStorageAllowed()) {
    throw new FileStorageError('File storage provider is unavailable', 409, 'file_storage_unavailable');
  }
  return { url: `${localLibraryDownloadUrl(file.id)}&preview=1`, expiresIn: DOWNLOAD_URL_SECONDS };
}

// ── Promotion media (short videos and their poster frames) ─────────────────
// Videos run to ~1 GB, far over the Lambda payload limit, so the browser and
// the CLI PUT them straight to S3 with a presigned URL; the Lambda only signs
// and later reads the object's size back. S3 only: there is no local-dev
// storage for media.

export const MEDIA_UPLOAD_URL_SECONDS = 3600;
export const MEDIA_PLAYBACK_URL_SECONDS = 3600;

type MediaSigner = (
  client: Pick<S3Client, 'send'>,
  command: GetObjectCommand | PutObjectCommand,
  options: { expiresIn: number },
) => Promise<string>;
let signMediaUrl: MediaSigner = getSignedUrl as unknown as MediaSigner;
export function setMediaSignerForTests(value?: MediaSigner): void { signMediaUrl = value ?? (getSignedUrl as unknown as MediaSigner); }

function mediaKey(key: string): string {
  if (!key.startsWith('promotion-media/') || key.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new FileStorageError('Object does not belong to promotion media storage', 409, 'file_storage_mismatch');
  }
  return key;
}

export interface MediaUploadAuthorization {
  url: string;
  key: string;
  /** Headers the PUT must send exactly as given: they are part of the signature. */
  headers: Record<string, string>;
  expiresIn: number;
}

/** A presigned PUT for one new, immutable media object of a promo unit. */
export async function createMediaUpload(unitId: string, filename: string, contentType: string, size: number): Promise<MediaUploadAuthorization> {
  validateFilename(filename);
  const key = mediaKey(`promotion-media/${encodeURIComponent(unitId)}/${randomUUID()}/${encodeURIComponent(filename)}`);
  const url = await signMediaUrl(client(), new PutObjectCommand({
    Bucket: bucket(),
    Key: key,
    ContentType: contentType,
    ContentLength: size,
  }), { expiresIn: MEDIA_UPLOAD_URL_SECONDS });
  return { url, key, headers: { 'content-type': contentType }, expiresIn: MEDIA_UPLOAD_URL_SECONDS };
}

/** The stored object's size and type, or null when nothing was uploaded under `key`. */
export async function headMedia(key: string): Promise<{ size: number; contentType?: string } | null> {
  try {
    const result = await client().send(new HeadObjectCommand({ Bucket: bucket(), Key: mediaKey(key) }));
    return { size: Number(result.ContentLength || 0), ...(result.ContentType ? { contentType: result.ContentType } : {}) };
  } catch (error) {
    const name = (error as { name?: string }).name;
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (name === 'NotFound' || name === 'NoSuchKey' || status === 404) return null;
    throw error;
  }
}

/** A presigned GET: inline for playback, or as an attachment named `download`. */
export async function mediaUrl(key: string, { contentType, download }: { contentType?: string; download?: string } = {}): Promise<string> {
  return signMediaUrl(client(), new GetObjectCommand({
    Bucket: bucket(),
    Key: mediaKey(key),
    ...(contentType ? { ResponseContentType: contentType } : {}),
    ...(download ? { ResponseContentDisposition: contentDispositionFor(download) } : {}),
  }), { expiresIn: MEDIA_PLAYBACK_URL_SECONDS });
}

export async function removeMedia(key: string): Promise<void> {
  await client().send(new DeleteObjectCommand({ Bucket: bucket(), Key: mediaKey(key) }));
}
