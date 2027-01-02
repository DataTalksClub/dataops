import {
  PutCommand,
  GetCommand,
  DeleteCommand,
  UpdateCommand,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { QueryCommandInput, ScanCommandInput } from '@aws-sdk/lib-dynamodb';

import { readAllPages, scanAllSegments } from './readAllPages';
import { readBatch } from './readBatch';
import { TABLE_CARDS, TABLE_TASKS } from './tableNames';
import { applyOpenQueueUpdateParts } from './taskOpenQueueIndex';
import type { Task, TaskHistoryEvent, TaskStatus, TaskSubject } from '../types';
import {
  CardLifecycleConflictError,
  ShelvedCardTaskError,
  TaskCardTransactionConflictError,
  REMOVABLE_TASK_FIELDS,
  executeTaskCardTransaction,
  isOpenStatus,
} from './taskCardLifecycle';
import { planTaskDependencyChecks } from './taskDependencies';

type TaskMutableField = Exclude<
  keyof Task,
  'id' | 'version' | 'taskHistory' | 'createdAt' | 'updatedAt'
>;

type TaskPatch = {
  [Field in TaskMutableField]?: Task[Field] | null;
};

interface TaskMutation {
  expectedVersion: number;
  patch: TaskPatch;
  historyEvents?: Task['taskHistory'];
  actorId?: string;
  triggerKind?: string;
  /** Strong snapshot already validated by the direct API caller. */
  currentTask?: Task;
}

type AdditiveTaskPatch = (currentTask: Task) => TaskPatch;

class TaskVersionConflictError extends Error {
  readonly taskId: string;
  readonly expectedVersion: number;

  constructor(taskId: string, expectedVersion: number) {
    super(`Task ${taskId} changed from expected version ${expectedVersion}`);
    this.name = 'TaskVersionConflictError';
    this.taskId = taskId;
    this.expectedVersion = expectedVersion;
  }
}

/**
 * Strip DynamoDB key attributes (PK, SK) from an item, returning a clean object.
 * Kept separate from db/cleanItem: asserts canonical Task version and taskHistory shape.
 */
function cleanItem(item: Record<string, unknown> | undefined): Task | null {
  if (!item) return null;
  const { PK, SK, openQueuePK: _openPk, openQueueSK: _openSk, ...rest } = item;
  if (!Number.isInteger(rest.version) || Number(rest.version) < 1 || !Array.isArray(rest.taskHistory)) {
    throw new Error(`Task ${String(rest.id || PK || 'unknown')} is not in the canonical versioned shape`);
  }
  return rest as unknown as Task;
}

/**
 * Create a new task. Generates a UUID, sets createdAt/updatedAt, and writes to DynamoDB.
 * Returns the clean task object (without PK/SK).
 */
interface TaskCreationOptions {
  historyEvents?: TaskHistoryEvent[];
  actorId?: string;
  triggerKind?: string;
}

async function writeNewTask(
  client: DynamoDBDocumentClient,
  taskData: Record<string, unknown>,
  options: TaskCreationOptions = {},
): Promise<Task> {
  const id = typeof taskData.id === 'string' && taskData.id.trim().length > 0 ? taskData.id : crypto.randomUUID();
  const now = new Date().toISOString();

  const item: Record<string, unknown> = {
    PK: `TASK#${id}`,
    SK: `TASK#${id}`,
    id,
    createdAt: now,
    updatedAt: now,
    status: 'todo',
    ...taskData,
    version: 1,
    taskHistory: options.historyEvents || [],
  };

  if (options.historyEvents === undefined && taskData.status === 'waiting') {
    item.taskHistory = [{
      id: crypto.randomUUID(),
      taskId: id,
      ...(typeof taskData.cardId === 'string' ? { cardId: taskData.cardId } : {}),
      action: 'waiting-started',
      ...(options.actorId || taskData.createdBy ? { actorId: options.actorId || taskData.createdBy } : {}),
      ...(typeof taskData.followUpChannel === 'string' ? { channel: taskData.followUpChannel } : {}),
      ...(typeof taskData.waitingFor === 'string' ? { waitingFor: taskData.waitingFor } : {}),
      ...(typeof taskData.followUpAt === 'string' ? { followUpAt: taskData.followUpAt } : {}),
      ...(typeof taskData.comment === 'string' ? { note: taskData.comment } : {}),
      createdAt: now,
    }];
  } else if (options.historyEvents === undefined && taskData.status === 'done') {
    item.completedAt = typeof taskData.completedAt === 'string' ? taskData.completedAt : now;
    const completedBy = options.actorId || taskData.completedBy || taskData.createdBy || 'system:task-lifecycle';
    item.completedBy = completedBy;
    item.taskHistory = [{
      id: crypto.randomUUID(),
      taskId: id,
      ...(typeof taskData.cardId === 'string' ? { cardId: taskData.cardId } : {}),
      action: 'completed',
      ...(completedBy ? { actorId: completedBy } : {}),
      ...(typeof taskData.comment === 'string' ? { note: taskData.comment } : {}),
      createdAt: String(item.completedAt),
    }];
  }

  const task = cleanItem(item) as Task;
  const dependency = await planTaskDependencyChecks(client, null, task);
  if (typeof task.cardId === 'string' && task.cardId.length > 0) {
    try {
      await executeTaskCardTransaction(client, {
        kind: 'create',
        afterTask: task,
        guards: dependency.guards,
        dependency,
        actorId: options.actorId || (typeof task.createdBy === 'string' ? task.createdBy : undefined),
        triggerKind: options.triggerKind || 'task-created',
      });
      return task;
    } catch (error) {
      if (error instanceof TaskCardTransactionConflictError) {
        if (error.reason === 'task') throw new Error(`Task ${id} already exists`);
        throw new CardLifecycleConflictError(id, error.cardIds, true);
      }
      throw error;
    }
  }

  await client.send(new PutCommand({
    TableName: TABLE_TASKS,
    Item: item,
    ConditionExpression: 'attribute_not_exists(PK)',
  }));

  return task;
}

/**
 * Get a task by id. Returns the clean object or null if not found.
 */
async function getTask(client: DynamoDBDocumentClient, id: string): Promise<Task | null> {
  return getTaskWithConsistency(client, id, false);
}

/**
 * Read the canonical Task after a failed condition so an API conflict response
 * never returns a stale pre-write snapshot.
 */
async function getTaskConsistent(client: DynamoDBDocumentClient, id: string): Promise<Task | null> {
  return getTaskWithConsistency(client, id, true);
}

async function getTaskWithConsistency(
  client: DynamoDBDocumentClient,
  id: string,
  consistentRead: boolean,
): Promise<Task | null> {
  const result = await client.send(
    new GetCommand({
      TableName: TABLE_TASKS,
      Key: { PK: `TASK#${id}`, SK: `TASK#${id}` },
      ...(consistentRead ? { ConsistentRead: true } : {}),
    })
  );

  return result.Item ? cleanItem(result.Item as Record<string, unknown>) : null;
}

/**
 * Conditionally mutate one canonical Task row. Task fields, timestamp, version,
 * and history events are applied by one DynamoDB write.
 */
async function writeTaskUpdate(
  client: DynamoDBDocumentClient,
  id: string,
  mutation: TaskMutation,
): Promise<Task> {
  if (!Number.isInteger(mutation.expectedVersion) || mutation.expectedVersion < 1) {
    throw new TypeError('expectedVersion must be an integer greater than or equal to 1');
  }
  const now = new Date().toISOString();
  const fields: Record<string, unknown> = { ...mutation.patch, updatedAt: now };
  const forbiddenFields = ['PK', 'SK', 'id', 'version', 'taskHistory', 'createdAt', 'updatedAt', 'expectedVersion'];
  const suppliedForbiddenField = forbiddenFields.find((field) => Object.hasOwn(mutation.patch, field));
  if (suppliedForbiddenField) throw new TypeError(`${suppliedForbiddenField} is not an allowed Task patch field`);

  const cardOrDependencyChanged = mutation.patch.status !== undefined
    || Object.hasOwn(mutation.patch, 'cardId')
    || Object.hasOwn(mutation.patch, 'dependsOn');
  const openQueueChanged = cardOrDependencyChanged
    || Object.hasOwn(mutation.patch, 'assigneeId')
    || Object.hasOwn(mutation.patch, 'date')
    || Object.hasOwn(mutation.patch, 'followUpAt')
    || Object.hasOwn(mutation.patch, 'waitingFor');

  let afterOpenQueueTask: Task | null = null;
  if (openQueueChanged || mutation.currentTask) {
    const beforeTask = mutation.currentTask || await getTaskConsistent(client, id);
    if (!beforeTask || beforeTask.version !== mutation.expectedVersion) {
      throw new TaskVersionConflictError(id, mutation.expectedVersion);
    }
    const historyEvents = mutation.historyEvents || [];
    const afterTask = {
      ...beforeTask,
      ...mutation.patch,
      version: mutation.expectedVersion + 1,
      updatedAt: now,
      taskHistory: [...beforeTask.taskHistory, ...historyEvents],
    } as Task;
    for (const field of REMOVABLE_TASK_FIELDS) {
      if ((mutation.patch as Record<string, unknown>)[field] === null) {
        delete (afterTask as unknown as Record<string, unknown>)[field];
      }
    }
    afterOpenQueueTask = afterTask;

    if (cardOrDependencyChanged) {
      const beforeCardId = typeof beforeTask.cardId === 'string' && beforeTask.cardId.length > 0
        ? beforeTask.cardId
        : null;
      const afterCardId = typeof afterTask.cardId === 'string' && afterTask.cardId.length > 0
        ? afterTask.cardId
        : null;
      const aggregateChanged = beforeCardId !== afterCardId
        || (beforeCardId !== null && isOpenStatus(beforeTask.status) !== isOpenStatus(afterTask.status));
      // Dependency rules run on every Task write, whichever route got here;
      // their guards ride in the same transaction as the write.
      const dependency = await planTaskDependencyChecks(client, beforeTask, afterTask);
      if (aggregateChanged || dependency.guards.length > 0 || dependency.touchCardId) {
        try {
          const result = await executeTaskCardTransaction(client, {
            kind: 'update',
            beforeTask,
            afterTask,
            expectedVersion: mutation.expectedVersion,
            patch: mutation.patch as Record<string, unknown>,
            historyEvents,
            guards: dependency.guards,
            dependency,
            actorId: mutation.actorId,
            triggerKind: mutation.triggerKind || 'task-updated',
          });
          return result.task as Task;
        } catch (error) {
          if (error instanceof TaskCardTransactionConflictError) {
            if (error.reason === 'task') throw new TaskVersionConflictError(id, mutation.expectedVersion);
            throw new CardLifecycleConflictError(id, error.cardIds);
          }
          throw error;
        }
      }
    }
  }

  const expressionParts: string[] = [];
  const removeParts: string[] = [];
  const expressionAttrNames: Record<string, string> = {};
  const expressionAttrValues: Record<string, unknown> = {};

  let i = 0;
  for (const [key, value] of Object.entries(fields)) {
    const nameToken = `#f${i}`;
    expressionAttrNames[nameToken] = key;
    if (REMOVABLE_TASK_FIELDS.has(key) && value === null) {
      removeParts.push(nameToken);
    } else {
      const valueToken = `:v${i}`;
      expressionParts.push(`${nameToken} = ${valueToken}`);
      expressionAttrValues[valueToken] = value;
    }
    i++;
  }
  expressionParts.push('#version = :nextVersion');
  expressionAttrNames['#version'] = 'version';
  expressionAttrValues[':expectedVersion'] = mutation.expectedVersion;
  expressionAttrValues[':nextVersion'] = mutation.expectedVersion + 1;
  if (afterOpenQueueTask) {
    applyOpenQueueUpdateParts(
      afterOpenQueueTask as unknown as Record<string, unknown>,
      expressionParts,
      removeParts,
      expressionAttrNames,
      expressionAttrValues,
    );
  }

  if (mutation.historyEvents?.length) {
    expressionParts.push('#taskHistory = list_append(#taskHistory, :historyEvents)');
    expressionAttrNames['#taskHistory'] = 'taskHistory';
    expressionAttrValues[':historyEvents'] = mutation.historyEvents;
  }

  try {
    const result = await client.send(new UpdateCommand({
      TableName: TABLE_TASKS,
      Key: { PK: `TASK#${id}`, SK: `TASK#${id}` },
      UpdateExpression: removeParts.length > 0
        ? `SET ${expressionParts.join(', ')} REMOVE ${removeParts.join(', ')}`
        : `SET ${expressionParts.join(', ')}`,
      ConditionExpression: 'attribute_exists(PK) AND #version = :expectedVersion',
      ExpressionAttributeNames: expressionAttrNames,
      ExpressionAttributeValues: expressionAttrValues,
      ReturnValues: 'ALL_NEW',
    }));

    return cleanItem(result.Attributes as Record<string, unknown>) as Task;
  } catch (error) {
    if ((error as { name?: string })?.name === 'ConditionalCheckFailedException') {
      throw new TaskVersionConflictError(id, mutation.expectedVersion);
    }
    throw error;
  }
}

/**
 * Add one caller-owned reference without replaying a stale Task snapshot.
 * The initial conditional attempt may be followed by one strongly-consistent
 * refetch/remerge attempt; a second conflict is surfaced to the caller.
 */
async function updateTaskAdditive(
  client: DynamoDBDocumentClient,
  initialTask: Task,
  buildPatch: AdditiveTaskPatch,
): Promise<Task> {
  let currentTask = initialTask;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await updateTask(client, currentTask.id, {
        expectedVersion: currentTask.version,
        patch: buildPatch(currentTask),
      });
    } catch (error) {
      if (!(error instanceof TaskVersionConflictError) || attempt === 1) throw error;
      const refreshed = await getTaskConsistent(client, currentTask.id);
      if (!refreshed) throw error;
      currentTask = refreshed;
    }
  }
  throw new Error('Unreachable additive Task mutation state');
}

/**
 * Delete a task by id.
 */
async function writeTaskDelete(
  client: DynamoDBDocumentClient,
  id: string,
  expectedVersion: number,
  actorId?: string,
): Promise<void> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new TypeError('expectedVersion must be an integer greater than or equal to 1');
  }
  const beforeTask = await getTaskConsistent(client, id);
  if (!beforeTask || beforeTask.version !== expectedVersion) {
    throw new TaskVersionConflictError(id, expectedVersion);
  }
  if (typeof beforeTask.cardId === 'string' && beforeTask.cardId.length > 0) {
    const dependency = await planTaskDependencyChecks(client, beforeTask, null);
    try {
      await executeTaskCardTransaction(client, {
        kind: 'delete',
        beforeTask,
        expectedVersion,
        guards: dependency.guards,
        dependency,
        actorId,
        triggerKind: 'task-deleted',
      });
      return;
    } catch (error) {
      if (error instanceof TaskCardTransactionConflictError) {
        if (error.reason === 'task') throw new TaskVersionConflictError(id, expectedVersion);
        throw new CardLifecycleConflictError(id, error.cardIds);
      }
      throw error;
    }
  }
  try {
    await client.send(new DeleteCommand({
      TableName: TABLE_TASKS,
      Key: { PK: `TASK#${id}`, SK: `TASK#${id}` },
      ConditionExpression: 'attribute_exists(PK) AND #version = :expectedVersion',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':expectedVersion': expectedVersion },
    }));
  } catch (error) {
    if ((error as { name?: string })?.name === 'ConditionalCheckFailedException') {
      throw new TaskVersionConflictError(id, expectedVersion);
    }
    throw error;
  }
}

/**
 * Task lists discard template snapshots. The local storage adapter can omit
 * those snapshots after DynamoDB page accounting. Other stores return full rows.
 */
function taskQuery(input: QueryCommandInput, taskList: boolean): QueryCommand {
  const command = new QueryCommand(input);
  if (taskList && process.env.DYNAMODB_ENDPOINT) {
    command.middlewareStack.add((next) => async (args) => {
      const request = args.request as { headers?: Record<string, string> } | undefined;
      if (request?.headers) request.headers['x-dataops-task-list'] = 'omit-template-snapshot';
      return next(args);
    }, { step: 'build', name: 'taskListProjectionHint', override: true });
  }
  return command;
}

async function readAllTaskPages(
  client: DynamoDBDocumentClient,
  command: (exclusiveStartKey: Record<string, unknown> | undefined) => QueryCommand | ScanCommand,
): Promise<Task[]> {
  return (await readAllPages(client, command)).map((item) => cleanItem(item) as Task);
}

async function scanAllTasks(client: DynamoDBDocumentClient, input: ScanCommandInput): Promise<Task[]> {
  return (await scanAllSegments(client, input)).map((item) => cleanItem(item) as Task);
}

function scanTasks(
  client: DynamoDBDocumentClient,
  filterParts: string[],
  values: Record<string, unknown>,
  names?: Record<string, string>,
): Promise<Task[]> {
  return scanAllTasks(client, {
    TableName: TABLE_TASKS,
    FilterExpression: filterParts.join(' AND '),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  });
}

/**
 * Open (todo and waiting) Tasks that are about a sponsor deal: a deal's
 * subject Tasks and the Card Tasks a deal adopted. Read from the status index
 * and filtered in storage, so the Card backlog that makes up most open work
 * is neither transferred nor parsed to list the deals' next steps.
 */
async function listOpenSponsorDealTasks(client: DynamoDBDocumentClient): Promise<Task[]> {
  const perStatus = await Promise.all((['todo', 'waiting'] as const).map((status) =>
    readAllTaskPages(client, (exclusiveStartKey) => new QueryCommand({
      TableName: TABLE_TASKS,
      IndexName: 'GSI-Status',
      KeyConditionExpression: '#s = :status',
      FilterExpression: 'subject.#type = :deal OR attribute_exists(adoptedSponsorDealId)',
      ExpressionAttributeNames: { '#s': 'status', '#type': 'type' },
      ExpressionAttributeValues: { ':status': status, ':deal': 'sponsor-deal' },
      ExclusiveStartKey: exclusiveStartKey,
    }))));
  return perStatus.flat();
}

/** Concurrent Scan segments of a subject read: storage drops the other rows, so latency is the slowest segment. */
const SUBJECT_SCAN_SEGMENTS = 8;
const SUBJECT_SCAN_GROUP = 20;

/**
 * Tasks of every status about the given records: a Task whose subject is one
 * of them and, for a sponsor deal, a Card Task that deal adopted.
 *
 * The table has no key on a Task's subject, so this is a Scan filtered in
 * storage and split into concurrent segments. It returns only the matching
 * Tasks, never the open backlog a status read would transfer and parse.
 */
async function listTasksAboutSubjects(client: DynamoDBDocumentClient, subjects: TaskSubject[]): Promise<Task[]> {
  // A filter expression is capped in size; a long list of records is read in groups.
  const groups: TaskSubject[][] = [];
  for (let index = 0; index < subjects.length; index += SUBJECT_SCAN_GROUP) groups.push(subjects.slice(index, index + SUBJECT_SCAN_GROUP));
  const reads = groups.flatMap((group) => {
    const values: Record<string, unknown> = { ':task': 'TASK#' };
    const terms = group.flatMap((subject, index) => {
      values[`:type${index}`] = subject.type;
      values[`:id${index}`] = subject.id;
      const about = `subject.#type = :type${index} AND subject.id = :id${index}`;
      return subject.type === 'sponsor-deal' ? [about, `adoptedSponsorDealId = :id${index}`] : [about];
    });
    // Storage rejects parentheses it does not need, so one term stands bare.
    const about = terms.length === 1 ? terms[0] : `(${terms.map((term) => (term.includes(' AND ') ? `(${term})` : term)).join(' OR ')})`;
    return Array.from({ length: SUBJECT_SCAN_SEGMENTS }, (_, segment) =>
      readAllTaskPages(client, (exclusiveStartKey) => new ScanCommand({
        TableName: TABLE_TASKS,
        FilterExpression: `begins_with(PK, :task) AND ${about}`,
        ExpressionAttributeNames: { '#type': 'type' },
        ExpressionAttributeValues: values,
        Segment: segment,
        TotalSegments: SUBJECT_SCAN_SEGMENTS,
        ExclusiveStartKey: exclusiveStartKey,
      })));
  });
  return (await Promise.all(reads)).flat();
}

/**
 * List tasks for a specific date using GSI-Date.
 */
function listTasksByDate(
  client: DynamoDBDocumentClient,
  date: string,
  status?: string,
  taskList = false,
): Promise<Task[]> {
  return readAllTaskPages(client, (exclusiveStartKey) => taskQuery({
    TableName: TABLE_TASKS,
    IndexName: 'GSI-Date',
    KeyConditionExpression: status ? '#d = :date AND #s = :status' : '#d = :date',
    ExpressionAttributeNames: { '#d': 'date', ...(status ? { '#s': 'status' } : {}) },
    ExpressionAttributeValues: { ':date': date, ...(status ? { ':status': status } : {}) },
    ExclusiveStartKey: exclusiveStartKey,
  }, taskList));
}

/** Every Task status; a Record so a new TaskStatus cannot be left out. */
const TASK_STATUS_KEYS: Record<TaskStatus, true> = { todo: true, waiting: true, done: true, skipped: true };
const TASK_STATUSES = Object.keys(TASK_STATUS_KEYS) as TaskStatus[];

/**
 * List tasks within a date range. GSI-Date is keyed by a single date, but
 * GSI-Status sorts by date within each status, so one ranged Query per status
 * reads only the Tasks in the range instead of scanning the whole table.
 */
async function listTasksByDateRange(
  client: DynamoDBDocumentClient,
  startDate: string,
  endDate: string,
  taskList = false,
): Promise<Task[]> {
  const perStatus = await Promise.all(
    TASK_STATUSES.map((status) => listTasksByStatus(client, status, { startDate, endDate, taskList })),
  );
  return perStatus.flat();
}

/**
 * List tasks for a specific card using GSI-Card.
 */
function listTasksByCard(
  client: DynamoDBDocumentClient,
  cardId: string,
  taskList = false,
): Promise<Task[]> {
  return readAllTaskPages(client, (exclusiveStartKey) => taskQuery({
    TableName: TABLE_TASKS,
    IndexName: 'GSI-Card',
    KeyConditionExpression: 'cardId = :bid',
    ExpressionAttributeValues: { ':bid': cardId },
    ExclusiveStartKey: exclusiveStartKey,
  }, taskList));
}

/** Only the assignees of a Card's Tasks: a Card list never needs the rows' history and snapshots. */
async function listTaskAssigneesByCard(
  client: DynamoDBDocumentClient,
  cardId: string,
): Promise<Pick<Task, 'assigneeId'>[]> {
  const items = await readAllPages(client, (exclusiveStartKey) => new QueryCommand({
    TableName: TABLE_TASKS,
    IndexName: 'GSI-Card',
    KeyConditionExpression: 'cardId = :bid',
    ProjectionExpression: 'assigneeId',
    ExpressionAttributeValues: { ':bid': cardId },
    ExclusiveStartKey: exclusiveStartKey,
  }));
  return items as Pick<Task, 'assigneeId'>[];
}

/** Strongly consistent BatchGet of Task rows by id; missing rows are left out. */
async function batchGetTasksConsistent(client: DynamoDBDocumentClient, ids: string[]): Promise<Task[]> {
  const keys = ids.map((id) => ({ PK: `TASK#${id}`, SK: `TASK#${id}` }));
  const items = await readBatch(client, TABLE_TASKS, keys, { ConsistentRead: true });
  return items.map((item) => cleanItem(item)!);
}

/** The Card's Task aggregate, read strongly consistent; null when the Card row is missing. */
async function readCardTaskAggregate(
  client: DynamoDBDocumentClient,
  cardId: string,
): Promise<{ version: number; taskCount: number } | null> {
  const result = await client.send(new GetCommand({
    TableName: TABLE_CARDS,
    Key: { PK: `CARD#${cardId}`, SK: `CARD#${cardId}` },
    ProjectionExpression: '#version, taskCount',
    ExpressionAttributeNames: { '#version': 'version' },
    ConsistentRead: true,
  }));
  const item = result.Item as { version?: unknown; taskCount?: unknown } | undefined;
  if (!item || !Number.isInteger(item.version) || !Number.isInteger(item.taskCount)) return null;
  return { version: item.version as number, taskCount: item.taskCount as number };
}

/**
 * Full-table strongly consistent Scan for one Card. Only the fallback of
 * listTasksByCardConsistent may call it: it reads every Task row in the table.
 */
function scanTasksByCardConsistent(client: DynamoDBDocumentClient, cardId: string): Promise<Task[]> {
  return readAllTaskPages(client, (exclusiveStartKey) => new ScanCommand({
    TableName: TABLE_TASKS,
    FilterExpression: 'begins_with(PK, :prefix) AND cardId = :cardId',
    ExpressionAttributeValues: { ':prefix': 'TASK#', ':cardId': cardId },
    ConsistentRead: true,
    ExclusiveStartKey: exclusiveStartKey,
  }));
}

/**
 * List a Card's Tasks with the guarantees of a strongly consistent read:
 * every Task whose write finished before the call is present, with its
 * current content. Dependency rules that must see every dependent (reopen,
 * delete, Template sync) and intake/card flows that act right after a write
 * rely on this.
 *
 * GSI-Card is eventually consistent, so it is only used to find candidate
 * ids. The rows themselves come from a strongly consistent BatchGet on the
 * base table, and completeness is proved against the Card's `taskCount`
 * aggregate, which every Task create, delete, and re-point maintains in the
 * same transaction as the Task write (bumping the Card version). The Card is
 * read before and after; when its version is unchanged no membership change
 * happened in between, so `taskCount` matching the rows found means none is
 * missing. Anything else (the index lagging behind a fresh write, a
 * concurrent membership change, a Card row without an aggregate) falls back
 * to the old full-table consistent Scan, which is always correct but reads
 * the whole table.
 */
async function listTasksByCardConsistent(client: DynamoDBDocumentClient, cardId: string): Promise<Task[]> {
  const before = await readCardTaskAggregate(client, cardId);
  if (before) {
    const indexed = await listTasksByCard(client, cardId);
    const ids = [...new Set(indexed.map((task) => task.id))];
    const tasks = (await batchGetTasksConsistent(client, ids)).filter((task) => task.cardId === cardId);
    const after = await readCardTaskAggregate(client, cardId);
    if (after && after.version === before.version && after.taskCount === tasks.length) {
      const order = new Map(ids.map((id, index) => [id, index]));
      return tasks.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
    }
  }
  console.warn(JSON.stringify({
    event: 'task-card-consistent-scan-fallback',
    cardId,
    reason: before ? 'aggregate-mismatch' : 'card-aggregate-missing',
  }));
  return scanTasksByCardConsistent(client, cardId);
}

/** The fields global search matches and shows; everything else stays on the full Task. */
interface TaskSearchRow {
  id: string;
  description: string;
  status: TaskStatus;
  date: string;
  cardId?: string;
  assigneeId?: string;
}

/**
 * Every Task as a search row. ProjectionExpression keeps the response (and
 * any cache of it) to a few fields instead of full rows with inline history;
 * DynamoDB still bills the Scan by item size, so callers must cache it.
 */
async function listTaskSearchRows(client: DynamoDBDocumentClient): Promise<TaskSearchRow[]> {
  const items = await scanAllSegments(client, {
    TableName: TABLE_TASKS,
    FilterExpression: 'begins_with(PK, :prefix)',
    ProjectionExpression: 'id, description, #status, #date, cardId, assigneeId',
    ExpressionAttributeNames: { '#status': 'status', '#date': 'date' },
    ExpressionAttributeValues: { ':prefix': 'TASK#' },
  });
  return items.map((item) => ({
    id: String(item.id),
    description: typeof item.description === 'string' ? item.description : '',
    status: item.status as TaskStatus,
    date: typeof item.date === 'string' ? item.date : '',
    ...(typeof item.cardId === 'string' && item.cardId ? { cardId: item.cardId } : {}),
    ...(typeof item.assigneeId === 'string' && item.assigneeId ? { assigneeId: item.assigneeId } : {}),
  }));
}

/**
 * Global search used to list every full Task (inline history included) on
 * every query. It now matches against this cached projection: one table read
 * per container per TTL serves a whole search session. Task writes made
 * through this module drop the cache in their container, so a Task the
 * operator just created or edited is searchable at once there; writes in
 * other containers, or ones that bypass this module (Template Card creation),
 * show up within the TTL.
 */
const SEARCH_ROWS_TTL_MS = 15_000;
let searchRowsCache: { expiresAt: number; rows: Promise<TaskSearchRow[]> } | null = null;

function invalidateTaskSearchRows(): void {
  searchRowsCache = null;
}

function listTaskSearchRowsCached(client: DynamoDBDocumentClient): Promise<TaskSearchRow[]> {
  if (!searchRowsCache || searchRowsCache.expiresAt <= Date.now()) {
    const rows = listTaskSearchRows(client);
    const entry = { expiresAt: Date.now() + SEARCH_ROWS_TTL_MS, rows };
    searchRowsCache = entry;
    rows.catch(() => { if (searchRowsCache === entry) searchRowsCache = null; });
  }
  return searchRowsCache.rows;
}

/**
 * List Tasks by owner reference when `owner` is the only supplied filter.
 *
 * There is no assignee index, and this change may not add one: DynamoDB index
 * changes are an offline infrastructure operation, not part of an application
 * feature. Owner-only listings therefore share the bounded, filtered Scan;
 * every other owner query is applied to the result of an existing indexed
 * filter instead of scanning.
 */
async function listTasksByOwner(
  client: DynamoDBDocumentClient,
  owner: { kind: 'user'; userId: string } | { kind: 'unassigned' } | { kind: 'any' },
): Promise<Task[]> {
  const filterParts = ['begins_with(PK, :prefix)'];
  const values: Record<string, unknown> = { ':prefix': 'TASK#' };
  if (owner.kind === 'user') {
    filterParts.push('assigneeId = :assigneeId');
    values[':assigneeId'] = owner.userId;
  } else if (owner.kind === 'unassigned') {
    filterParts.push('(attribute_not_exists(assigneeId) OR assigneeId = :emptyAssignee)');
    values[':emptyAssignee'] = '';
  }

  return scanTasks(client, filterParts, values);
}

/**
 * Tasks changed strictly after `sinceIso` (an ISO instant), oldest first, for
 * incremental same-day pickup polling: an hourly check limited to what changed
 * since the last one. A filtered Scan like the owner list; the caller narrows
 * by owner, status and due date on the rows.
 */
function listTasksUpdatedSince(client: DynamoDBDocumentClient, sinceIso: string): Promise<Task[]> {
  return scanAllTasks(client, {
    TableName: TABLE_TASKS,
    FilterExpression: 'begins_with(PK, :prefix) AND updatedAt > :since',
    ExpressionAttributeValues: { ':prefix': 'TASK#', ':since': sinceIso },
  }).then((tasks) =>
    tasks.sort((a, b) =>
      String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')) || String(a.id).localeCompare(String(b.id)),
    ),
  );
}

/**
 * List tasks by status using GSI-Status.
 */
function listTasksByStatus(
  client: DynamoDBDocumentClient,
  status: string,
  options?: { startDate?: string; endDate?: string; taskList?: boolean },
): Promise<Task[]> {
  const hasRange = Boolean(options?.startDate && options?.endDate);
  return readAllTaskPages(client, (exclusiveStartKey) => taskQuery({
    TableName: TABLE_TASKS,
    IndexName: 'GSI-Status',
    KeyConditionExpression: hasRange
      ? '#s = :status AND #d BETWEEN :start AND :end'
      : '#s = :status',
    ExpressionAttributeNames: {
      '#s': 'status',
      ...(hasRange ? { '#d': 'date' } : {}),
    },
    ExpressionAttributeValues: {
      ':status': status,
      ...(hasRange ? { ':start': options!.startDate, ':end': options!.endDate } : {}),
    },
    ExclusiveStartKey: exclusiveStartKey,
  }, options?.taskList ?? false));
}

/** Every Task write below drops this container's search cache once it settles. */
function invalidatingSearch<Args extends unknown[], Result>(
  write: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return async (...args: Args) => {
    try {
      return await write(...args);
    } finally {
      invalidateTaskSearchRows();
    }
  };
}

const createTask = invalidatingSearch(writeNewTask);
const updateTask = invalidatingSearch(writeTaskUpdate);
const deleteTask = invalidatingSearch(writeTaskDelete);

export {
  cleanItem as cleanTaskRecord,
  createTask,
  getTask,
  getTaskConsistent,
  batchGetTasksConsistent,
  updateTask,
  updateTaskAdditive,
  deleteTask,
  listTasksByDate,
  listTasksByDateRange,
  listTasksByCard,
  listTaskAssigneesByCard,
  listTasksByCardConsistent,
  listTasksByStatus,
  listTasksAboutSubjects,
  listOpenSponsorDealTasks,
  listTasksByOwner,
  listTasksUpdatedSince,
  listTaskSearchRows,
  listTaskSearchRowsCached,
  TaskVersionConflictError,
  CardLifecycleConflictError,
  ShelvedCardTaskError,
};
export type { AdditiveTaskPatch, TaskCreationOptions, TaskMutation, TaskPatch, TaskSearchRow };
