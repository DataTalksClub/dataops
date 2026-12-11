import {
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient, QueryCommandOutput } from '@aws-sdk/lib-dynamodb';
import { taskAttentionDay } from '../taskReadiness';
import type { TaskStatus } from '../types';
import { TABLE_TASKS } from './tableNames';

/**
 * Sparse open-work index on `TABLE_TASKS` (`GSI-OpenQueue`).
 *
 * Only open Tasks (`todo` and `waiting`) carry `openQueuePK` (`'OPEN'`) and
 * `openQueueSK` (`<ownerToken>|<kind>|<attentionDay>|<id>`). Completed, skipped
 * and `RECURRING#` rows omit both attributes and stay out of the index.
 *
 * Because the sort key starts with the encoded owner token followed by urgency
 * kind (`T` for ordinary to-dos, `F` for dated follow-ups/waits, `U` for
 * undated waits) and the YYYY-MM-DD attention day:
 * - an owner-scoped ready read (`owner=me`, `owner=<member>`, `owner=unassigned`)
 *   queries only that owner's due B-tree slices (`<= today`), reading zero rows
 *   of other owners, zero future to-dos, and zero future waiting follow-ups;
 * - each slice streams in exact queue urgency order (`(attentionDay, id)`), so
 *   a bounded request stops reading storage as soon as the output limit or
 *   per-request read budget is reached instead of materializing the backlog;
 * - distinct owners with open work can be discovered in one 1-row leap per
 *   owner (`openQueueSK > '<ownerToken>|~'`, `Limit: 1`).
 */
export const OPEN_QUEUE_INDEX = 'GSI-OpenQueue';
export const OPEN_QUEUE_PK_ATTR = 'openQueuePK';
export const OPEN_QUEUE_SK_ATTR = 'openQueueSK';
export const OPEN_QUEUE_PARTITION = 'OPEN';

export type OpenQueueKind = 'T' | 'F' | 'U';

/**
 * Encode an optional `assigneeId` into an ASCII token whose bytes are all
 * strictly below `'|'` (0x7c) and `'~'` (0x7e), so `<token>|` and `<token>|~`
 * delimit one owner's keys without prefix collisions.
 */
export function encodeOpenQueueOwner(assigneeId: unknown): string {
  const trimmed = typeof assigneeId === 'string' ? assigneeId.trim() : '';
  if (!trimmed) return '_';
  return `u:${encodeURIComponent(trimmed).replace(/~/g, '%7E')}`;
}

export function decodeOpenQueueOwner(token: string): string | null {
  if (token === '_') return null;
  if (!token.startsWith('u:')) return null;
  try {
    return decodeURIComponent(token.slice(2));
  } catch {
    return null;
  }
}

export function extractOwnerTokenFromSortKey(sortKey: unknown): string | null {
  if (typeof sortKey !== 'string') return null;
  const sep = sortKey.indexOf('|');
  return sep > 0 ? sortKey.slice(0, sep) : null;
}

export function parseOpenQueueSortKey(
  sortKey: unknown,
): { ownerToken: string; kind: OpenQueueKind; day: string; id: string } | null {
  if (typeof sortKey !== 'string') return null;
  const first = sortKey.indexOf('|');
  if (first <= 0) return null;
  const second = sortKey.indexOf('|', first + 1);
  if (second !== first + 2) return null;
  const third = sortKey.indexOf('|', second + 1);
  if (third !== second + 11) return null;
  const ownerToken = sortKey.slice(0, first);
  const kind = sortKey.slice(first + 1, second);
  if (kind !== 'T' && kind !== 'F' && kind !== 'U') return null;
  const day = sortKey.slice(second + 1, third);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const id = sortKey.slice(third + 1);
  if (!id) return null;
  return { ownerToken, kind, day, id };
}

export interface TaskOpenQueueKeys {
  openQueuePK: string;
  openQueueSK: string;
}

/**
 * Derive the sparse index keys for a Task-shaped record, or `null` when the
 * record is closed (`done`/`skipped`) or is not a `TASK#` row.
 */
export function deriveTaskOpenQueueKeys(item: Record<string, unknown>): TaskOpenQueueKeys | null {
  if (item.PK !== undefined && (typeof item.PK !== 'string' || !item.PK.startsWith('TASK#'))) {
    return null;
  }
  const status = item.status;
  if (status !== 'todo' && status !== 'waiting') return null;
  const id = typeof item.id === 'string' && item.id.length > 0
    ? item.id
    : (typeof item.PK === 'string' && item.PK.startsWith('TASK#') ? item.PK.slice(5) : '');
  if (!id) return null;

  const waitingFor = typeof item.waitingFor === 'string' ? item.waitingFor : undefined;
  const followUpAt = typeof item.followUpAt === 'string' ? item.followUpAt : undefined;
  const date = typeof item.date === 'string' ? item.date : '';
  const hasFollowUp = status === 'waiting' || Boolean(waitingFor) || Boolean(followUpAt);

  let kind: OpenQueueKind;
  let day: string;
  if (hasFollowUp) {
    const attention = taskAttentionDay({ status: status as TaskStatus, waitingFor, followUpAt, date });
    if (attention && /^\d{4}-\d{2}-\d{2}$/.test(attention)) {
      kind = 'F';
      day = attention;
    } else {
      kind = 'U';
      day = '0000-00-00';
    }
  } else {
    kind = 'T';
    const rawDay = date.slice(0, 10);
    day = /^\d{4}-\d{2}-\d{2}$/.test(rawDay) ? rawDay : '9999-99-99';
  }

  return {
    openQueuePK: OPEN_QUEUE_PARTITION,
    openQueueSK: `${encodeOpenQueueOwner(item.assigneeId)}|${kind}|${day}|${id}`,
  };
}

/**
 * Return a copy of `item` with `openQueuePK`/`openQueueSK` set (for an open
 * `TASK#` row) or stripped (for a closed or non-`TASK#` row).
 */
export function withTaskOpenQueueKeys<T extends Record<string, unknown>>(item: T): T {
  if (typeof item.PK === 'string' && !item.PK.startsWith('TASK#')) return item;
  const keys = deriveTaskOpenQueueKeys(item);
  if (keys) {
    if (item[OPEN_QUEUE_PK_ATTR] === keys.openQueuePK && item[OPEN_QUEUE_SK_ATTR] === keys.openQueueSK) {
      return item;
    }
    return {
      ...item,
      [OPEN_QUEUE_PK_ATTR]: keys.openQueuePK,
      [OPEN_QUEUE_SK_ATTR]: keys.openQueueSK,
    };
  }
  if (!(OPEN_QUEUE_PK_ATTR in item) && !(OPEN_QUEUE_SK_ATTR in item)) return item;
  const copy: Record<string, unknown> = { ...item };
  delete copy[OPEN_QUEUE_PK_ATTR];
  delete copy[OPEN_QUEUE_SK_ATTR];
  return copy as T;
}

/**
 * Append `SET` or `REMOVE` clauses for `openQueuePK`/`openQueueSK` to a
 * partial `UpdateExpression` from the Task's post-update state.
 */
export function applyOpenQueueUpdateParts(
  afterTask: Record<string, unknown>,
  setParts: string[],
  removeParts: string[],
  names: Record<string, string>,
  values: Record<string, unknown>,
): void {
  names['#openQueuePK'] = OPEN_QUEUE_PK_ATTR;
  names['#openQueueSK'] = OPEN_QUEUE_SK_ATTR;
  const keys = deriveTaskOpenQueueKeys(afterTask);
  if (keys) {
    values[':openQueuePK'] = keys.openQueuePK;
    values[':openQueueSK'] = keys.openQueueSK;
    setParts.push('#openQueuePK = :openQueuePK', '#openQueueSK = :openQueueSK');
  } else {
    removeParts.push('#openQueuePK', '#openQueueSK');
  }
}

type Command = { input?: Record<string, any> };

/**
 * Stamp (or strip) `openQueuePK`/`openQueueSK` on every whole-item write to
 * `TABLE_TASKS`. Matched by SDK command class (`instanceof`), never
 * `constructor.name`, so esbuild's class renaming in the Lambda bundle cannot
 * bypass it.
 */
export function stampTaskWrite(command: Command): number {
  const input = command.input;
  if (!input) return 0;
  let stamped = 0;
  const apply = (item: Record<string, unknown>) => {
    const next = withTaskOpenQueueKeys(item);
    if (next[OPEN_QUEUE_PK_ATTR] === OPEN_QUEUE_PARTITION) stamped += 1;
    return next;
  };
  if (command instanceof TransactWriteCommand) {
    input.TransactItems = (input.TransactItems || []).map((operation: Record<string, any>) => {
      if (operation.Put?.TableName === TABLE_TASKS && operation.Put.Item) {
        return { ...operation, Put: { ...operation.Put, Item: apply(operation.Put.Item) } };
      }
      return operation;
    });
  } else if (command instanceof PutCommand) {
    if (input.TableName === TABLE_TASKS && input.Item) input.Item = apply(input.Item);
  } else if (command instanceof BatchWriteCommand) {
    const requests = input.RequestItems?.[TABLE_TASKS];
    if (Array.isArray(requests)) {
      input.RequestItems = {
        ...input.RequestItems,
        [TABLE_TASKS]: requests.map((request: Record<string, any>) => {
          if (request.PutRequest?.Item) return { PutRequest: { Item: apply(request.PutRequest.Item) } };
          return request;
        }),
      };
    }
  }
  return stamped;
}

export interface OpenQueuePopulationOptions {
  apply?: boolean;
  cursor?: string;
  pageLimit?: number;
  maxPages?: number;
}

export interface OpenQueuePopulationReport {
  mode: 'dry-run' | 'applied';
  pagesRead: number;
  scannedOpenTasks: number;
  alreadyIndexed: number;
  planned: number;
  missing: number;
  stale: number;
  applied: number;
  concurrentlyResolved: number;
  done: boolean;
  nextCursor: string | null;
}

interface OpenQueuePopulationCursor {
  status: 'todo' | 'waiting';
  eks: Record<string, unknown> | null;
}

function invalidPopulationCursor(): Error & { statusCode: number } {
  return Object.assign(new Error('Invalid open-queue backfill cursor'), { statusCode: 400 });
}

function decodePopulationCursor(raw: string | undefined): OpenQueuePopulationCursor {
  if (!raw) return { status: 'todo', eks: null };
  if (!/^[A-Za-z0-9_-]+$/.test(raw) || raw.length > 4096) throw invalidPopulationCursor();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalidPopulationCursor();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalidPopulationCursor();
  const obj = parsed as Record<string, unknown>;
  if (obj.status !== 'todo' && obj.status !== 'waiting') throw invalidPopulationCursor();
  if (obj.eks !== null && (!obj.eks || typeof obj.eks !== 'object' || Array.isArray(obj.eks))) {
    throw invalidPopulationCursor();
  }
  return { status: obj.status, eks: obj.eks as Record<string, unknown> | null };
}

function encodePopulationCursor(cursor: OpenQueuePopulationCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

async function stampSingleOpenTaskKeyOnly(
  client: DynamoDBDocumentClient,
  item: Record<string, unknown>,
  expected: TaskOpenQueueKeys,
): Promise<'applied' | 'concurrentlyResolved'> {
  const key = { PK: String(item.PK), SK: String(item.SK) };
  const attempt = async (version: unknown, status: unknown, keys: TaskOpenQueueKeys): Promise<boolean> => {
    try {
      await client.send(new UpdateCommand({
        TableName: TABLE_TASKS,
        Key: key,
        UpdateExpression: 'SET #openQueuePK = :pk, #openQueueSK = :sk',
        ConditionExpression: 'attribute_exists(PK) AND #version = :version AND #status = :status',
        ExpressionAttributeNames: {
          '#openQueuePK': OPEN_QUEUE_PK_ATTR,
          '#openQueueSK': OPEN_QUEUE_SK_ATTR,
          '#version': 'version',
          '#status': 'status',
        },
        ExpressionAttributeValues: {
          ':pk': keys.openQueuePK,
          ':sk': keys.openQueueSK,
          ':version': version,
          ':status': status,
        },
      }));
      return true;
    } catch (error) {
      if ((error as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  };

  if (await attempt(item.version, item.status, expected)) return 'applied';

  // Re-read strongly once: either a concurrent forward write already stamped
  // valid keys (or closed/deleted the Task), or we stamp against its new version.
  const freshResult = await client.send(new GetCommand({
    TableName: TABLE_TASKS,
    Key: key,
    ConsistentRead: true,
    ProjectionExpression: 'PK, SK, #id, #version, #status, assigneeId, #date, waitingFor, followUpAt, openQueuePK, openQueueSK',
    ExpressionAttributeNames: { '#id': 'id', '#version': 'version', '#status': 'status', '#date': 'date' },
  }));
  const fresh = freshResult.Item as Record<string, unknown> | undefined;
  if (!fresh) return 'concurrentlyResolved';
  const freshKeys = deriveTaskOpenQueueKeys(fresh);
  if (!freshKeys) return 'concurrentlyResolved';
  if (fresh[OPEN_QUEUE_PK_ATTR] === freshKeys.openQueuePK && fresh[OPEN_QUEUE_SK_ATTR] === freshKeys.openQueueSK) {
    return 'concurrentlyResolved';
  }
  return (await attempt(fresh.version, fresh.status, freshKeys)) ? 'applied' : 'concurrentlyResolved';
}

/**
 * Bounded, resumable, version-guarded key-only population of `openQueuePK` and
 * `openQueueSK` for pre-existing open (`todo` and `waiting`) Tasks via
 * `GSI-Status` — zero global table scan, zero regular queue export, and zero
 * business mutation (`version`, `updatedAt` and `taskHistory` stay untouched).
 */
export async function populateTaskOpenQueueKeys(
  client: DynamoDBDocumentClient,
  options: OpenQueuePopulationOptions = {},
): Promise<OpenQueuePopulationReport> {
  const apply = options.apply === true;
  const pageLimit = Math.min(Math.max(Math.trunc(options.pageLimit ?? 100), 1), 250);
  const maxPages = Math.min(Math.max(Math.trunc(options.maxPages ?? 2), 1), 10);
  let cursor: OpenQueuePopulationCursor | null = decodePopulationCursor(options.cursor);

  const report: OpenQueuePopulationReport = {
    mode: apply ? 'applied' : 'dry-run',
    pagesRead: 0,
    scannedOpenTasks: 0,
    alreadyIndexed: 0,
    planned: 0,
    missing: 0,
    stale: 0,
    applied: 0,
    concurrentlyResolved: 0,
    done: false,
    nextCursor: null,
  };

  while (cursor && report.pagesRead < maxPages) {
    const result: QueryCommandOutput = await client.send(new QueryCommand({
      TableName: TABLE_TASKS,
      IndexName: 'GSI-Status',
      KeyConditionExpression: '#status = :status',
      ProjectionExpression: 'PK, SK, #id, #version, #status, assigneeId, #date, waitingFor, followUpAt, openQueuePK, openQueueSK',
      ExpressionAttributeNames: {
        '#id': 'id',
        '#version': 'version',
        '#status': 'status',
        '#date': 'date',
      },
      ExpressionAttributeValues: { ':status': cursor.status },
      Limit: pageLimit,
      ...(cursor.eks ? { ExclusiveStartKey: cursor.eks } : {}),
    }));
    report.pagesRead += 1;

    const toApply: Array<{ item: Record<string, unknown>; expected: TaskOpenQueueKeys }> = [];
    for (const raw of (result.Items || []) as Array<Record<string, unknown>>) {
      const expected = deriveTaskOpenQueueKeys(raw);
      if (!expected) continue;
      report.scannedOpenTasks += 1;
      if (raw[OPEN_QUEUE_PK_ATTR] === expected.openQueuePK && raw[OPEN_QUEUE_SK_ATTR] === expected.openQueueSK) {
        report.alreadyIndexed += 1;
        continue;
      }
      report.planned += 1;
      if (raw[OPEN_QUEUE_PK_ATTR] === undefined || raw[OPEN_QUEUE_SK_ATTR] === undefined) {
        report.missing += 1;
      } else {
        report.stale += 1;
      }
      if (apply) toApply.push({ item: raw, expected });
    }

    for (let offset = 0; offset < toApply.length; offset += 25) {
      const chunk = toApply.slice(offset, offset + 25);
      const outcomes = await Promise.all(
        chunk.map(({ item, expected }) => stampSingleOpenTaskKeyOnly(client, item, expected)),
      );
      for (const outcome of outcomes) {
        if (outcome === 'applied') report.applied += 1;
        else report.concurrentlyResolved += 1;
      }
    }

    const nextEks = (result.LastEvaluatedKey as Record<string, unknown> | undefined) ?? null;
    if (nextEks) {
      cursor = { status: cursor.status, eks: nextEks };
    } else if (cursor.status === 'todo') {
      cursor = { status: 'waiting', eks: null };
    } else {
      cursor = null;
    }
  }

  report.done = cursor === null;
  report.nextCursor = cursor ? encodePopulationCursor(cursor) : null;
  return report;
}

/**
 * Count the open rows currently projected in `GSI-OpenQueue` using `Select: COUNT`
 * (zero item bodies transferred) to verify index population completeness.
 */
export async function countOpenQueueIndexRows(client: DynamoDBDocumentClient): Promise<number> {
  let total = 0;
  let eks: Record<string, unknown> | undefined;
  do {
    const result = await client.send(new QueryCommand({
      TableName: TABLE_TASKS,
      IndexName: OPEN_QUEUE_INDEX,
      KeyConditionExpression: 'openQueuePK = :pk',
      ExpressionAttributeValues: { ':pk': OPEN_QUEUE_PARTITION },
      Select: 'COUNT',
      ExclusiveStartKey: eks,
    }));
    total += result.Count ?? 0;
    eks = result.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (eks);
  return total;
}
