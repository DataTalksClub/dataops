import { ScanCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { isDeepStrictEqual } from 'node:util';
import yaml from 'js-yaml';
import { TABLE_SPONSOR_CRM } from '../db/tableNames';
import { compileDefinition, parseDefinition, type ContractDefinition } from './contractDefinition';
import { snapshotDefinition } from './legacyDefinition';
import { templateDefinition, type ContractTemplate } from './templates';

/** The YAML of a converted definition, only if it compiles to exactly the
 * same document: an issued contract must keep rendering unchanged. */
function identicalYaml(id: string, definition: ContractDefinition): string {
  const text = yaml.dump(definition, { lineWidth: -1, noRefs: true });
  const parsed = parseDefinition(text);
  if (typeof parsed === 'string' || !isDeepStrictEqual(compileDefinition(parsed), compileDefinition(definition))) {
    throw new Error('Converted definition differs from the stored document: ' + id);
  }
  return text;
}

/** One-time, idempotent: stores the YAML definition on every contract and
 * template still kept in the retired Markdown format. A contract keeps its
 * source text as evidence for the hash it was signed under, and its
 * timestamps and audit trail are untouched. Everything is converted and
 * compared before the first write. */
export async function migrateContractDefinitions(client: DynamoDBDocumentClient) {
  const updates: UpdateCommand[] = [];
  let contracts = 0;
  let templates = 0;
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new ScanCommand({
      TableName: TABLE_SPONSOR_CRM, ConsistentRead: true, ExclusiveStartKey,
      FilterExpression: 'begins_with(PK, :contract) OR begins_with(PK, :template)',
      ExpressionAttributeValues: { ':contract': 'CONTRACT#', ':template': 'CONTRACT_TEMPLATE#' },
    }));
    for (const item of page.Items || []) {
      const Key = { PK: item.PK, SK: item.SK };
      if (String(item.PK).startsWith('CONTRACT_TEMPLATE#')) {
        if (item.yaml) continue;
        templates += 1;
        updates.push(new UpdateCommand({
          TableName: TABLE_SPONSOR_CRM, Key,
          UpdateExpression: 'SET #yaml = :yaml REMOVE #text, tuitionByOption, countersigner',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeNames: { '#yaml': 'yaml', '#text': 'text' },
          ExpressionAttributeValues: { ':yaml': identicalYaml(item.id, templateDefinition(item as ContractTemplate)) },
        }));
      } else if (item.document?.markdown && !item.document.definition) {
        contracts += 1;
        updates.push(new UpdateCommand({
          TableName: TABLE_SPONSOR_CRM, Key,
          UpdateExpression: 'SET #document.#definition = :yaml, #version = :next',
          ConditionExpression: '#version = :version',
          ExpressionAttributeNames: { '#document': 'document', '#definition': 'definition', '#version': 'version' },
          ExpressionAttributeValues: {
            ':yaml': identicalYaml(item.id, snapshotDefinition(item.document, item.signers || [])),
            ':version': item.version, ':next': item.version + 1,
          },
        }));
      }
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  for (const update of updates) await client.send(update);
  return { contracts, templates };
}
