import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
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
import { TABLE_CARDS, TABLE_TASKS } from '../db/tableNames';
import { attachPrerequisites } from '../db/taskDependencies';
import {
  OPEN_QUEUE_INDEX,
  OPEN_QUEUE_PARTITION,
  encodeOpenQueueOwner,
  extractOwnerTokenFromSortKey,
} from '../db/taskOpenQueueIndex';
import { attachSubjects } from '../db/taskSubjects';
import { cleanTaskRecord } from '../db/tasks';
import { resolveInteractiveActor } from '../identity/actor';
import { TeamDirectory } from '../identity/directory';
import {
  resolveOwnerFilter,
  type OwnerFilter,
} from '../identity/ownerFilter';
import { projectTasks } from '../identity/projections';
import { addDays, berlinToday } from '../relativeDates';
import { matchesRequiresFilter, parseResourceList } from '../resources/vocabulary';
import type { RequiresFilter } from '../resources/vocabulary';
import { isTaskDue, taskAttentionDay } from '../taskReadiness';
import type { LambdaEvent, LambdaResponse, Task } from '../types';
import { jsonResponse, JSON_HEADERS } from '../http';
import {
  MAX_TASKS_LIST_BYTES,
  RESPONSE_ENVELOPE_RESERVE_BYTES,
} from './tasks';

/**
 * `GET /api/tasks/ready`: only work someone can execute right now.
 *
 * Candidates stream in bounded pages from `GSI-OpenQueue`, where only open
 * (`todo` and `waiting`) Tasks live, keyed by
 * `<ownerToken>|<kind>|<attentionDay>|<id>`:
 * - an owner-scoped request (`owner=me`, `owner=<member>`, `owner=unassigned`)
 *   queries only that owner's due slices (`<= today`), reading zero rows of
 *   other owners, zero future to-dos, zero future waiting follow-ups, and zero
 *   closed Tasks;
 * - the default owner-first request streams the caller's own slices first and
 *   touches teammates' slices only when the caller's ready work does not fill
 *   the requested page;
 * - storage reads and prerequisite checks stop as soon as `limit + 1` ready
 *   Tasks are collected, and continuation cursors seek statelessly past the
 *   last emitted `(phase, seg, day, id)` coordinate.
 */

type ReadyTask = Awaited<ReturnType<typeof attachPrerequisites<Task>>>[number];

interface ReadyFilters {
  owner: OwnerFilter | null;
  requires: RequiresFilter;
  browser: BrowserRequirementFilter | undefined;
}

/** Default bounded first-page size when `limit` is omitted. */
export const DEFAULT_READY_LIMIT = 25;

/**
 * Maximum `GSI-Card` rows a single ready page reads to decorate Tasks with
 * direct open-dependent counts (`downstream`).
 */
export const READY_DOWNSTREAM_ROW_BUDGET = 300;

type SegmentIndex = 0 | 1 | 2 | 3;
type PhaseIndex = 0 | 1;

interface ReadyCursorPosition {
  phase: PhaseIndex;
  seg: SegmentIndex;
  day: string;
  id: string;
}

interface PositionedReadyTask {
  task: ReadyTask;
  pos: ReadyCursorPosition;
}

async function readCardTaskCounts(
  client: DynamoDBDocumentClient,
  cardId: string,
): Promise<{ taskCount?: number; openTaskCount?: number }> {
  const result = await client.send(new GetCommand({
    TableName: TABLE_CARDS,
    Key: { PK: `CARD#${cardId}`, SK: `CARD#${cardId}` },
    ProjectionExpression: 'taskCount, openTaskCount',
  }));
  const item = result.Item as { taskCount?: unknown; openTaskCount?: unknown } | undefined;
  return {
    ...(Number.isInteger(item?.taskCount) ? { taskCount: item!.taskCount as number } : {}),
    ...(Number.isInteger(item?.openTaskCount) ? { openTaskCount: item!.openTaskCount as number } : {}),
  };
}

/**
 * Exact number of open Tasks on the same Card that directly depend on each
 * ready Task of `page`, read as `id`, `status` and `dependsOn` only.
 *
 * Uses the Card's maintained `openTaskCount` / `taskCount` aggregate first:
 * - when `openTaskCount <= 1`, no other open Task exists on the Card, so the
 *   count is 0 without querying `GSI-Card`;
 * - when `taskCount` exceeds the remaining row budget, the oversized Card is
 *   skipped without wasting `GSI-Card` reads, leaving remaining budget for
 *   smaller Cards on the page.
 */
export async function countDownstream(
  client: DynamoDBDocumentClient,
  page: ReadyTask[],
): Promise<{ counts: Map<string, number>; complete: boolean }> {
  const counts = new Map<string, number>();
  let complete = true;
  let budget = READY_DOWNSTREAM_ROW_BUDGET;
  const pageCountByCard = new Map<string, number>();
  for (const task of page) {
    if (task.cardId) pageCountByCard.set(task.cardId, (pageCountByCard.get(task.cardId) || 0) + 1);
  }
  const cards = [...pageCountByCard.keys()];
  const aggregates = new Map(
    await Promise.all(cards.map(async (cardId) => [cardId, await readCardTaskCounts(client, cardId)] as const)),
  );

  for (const cardId of cards) {
    const agg = aggregates.get(cardId);
    const onPage = pageCountByCard.get(cardId) || 1;
    if (agg?.openTaskCount !== undefined && agg.openTaskCount <= 1 && agg.openTaskCount >= onPage) {
      continue;
    }
    if (budget <= 0 || (agg?.taskCount !== undefined && agg.taskCount > budget)) {
      complete = false;
      continue;
    }

    const ofCard = new Map<string, number>();
    let exclusiveStartKey: Record<string, unknown> | undefined;
    let fits = true;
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
      budget -= result.ScannedCount ?? (result.Items?.length ?? 0);
      for (const item of result.Items || []) {
        if (item.status !== 'todo' && item.status !== 'waiting') continue;
        for (const id of Array.isArray(item.dependsOn) ? item.dependsOn : []) {
          if (id !== item.id) ofCard.set(String(id), (ofCard.get(String(id)) || 0) + 1);
        }
      }
      exclusiveStartKey = result.LastEvaluatedKey;
      if (!exclusiveStartKey) break;
      if (budget <= 0) {
        fits = false;
        complete = false;
        break;
      }
    }
    if (fits) {
      for (const [id, count] of ofCard) counts.set(id, count);
    }
  }
  return { counts, complete };
}

function isMine(task: Pick<Task, 'assigneeId'>, actorId: string): boolean {
  return actorId !== '' && (task.assigneeId || '').trim() === actorId;
}

function segmentBounds(
  ownerToken: string,
  seg: SegmentIndex,
  today: string,
  yesterday: string,
  resume: { day: string; id: string } | null,
): { start: string; end: string } | null {
  let defaultStart: string;
  let end: string;
  let kind: 'T' | 'F' | 'U';
  if (seg === 0) {
    kind = 'T';
    defaultStart = `${ownerToken}|T|0000-00-00`;
    end = `${ownerToken}|T|${yesterday}~`;
  } else if (seg === 1) {
    kind = 'F';
    defaultStart = `${ownerToken}|F|0000-00-00`;
    end = `${ownerToken}|F|${today}~`;
  } else if (seg === 2) {
    kind = 'T';
    defaultStart = `${ownerToken}|T|${today}|`;
    end = `${ownerToken}|T|${today}~`;
  } else {
    kind = 'U';
    defaultStart = `${ownerToken}|U|0000-00-00|`;
    end = `${ownerToken}|U|0000-00-00~`;
  }
  let start = defaultStart;
  if (resume) {
    const resumeKey = `${ownerToken}|${kind}|${resume.day}|${resume.id}`;
    if (resumeKey > start) start = resumeKey;
  }
  return start <= end ? { start, end } : null;
}

function compareDayId(left: { day: string; id: string }, right: { day: string; id: string }): number {
  if (left.day !== right.day) return left.day < right.day ? -1 : 1;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  return 0;
}

/**
 * Discover distinct open-work owner tokens in `GSI-OpenQueue` in one 1-row
 * B-tree leap per owner (`openQueueSK > '<ownerToken>|~'`, `Limit: 1`), so
 * unlisted or unassigned owners are found without scanning future Tasks.
 */
async function discoverOtherOpenOwnerTokens(
  client: DynamoDBDocumentClient,
  excludeToken: string | null,
): Promise<string[]> {
  const owners: string[] = [];
  let after = '';
  for (let guard = 0; guard < 200; guard += 1) {
    const result = await client.send(new QueryCommand({
      TableName: TABLE_TASKS,
      IndexName: OPEN_QUEUE_INDEX,
      KeyConditionExpression: after
        ? 'openQueuePK = :pk AND openQueueSK > :after'
        : 'openQueuePK = :pk',
      ExpressionAttributeValues: {
        ':pk': OPEN_QUEUE_PARTITION,
        ...(after ? { ':after': after } : {}),
      },
      ProjectionExpression: 'openQueueSK',
      Limit: 1,
    }));
    const token = extractOwnerTokenFromSortKey(result.Items?.[0]?.openQueueSK);
    if (!token) break;
    if (token !== excludeToken) owners.push(token);
    after = `${token}|~`;
  }
  return owners;
}

interface OwnerSliceStream {
  ownerToken: string;
  start: string;
  end: string;
  buffer: Array<{ task: Task; day: string }>;
  eks: Record<string, unknown> | undefined;
  done: boolean;
}

async function streamSegment(
  client: DynamoDBDocumentClient,
  ownerTokens: string[],
  phase: PhaseIndex,
  seg: SegmentIndex,
  filters: ReadyFilters,
  today: string,
  yesterday: string,
  nowMs: number,
  resume: { day: string; id: string } | null,
  collected: PositionedReadyTask[],
  target: number,
): Promise<void> {
  if (ownerTokens.length === 0 || collected.length >= target) return;

  const streams: OwnerSliceStream[] = [];
  for (const ownerToken of ownerTokens) {
    const bounds = segmentBounds(ownerToken, seg, today, yesterday, resume);
    if (bounds) {
      streams.push({
        ownerToken,
        start: bounds.start,
        end: bounds.end,
        buffer: [],
        eks: undefined,
        done: false,
      });
    }
  }

  const refill = async (stream: OwnerSliceStream, pageLimit: number): Promise<void> => {
    while (stream.buffer.length === 0 && !stream.done) {
      const result = await client.send(new QueryCommand({
        TableName: TABLE_TASKS,
        IndexName: OPEN_QUEUE_INDEX,
        KeyConditionExpression: 'openQueuePK = :pk AND openQueueSK BETWEEN :start AND :end',
        ExpressionAttributeValues: {
          ':pk': OPEN_QUEUE_PARTITION,
          ':start': stream.start,
          ':end': stream.end,
        },
        Limit: pageLimit,
        ExclusiveStartKey: stream.eks,
      }));
      for (const raw of result.Items || []) {
        const task = cleanTaskRecord(raw as Record<string, unknown>);
        if (!task) continue;
        const day = seg === 3 ? '0000-00-00' : (taskAttentionDay(task) || '0000-00-00');
        if (resume && compareDayId({ day, id: task.id }, resume) <= 0) continue;
        if (
          isTaskDue(task, today, nowMs)
          && matchesRequiresFilter(task.requires, filters.requires)
          && matchesBrowserRequirementFilter(task.browserRequirement, filters.browser)
        ) {
          stream.buffer.push({ task, day });
        }
      }
      stream.eks = result.LastEvaluatedKey as Record<string, unknown> | undefined;
      if (!stream.eks) stream.done = true;
    }
  };

  while (collected.length < target && streams.length > 0) {
    const needed = target - collected.length;
    const empty = streams.filter((s) => s.buffer.length === 0 && !s.done);
    if (empty.length > 0) {
      const perStreamLimit = streams.length === 1
        ? Math.min(Math.max(needed + 4, 8), 64)
        : Math.min(Math.max(Math.ceil(needed / streams.length) + 3, 6), 32);
      await Promise.all(empty.map((s) => refill(s, perStreamLimit)));
    }
    for (let i = streams.length - 1; i >= 0; i -= 1) {
      if (streams[i].buffer.length === 0 && streams[i].done) streams.splice(i, 1);
    }
    if (streams.length === 0) break;

    const batch: Array<{ task: Task; day: string }> = [];
    while (batch.length < needed && streams.length > 0) {
      let bestIdx = 0;
      for (let i = 1; i < streams.length; i += 1) {
        const left = streams[i].buffer[0];
        const right = streams[bestIdx].buffer[0];
        if (compareDayId({ day: left.day, id: left.task.id }, { day: right.day, id: right.task.id }) < 0) {
          bestIdx = i;
        }
      }
      const chosen = streams[bestIdx];
      batch.push(chosen.buffer.shift()!);
      if (chosen.buffer.length === 0) {
        if (chosen.done) {
          streams.splice(bestIdx, 1);
        } else {
          // Chosen stream has more unread pages in DynamoDB whose next key may
          // precede other streams' heads; resolve this batch first, then refill.
          break;
        }
      }
    }

    const withPrereqs = await attachPrerequisites(client, batch.map((entry) => entry.task));
    for (let i = 0; i < withPrereqs.length && collected.length < target; i += 1) {
      const candidate = withPrereqs[i];
      if (!candidate.blocked) {
        collected.push({
          task: candidate,
          pos: { phase, seg, day: batch[i].day, id: candidate.id },
        });
      }
    }
  }
}

async function streamReadyTasks(
  client: DynamoDBDocumentClient,
  directory: TeamDirectory,
  filters: ReadyFilters,
  actorId: string,
  today: string,
  nowMs: number,
  target: number,
  cursor: ReadyCursorPosition | null,
): Promise<PositionedReadyTask[]> {
  const yesterday = addDays(today, -1);
  const callerToken = actorId ? encodeOpenQueueOwner(actorId) : null;

  let phase0Owners: string[] = [];
  let loadPhase1Owners: () => Promise<string[]>;

  if (filters.owner?.kind === 'me') {
    phase0Owners = [encodeOpenQueueOwner(filters.owner.userId)];
    loadPhase1Owners = async () => [];
  } else if (filters.owner?.kind === 'user') {
    const token = encodeOpenQueueOwner(filters.owner.userId);
    if (callerToken && token === callerToken) {
      phase0Owners = [token];
      loadPhase1Owners = async () => [];
    } else {
      loadPhase1Owners = async () => [token];
    }
  } else if (filters.owner?.kind === 'unassigned') {
    loadPhase1Owners = async () => ['_'];
  } else if (filters.owner?.kind === 'team') {
    const activeMemberIds = await directory.activeMemberIds();
    if (callerToken && activeMemberIds.has(actorId)) {
      phase0Owners = [callerToken];
    }
    loadPhase1Owners = async () => (
      [...activeMemberIds]
        .filter((id) => id !== actorId)
        .map((id) => encodeOpenQueueOwner(id))
        .sort()
    );
  } else {
    phase0Owners = callerToken ? [callerToken] : [];
    loadPhase1Owners = () => discoverOtherOpenOwnerTokens(client, callerToken);
  }

  const collected: PositionedReadyTask[] = [];
  const startPhase: PhaseIndex = cursor?.phase ?? 0;

  for (const phase of [0, 1] as const) {
    if (phase < startPhase || collected.length >= target) continue;
    const owners = phase === 0 ? phase0Owners : await loadPhase1Owners();
    if (owners.length === 0) continue;
    const startSeg: SegmentIndex = cursor && cursor.phase === phase ? cursor.seg : 0;
    for (const seg of [0, 1, 2, 3] as const) {
      if (seg < startSeg || collected.length >= target) continue;
      const resume = cursor && cursor.phase === phase && cursor.seg === seg
        ? { day: cursor.day, id: cursor.id }
        : null;
      await streamSegment(
        client,
        owners,
        phase,
        seg,
        filters,
        today,
        yesterday,
        nowMs,
        resume,
        collected,
        target,
      );
    }
  }
  return collected;
}

/**
 * Detail-only provenance left to `GET /api/tasks/:id`.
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

function readyRow(task: ReadyTask): Record<string, unknown> {
  const row: Record<string, unknown> = { ...task };
  for (const field of READY_ROW_DETAIL_FIELDS) delete row[field];
  return row;
}

function parseReadyCursor(decoded: Record<string, unknown>): ReadyCursorPosition | null {
  const { phase, seg, day, id } = decoded;
  if ((phase !== 0 && phase !== 1) || (seg !== 0 && seg !== 1 && seg !== 2 && seg !== 3)) return null;
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  if (typeof id !== 'string' || id.length === 0) return null;
  return { phase, seg, day, id };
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
  if (params.downstream !== undefined && params.downstream !== 'true' && params.downstream !== 'false') {
    return jsonResponse(400, { error: 'downstream must be true or false' });
  }
  const includeDownstream = params.downstream !== 'false';

  let limit: number;
  try {
    limit = params.limit === undefined || params.limit === ''
      ? DEFAULT_READY_LIMIT
      : parseCollectionLimit(params.limit);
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
    filters: { ...filters, today },
    principal: actor.id || 'test-bypass',
  };

  let cursor: ReadyCursorPosition | null = null;
  if (params.cursor !== undefined) {
    try {
      const decoded = await decodeCollectionCursor(binding, params.cursor);
      cursor = parseReadyCursor(decoded);
      if (!cursor) {
        return jsonResponse(400, { error: 'Invalid pagination input', code: 'invalid_pagination_input' });
      }
    } catch (error) {
      if (error instanceof CollectionCursorError) {
        return jsonResponse(400, { error: 'Invalid pagination input', code: 'invalid_pagination_input' });
      }
      throw error;
    }
  }

  const directory = new TeamDirectory(client);
  const streamed = await streamReadyTasks(
    client,
    directory,
    filters,
    actor.id,
    today,
    Date.now(),
    limit + 1,
    cursor,
  );
  const pageEntries = streamed.slice(0, limit);
  const page = pageEntries.map((entry) => entry.task);

  const rows = await projectTasks(
    directory,
    await attachLinkedCards(client, await attachSubjects(client, page)),
  );
  const downstreamResult = !includeDownstream
    ? { counts: new Map<string, number>(), status: 'skipped' as const }
    : page.some((task) => task.cardId)
      ? await (async () => {
        const { counts, complete } = await countDownstream(client, page);
        return { counts, status: complete ? 'complete' as const : 'partial' as const };
      })()
      : { counts: new Map<string, number>(), status: 'complete' as const };

  const listTasks = rows.map((row) => ({
    ...readyRow(row),
    mine: isMine(row, actor.id),
    ...(row.cardId && downstreamResult.counts.has(row.id) ? { downstream: downstreamResult.counts.get(row.id) } : {}),
  }));

  let take = 0;
  let rowsBytes = RESPONSE_ENVELOPE_RESERVE_BYTES;
  while (take < listTasks.length) {
    const rowBytes = Buffer.byteLength(JSON.stringify(listTasks[take])) + 1;
    if (take > 0 && rowsBytes + rowBytes > MAX_TASKS_LIST_BYTES) break;
    rowsBytes += rowBytes;
    take += 1;
  }

  const emitted = listTasks.slice(0, take);
  const hasMore = take < streamed.length && take > 0;
  const mine = emitted.filter((row) => Boolean(row.mine)).length;
  const responseBody: Record<string, unknown> = {
    tasks: emitted,
    hasMore,
    counts: { returned: emitted.length, mine, others: emitted.length - mine },
    downstream: downstreamResult.status,
  };
  if (hasMore) {
    const lastPos = pageEntries[take - 1].pos;
    responseBody.nextCursor = await encodeCollectionCursor(binding, {
      phase: lastPos.phase,
      seg: lastPos.seg,
      day: lastPos.day,
      id: lastPos.id,
    });
  }
  return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify(responseBody) };
}
