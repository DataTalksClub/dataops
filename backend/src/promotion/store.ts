/**
 * Promotion plan storage: one `PROMO` partition of the marketing table holds
 * every occasion record, unit and playbook, so one Query reads the whole plan.
 * Every write is conditional on the stored version.
 */
import { DeleteCommand, PutCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_MARKETING } from '../db/tableNames';
import { PromotionError, type PromoOccasion, type PromoPlaybook, type PromoUnit } from './model';

const PK = 'PROMO';
const unitSk = (id: string) => `UNIT#${id}`;
const occasionSk = (key: string) => `OCCASION#${key}`;
const playbookSk = (id: string) => `PLAYBOOK#${id}`;

export interface PromotionRecords {
  units: PromoUnit[];
  occasions: PromoOccasion[];
  playbooks: PromoPlaybook[];
}

function clean<T>(item: Record<string, unknown>): T {
  const { PK: _pk, SK: _sk, ...rest } = item;
  return rest as T;
}

export async function loadPromotion(client: DynamoDBDocumentClient): Promise<PromotionRecords> {
  const records: PromotionRecords = { units: [], occasions: [], playbooks: [] };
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
      if (sk.startsWith('UNIT#')) records.units.push(clean(item));
      else if (sk.startsWith('OCCASION#')) records.occasions.push(clean(item));
      else if (sk.startsWith('PLAYBOOK#')) records.playbooks.push(clean(item));
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return records;
}

async function getItem<T>(client: DynamoDBDocumentClient, sk: string): Promise<T | null> {
  const page = await client.send(
    new QueryCommand({
      TableName: TABLE_MARKETING,
      ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND SK = :sk',
      ExpressionAttributeValues: { ':pk': PK, ':sk': sk },
    }),
  );
  const item = page.Items?.[0];
  return item ? clean<T>(item) : null;
}

export const getUnit = (client: DynamoDBDocumentClient, id: string) => getItem<PromoUnit>(client, unitSk(id));
export const getOccasion = (client: DynamoDBDocumentClient, key: string) => getItem<PromoOccasion>(client, occasionSk(key));
export const getPlaybook = (client: DynamoDBDocumentClient, id: string) => getItem<PromoPlaybook>(client, playbookSk(id));

const conflict = () => new PromotionError(409, 'version_conflict', 'This record changed; reload and try again');

/** Write `record` if the stored row is still at `record.version - 1` (absent for version 1). */
async function putVersioned(client: DynamoDBDocumentClient, sk: string, record: { version: number }): Promise<void> {
  const previous = record.version - 1;
  try {
    await client.send(
      new PutCommand({
        TableName: TABLE_MARKETING,
        Item: { PK, SK: sk, ...record },
        ...(previous === 0
          ? { ConditionExpression: 'attribute_not_exists(PK)' }
          : {
              ConditionExpression: '#version = :version',
              ExpressionAttributeNames: { '#version': 'version' },
              ExpressionAttributeValues: { ':version': previous },
            }),
      }),
    );
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') throw conflict();
    throw error;
  }
}

async function deleteVersioned(client: DynamoDBDocumentClient, sk: string, version: number): Promise<void> {
  try {
    await client.send(
      new DeleteCommand({
        TableName: TABLE_MARKETING,
        Key: { PK, SK: sk },
        ConditionExpression: '#version = :version',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':version': version },
      }),
    );
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') throw conflict();
    throw error;
  }
}

export const putUnit = (client: DynamoDBDocumentClient, unit: PromoUnit) => putVersioned(client, unitSk(unit.id), unit);
export const putOccasion = (client: DynamoDBDocumentClient, occasion: PromoOccasion) =>
  putVersioned(client, occasionSk(occasion.key), occasion);
export const putPlaybook = (client: DynamoDBDocumentClient, playbook: PromoPlaybook) =>
  putVersioned(client, playbookSk(playbook.id), playbook);
export const deleteUnit = (client: DynamoDBDocumentClient, id: string, version: number) => deleteVersioned(client, unitSk(id), version);
export const deleteOccasion = (client: DynamoDBDocumentClient, key: string, version: number) =>
  deleteVersioned(client, occasionSk(key), version);
export const deletePlaybook = (client: DynamoDBDocumentClient, id: string, version: number) =>
  deleteVersioned(client, playbookSk(id), version);
