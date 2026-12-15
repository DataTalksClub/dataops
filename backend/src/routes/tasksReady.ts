import { sponsorDealOf } from '../sponsorCrm/adoptedDealTasks';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient, QueryCommandOutput } from '@aws-sdk/lib-dynamodb';

import { attachLinkedCards } from '../cards/taskCardLinkView';
import { matchesBrowserRequirementFilter, parseBrowserRequirementFilter } from '../browserRequirement';
import type { BrowserRequirementFilter } from '../browserRequirement';
import {
  CollectionCursorError,
  decodeCollectionCursor,
  encodeCollectionCursor,
  parseCollectionLimit,
  type CursorBinding,
  type ExclusiveStartKey,
} from '../db/collectionPagination';
import { TABLE_BOOKKEEPING, TABLE_CARDS, TABLE_SPONSOR_CRM, TABLE_TASKS } from '../db/tableNames';
import { isResolvedStatus, type TaskReference } from '../db/taskDependencies';
import {
  OPEN_QUEUE_INDEX,
  OPEN_QUEUE_PARTITION,
  encodeOpenQueueOwner,
  extractOwnerTokenFromSortKey,
  parseOpenQueueSortKey,
} from '../db/taskOpenQueueIndex';
import { attachSubjects } from '../db/taskSubjects';
import { cleanTaskRecord, getTaskConsistent } from '../db/tasks';
import { resolveInteractiveActor } from '../identity/actor';
import { TeamDirectory } from '../identity/directory';
import {
  resolveOwnerFilter,
  type OwnerFilter,
} from '../identity/ownerFilter';
import { projectTasks, type ProjectedTask } from '../identity/projections';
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
 * - every request enforces fixed backend input read budgets for both candidate
 *   index rows (`READY_CANDIDATE_READ_BUDGET`) and prerequisite lookups
 *   (`READY_PREREQUISITE_READ_BUDGET`), independent of the requested output
 *   `limit`, and preserves the exact last-examined cursor frontier even when an
 *   entire bounded window was blocked or lacked caller capabilities.
 */

type ReadyTask = Task & Pick<ProjectedTask, 'prerequisites' | 'blocked'>;
type ReadyStatusFilter = 'todo' | 'waiting' | undefined;

interface ReadyFilters {
  owner: OwnerFilter | null;
  status: ReadyStatusFilter;
  requires: RequiresFilter;
  browser: BrowserRequirementFilter | undefined;
}

/** Default bounded first-page output limit when `limit` is omitted. */
export const DEFAULT_READY_LIMIT = 25;

/**
 * Hard per-request cap on `GSI-OpenQueue` rows scanned across candidate
 * slice queries and owner-discovery leaps (never scaled by output `limit`).
 */
export const READY_CANDIDATE_READ_BUDGET = 128;

/**
 * Hard per-request cap on prerequisite DynamoDB `GetCommand` reads across
 * `TABLE_TASKS` and deal-payment verification (never scaled by output `limit`).
 */
export const READY_PREREQUISITE_READ_BUDGET = 64;

/**
 * Maximum `GSI-Card` rows a single ready page reads to decorate Tasks with
 * direct open-dependent counts (`downstream`).
 */
export const READY_DOWNSTREAM_ROW_BUDGET = 300;

/**
 * Maximum non-caller open-work owners merged per Phase-1 cohort. Keeping each
 * cohort at 16 owners ensures cohort discovery (<= 17 1-row leaps) plus the
 * first slice refill (<= 16 queries) always fit comfortably inside
 * `READY_CANDIDATE_READ_BUDGET` (128), even when hundreds of distinct open
 * owners exist in `GSI-OpenQueue`.
 */
export const READY_OWNER_COHORT_SIZE = 16;

/**
 * Hard per-request cap on `GSI-OpenQueue` `QueryCommand` calls so empty due
 * slices across future-only owner cohorts stay bounded per request too.
 */
export const READY_QUERY_BUDGET = 96;

type SegmentIndex = 0 | 1 | 2 | 3;
type PhaseIndex = 0 | 1;

function activeSegmentsForStatus(status: ReadyStatusFilter): readonly SegmentIndex[] {
  if (status === 'todo') return [0, 2];
  if (status === 'waiting') return [1, 3];
  return [0, 1, 2, 3];
}

function matchesFreeReadyFilters(
  task: Task,
  filters: ReadyFilters,
  today: string,
  nowMs: number,
): boolean {
  if (filters.status !== undefined && task.status !== filters.status) return false;
  return isTaskDue(task, today, nowMs)
    && matchesRequiresFilter(task.requires, filters.requires)
    && matchesBrowserRequirementFilter(task.browserRequirement, filters.browser);
}

interface ReadyItemCoordinates {
  phase: PhaseIndex;
  seg: SegmentIndex;
  day: string;
  id: string;
  ownerAfter?: string;
}

type ReadyCursorPosition =
  | { phase: PhaseIndex; seg: SegmentIndex; mode: 'start'; ownerAfter?: string }
  | { phase: PhaseIndex; seg: SegmentIndex; mode: 'after'; day: string; id: string; ownerAfter?: string };

interface PositionedReadyTask {
  task: ReadyTask;
  pos: ReadyItemCoordinates;
}

interface DiscoveredOwner {
  ownerToken: string;
  /** Minimum `openQueueSK` observed during discovery, when discovered via `GSI-OpenQueue`. */
  minSortKey?: { kind: 'F' | 'T' | 'U'; day: string };
}

interface ReadyReadBudgetState {
  candidatesRemaining: number;
  prereqBudget: number;
  prereqReadsUsed: number;
  queriesInRequest: number;
  examinedInRequest: number;
  filteredOutInRequest: number;
  frontierAdvanced: boolean;
  stoppedEarly: boolean;
  frontier: ReadyCursorPosition;
  prereqCache: Map<string, Task | null>;
  dealPaymentCache: Map<string, TaskReference | null>;
}

function setFrontier(state: ReadyReadBudgetState, next: ReadyCursorPosition): void {
  state.frontier = next;
  state.frontierAdvanced = true;
}

function cursorToExclusiveStartKey(cursor: ReadyCursorPosition): ExclusiveStartKey {
  const key: ExclusiveStartKey = cursor.mode === 'start'
    ? { phase: cursor.phase, seg: cursor.seg, mode: 'start' }
    : {
      phase: cursor.phase,
      seg: cursor.seg,
      mode: 'after',
      day: cursor.day,
      id: cursor.id,
    };
  if (cursor.phase === 1 && cursor.ownerAfter) {
    key.ownerAfter = cursor.ownerAfter;
  }
  return key;
}

function parseReadyCursor(
  decoded: Record<string, unknown>,
  activeSegments: readonly SegmentIndex[],
): ReadyCursorPosition | null {
  const { phase, seg, mode, day, id, ownerAfter } = decoded;
  if ((phase !== 0 && phase !== 1) || (seg !== 0 && seg !== 1 && seg !== 2 && seg !== 3)) return null;
  if (!activeSegments.includes(seg)) return null;
  if (ownerAfter !== undefined && (phase !== 1 || typeof ownerAfter !== 'string')) return null;
  const ownerPart = typeof ownerAfter === 'string' && ownerAfter.length > 0 ? { ownerAfter } : {};
  if (mode === 'start') {
    if (day !== undefined || id !== undefined) return null;
    return { phase, seg, mode: 'start', ...ownerPart };
  }
  if (mode === 'after' || mode === undefined) {
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    if (typeof id !== 'string' || id.length === 0) return null;
    return { phase, seg, mode: 'after', day, id, ...ownerPart };
  }
  return null;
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
      const result: QueryCommandOutput = await client.send(new QueryCommand({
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
      exclusiveStartKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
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
    // `\u0001` sorts strictly after `resume.id` and strictly before every
    // printable ASCII suffix, avoiding re-reading the cursor boundary row.
    const resumeAfterKey = `${ownerToken}|${kind}|${resume.day}|${resume.id}\u0001`;
    if (resumeAfterKey > start) start = resumeAfterKey;
  }
  return start <= end ? { start, end } : null;
}

function compareDayId(left: { day: string; id: string }, right: { day: string; id: string }): number {
  if (left.day !== right.day) return left.day < right.day ? -1 : 1;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  return 0;
}

/**
 * Use an owner's lexicographically smallest `openQueueSK` (`'F' < 'T' < 'U'`)
 * to prune segments that are provably empty in `GSI-OpenQueue` without issuing
 * redundant 0-row queries.
 */
function ownerMayHaveSegment(
  owner: DiscoveredOwner,
  seg: SegmentIndex,
  today: string,
  yesterday: string,
): boolean {
  if (!owner.minSortKey) return true;
  const { kind, day } = owner.minSortKey;
  if (kind === 'U') return seg === 3;
  if (kind === 'T') {
    if (seg === 0) return day <= yesterday;
    if (seg === 1) return false;
    if (seg === 2) return day <= today;
    return true;
  }
  if (seg === 1) return day <= today;
  return true;
}

/**
 * Discover a bounded cohort of up to `maxOwners` distinct open-work owner
 * tokens strictly after `startAfter` in `GSI-OpenQueue`, in one 1-row B-tree
 * leap per owner (`openQueueSK > '<ownerToken>|~'`, `Limit: 1`).
 */
async function discoverOwnerCohort(
  client: DynamoDBDocumentClient,
  excludeToken: string | null,
  startAfter: string,
  maxOwners: number,
  state: ReadyReadBudgetState,
): Promise<{ owners: DiscoveredOwner[]; nextOwnerAfter: string | null; complete: boolean }> {
  const owners: DiscoveredOwner[] = [];
  let after = startAfter;
  while (owners.length < maxOwners) {
    if (state.candidatesRemaining <= 0) {
      return { owners, nextOwnerAfter: after, complete: false };
    }
    const result: QueryCommandOutput = await client.send(new QueryCommand({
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
    state.queriesInRequest += 1;
    state.candidatesRemaining -= result.ScannedCount ?? (result.Items?.length ?? 0);
    const rawSk = result.Items?.[0]?.openQueueSK;
    const token = extractOwnerTokenFromSortKey(rawSk);
    if (!token) return { owners, nextOwnerAfter: null, complete: true };
    const parsed = parseOpenQueueSortKey(rawSk);
    if (token !== excludeToken) {
      owners.push({
        ownerToken: token,
        ...(parsed ? { minSortKey: { kind: parsed.kind, day: parsed.day } } : {}),
      });
    }
    after = `${token}|~`;
  }
  return { owners, nextOwnerAfter: after, complete: true };
}

async function resolveDealPaymentPrerequisiteBounded(
  client: DynamoDBDocumentClient,
  dealId: string,
  sourceId: string,
  state: ReadyReadBudgetState,
): Promise<TaskReference | null> {
  const linkKey = `SPONSOR_FINANCE_LINK#${dealId}#transaction#${sourceId}`;
  state.prereqReadsUsed += 1;
  const linkResult = await client.send(new GetCommand({
    TableName: TABLE_SPONSOR_CRM,
    Key: { PK: linkKey, SK: linkKey },
    ConsistentRead: true,
  }));
  if (!linkResult.Item) return null;
  const sourceKey = `BOOKKEEPING#${sourceId}`;
  state.prereqReadsUsed += 1;
  const sourceResult = await client.send(new GetCommand({
    TableName: TABLE_BOOKKEEPING,
    Key: { PK: sourceKey, SK: sourceKey },
    ConsistentRead: true,
  }));
  const ref = typeof sourceResult.Item?.statementRef === 'string' && sourceResult.Item.statementRef.trim()
    ? sourceResult.Item.statementRef.trim()
    : sourceId;
  return {
    id: sourceId,
    description: `Payment receipt ${ref}`,
    status: 'done',
  };
}

function worstCasePrereqReadsForCandidate(
  task: Task,
  plannedTaskIds: Set<string>,
  plannedDealKeys: Set<string>,
  state: ReadyReadBudgetState,
): { extraReads: number; taskIds: string[]; dealKeys: string[] } {
  const taskIds: string[] = [];
  const dealKeys: string[] = [];
  let extraReads = 0;
  const isDeal = sponsorDealOf(task);
  for (const id of new Set(task.dependsOn || [])) {
    if (!state.prereqCache.has(id) && !plannedTaskIds.has(id)) {
      taskIds.push(id);
      extraReads += 1;
    }
    if (isDeal && state.prereqCache.get(id) === undefined) {
      const dealKey = `${isDeal}#${id}`;
      if (!state.dealPaymentCache.has(dealKey) && !plannedDealKeys.has(dealKey)) {
        dealKeys.push(dealKey);
        extraReads += 2;
      }
    }
  }
  return { extraReads, taskIds, dealKeys };
}

async function attachPrerequisitesBounded(
  client: DynamoDBDocumentClient,
  batch: Array<{ task: Task; day: string }>,
  state: ReadyReadBudgetState,
): Promise<Array<{ resolved: ReadyTask; day: string }>> {
  for (const { task } of batch) {
    if (!state.prereqCache.has(task.id)) state.prereqCache.set(task.id, task);
  }
  const wanted = [...new Set(batch.flatMap(({ task }) => task.dependsOn || []))]
    .filter((id) => !state.prereqCache.has(id));
  if (wanted.length > 0) {
    state.prereqReadsUsed += wanted.length;
    const loaded = await Promise.all(
      wanted.map(async (id) => [id, await getTaskConsistent(client, id)] as const),
    );
    for (const [id, found] of loaded) state.prereqCache.set(id, found);
  }

  const wantedDealPayments: Array<{ key: string; dealId: string; sourceId: string }> = [];
  for (const { task } of batch) {
    const dealId = sponsorDealOf(task);
    if (!dealId || !task.dependsOn?.length) continue;
    for (const id of task.dependsOn) {
      if (state.prereqCache.get(id)) continue;
      const key = `${dealId}#${id}`;
      if (!state.dealPaymentCache.has(key) && !wantedDealPayments.some((entry) => entry.key === key)) {
        wantedDealPayments.push({ key, dealId, sourceId: id });
      }
    }
  }
  if (wantedDealPayments.length > 0) {
    const resolved = await Promise.all(
      wantedDealPayments.map(async ({ key, dealId, sourceId }) => (
        [key, await resolveDealPaymentPrerequisiteBounded(client, dealId, sourceId, state)] as const
      )),
    );
    for (const [key, ref] of resolved) state.dealPaymentCache.set(key, ref);
  }

  return batch.map(({ task, day }) => {
    if (!task.dependsOn?.length) return { resolved: task as ReadyTask, day };
    const dealId = sponsorDealOf(task);
    const prerequisites = task.dependsOn.map((id): TaskReference => {
      const found = state.prereqCache.get(id);
      if (found) return { id: found.id, description: found.description, status: found.status };
      if (dealId) {
        const paymentRef = state.dealPaymentCache.get(`${dealId}#${id}`);
        if (paymentRef) return paymentRef;
      }
      return { id, description: id, status: 'missing' };
    });
    return {
      day,
      resolved: {
        ...task,
        prerequisites,
        blocked: (task.status === 'todo' || task.status === 'waiting')
          && prerequisites.some((entry) => entry.id === task.adoptedPublicationGateTaskId
            ? entry.status !== 'done' : !isResolvedStatus(entry.status)),
      },
    };
  });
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
  owners: DiscoveredOwner[],
  phase: PhaseIndex,
  seg: SegmentIndex,
  cohortOwnerAfter: string | undefined,
  filters: ReadyFilters,
  today: string,
  yesterday: string,
  nowMs: number,
  resume: { day: string; id: string } | null,
  collected: PositionedReadyTask[],
  outputLimit: number,
  state: ReadyReadBudgetState,
): Promise<void> {
  const ownerCursorPart = phase === 1 && cohortOwnerAfter ? { ownerAfter: cohortOwnerAfter } : {};
  const streams: OwnerSliceStream[] = [];
  for (const owner of owners) {
    if (!ownerMayHaveSegment(owner, seg, today, yesterday)) continue;
    const bounds = segmentBounds(owner.ownerToken, seg, today, yesterday, resume);
    if (bounds) {
      streams.push({
        ownerToken: owner.ownerToken,
        start: bounds.start,
        end: bounds.end,
        buffer: [],
        eks: undefined,
        done: false,
      });
    }
  }
  if (streams.length === 0) return;

  const refillOnce = async (stream: OwnerSliceStream, pageLimit: number): Promise<void> => {
    const result: QueryCommandOutput = await client.send(new QueryCommand({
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
    state.queriesInRequest += 1;
    state.candidatesRemaining -= result.ScannedCount ?? (result.Items?.length ?? 0);
    for (const raw of result.Items || []) {
      const record = raw as Record<string, unknown>;
      const parsedSk = parseOpenQueueSortKey(record.openQueueSK);
      const task = cleanTaskRecord(record);
      if (!task) continue;
      const day = seg === 3
        ? '0000-00-00'
        : (parsedSk?.day || taskAttentionDay(task) || '0000-00-00');
      if (resume && compareDayId({ day, id: task.id }, resume) <= 0) continue;
      stream.buffer.push({ task, day });
    }
    stream.eks = result.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (!stream.eks) stream.done = true;
  };

  while (streams.length > 0) {
    const empty = streams.filter((s) => s.buffer.length === 0 && !s.done);
    if (collected.length >= outputLimit) {
      // If any stream already has buffered rows or unread DynamoDB pages we know
      // more candidates exist without spending another query.
      if (streams.some((s) => s.buffer.length > 0 || (s.eks !== undefined && !s.done))) {
        state.stoppedEarly = true;
        return;
      }
    }

    if (empty.length > 0) {
      if (
        (state.candidatesRemaining < empty.length || state.queriesInRequest + empty.length > READY_QUERY_BUDGET)
        && (state.frontierAdvanced || collected.length >= outputLimit)
      ) {
        state.stoppedEarly = true;
        return;
      }
      let perStreamLimit: number;
      if (collected.length >= outputLimit) {
        perStreamLimit = 1;
      } else {
        const needed = outputLimit - collected.length;
        const maxByBudget = Math.max(1, Math.floor(Math.max(state.candidatesRemaining, 1) / empty.length));
        const desired = state.filteredOutInRequest > 0
          ? (streams.length === 1 ? 64 : 32)
          : (streams.length === 1
            ? Math.min(Math.max(needed + 4, 16), 64)
            : Math.min(Math.max(Math.ceil(needed / streams.length) + 3, 6), 32));
        perStreamLimit = Math.min(desired, maxByBudget);
      }
      await Promise.all(empty.map((s) => refillOnce(s, perStreamLimit)));
    }

    for (let i = streams.length - 1; i >= 0; i -= 1) {
      if (streams[i].buffer.length === 0 && streams[i].done) streams.splice(i, 1);
    }
    if (streams.length === 0) break;
    if (streams.some((s) => s.buffer.length === 0 && !s.done)) continue;

    if (collected.length >= outputLimit) {
      state.stoppedEarly = true;
      return;
    }

    while (streams.length > 0 && collected.length < outputLimit) {
      let bestIdx = 0;
      for (let i = 1; i < streams.length; i += 1) {
        const left = streams[i].buffer[0];
        const right = streams[bestIdx].buffer[0];
        if (compareDayId({ day: left.day, id: left.task.id }, { day: right.day, id: right.task.id }) < 0) {
          bestIdx = i;
        }
      }
      const chosen = streams[bestIdx];
      const head = chosen.buffer[0];
      const eligibleByFreeFilters = matchesFreeReadyFilters(head.task, filters, today, nowMs);

      if (!eligibleByFreeFilters) {
        chosen.buffer.shift();
        state.examinedInRequest += 1;
        state.filteredOutInRequest += 1;
        setFrontier(state, { phase, seg, mode: 'after', day: head.day, id: head.task.id, ...ownerCursorPart });
        if (chosen.buffer.length === 0) {
          if (chosen.done) streams.splice(bestIdx, 1);
          else break;
        }
        continue;
      }

      if (!head.task.dependsOn?.length) {
        chosen.buffer.shift();
        state.examinedInRequest += 1;
        setFrontier(state, { phase, seg, mode: 'after', day: head.day, id: head.task.id, ...ownerCursorPart });
        collected.push({
          task: head.task as ReadyTask,
          pos: { phase, seg, day: head.day, id: head.task.id, ...ownerCursorPart },
        });
        if (chosen.buffer.length === 0) {
          if (chosen.done) streams.splice(bestIdx, 1);
          else break;
        }
        continue;
      }

      // Build a bounded batch of consecutive prerequisite-bearing candidates
      // (at most `needed` items so we never discard an already-popped ready item,
      // and strictly within `state.prereqBudget`).
      const needed = outputLimit - collected.length;
      const prereqBatch: Array<{ task: Task; day: string }> = [];
      const plannedTaskIds = new Set<string>();
      const plannedDealKeys = new Set<string>();
      let plannedExtraReads = 0;
      let mustRefillAfterBatch = false;

      while (prereqBatch.length < needed && streams.length > 0) {
        let nextBestIdx = 0;
        for (let i = 1; i < streams.length; i += 1) {
          const left = streams[i].buffer[0];
          const right = streams[nextBestIdx].buffer[0];
          if (compareDayId({ day: left.day, id: left.task.id }, { day: right.day, id: right.task.id }) < 0) {
            nextBestIdx = i;
          }
        }
        const nextStream = streams[nextBestIdx];
        const nextEntry = nextStream.buffer[0];
        const nextPassesFree = matchesFreeReadyFilters(nextEntry.task, filters, today, nowMs);
        if (!nextPassesFree || !nextEntry.task.dependsOn?.length) break;

        const estimate = worstCasePrereqReadsForCandidate(
          nextEntry.task,
          plannedTaskIds,
          plannedDealKeys,
          state,
        );
        const alreadyUsedOrPlanned = state.prereqReadsUsed + plannedExtraReads;
        if (
          (alreadyUsedOrPlanned > 0 || state.frontierAdvanced)
          && alreadyUsedOrPlanned + estimate.extraReads > state.prereqBudget
        ) {
          if (prereqBatch.length === 0) {
            state.stoppedEarly = true;
            return;
          }
          break;
        }

        nextStream.buffer.shift();
        prereqBatch.push(nextEntry);
        plannedExtraReads += estimate.extraReads;
        for (const id of estimate.taskIds) plannedTaskIds.add(id);
        for (const key of estimate.dealKeys) plannedDealKeys.add(key);

        if (nextStream.buffer.length === 0) {
          if (nextStream.done) {
            streams.splice(nextBestIdx, 1);
          } else {
            mustRefillAfterBatch = true;
            break;
          }
        }
      }

      const resolvedBatch = await attachPrerequisitesBounded(client, prereqBatch, state);
      for (const { resolved, day } of resolvedBatch) {
        state.examinedInRequest += 1;
        setFrontier(state, { phase, seg, mode: 'after', day, id: resolved.id, ...ownerCursorPart });
        if (!resolved.blocked) {
          collected.push({
            task: resolved,
            pos: { phase, seg, day, id: resolved.id, ...ownerCursorPart },
          });
        } else {
          state.filteredOutInRequest += 1;
        }
      }

      if (mustRefillAfterBatch) break;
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
  outputLimit: number,
  cursor: ReadyCursorPosition | null,
): Promise<{
  collected: PositionedReadyTask[];
  exhausted: boolean;
  frontier: ReadyCursorPosition;
}> {
  const yesterday = addDays(today, -1);
  const callerToken = actorId ? encodeOpenQueueOwner(actorId) : null;

  let phase0Owners: DiscoveredOwner[] = [];
  let hasPossiblePhase1 = false;
  let loadPhase1Cohort: (
    cohortAfter: string,
    state: ReadyReadBudgetState,
  ) => Promise<{ owners: DiscoveredOwner[]; nextOwnerAfter: string | null; complete: boolean }>;

  if (filters.owner?.kind === 'me') {
    phase0Owners = [{ ownerToken: encodeOpenQueueOwner(filters.owner.userId) }];
    loadPhase1Cohort = async () => ({ owners: [], nextOwnerAfter: null, complete: true });
  } else if (filters.owner?.kind === 'user') {
    const token = encodeOpenQueueOwner(filters.owner.userId);
    if (callerToken && token === callerToken) {
      phase0Owners = [{ ownerToken: token }];
      loadPhase1Cohort = async () => ({ owners: [], nextOwnerAfter: null, complete: true });
    } else {
      hasPossiblePhase1 = true;
      loadPhase1Cohort = async (cohortAfter) => (
        cohortAfter
          ? { owners: [], nextOwnerAfter: null, complete: true }
          : { owners: [{ ownerToken: token }], nextOwnerAfter: null, complete: true }
      );
    }
  } else if (filters.owner?.kind === 'unassigned') {
    hasPossiblePhase1 = true;
    loadPhase1Cohort = async (cohortAfter) => (
      cohortAfter
        ? { owners: [], nextOwnerAfter: null, complete: true }
        : { owners: [{ ownerToken: '_' }], nextOwnerAfter: null, complete: true }
    );
  } else if (filters.owner?.kind === 'team') {
    const activeMemberIds = await directory.activeMemberIds();
    if (callerToken && activeMemberIds.has(actorId)) {
      phase0Owners = [{ ownerToken: callerToken }];
    }
    // Sort by `<ownerToken>|` to match exact GSI-OpenQueue B-tree sort-key order.
    const others = [...activeMemberIds]
      .filter((id) => id !== actorId)
      .map((id) => encodeOpenQueueOwner(id))
      .sort((left, right) => (`${left}|` < `${right}|` ? -1 : `${left}|` > `${right}|` ? 1 : 0));
    hasPossiblePhase1 = others.length > 0;
    loadPhase1Cohort = async (cohortAfter) => {
      const remaining = cohortAfter
        ? others.filter((token) => `${token}|` > cohortAfter)
        : others;
      const slice = remaining.slice(0, READY_OWNER_COHORT_SIZE);
      const nextOwnerAfter = remaining.length > READY_OWNER_COHORT_SIZE
        ? `${slice[slice.length - 1]}|~`
        : null;
      return {
        owners: slice.map((ownerToken) => ({ ownerToken })),
        nextOwnerAfter,
        complete: true,
      };
    };
  } else {
    phase0Owners = callerToken ? [{ ownerToken: callerToken }] : [];
    hasPossiblePhase1 = true;
    loadPhase1Cohort = (cohortAfter, state) => discoverOwnerCohort(
      client,
      callerToken,
      cohortAfter,
      READY_OWNER_COHORT_SIZE,
      state,
    );
  }

  const activeSegments = activeSegmentsForStatus(filters.status);
  const firstSeg = activeSegments[0];

  const initialCursor: ReadyCursorPosition = cursor
    ?? (phase0Owners.length > 0 ? { phase: 0, seg: firstSeg, mode: 'start' } : { phase: 1, seg: firstSeg, mode: 'start' });

  const state: ReadyReadBudgetState = {
    candidatesRemaining: READY_CANDIDATE_READ_BUDGET,
    prereqBudget: READY_PREREQUISITE_READ_BUDGET,
    prereqReadsUsed: 0,
    queriesInRequest: 0,
    examinedInRequest: 0,
    filteredOutInRequest: 0,
    frontierAdvanced: false,
    stoppedEarly: false,
    frontier: initialCursor,
    prereqCache: new Map(),
    dealPaymentCache: new Map(),
  };

  const collected: PositionedReadyTask[] = [];
  let exhausted = false;

  if (initialCursor.phase === 0) {
    if (phase0Owners.length === 0) {
      if (hasPossiblePhase1) {
        setFrontier(state, { phase: 1, seg: firstSeg, mode: 'start' });
      } else {
        exhausted = true;
      }
    } else {
      for (let segIdx = 0; segIdx < activeSegments.length; segIdx += 1) {
        const seg = activeSegments[segIdx];
        if (seg < initialCursor.seg) continue;
        const resume = initialCursor.seg === seg && initialCursor.mode === 'after'
          ? { day: initialCursor.day, id: initialCursor.id }
          : null;
        await streamSegment(
          client,
          phase0Owners,
          0,
          seg,
          undefined,
          filters,
          today,
          yesterday,
          nowMs,
          resume,
          collected,
          outputLimit,
          state,
        );
        if (state.stoppedEarly) break;
        const nextSeg = activeSegments[segIdx + 1];
        if (nextSeg !== undefined) {
          setFrontier(state, { phase: 0, seg: nextSeg, mode: 'start' });
        } else if (hasPossiblePhase1) {
          setFrontier(state, { phase: 1, seg: firstSeg, mode: 'start' });
        } else {
          exhausted = true;
        }
      }
    }
  }

  if (!state.stoppedEarly && !exhausted) {
    if (!hasPossiblePhase1) {
      exhausted = true;
    } else if (collected.length >= outputLimit && phase0Owners.length > 0 && initialCursor.phase === 0) {
      // Never touch teammate partitions or owner discovery when the caller's own
      // ready Tasks already filled the requested page.
      state.stoppedEarly = true;
    } else {
      let cohortAfter = initialCursor.phase === 1 ? (initialCursor.ownerAfter ?? '') : '';
      let isInitialCohort = initialCursor.phase === 1;
      const minBudgetForFreshCohort = READY_OWNER_COHORT_SIZE * 2 + 1;

      for (;;) {
        if (
          state.frontierAdvanced
          && (
            collected.length >= outputLimit
            || state.candidatesRemaining < minBudgetForFreshCohort
            || state.prereqReadsUsed >= state.prereqBudget
            || state.queriesInRequest + minBudgetForFreshCohort > READY_QUERY_BUDGET
          )
        ) {
          state.stoppedEarly = true;
          break;
        }

        const cohort = await loadPhase1Cohort(cohortAfter, state);
        if (!cohort.complete) {
          state.stoppedEarly = true;
          break;
        }
        if (cohort.owners.length === 0) {
          if (cohort.nextOwnerAfter !== null) {
            cohortAfter = cohort.nextOwnerAfter;
            isInitialCohort = false;
            setFrontier(state, { phase: 1, seg: firstSeg, mode: 'start', ownerAfter: cohortAfter });
            continue;
          }
          exhausted = true;
          break;
        }

        const ownerCursorPart = cohortAfter ? { ownerAfter: cohortAfter } : {};
        const startSeg: SegmentIndex = isInitialCohort ? initialCursor.seg : firstSeg;
        for (let segIdx = 0; segIdx < activeSegments.length; segIdx += 1) {
          const seg = activeSegments[segIdx];
          if (seg < startSeg) continue;
          const resume = isInitialCohort && initialCursor.seg === seg && initialCursor.mode === 'after'
            ? { day: initialCursor.day, id: initialCursor.id }
            : null;
          await streamSegment(
            client,
            cohort.owners,
            1,
            seg,
            cohortAfter || undefined,
            filters,
            today,
            yesterday,
            nowMs,
            resume,
            collected,
            outputLimit,
            state,
          );
          if (state.stoppedEarly) break;
          const nextSeg = activeSegments[segIdx + 1];
          if (nextSeg !== undefined) {
            setFrontier(state, {
              phase: 1,
              seg: nextSeg,
              mode: 'start',
              ...ownerCursorPart,
            });
          } else if (cohort.nextOwnerAfter !== null) {
            cohortAfter = cohort.nextOwnerAfter;
            isInitialCohort = false;
            setFrontier(state, {
              phase: 1,
              seg: firstSeg,
              mode: 'start',
              ownerAfter: cohortAfter,
            });
          } else {
            exhausted = true;
          }
        }
        if (state.stoppedEarly || exhausted) break;
      }
    }
  }

  return {
    collected,
    exhausted: !state.stoppedEarly && exhausted,
    frontier: state.frontier,
  };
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

  let status: ReadyStatusFilter;
  if (params.status !== undefined) {
    if (params.status !== 'todo' && params.status !== 'waiting') {
      return jsonResponse(400, { error: 'status must be todo or waiting' });
    }
    status = params.status;
  }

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
  const filters: ReadyFilters = { owner: ownerParse.filter, status, requires, browser };
  const activeSegments = activeSegmentsForStatus(status);
  const binding: CursorBinding = {
    collection: 'tasks-ready',
    filters: { ...filters, today },
    principal: actor.id || 'test-bypass',
  };

  let cursor: ReadyCursorPosition | null = null;
  if (params.cursor !== undefined) {
    try {
      const decoded = await decodeCollectionCursor(binding, params.cursor);
      cursor = parseReadyCursor(decoded, activeSegments);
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
  const streamResult = await streamReadyTasks(
    client,
    directory,
    filters,
    actor.id,
    today,
    Date.now(),
    limit,
    cursor,
  );
  let visibleEntries = streamResult.collected;
  {
    const page = visibleEntries.map((entry) => entry.task);
    // An archived (paused or done) Card hides its open Tasks from the ready
    // queue. The index carries no Card status, so filter the collected page
    // here; the frontier already advanced past skipped rows, keeping paging
    // correct (a short page keeps hasMore until exhaustion).
    if (page.some((task) => task.cardId)) {
      const distinct = [...new Set(page.map((task) => task.cardId).filter((id): id is string => Boolean(id)))];
      if (distinct.length > 0) {
        const cards = await Promise.all(distinct.map((id) => client.send(new GetCommand({
          TableName: TABLE_CARDS,
          Key: { PK: `CARD#${id}`, SK: `CARD#${id}` },
          ProjectionExpression: '#id, #status',
          ExpressionAttributeNames: { '#id': 'id', '#status': 'status' },
        })).then((result) => result.Item as { status?: unknown } | undefined).catch(() => null)));
        const archived = new Set<string>();
        cards.forEach((card, index) => {
          if (card && card.status === 'archived') archived.add(distinct[index]);
        });
        if (archived.size > 0) {
          visibleEntries = visibleEntries.filter((entry) => !(entry.task.cardId && archived.has(entry.task.cardId)));
        }
      }
    }
  }
  const page = visibleEntries.map((entry) => entry.task);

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
  const truncatedByBytes = take < visibleEntries.length;
  const hasMore = truncatedByBytes || !streamResult.exhausted;
  const mine = emitted.filter((row) => Boolean(row.mine)).length;
  const responseBody: Record<string, unknown> = {
    tasks: emitted,
    hasMore,
    counts: { returned: emitted.length, mine, others: emitted.length - mine },
    downstream: downstreamResult.status,
  };
  if (hasMore) {
    const lastEmittedPos = truncatedByBytes && take > 0 ? visibleEntries[take - 1].pos : null;
    const nextPos: ReadyCursorPosition = lastEmittedPos
      ? {
        phase: lastEmittedPos.phase,
        seg: lastEmittedPos.seg,
        mode: 'after',
        day: lastEmittedPos.day,
        id: lastEmittedPos.id,
        ...(lastEmittedPos.phase === 1 && lastEmittedPos.ownerAfter
          ? { ownerAfter: lastEmittedPos.ownerAfter }
          : {}),
      }
      : streamResult.frontier;
    responseBody.nextCursor = await encodeCollectionCursor(
      binding,
      cursorToExclusiveStartKey(nextPos),
    );
  }
  return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify(responseBody) };
}
