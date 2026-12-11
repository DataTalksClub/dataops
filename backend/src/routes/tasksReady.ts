import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { attachLinkedCards } from '../cards/taskCardLinkView';
import { matchesBrowserRequirementFilter, parseBrowserRequirementFilter } from '../browserRequirement';
import type { BrowserRequirementFilter } from '../browserRequirement';
import {
  CollectionCursorError,
  decodeCollectionCursor,
  encodeCollectionCursor,
  parseCollectionLimit,
  type CursorBinding,
} from '../db/collectionPagination';
import { TABLE_TASKS } from '../db/tableNames';
import { attachPrerequisites } from '../db/taskDependencies';
import { attachSubjects } from '../db/taskSubjects';
import { listTasksByStatus, listTasksByStatusDueThrough } from '../db/tasks';
import { resolveInteractiveActor } from '../identity/actor';
import { TeamDirectory } from '../identity/directory';
import {
  matchesOwnerFilter,
  resolveOwnerFilter,
  type OwnerFilter,
} from '../identity/ownerFilter';
import { projectTasks } from '../identity/projections';
import { berlinToday } from '../relativeDates';
import { matchesRequiresFilter, parseResourceList } from '../resources/vocabulary';
import type { RequiresFilter } from '../resources/vocabulary';
import { DUE_SEGMENT_ORDER, dueSegment, isTaskDue, taskAttentionDay } from '../taskReadiness';
import type { LambdaEvent, LambdaResponse, Task } from '../types';
import { jsonResponse, JSON_HEADERS } from '../http';
import {
  MAX_TASKS_LIST_BYTES,
  RESPONSE_ENVELOPE_RESERVE_BYTES,
  storeListSnapshot,
  takeListSnapshot,
} from './tasks';

/**
 * `GET /api/tasks/ready`: the work someone can do right now, and nothing
 * else. An open Task is ready when it is due (overdue, due today, or a
 * follow-up that has come due), is not snoozed or timed for later, and every
 * prerequisite is done or skipped. The caller's own Tasks come first, then
 * their teammates'.
 *
 * The reads stay proportional to what is due, never to the backlog behind
 * it. Two bounded GSI-Status ranges select the candidates (every to-do dated
 * up to today, and the waiting Tasks); prerequisites are resolved only for
 * the candidates that survive the free filters; subjects, linked Cards and
 * names are projected only for the page that is returned. Nothing is
 * scanned, and a Task that is still blocked is never enriched or returned.
 */

type ReadyTask = Awaited<ReturnType<typeof attachPrerequisites<Task>>>[number];

interface ReadyFilters {
  owner: OwnerFilter | null;
  requires: RequiresFilter;
  browser: BrowserRequirementFilter | undefined;
}

/**
 * Rows a ready page may read to count what depends on its Tasks (see
 * `countDownstream`): the same order as the candidate reads themselves, so
 * the count never costs more than the list it decorates.
 */
export const READY_DOWNSTREAM_ROW_BUDGET = 300;

/**
 * Exact number of open Tasks that directly depend on each ready Task of the
 * page, read from its Card's task list as `id`, `status` and `dependsOn`
 * only: a count, never a dependent's details. One bounded index read per
 * Card, in queue order, until the row budget is spent; a Card that does not
 * fit is left uncounted, and so are the Cards after it.
 */
export async function countDownstream(
  client: DynamoDBDocumentClient,
  page: ReadyTask[],
): Promise<{ counts: Map<string, number>; complete: boolean }> {
  const counts = new Map<string, number>();
  let budget = READY_DOWNSTREAM_ROW_BUDGET;
  const cards = [...new Set(page.map((task) => task.cardId).filter((id): id is string => Boolean(id)))];
  for (const cardId of cards) {
    if (budget <= 0) return { counts, complete: false };
    const ofCard = new Map<string, number>();
    let exclusiveStartKey: Record<string, unknown> | undefined;
    for (;;) {
      const result = await client.send(new QueryCommand({
        TableName: TABLE_TASKS,
        IndexName: 'GSI-Card',
        KeyConditionExpression: 'cardId = :cardId',
        ProjectionExpression: '#id, #status, dependsOn',
        ExpressionAttributeNames: { '#id': 'id', '#status': 'status' },
        ExpressionAttributeValues: { ':cardId': cardId },
        Limit: budget,
        ExclusiveStartKey: exclusiveStartKey,
      }));
      budget -= result.ScannedCount ?? 0;
      for (const item of result.Items || []) {
        if (item.status !== 'todo' && item.status !== 'waiting') continue;
        for (const id of Array.isArray(item.dependsOn) ? item.dependsOn : []) {
          if (id !== item.id) ofCard.set(String(id), (ofCard.get(String(id)) || 0) + 1);
        }
      }
      exclusiveStartKey = result.LastEvaluatedKey;
      // A Card larger than what is left of the budget would only give a
      // floor, so it is not counted at all.
      if (!exclusiveStartKey) break;
      if (budget <= 0) return { counts, complete: false };
    }
    for (const [id, count] of ofCard) counts.set(id, count);
  }
  return { counts, complete: true };
}

function isMine(task: Pick<Task, 'assigneeId'>, actorId: string): boolean {
  return actorId !== '' && (task.assigneeId || '').trim() === actorId;
}

/** Most urgent first: the caller's own Tasks, then their teammates'. */
function byUrgency(today: string, actorId: string) {
  return (left: ReadyTask, right: ReadyTask): number => (
    Number(isMine(right, actorId)) - Number(isMine(left, actorId))
    || DUE_SEGMENT_ORDER.indexOf(dueSegment(left, today)) - DUE_SEGMENT_ORDER.indexOf(dueSegment(right, today))
    || taskAttentionDay(left).localeCompare(taskAttentionDay(right))
    || left.id.localeCompare(right.id)
  );
}

/**
 * Every ready Task, in queue order. The candidate reads are the two status
 * ranges; the prerequisite reads are paid only by the candidates that
 * passed the free filters.
 */
async function loadReady(
  client: DynamoDBDocumentClient,
  directory: TeamDirectory,
  filters: ReadyFilters,
  actorId: string,
  today: string,
  nowMs: number,
): Promise<ReadyTask[]> {
  const [todos, waiting] = await Promise.all([
    listTasksByStatusDueThrough(client, 'todo', today),
    listTasksByStatus(client, 'waiting'),
  ]);
  await directory.loadAll();
  const activeMemberIds = await directory.activeMemberIds();
  const due = [...todos, ...waiting].filter((task) => (
    isTaskDue(task, today, nowMs)
    && (!filters.owner || matchesOwnerFilter(task.assigneeId, filters.owner, activeMemberIds))
    && matchesRequiresFilter(task.requires, filters.requires)
    && matchesBrowserRequirementFilter(task.browserRequirement, filters.browser)
  ));
  return (await attachPrerequisites(client, due))
    .filter((task) => !task.blocked)
    .sort(byUrgency(today, actorId));
}

/**
 * What a ready row leaves to `GET /api/tasks/:id`. A ready list is read to
 * pick the next step, so the audit trails and provenance that make a full
 * row several times larger stay behind a pointer: the Task id.
 */
const READY_ROW_DETAIL_FIELDS = [
  'templateDefinitionSnapshot',
  'historyActors',
  'taskHistory',
  'notesLog',
  'sourceDocIds',
  'validation',
  'artifactRefs',
  'auditEventRefs',
] as const;

/** The ready row: the projected Task without its detail-only trails. */
function readyRow(task: ReadyTask): Record<string, unknown> {
  const row: Record<string, unknown> = { ...task };
  for (const field of READY_ROW_DETAIL_FIELDS) delete row[field];
  return row;
}

export async function handleReadyTasksRoute(
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse> {
  const actorResult = await resolveInteractiveActor(client, event, 'work-read');
  if (!actorResult.ok) return actorResult.response;
  const actor = actorResult.actor;

  const params = event.queryStringParameters || {};
  const ownerParse = await resolveOwnerFilter(client, params.owner, actor);
  if (!ownerParse.ok) return jsonResponse(400, { error: ownerParse.error });

  // The same required-resource and browser filters as `GET /api/tasks`.
  const requires: RequiresFilter = {};
  for (const [param, key] of [['requires', 'anyOf'], ['excludeRequires', 'noneOf'], ['canDo', 'within']] as const) {
    const raw = params[param];
    if (raw === undefined) continue;
    const parsed = parseResourceList(raw, param);
    if (!parsed.ok) return jsonResponse(400, { error: parsed.error });
    requires[key] = parsed.ids;
  }
  let browser: BrowserRequirementFilter | undefined;
  if (params.browser !== undefined) {
    const parsed = parseBrowserRequirementFilter(params.browser);
    if (!parsed.ok) return jsonResponse(400, { error: parsed.error });
    browser = parsed.filter;
  }
  let limit: number;
  try {
    limit = parseCollectionLimit(params.limit);
  } catch (error) {
    if (error instanceof CollectionCursorError) {
      return jsonResponse(400, { error: 'Invalid pagination input', code: 'invalid_pagination_input' });
    }
    throw error;
  }

  const today = berlinToday();
  const filters: ReadyFilters = { owner: ownerParse.filter, requires, browser };
  const binding: CursorBinding = {
    collection: 'tasks-ready',
    // The day is part of the binding: a cursor kept past midnight re-reads.
    filters: { ...filters, today },
    principal: actor.id || 'test-bypass',
  };
  let offset = 0;
  let snapshotId: string | undefined;
  if (params.cursor !== undefined) {
    try {
      const decoded = await decodeCollectionCursor(binding, params.cursor);
      offset = Number(decoded.offset ?? 0);
      snapshotId = typeof decoded.snapshot === 'string' ? decoded.snapshot : undefined;
      if (!Number.isSafeInteger(offset) || offset < 0) {
        return jsonResponse(400, { error: 'Invalid pagination input', code: 'invalid_pagination_input' });
      }
    } catch (error) {
      if (error instanceof CollectionCursorError) {
        return jsonResponse(400, { error: 'Invalid pagination input', code: 'invalid_pagination_input' });
      }
      throw error;
    }
  }

  // A later page of one listing reuses what its first page read (see
  // `takeListSnapshot`); only a cursor that lands elsewhere reads again.
  const snapshotBinding = JSON.stringify(binding);
  const snapshot = takeListSnapshot(snapshotId, snapshotBinding);
  const directory = new TeamDirectory(client);
  const ready = snapshot
    ? snapshot.tasks as ReadyTask[]
    : await loadReady(client, directory, filters, actor.id, today, Date.now());
  const page = ready.slice(offset, offset + limit);

  const rows = await projectTasks(
    directory,
    await attachLinkedCards(client, await attachSubjects(client, page)),
  );
  const { counts, complete } = page.some((task) => task.cardId)
    ? await countDownstream(client, page)
    : { counts: new Map<string, number>(), complete: true };
  const listTasks = rows.map((row) => ({
    ...readyRow(row),
    mine: isMine(row, actor.id),
    ...(row.cardId && counts.has(row.id) ? { downstream: counts.get(row.id) } : {}),
  }));

  // The same byte budget as every tasks list: emit the largest prefix that
  // fits; the cursor continues after the last emitted row.
  let take = 0;
  let rowsBytes = RESPONSE_ENVELOPE_RESERVE_BYTES;
  while (take < listTasks.length) {
    const rowBytes = Buffer.byteLength(JSON.stringify(listTasks[take])) + 1;
    if (take > 0 && rowsBytes + rowBytes > MAX_TASKS_LIST_BYTES) break;
    rowsBytes += rowBytes;
    take += 1;
  }

  const mine = ready.filter((task) => isMine(task, actor.id)).length;
  const responseBody: Record<string, unknown> = {
    tasks: listTasks.slice(0, take),
    counts: { mine, others: ready.length - mine },
    downstream: complete ? 'complete' : 'partial',
  };
  const nextOffset = offset + take;
  if (nextOffset < ready.length) {
    const nextSnapshotId = snapshotId
      || storeListSnapshot({ binding: snapshotBinding, tasks: ready as Task[], prereqsAttached: true });
    responseBody.nextCursor = await encodeCollectionCursor(binding, { offset: nextOffset, snapshot: nextSnapshotId });
  }
  return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify(responseBody) };
}
