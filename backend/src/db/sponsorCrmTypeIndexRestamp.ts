/**
 * One-off: put the type-index key back on rows that lost it.
 *
 * From the index shipping (2026-11-27) until the stamp was matched by class
 * again (sponsorCrmTypeIndex.ts), the deployed bundle matched no command, so
 * every whole-item write was stored without GSI5PK and left its type list.
 * This scans the table for indexed rows missing the key and sets only that
 * attribute: never a version, never another field, never a recreated row.
 *
 * Resumable, because the Lambda has a time budget: a call scans a bounded
 * number of pages and says where to continue. A dry run writes nothing.
 * Delete this file, its route and scripts/backfill-sponsor-crm-entity-type.ts
 * once it has run in production.
 */
import { ScanCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { ENTITY_TYPE_ATTRIBUTE, entityTypeOf } from './sponsorCrmTypeIndex';
import { TABLE_SPONSOR_CRM } from './tableNames';

const MAX_PAGES = 25;
// Well inside the function's 60 s, leaving room for the page in flight.
const PAGE_BUDGET_MS = 20_000;

type StorageKey = Record<string, unknown>;

export type RestampReport = {
  mode: 'dry-run' | 'applied';
  /** Rows read this call, indexed or not. */
  scanned: number;
  /** Indexed rows found without the key this call. */
  planned: number;
  /** Rows that received the key; 0 in a dry run. */
  applied: number;
  /** Rows that changed under the pass: deleted, or stamped by a concurrent write. */
  gone: number;
  byType: Record<string, number>;
  /** True when this call reached the end of the table. */
  done: boolean;
  /** Where the next call continues; null once done. */
  nextCursor: string | null;
};

const encodeCursor = (key: StorageKey) => Buffer.from(JSON.stringify(key)).toString('base64url');

function decodeCursor(cursor: string): StorageKey {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { parsed = null; }
  const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.entries(parsed) : null;
  const plausible = entries && entries.length >= 1 && entries.length <= 16 && entries.every(([name, value]) =>
    /^[A-Za-z0-9_.:-]{1,128}$/.test(name)
    && (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))));
  if (!plausible) throw Object.assign(new Error('Invalid cursor'), { statusCode: 400 });
  return parsed as StorageKey;
}

export async function restampSponsorCrmEntityType(
  client: DynamoDBDocumentClient,
  options: { apply: boolean; cursor?: string; maxPages?: number },
): Promise<RestampReport> {
  const pages = Math.min(Math.max(options.maxPages ?? MAX_PAGES, 1), MAX_PAGES);
  const startedAt = Date.now();
  let start = options.cursor ? decodeCursor(options.cursor) : undefined;
  const report: RestampReport = {
    mode: options.apply ? 'applied' : 'dry-run', scanned: 0, planned: 0, applied: 0, gone: 0, byType: {}, done: false, nextCursor: null,
  };
  for (let page = 0; page < pages; page += 1) {
    const result = await client.send(new ScanCommand({
      TableName: TABLE_SPONSOR_CRM,
      ProjectionExpression: 'PK, SK, #type',
      ExpressionAttributeNames: { '#type': ENTITY_TYPE_ATTRIBUTE },
      ...(start ? { ExclusiveStartKey: start } : {}),
    }));
    report.scanned += result.Items?.length || 0;
    for (const row of result.Items || []) {
      const type = entityTypeOf(row.PK);
      if (!type || row[ENTITY_TYPE_ATTRIBUTE] === type) continue;
      report.planned += 1;
      report.byType[type] = (report.byType[type] || 0) + 1;
      if (!options.apply) continue;
      try {
        await client.send(new UpdateCommand({
          TableName: TABLE_SPONSOR_CRM,
          Key: { PK: row.PK, SK: row.SK },
          UpdateExpression: 'SET #type = :type',
          // A row deleted mid-pass is not recreated; a key that landed meanwhile is not rewritten.
          ConditionExpression: 'attribute_exists(PK) AND attribute_not_exists(#type)',
          ExpressionAttributeNames: { '#type': ENTITY_TYPE_ATTRIBUTE },
          ExpressionAttributeValues: { ':type': type },
        }));
        report.applied += 1;
      } catch (error) {
        if ((error as Error).name !== 'ConditionalCheckFailedException') throw error;
        report.gone += 1;
      }
    }
    start = result.LastEvaluatedKey as StorageKey | undefined;
    if (!start) {
      report.done = true;
      break;
    }
    if (Date.now() - startedAt > PAGE_BUDGET_MS) break;
  }
  report.nextCursor = report.done || !start ? null : encodeCursor(start);
  return report;
}
