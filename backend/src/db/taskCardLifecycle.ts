import { randomUUID } from 'node:crypto';

import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

import type { AuditEventRef, Card, Task, TaskStatus } from '../types';
import { EventLinkUnsupportedError, taskCardLinkError } from '../calendar/eventLinks';
import { usesLocalTransactionEmulation } from './client';
import {
  CardNotFoundError,
  cardKey,
  getCardConsistent,
  isActiveCardStage,
} from './cards';
import { issueKey } from './newsletterIssues';
import { TABLE_AUDIT_EVENTS, TABLE_CARDS, TABLE_NEWSLETTER_SLOTS, TABLE_TASKS } from './tableNames';
import { applyOpenQueueUpdateParts } from './taskOpenQueueIndex';
import type { TaskDependencyPlan, TaskGuard } from './taskDependencies';
import { compact } from './plannedWrite';

type Dict = Record<string, unknown>;
type TransactionItems = NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']>;

type TaskCardMutation =
  | {
      kind: 'create';
      afterTask: Task;
      guards?: TaskGuard[];
      dependency?: Pick<TaskDependencyPlan, 'cardPins' | 'touchCardId'>;
      actorId?: string;
      triggerKind?: string;
    }
  | {
      kind: 'update';
      beforeTask: Task;
      afterTask: Task;
      expectedVersion: number;
      patch: Dict;
      historyEvents: Task['taskHistory'];
      guards?: TaskGuard[];
      dependency?: Pick<TaskDependencyPlan, 'cardPins' | 'touchCardId'>;
      actorId?: string;
      triggerKind?: string;
    }
  | {
      kind: 'delete';
      beforeTask: Task;
      expectedVersion: number;
      guards?: TaskGuard[];
      dependency?: Pick<TaskDependencyPlan, 'cardPins' | 'touchCardId'>;
      actorId?: string;
      triggerKind?: string;
    };

interface CardLifecycleAuditEvent {
  id: string;
  action: 'card-completed' | 'card-reactivated';
  actorId: string;
  cardId: string;
  triggerTaskId: string;
  triggerKind: string;
  before: {
    stage: Card['stage'];
    status: Card['status'];
    taskCount: number;
    openTaskCount: number;
  };
  after: {
    stage: Card['stage'];
    status: Card['status'];
    taskCount: number;
    openTaskCount: number;
  };
  createdAt: string;
}

interface CardAggregateTrigger {
  actorId?: string;
  triggerTaskId: string;
  triggerKind: string;
  stageHint?: Card['stage'] | null;
  cardLinkUpdate?: { name: string; url: string } | null;
}

class TaskCardTransactionConflictError extends Error {
  readonly reason: 'task' | 'card';
  readonly taskId: string;
  readonly expectedTaskVersion?: number;
  readonly cardIds: string[];

  constructor(
    reason: 'task' | 'card',
    taskId: string,
    cardIds: string[],
    expectedTaskVersion?: number,
  ) {
    super(`${reason === 'task' ? 'Task' : 'Card lifecycle'} changed during Task mutation`);
    this.name = 'TaskCardTransactionConflictError';
    this.reason = reason;
    this.taskId = taskId;
    this.expectedTaskVersion = expectedTaskVersion;
    this.cardIds = cardIds;
  }
}

class CardLifecycleConflictError extends Error {
  readonly taskId: string;
  readonly cardIds: string[];
  readonly taskMayBeMissing: boolean;

  constructor(taskId: string, cardIds: string[], taskMayBeMissing = false) {
    super('Card or its Task aggregate changed; review current work and retry');
    this.name = 'CardLifecycleConflictError';
    this.taskId = taskId;
    this.cardIds = cardIds;
    this.taskMayBeMissing = taskMayBeMissing;
  }
}

/**
 * A parked or archived Card never gains new open Template or guest-intake
 * Tasks. Every recovery and Template-update path recreates those as a set,
 * so one unguarded pass re-materialises the whole set (and floods the open
 * queues) on a Card that was deliberately set aside. Only an explicit resume
 * or unarchive returns Template work to the Card; manual Tasks stay allowed
 * so an operator can still annotate a shelved Card.
 */
class ShelvedCardTaskError extends Error {
  readonly cardId: string;
  readonly status: Card['status'];

  constructor(cardId: string, status: Card['status']) {
    super(`Card ${cardId} is ${status}; resume or unarchive it before adding Template work`);
    this.name = 'ShelvedCardTaskError';
    this.cardId = cardId;
    this.status = status;
  }
}

function isOpenStatus(status: TaskStatus): boolean {
  return status === 'todo' || status === 'waiting';
}

/**
 * Sources whose open Tasks are recreated as a set by Template recovery and
 * update paths. Only these are blocked on shelved Cards; manual and other
 * flow Tasks stay writable so a parked Card keeps working as a note holder.
 */
const SHELVED_ADD_SOURCES: ReadonlySet<string> = new Set(['template', 'guest-event-intake']);

function isShelvedTemplateAddition(task: Task): boolean {
  return isOpenStatus(task.status) && typeof task.source === 'string' && SHELVED_ADD_SOURCES.has(task.source);
}

/** Optional Task attributes a `null` patch value removes instead of storing. */
const REMOVABLE_TASK_FIELDS = new Set([
  'cardId', 'subject', 'completedAt', 'completedBy', 'skipReason', 'skippedAt', 'skippedBy', 'dependsOn',
  'browserRequirement', 'snoozedUntil', 'snoozeReason', 'notBeforeAt', 'guestReminder',
]);

function taskKey(id: string) {
  return { PK: `TASK#${id}`, SK: `TASK#${id}` };
}

function auditKey(id: string) {
  return { PK: `AUDIT_EVENT#${id}`, SK: `AUDIT_EVENT#${id}` };
}

function taskCardId(task: Task | undefined): string | null {
  return task && typeof task.cardId === 'string' && task.cardId.length > 0
    ? task.cardId
    : null;
}

/** Cards a conflict response should reload; a guard-only write still names its own Card. */
function conflictCardIds(touched: Iterable<string>, task: Task): string[] {
  const ids = [...touched];
  const own = taskCardId(task);
  return ids.length === 0 && own ? [own] : ids;
}

function appendAuditRef(refs: AuditEventRef[] | undefined, event: CardLifecycleAuditEvent): AuditEventRef[] {
  return [
    ...(refs || []),
    { auditEventId: event.id, action: event.action, createdAt: event.createdAt },
  ];
}

function cardDeltas(mutation: TaskCardMutation): Map<string, { taskCount: number; openTaskCount: number }> {
  const deltas = new Map<string, { taskCount: number; openTaskCount: number }>();
  const apply = (cardId: string | null, taskDelta: number, openDelta: number) => {
    if (!cardId) return;
    const current = deltas.get(cardId) || { taskCount: 0, openTaskCount: 0 };
    current.taskCount += taskDelta;
    current.openTaskCount += openDelta;
    deltas.set(cardId, current);
  };

  if (mutation.kind !== 'create') {
    apply(
      taskCardId(mutation.beforeTask),
      -1,
      isOpenStatus(mutation.beforeTask.status) ? -1 : 0,
    );
  }
  if (mutation.kind !== 'delete') {
    apply(
      taskCardId(mutation.afterTask),
      1,
      isOpenStatus(mutation.afterTask.status) ? 1 : 0,
    );
  }

  for (const [cardId, delta] of deltas) {
    if (delta.taskCount === 0 && delta.openTaskCount === 0) deltas.delete(cardId);
  }
  // An edge edit changes no count but still revises the dependency graph, so
  // it bumps the Card like every other graph-affecting write.
  const touched = mutation.dependency?.touchCardId;
  if (touched && !deltas.has(touched)) deltas.set(touched, { taskCount: 0, openTaskCount: 0 });
  return deltas;
}

function taskCardLinkUpdate(mutation: TaskCardMutation, cardId: string): { name: string; url: string } | null {
  if (mutation.kind === 'delete') return null;
  const { afterTask } = mutation;
  if (taskCardId(afterTask) !== cardId || afterTask.status !== 'done') return null;
  const name = typeof afterTask.requiredLinkName === 'string' ? afterTask.requiredLinkName.trim() : '';
  const url = typeof afterTask.link === 'string' ? afterTask.link.trim() : '';
  if (!name || !url) return null;
  return { name, url };
}

function stageHint(mutation: TaskCardMutation, cardId: string): Card['stage'] | null {
  if (mutation.kind !== 'update') return null;
  const { beforeTask, afterTask } = mutation;
  if (
    taskCardId(beforeTask) !== cardId
    || taskCardId(afterTask) !== cardId
    || isOpenStatus(beforeTask.status) === false
    || afterTask.status !== 'done'
    || afterTask.source !== 'template'
    || !isActiveCardStage(afterTask.stageOnComplete)
  ) return null;
  return afterTask.stageOnComplete;
}

function applyCardAggregateDelta(
  card: Card,
  delta: { taskCount: number; openTaskCount: number },
  trigger: CardAggregateTrigger,
  now: string,
): { card: Card; auditEvent: CardLifecycleAuditEvent | null } {
  const taskCount = card.taskCount + delta.taskCount;
  const openTaskCount = card.openTaskCount + delta.openTaskCount;
  if (
    !Number.isInteger(taskCount)
    || !Number.isInteger(openTaskCount)
    || taskCount < 0
    || openTaskCount < 0
    || openTaskCount > taskCount
  ) {
    throw new Error(`Task aggregate delta would make Card ${card.id} invalid`);
  }

  const next = structuredClone(card) as Card;
  next.taskCount = taskCount;
  next.openTaskCount = openTaskCount;
  next.version = card.version + 1;
  next.updatedAt = now;

  if (trigger.cardLinkUpdate) {
    const { name, url } = trigger.cardLinkUpdate;
    const linkError = taskCardLinkError({ name, url }, card);
    if (linkError) throw new EventLinkUnsupportedError(linkError);
    const existingLinks = Array.isArray(next.cardLinks) ? next.cardLinks : [];
    const matched = existingLinks.some((entry) => entry.name === name);
    next.cardLinks = matched
      ? existingLinks.map((entry) => (entry.name === name ? { ...entry, url } : entry))
      : [...existingLinks, { name, url }];
  }

  const actorId = trigger.actorId || 'system:task-lifecycle';
  // A manually archived (paused) Card stays archived through Task writes:
  // only an explicit unarchive resumes it, so open work hidden by the pause
  // never pops back into the queues on its own.
  if ((card as Card).manuallyArchived === true) {
    return { card: next, auditEvent: null };
  }
  const shouldComplete = taskCount > 0 && openTaskCount === 0;
  let action: CardLifecycleAuditEvent['action'] | null = null;

  if (card.status === 'active' && shouldComplete) {
    next.activeStageBeforeCompletion = isActiveCardStage(card.stage) ? card.stage : 'preparation';
    next.stage = 'done';
    next.status = 'archived';
    next.completedAt = now;
    next.completedBy = actorId;
    action = 'card-completed';
  } else if (card.status === 'parked' && shouldComplete) {
    // Finishing parked work completes it: the done Archive owns finished
    // Cards wherever they finish.
    next.activeStageBeforeCompletion = isActiveCardStage(card.stage) ? card.stage : 'preparation';
    next.stage = 'done';
    next.status = 'archived';
    next.completedAt = now;
    next.completedBy = actorId;
    action = 'card-completed';
  } else if (card.status === 'parked') {
    // Reopened or added Tasks keep a parked Card parked: only an explicit
    // resume returns it to the board.
  } else if (card.status === 'archived' && !shouldComplete) {
    next.stage = isActiveCardStage(card.activeStageBeforeCompletion)
      ? card.activeStageBeforeCompletion
      : 'preparation';
    next.status = 'active';
    delete next.completedAt;
    delete next.completedBy;
    delete next.activeStageBeforeCompletion;
    action = 'card-reactivated';
  } else if (card.status === 'active') {
    const hint = trigger.stageHint;
    const stageOrder: Record<'preparation' | 'announced' | 'after-event', number> = {
      preparation: 0,
      announced: 1,
      'after-event': 2,
    };
    if (
      isActiveCardStage(hint)
      && isActiveCardStage(card.stage)
      && stageOrder[hint] > stageOrder[card.stage]
    ) next.stage = hint;
  }

  if (!action) return { card: next, auditEvent: null };

  const event: CardLifecycleAuditEvent = {
    id: randomUUID(),
    action,
    actorId,
    cardId: card.id,
    triggerTaskId: trigger.triggerTaskId,
    triggerKind: trigger.triggerKind,
    before: {
      stage: card.stage,
      status: card.status,
      taskCount: card.taskCount,
      openTaskCount: card.openTaskCount,
    },
    after: {
      stage: next.stage,
      status: next.status,
      taskCount,
      openTaskCount,
    },
    createdAt: now,
  };
  next.auditEventRefs = appendAuditRef(card.auditEventRefs, event);
  return { card: next, auditEvent: event };
}

function taskTransactionItem(mutation: TaskCardMutation): TransactionItems[number] {
  if (mutation.kind === 'create') {
    return {
      Put: {
        TableName: TABLE_TASKS,
        Item: compact({ ...taskKey(mutation.afterTask.id), ...mutation.afterTask }) as Dict,
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    };
  }
  if (mutation.kind === 'delete') {
    return {
      Delete: {
        TableName: TABLE_TASKS,
        Key: taskKey(mutation.beforeTask.id),
        ConditionExpression: 'attribute_exists(PK) AND #version = :expectedVersion',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':expectedVersion': mutation.expectedVersion },
      },
    };
  }

  const fields: Dict = { ...mutation.patch, updatedAt: mutation.afterTask.updatedAt };
  const setParts: string[] = [];
  const removeParts: string[] = [];
  const names: Record<string, string> = { '#version': 'version' };
  const values: Dict = {
    ':expectedVersion': mutation.expectedVersion,
    ':nextVersion': mutation.expectedVersion + 1,
  };
  let index = 0;
  for (const [key, value] of Object.entries(fields)) {
    const name = `#field${index}`;
    names[name] = key;
    if (REMOVABLE_TASK_FIELDS.has(key) && value === null) {
      removeParts.push(name);
    } else {
      const token = `:value${index}`;
      values[token] = value;
      setParts.push(`${name} = ${token}`);
    }
    index += 1;
  }
  setParts.push('#version = :nextVersion');
  applyOpenQueueUpdateParts(mutation.afterTask as unknown as Dict, setParts, removeParts, names, values);
  if (mutation.historyEvents.length > 0) {
    names['#taskHistory'] = 'taskHistory';
    values[':historyEvents'] = mutation.historyEvents;
    setParts.push('#taskHistory = list_append(#taskHistory, :historyEvents)');
  }
  const updateExpression = [
    `SET ${setParts.join(', ')}`,
    ...(removeParts.length > 0 ? [`REMOVE ${removeParts.join(', ')}`] : []),
  ].join(' ');
  return {
    Update: {
      TableName: TABLE_TASKS,
      Key: taskKey(mutation.beforeTask.id),
      UpdateExpression: updateExpression,
      ConditionExpression: 'attribute_exists(PK) AND #version = :expectedVersion',
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    },
  };
}

/** ConditionCheck for a dependency guard on another Task. */
function guardTransactionItem(guard: TaskGuard): TransactionItems[number] {
  const conditions = ['attribute_exists(PK)'];
  const names: Record<string, string> = {};
  const values: Dict = {};
  if (guard.version !== undefined) {
    conditions.push('#version = :guardVersion');
    names['#version'] = 'version';
    values[':guardVersion'] = guard.version;
  }
  if (guard.resolved) {
    conditions.push('#status IN (:guardDone, :guardSkipped)');
    names['#status'] = 'status';
    values[':guardDone'] = 'done';
    values[':guardSkipped'] = 'skipped';
  }
  return {
    ConditionCheck: {
      TableName: TABLE_TASKS,
      Key: taskKey(guard.taskId),
      ConditionExpression: conditions.join(' AND '),
      ...(Object.keys(names).length > 0
        ? { ExpressionAttributeNames: names, ExpressionAttributeValues: values }
        : {}),
    },
  };
}

async function guardsHold(client: DynamoDBDocumentClient, guards: TaskGuard[]): Promise<boolean> {
  for (const guard of guards) {
    const current = await rawItem(client, TABLE_TASKS, taskKey(guard.taskId));
    if (!current) return false;
    if (guard.version !== undefined && current.version !== guard.version) return false;
    if (guard.resolved && current.status !== 'done' && current.status !== 'skipped') return false;
  }
  return true;
}

async function rawItem(
  client: DynamoDBDocumentClient,
  tableName: string,
  key: Dict,
): Promise<Dict | null> {
  const result = await client.send(new GetCommand({
    TableName: tableName,
    Key: key,
    ConsistentRead: true,
  }));
  return result.Item ? result.Item as Dict : null;
}

let testTransactionTail: Promise<void> = Promise.resolve();

async function withTestTransactionLock<T>(operation: () => Promise<T>): Promise<T> {
  const previous = testTransactionTail;
  let release!: () => void;
  testTransactionTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

async function executeTestTransaction(
  client: DynamoDBDocumentClient,
  mutation: TaskCardMutation,
  cardsBefore: Map<string, Card>,
  cardsAfter: Map<string, Card>,
  auditEvents: CardLifecycleAuditEvent[],
): Promise<void> {
  const task = mutation.kind === 'delete' ? mutation.beforeTask : mutation.afterTask;
  const currentTask = await rawItem(client, TABLE_TASKS, taskKey(task.id));
  if (mutation.kind === 'create') {
    if (currentTask) {
      throw new TaskCardTransactionConflictError('task', task.id, [...cardsBefore.keys()]);
    }
  } else if (!currentTask || currentTask.version !== mutation.expectedVersion) {
    throw new TaskCardTransactionConflictError(
      'task', task.id, [...cardsBefore.keys()], mutation.expectedVersion,
    );
  }
  for (const [cardId, before] of cardsBefore) {
    const current = await rawItem(client, TABLE_CARDS, cardKey(cardId));
    if (!current) throw new CardNotFoundError(cardId);
    if (current.version !== before.version) {
      throw new TaskCardTransactionConflictError('card', task.id, [...cardsBefore.keys()]);
    }
  }
  if (!await guardsHold(client, mutation.guards || [])) {
    throw new TaskCardTransactionConflictError('card', task.id, conflictCardIds(cardsBefore.keys(), task));
  }
  const issuePin = mutation.dependency?.newsletterIssuePin;
  if (issuePin && (await rawItem(client, TABLE_NEWSLETTER_SLOTS, issueKey(issuePin.id)))?.version !== issuePin.version) {
    throw new TaskCardTransactionConflictError('card', task.id, conflictCardIds(cardsBefore.keys(), task));
  }
  for (const event of auditEvents) {
    if (await rawItem(client, TABLE_AUDIT_EVENTS, auditKey(event.id))) {
      throw new TaskCardTransactionConflictError('card', task.id, [...cardsBefore.keys()]);
    }
  }

  const snapshots: Array<{ tableName: string; key: Dict; item: Dict | null }> = [
    { tableName: TABLE_TASKS, key: taskKey(task.id), item: currentTask },
    ...[...cardsBefore.keys()].map((cardId) => ({
      tableName: TABLE_CARDS,
      key: cardKey(cardId),
      item: { ...cardKey(cardId), ...cardsBefore.get(cardId)! } as Dict,
    })),
    ...auditEvents.map((event) => ({
      tableName: TABLE_AUDIT_EVENTS,
      key: auditKey(event.id),
      item: null,
    })),
  ];
  let writes = 0;
  try {
    if (mutation.kind === 'delete') {
      await client.send(new DeleteCommand({ TableName: TABLE_TASKS, Key: taskKey(task.id) }));
    } else {
      await client.send(new PutCommand({
        TableName: TABLE_TASKS,
        Item: compact({ ...taskKey(task.id), ...mutation.afterTask }) as Dict,
      }));
    }
    writes += 1;
    for (const [cardId, card] of cardsAfter) {
      await client.send(new PutCommand({
        TableName: TABLE_CARDS,
        Item: compact({ ...cardKey(cardId), ...card }) as Dict,
      }));
      writes += 1;
      if (Number(process.env.TASK_CARD_LIFECYCLE_TEST_FAIL_AFTER || 0) === writes) {
        throw new Error('Injected Task/Card lifecycle transaction failure');
      }
    }
    for (const event of auditEvents) {
      await client.send(new PutCommand({
        TableName: TABLE_AUDIT_EVENTS,
        Item: compact({ ...auditKey(event.id), ...event }) as Dict,
      }));
      writes += 1;
    }
  } catch (error) {
    for (const snapshot of snapshots.reverse()) {
      if (snapshot.item) {
        await client.send(new PutCommand({ TableName: snapshot.tableName, Item: snapshot.item }));
      } else {
        await client.send(new DeleteCommand({ TableName: snapshot.tableName, Key: snapshot.key }));
      }
    }
    throw error;
  }
}

async function executeTaskCardTransaction(
  client: DynamoDBDocumentClient,
  mutation: TaskCardMutation,
): Promise<{ task: Task | null; cards: Card[]; auditEvents: CardLifecycleAuditEvent[] }> {
  const deltas = cardDeltas(mutation);
  if (deltas.size === 0 && !mutation.guards?.length) {
    throw new TypeError('Task/Card transaction requires a membership or lifecycle delta');
  }
  const now = mutation.kind === 'update'
    ? mutation.afterTask.updatedAt
    : mutation.kind === 'create'
      ? mutation.afterTask.updatedAt
      : new Date().toISOString();
  const cardsBefore = new Map<string, Card>();
  const cardsAfter = new Map<string, Card>();
  const auditEvents: CardLifecycleAuditEvent[] = [];
  for (const [cardId, delta] of deltas) {
    const current = await getCardConsistent(client, cardId);
    if (!current) throw new CardNotFoundError(cardId);
    // A parked or archived Card never gains new open Template or
    // guest-intake Tasks: recovery and update paths recreate those as a set,
    // so creating even one re-materialises the whole set on a shelved Card.
    if (
      mutation.kind === 'create'
      && cardId === taskCardId(mutation.afterTask)
      && isShelvedTemplateAddition(mutation.afterTask)
      && (current.status === 'parked' || current.status === 'archived')
    ) {
      throw new ShelvedCardTaskError(current.id, current.status);
    }
    // The dependency checks read the graph at a pinned Card version; a Card
    // that moved on since invalidates everything they concluded.
    const pin = mutation.dependency?.cardPins[cardId];
    if (pin !== undefined && current.version !== pin) {
      throw new TaskCardTransactionConflictError(
        'card',
        (mutation.kind === 'delete' ? mutation.beforeTask : mutation.afterTask).id,
        [...deltas.keys()],
      );
    }
    cardsBefore.set(cardId, current);
    const triggerTask = mutation.kind === 'delete' ? mutation.beforeTask : mutation.afterTask;
    const next = applyCardAggregateDelta(current, delta, {
      actorId: mutation.actorId,
      triggerTaskId: triggerTask.id,
      triggerKind: mutation.triggerKind || `task-${mutation.kind}`,
      stageHint: stageHint(mutation, cardId),
      cardLinkUpdate: taskCardLinkUpdate(mutation, cardId),
    }, now);
    cardsAfter.set(cardId, next.card);
    if (next.auditEvent) auditEvents.push(next.auditEvent);
  }

  const transaction: TransactionItems = [taskTransactionItem(mutation)];
  for (const [cardId, card] of cardsAfter) {
    const before = cardsBefore.get(cardId)!;
    transaction.push({
      Put: {
        TableName: TABLE_CARDS,
        Item: compact({ ...cardKey(cardId), ...card }) as Dict,
        ConditionExpression: 'attribute_exists(PK) AND #version = :expectedVersion',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':expectedVersion': before.version },
      },
    });
  }
  for (const event of auditEvents) {
    transaction.push({
      Put: {
        TableName: TABLE_AUDIT_EVENTS,
        Item: compact({ ...auditKey(event.id), ...event }) as Dict,
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    });
  }
  for (const guard of mutation.guards || []) transaction.push(guardTransactionItem(guard));
  const issuePin = mutation.dependency?.newsletterIssuePin;
  if (issuePin) transaction.push({
    ConditionCheck: {
      TableName: TABLE_NEWSLETTER_SLOTS,
      Key: issueKey(issuePin.id),
      ConditionExpression: '#version = :expectedVersion',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':expectedVersion': issuePin.version },
    },
  });
  if (transaction.length > 100) {
    throw new Error(`Task/Card lifecycle mutation requires ${transaction.length} transaction items; maximum is 100`);
  }

  try {
    if (usesLocalTransactionEmulation()) {
      await withTestTransactionLock(() => (
        executeTestTransaction(client, mutation, cardsBefore, cardsAfter, auditEvents)
      ));
    } else {
      await client.send(new TransactWriteCommand({ TransactItems: transaction }));
    }
  } catch (error) {
    if (error instanceof CardNotFoundError || error instanceof TaskCardTransactionConflictError) throw error;
    if ((error as { name?: string })?.name !== 'TransactionCanceledException') throw error;

    const task = mutation.kind === 'delete' ? mutation.beforeTask : mutation.afterTask;
    const currentTask = await rawItem(client, TABLE_TASKS, taskKey(task.id));
    if (mutation.kind === 'create') {
      if (currentTask) {
        throw new TaskCardTransactionConflictError('task', task.id, [...deltas.keys()]);
      }
    } else if (!currentTask || currentTask.version !== mutation.expectedVersion) {
      throw new TaskCardTransactionConflictError(
        'task', task.id, [...deltas.keys()], mutation.expectedVersion,
      );
    }
    for (const [cardId, before] of cardsBefore) {
      const current = await getCardConsistent(client, cardId);
      if (!current) throw new CardNotFoundError(cardId);
      if (current.version !== before.version) {
        throw new TaskCardTransactionConflictError('card', task.id, [...deltas.keys()]);
      }
    }
    throw new CardLifecycleConflictError(task.id, conflictCardIds(deltas.keys(), task));
  }

  return {
    task: mutation.kind === 'delete' ? null : mutation.afterTask,
    cards: [...cardsAfter.values()],
    auditEvents,
  };
}

export {
  REMOVABLE_TASK_FIELDS,
  CardLifecycleConflictError,
  ShelvedCardTaskError,
  TaskCardTransactionConflictError,
  executeTaskCardTransaction,
  isOpenStatus,
  applyCardAggregateDelta,
};
export type { CardAggregateTrigger, CardLifecycleAuditEvent, TaskCardMutation };
