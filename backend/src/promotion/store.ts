import { randomUUID } from 'node:crypto';
/**
 * Promotion plan storage: one `PROMO` partition of the marketing table holds
 * every occasion record, unit and playbook, so one Query reads the whole plan.
 * Every write is conditional on the stored version.
 */
import { DeleteCommand, PutCommand, QueryCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_MARKETING } from '../db/tableNames';
import { transactWrite } from '../db/transactWrite';
import type { PromoFeedback } from './feedback';
import {
  PromotionError,
  UNASSIGNED_TYPEFULLY_OCCASION,
  berlinToday,
  strip,
  unitVersions,
  withApprovalFields,
  withScheduleMode,
  type PromoImage,
  type PromoOccasion,
  type PromoPlaybook,
  type PromoTypefully,
  type PromoUnit,
} from './model';
import type { TypefullyIgnored } from './typefullyMatch';

const PK = 'PROMO';
const unitSk = (id: string) => `UNIT#${id}`;
const occasionSk = (key: string) => `OCCASION#${key}`;
const playbookSk = (id: string) => `PLAYBOOK#${id}`;
const ignoredSk = (socialSetId: string, draftId: string) => `TYPEFULLY_IGNORED#${socialSetId}#${draftId}`;
const syncStateSk = (socialSetId: string) => `TYPEFULLY_SYNC_STATE#${socialSetId}`;
const SYNC_LEASE_SK = 'TYPEFULLY_SYNC_LEASE';

export interface TypefullySyncState {
  socialSetId: string;
  cursorUpdatedAt?: string;
  repairCursorDraftId?: string;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  consecutiveFailures: number;
  nextRetryAt?: string;
  lastCounts?: {
    checked: number;
    updated: number;
    imported: number;
    published: number;
    conflicts: number;
    missing: number;
    deferred?: number;
    detailFetches?: number;
  };
}

export interface PromotionRecords {
  units: PromoUnit[];
  occasions: PromoOccasion[];
  playbooks: PromoPlaybook[];
  /** Typefully drafts a person said are not in DataOps; the sync stops asking about them. */
  ignoredDrafts: TypefullyIgnored[];
}

function clean<T>(item: Record<string, unknown>): T {
  const { PK: _pk, SK: _sk, syncLease: _lease, syncLeaseUntil: _leaseUntil, ...rest } = item;
  return rest as T;
}

// Removed once the one-time deployment migration has converted the stored rows.
function withOrderedImages(item: Record<string, unknown>): PromoUnit {
  type ImageMedia = NonNullable<PromoTypefully['imageMedia']>;
  type StoredTypefully = Omit<PromoTypefully, 'imageMedia'> & { imageMedia?: ImageMedia | ImageMedia[number] };
  const { image, typefully, ...unit } = clean<Omit<PromoUnit, 'typefully'> & {
    image?: PromoImage;
    typefully?: StoredTypefully;
  }>(item);
  if (image && !unit.images) unit.images = [image];
  if (!typefully) return unit;
  const { imageMedia, ...link } = typefully;
  return { ...unit, typefully: { ...link, ...(imageMedia ? { imageMedia: Array.isArray(imageMedia) ? imageMedia : [imageMedia] } : {}) } };
}

/** Convert the old image and Typefully receipt in one conditional write per unit. */
export async function migratePromotionImages(client: DynamoDBDocumentClient): Promise<{ migrated: number }> {
  let migrated = 0;
  let cursor: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new QueryCommand({
      TableName: TABLE_MARKETING,
      ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      FilterExpression: 'attribute_exists(#image) OR attribute_type(#typefully.imageMedia, :map)',
      ExpressionAttributeNames: { '#image': 'image', '#typefully': 'typefully' },
      ExpressionAttributeValues: { ':pk': PK, ':prefix': 'UNIT#', ':map': 'M' },
      ...(cursor ? { ExclusiveStartKey: cursor } : {}),
    }));
    for (const item of page.Items || []) {
      const unit = withOrderedImages(item);
      await putVersioned(client, unitSk(unit.id), { ...unit, version: unit.version + 1 });
      migrated += 1;
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return { migrated };
}

/** A unit as the API serves it: always with its copy history and scheduleMode. */
function cleanUnit(item: Record<string, unknown>): PromoUnit {
  const unit = withOrderedImages(item);
  return withScheduleMode(withApprovalFields({ ...unit, versions: unitVersions(unit) }));
}

export async function loadPromotion(client: DynamoDBDocumentClient): Promise<PromotionRecords> {
  const records: PromotionRecords = { units: [], occasions: [], playbooks: [], ignoredDrafts: [] };
  let cursor: Record<string, unknown> | undefined;
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: TABLE_MARKETING,
        ConsistentRead: true,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': PK },
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    for (const item of page.Items || []) {
      const sk = String(item.SK);
      if (sk.startsWith('UNIT#')) records.units.push(cleanUnit(item));
      else if (sk.startsWith('OCCASION#')) records.occasions.push(clean(item));
      else if (sk.startsWith('PLAYBOOK#')) records.playbooks.push(clean(item));
      else if (sk.startsWith('TYPEFULLY_IGNORED#')) records.ignoredDrafts.push(clean(item));
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return records;
}

async function getItem<T>(client: DynamoDBDocumentClient, sk: string, read = clean<T>): Promise<T | null> {
  const page = await client.send(
    new QueryCommand({
      TableName: TABLE_MARKETING,
      ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND SK = :sk',
      ExpressionAttributeValues: { ':pk': PK, ':sk': sk },
    }),
  );
  const item = page.Items?.[0];
  return item ? read(item) : null;
}

export const getUnit = (client: DynamoDBDocumentClient, id: string) => getItem<PromoUnit>(client, unitSk(id), cleanUnit);
export const getOccasion = (client: DynamoDBDocumentClient, key: string) => getItem<PromoOccasion>(client, occasionSk(key));
export const getPlaybook = (client: DynamoDBDocumentClient, id: string) => getItem<PromoPlaybook>(client, playbookSk(id));

const conflict = () => new PromotionError(409, 'version_conflict', 'This record changed; reload and try again');

/** The Put of `record` if the stored row is still at `record.version - 1` (absent for version 1). */
function versionedPut(sk: string, record: { version: number }, lease?: string) {
  const previous = record.version - 1;
  return {
    TableName: TABLE_MARKETING,
    Item: { PK, SK: sk, ...record },
    ...(previous === 0
      ? { ConditionExpression: 'attribute_not_exists(PK)' }
      : {
          ConditionExpression: '#version = :version' + (sk.startsWith('UNIT#') ? leaseCondition(lease) : ''),
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':version': previous, ...(sk.startsWith('UNIT#') ? leaseValues(lease) : {}) },
        }),
  };
}

async function putVersioned(client: DynamoDBDocumentClient, sk: string, record: { version: number }, lease?: string): Promise<void> {
  try {
    await client.send(new PutCommand(versionedPut(sk, record, lease)));
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') throw conflict();
    throw error;
  }
}

/**
 * Save a unit and the feedback entry its change leaves in one transaction:
 * the feedback is never lost to a unit write that succeeded, and never
 * logged for one that failed.
 */
async function putUnitWithFeedback(client: DynamoDBDocumentClient, unit: PromoUnit, feedback: PromoFeedback, lease?: string): Promise<void> {
  try {
    await transactWrite(client, [
      { Put: versionedPut(unitSk(unit.id), unit, lease) },
      { Put: { TableName: TABLE_MARKETING, Item: feedbackItem(feedback), ConditionExpression: 'attribute_not_exists(PK)' } },
    ]);
  } catch (error) {
    const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
    if ((error as Error).name === 'TransactionCanceledException' && reasons?.[0]?.Code === 'ConditionalCheckFailed') throw conflict();
    throw error;
  }
}

async function deleteVersioned(client: DynamoDBDocumentClient, sk: string, version: number, lease?: string): Promise<void> {
  try {
    await client.send(
      new DeleteCommand({
        TableName: TABLE_MARKETING,
        Key: { PK, SK: sk },
        ConditionExpression: '#version = :version' + (sk.startsWith('UNIT#') ? leaseCondition(lease) : ''),
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':version': version, ...(sk.startsWith('UNIT#') ? leaseValues(lease) : {}) },
      }),
    );
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') throw conflict();
    throw error;
  }
}

/** Save a unit; with `feedback`, the log entry its change leaves is written in the same transaction. */
export const putUnit = (client: DynamoDBDocumentClient, unit: PromoUnit, lease?: string, feedback?: PromoFeedback | null) =>
  feedback ? putUnitWithFeedback(client, unit, feedback, lease) : putVersioned(client, unitSk(unit.id), unit, lease);
export const putOccasion = (client: DynamoDBDocumentClient, occasion: PromoOccasion) =>
  putVersioned(client, occasionSk(occasion.key), occasion);
export const putPlaybook = (client: DynamoDBDocumentClient, playbook: PromoPlaybook) =>
  putVersioned(client, playbookSk(playbook.id), playbook);
export const deleteUnit = (client: DynamoDBDocumentClient, id: string, version: number, lease?: string) => deleteVersioned(client, unitSk(id), version, lease);
export const deleteOccasion = (client: DynamoDBDocumentClient, key: string, version: number) =>
  deleteVersioned(client, occasionSk(key), version);
export const deletePlaybook = (client: DynamoDBDocumentClient, id: string, version: number) =>
  deleteVersioned(client, playbookSk(id), version);

export async function putIgnoredDraft(client: DynamoDBDocumentClient, ignored: TypefullyIgnored): Promise<void> {
  await client.send(new PutCommand({ TableName: TABLE_MARKETING, Item: { PK, SK: ignoredSk(ignored.socialSetId, ignored.draftId), ...ignored } }));
}

export async function deleteIgnoredDraft(client: DynamoDBDocumentClient, socialSetId: string, draftId: string): Promise<void> {
  await client.send(new DeleteCommand({ TableName: TABLE_MARKETING, Key: { PK, SK: ignoredSk(socialSetId, draftId) } }));
}

export async function putUnitIfAbsent(client: DynamoDBDocumentClient, unit: PromoUnit): Promise<boolean> {
  try {
    await client.send(new PutCommand({
      TableName: TABLE_MARKETING,
      Item: { PK, SK: unitSk(unit.id), ...unit },
      ConditionExpression: 'attribute_not_exists(PK)',
    }));
    return true;
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') return false;
    throw error;
  }
}

export async function ensureUnassignedTypefullyOccasion(client: DynamoDBDocumentClient, now: string): Promise<void> {
  const occasion: PromoOccasion = {
    key: UNASSIGNED_TYPEFULLY_OCCASION,
    title: 'Unassigned Typefully posts',
    date: berlinToday(new Date(now)),
    kind: 'other',
    promotion: 'not-needed',
    notNeededReason: 'Imported Typefully posts awaiting occasion assignment',
    version: 1,
    createdAt: now,
    updatedAt: now,
    updatedBy: 'system:typefully-sync',
  };
  try {
    await client.send(new PutCommand({
      TableName: TABLE_MARKETING,
      Item: { PK, SK: occasionSk(occasion.key), ...occasion },
      ConditionExpression: 'attribute_not_exists(PK)',
    }));
  } catch (error) {
    if ((error as Error).name !== 'ConditionalCheckFailedException') throw error;
  }
}

export async function getTypefullySyncStates(client: DynamoDBDocumentClient): Promise<TypefullySyncState[]> {
  const page = await client.send(
    new QueryCommand({
      TableName: TABLE_MARKETING,
      ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': PK, ':prefix': 'TYPEFULLY_SYNC_STATE#' },
    }),
  );
  return (page.Items || [])
    .map((item) => clean<TypefullySyncState>(item))
    .sort((a, b) => a.socialSetId.localeCompare(b.socialSetId));
}

export async function putTypefullySyncState(client: DynamoDBDocumentClient, state: TypefullySyncState): Promise<void> {
  await client.send(new PutCommand({
    TableName: TABLE_MARKETING,
    Item: { PK, SK: syncStateSk(state.socialSetId), ...strip(state) },
  }));
}

/** Serialize full/incremental Typefully sync runs so concurrent ticks or manual syncs never race. */
export async function withTypefullySyncLease<T>(
  client: DynamoDBDocumentClient,
  run: () => Promise<T>,
  options: { ttlMs?: number; nowMs?: number } = {},
): Promise<T> {
  const leaseId = randomUUID();
  const ttlMs = options.ttlMs ?? 120_000;
  const nowMs = options.nowMs ?? Date.now();
  try {
    await client.send(new PutCommand({
      TableName: TABLE_MARKETING,
      Item: { PK, SK: SYNC_LEASE_SK, leaseId, leaseUntil: nowMs + ttlMs },
      ConditionExpression: 'attribute_not_exists(PK) OR leaseUntil < :now',
      ExpressionAttributeValues: { ':now': nowMs },
    }));
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') {
      throw new PromotionError(409, 'typefully_sync_busy', 'A Typefully sync is already running');
    }
    throw error;
  }
  try {
    return await run();
  } finally {
    try {
      await client.send(new DeleteCommand({
        TableName: TABLE_MARKETING,
        Key: { PK, SK: SYNC_LEASE_SK },
        ConditionExpression: 'leaseId = :leaseId',
        ExpressionAttributeValues: { ':leaseId': leaseId },
      }));
    } catch (error) {
      if ((error as Error).name !== 'ConditionalCheckFailedException') {
        console.warn('Typefully sync lease release failed');
      }
    }
  }
}

// ── Feedback log ───────────────────────────────────────────────
// Its own partition, so the plan's whole-partition reads of PROMO never grow
// with the log. Entries sort by time; nothing updates or deletes them.

const FEEDBACK_PK = 'PROMO_FEEDBACK';
const feedbackSk = (entry: Pick<PromoFeedback, 'at' | 'id'>) => `FEEDBACK#${entry.at}#${entry.id}`;
const feedbackItem = (entry: PromoFeedback) => ({ PK: FEEDBACK_PK, SK: feedbackSk(entry), ...entry });

export interface FeedbackPage {
  entries: PromoFeedback[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

/**
 * Entries oldest first, `since`/`until` inclusive (a date or an ISO time),
 * filtered by `keep`, at most `limit`. The cursor is the sort key of the last
 * entry returned.
 */
export async function listFeedback(
  client: DynamoDBDocumentClient,
  options: { since?: string; until?: string; cursor?: string; limit: number; keep: (entry: PromoFeedback) => boolean },
): Promise<FeedbackPage> {
  const lower = `FEEDBACK#${options.since || ''}`;
  const upper = `FEEDBACK#${options.until || '9999'}￿`;
  const entries: PromoFeedback[] = [];
  let start: Record<string, unknown> | undefined = options.cursor ? { PK: FEEDBACK_PK, SK: options.cursor } : undefined;
  let lastSk: string | null = null;
  let more = true;
  while (entries.length < options.limit && more) {
    const page = await client.send(new QueryCommand({
      TableName: TABLE_MARKETING,
      KeyConditionExpression: 'PK = :pk AND SK BETWEEN :lower AND :upper',
      ExpressionAttributeValues: { ':pk': FEEDBACK_PK, ':lower': lower, ':upper': upper },
      Limit: Math.min(1000, Math.max(options.limit * 2, 50)),
      ...(start ? { ExclusiveStartKey: start } : {}),
    }));
    const items = page.Items || [];
    let index = 0;
    for (; index < items.length && entries.length < options.limit; index += 1) {
      lastSk = String(items[index].SK);
      const entry = clean<PromoFeedback>(items[index]);
      if (options.keep(entry)) entries.push(entry);
    }
    more = index < items.length || Boolean(page.LastEvaluatedKey);
    start = lastSk ? { PK: FEEDBACK_PK, SK: lastSk } : page.LastEvaluatedKey;
  }
  return { entries, nextCursor: more && lastSk ? lastSk : null };
}

function leaseCondition(lease?: string): string {
  return lease
    ? ' AND syncLease = :lease'
    : ' AND (attribute_not_exists(syncLeaseUntil) OR syncLeaseUntil < :now)';
}

function leaseValues(lease?: string) {
  return lease ? { ':lease': lease } : { ':now': Date.now() };
}

/** Serialize remote writes against every versioned mutation of this unit. */
export async function withUnitSyncLease<T>(
  client: DynamoDBDocumentClient,
  unit: PromoUnit,
  run: (lease: string, saveLink: (link: PromoTypefully) => Promise<void>) => Promise<T>,
): Promise<T> {
  const lease = randomUUID();
  const key = { PK, SK: unitSk(unit.id) };
  const now = Date.now();
  try {
    await client.send(new UpdateCommand({
      TableName: TABLE_MARKETING,
      Key: key,
      UpdateExpression: 'SET syncLease = :lease, syncLeaseUntil = :until',
      ConditionExpression: '#version = :version' + leaseCondition(),
      ExpressionAttributeNames: { '#version': 'version' },
      // Longer than the production Lambda's invocation timeout.
      ExpressionAttributeValues: { ':lease': lease, ':until': now + 180_000, ':now': now, ':version': unit.version },
    }));
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') throw conflict();
    throw error;
  }

  const saveLink = async (link: PromoTypefully) => {
    await client.send(new UpdateCommand({
      TableName: TABLE_MARKETING,
      Key: key,
      UpdateExpression: 'SET typefully = :link',
      ConditionExpression: 'syncLease = :lease',
      ExpressionAttributeValues: { ':lease': lease, ':link': link },
    }));
  };

  try {
    return await run(lease, saveLink);
  } finally {
    try {
      await client.send(new UpdateCommand({
        TableName: TABLE_MARKETING,
        Key: key,
        UpdateExpression: 'REMOVE syncLease, syncLeaseUntil',
        ConditionExpression: 'syncLease = :lease',
        ExpressionAttributeValues: { ':lease': lease },
      }));
    } catch (error) {
      // A successful final write already removed the lease.
      if ((error as Error).name !== 'ConditionalCheckFailedException') {
        console.warn('Promotion sync lease release failed');
      }
    }
  }
}
