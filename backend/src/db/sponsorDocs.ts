import { projectDocumentEvent, stripDerivedDocumentFields, type DocumentEventMetadata } from '../sponsorDocs/eventMetadata';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

import { TABLE_ARTIFACTS, TABLE_SESSIONS } from './tableNames';
import { transactWrite } from './transactWrite';
import {
  defaultContentForTemplate,
  getSponsorDocTemplate,
  sanitizeTemplateContent,
  sponsorDocTemplateFieldKeys,
  validateSubmittedContent,
  SponsorDocValidationError,
  type SponsorDocTemplateKey,
} from '../sponsorDocs/templates';
import type { SponsorDocEmailDelivery } from '../sponsorDocs/emailDelivery';

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_CHAR_COUNT = 16; // 16 * 5 bits = 80 bits of entropy
export const SPONSOR_DOC_RATE_WINDOW_SECONDS = 900; // 15 minutes
export const SPONSOR_DOC_MAX_FAILED_ATTEMPTS = 5;

export type SponsorDocActorKind = 'sponsor' | 'staff';
export type SponsorDocStatus = 'draft' | 'submitted';

export interface SponsorDocSummary {
  eventMetadata?: DocumentEventMetadata;
  id: string;
  cardId: string;
  template: SponsorDocTemplateKey;
  title: string;
  sponsorName: string | null;
  publicationDate: string | null;
  linkType: string;
  status: SponsorDocStatus;
  submittedAt: string | null;
  lastEditedAt: string;
  lastEditedBy: SponsorDocActorKind;
  lastEditedByName: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  emailDelivery?: SponsorDocEmailDelivery | null;
}

export interface SponsorDoc extends SponsorDocSummary {
  submittedBy: SponsorDocActorKind | null;
  lastEditedByUserId: string | null;
  createdBy: string;
  content: Record<string, string>;
}

export interface SponsorDocRevisionSnapshot {
  title: string;
  sponsorName: string | null;
  publicationDate: string | null;
  template: SponsorDocTemplateKey;
  status: SponsorDocStatus;
  content: Record<string, string>;
}

export interface SponsorDocRevision {
  docId: string;
  revision: number;
  docVersion: number;
  beforeVersion: number;
  createdAt: string;
  actorKind: SponsorDocActorKind;
  actorUserId: string | null;
  actorName: string | null;
  before: SponsorDocRevisionSnapshot;
  after: SponsorDocRevisionSnapshot;
}

export class SponsorDocVersionConflict extends Error {}

type StoredSponsorDocRevision = Omit<SponsorDocRevision, 'before' | 'after'> & {
  PK: string;
  SK: string;
  before?: SponsorDocRevisionSnapshot;
  after?: SponsorDocRevisionSnapshot;
};

// Stay below the 400 KiB item limit, leaving room for DynamoDB's map overhead.
const MAX_INLINE_REVISION_BYTES = 380 * 1024;
const REVISION_SNAPSHOT_SIDES = ['before', 'after'] as const;

interface StoredSponsorDoc extends SponsorDoc {
  PK: string;
  SK: string;
  accessCodeHash: string;
  accessCodeCiphertext: string;
}

export function sponsorDocKey(id: string): { PK: string; SK: string } {
  return { PK: `SPONSOR_DOC#${id}`, SK: `SPONSOR_DOC#${id}` };
}

export function cardSponsorDocIndexKey(cardId: string, id: string): { PK: string; SK: string } {
  return { PK: `CARD_SPONSOR_DOCS#${cardId}`, SK: `SPONSOR_DOC#${id}` };
}

export function sponsorDocRevisionPk(docId: string): string {
  return `SPONSOR_DOC_REV#${docId}`;
}

export function sponsorDocRevisionKey(docId: string, revision: number): { PK: string; SK: string } {
  return {
    PK: sponsorDocRevisionPk(docId),
    SK: `REV#${String(revision).padStart(8, '0')}`,
  };
}

function revisionSnapshotKey(docId: string, revision: number, side: 'before' | 'after') {
  return {
    PK: `SPONSOR_DOC_REV_SNAPSHOT#${docId}`,
    SK: `${sponsorDocRevisionKey(docId, revision).SK}#${side}`,
  };
}

function snapshotForRevision(doc: SponsorDoc): SponsorDocRevisionSnapshot {
  return {
    title: doc.title,
    sponsorName: doc.sponsorName,
    publicationDate: doc.publicationDate,
    template: doc.template,
    status: doc.status,
    content: { ...(doc.content || {}) },
  };
}

export function computeSponsorDocChangedFields(
  before: SponsorDocRevisionSnapshot,
  after: SponsorDocRevisionSnapshot,
): string[] {
  const changed: string[] = [];
  for (const key of ['title', 'sponsorName', 'publicationDate', 'template', 'status'] as const) {
    if ((before[key] ?? null) !== (after[key] ?? null)) {
      changed.push(key);
    }
  }
  const contentKeys = new Set([
    ...Object.keys(before.content || {}),
    ...Object.keys(after.content || {}),
  ]);
  for (const key of contentKeys) {
    if (String(before.content?.[key] ?? '') !== String(after.content?.[key] ?? '')) {
      changed.push(key);
    }
  }
  return changed;
}

async function hydrateSponsorDocRevision(
  client: DynamoDBDocumentClient,
  item: StoredSponsorDocRevision,
): Promise<SponsorDocRevision> {
  const { PK: _pk, SK: _sk, before, after, ...revision } = item;
  if (before && after) return { ...revision, before, after };

  const snapshots = await Promise.all(REVISION_SNAPSHOT_SIDES.map(async (side) => {
    const result = await client.send(new GetCommand({
      TableName: TABLE_ARTIFACTS,
      Key: revisionSnapshotKey(item.docId, item.revision, side),
      ConsistentRead: true,
    }));
    const snapshot = result.Item?.snapshot as SponsorDocRevisionSnapshot | undefined;
    if (!snapshot) throw new Error(`Missing ${side} snapshot for sponsor doc revision ${item.revision}`);
    return snapshot;
  }));
  return { ...revision, before: snapshots[0], after: snapshots[1] };
}

export function normalizeSponsorDocCode(raw: string): string {
  return String(raw || '').toUpperCase().replace(/[\s-]+/g, '');
}

function hashAccessCode(normalizedCode: string): Buffer {
  return createHash('sha256').update(`sponsor-doc-code-v1:${normalizedCode}`).digest();
}

export function generateSponsorDocAccessCode(): {
  code: string;
  normalized: string;
  hashHex: string;
} {
  const bytes = randomBytes(CODE_CHAR_COUNT);
  let chars = '';
  for (let i = 0; i < CODE_CHAR_COUNT; i += 1) {
    chars += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  const formatted = `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
  return {
    code: formatted,
    normalized: chars,
    hashHex: hashAccessCode(chars).toString('hex'),
  };
}

function encryptionKeyForDoc(docId: string): Buffer {
  const secret = process.env.WORK_ENGINE_PORTAL_SECRET
    || process.env.PORTAL_SESSION_SECRET
    || 'dataops-sponsor-doc-local-key';
  return createHash('sha256').update(`sponsor-doc-cipher-v1:${secret}:${docId}`).digest();
}

export function encryptSponsorDocAccessCode(docId: string, formattedCode: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKeyForDoc(docId), iv);
  const encrypted = Buffer.concat([cipher.update(formattedCode, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

const encryptAccessCode = encryptSponsorDocAccessCode;

export function decryptSponsorDocAccessCode(docId: string, ciphertext: string | undefined): string | null {
  if (!ciphertext || typeof ciphertext !== 'string') return null;
  const parts = ciphertext.split(':');
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const data = Buffer.from(parts[2], 'hex');
    const decipher = createDecipheriv('aes-256-gcm', encryptionKeyForDoc(docId), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf-8');
  } catch {
    return null;
  }
}

/**
 * Constant-time comparison of a candidate access code against the stored SHA-256 digest.
 */
export function verifySponsorDocCodeConstantTime(candidateRaw: string, expectedHashHex: string): boolean {
  const normalized = normalizeSponsorDocCode(candidateRaw);
  const candidateDigest = hashAccessCode(normalized);
  const expectedDigest = Buffer.from(String(expectedHashHex || ''), 'hex');
  if (expectedDigest.length !== candidateDigest.length) {
    timingSafeEqual(candidateDigest, candidateDigest);
    return false;
  }
  const matches = timingSafeEqual(candidateDigest, expectedDigest);
  const validFormat = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8,32}$/.test(normalized);
  return matches && validFormat;
}

function toSummary(doc: SponsorDoc): SponsorDocSummary {
  return {
    id: doc.id,
    cardId: doc.cardId,
    template: doc.template,
    title: doc.title,
    ...(doc.eventMetadata ? { eventMetadata: doc.eventMetadata } : {}),
    sponsorName: doc.sponsorName,
    publicationDate: doc.publicationDate,
    linkType: doc.linkType,
    status: doc.status,
    submittedAt: doc.submittedAt,
    lastEditedAt: doc.lastEditedAt,
    lastEditedBy: doc.lastEditedBy,
    lastEditedByName: doc.lastEditedByName,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    version: doc.version,
    ...(doc.emailDelivery ? { emailDelivery: doc.emailDelivery } : {}),
  };
}

function cleanSponsorDoc(item: Record<string, unknown> | undefined): {
  doc: SponsorDoc;
  accessCodeHash: string;
  accessCodeCiphertext: string;
} | null {
  if (!item) return null;
  const {
    PK,
    SK,
    accessCodeHash,
    accessCodeCiphertext,
    ...rest
  } = item as unknown as StoredSponsorDoc;
  return {
    doc: rest,
    accessCodeHash: String(accessCodeHash || ''),
    accessCodeCiphertext: String(accessCodeCiphertext || ''),
  };
}

export interface CreateSponsorDocInput {
  /** Internal durable orchestration identity. */
  id?: string;
  cardId: string;
  template: SponsorDocTemplateKey;
  title: string;
  sponsorName?: string | null;
  publicationDate?: string | null;
  linkType?: string;
  content?: Record<string, unknown>;
  createdBy: string;
  createdByName?: string | null;
}

export async function createSponsorDoc(
  client: DynamoDBDocumentClient,
  input: CreateSponsorDocInput,
): Promise<{ doc: SponsorDoc; accessCode: string }> {
  const id = input.id || `sdoc-${randomBytes(8).toString('hex')}`;
  if (input.id) {
    const prior = await getSponsorDocWithAuthMaterial(client, id);
    if (prior) {
      if (prior.doc.cardId !== input.cardId || prior.doc.template !== input.template) throw new Error('Document identity belongs to another Card or type');
      const accessCode = decryptSponsorDocAccessCode(id, prior.accessCodeCiphertext);
      if (!accessCode) throw new Error('Saved guest document access code is unavailable');
      await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: { ...cardSponsorDocIndexKey(prior.doc.cardId, id), ...stripDerivedDocumentFields(toSummary(prior.doc)) } }));
      return { doc: prior.doc, accessCode };
    }
  }
  const now = new Date().toISOString();
  const generated = generateSponsorDocAccessCode();
  const ciphertext = encryptAccessCode(id, generated.code);
  const content = input.content
    ? sanitizeTemplateContent(input.template, input.content)
    : defaultContentForTemplate(input.template);
  const defaultLinkType = getSponsorDocTemplate(input.template).defaultLinkType;

  const doc: SponsorDoc = await projectDocumentEvent(client, {
    id,
    cardId: input.cardId,
    template: input.template,
    title: input.title.trim(),
    sponsorName: input.sponsorName?.trim() || null,
    publicationDate: input.publicationDate?.trim() || null,
    linkType: (input.linkType || defaultLinkType).trim(),
    status: 'draft',
    submittedAt: null,
    submittedBy: null,
    content,
    lastEditedAt: now,
    lastEditedBy: 'staff',
    lastEditedByUserId: input.createdBy,
    lastEditedByName: input.createdByName || null,
    createdBy: input.createdBy,
    createdAt: now,
    updatedAt: now,
    version: 1,
  } satisfies SponsorDoc);

  const primaryItem = {
    ...sponsorDocKey(id),
    ...stripDerivedDocumentFields(doc),
    accessCodeHash: generated.hashHex,
    accessCodeCiphertext: ciphertext,
  };
  const indexItem = {
    ...cardSponsorDocIndexKey(doc.cardId, id),
    ...stripDerivedDocumentFields(toSummary(doc)),
  };

  await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: primaryItem, ...(input.id ? { ConditionExpression: 'attribute_not_exists(PK)' } : {}) }));
  await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: indexItem }));

  return { doc, accessCode: generated.code };
}

export async function getSponsorDocWithAuthMaterial(
  client: DynamoDBDocumentClient,
  id: string,
): Promise<{
  doc: SponsorDoc;
  accessCodeHash: string;
  accessCodeCiphertext: string;
} | null> {
  const res = await client.send(
    new GetCommand({
      TableName: TABLE_ARTIFACTS,
      Key: sponsorDocKey(id),
      ConsistentRead: true,
    }),
  );
  return cleanSponsorDoc(res.Item as Record<string, unknown> | undefined);
}

export async function getSponsorDoc(
  client: DynamoDBDocumentClient,
  id: string,
): Promise<SponsorDoc | null> {
  const loaded = await getSponsorDocWithAuthMaterial(client, id);
  return loaded ? projectDocumentEvent(client, loaded.doc) : null;
}

export interface UpdateSponsorDocInput {
  title?: string;
  sponsorName?: string | null;
  publicationDate?: string | null;
  content?: Record<string, unknown>;
  /** Staff only: switch the document type, carrying over shared fields. */
  template?: SponsorDocTemplateKey;
  status?: SponsorDocStatus;
  actorKind: SponsorDocActorKind;
  actorUserId?: string | null;
  actorName?: string | null;
}

export async function updateSponsorDoc(
  client: DynamoDBDocumentClient,
  id: string,
  input: UpdateSponsorDocInput,
): Promise<SponsorDoc | null> {
  const loaded = await getSponsorDocWithAuthMaterial(client, id);
  if (!loaded) return null;
  const { accessCodeHash, accessCodeCiphertext } = loaded;
  const doc = await projectDocumentEvent(client, loaded.doc);
  if (doc.eventMetadata && (input.title !== undefined || input.publicationDate !== undefined)) {
    throw new SponsorDocValidationError({ eventMetadata: 'Event document title and date are derived from the Card and cannot be edited.' });
  }
  const now = new Date().toISOString();

  const nextStatus: SponsorDocStatus = input.status !== undefined ? input.status : doc.status;
  let submittedAt = doc.submittedAt;
  let submittedBy = doc.submittedBy;
  if (nextStatus === 'submitted' && doc.status !== 'submitted') {
    submittedAt = now;
    submittedBy = input.actorKind;
  } else if (nextStatus === 'draft') {
    submittedAt = null;
    submittedBy = null;
  }

  const nextTemplate = input.actorKind === 'staff' && input.template ? input.template : doc.template;
  let nextContent: Record<string, string>;
  if (nextTemplate !== doc.template) {
    const carried: Record<string, unknown> = { ...loaded.doc.content, ...(input.content || {}) };
    // Carry only fields the next template defines; non-empty values with no
    // place in the new form are rejected below instead of silently dropped.
    const known = sponsorDocTemplateFieldKeys(nextTemplate);
    const carryable = Object.fromEntries(Object.entries(carried).filter(([fieldKey]) => known.has(fieldKey)));
    nextContent = sanitizeTemplateContent(nextTemplate, carryable, defaultContentForTemplate(nextTemplate));
    const dropped = Object.entries(carried)
      .filter(([key, value]) => !Object.hasOwn(nextContent, key) && String(value ?? '').trim());
    if (dropped.length) {
      throw new SponsorDocValidationError(Object.fromEntries(dropped.map(([key]) => [
        key, `${key} has no place in the ${getSponsorDocTemplate(nextTemplate).shortLabel} form; clear it before switching.`,
      ])));
    }
  } else {
    nextContent = input.content
      ? sanitizeTemplateContent(doc.template, input.content, doc.content, { includeInternal: input.actorKind === 'staff' })
      : doc.content;
  }

  if (nextStatus === 'submitted') validateSubmittedContent(nextTemplate, nextContent);
  const defaultLinkType = getSponsorDocTemplate(nextTemplate).defaultLinkType;
  const linkType = (nextTemplate !== doc.template && doc.linkType === getSponsorDocTemplate(doc.template).defaultLinkType)
    || ((nextTemplate === 'podcast' || nextTemplate === 'webinar' || nextTemplate === 'workshop') && doc.linkType === 'Sponsorship document')
    ? defaultLinkType
    : doc.linkType;

  const updated: SponsorDoc = await projectDocumentEvent(client, {
    ...doc,
    template: nextTemplate,
    linkType,
    title: input.title !== undefined && input.title.trim() ? input.title.trim() : doc.title,
    sponsorName: input.sponsorName !== undefined ? (input.sponsorName?.trim() || null) : doc.sponsorName,
    publicationDate: input.publicationDate !== undefined ? (input.publicationDate?.trim() || null) : doc.publicationDate,
    status: nextStatus,
    submittedAt,
    submittedBy,
    content: nextContent,
    lastEditedAt: now,
    lastEditedBy: input.actorKind,
    lastEditedByUserId: input.actorKind === 'staff' ? (input.actorUserId || null) : null,
    lastEditedByName: input.actorKind === 'staff' ? (input.actorName || null) : 'Sponsor',
    updatedAt: now,
    version: (doc.version || 1) + 1,
  });

  const primaryItem = {
    ...sponsorDocKey(id),
    ...stripDerivedDocumentFields(updated),
    accessCodeHash,
    accessCodeCiphertext,
  };
  const indexItem = {
    ...cardSponsorDocIndexKey(updated.cardId, id),
    ...stripDerivedDocumentFields(toSummary(updated)),
  };

  const latestRevision = await getLatestStoredSponsorDocRevision(client, id);
  const nextRevision = (latestRevision?.revision || 0) + 1;
  const { before, after, ...revisionItem } = {
    ...sponsorDocRevisionKey(id, nextRevision),
    docId: id,
    revision: nextRevision,
    docVersion: updated.version,
    beforeVersion: doc.version || 1,
    createdAt: now,
    actorKind: input.actorKind,
    actorUserId: updated.lastEditedByUserId,
    actorName: updated.lastEditedByName,
    before: snapshotForRevision(doc),
    after: snapshotForRevision(updated),
  } satisfies SponsorDocRevision & { PK: string; SK: string };

  const snapshots = { before, after };
  const inlineRevision = Buffer.byteLength(JSON.stringify({ ...revisionItem, ...snapshots })) <= MAX_INLINE_REVISION_BYTES;
  try {
    await transactWrite(client, [
      { Put: {
        TableName: TABLE_ARTIFACTS,
        Item: primaryItem,
        ConditionExpression: 'attribute_exists(PK) AND (#version = :version OR attribute_not_exists(#version))',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':version': doc.version || 1 },
      } },
      { Put: { TableName: TABLE_ARTIFACTS, Item: indexItem } },
      { Put: {
        TableName: TABLE_ARTIFACTS,
        Item: inlineRevision ? { ...revisionItem, ...snapshots } : revisionItem,
        ConditionExpression: 'attribute_not_exists(PK)',
      } },
      ...(inlineRevision ? [] : REVISION_SNAPSHOT_SIDES).map((side) => ({
        Put: {
          TableName: TABLE_ARTIFACTS,
          Item: { ...revisionSnapshotKey(id, nextRevision, side), snapshot: snapshots[side] },
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      })),
    ]);
  } catch (error) {
    const cancellation = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
    if (cancellation.name === 'TransactionCanceledException'
      && cancellation.CancellationReasons?.some(({ Code }) => Code === 'ConditionalCheckFailed')) {
      throw new SponsorDocVersionConflict('The document changed while saving. Reload and retry.');
    }
    throw error;
  }

  return updated;
}

export async function setSponsorDocEmailDelivery(
  client: DynamoDBDocumentClient,
  id: string,
  emailDelivery: SponsorDocEmailDelivery | null,
): Promise<SponsorDoc | null> {
  const loaded = await getSponsorDocWithAuthMaterial(client, id);
  if (!loaded) return null;
  const { doc, accessCodeHash, accessCodeCiphertext } = loaded;
  // `null` clears the record: the document then holds no email delivery.
  const { emailDelivery: _previous, ...rest } = doc;
  const updated: SponsorDoc = emailDelivery ? { ...rest, emailDelivery } : rest;
  const primaryItem: StoredSponsorDoc = {
    ...sponsorDocKey(id),
    ...updated,
    accessCodeHash,
    accessCodeCiphertext,
  };
  const indexItem = {
    ...cardSponsorDocIndexKey(updated.cardId, id),
    ...toSummary(updated),
  };
  await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: primaryItem }));
  await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: indexItem }));
  return updated;
}

export async function rotateSponsorDocAccessCode(
  client: DynamoDBDocumentClient,
  id: string,
): Promise<{ doc: SponsorDoc; accessCode: string } | null> {
  const loaded = await getSponsorDocWithAuthMaterial(client, id);
  if (!loaded) return null;
  const doc = await projectDocumentEvent(client, loaded.doc);
  const generated = generateSponsorDocAccessCode();
  const ciphertext = encryptAccessCode(id, generated.code);
  const now = new Date().toISOString();
  const updated: SponsorDoc = {
    ...doc,
    updatedAt: now,
    version: (doc.version || 1) + 1,
  };

  const primaryItem = {
    ...sponsorDocKey(id),
    ...stripDerivedDocumentFields(updated),
    accessCodeHash: generated.hashHex,
    accessCodeCiphertext: ciphertext,
  };
  const indexItem = {
    ...cardSponsorDocIndexKey(updated.cardId, id),
    ...stripDerivedDocumentFields(toSummary(updated)),
  };

  await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: primaryItem }));
  await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: indexItem }));

  return { doc: updated, accessCode: generated.code };
}

async function getLatestStoredSponsorDocRevision(
  client: DynamoDBDocumentClient,
  docId: string,
): Promise<StoredSponsorDocRevision | undefined> {
  const res = await client.send(
    new QueryCommand({
      TableName: TABLE_ARTIFACTS,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': sponsorDocRevisionPk(docId) },
      ScanIndexForward: false,
      Limit: 1,
      ConsistentRead: true,
    }),
  );
  return res.Items?.[0] as StoredSponsorDocRevision | undefined;
}

export async function getLatestSponsorDocRevision(client: DynamoDBDocumentClient, docId: string): Promise<SponsorDocRevision | null> {
  const latest = await getLatestStoredSponsorDocRevision(client, docId);
  return latest ? hydrateSponsorDocRevision(client, latest) : null;
}

export async function getSponsorDocRevision(
  client: DynamoDBDocumentClient,
  docId: string,
  revision: number,
): Promise<SponsorDocRevision | null> {
  const res = await client.send(
    new GetCommand({
      TableName: TABLE_ARTIFACTS,
      Key: sponsorDocRevisionKey(docId, revision),
      ConsistentRead: true,
    }),
  );
  return res.Item ? hydrateSponsorDocRevision(client, res.Item as StoredSponsorDocRevision) : null;
}

async function listStoredSponsorDocRevisions(
  client: DynamoDBDocumentClient,
  docId: string,
): Promise<StoredSponsorDocRevision[]> {
  const revisions: StoredSponsorDocRevision[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: TABLE_ARTIFACTS,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': sponsorDocRevisionPk(docId) },
        ScanIndexForward: false,
        ConsistentRead: true,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    revisions.push(...(page.Items || []) as StoredSponsorDocRevision[]);
    exclusiveStartKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  return revisions;
}

export async function listSponsorDocRevisions(client: DynamoDBDocumentClient, docId: string): Promise<SponsorDocRevision[]> {
  const rows = await listStoredSponsorDocRevisions(client, docId);
  return Promise.all(rows.map((row) => hydrateSponsorDocRevision(client, row)));
}

export async function deleteSponsorDoc(
  client: DynamoDBDocumentClient,
  id: string,
): Promise<SponsorDoc | null> {
  const loaded = await getSponsorDocWithAuthMaterial(client, id);
  if (!loaded) return null;
  const doc = await projectDocumentEvent(client, loaded.doc);
  await client.send(new DeleteCommand({ TableName: TABLE_ARTIFACTS, Key: sponsorDocKey(id) }));
  await client.send(
    new DeleteCommand({ TableName: TABLE_ARTIFACTS, Key: cardSponsorDocIndexKey(doc.cardId, id) }),
  );
  const revisions = await listStoredSponsorDocRevisions(client, id);
  for (const rev of revisions) {
    if (!rev.before || !rev.after) {
      for (const side of REVISION_SNAPSHOT_SIDES) {
        await client.send(new DeleteCommand({ TableName: TABLE_ARTIFACTS, Key: revisionSnapshotKey(id, rev.revision, side) }));
      }
    }
    await client.send(
      new DeleteCommand({ TableName: TABLE_ARTIFACTS, Key: sponsorDocRevisionKey(id, rev.revision) }),
    );
  }
  return doc;
}

export async function listSponsorDocSummariesByCardId(
  client: DynamoDBDocumentClient,
  cardId: string,
): Promise<SponsorDocSummary[]> {
  if (!cardId) return [];
  const res = await client.send(
    new QueryCommand({
      TableName: TABLE_ARTIFACTS,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: {
        ':pk': `CARD_SPONSOR_DOCS#${cardId}`,
      },
    }),
  );
  const items = (res.Items || []) as Array<Record<string, unknown>>;
  const summaries = items
    .map((item) => {
      const { PK, SK, ...summary } = item;
      return summary as unknown as SponsorDocSummary;
    })
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  const result: SponsorDocSummary[] = [];
  for (const doc of summaries) result.push(await projectDocumentEvent(client, doc));
  return result;
}

export async function listAllSponsorDocSummaries(
  client: DynamoDBDocumentClient,
): Promise<SponsorDocSummary[]> {
  const summaries: SponsorDocSummary[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(
      new ScanCommand({
        TableName: TABLE_ARTIFACTS,
        FilterExpression: 'begins_with(PK, :prefix)',
        ExpressionAttributeValues: { ':prefix': 'CARD_SPONSOR_DOCS#' },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    for (const item of page.Items || []) {
      const { PK, SK, ...summary } = item as Record<string, unknown>;
      summaries.push(summary as unknown as SponsorDocSummary);
    }
    exclusiveStartKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  const result: SponsorDocSummary[] = [];
  for (const doc of summaries) result.push(await projectDocumentEvent(client, doc));
  return result.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

// ── Access Code Rate Limiting (stored in TABLE_SESSIONS with TTL) ─────────────

function rateLimitKey(docId: string, requestIp: string): { PK: string; SK: string } {
  const ipHash = createHash('sha256')
    .update(`sponsor-doc-rate:${requestIp || 'unknown'}`)
    .digest('hex')
    .slice(0, 24);
  const key = `SPONSORDOC_RATE#${docId}#${ipHash}`;
  return { PK: key, SK: key };
}

export interface SponsorDocRateLimitStatus {
  allowed: boolean;
  attempts: number;
  retryAfterSeconds: number;
}

export async function checkSponsorDocRateLimit(
  client: DynamoDBDocumentClient,
  docId: string,
  requestIp: string,
  now = new Date(),
): Promise<SponsorDocRateLimitStatus> {
  const key = rateLimitKey(docId, requestIp);
  const res = await client.send(
    new GetCommand({
      TableName: TABLE_SESSIONS,
      Key: key,
      ConsistentRead: true,
    }),
  );
  const item = res.Item as Record<string, unknown> | undefined;
  if (!item) {
    return { allowed: true, attempts: 0, retryAfterSeconds: 0 };
  }
  const expiresMs = Date.parse(String(item.windowExpiresAt || ''));
  const attempts = Number(item.attempts || 0);
  if (Number.isNaN(expiresMs) || expiresMs <= now.getTime()) {
    return { allowed: true, attempts: 0, retryAfterSeconds: 0 };
  }
  if (attempts >= SPONSOR_DOC_MAX_FAILED_ATTEMPTS) {
    const retryAfterSeconds = Math.max(1, Math.ceil((expiresMs - now.getTime()) / 1000));
    return { allowed: false, attempts, retryAfterSeconds };
  }
  return { allowed: true, attempts, retryAfterSeconds: 0 };
}

export async function recordSponsorDocFailedAttempt(
  client: DynamoDBDocumentClient,
  docId: string,
  requestIp: string,
  now = new Date(),
): Promise<SponsorDocRateLimitStatus> {
  const key = rateLimitKey(docId, requestIp);
  const current = await checkSponsorDocRateLimit(client, docId, requestIp, now);
  const nextAttempts = current.attempts + 1;
  const windowExpiresAt = new Date(now.getTime() + SPONSOR_DOC_RATE_WINDOW_SECONDS * 1000).toISOString();
  const ttl = Math.floor((now.getTime() + SPONSOR_DOC_RATE_WINDOW_SECONDS * 1000) / 1000);

  await client.send(
    new PutCommand({
      TableName: TABLE_SESSIONS,
      Item: {
        ...key,
        docId,
        attempts: nextAttempts,
        windowExpiresAt,
        ttl,
        updatedAt: now.toISOString(),
      },
    }),
  );

  const allowed = nextAttempts < SPONSOR_DOC_MAX_FAILED_ATTEMPTS;
  return {
    allowed,
    attempts: nextAttempts,
    retryAfterSeconds: allowed ? 0 : SPONSOR_DOC_RATE_WINDOW_SECONDS,
  };
}

export async function clearSponsorDocRateLimit(
  client: DynamoDBDocumentClient,
  docId: string,
  requestIp: string,
): Promise<void> {
  const key = rateLimitKey(docId, requestIp);
  await client.send(new DeleteCommand({ TableName: TABLE_SESSIONS, Key: key }));
}
