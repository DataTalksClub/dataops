import { AsyncLocalStorage } from 'node:async_hooks';
import { BatchWriteCommand, DeleteCommand, PutCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_BOOKKEEPING } from './tableNames';

/**
 * Reads of the bookkeeping table by item kind (PK prefix).
 *
 * The table has no index by kind, so listing one kind scans all of it. A
 * computation that needs most kinds at once (the reconciliation snapshot, the
 * finance summary) used to scan the whole table once per kind, seven times
 * over; inside a read snapshot it calls `preloadBookkeepingTable` and the
 * table is scanned once, in parallel segments, and every kind is served from
 * that one read. A write to the table drops the loaded rows, so a read after
 * a write in the same scope goes to storage again.
 */
type Row = Record<string, unknown>;
type ReadSnapshot = { rows: Promise<Row[]> | null };

const readSnapshot = new AsyncLocalStorage<ReadSnapshot>();
/** Parallel scan segments: the table is a few megabytes, and a segment answers up to 1 MB per call. */
const SCAN_SEGMENTS = 4;

/** Share one read of the table between the reads made by `operation`. */
export function withBookkeepingReadSnapshot<T>(operation: () => Promise<T>): Promise<T> {
  if (readSnapshot.getStore()) return operation();
  return readSnapshot.run({ rows: null }, operation);
}

async function scanSegment(client: DynamoDBDocumentClient, segment: number): Promise<Row[]> {
  const rows: Row[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new ScanCommand({
      TableName: TABLE_BOOKKEEPING,
      ConsistentRead: true,
      Segment: segment,
      TotalSegments: SCAN_SEGMENTS,
      ExclusiveStartKey,
    }));
    rows.push(...(page.Items || []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return rows;
}

/**
 * Read the whole table once for this scope, strongly consistent, so the kind
 * reads that follow are served from memory. Outside a scope it does nothing.
 */
export function preloadBookkeepingTable(client: DynamoDBDocumentClient): void {
  const snapshot = readSnapshot.getStore();
  if (!snapshot || snapshot.rows) return;
  const loading = Promise.all(Array.from({ length: SCAN_SEGMENTS }, (_, segment) => scanSegment(client, segment)))
    .then((segments) => segments.flat());
  snapshot.rows = loading;
  // A failed read must not poison later reads in the same scope.
  loading.catch(() => { if (snapshot.rows === loading) snapshot.rows = null; });
}

/** Called by the storage client around every write to the table. */
export function invalidateBookkeepingReadSnapshot(): void {
  const snapshot = readSnapshot.getStore();
  if (snapshot) snapshot.rows = null;
}

/** The loaded rows of this scope, or null when the table has not been preloaded. */
export function loadedBookkeepingRows(): Promise<Row[]> | null {
  return readSnapshot.getStore()?.rows || null;
}

/**
 * Every item whose PK starts with one of the prefixes: from the preloaded
 * table when there is one, otherwise by a filtered scan. `prefixes` maps each
 * expression value name (`:prefix`) to its PK prefix.
 */
export async function scanBookkeepingRows(client: DynamoDBDocumentClient, prefixes: Readonly<Record<string, string>>, consistentRead = false): Promise<Row[]> {
  const loaded = loadedBookkeepingRows();
  if (loaded) {
    const wanted = Object.values(prefixes);
    return (await loaded).filter((row) => {
      const pk = String(row.PK);
      return wanted.some((prefix) => pk.startsWith(prefix));
    });
  }
  const rows: Row[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new ScanCommand({
      TableName: TABLE_BOOKKEEPING,
      ...(consistentRead ? { ConsistentRead: true } : {}),
      // These list reads drain every page and do not consume ScannedCount.
      // The local adapter uses the alias to filter before paging; DynamoDB
      // treats it as an ordinary attribute name.
      FilterExpression: Object.keys(prefixes).map((name) => `begins_with(#dataopsPartition, ${name})`).join(' OR '),
      ExpressionAttributeNames: { '#dataopsPartition': 'PK' },
      ExpressionAttributeValues: { ...prefixes },
      ExclusiveStartKey,
    }));
    rows.push(...(page.Items || []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return rows;
}

/**
 * Whether a storage command writes to the bookkeeping table. Commands are
 * recognised by class, never by `constructor.name`: the Lambda bundle renames
 * classes.
 */
export function writesBookkeepingTable(command: { input?: Record<string, any> }): boolean {
  const input = command.input;
  if (!input) return false;
  if (command instanceof PutCommand || command instanceof UpdateCommand || command instanceof DeleteCommand) {
    return input.TableName === TABLE_BOOKKEEPING;
  }
  if (command instanceof TransactWriteCommand) {
    return (input.TransactItems || []).some((operation: Record<string, any>) =>
      ['Put', 'Update', 'Delete'].some((kind) => operation[kind]?.TableName === TABLE_BOOKKEEPING));
  }
  if (command instanceof BatchWriteCommand) return Boolean(input.RequestItems?.[TABLE_BOOKKEEPING]);
  return false;
}
