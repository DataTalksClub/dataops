/**
 * One-off: put the type-index key back on rows that lost it.
 *
 * From the index shipping (2026-11-27) until the stamp was matched by class
 * again (sponsorCrmTypeIndex.ts), the deployed bundle matched no command, so
 * every whole-item write was stored without GSI5PK and left its type list.
 * This scans the table for indexed rows missing the key and sets only that
 * attribute: never a version, never another field, never a recreated row.
 *
 * Resumable, because a request has a time budget (the edge gives up after
 * 30 s): a call stops inside its budget and says where to continue. A call
 * that stops in the middle of a page hands back that page's own start, so the
 * next call reads it again; rows it already stamped are skipped there. A dry
 * run writes nothing.
 * Delete this file, its route and scripts/backfill-sponsor-crm-entity-type.ts
 * once it has run in production.
 */
import { ScanCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { ENTITY_TYPE_ATTRIBUTE, entityTypeOf } from './sponsorCrmTypeIndex';
import { TABLE_SPONSOR_CRM } from './tableNames';

const MAX_PAGES = 25;
// Stops short of the edge's 30 s with the page in flight and the write after it.
const CALL_BUDGET_MS = 10_000;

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

export type RestampOptions = {
  apply: boolean;
  cursor?: string;
  maxPages?: number;
  /** How long this call may take before it stops; tests shorten it. */
  budgetMs?: number;
};

// `null` is the start of the table, so an interrupted first page can be handed back too.
const encodeCursor = (after: StorageKey | null) => Buffer.from(JSON.stringify(after)).toString('base64url');

function decodeCursor(cursor: string): StorageKey | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { parsed = undefined; }
  if (parsed === null) return undefined;
  const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.entries(parsed) : null;
  const plausible = entries && entries.length >= 1 && entries.length <= 16 && entries.every(([name, value]) =>
    /^[A-Za-z0-9_.:-]{1,128}$/.test(name)
    && (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))));
  if (!plausible) throw Object.assign(new Error('Invalid cursor'), { statusCode: 400 });
  return parsed as StorageKey;
}

export async function restampSponsorCrmEntityType(
  client: DynamoDBDocumentClient,
  options: RestampOptions,
): Promise<RestampReport> {
  const pages = Math.min(Math.max(options.maxPages ?? MAX_PAGES, 1), MAX_PAGES);
  const budgetMs = options.budgetMs ?? CALL_BUDGET_MS;
  const startedAt = Date.now();
  // The start of the page being read: also where to resume if the call stops inside it.
  let pageStart = options.cursor ? decodeCursor(options.cursor) : undefined;
  const report: RestampReport = {
    mode: options.apply ? 'applied' : 'dry-run', scanned: 0, planned: 0, applied: 0, gone: 0, byType: {}, done: false, nextCursor: null,
  };
  for (let page = 0; page < pages; page += 1) {
    const result = await client.send(new ScanCommand({
      TableName: TABLE_SPONSOR_CRM,
      ProjectionExpression: 'PK, SK, #type',
      ExpressionAttributeNames: { '#type': ENTITY_TYPE_ATTRIBUTE },
      ...(pageStart ? { ExclusiveStartKey: pageStart } : {}),
    }));
    report.scanned += result.Items?.length || 0;
    let outOfTime = false;
    for (const row of result.Items || []) {
      const type = entityTypeOf(row.PK);
      if (!type || row[ENTITY_TYPE_ATTRIBUTE] === type) continue;
      if (options.apply && Date.now() - startedAt >= budgetMs) {
        outOfTime = true;
        break;
      }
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
    if (outOfTime) break;
    const end = result.LastEvaluatedKey as StorageKey | undefined;
    if (!end) {
      report.done = true;
      break;
    }
    pageStart = end;
    if (Date.now() - startedAt >= budgetMs) break;
  }
  report.nextCursor = report.done ? null : encodeCursor(pageStart ?? null);
  return report;
}
