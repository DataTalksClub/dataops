/**
 * Private attachments of an outbox email. An item never holds file bytes: a
 * request names stored files (Task files or library documents), the queue
 * stores what it resolved for the approval, and the send reads the files and
 * checks each against the hash the approval saw.
 */
import { createHash } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { getFile } from '../db/files';
import type { VerifiedActor } from '../identity/actor';
import { adminOnlyAreaForFile, isHeldToAdminOnlyAreas } from '../identity/adminOnlyAreas';
import type { FileRecord } from '../types';
import { getMimeType, readLibraryFile, readFile } from '../storage';
import type { MimeAttachment } from '../sponsorDocs/emailDelivery';
import {
  attachmentProblem,
  EMAIL_CONTENT_LIMITS,
  MAX_ATTACHMENTS_BYTES,
  OPAQUE_ID_PATTERN,
  type EmailAttachment,
  type EmailQueueItem,
} from './model';

/** The refusal for a file the acting account may not read. */
export const ATTACHMENT_FORBIDDEN = 'attachment_forbidden';

export type AttachmentOutcome<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

/** The SHA-256 a file record states for its bytes: library documents keep it bare, Task files prefix the algorithm. */
function contentSha256(record: FileRecord): string | null {
  const stated = String(record.sha256 || record.checksum || '').replace(/^sha256:/, '');
  return /^[a-f0-9]{64}$/.test(stated) ? stated : null;
}

/** The type an attachment is sent as: the stored one, or the one its filename says when storage kept only the generic type (CLI uploads do). */
function attachmentContentType(record: FileRecord): string {
  const stored = String(record.contentType || '');
  return stored && stored !== 'application/octet-stream' ? stored : getMimeType(String(record.filename || ''));
}

/** The bytes of one stored file, through the reader its storage area allows. */
export function readAttachmentBytes(record: FileRecord): Promise<Buffer> {
  if (record.storagePath?.startsWith('library/')) return readLibraryFile(record);
  if (record.storagePath?.startsWith('tasks/')) return readFile(record);
  return Promise.reject(new Error('not a stored Task file or library document'));
}

/**
 * The attachments a request names, resolved to the exact stored files; a name
 * given in the request replaces the stored filename. `actor` is the account
 * the request acts for: a file in an admin-only area is refused to any other
 * account before anything about it is read back, so queueing an email is
 * never a way to learn a closed file's name, size or hash.
 */
export async function resolveAttachments(
  client: DynamoDBDocumentClient,
  requested: unknown,
  actor: VerifiedActor,
): Promise<AttachmentOutcome<EmailAttachment[]>> {
  if (requested === undefined || requested === null) return { ok: true, value: [] };
  if (!Array.isArray(requested) || requested.length > EMAIL_CONTENT_LIMITS.attachments) {
    return { ok: false, code: 'attachment_invalid', message: `attachments must name ${EMAIL_CONTENT_LIMITS.attachments} or fewer stored files` };
  }
  const attachments: EmailAttachment[] = [];
  let totalBytes = 0;
  for (const entry of requested) {
    const { fileId, name } = (entry ?? {}) as Record<string, unknown>;
    if (typeof fileId !== 'string' || !OPAQUE_ID_PATTERN.test(fileId)) {
      return { ok: false, code: 'attachment_invalid', message: 'every attachment names a stored file by its id' };
    }
    const record = await getFile(client, fileId);
    if (!record) return { ok: false, code: 'attachment_not_found', message: `Attachment ${fileId} is not a stored file` };
    if (isHeldToAdminOnlyAreas(actor) && adminOnlyAreaForFile(record)) {
      return { ok: false, code: ATTACHMENT_FORBIDDEN, message: `Attachment ${fileId} is in an area available to admin accounts only` };
    }
    const sha256 = contentSha256(record);
    const attachment = {
      fileId,
      name: typeof name === 'string' && name.trim() ? name.trim() : String(record.filename || ''),
      contentType: attachmentContentType(record),
      sizeBytes: record.sizeBytes ?? -1,
      sha256: sha256 ?? '',
    };
    const problem = attachmentProblem(attachment);
    if (problem) return { ok: false, code: 'attachment_unreadable', message: `Attachment ${fileId} cannot be sent: ${problem}` };
    attachments.push(attachment);
    totalBytes += attachment.sizeBytes;
    if (totalBytes > MAX_ATTACHMENTS_BYTES) {
      return { ok: false, code: 'attachments_too_large', message: `Attachments carry at most ${MAX_ATTACHMENTS_BYTES} bytes together` };
    }
  }
  return { ok: true, value: attachments };
}

/** An attachment whose file record is gone, so the approval no longer matches anything that can be sent; null when all are stored. */
export async function missingAttachment(client: DynamoDBDocumentClient, item: EmailQueueItem): Promise<{ code: string; message: string } | null> {
  for (const attachment of item.content.attachments) {
    const record = await getFile(client, attachment.fileId);
    if (!record) return { code: 'attachment_missing', message: `Attachment ${attachment.name} is no longer stored; no email was sent.` };
  }
  return null;
}

/** The bytes of an item's attachments, each checked against the hash its approval saw; any mismatch sends nothing. */
export async function loadAttachments(client: DynamoDBDocumentClient, item: EmailQueueItem): Promise<AttachmentOutcome<MimeAttachment[]>> {
  const files: MimeAttachment[] = [];
  for (const attachment of item.content.attachments) {
    const record = await getFile(client, attachment.fileId);
    const bytes = record ? await readAttachmentBytes(record).catch(() => null) : null;
    if (!bytes) return { ok: false, code: 'attachment_unavailable', message: `Attachment ${attachment.name} could not be read; no email was sent.` };
    if (createHash('sha256').update(bytes).digest('hex') !== attachment.sha256) {
      return { ok: false, code: 'attachment_changed', message: `Attachment ${attachment.name} no longer matches the reviewed file; edit the email to attach it again. No email was sent.` };
    }
    files.push({ filename: attachment.name, contentType: attachment.contentType, content: bytes });
  }
  return { ok: true, value: files };
}
