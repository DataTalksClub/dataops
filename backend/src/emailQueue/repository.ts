/**
 * Durable storage for the email outbox, in the intake table next to the ad-hoc
 * queue. Every outbox row sits in one small partition, `EMAILQ`, told apart by
 * its sort key:
 *
 * - `ITEM#<id>`: one outbox item, with one immutable row per content revision
 *   under `REV#<id>#<n>`, which keeps the review tokens of that revision.
 * - `DAY#<Berlin date>` for Orin, `SENDER-DAY#<sender>#<Berlin date>` for other
 *   senders: the cap slots already claimed on that calendar day.
 * - `SETTINGS`: the configured daily limits.
 *
 * Claiming a send is one transaction: the item moves to `sending` and the day
 * counter grows, or neither happens. Two drains therefore cannot both claim
 * the last slot, and an item retried on the same day keeps the slot it
 * already took instead of taking a second.
 */
import { createHash, randomUUID } from 'node:crypto';
import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { type TransactionItem } from '../db/plannedWrite';
import { TABLE_INTAKE } from '../db/tableNames';
import { transactWrite } from '../db/transactWrite';
import { OPERATIONS_SENDER, OUTBOX_SENDERS } from '../identity/operatingIdentities';
import {
  DEFAULT_DAILY_OUTREACH_LIMIT,
  outboxMessageId,
  SEND_LEASE_MS,
  usesSendCap,
  type EmailQueueItem,
  type EmailQueueRevision,
} from './model';

/** The one partition every outbox row lives in. */
const PARTITION = 'EMAILQ';
const ITEM_RECORD_TYPE = 'email-queue-item';
const REVISION_RECORD_TYPE = 'email-queue-revision';

export class EmailQueueConflict extends Error {
  constructor(readonly code: 'version_conflict' | 'revision_conflict' | 'already_exists' | 'duplicate_idempotency_key', message: string) {
    super(message);
    this.name = 'EmailQueueConflict';
  }
}

const itemKey = (id: string) => ({ PK: PARTITION, SK: `ITEM#${id}` });
const revisionKey = (id: string, revision: number) => ({ PK: PARTITION, SK: `REV#${id}#${String(revision).padStart(4, '0')}` });
const dayPrefix = (sender: string) => (sender === OPERATIONS_SENDER ? 'DAY#' : `SENDER-DAY#${sender}#`);
const SETTINGS_KEY = { PK: PARTITION, SK: 'SETTINGS' };

/** One idempotency key names one item, so a retried create lands on the stored item. */
export function emailQueueItemId(idempotencyKey: string): string {
  return `eq-${createHash('sha256').update(idempotencyKey.trim()).digest('hex').slice(0, 24)}`;
}

function stripKey<T>(row: Record<string, unknown> | undefined): T | null {
  if (!row) return null;
  const { PK: _pk, SK: _sk, ...rest } = row;
  return rest as T;
}

export async function getEmailQueueItem(client: DynamoDBDocumentClient, id: string): Promise<EmailQueueItem | null> {
  const result = await client.send(new GetCommand({ TableName: TABLE_INTAKE, Key: itemKey(id), ConsistentRead: true }));
  return stripKey<EmailQueueItem>(result.Item as Record<string, unknown> | undefined);
}

/** Every outbox item, newest change first. */
export async function listEmailQueueItems(client: DynamoDBDocumentClient): Promise<EmailQueueItem[]> {
  const items: EmailQueueItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new QueryCommand({
      TableName: TABLE_INTAKE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': PARTITION, ':prefix': 'ITEM#' },
      ExclusiveStartKey: start,
    }));
    for (const row of page.Items || []) {
      const item = stripKey<EmailQueueItem>(row as Record<string, unknown>);
      if (item && row.recordType === ITEM_RECORD_TYPE) items.push(item);
    }
    start = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (start);
  return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

/** The content revisions of one item, oldest first. */
export async function listEmailQueueRevisions(client: DynamoDBDocumentClient, id: string): Promise<EmailQueueRevision[]> {
  const result = await client.send(new QueryCommand({
    TableName: TABLE_INTAKE,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': PARTITION, ':prefix': `REV#${id}#` },
  }));
  return (result.Items || [])
    .map((row) => stripKey<EmailQueueRevision>(row as Record<string, unknown>))
    .filter((row): row is EmailQueueRevision => row !== null)
    .sort((a, b) => a.revision - b.revision);
}

const firstRevision = (item: EmailQueueItem): EmailQueueRevision => ({
  revision: item.revision,
  contentHash: item.contentHash,
  basis: item.basis,
  createdBy: item.createdBy,
  createdAt: item.createdAt,
  presentedTo: {},
});

/** Store a new item with its first revision; the same id twice is a conflict. */
export async function putEmailQueueItem(client: DynamoDBDocumentClient, item: EmailQueueItem): Promise<void> {
  await transactWrite(client, [
    {
      Put: {
        TableName: TABLE_INTAKE,
        Item: { ...itemKey(item.id), recordType: ITEM_RECORD_TYPE, ...item },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
    {
      Put: {
        TableName: TABLE_INTAKE,
        Item: { ...revisionKey(item.id, item.revision), recordType: REVISION_RECORD_TYPE, ...firstRevision(item) },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
  ]);
}

export interface EmailQueuePatch {
  /** Store this immutable content revision with the same write. */
  newRevision?: EmailQueueRevision;
  [field: string]: unknown;
}

export interface EmailQueueMutation {
  /** The item version the caller saw; the write fails when the item moved on. */
  expectedVersion: number;
  /** The content revision the caller acted on; fails when it was edited since. */
  expectedRevision?: number;
  /** When given, the item must still be in this status. */
  expectedStatus?: EmailQueueItem['status'];
  patch: EmailQueuePatch;
  history: EmailQueueItem['history'];
}

/**
 * Apply one mutation under optimistic concurrency. A patch that carries a
 * `revision` row also stores that immutable revision in the same transaction.
 */
export async function updateEmailQueueItem(
  client: DynamoDBDocumentClient,
  id: string,
  mutation: EmailQueueMutation,
): Promise<EmailQueueItem> {
  const { newRevision, ...fields } = mutation.patch;
  // A field set to `undefined` in the patch is removed from the item.
  const setParts: string[] = [];
  const removeParts: string[] = [];
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  let index = 0;
  for (const [field, value] of Object.entries(fields)) {
    names[`#f${index}`] = field;
    if (value === undefined) removeParts.push(`#f${index}`);
    else {
      values[`:v${index}`] = value;
      setParts.push(`#f${index} = :v${index}`);
    }
    index += 1;
  }
  names['#version'] = 'version';
  names['#history'] = 'history';
  values[':version'] = mutation.expectedVersion;
  values[':next'] = mutation.expectedVersion + 1;
  values[':history'] = mutation.history;
  setParts.push('#version = :next', '#history = list_append(#history, :history)');
  if (removeParts.length > 0) setParts.push('__REMOVE__');
  const conditions = ['attribute_exists(PK)', '#version = :version'];
  // DynamoDB refuses a name that the expression never references.
  if (mutation.expectedStatus) {
    names['#status'] = 'status';
    values[':status'] = mutation.expectedStatus;
    conditions.push('#status = :status');
  }
  if (mutation.expectedRevision !== undefined) {
    names['#revision'] = 'revision';
    values[':revision'] = mutation.expectedRevision;
    conditions.push('#revision = :revision');
  }
  const item: TransactionItem = {
    Update: {
      TableName: TABLE_INTAKE,
      Key: itemKey(id),
      UpdateExpression: removeParts.length > 0
        ? `SET ${setParts.filter((part) => part !== '__REMOVE__').join(', ')} REMOVE ${removeParts.join(', ')}`
        : `SET ${setParts.join(', ')}`,
      ConditionExpression: conditions.join(' AND '),
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    },
  };
  const revisionPut: TransactionItem | null = newRevision
    ? {
      Put: {
        TableName: TABLE_INTAKE,
        Item: { ...revisionKey(id, newRevision.revision), recordType: REVISION_RECORD_TYPE, ...newRevision },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    }
    : null;
  try {
    await transactWrite(client, revisionPut ? [item, revisionPut] : [item]);
  } catch (error) {
    const name = (error as Error)?.name || '';
    if (name === 'ConditionalCheckFailedException' || name === 'TransactionCanceledException') {
      throw new EmailQueueConflict(mutation.expectedRevision !== undefined ? 'revision_conflict' : 'version_conflict', 'The item changed; reload it and retry');
    }
    throw error;
  }
  const stored = await getEmailQueueItem(client, id);
  if (!stored) throw new Error(`email queue item ${id} vanished after its update`);
  return stored;
}

/** Cap slots already claimed for a sender from the given Berlin day onward. */
export async function readCapUsage(client: DynamoDBDocumentClient, sender: string, fromDay: string): Promise<Record<string, number>> {
  const prefix = dayPrefix(sender);
  const usage: Record<string, number> = {};
  let start: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new QueryCommand({
      TableName: TABLE_INTAKE,
      KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :through',
      ExpressionAttributeValues: { ':pk': PARTITION, ':from': prefix + fromDay, ':through': prefix + '9999-12-31' },
      ExclusiveStartKey: start,
      ConsistentRead: true,
    }));
    for (const row of page.Items || []) {
      if (typeof row.used === 'number') usage[String(row.SK).slice(prefix.length)] = row.used;
    }
    start = page.LastEvaluatedKey;
  } while (start);
  return usage;
}

export interface SendSlotClaim {
  item: EmailQueueItem;
  day: string;
  limit: number;
  worker: string;
  now: Date;
}

export type SendSlotOutcome = 'claimed' | 'cap_reached' | 'changed';

/**
 * Move a `scheduled` item to `sending` and take one cap slot on `day`, in one
 * transaction. An item that already holds a slot on this day keeps it, so a
 * retry never spends the budget twice on one email.
 */
export async function claimSendSlot(client: DynamoDBDocumentClient, claim: SendSlotClaim): Promise<SendSlotOutcome> {
  const { item, day, limit, worker, now } = claim;
  const number = item.attempts + 1;
  const attempt = {
    number,
    claimedAt: now.toISOString(),
    leaseExpiresAt: new Date(now.getTime() + SEND_LEASE_MS).toISOString(),
    worker,
    messageId: outboxMessageId(item),
  };
  const itemWrite: TransactionItem = {
    Update: {
      TableName: TABLE_INTAKE,
      Key: itemKey(item.id),
      ConditionExpression: '#status = :scheduled AND #version = :version',
      UpdateExpression: [
        'SET #status = :sending',
        '#version = #version + :one',
        'attempt = :attempt',
        'attempts = :number',
        'slotDate = :day',
        'updatedAt = :now',
      ].join(', ') + ' REMOVE nextAttemptAt',
      ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
      ExpressionAttributeValues: {
        ':scheduled': 'scheduled', ':version': item.version, ':one': 1, ':sending': 'sending',
        ':attempt': attempt, ':number': number, ':day': day, ':now': attempt.claimedAt,
      },
    },
  };
  const needsSlot = usesSendCap(item) && item.slotDate !== day;
  const dayWrite: TransactionItem = {
    Update: {
      TableName: TABLE_INTAKE,
      Key: { PK: PARTITION, SK: dayPrefix(item.content.from) + day },
      UpdateExpression: 'SET #used = if_not_exists(#used, :zero) + :one, updatedAt = :now',
      ConditionExpression: 'attribute_not_exists(#used) OR #used < :limit',
      ExpressionAttributeNames: { '#used': 'used' },
      ExpressionAttributeValues: { ':zero': 0, ':one': 1, ':limit': limit, ':now': attempt.claimedAt },
    },
  };
  const items = needsSlot ? [itemWrite, dayWrite] : [itemWrite];
  try {
    await transactWrite(client, items);
  } catch (error) {
    const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> })?.CancellationReasons || [];
    if (needsSlot && reasons[1]?.Code === 'ConditionalCheckFailed') return 'cap_reached';
    if (reasons.some((reason) => reason.Code === 'ConditionalCheckFailed')) return 'changed';
    throw error;
  }
  return 'claimed';
}

export interface EmailQueueSettings {
  dailyLimit: number;
  senderDailyLimits: Record<string, number>;
  version: number;
}

function senderDailyLimits(overrides: Record<string, unknown> = {}): Record<string, number> {
  return Object.fromEntries([...OUTBOX_SENDERS].flatMap(([sender, identity]) => {
    if (identity.defaultDailyLimit === undefined) return [];
    const override = overrides[sender];
    return [[sender, typeof override === 'number' ? override : identity.defaultDailyLimit]];
  }));
}

export async function getEmailQueueSettings(client: DynamoDBDocumentClient): Promise<EmailQueueSettings> {
  const result = await client.send(new GetCommand({ TableName: TABLE_INTAKE, Key: SETTINGS_KEY, ConsistentRead: true }));
  const row = result.Item as Record<string, unknown> | undefined;
  return {
    dailyLimit: typeof row?.dailyLimit === 'number' ? row.dailyLimit : DEFAULT_DAILY_OUTREACH_LIMIT,
    senderDailyLimits: senderDailyLimits(row?.senderDailyLimits as Record<string, unknown> | undefined),
    version: typeof row?.version === 'number' ? row.version : 0,
  };
}

export async function setEmailQueueSettings(
  client: DynamoDBDocumentClient,
  input: { dailyLimit: number; senderDailyLimits: Record<string, number>; expectedVersion: number; updatedBy: string },
): Promise<EmailQueueSettings> {
  await transactWrite(client, [{
    Update: {
      TableName: TABLE_INTAKE,
      Key: SETTINGS_KEY,
      UpdateExpression: 'SET #limit = :limit, senderDailyLimits = :senderLimits, #version = if_not_exists(#version, :zero) + :one, updatedBy = :by, updatedAt = :now',
      ConditionExpression: '(attribute_not_exists(PK) AND :expected = :zero) OR #version = :expected',
      ExpressionAttributeNames: { '#limit': 'dailyLimit', '#version': 'version' },
      ExpressionAttributeValues: {
        ':limit': input.dailyLimit, ':senderLimits': input.senderDailyLimits, ':one': 1, ':zero': 0,
        ':expected': input.expectedVersion, ':by': input.updatedBy, ':now': new Date().toISOString(),
      },
    },
  }]).catch((error: unknown) => {
    if ((error as Error)?.name === 'TransactionCanceledException' || (error as Error)?.name === 'ConditionalCheckFailedException') {
      throw new EmailQueueConflict('version_conflict', 'The settings changed; reload them and retry');
    }
    throw error;
  });
  return { dailyLimit: input.dailyLimit, senderDailyLimits: senderDailyLimits(input.senderDailyLimits), version: input.expectedVersion + 1 };
}

/**
 * Present one revision to one reviewer and return the token that approves it.
 * The token is bound to the reviewer, the revision and its content hash, so an
 * approval can only cover a revision that reviewer was actually shown.
 */
export async function presentEmailQueueRevision(
  client: DynamoDBDocumentClient,
  id: string,
  revision: number,
  actorId: string,
): Promise<string> {
  const token = randomUUID();
  await client.send(new UpdateCommand({
    TableName: TABLE_INTAKE,
    Key: revisionKey(id, revision),
    ConditionExpression: 'attribute_exists(PK)',
    UpdateExpression: 'SET presentedTo.#actor = :token',
    ExpressionAttributeNames: { '#actor': actorId },
    ExpressionAttributeValues: { ':token': token },
  }));
  return token;
}
