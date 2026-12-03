import { randomUUID } from 'node:crypto';
/**
 * Promotion plan storage: one `PROMO` partition of the marketing table holds
 * every occasion record, unit and playbook, so one Query reads the whole plan.
 * Every write is conditional on the stored version.
 */
import { DeleteCommand, PutCommand, QueryCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_MARKETING } from '../db/tableNames';
import { PromotionError, unitVersions, type PromoOccasion, type PromoPlaybook, type PromoTypefully, type PromoUnit } from './model';
import type { TypefullyIgnored } from './typefullyMatch';

const PK = 'PROMO';
const unitSk = (id: string) => `UNIT#${id}`;
const occasionSk = (key: string) => `OCCASION#${key}`;
const playbookSk = (id: string) => `PLAYBOOK#${id}`;
const ignoredSk = (socialSetId: string, draftId: string) => `TYPEFULLY_IGNORED#${socialSetId}#${draftId}`;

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

/** A unit as the API serves it: always with its copy history. */
function cleanUnit(item: Record<string, unknown>): PromoUnit {
  const unit = clean<PromoUnit>(item);
  return { ...unit, versions: unitVersions(unit) };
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

/** Write `record` if the stored row is still at `record.version - 1` (absent for version 1). */
async function putVersioned(client: DynamoDBDocumentClient, sk: string, record: { version: number }, lease?: string): Promise<void> {
  const previous = record.version - 1;
  try {
    await client.send(
      new PutCommand({
        TableName: TABLE_MARKETING,
        Item: { PK, SK: sk, ...record },
        ...(previous === 0
          ? { ConditionExpression: 'attribute_not_exists(PK)' }
          : {
              ConditionExpression: '#version = :version' + (sk.startsWith('UNIT#') ? leaseCondition(lease) : ''),
              ExpressionAttributeNames: { '#version': 'version' },
              ExpressionAttributeValues: { ':version': previous, ...(sk.startsWith('UNIT#') ? leaseValues(lease) : {}) },
            }),
      }),
    );
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') throw conflict();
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

export const putUnit = (client: DynamoDBDocumentClient, unit: PromoUnit, lease?: string) => putVersioned(client, unitSk(unit.id), unit, lease);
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
