import { DeleteCommand, GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_SPONSOR_CRM } from '../db/tableNames';
import { definitionTitle, parseDefinition, type ContractDefinition } from './contractDefinition';

/** A reusable contract definition, for projects that issue many identical
 * contracts. A one-off contract does not need one: it is issued straight
 * from a definition. */
export interface ContractTemplate {
  id: string;
  title: string;
  /** The contract definition (contractDefinition.ts). */
  yaml: string;
  createdAt: string;
  createdBy: string;
}

export function parseContractTemplate(id: string, body: Record<string, unknown>, actor: string): ContractTemplate | string {
  const definition = parseDefinition(body.yaml);
  if (typeof definition === 'string') return definition;
  return { id, title: definitionTitle(definition).slice(0, 200), yaml: body.yaml as string, createdAt: new Date().toISOString(), createdBy: actor };
}

/** The definition a template stands for. */
export const templateDefinition = (template: ContractTemplate): ContractDefinition => parseDefinition(template.yaml) as ContractDefinition;

const templateKey = (id: string) => ({ PK: 'CONTRACT_TEMPLATE#' + id, SK: 'CONTRACT_TEMPLATE#' + id });

export async function saveContractTemplate(client: DynamoDBDocumentClient, template: ContractTemplate) {
  await client.send(new PutCommand({
    TableName: TABLE_SPONSOR_CRM, Item: { ...templateKey(template.id), ...template },
    ConditionExpression: 'attribute_not_exists(PK)',
  }));
}

export async function getContractTemplate(client: DynamoDBDocumentClient, id: string): Promise<ContractTemplate | undefined> {
  const { Item } = await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: templateKey(id), ConsistentRead: true }));
  if (!Item) return;
  const { PK: _pk, SK: _sk, ...template } = Item;
  return template as ContractTemplate;
}

export async function deleteContractTemplate(client: DynamoDBDocumentClient, id: string) {
  await client.send(new DeleteCommand({
    TableName: TABLE_SPONSOR_CRM, Key: templateKey(id),
    ConditionExpression: 'attribute_exists(PK)',
  }));
}
