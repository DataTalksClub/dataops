/**
 * Sales campaign storage: one `SALES_CAMPAIGN` partition of the marketing
 * table holds every sales campaign, so one Query reads the whole list.
 * Marketing (promotion) rows live under `PROMO` and are never touched here.
 */
import { DeleteCommand, PutCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_MARKETING } from '../db/tableNames';
import { SalesCampaignError, type SalesCampaign } from './model';

const PK = 'SALES_CAMPAIGN';
const sk = (id: string) => `CAMPAIGN#${id}`;

function clean(item: Record<string, unknown>): SalesCampaign {
  const { PK: _pk, SK: _sk, ...rest } = item;
  return rest as unknown as SalesCampaign;
}

export async function listSalesCampaigns(client: DynamoDBDocumentClient): Promise<SalesCampaign[]> {
  const out: SalesCampaign[] = [];
  let cursor: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new QueryCommand({
      TableName: TABLE_MARKETING,
      ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': PK },
      ...(cursor ? { ExclusiveStartKey: cursor } : {}),
    }));
    for (const item of page.Items || []) {
      if (String(item.SK || '').startsWith('CAMPAIGN#')) out.push(clean(item));
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return out;
}

export async function getSalesCampaign(client: DynamoDBDocumentClient, id: string): Promise<SalesCampaign | null> {
  const page = await client.send(new QueryCommand({
    TableName: TABLE_MARKETING,
    ConsistentRead: true,
    KeyConditionExpression: 'PK = :pk AND SK = :sk',
    ExpressionAttributeValues: { ':pk': PK, ':sk': sk(id) },
  }));
  const item = page.Items?.[0];
  return item ? clean(item) : null;
}

const conflict = () => new SalesCampaignError(409, 'version_conflict', 'This sales campaign changed; reload and try again');

export async function createSalesCampaignRow(client: DynamoDBDocumentClient, campaign: SalesCampaign): Promise<void> {
  try {
    await client.send(new PutCommand({
      TableName: TABLE_MARKETING,
      Item: { PK, SK: sk(campaign.id), ...campaign },
      ConditionExpression: 'attribute_not_exists(PK)',
    }));
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') throw conflict();
    throw error;
  }
}

export async function putSalesCampaignRow(client: DynamoDBDocumentClient, campaign: SalesCampaign, expectedVersion: number): Promise<void> {
  try {
    await client.send(new PutCommand({
      TableName: TABLE_MARKETING,
      Item: { PK, SK: sk(campaign.id), ...campaign },
      ConditionExpression: '#version = :version',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':version': expectedVersion },
    }));
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') throw conflict();
    throw error;
  }
}

export async function deleteSalesCampaignRow(client: DynamoDBDocumentClient, id: string, version: number): Promise<void> {
  try {
    await client.send(new DeleteCommand({
      TableName: TABLE_MARKETING,
      Key: { PK, SK: sk(id) },
      ConditionExpression: '#version = :version',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':version': version },
    }));
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') throw conflict();
    throw error;
  }
}
