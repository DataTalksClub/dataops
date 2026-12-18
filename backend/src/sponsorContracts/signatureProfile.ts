import { DeleteCommand, GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_USERS } from '../db/tableNames';
import type { Ink } from './phoneSignature';

const key = (userId: string) => ({ PK: 'CONTRACT_SIGNATURE#' + userId, SK: 'PROFILE' });

export async function savedSignature(client: DynamoDBDocumentClient, userId: string) {
  const { Item } = await client.send(new GetCommand({ TableName: TABLE_USERS, Key: key(userId), ConsistentRead: true }));
  return Item as { ink: Ink; revision: string } | undefined;
}

export async function saveSignature(client: DynamoDBDocumentClient, userId: string, ink: Ink) {
  const revision = crypto.randomUUID();
  await client.send(new PutCommand({ TableName: TABLE_USERS, Item: { ...key(userId), ink, revision } }));
  return { revision };
}

export async function deleteSignature(client: DynamoDBDocumentClient, userId: string) {
  await client.send(new DeleteCommand({ TableName: TABLE_USERS, Key: key(userId) }));
}
