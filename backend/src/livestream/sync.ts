/**
 * Sends a Card's livestream opt-in to its website event.
 *
 * One reconciliation row per Card (`LIVESTREAM#<cardId>`, artifacts table)
 * records what was last sent and the last outcome; it sits in the sparse
 * pending index while the Card still needs the website's attention, so the
 * scheduled backstop finds it without a scan. Each pass is level-triggered:
 * it reads the Card, derives the desired body and PUTs it only when it
 * differs from the last one sent. The PUT is idempotent, and a pass re-reads
 * the Card after writing, so a save made during a send is never lost.
 * Failures keep a code and a fixed message, never a response body.
 */
import { GetCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCardConsistent } from '../db/cards';
import { TABLE_ARTIFACTS } from '../db/tableNames';
import { listPendingArtifacts, type PendingKind } from '../events/guestIntakeStore';
import { SiteError } from '../sitePublish/siteClient';
import { getWebsiteLivestream, putWebsiteLivestream } from './client';
import { recordLivestreamEvidence } from './evidence';
import { desiredKey, desiredLivestream, livestreamClosed } from './model';

export const LIVESTREAM_PENDING: PendingKind = 'livestream-sync';

export type LivestreamSyncStatus = 'pending' | 'synced' | 'failed' | 'blocked' | 'not-ready' | 'not-configured' | 'waiting-listing';

export interface LivestreamSyncRow {
  cardId: string;
  status: LivestreamSyncStatus;
  code?: string;
  message?: string;
  retryable?: boolean;
  /** The desired body (with its website event) last confirmed by the website. */
  sentKey?: string;
  /** The desired body a non-retryable failure was recorded for: not repeated until it changes or Retry is pressed. */
  failedKey?: string;
  lastSyncedAt?: string;
  attempts?: number;
  updatedAt: string;
}

export const livestreamKey = (cardId: string) => ({ PK: `LIVESTREAM#${cardId}`, SK: `LIVESTREAM#${cardId}` });

export async function getLivestreamRow(db: DynamoDBDocumentClient, cardId: string): Promise<LivestreamSyncRow | null> {
  const result = await db.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: livestreamKey(cardId), ConsistentRead: true }));
  if (!result.Item) return null;
  const { PK: _pk, SK: _sk, pendingKind: _pending, ...row } = result.Item;
  return row as LivestreamSyncRow;
}

/** Upsert row fields; `pending` decides whether the backstop keeps visiting the row. */
export async function saveLivestreamRow(
  db: DynamoDBDocumentClient, cardId: string, fields: Partial<LivestreamSyncRow>, pending: boolean, removed: (keyof LivestreamSyncRow)[] = [],
): Promise<void> {
  const names: Record<string, string> = { '#cardId': 'cardId', '#updatedAt': 'updatedAt' };
  const values: Record<string, unknown> = { ':cardId': cardId, ':at': new Date().toISOString() };
  const sets = ['#cardId = :cardId', '#updatedAt = :at'];
  Object.entries(fields).forEach(([name, value], index) => {
    if (value === undefined || name === 'cardId' || name === 'updatedAt') return;
    names[`#f${index}`] = name; values[`:v${index}`] = value; sets.push(`#f${index} = :v${index}`);
  });
  const removes = removed.filter((name) => !(name in fields)).map((name) => { names[`#r_${name}`] = name; return `#r_${name}`; });
  if (pending) { names['#pending'] = 'pendingKind'; values[':kind'] = LIVESTREAM_PENDING; sets.push('#pending = :kind'); }
  else { names['#pending'] = 'pendingKind'; removes.push('#pending'); }
  await db.send(new UpdateCommand({
    TableName: TABLE_ARTIFACTS, Key: livestreamKey(cardId),
    UpdateExpression: `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
    ExpressionAttributeNames: names, ExpressionAttributeValues: values,
  }));
}

const CLEARED: (keyof LivestreamSyncRow)[] = ['code', 'message', 'retryable', 'failedKey'];
const MAX_PASSES = 3;

function failureStatus(error: SiteError): LivestreamSyncStatus {
  if (error.code === 'site-not-ready') return 'not-ready';
  if (error.code === 'credential-not-configured') return 'not-configured';
  return 'failed';
}

/**
 * Bring the website in line with the Card's opt-in. `force` repeats a send
 * the website refused before (operator Retry). Never throws for a website
 * failure: the row records it and the backstop tries again.
 */
export async function syncCardLivestream(db: DynamoDBDocumentClient, cardId: string, options: { force?: boolean } = {}): Promise<LivestreamSyncStatus | 'absent'> {
  let sent: string | undefined;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const card = await getCardConsistent(db, cardId);
    const row = await getLivestreamRow(db, cardId);
    if (!card) {
      if (row) await saveLivestreamRow(db, cardId, { status: 'synced', message: 'The Card is gone.' }, false);
      return 'absent';
    }
    const desired = desiredLivestream(card);
    if (!desired) {
      if (!card.livestream) return row ? row.status : 'absent';
      // A closed Card has no listing left to wait for; it re-enters the index when it is reopened.
      const waiting = card.livestream.mode !== 'off' && !livestreamClosed(card);
      await saveLivestreamRow(db, cardId, {
        status: 'waiting-listing',
        message: waiting ? 'Sent once the Card has its datatalks.club event.' : 'This Card is closed and has no datatalks.club event; nothing is sent.',
      }, waiting, ['code', 'retryable', 'failedKey']);
      return 'waiting-listing';
    }
    if (!desired.ok) {
      await saveLivestreamRow(db, cardId, { status: 'blocked', code: desired.code, message: desired.message, retryable: false }, true);
      return 'blocked';
    }
    const key = desiredKey(desired);
    const pending = desired.body.mode !== 'off';
    if (key === sent || (row?.status === 'synced' && row.sentKey === key)) return 'synced';
    if (!options.force && row?.status === 'failed' && row.retryable === false && row.failedKey === key) return 'failed';
    try {
      const view = await putWebsiteLivestream(desired.siteEventId, desired.body);
      await recordLivestreamEvidence(db, card, view).catch((error) => console.error('livestream evidence failed', { cardId, error: (error as Error)?.name }));
      await saveLivestreamRow(db, cardId, { status: 'synced', sentKey: key, lastSyncedAt: new Date().toISOString(), attempts: (row?.attempts || 0) + 1 }, pending, CLEARED);
      sent = key;
    } catch (error) {
      if (!(error instanceof SiteError)) {
        console.error('livestream sync failed', { cardId, error: (error as Error)?.name });
        await saveLivestreamRow(db, cardId, { status: 'failed', code: 'internal', message: 'DataOps could not send the livestream settings; it retries automatically.', retryable: true, attempts: (row?.attempts || 0) + 1 }, true, ['failedKey']);
        return 'failed';
      }
      const status = failureStatus(error);
      await saveLivestreamRow(db, cardId, {
        status, code: error.code, message: error.message, retryable: error.retryable, attempts: (row?.attempts || 0) + 1,
        ...(status === 'failed' && !error.retryable ? { failedKey: key } : {}),
      }, true, status === 'failed' && !error.retryable ? [] : ['failedKey']);
      return status;
    }
  }
  return 'synced';
}

/** The Cards stream inputs of the desired body: a change to any of them dispatches a sync. */
type AttributeValue = { S?: string; N?: string; BOOL?: boolean; NULL?: boolean; M?: Record<string, AttributeValue>; L?: AttributeValue[] };
type Image = Record<string, AttributeValue> | undefined;
function plain(value: AttributeValue | undefined): unknown {
  if (!value) return undefined;
  if (value.S !== undefined) return value.S;
  if (value.N !== undefined) return Number(value.N);
  if (value.BOOL !== undefined) return value.BOOL;
  if (value.NULL) return null;
  if (value.M) return Object.fromEntries(Object.entries(value.M).map(([key, entry]) => [key, plain(entry)]));
  if (value.L) return value.L.map(plain);
  return undefined;
}
function triggerKey(image: Image): string {
  const livestream = plain(image?.livestream) as Record<string, unknown> | undefined;
  const time = (plain(image?.eventTime) || {}) as Record<string, unknown>;
  const site = (plain(image?.publicSite) || {}) as Record<string, unknown>;
  return JSON.stringify([
    livestream ? [livestream.mode, livestream.privacy, livestream.zoomMeetingId] : null,
    time.zoomUrl, time.status, plain(image?.status), plain(image?.stage), site.siteEventId,
  ]);
}

export function livestreamDispatchCardId(record: { eventName?: string; dynamodb?: { NewImage?: Image; OldImage?: Image } }): string | null {
  const next = record.dynamodb?.NewImage;
  if (!next?.livestream?.M || (record.eventName !== 'INSERT' && record.eventName !== 'MODIFY')) return null;
  const id = next.id?.S ?? next.PK?.S?.replace(/^CARD#/, '');
  if (!id || !/^[A-Za-z0-9-]{1,80}$/.test(id)) return null;
  if (record.eventName === 'MODIFY' && triggerKey(record.dynamodb?.OldImage) === triggerKey(next)) return null;
  return id;
}

/**
 * Scheduled backstop: every row that still needs the website is synced again,
 * and an enabled automation's state is read back so its Task evidence is
 * recorded even when nobody has the Card open.
 */
export async function resumeLivestreamSync(db: DynamoDBDocumentClient, options: { deadline?: number; limit?: number } = {}): Promise<{ checked: number; observed: number }> {
  const deadline = options.deadline ?? Date.now() + 60_000;
  const limit = options.limit ?? 50;
  const rows = (await listPendingArtifacts(db, LIVESTREAM_PENDING)) as unknown as LivestreamSyncRow[];
  rows.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
  let checked = 0;
  let observed = 0;
  for (const row of rows) {
    if (checked >= limit || Date.now() > deadline - 10_000) break;
    checked++;
    const status = await syncCardLivestream(db, row.cardId).catch(() => 'failed' as const);
    if (status !== 'synced') continue;
    const card = await getCardConsistent(db, row.cardId);
    const siteEventId = card?.publicSite?.siteEventId;
    if (!card || !siteEventId || !card.livestream || card.livestream.mode === 'off') continue;
    try {
      const view = await getWebsiteLivestream(siteEventId);
      if (await recordLivestreamEvidence(db, card, view) === 'recorded') observed++;
    } catch (error) {
      if (!(error instanceof SiteError)) console.error('livestream read-back failed', { cardId: row.cardId, error: (error as Error)?.name });
    }
  }
  return { checked, observed };
}
