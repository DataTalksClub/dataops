import {
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import type { LibraryLifecycle } from '../types';
import { cleanItem as cleanDbItem } from './cleanItem';
import { TABLE_FILES } from './tableNames';
import { readCollectionPage } from './collectionPage';
import type { CursorBinding } from './collectionPagination';

const cleanItem = cleanDbItem<Record<string, unknown>>;

export const LIBRARY_DOC_TYPES = [
  'certificate',
  'contract',
  'filing',
  'policy',
  'report',
  'evidence',
  'other',
] as const;

export type LibraryDocType = (typeof LIBRARY_DOC_TYPES)[number];

export interface LibraryDocumentFilters {
  dossier?: string;
  docType?: string;
  lifecycle?: LibraryLifecycle;
  tag?: string;
  includeArchived?: boolean;
}

export interface LibraryDocumentInput {
  title: string;
  dossier: string;
  docType: LibraryDocType;
  lifecycle: LibraryLifecycle;
  tags?: string[];
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  storageProvider: string;
  storagePath: string;
  storageUri: string;
  createdBy: string;
  sourceTaskId?: string;
  sourceFileId?: string;
  sourceContractId?: string;
}

export type LibraryDocumentPatch = Partial<Pick<LibraryDocumentInput, 'title' | 'dossier' | 'docType' | 'lifecycle' | 'tags'>>;

function libraryKey(id: string): { PK: string; SK: string } {
  return { PK: `FILE#${id}`, SK: `FILE#${id}` };
}

export async function createLibraryDocument(
  client: DynamoDBDocumentClient,
  data: LibraryDocumentInput,
): Promise<Record<string, unknown>> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const item = {
    ...libraryKey(id),
    id,
    library: true,
    createdAt: now,
    updatedAt: now,
    ...data,
  };
  await client.send(new PutCommand({ TableName: TABLE_FILES, Item: item }));
  return cleanItem(item) as Record<string, unknown>;
}

export async function getLibraryDocument(
  client: DynamoDBDocumentClient,
  id: string,
): Promise<Record<string, unknown> | null> {
  const result = await client.send(
    new GetCommand({ TableName: TABLE_FILES, Key: libraryKey(id) }),
  );
  const item = result.Item as Record<string, unknown> | undefined;
  if (!item || item.library !== true) return null;
  return cleanItem(item) as Record<string, unknown>;
}

type LibraryPageBinding = CursorBinding;

export function listLibraryDocumentsPage(
  client: DynamoDBDocumentClient,
  filters: LibraryDocumentFilters,
  binding: LibraryPageBinding,
  pagination: { limit?: unknown; cursor?: unknown },
  matchesQuery?: (item: Record<string, unknown>) => boolean,
) {
  const expressions = ['begins_with(PK, :prefix)', 'library = :lib'];
  const values: Record<string, unknown> = { ':prefix': 'FILE#', ':lib': true };
  const names: Record<string, string> = {};
  if (filters.dossier) {
    expressions.push('#dossier = :dossier');
    names['#dossier'] = 'dossier';
    values[':dossier'] = filters.dossier;
  }
  if (filters.docType) {
    expressions.push('#docType = :docType');
    names['#docType'] = 'docType';
    values[':docType'] = filters.docType;
  }
  if (filters.lifecycle) {
    expressions.push('#lifecycle = :lifecycle');
    names['#lifecycle'] = 'lifecycle';
    values[':lifecycle'] = filters.lifecycle;
  }
  if (filters.tag) {
    expressions.push('contains(tags, :tag)');
    values[':tag'] = filters.tag;
  }
  if (!filters.includeArchived) {
    expressions.push('attribute_not_exists(archivedAt)');
  }
  const command = Object.keys(names).length > 0
    ? {
      FilterExpression: expressions.join(' AND '),
      ExpressionAttributeValues: values,
      ExpressionAttributeNames: names,
    }
    : {
      FilterExpression: expressions.join(' AND '),
      ExpressionAttributeValues: values,
    };
  return readCollectionPage<Record<string, unknown>>({
    client,
    tableName: TABLE_FILES,
    kind: 'scan',
    command,
    binding,
    input: pagination,
    keyFor: (file) => ({ PK: `FILE#${file.id}`, SK: `FILE#${file.id}` }),
    cleanItem: (item) => cleanItem(item) as Record<string, unknown>,
    ...(matchesQuery ? { matches: matchesQuery } : {}),
  });
}

export async function findLibraryDocumentBySha(
  client: DynamoDBDocumentClient,
  sha256: string,
): Promise<Record<string, unknown> | null> {
  const result = await client.send(new ScanCommand({
    TableName: TABLE_FILES,
    FilterExpression: 'begins_with(PK, :prefix) AND library = :lib AND sha256 = :sha',
    ExpressionAttributeValues: { ':prefix': 'FILE#', ':lib': true, ':sha': sha256 },
    Limit: 10,
  }));
  const items = (result.Items || []) as Record<string, unknown>[];
  const active = items.filter((item) => !item.archivedAt);
  const chosen = active[0] || items[0];
  return chosen ? (cleanItem(chosen) as Record<string, unknown>) : null;
}

export async function findLibraryDocumentByContract(
  client: DynamoDBDocumentClient,
  contractId: string,
): Promise<Record<string, unknown> | null> {
  const result = await client.send(new ScanCommand({
    TableName: TABLE_FILES,
    FilterExpression: 'begins_with(PK, :prefix) AND library = :lib AND sourceContractId = :cid',
    ExpressionAttributeValues: { ':prefix': 'FILE#', ':lib': true, ':cid': contractId },
    Limit: 10,
  }));
  const items = (result.Items || []) as Record<string, unknown>[];
  const active = items.filter((item) => !item.archivedAt);
  const chosen = active[0] || items[0];
  return chosen ? (cleanItem(chosen) as Record<string, unknown>) : null;
}

export async function updateLibraryDocument(
  client: DynamoDBDocumentClient,
  id: string,
  patch: LibraryDocumentPatch,
): Promise<Record<string, unknown> | null> {
  const current = await getLibraryDocument(client, id);
  if (!current) return null;
  const now = new Date().toISOString();
  const sets: string[] = ['updatedAt = :now'];
  const values: Record<string, unknown> = { ':now': now };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    sets.push(`#${key} = :${key}`);
    values[`:${key}`] = value;
  }
  const names: Record<string, string> = {};
  for (const key of Object.keys(patch)) {
    if (patch[key as keyof typeof patch] !== undefined) names[`#${key}`] = key;
  }
  await client.send(new UpdateCommand({
    TableName: TABLE_FILES,
    Key: libraryKey(id),
    UpdateExpression: `SET ${sets.join(', ')}`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }));
  return getLibraryDocument(client, id);
}

export async function setLibraryDocumentArchived(
  client: DynamoDBDocumentClient,
  id: string,
  archived: { archivedAt: string; archivedReason?: string } | null,
): Promise<Record<string, unknown> | null> {
  const current = await getLibraryDocument(client, id);
  if (!current) return null;
  const now = new Date().toISOString();
  if (archived) {
    await client.send(new UpdateCommand({
      TableName: TABLE_FILES,
      Key: libraryKey(id),
      UpdateExpression: 'SET archivedAt = :at, updatedAt = :now, archivedReason = :reason',
      ExpressionAttributeValues: {
        ':at': archived.archivedAt,
        ':now': now,
        ':reason': archived.archivedReason || '',
      },
    }));
  } else {
    await client.send(new UpdateCommand({
      TableName: TABLE_FILES,
      Key: libraryKey(id),
      UpdateExpression: 'SET updatedAt = :now REMOVE archivedAt, archivedReason',
      ExpressionAttributeValues: { ':now': now },
    }));
  }
  return getLibraryDocument(client, id);
}
