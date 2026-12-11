import { BatchWriteCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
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
 *   a bounded `limit` stops reading storage as soon as `limit + 1` ready Tasks
 *   are found instead of materializing the whole open backlog;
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
