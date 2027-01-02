import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import type { ProjectedTask } from '../identity/projections';
import type { Task, TaskStatus } from '../types';
import { getCardConsistent } from './cards';
import { TABLE_BOOKKEEPING, TABLE_SPONSOR_CRM } from './tableNames';
import { batchGetTasksConsistent, getTaskConsistent, listTasksByCardConsistent } from './tasks';
import { listNewsletterIssuesByCardId } from './newsletterIssues';
import { assessSponsorReport, reportSlotForTask } from '../newsletter/reportReadiness';
import { sponsorDealOf } from '../sponsorCrm/adoptedDealTasks';

/**
 * Task dependencies: `Task.dependsOn` lists prerequisite Task ids on the same
 * Card. A prerequisite is resolved, and satisfies its dependents, when it is
 * `done` or `skipped`.
 *
 * Every rule is evaluated here, below the routes, so each way of changing a
 * Task (PUT, the resolve-done action, create-as-done, Template sync) meets the
 * same checks. The checks also yield `TaskGuard`s, which the Task write turns
 * into DynamoDB ConditionChecks inside its own transaction: a prerequisite
 * reopened, or an edge added, between the read and the write cancels the write
 * instead of leaving a completed Task behind an open prerequisite or a cycle.
 */

/** Condition on another Task that must still hold when the write commits. */
interface TaskGuard {
  taskId: string;
  /** The Task must have exactly this version. */
  version?: number;
  /** The Task must be resolved (`done` or `skipped`). */
  resolved?: true;
}

/** A resolved prerequisite (done or skipped) no longer holds its dependents back. */
function isResolvedStatus(status: TaskStatus | 'missing'): boolean {
  return status === 'done' || status === 'skipped';
}

/**
 * What a Task write must carry besides its own change.
 *
 * Every mutation that can alter a Card's dependency graph or the statuses the
 * rules read (membership, open/resolved transitions, edge edits) writes the Card,
 * so the Card version is the graph's revision. The checks below read the Card
 * *first* and the graph after it from the base table with consistent reads;
 * the write then commits only if the Card is still at the pinned version, so
 * nothing the checks depended on can have changed in between, including a
 * dependent inserted after an earlier read.
 */
interface TaskDependencyPlan {
  guards: TaskGuard[];
  /** Card versions read before the graph; the write requires them unchanged. */
  cardPins: Record<string, number>;
  /** Card to bump for an edge edit that changes no open/resolved count. */
  touchCardId: string | null;
  newsletterIssuePin?: { id: string; version: number };
}

type TaskDependencyErrorCode =
  | 'self-dependency'
  | 'missing-dependency'
  | 'cross-card-dependency'
  | 'cyclic-dependency'
  | 'duplicate-dependency'
  | 'invalid-dependency'
  | 'dependencies-require-card'
  | 'dependencies-locked'
  | 'prerequisites-incomplete'
  | 'sponsor-report-incomplete'
  | 'prerequisite-of-completed-task'
  | 'has-dependents';

interface TaskReference {
  id: string;
  description: string;
  status: TaskStatus | 'missing';
}

class TaskDependencyError extends Error {
  readonly code: TaskDependencyErrorCode;
  /** Structural problems are the caller's input (400); state conflicts are 409. */
  readonly statusCode: 400 | 409;
  readonly tasks: TaskReference[];

  constructor(
    code: TaskDependencyErrorCode,
    message: string,
    statusCode: 400 | 409,
    tasks: TaskReference[] = [],
  ) {
    super(message);
    this.name = 'TaskDependencyError';
    this.code = code;
    this.statusCode = statusCode;
    this.tasks = tasks;
  }
}

function reference(task: Pick<Task, 'id' | 'description' | 'status'>): TaskReference {
  return { id: task.id, description: task.description, status: task.status };
}

function names(tasks: TaskReference[]): string {
  return tasks.map((task) => `"${task.description}"`).join(', ');
}

function cardIdOf(task: Task | null): string | null {
  return task && typeof task.cardId === 'string' && task.cardId.length > 0 ? task.cardId : null;
}

/**
 * Resolve a `sponsor-deal` payment/receipt step prerequisite (`sourceId`) from
 * the deal's committed `SPONSOR_FINANCE_LINK` and `BOOKKEEPING` rows.
 */
async function resolveDealPaymentStepPrerequisite(
  client: DynamoDBDocumentClient,
  dealId: string,
  sourceId: string,
): Promise<TaskReference | null> {
  const linkKey = `SPONSOR_FINANCE_LINK#${dealId}#transaction#${sourceId}`;
  const linkResult = await client.send(new GetCommand({
    TableName: TABLE_SPONSOR_CRM,
    Key: { PK: linkKey, SK: linkKey },
    ConsistentRead: true,
  }));
  if (!linkResult.Item) return null;
  const sourceKey = `BOOKKEEPING#${sourceId}`;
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

/**
 * Validate the shape of a supplied `dependsOn` value. An empty list means no
 * dependencies and is returned as `null`, the removal marker for the field.
 */
function normalizeDependsOn(value: unknown): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) {
    throw new TaskDependencyError('invalid-dependency', 'dependsOn must be an array of Task ids', 400);
  }
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new TaskDependencyError('invalid-dependency', 'dependsOn must contain non-empty Task ids', 400);
    }
    const id = entry.trim();
    if (ids.includes(id)) {
      throw new TaskDependencyError('duplicate-dependency', `dependsOn lists Task ${id} more than once`, 400);
    }
    ids.push(id);
  }
  return ids.length > 0 ? ids : null;
}

function sameIds(left: string[] | undefined, right: string[] | undefined): boolean {
  const a = left || [];
  const b = right || [];
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * Walk the prerequisite closure of `starts` with strongly-consistent reads,
 * collecting every Task visited. Stops early with `true` when `target` is reached.
 */
async function walkPrerequisites(
  client: DynamoDBDocumentClient,
  starts: string[],
  target: string,
  seed: Map<string, Task | null>,
): Promise<{ reachesTarget: boolean; visited: Map<string, Task | null> }> {
  const visited = new Map<string, Task | null>();
  let frontier = [...new Set(starts)];
  while (frontier.length > 0) {
    const pending = frontier.filter((id) => !visited.has(id));
    const loaded = await Promise.all(pending.map(async (id) => (
      [id, seed.has(id) ? seed.get(id)! : await getTaskConsistent(client, id)] as const
    )));
    frontier = [];
    for (const [id, task] of loaded) {
      visited.set(id, task);
      if (id === target) return { reachesTarget: true, visited };
      for (const next of task?.dependsOn || []) frontier.push(next);
    }
  }
  return { reachesTarget: false, visited };
}

/**
 * Check one Task mutation against the dependency rules and return the guards
 * its write must carry. `before` is null for a create, `after` is null for a
 * delete.
 */
async function planTaskDependencyChecks(
  client: DynamoDBDocumentClient,
  before: Task | null,
  after: Task | null,
): Promise<TaskDependencyPlan> {
  const guards: TaskGuard[] = [];
  const cardId = cardIdOf(after);
  const dependsOn = after?.dependsOn || [];
  const edgesChanged = after !== null && !sameIds(before?.dependsOn, dependsOn);
  const enteringDone = after !== null && after.status === 'done' && before?.status !== 'done';
  const reopening = before !== null && isResolvedStatus(before.status)
    && after !== null && !isResolvedStatus(after.status);
  const deleting = before !== null && after === null;
  const movingCard = before !== null && after !== null && cardIdOf(before) !== cardIdOf(after);
  const priorCardId = cardIdOf(before);
  const dealSubjectId = !cardId && after?.subject?.type === 'sponsor-deal' ? after.subject.id : null;

  if (before?.adoptedSponsorDealId && (movingCard || deleting)) {
    throw new TaskDependencyError('dependencies-locked', 'An adopted Task must stay on its sponsor-post Card', 409);
  }
  if (edgesChanged && before?.adoptedPublicationGateTaskId && !dependsOn.includes(before.adoptedPublicationGateTaskId)) {
    throw new TaskDependencyError('dependencies-locked', 'The adopted publication prerequisite must stay in place', 409);
  }
  if (after && dependsOn.length > 0) {
    if (!cardId && !dealSubjectId) {
      throw new TaskDependencyError(
        'dependencies-require-card',
        'Only a Task on a Card can depend on other Tasks',
        400,
      );
    }
    if (dependsOn.includes(after.id)) {
      throw new TaskDependencyError('self-dependency', 'A Task cannot depend on itself', 400);
    }
    if (new Set(dependsOn).size !== dependsOn.length) {
      throw new TaskDependencyError('duplicate-dependency', 'dependsOn lists a Task more than once', 400);
    }
  }

  if (edgesChanged && before?.status === 'done') {
    throw new TaskDependencyError(
      'dependencies-locked',
      'A completed Task keeps its prerequisites; reopen it before changing them',
      409,
    );
  }

  // Pin the graph revision before reading any of the graph.
  const cardPins: Record<string, number> = {};
  const reportSlot = enteringDone ? reportSlotForTask(after?.templateTaskRef) : undefined;
  const graphRelevant = reportSlot !== undefined || edgesChanged || (enteringDone && dependsOn.length > 0)
    || reopening || deleting || movingCard;
  if (graphRelevant) {
    for (const id of new Set([cardId, priorCardId])) {
      if (!id) continue;
      const card = await getCardConsistent(client, id);
      if (card) cardPins[id] = card.version;
    }
  }

  // Edges are read strongly consistent: a prerequisite that is not there, or
  // lives on another Card, is rejected rather than trusted.
  const seed = new Map<string, Task | null>();
  if (after && cardId && dependsOn.length > 0 && (edgesChanged || enteringDone)) {
    const direct = await Promise.all(dependsOn.map((id) => getTaskConsistent(client, id)));
    const receipts = await Promise.all(dependsOn.map((id, index) => (
      !direct[index] && after.adoptedSponsorDealId
        ? resolveDealPaymentStepPrerequisite(client, after.adoptedSponsorDealId, id)
        : null
    )));
    const missing = dependsOn.filter((_, index) => direct[index] === null && !receipts[index]);
    const present = direct.filter((task): task is Task => task !== null);
    dependsOn.forEach((id, index) => seed.set(id, direct[index]));

    if (edgesChanged) {
      if (missing.length > 0) {
        throw new TaskDependencyError(
          'missing-dependency',
          `Prerequisite Task not found: ${missing.join(', ')}`,
          400,
        );
      }
      const foreign = present.filter((task) => cardIdOf(task) !== cardId);
      if (foreign.length > 0) {
        throw new TaskDependencyError(
          'cross-card-dependency',
          `Prerequisites must be on the same Card: ${names(foreign.map(reference))}`,
          400,
          foreign.map(reference),
        );
      }
      // A cycle exists exactly when the Task is reachable from its own
      // prerequisites. Every Task read is version-guarded, so a concurrent
      // edge edit anywhere in the closure cancels this write.
      const walk = await walkPrerequisites(client, present.map(({ id }) => id), after.id, seed);
      if (walk.reachesTarget) {
        throw new TaskDependencyError(
          'cyclic-dependency',
          'These prerequisites would make the Task depend on itself through a cycle',
          400,
        );
      }
      for (const [id, task] of walk.visited) {
        if (task) guards.push({ taskId: id, version: task.version });
        else guards.push({ taskId: id });
      }
    }

    if (enteringDone) {
      // Completion needs every prerequisite resolved (done or skipped). A
      // prerequisite deleted behind the edge's back blocks until the edge is
      // removed.
      const unmet = [
        ...missing.map((id): TaskReference => ({ id, description: id, status: 'missing' })),
        ...present.filter((task) => task.id === after.adoptedPublicationGateTaskId
          ? task.status !== 'done' : !isResolvedStatus(task.status)).map(reference),
      ];
      if (unmet.length > 0) {
        throw new TaskDependencyError(
          'prerequisites-incomplete',
          `Cannot mark task as done: complete or skip ${names(unmet)} first`,
          409,
          unmet,
        );
      }
      for (const task of present) guards.push({
        taskId: task.id, resolved: true,
        ...(task.id === after.adoptedPublicationGateTaskId ? { version: task.version } : {}),
      });
    }
  }

  if (after && dealSubjectId && dependsOn.length > 0 && (edgesChanged || enteringDone)) {
    const directTasks = await Promise.all(dependsOn.map((id) => getTaskConsistent(client, id)));
    const paymentRefs = await Promise.all(dependsOn.map((id, index) => (
      directTasks[index] ? Promise.resolve(null) : resolveDealPaymentStepPrerequisite(client, dealSubjectId, id)
    )));

    if (edgesChanged) {
      const missing = dependsOn.filter((_, index) => !directTasks[index] && !paymentRefs[index]);
      if (missing.length > 0) {
        throw new TaskDependencyError(
          'missing-dependency',
          `Prerequisite Task or payment receipt not found on this deal: ${missing.join(', ')}`,
          400,
        );
      }
      const foreign = directTasks.filter(
        (task): task is Task => task !== null && (task.subject?.type !== 'sponsor-deal' || task.subject.id !== dealSubjectId),
      );
      if (foreign.length > 0) {
        throw new TaskDependencyError(
          'dependencies-require-card',
          `Only a Task on a Card can depend on other Tasks: ${names(foreign.map(reference))}`,
          400,
          foreign.map(reference),
        );
      }
      const taskDepIds = dependsOn.filter((_, index) => directTasks[index] !== null);
      if (taskDepIds.length > 0) {
        dependsOn.forEach((id, index) => {
          if (directTasks[index]) seed.set(id, directTasks[index]);
        });
        const walk = await walkPrerequisites(client, taskDepIds, after.id, seed);
        if (walk.reachesTarget) {
          throw new TaskDependencyError(
            'cyclic-dependency',
            'These prerequisites would make the Task depend on itself through a cycle',
            400,
          );
        }
        for (const [id, task] of walk.visited) {
          if (task) guards.push({ taskId: id, version: task.version });
        }
      }
    }

    if (enteringDone) {
      const unmet: TaskReference[] = [];
      dependsOn.forEach((id, index) => {
        const task = directTasks[index];
        const payment = paymentRefs[index];
        if (task) {
          if (!isResolvedStatus(task.status)) unmet.push(reference(task));
          else guards.push({ taskId: id, resolved: true });
        } else if (!payment || !isResolvedStatus(payment.status)) {
          unmet.push({ id, description: id, status: 'missing' });
        }
      });
      if (unmet.length > 0) {
        throw new TaskDependencyError(
          'prerequisites-incomplete',
          `Cannot mark task as done: complete or skip ${names(unmet)} first`,
          409,
          unmet,
        );
      }
    }
  }

  // A prerequisite leaves its dependents behind when it is reopened, deleted,
  // or moved to another Card.
  if (priorCardId && (reopening || deleting || movingCard)) {
    const siblings = await listTasksByCardConsistent(client, priorCardId);
    const dependents = siblings.filter((task) => task.id !== before!.id && task.dependsOn?.includes(before!.id));
    const completed = dependents.filter((task) => task.status === 'done');
    if (completed.length > 0 && (reopening || deleting)) {
      throw new TaskDependencyError(
        'prerequisite-of-completed-task',
        `${reopening ? 'Cannot reopen' : 'Cannot delete'} "${before!.description}": `
          + `completed ${names(completed.map(reference))} depends on it`,
        409,
        completed.map(reference),
      );
    }
    if (dependents.length > 0 && deleting) {
      throw new TaskDependencyError(
        'has-dependents',
        `Cannot delete "${before!.description}": ${names(dependents.map(reference))} depends on it. `
          + 'Remove the dependency first',
        409,
        dependents.map(reference),
      );
    }
    if (dependents.length > 0 && movingCard) {
      throw new TaskDependencyError(
        'dependencies-locked',
        `Cannot move "${before!.description}" to another Card while ${names(dependents.map(reference))} depends on it`,
        409,
        dependents.map(reference),
      );
    }
    for (const dependent of dependents) guards.push({ taskId: dependent.id, version: dependent.version });
  }
  if (movingCard && (before!.dependsOn?.length || 0) > 0) {
    throw new TaskDependencyError(
      'dependencies-locked',
      'Remove the Task\'s prerequisites before moving it to another Card',
      409,
    );
  }

  let newsletterIssuePin: TaskDependencyPlan['newsletterIssuePin'];
  if (after && reportSlot) {
    const issues = cardId ? await listNewsletterIssuesByCardId(client, cardId, true) : [];
    const issue = issues.length === 1 ? issues[0] : undefined;
    if (!issue?.slots[reportSlot]?.sponsor || issue.status === 'cancelled') {
      throw new TaskDependencyError('sponsor-report-incomplete',
        `Cannot complete sponsor report Task ${after.id}: no active newsletter booking for its ${reportSlot} slot`, 409);
    }
    const readiness = assessSponsorReport(issue, reportSlot, after, await listTasksByCardConsistent(client, cardId!));
    if (readiness.error) throw new TaskDependencyError('sponsor-report-incomplete', readiness.error, 409);
    newsletterIssuePin = { id: issue.id, version: issue.version };
    for (const task of readiness.collectTasks) guards.push({ taskId: task.id, version: task.version });
  }
  return { guards: mergeGuards(guards), cardPins, touchCardId: edgesChanged ? cardId : null, newsletterIssuePin };
}

/** A transaction may touch an item once, so conditions on one Task are combined. */
function mergeGuards(guards: TaskGuard[]): TaskGuard[] {
  const merged = new Map<string, TaskGuard>();
  for (const guard of guards) {
    merged.set(guard.taskId, { ...merged.get(guard.taskId), ...guard });
  }
  return [...merged.values()];
}

/**
 * Attach each Task's resolved prerequisites and whether it is blocked.
 * Prerequisites are looked up once per distinct id, so a list response pays
 * only for the Tasks that actually have edges.
 */
async function attachPrerequisites<T extends Task>(
  client: DynamoDBDocumentClient,
  tasks: T[],
): Promise<Array<T & Pick<ProjectedTask, 'prerequisites' | 'blocked'>>> {
  const known = new Map(tasks.map((task) => [task.id, task as Task | null]));
  const wanted = [...new Set(tasks.flatMap((task) => task.dependsOn || []))].filter((id) => !known.has(id));
  if (wanted.length === 1) {
    known.set(wanted[0], await getTaskConsistent(client, wanted[0]));
  } else {
    for (const task of await batchGetTasksConsistent(client, wanted)) known.set(task.id, task);
  }

  const dealPaymentRefs = new Map<string, TaskReference | null>();
  const wantedDealPayments: Array<{ key: string; dealId: string; sourceId: string }> = [];
  for (const task of tasks) {
    const dealId = sponsorDealOf(task);
    if (!dealId || !task.dependsOn?.length) continue;
    for (const id of task.dependsOn) {
      if (known.get(id)) continue;
      const key = `${dealId}#${id}`;
      if (!dealPaymentRefs.has(key)) {
        dealPaymentRefs.set(key, null);
        wantedDealPayments.push({ key, dealId, sourceId: id });
      }
    }
  }
  if (wantedDealPayments.length > 0) {
    const resolved = await Promise.all(
      wantedDealPayments.map(async ({ key, dealId, sourceId }) => (
        [key, await resolveDealPaymentStepPrerequisite(client, dealId, sourceId)] as const
      )),
    );
    for (const [key, ref] of resolved) dealPaymentRefs.set(key, ref);
  }

  return tasks.map((task) => {
    if (!task.dependsOn?.length) return task;
    const dealId = sponsorDealOf(task);
    const prerequisites = task.dependsOn.map((id): TaskReference => {
      const found = known.get(id);
      if (found) return reference(found);
      if (dealId) {
        const paymentRef = dealPaymentRefs.get(`${dealId}#${id}`);
        if (paymentRef) return paymentRef;
      }
      return { id, description: id, status: 'missing' };
    });
    return {
      ...task,
      prerequisites,
      blocked: (task.status === 'todo' || task.status === 'waiting')
        && prerequisites.some((entry) => entry.id === task.adoptedPublicationGateTaskId
          ? entry.status !== 'done' : !isResolvedStatus(entry.status)),
    };
  });
}

export {
  TaskDependencyError,
  attachPrerequisites,
  isResolvedStatus,
  normalizeDependsOn,
  planTaskDependencyChecks,
};
export type { TaskDependencyErrorCode, TaskDependencyPlan, TaskGuard, TaskReference };
