/**
 * Durable outbox of one Card's public website listing.
 *
 * One row per Card (`SITEPUB#<cardId>`) in the artifacts table. The explicit
 * first Publish writes it in the same transaction as the Card's `publicSite`
 * marker. After that the row is a reconciliation record, not a queue of
 * edits: the worker compares the Card's current public projection with the
 * last synced one, so a lost trigger, a concurrent save or an uncertain site
 * outcome all converge on the same listing. Rows stay in the sparse
 * GSI-Pending index while they are enabled, so the scheduled backstop finds
 * them without a scan.
 */
import { randomUUID } from 'node:crypto';
import { GetCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_ARTIFACTS, TABLE_CARDS } from '../db/tableNames';
import { PENDING_INDEX, listPendingArtifacts, type PendingKind } from '../events/guestIntakeStore';
import type { PublicProjection } from './projection';

export { PENDING_INDEX };
export const SITE_PENDING: PendingKind = 'site-publish';
export const LEASE_MS = 150_000;

export type SiteSyncStatus = 'queued' | 'syncing' | 'synced' | 'failed' | 'blocked' | 'retired';

export interface SitePublishJob {
  cardId: string;
  status: SiteSyncStatus;
  /** What the operator should do, or what DataOps is doing. Never a provider payload. */
  message?: string;
  code?: string;
  retryable?: boolean;
  /** Card version at which a failure or block was recorded: the backstop does not repeat it until the Card changes or Retry is pressed. */
  blockedCardVersion?: number;
  mode: 'create' | 'adopt';
  adoptPublicId?: number;
  siteEventId?: string;
  publicId?: number;
  publicUrl?: string;
  syncedProjection?: PublicProjection;
  syncedFingerprint?: string;
  /** Website speaker short -> the Card image File holding its verified portrait; saved before the cover render is requested. */
  portraits?: Record<string, { fileId: string; checksum: string }>;
  /** The cover inputs (title, format, speakers, portraits) the render and picture below were made from. */
  coverKey?: string;
  /** The native Card banner job rendering the cover. */
  bannerJobId?: string;
  /** Times a retryable render failure was re-queued for this cover. */
  coverRetries?: number;
  /** The immutable 1000x1000 website picture, stored once so every chunk batch sends the same bytes. */
  picture?: { storageProvider: 's3' | 'local-dev'; storagePath: string; storageUri?: string; checksum: string; sizeBytes: number; chunkCount: number };
  /** Ordered chunk staging of `picture` under one upload id; `nextChunk` is the first chunk not yet acknowledged. */
  staging?: { uploadId: string; nextChunk: number; startedAt: string };
  /** The projection sent by the first final create; a replay sends it again with the same Card key. */
  createProjection?: PublicProjection;
  createAttemptedAt?: string;
  /** Exact website description copied to the Card when an adoption seeded it (sha256 and length). */
  adoptedDescription?: { sha256: string; length: number };
  /** Last time a worker looked at this row; the backstop visits the least recently checked rows first. */
  lastCheckedAt?: string;
  /** Set by a trigger that found the lease held; the holder runs again after releasing it. */
  rerunAt?: number;
  requestedBy: string;
  requestedAt: string;
  attempts: number;
  lastSyncedAt?: string;
  leaseToken?: string;
  leaseUntil?: number;
  updatedAt: string;
}

export const siteKey = (cardId: string) => ({ PK: `SITEPUB#${cardId}`, SK: `SITEPUB#${cardId}` });

/** The stored row for a job; `pendingKind` always matches whether the Card still syncs. */
export function siteItem(job: SitePublishJob): Record<string, unknown> {
  return { ...siteKey(job.cardId), ...job, ...(job.status === 'retired' ? {} : { pendingKind: SITE_PENDING }) };
}

export async function getSiteJob(db: DynamoDBDocumentClient, cardId: string): Promise<SitePublishJob | null> {
  const result = await db.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: siteKey(cardId), ConsistentRead: true }));
  if (!result.Item) return null;
  const { PK: _pk, SK: _sk, pendingKind: _pending, ...job } = result.Item;
  return job as unknown as SitePublishJob;
}

/** Rows whose public listing is still synced. Eventually consistent: every caller re-claims with a conditional write. */
export async function listSiteJobs(db: DynamoDBDocumentClient): Promise<SitePublishJob[]> {
  return (await listPendingArtifacts(db, SITE_PENDING)).map((item) => {
    const { PK: _pk, SK: _sk, pendingKind: _pending, ...job } = item;
    return job as unknown as SitePublishJob;
  });
}

const isConditional = (error: unknown) => (error as { name?: string }).name === 'ConditionalCheckFailedException';

/** Exclusive, expiring worker claim; null when another worker holds it. */
export async function claimSiteJob(db: DynamoDBDocumentClient, cardId: string, now = Date.now()): Promise<string | null> {
  const token = randomUUID();
  try {
    await db.send(new UpdateCommand({
      TableName: TABLE_ARTIFACTS, Key: siteKey(cardId),
      UpdateExpression: 'SET leaseToken = :token, leaseUntil = :until, attempts = if_not_exists(attempts, :zero) + :one',
      ConditionExpression: 'attribute_exists(PK) AND #s <> :retired AND (attribute_not_exists(leaseUntil) OR leaseUntil < :now)',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':token': token, ':until': now + LEASE_MS, ':now': now, ':retired': 'retired', ':zero': 0, ':one': 1 },
    }));
    return token;
  } catch (error) { if (isConditional(error)) return null; throw error; }
}

/**
 * Write job fields while holding the lease. A worker that lost its lease
 * (another claimed after expiry) cannot overwrite the newer worker's outcome.
 */
export async function saveSiteJob(
  db: DynamoDBDocumentClient, cardId: string, token: string, fields: Partial<SitePublishJob>, removed: (keyof SitePublishJob)[] = [], release = false,
): Promise<boolean> {
  const names: Record<string, string> = { '#lease': 'leaseToken' };
  const values: Record<string, unknown> = { ':token': token, ':at': new Date().toISOString() };
  const sets = ['updatedAt = :at'];
  const removes: string[] = removed.map((name) => { names[`#r_${name}`] = name; return `#r_${name}`; });
  Object.entries(fields).forEach(([name, value], index) => {
    if (value === undefined) return;
    names[`#f${index}`] = name; values[`:v${index}`] = value; sets.push(`#f${index} = :v${index}`);
  });
  if (release) removes.push('leaseToken', 'leaseUntil');
  if (fields.status === 'retired') removes.push('pendingKind');
  try {
    await db.send(new UpdateCommand({
      TableName: TABLE_ARTIFACTS, Key: siteKey(cardId),
      UpdateExpression: `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
      ConditionExpression: '#lease = :token', ExpressionAttributeNames: names, ExpressionAttributeValues: values,
    }));
    return true;
  } catch (error) { if (isConditional(error)) return false; throw error; }
}

/** Ask the lease holder to run once more after it releases; read back by the holder with a consistent read. */
export async function requestSiteRerun(db: DynamoDBDocumentClient, cardId: string, now = Date.now()): Promise<void> {
  try {
    await db.send(new UpdateCommand({
      TableName: TABLE_ARTIFACTS, Key: siteKey(cardId),
      UpdateExpression: 'SET rerunAt = :now', ConditionExpression: 'attribute_exists(PK)',
      ExpressionAttributeValues: { ':now': now },
    }));
  } catch (error) { if (!isConditional(error)) throw error; }
}

/**
 * Wake the worker through the Cards table stream: a bookkeeping write of
 * `publicSite.nudgedAt` that the stream trigger treats as a public change.
 * It does not bump the Card version, so an open editor never conflicts.
 * Used by Retry, by a finished cover render and by a batch that ran out of time.
 */
export async function nudgeSitePublish(db: DynamoDBDocumentClient, cardId: string): Promise<boolean> {
  try {
    await db.send(new UpdateCommand({
      TableName: TABLE_CARDS, Key: { PK: `CARD#${cardId}`, SK: `CARD#${cardId}` },
      UpdateExpression: 'SET publicSite.nudgedAt = :at', ConditionExpression: 'attribute_exists(publicSite)',
      ExpressionAttributeValues: { ':at': new Date().toISOString() },
    }));
    return true;
  } catch (error) { if (isConditional(error)) return false; throw error; }
}

/** Operator Retry: the next worker pass runs now, whatever was blocked at the last Card version. */
export async function requeueSiteJob(db: DynamoDBDocumentClient, cardId: string): Promise<boolean> {
  const current = await getSiteJob(db, cardId);
  if (!current) return false;
  const resetCover = current.code === 'cover-render-retry' || current.code === 'cover-failed';
  try {
    await db.send(new UpdateCommand({
      TableName: TABLE_ARTIFACTS, Key: siteKey(cardId),
      UpdateExpression: 'SET #s = :queued, updatedAt = :at, pendingKind = :kind REMOVE blockedCardVersion, #m, #code' + (resetCover ? ', coverRetries, bannerJobId' : ''),
      ConditionExpression: 'attribute_exists(PK) AND #s IN (:failed, :blocked, :queued, :syncing)' + (resetCover ? ' AND #code = :coverError' : ''),
      ExpressionAttributeNames: { '#s': 'status', '#m': 'message', '#code': 'code' },
      ExpressionAttributeValues: {
        ':queued': 'queued', ':failed': 'failed', ':blocked': 'blocked', ':syncing': 'syncing', ':at': new Date().toISOString(), ':kind': SITE_PENDING,
        ...(resetCover ? { ':coverError': current.code } : {}),
      },
    }));
    return true;
  } catch (error) { if (isConditional(error)) return false; throw error; }
}
