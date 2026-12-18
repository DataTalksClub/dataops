import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { resolveInteractiveActor, workAdminForbidden } from '../identity/actor';
import { TeamDirectory } from '../identity/directory';
import { projectTask, projectTasks } from '../identity/projections';
import { attachPrerequisites, normalizeDependsOn } from '../db/taskDependencies';
import { attachSubjects, parseTaskSubject } from '../db/taskSubjects';
import {
  matchesOwnerFilter,
  ownerFilterUserId,
  resolveOwnerFilter,
} from '../identity/ownerFilter';
import {
  createTask,
  getTask,
  getTaskConsistent,
  updateTask,
  deleteTask,
  listTasksByDate,
  listTasksByDateRange,
  listTasksByCard,
  listTasksByCardConsistent,
  listTasksByStatus,
  listTasksAboutSubjects,
  listTasksByOwner,
  listTasksUpdatedSince,
  listTaskSearchRowsCached,
  TaskVersionConflictError,
} from '../db/tasks';
import type { TaskPatch } from '../db/tasks';
import {
  CollectionCursorError,
  decodeCollectionCursor,
  encodeCollectionCursor,
  parseCollectionLimit,
  type CursorBinding,
} from '../db/collectionPagination';
import { getCard, getCardConsistent } from '../db/cards';
import { listFilesByTask } from '../db/files';
import { getTemplate } from '../db/templates';
import { liveBackReferences, setTaskLinkedCard, TaskCardLinkConflictError } from '../db/taskCardLinks';
import { parseRepeatInstanceRef } from '../templates/repeatedTasks';
import { attachLinkedCards } from '../cards/taskCardLinkView';
import { matchesRequiresFilter, parseResourceList } from '../resources/vocabulary';
import type { RequiresFilter } from '../resources/vocabulary';
import { matchesBrowserRequirementFilter, parseBrowserRequirementFilter } from '../browserRequirement';
import type { BrowserRequirementFilter } from '../browserRequirement';
import type { LambdaEvent, LambdaResponse, Task, TaskHistoryEvent, TaskSubject } from '../types';
import { mergeMaterials } from '../taskMaterials';
import {
  confirmRefForSlot,
  scheduleTaskSlot,
  SPONSOR_TYPEFULLY_SET,
} from '../newsletter/sponsorSocialSchedule';
import {
  loadTaskChecklistDefinition,
  makeInlineChecklistItems,
  taskChecklistItems,
  TaskChecklistSourceError,
} from '../taskChecklist';
import { resolveTaskDate, resolveTaskDateTime, addDays, isValidTimezone, berlinToday } from '../relativeDates';
import { UNDATED_TASK_DATE, undatedTaskRefusal } from '../taskDates';
import { defaultPaymentNextFollowUp, isPaymentFollowUpTask, noteWithEvidence, paymentDeferral, paymentEvidence } from '../paymentTaskGuard';
import {
  ALLOWED_UPDATE_FIELDS,
  INVALID_STATUS_ERROR,
  SKIPPED_STATUS_ERROR,
  SKIPPED_TASK_ERROR,
  SKIPPED_TASK_LIFECYCLE_ERROR,
  SKIPPED_TASK_LOCKED_FIELDS,
  WAITING_COMPLETION_ERROR,
  WAITING_FIELDS_ERROR,
  WAITING_TODO_ERROR,
  applyLeadingTagToTaskData,
  applyTitleLinksToTaskData,
  expectedVersionError,
  isNonEmptyString,
  isTaskStatus,
  makeTaskHistoryEvent,
  resolveCardLinkForTask,
  skipClosureSuppresses,
  taskHasAllowedSkipClosure,
  trimmedString,
  validateActionChannel,
  validateActionNote,
  validateCalendarInviteRequirement,
  closeQnaOnDone,
  validateLinkedCardRequirement,
  validateDateOrTimestampValue,
  validateDoneProof,
  validateDoneProofOnCreate,
  validateProofRequirement,
  validateRequiredCardLinks,
  validateSkipReason,
  validateTaskDocContext,
  validateTaskRefs,
  validateTaskTags,
} from './taskValidation';
import { jsonResponse, JSON_HEADERS, parseJsonEvent as parseBody } from '../http';
import { recordSowOnDeal } from '../sponsorCrm/sowDocument';
import { sponsorDealOf } from '../sponsorCrm/adoptedDealTasks';
import { sowTaskId } from '../sponsorCrm/dealSowGate';

/**
 * Task routes: create, list, read, update, delete, and the atomic follow-up
 * actions under `/api/tasks`.
 *
 * Extracted verbatim from `src/router.ts`, which remains the request
 * composition entry and keeps mapping the task concurrency errors these
 * handlers throw.
 */

const SUBJECT_WITH_CARD_ERROR = 'A Task belongs to a Card or has a subject, not both';

/**
 * Hard byte budget for one serialized tasks-list page. Lambda rejects
 * responses above 6,291,556 bytes with HTTP 413, so a page is shrunk to the
 * largest row prefix that fits well below that ceiling; the cursor continues
 * after the last emitted row, so pagination still returns every item.
 */
export const MAX_TASKS_LIST_BYTES = 4 * 1024 * 1024;
/** Headroom in the budget for the response envelope: cursor token and owner reference. */
export const RESPONSE_ENVELOPE_RESERVE_BYTES = 16 * 1024;
/**
 * Continuation pages of one listing reuse the matching Tasks its first page
 * read, instead of re-reading the whole source table for every page (the
 * workspace follows up to 20 cursors, and an offset cursor used to re-run
 * the full Query or Scan each time). The first page always reads fresh, so
 * read-after-write holds where callers look; later pages read a snapshot at
 * most LIST_SNAPSHOT_TTL_MS old, which also keeps offsets stable while the
 * client pages. A snapshot lives in this Lambda container only: a cursor
 * that lands on another container, or after expiry, re-reads the source as
 * before.
 */
const LIST_SNAPSHOT_TTL_MS = 60_000;
const LIST_SNAPSHOT_MAX = 8;

interface ListSnapshot {
  binding: string;
  expiresAt: number;
  tasks: Task[];
  prereqsAttached: boolean;
}

const listSnapshots = new Map<string, ListSnapshot>();

function takeListSnapshot(id: string | undefined, binding: string): ListSnapshot | null {
  const now = Date.now();
  for (const [key, snapshot] of listSnapshots) {
    if (snapshot.expiresAt <= now) listSnapshots.delete(key);
  }
  if (!id) return null;
  const snapshot = listSnapshots.get(id);
  return snapshot && snapshot.binding === binding ? snapshot : null;
}

function storeListSnapshot(snapshot: Omit<ListSnapshot, 'expiresAt'>): string {
  while (listSnapshots.size >= LIST_SNAPSHOT_MAX) {
    listSnapshots.delete(listSnapshots.keys().next().value as string);
  }
  const id = crypto.randomUUID();
  listSnapshots.set(id, { ...snapshot, expiresAt: Date.now() + LIST_SNAPSHOT_TTL_MS });
  return id;
}

const SEARCH_DEFAULT_LIMIT = 50;
const SEARCH_MAX_LIMIT = 200;

/**
 * List rows are summaries: append-only transition history stays complete
 * behind GET /api/tasks/:id, and a list row keeps only its most recent
 * events so one aged Task cannot bloat a whole page.
 */
export const LIST_ROW_HISTORY_CAP = 100;

/** Project a Task to its list-row summary: detail-only fields dropped, history capped. */
function taskListRow(task: Record<string, unknown>): Record<string, unknown> {
  const { templateDefinitionSnapshot: _snapshot, historyActors: _actors, ...row } = task;
  if (Array.isArray(row.taskHistory) && row.taskHistory.length > LIST_ROW_HISTORY_CAP) {
    row.taskHistory = row.taskHistory.slice(-LIST_ROW_HISTORY_CAP);
  }
  return row;
}
const RELATIVE_DATE_ERROR =
  'must be a date like 2026-01-31, +7d, tomorrow, or a weekday like mon (Europe/Berlin)';

/**
 * Accept an absolute date or a relative word (`+7d`, `tomorrow`, `mon`)
 * resolved against the Europe/Berlin today. Timestamps stay untouched for
 * the follow-up fields that accept them; anything else is rejected.
 */
function resolveDateInput(value: unknown, fieldName: string): { date: string } | { error: string } {
  if (typeof value !== 'string') return { error: `${fieldName} ${RELATIVE_DATE_ERROR}` };
  const resolved = resolveTaskDate(value);
  if (resolved) return { date: resolved };
  if (!Number.isNaN(Date.parse(value.trim()))) return { date: value.trim() };
  return { error: `${fieldName} ${RELATIVE_DATE_ERROR}` };
}

/** Resolve a write-time timezone name, defaulting to Europe/Berlin. */
function resolveTimezoneInput(value: unknown): { timezone: string } | { error: string } {
  if (value === undefined) return { timezone: 'Europe/Berlin' };
  if (typeof value !== 'string' || !isValidTimezone(value.trim())) {
    return { error: 'timezone must be an IANA timezone like Europe/Berlin' };
  }
  return { timezone: value.trim() };
}

/**
 * Accept a "not before" moment: an ISO instant with an offset, a civil
 * `YYYY-MM-DD HH:mm` in `tz`, a plain date, or a relative word.
 */
function resolveDateTimeInput(value: unknown, fieldName: string, tz: string): { date: string } | { error: string } {
  if (typeof value !== 'string') {
    return { error: `${fieldName} must be an ISO instant, "YYYY-MM-DD HH:mm", a date, or a relative word like +7d` };
  }
  const resolved = resolveTaskDateTime(value, tz);
  if (resolved) return { date: resolved };
  return { error: `${fieldName} must be an ISO instant, "YYYY-MM-DD HH:mm" with --tz ${tz}, a date, or a relative word like +7d` };
}

interface RescheduleDeltas {
  dateDeltaDays: number;
  momentDeltaMs: number | null;
}

/**
 * Shift every open Task that depends on `root` (transitively, same Card) by
 * the same offset the root just moved: dates by whole days, set moments by
 * milliseconds. Done and skipped Tasks keep their history. Returns the ids
 * that moved; a dependent that changed concurrently is left for a retry.
 */
async function rescheduleDependents(
  client: DynamoDBDocumentClient,
  root: Task,
  deltas: RescheduleDeltas,
  actorId: string | undefined,
): Promise<string[]> {
  if (!root.cardId || (deltas.dateDeltaDays === 0 && deltas.momentDeltaMs === null)) return [];
  const moved: string[] = [];
  const seen = new Set([root.id]);
  const queue = [root.id];
  const now = new Date().toISOString();
  let guard = 0;
  while (queue.length > 0 && guard++ < 100) {
    const parentId = queue.shift() as string;
    const siblings = await listTasksByCardConsistent(client, root.cardId);
    for (const dependent of siblings) {
      if (seen.has(dependent.id)) continue;
      if (!(dependent.dependsOn || []).includes(parentId)) continue;
      // Traverse through resolved Tasks without rewriting their history;
      // only open work shifts.
      seen.add(dependent.id);
      queue.push(dependent.id);
      if (dependent.status !== 'todo' && dependent.status !== 'waiting') continue;
      const patch: Record<string, unknown> = {};
      if (deltas.dateDeltaDays !== 0) patch.date = addDays(dependent.date, deltas.dateDeltaDays);
      if (deltas.momentDeltaMs !== null && typeof dependent.notBeforeAt === 'string') {
        patch.notBeforeAt = new Date(Date.parse(dependent.notBeforeAt) + deltas.momentDeltaMs).toISOString();
      }
      if (Object.keys(patch).length === 0) continue;
      const historyEvent = makeTaskHistoryEvent('scheduled', dependent, {
        actorId,
        note: `Parent ${parentId} moved; shifted by the same offset`,
        createdAt: now,
      });
      try {
        await updateTask(client, dependent.id, {
          currentTask: dependent,
          expectedVersion: dependent.version,
          patch,
          historyEvents: [historyEvent],
          actorId,
          triggerKind: 'task-rescheduled',
        });
      } catch (error) {
        if (!(error instanceof TaskVersionConflictError)) throw error;
        continue;
      }
      moved.push(dependent.id);
    }
  }
  return moved;
}

/** Project a Task with its resolved prerequisites and blocked state. */
async function projectWithPrerequisites(client: DynamoDBDocumentClient, task: Task) {
  const [withPrerequisites] = await attachLinkedCards(
    client, await attachSubjects(client, await attachPrerequisites(client, [task])),
  );
  return projectTask(new TeamDirectory(client), withPrerequisites);
}

function extractTaskId(reqPath: string): string | null {
  const prefix = '/api/tasks/';
  if (reqPath.startsWith(prefix) && reqPath.length > prefix.length) {
    return reqPath.slice(prefix.length);
  }
  return null;
}

function extractTaskAction(reqPath: string): { taskId: string; action: string } | null {
  const match = reqPath.match(/^\/api\/tasks\/([^/]+)\/actions\/([^/]+)$/);
  if (!match) return null;
  return { taskId: decodeURIComponent(match[1]), action: match[2] };
}

function checklistCompletionError(
  task: Pick<Task, 'checklistItems'>,
  force: boolean,
  reason: string | undefined,
): string | null {
  const items = task.checklistItems || [];
  const checked = items.filter((item) => item.checked).length;
  if (force && !reason) return '--force requires a non-empty --reason';
  if (!force && reason) return '--reason requires --force';
  if (items.length === 0) return null;
  if (checked < items.length && !force) {
    return `Cannot mark Task as done: ${checked}/${items.length} checklist items are complete. Check the remaining items or use --force --reason to override.`;
  }
  return null;
}

function checklistOverrideNote(openCount: number, reason?: string): string | undefined {
  return openCount > 0 && reason ? `Forced completion with ${openCount} checklist items open: ${reason}` : undefined;
}

/**
 * The materials-approval Task that blocks closing a sponsored-post schedule
 * (t3009u, t3011u): when a slot's `confirm-sponsor-copy-ready` is done, its
 * schedule-sponsorship Tasks stay open until a Typefully draft on set 182343
 * is scheduled. Returns the confirm ref, or null when closing is allowed.
 */
async function approvedSponsorMaterialsRef(
  client: DynamoDBDocumentClient,
  task: Pick<Task, 'cardId' | 'templateTaskRef'>,
): Promise<string | null> {
  const slot = scheduleTaskSlot(task.templateTaskRef);
  if (!slot || !task.cardId) return null;
  const confirmRef = confirmRefForSlot(slot);
  const siblings = await listTasksByCardConsistent(client, task.cardId);
  const confirm = siblings.find((sibling) => sibling.templateTaskRef === confirmRef);
  return confirm?.status === 'done' ? confirmRef : null;
}

function sponsorPostCloseRefusal(refId: string | undefined, confirmRef: string): string {
  return `Cannot close ${refId || 'this task'}: sponsor materials are approved (${confirmRef} is done). `
    + `Schedule the sponsored posts in Typefully (set ${SPONSOR_TYPEFULLY_SET}) and complete this task with the post links instead.`;
}

export async function handleTaskRoutes(
  reqPath: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  // POST /api/tasks — Create a task
  if (method === 'POST' && reqPath === '/api/tasks') {
    const createActor = await resolveInteractiveActor(client, event, 'work-write');
    if (!createActor.ok) return createActor.response;
    const actor = createActor.actor;
    const body = parseBody(event);
    if (!body) {
      return jsonResponse(400, { error: 'Request body is required' });
    }
    if (!body.description) {
      return jsonResponse(400, { error: 'Missing required field: description' });
    }
    // `date: null` asks for an undated planned step; anything else but a date
    // is still missing.
    if (!body.date && body.date !== null) {
      return jsonResponse(400, { error: 'Missing required field: date' });
    }

    const taskData: Record<string, unknown> = {};
    let checklistDefinition: Awaited<ReturnType<typeof loadTaskChecklistDefinition>> | null = null;
    let inlineChecklistItems: ReturnType<typeof makeInlineChecklistItems> = [];
    try {
      if (body.checklistDocId !== undefined) {
        if (typeof body.checklistDocId !== 'string' || !body.checklistDocId.trim()) {
          return jsonResponse(400, { error: 'checklistDocId must be a non-empty KB checklist id' });
        }
        checklistDefinition = await loadTaskChecklistDefinition(body.checklistDocId);
      }
      inlineChecklistItems = makeInlineChecklistItems(body.inlineChecklistItems);
    } catch (error) {
      if (error instanceof TaskChecklistSourceError) return jsonResponse(error.statusCode, { error: error.message });
      throw error;
    }
    if (body.description) taskData.description = body.description;
    if (body.date !== null) {
      const resolved = resolveDateInput(body.date, 'date');
      if ('error' in resolved) return jsonResponse(400, { error: resolved.error });
      taskData.date = resolved.date;
    }
    if (body.comment !== undefined) taskData.comment = body.comment;
    if (body.cardId !== undefined) taskData.cardId = body.cardId;
    if (body.subject !== undefined) taskData.subject = body.subject;
    if (body.waitingFor !== undefined) taskData.waitingFor = body.waitingFor;
    if (body.followUpAt !== undefined) {
      const resolved = resolveDateInput(body.followUpAt, 'followUpAt');
      if ('error' in resolved) return jsonResponse(400, { error: resolved.error });
      taskData.followUpAt = resolved.date;
    }
    if (body.notBeforeAt !== undefined) {
      const timezone = resolveTimezoneInput(body.timezone);
      if ('error' in timezone) return jsonResponse(400, { error: timezone.error });
      const resolved = resolveDateTimeInput(body.notBeforeAt, 'notBeforeAt', timezone.timezone);
      if ('error' in resolved) return jsonResponse(400, { error: resolved.error });
      taskData.notBeforeAt = resolved.date;
    }
    if (body.followUpChannel !== undefined) taskData.followUpChannel = body.followUpChannel;
    if (body.proofRequirement !== undefined) taskData.proofRequirement = body.proofRequirement;
    if (body.externalStatus !== undefined) taskData.externalStatus = body.externalStatus;
    if (body.instructionsUrl !== undefined) taskData.instructionsUrl = body.instructionsUrl;
    if (body.instructionDocId !== undefined) taskData.instructionDocId = body.instructionDocId;
    if (body.instructionStepId !== undefined) taskData.instructionStepId = body.instructionStepId;
    if (body.phase !== undefined) taskData.phase = body.phase;
    if (body.requires !== undefined) taskData.requires = body.requires;
    if (body.browserRequirement !== undefined) taskData.browserRequirement = body.browserRequirement;
    if (body.dependsOn !== undefined) taskData.dependsOn = body.dependsOn;
    if (body.validation !== undefined) taskData.validation = body.validation;
    if (body.link !== undefined) taskData.link = body.link;
    if (body.materials !== undefined) taskData.materials = body.materials;
    if (body.requiredLinkName !== undefined) taskData.requiredLinkName = body.requiredLinkName;
    if (body.requiresFile !== undefined) taskData.requiresFile = body.requiresFile;
    if (body.requiresCalendarInvite !== undefined) taskData.requiresCalendarInvite = body.requiresCalendarInvite;
    if (body.assigneeId !== undefined) taskData.assigneeId = body.assigneeId;
    if (body.tags !== undefined) taskData.tags = body.tags;
    if (body.templateId !== undefined) taskData.templateId = body.templateId;
    if (body.sourceDocIds !== undefined) taskData.sourceDocIds = body.sourceDocIds;
    if (body.artifactRefs !== undefined) taskData.artifactRefs = body.artifactRefs;
    if (body.auditEventRefs !== undefined) taskData.auditEventRefs = body.auditEventRefs;
    if (checklistDefinition || inlineChecklistItems.length) {
      taskData.checklistItems = taskChecklistItems(checklistDefinition, inlineChecklistItems);
      if (checklistDefinition) taskData.checklistDocId = checklistDefinition.id;
      const extraSourceIds = [
        ...(checklistDefinition ? [checklistDefinition.id] : []),
        ...(checklistDefinition?.items.map((item) => item.instructionDocId).filter(Boolean) || []),
      ];
      if (taskData.sourceDocIds !== undefined && !Array.isArray(taskData.sourceDocIds)) {
        return jsonResponse(400, { error: 'sourceDocIds must be an array of document ids' });
      }
      taskData.sourceDocIds = [...new Set([...(taskData.sourceDocIds as string[] || []), ...extraSourceIds])];
    }
    taskData.source = (body.source as string) || 'manual';
    if (actor.id) taskData.createdBy = actor.id;

    // Assignment is administration, not execution. An operator creates work
    // for themselves; only an admin may create work assigned to a peer, and
    // only to an active member.
    if (!actor.testBypass) {
      if (taskData.assigneeId !== undefined && taskData.assigneeId !== null && !isNonEmptyString(taskData.assigneeId)) {
        return jsonResponse(400, { error: 'assigneeId must be a non-empty string' });
      }
      const requestedAssigneeId = isNonEmptyString(taskData.assigneeId) ? taskData.assigneeId.trim() : null;
      if (requestedAssigneeId && requestedAssigneeId !== actor.id) {
        if (!actor.isAdmin) {
          return workAdminForbidden('Assigning a Task to another teammate requires an admin');
        }
        const target = await new TeamDirectory(client).project(requestedAssigneeId);
        if (!target.active) {
          return jsonResponse(400, { error: 'assigneeId must reference an active team member' });
        }
      }
      taskData.assigneeId = requestedAssigneeId || actor.id;
    }
    if (body.status !== undefined) {
      if (!isTaskStatus(body.status)) {
        return jsonResponse(400, { error: INVALID_STATUS_ERROR });
      }
      if (body.status === 'skipped') {
        return jsonResponse(400, { error: SKIPPED_STATUS_ERROR });
      }
      taskData.status = body.status;
    }
    if (taskData.status === 'waiting' && (
      !isNonEmptyString(taskData.waitingFor)
      || !isNonEmptyString(taskData.followUpAt)
      || !isNonEmptyString(taskData.comment)
    )) {
      return jsonResponse(400, { error: WAITING_FIELDS_ERROR });
    }
    if (taskData.cardId !== undefined && !isNonEmptyString(taskData.cardId)) {
      return jsonResponse(400, { error: 'cardId must be a non-empty string' });
    }
    if (taskData.subject !== undefined) {
      if (taskData.cardId !== undefined) return jsonResponse(400, { error: SUBJECT_WITH_CARD_ERROR });
      const parsed = await parseTaskSubject(client, taskData.subject);
      if ('error' in parsed) return jsonResponse(parsed.statusCode, { error: parsed.error });
      taskData.subject = parsed.subject;
    }
    if (body.date === null) {
      const refusal = undatedTaskRefusal({
        cardId: isNonEmptyString(taskData.cardId) ? taskData.cardId : undefined,
        subject: taskData.subject as TaskSubject | undefined,
      });
      if (refusal) return jsonResponse(400, { error: refusal });
      taskData.date = UNDATED_TASK_DATE;
    }
    const createTitleLinks = applyTitleLinksToTaskData(taskData);
    if ('error' in createTitleLinks) {
      return jsonResponse(400, { error: createTitleLinks.error });
    }
    applyLeadingTagToTaskData(taskData);
    const tagsError = validateTaskTags(taskData.tags);
    if (tagsError) {
      return jsonResponse(400, { error: tagsError });
    }
    const docContextError = validateTaskDocContext(taskData);
    if (docContextError) {
      return jsonResponse(400, { error: docContextError });
    }
    const proofRequirementError = validateProofRequirement(taskData.proofRequirement);
    if (proofRequirementError) {
      return jsonResponse(400, { error: proofRequirementError });
    }
    const refsError = validateTaskRefs(taskData);
    if (refsError) {
      return jsonResponse(400, { error: refsError });
    }
    if (taskData.dependsOn !== undefined) {
      const dependsOn = normalizeDependsOn(taskData.dependsOn);
      if (dependsOn === null) delete taskData.dependsOn;
      else taskData.dependsOn = dependsOn;
    }
    if (taskData.templateId !== undefined) {
      if (!isNonEmptyString(taskData.templateId) || !await getTemplate(client, taskData.templateId)) {
        return jsonResponse(404, { error: 'Template not found' });
      }
    }
    if (taskData.status === 'done') {
      const checklistError = checklistCompletionError(taskData as Pick<Task, 'checklistItems'>, false, undefined);
      if (checklistError) return jsonResponse(400, { error: checklistError });
      if (
        isNonEmptyString(taskData.requiredLinkName)
        && !isNonEmptyString(taskData.link)
        && isNonEmptyString(taskData.cardId)
      ) {
        const cardLinkUrl = await resolveCardLinkForTask(client, taskData.cardId, taskData.requiredLinkName);
        if (cardLinkUrl) taskData.link = cardLinkUrl;
      }
      const cardLinkError = await validateRequiredCardLinks(client, taskData);
      if (cardLinkError) {
        return jsonResponse(400, { error: cardLinkError });
      }
      const proofError = await validateDoneProofOnCreate(client, taskData);
      if (proofError) {
        return jsonResponse(400, { error: proofError });
      }
    }
    // The notes log starts with the creation comment, so it is never lost
    // to a later overwrite.
    if (isNonEmptyString(taskData.comment)) {
      taskData.notesLog = [{
        id: crypto.randomUUID(),
        text: String(taskData.comment).trim(),
        ...(actor.id ? { authorId: actor.id } : {}),
        createdAt: new Date().toISOString(),
      }];
    }

    const task = await createTask(client, taskData);
    return jsonResponse(201, await projectWithPrerequisites(client, task));
  }

  // GET /api/tasks — List tasks with filters
  if (method === 'GET' && reqPath === '/api/tasks') {
    const listActor = await resolveInteractiveActor(client, event, 'work-read');
    if (!listActor.ok) return listActor.response;

    const params = event.queryStringParameters || {};
    const { cardId, status } = params;
    // Batched card checklist reads: one request carries every active Card id
    // instead of one request per Card, so a mobile snapshot costs one round
    // trip rather than 8 + N. Comma-separated, capped like a collection page.
    const cardIds = (() => {
      const raw = params.cardIds;
      if (raw === undefined) return null;
      const ids = [...new Set(String(raw).split(',').map((id) => id.trim()).filter(Boolean))];
      return ids;
    })();
    if (cardIds !== null && cardIds.length === 0) {
      return jsonResponse(400, { error: 'cardIds must list at least one card id' });
    }
    if (cardIds !== null && cardIds.length > 200) {
      return jsonResponse(400, { error: 'cardIds must list at most 200 card ids' });
    }
    if (cardIds !== null && cardId) {
      return jsonResponse(400, { error: 'Use either cardId or cardIds, not both' });
    }
    let { date, startDate, endDate } = params;
    for (const [field, value] of [['date', date], ['startDate', startDate], ['endDate', endDate]] as const) {
      if (value === undefined) continue;
      const resolved = resolveDateInput(value, field);
      if ('error' in resolved) return jsonResponse(400, { error: resolved.error });
      if (field === 'date') date = resolved.date;
      if (field === 'startDate') startDate = resolved.date;
      if (field === 'endDate') endDate = resolved.date;
    }

    if (status && !isTaskStatus(status)) {
      return jsonResponse(400, { error: INVALID_STATUS_ERROR });
    }
    if (Boolean(startDate) !== Boolean(endDate)) {
      return jsonResponse(400, { error: 'Both startDate and endDate are required for range queries' });
    }

    // `owner` composes with one existing filter instead of competing with
    // it, so the existing priority can never silently discard it.
    const ownerParse = await resolveOwnerFilter(client, params.owner, listActor.actor);
    if (!ownerParse.ok) return jsonResponse(400, { error: ownerParse.error });
    const ownerFilter = ownerParse.filter;

    // Required-resource filters narrow whichever list the primary filter
    // selects: `requires` keeps Tasks needing any of the ids, `excludeRequires`
    // drops them, and `canDo` keeps only Tasks whose every requirement is in
    // the caller's declared set.
    const requiresFilter: RequiresFilter = {};
    for (const [param, key] of [['requires', 'anyOf'], ['excludeRequires', 'noneOf'], ['canDo', 'within']] as const) {
      const raw = params[param];
      if (raw === undefined) continue;
      const parsed = parseResourceList(raw, param);
      if (!parsed.ok) return jsonResponse(400, { error: parsed.error });
      requiresFilter[key] = parsed.ids;
    }

    // `blocked=false` leaves out Tasks still waiting on an unresolved
    // prerequisite (the work queue: nobody can do them yet); `blocked=true`
    // keeps only those. It narrows a list, so it is not a primary filter.
    const blockedParam = params.blocked;
    if (blockedParam !== undefined && blockedParam !== 'true' && blockedParam !== 'false') {
      return jsonResponse(400, { error: 'blocked must be true or false' });
    }
    const blockedFilter = blockedParam === undefined ? null : blockedParam === 'true';
    // The browser filter narrows the same selection by execution requirement:
    // `headless` keeps only Tasks explicitly classified as browser-free, so an
    // unclassified Task is never offered as safe headless work. It only reads
    // and filters; it never mutates status, dates, or ownership.
    let browserFilter: BrowserRequirementFilter | undefined;
    if (params.browser !== undefined) {
      const parsed = parseBrowserRequirementFilter(params.browser);
      if (!parsed.ok) return jsonResponse(400, { error: parsed.error });
      browserFilter = parsed.filter;
    }

    let limit: number;
    try {
      limit = parseCollectionLimit(params.limit);
    } catch (err) {
      if (err instanceof CollectionCursorError) {
        return jsonResponse(400, { error: 'Invalid pagination input', code: 'invalid_pagination_input' });
      }
      throw err;
    }

    // `subjectType` + `subjectId` select the Tasks about one record (a sponsor
    // deal, a plan, ...). With no other source filter they read every status.
    if ((params.subjectType === undefined) !== (params.subjectId === undefined)) {
      return jsonResponse(400, { error: 'subjectType and subjectId must be given together' });
    }
    const subjectFilter = params.subjectType !== undefined
      ? { type: String(params.subjectType), id: String(params.subjectId) }
      : null;

    if (!date && !startDate && !endDate && !cardId && !cardIds && !status && !ownerFilter && !subjectFilter) {
      return jsonResponse(400, {
        error: 'At least one filter is required: owner, date, startDate+endDate, cardId, cardIds, status, or subjectType+subjectId',
      });
    }

    const binding: CursorBinding = {
      collection: 'tasks',
      filters: {
        cardId,
        cardIds,
        date,
        startDate,
        endDate,
        status,
        owner: ownerFilter,
        subject: subjectFilter,
        requires: requiresFilter,
        blocked: blockedFilter,
        browser: browserFilter,
      },
      principal: listActor.actor.id || 'test-bypass',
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
      } catch (err) {
        if (err instanceof CollectionCursorError) {
          return jsonResponse(400, { error: 'Invalid pagination input', code: 'invalid_pagination_input' });
        }
        throw err;
      }
    }

    const directory = new TeamDirectory(client);
    await directory.loadAll();
    const activeMemberIds = await directory.activeMemberIds();

    const snapshotBinding = JSON.stringify(binding);
    async function ownerListResponse(loadSource: () => Promise<Task[]>): Promise<LambdaResponse> {
      const snapshot = takeListSnapshot(snapshotId, snapshotBinding);
      const { tasks: matchingTasks, prereqsAttached } = snapshot || await matchingListTasks(await loadSource());
      return listPageResponse(matchingTasks, prereqsAttached, snapshot ? snapshotId : undefined);
    }

    async function matchingListTasks(tasks: Task[]): Promise<{ tasks: Task[]; prereqsAttached: boolean }> {
      const cardIdSet = cardIds ? new Set(cardIds) : null;
      const visible = tasks.filter((task) => (
        (!subjectFilter || (subjectFilter.type === 'sponsor-deal'
          ? sponsorDealOf(task) === subjectFilter.id
          : task.subject?.type === subjectFilter.type && task.subject?.id === subjectFilter.id))
        && (!date || task.date === date)
        && (!startDate || task.date >= startDate)
        && (!endDate || task.date <= endDate)
        && (!cardId || task.cardId === cardId)
        && (!cardIdSet || (task.cardId !== undefined && cardIdSet.has(task.cardId)))
        && (!status || task.status === status)
        && (!ownerFilter || matchesOwnerFilter(task.assigneeId, ownerFilter, activeMemberIds))
        && matchesRequiresFilter(task.requires, requiresFilter)
        && matchesBrowserRequirementFilter(task.browserRequirement, browserFilter)
      ));

      // An archived (paused or done) Card hides its open Tasks from queue
      // views. An explicit --card/--cardIds read still shows them so the
      // Card's checklist stays inspectable and restorable; closed Tasks are
      // never hidden so history stays visible.
      let openVisible = visible;
      if (!cardId && !cardIdSet && !subjectFilter) {
        const openWithCards = visible.filter((task) => task.cardId && (task.status === 'todo' || task.status === 'waiting'));
        if (openWithCards.length > 0) {
          const distinct = [...new Set(openWithCards.map((task) => task.cardId as string))];
          const cards = await Promise.all(distinct.map((id) => getCard(client, id).catch(() => null)));
          const archived = new Set<string>();
          cards.forEach((card, index) => {
            if (card && card.status === 'archived') archived.add(distinct[index]);
          });
          if (archived.size > 0) {
            openVisible = visible.filter((task) => !(
              task.cardId && archived.has(task.cardId) && (task.status === 'todo' || task.status === 'waiting')
            ));
          }
        }
      }

      let matchingTasks: Task[];
      let prereqsAttached = false;
      let withPrereqs: Awaited<ReturnType<typeof attachPrerequisites<Task>>> = [];

      if (blockedFilter !== null) {
        withPrereqs = (await attachPrerequisites(client, openVisible))
          .filter((task) => Boolean(task.blocked) === blockedFilter);
        matchingTasks = withPrereqs;
        prereqsAttached = true;
      } else {
        matchingTasks = openVisible;
      }

      matchingTasks.sort((left, right) => {
        if (status === 'done') {
          const leftComp = String(left.completedAt || left.updatedAt || left.date || '');
          const rightComp = String(right.completedAt || right.updatedAt || right.date || '');
          const comp = rightComp.localeCompare(leftComp);
          if (comp !== 0) return comp;
          return String(left.id || '').localeCompare(String(right.id || ''));
        }
        const dateComp = String(left.date || '').localeCompare(String(right.date || ''));
        if (dateComp !== 0) return dateComp;
        return String(left.id || '').localeCompare(String(right.id || ''));
      });

      return { tasks: matchingTasks, prereqsAttached };
    }

    async function listPageResponse(
      matchingTasks: Task[],
      prereqsAttached: boolean,
      reusedSnapshotId: string | undefined,
    ): Promise<LambdaResponse> {
      const totalMatching = matchingTasks.length;
      const pageSlice = matchingTasks.slice(offset, offset + limit);

      const pageWithPrereqs = prereqsAttached
        ? (pageSlice as Awaited<ReturnType<typeof attachPrerequisites<Task>>>)
        : await attachPrerequisites(client, pageSlice);

      const projected = await projectTasks(
        directory, await attachLinkedCards(client, await attachSubjects(client, pageWithPrereqs)),
      );

      // Frozen Template definitions, heavy audit collections, and full history
      // are detail-only provenance. Repeating them on every row in list
      // responses is what pushed pages past Lambda's 6 MB response limit.
      // GET /api/tasks/:id returns the complete stored snapshot.
      const listTasks = projected.map((task) => taskListRow(task as unknown as Record<string, unknown>));

      // Emit the largest prefix of the page whose serialized rows fit the
      // byte budget; anything left continues on the next page through the
      // cursor, so no item is ever dropped. The first row always ships: a
      // page that cannot fit even one row would silently hide work forever.
      let take = 0;
      let rowsBytes = RESPONSE_ENVELOPE_RESERVE_BYTES;
      while (take < listTasks.length) {
        const rowBytes = Buffer.byteLength(JSON.stringify(listTasks[take])) + 1;
        if (take > 0 && rowsBytes + rowBytes > MAX_TASKS_LIST_BYTES) break;
        rowsBytes += rowBytes;
        take += 1;
      }

      const responseBody: Record<string, unknown> = { tasks: listTasks.slice(0, take) };
      const nextOffset = offset + take;
      if (nextOffset < totalMatching) {
        const nextSnapshotId = reusedSnapshotId
          || storeListSnapshot({ binding: snapshotBinding, tasks: matchingTasks, prereqsAttached });
        responseBody.nextCursor = await encodeCollectionCursor(binding, { offset: nextOffset, snapshot: nextSnapshotId });
      }

      const ownerReference = ownerFilterUserId(ownerFilter);
      // A concrete reference always answers with its honest availability,
      // including for a disabled or missing teammate, so a deep link never
      // degrades into a different scope.
      if (ownerReference) responseBody.owner = await directory.project(ownerReference);
      return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify(responseBody) };
    }

    // Pick a query source, then intersect every supplied filter above.
    if (status && (startDate || endDate)) {
      return await ownerListResponse(() => listTasksByStatus(client, status, { startDate, endDate }));
    }

    if (date) {
      return await ownerListResponse(() => listTasksByDate(client, date!));
    }

    if (startDate || endDate) {
      return await ownerListResponse(() => listTasksByDateRange(client, startDate!, endDate!));
    }

    if (cardId) {
      return await ownerListResponse(() => listTasksByCard(client, cardId!));
    }

    if (cardIds) {
      return await ownerListResponse(async () => (
        await Promise.all(cardIds.map((id) => listTasksByCard(client, id)))
      ).flat());
    }

    if (status) {
      return await ownerListResponse(() => listTasksByStatus(client, status!));
    }

    if (subjectFilter && !ownerFilter) {
      // The Tasks about one record, read scoped to it, not every Task of every status.
      return await ownerListResponse(() => listTasksAboutSubjects(client, [subjectFilter as TaskSubject]));
    }

    if (ownerFilter) {
      return await ownerListResponse(() => listTasksByOwner(
        client,
        ownerFilter.kind === 'unassigned'
          ? { kind: 'unassigned' }
          : ownerFilter.kind === 'team'
            ? { kind: 'any' }
            : { kind: 'user', userId: ownerFilter.userId },
      ));
    }
  }

  // POST /api/tasks/:id/actions/:action — Atomic task follow-up actions
  if (method === 'POST' && reqPath.startsWith('/api/tasks/')) {
    const taskAction = extractTaskAction(reqPath);
    if (!taskAction) {
      return jsonResponse(404, { error: 'Not found' });
    }

    // Ordinary Task execution: allowed on an own, teammate, or unassigned
    // Task. The assignee is not changed and history records the verified
    // actor who did the work, never the assignee or a client-supplied id.
    const actionActor = await resolveInteractiveActor(client, event, 'work-write');
    if (!actionActor.ok) return actionActor.response;

    const body = parseBody(event);
    if (!body) {
      return jsonResponse(400, { error: 'Request body is required' });
    }
    const preconditionError = expectedVersionError(body);
    if (preconditionError) return jsonResponse(400, { error: preconditionError });
    const expectedVersion = body.expectedVersion as number;

    const existing = await getTaskConsistent(client, taskAction.taskId);
    if (!existing) {
      return jsonResponse(404, { error: 'Task not found', code: 'task_not_found' });
    }
    if (existing.version !== expectedVersion) {
      throw new TaskVersionConflictError(existing.id, expectedVersion);
    }
    const actorId = actionActor.actor.id || undefined;
    const now = new Date().toISOString();

    if (taskAction.action === 'checklist-check' || taskAction.action === 'checklist-uncheck') {
      if (body.force !== undefined || body.reason !== undefined) {
        return jsonResponse(400, { error: 'force and reason only apply when completing a Task' });
      }
      if (existing.status === 'done' || existing.status === 'skipped') {
        return jsonResponse(400, { error: 'Reopen or unskip the Task before changing its checklist' });
      }
      const items = existing.checklistItems || [];
      if (!items.length) return jsonResponse(400, { error: 'Task has no checklist items' });
      const itemId = trimmedString(body.itemId);
      if (!itemId) return jsonResponse(400, { error: 'itemId is required' });
      const itemIndex = items.findIndex((item) => item.id === itemId);
      if (itemIndex < 0) return jsonResponse(404, { error: `Checklist item ${itemId} not found` });

      const checking = taskAction.action === 'checklist-check';
      const item = items[itemIndex];
      if (item.checked === checking) {
        return jsonResponse(400, { error: checking ? 'Checklist item is already checked' : 'Checklist item is already unchecked' });
      }
      const link = trimmedString(body.link);
      if (link) {
        try {
          const parsed = new URL(link);
          if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('unsupported protocol');
        } catch {
          return jsonResponse(400, { error: 'link must be an HTTP or HTTPS URL' });
        }
      }
      const note = trimmedString(body.note);
      if (note) {
        const noteError = validateActionNote(note);
        if (noteError) return jsonResponse(400, { error: noteError });
      }

      const nextItem = checking
        ? {
          ...item,
          checked: true,
          checkedAt: now,
          ...(actorId ? { checkedBy: actorId } : {}),
          ...(link ? { link } : {}),
          ...(note ? { note } : {}),
        }
        : (() => {
          const {
            checkedAt: _checkedAt,
            checkedBy: _checkedBy,
            link: _link,
            note: _note,
            ...rest
          } = item;
          return { ...rest, checked: false };
        })();
      const nextItems = items.map((current, index) => index === itemIndex ? nextItem : current);
      const action = checking ? 'checklist-item-checked' : 'checklist-item-unchecked';
      const historyEvent = {
        ...makeTaskHistoryEvent(action, existing, {
          actorId,
          note: note || (checking && link ? link : undefined),
          createdAt: now,
        }),
        checklistItemId: item.id,
      };
      const updated = await updateTask(client, existing.id, {
        currentTask: existing,
        expectedVersion,
        patch: { checklistItems: nextItems },
        historyEvents: [historyEvent],
        actorId,
        triggerKind: checking ? 'task-checklist-item-checked' : 'task-checklist-item-unchecked',
      });
      return jsonResponse(200, await projectWithPrerequisites(client, updated));
    }

    // Skip resolves an open Task as not applicable. It deliberately bypasses
    // the link, file, and proof gates that completion enforces: the reason is
    // the evidence. Card completion counts a skipped Task as resolved.
    if (taskAction.action === 'skip') {
      if (existing.status === 'skipped') {
        return jsonResponse(400, { error: 'Task is already skipped' });
      }
      if (existing.status === 'done') {
        return jsonResponse(400, { error: 'Completed tasks must be reopened before skipping' });
      }
      if (existing.subject?.type === 'sponsor-deal' && existing.id === sowTaskId(existing.subject.id)) {
        return jsonResponse(409, { error: 'Complete this publication prerequisite with signed Statement of Work proof. A change to the deal terms can release the gate.' });
      }
      if (existing.adoptedSponsorDealId && existing.cardId
          && (await getCardConsistent(client, existing.cardId))?.sponsorPostAdoption?.gateTaskId === existing.id) {
        return jsonResponse(409, { error: 'Complete this publication prerequisite with real proof' });
      }
      const reason = trimmedString(body.reason);
      const reasonError = validateSkipReason(reason);
      if (reasonError) return jsonResponse(400, { error: reasonError });

      // A sponsored-post schedule stays open once the sponsor materials are
      // approved: skipping it because the newsletter already went out is what
      // stranded the Astronomer #303 posts (t3009u).
      const approvedRef = await approvedSponsorMaterialsRef(client, existing);
      if (approvedRef) {
        return jsonResponse(400, { error: sponsorPostCloseRefusal(existing.templateTaskRef, approvedRef) });
      }

      const historyEvent = makeTaskHistoryEvent('skipped', existing, {
        actorId,
        note: reason,
        createdAt: now,
      });
      const updated = await updateTask(client, existing.id, {
        currentTask: existing,
        expectedVersion,
        patch: {
          status: 'skipped',
          skipReason: reason,
          skippedAt: now,
          skippedBy: actorId || 'system',
          waitingFor: null,
          followUpAt: null,
          followUpChannel: null,
        },
        historyEvents: [historyEvent],
        actorId,
        triggerKind: 'task-skipped',
      });
      return jsonResponse(200, await projectWithPrerequisites(client, updated));
    }

    if (taskAction.action === 'unskip') {
      if (existing.status !== 'skipped') {
        return jsonResponse(400, { error: 'Task is not skipped' });
      }
      const historyEvent = makeTaskHistoryEvent('unskipped', existing, {
        actorId,
        note: existing.skipReason,
        createdAt: now,
      });
      const updated = await updateTask(client, existing.id, {
        currentTask: existing,
        expectedVersion,
        patch: {
          status: 'todo',
          skipReason: null,
          skippedAt: null,
          skippedBy: null,
        },
        historyEvents: [historyEvent],
        actorId,
        triggerKind: 'task-unskipped',
      });
      return jsonResponse(200, await projectWithPrerequisites(client, updated));
    }

    // Linking the Card that carries a Task out is context, not a lifecycle
    // change, so it is allowed from any status.
    if (taskAction.action === 'link-card') {
      if (!Object.hasOwn(body, 'cardId') || (body.cardId !== null && !isNonEmptyString(body.cardId))) {
        return jsonResponse(400, { error: 'cardId must be a Card id, or null to unlink' });
      }
      const targetCardId = body.cardId === null ? null : (body.cardId as string).trim();
      if (!existing.cardId) {
        return jsonResponse(400, { error: 'Only a Task on a Card can link another Card', code: 'task-without-card' });
      }
      if ((existing.linkedCardId || null) === targetCardId) {
        return jsonResponse(200, await projectWithPrerequisites(client, existing));
      }
      if (targetCardId) {
        if (targetCardId === existing.cardId) {
          return jsonResponse(400, { error: 'A Task cannot link its own Card', code: 'link-own-card' });
        }
        const target = await getCard(client, targetCardId);
        if (!target) return jsonResponse(404, { error: 'Linked Card not found', code: 'card_not_found' });
        const sourceTemplate = existing.templateId ? await getTemplate(client, existing.templateId) : null;
        const ref = parseRepeatInstanceRef(existing.templateTaskRef)?.refId ?? existing.templateTaskRef;
        const wanted = sourceTemplate?.taskDefinitions?.find(({ refId }) => refId === ref)?.linkCard?.templateType;
        if (wanted) {
          const targetType = (await getTemplate(client, target.templateId))?.type;
          if (targetType !== wanted) {
            return jsonResponse(422, {
              error: `This Task links a ${wanted} Card; ${target.title || target.id} is a ${targetType || 'different'} Card`,
              code: 'linked-card-type',
            });
          }
        }
        const holders = (await liveBackReferences(client, target.id, target.linkedFrom))
          .filter(({ taskId }) => taskId !== existing.id);
        if (holders.length > 0) {
          return jsonResponse(409, {
            error: `Card is already linked by Task "${holders[0].task.description}"; unlink it there first`,
            code: 'card-already-linked',
            taskId: holders[0].taskId,
          });
        }
      }
      try {
        const updated = await setTaskLinkedCard(client, existing, targetCardId);
        return jsonResponse(200, await projectWithPrerequisites(client, updated));
      } catch (error) {
        if (error instanceof TaskCardLinkConflictError) {
          return jsonResponse(409, { error: error.message, code: 'task-card-link-conflict' });
        }
        throw error;
      }
    }

    // Notes append from any status, including skipped and done: context is
    // never a lifecycle change.
    if (taskAction.action === 'add-note') {
      const note = trimmedString(body.note);
      const noteError = validateActionNote(note);
      if (noteError) return jsonResponse(400, { error: noteError });

      const entry = {
        id: crypto.randomUUID(),
        text: note,
        ...(actorId ? { authorId: actorId } : {}),
        createdAt: now,
      };
      const historyEvent = makeTaskHistoryEvent('noted', existing, {
        actorId,
        note,
        createdAt: now,
      });
      const updated = await updateTask(client, existing.id, {
        currentTask: existing,
        expectedVersion,
        patch: { notesLog: [...(existing.notesLog || []), entry] },
        historyEvents: [historyEvent],
        actorId,
        triggerKind: 'task-noted',
      });
      return jsonResponse(200, await projectWithPrerequisites(client, updated));
    }

    if (existing.status === 'skipped') {
      return jsonResponse(400, { error: SKIPPED_TASK_ERROR });
    }

    if (taskAction.action === 'mark-waiting') {
      if (existing.status === 'done') {
        return jsonResponse(400, { error: 'Completed tasks must be reopened before marking waiting' });
      }
      const waitingFor = trimmedString(body.waitingFor);
      const rawFollowUpAt = trimmedString(body.followUpAt);
      const resolvedFollowUpAt = rawFollowUpAt ? resolveDateInput(rawFollowUpAt, 'followUpAt') : null;
      if (resolvedFollowUpAt && 'error' in resolvedFollowUpAt) {
        return jsonResponse(400, { error: resolvedFollowUpAt.error });
      }
      const followUpAt = resolvedFollowUpAt && 'date' in resolvedFollowUpAt ? resolvedFollowUpAt.date : rawFollowUpAt;
      const channel = trimmedString(body.channel);
      const deferral = paymentDeferral(existing, body, berlinToday(), followUpAt);
      if (!deferral.ok) return jsonResponse(deferral.status, { error: deferral.error });
      const note = noteWithEvidence(trimmedString(body.note), paymentEvidence(body), deferral.noSend);
      const noteError = validateActionNote(note);
      const channelError = validateActionChannel(channel);
      const dateError = validateDateOrTimestampValue(followUpAt, 'followUpAt');
      if (!waitingFor) return jsonResponse(400, { error: 'waitingFor is required' });
      if (waitingFor.length > 160) return jsonResponse(400, { error: 'waitingFor must be 160 characters or fewer' });
      if (dateError) return jsonResponse(400, { error: dateError });
      if (channelError) return jsonResponse(400, { error: channelError });
      if (noteError) return jsonResponse(400, { error: noteError });

      const historyEvent = makeTaskHistoryEvent('waiting-started', existing, {
        actorId,
        channel,
        waitingFor,
        followUpAt,
        note,
        noSend: deferral.noSend,
        createdAt: now,
      });
      const updated = await updateTask(client, existing.id, {
        currentTask: existing,
        expectedVersion,
        patch: {
          status: 'waiting',
          waitingFor,
          followUpAt,
          followUpChannel: channel,
        },
        historyEvents: [historyEvent],
        actorId,
        triggerKind: 'task-marked-waiting',
      });
      return jsonResponse(200, await projectWithPrerequisites(client, updated));
    }

    if (taskAction.action === 'follow-up-sent') {
      if (existing.status !== 'waiting') {
        return jsonResponse(400, { error: 'Task must be waiting before recording a follow-up' });
      }
      const channel = trimmedString(body.channel);
      const rawNextFollowUpAt = trimmedString(body.nextFollowUpAt || body.followUpAt);
      const resolvedNext = rawNextFollowUpAt ? resolveDateInput(rawNextFollowUpAt, 'nextFollowUpAt') : null;
      if (resolvedNext && 'error' in resolvedNext) {
        return jsonResponse(400, { error: resolvedNext.error });
      }
      const today = berlinToday();
      const nextFollowUpAt = resolvedNext && 'date' in resolvedNext ? resolvedNext.date
        : rawNextFollowUpAt || (isPaymentFollowUpTask(existing) ? defaultPaymentNextFollowUp(today) : rawNextFollowUpAt);
      const deferral = paymentDeferral(existing, body, today, nextFollowUpAt, { allowNoSend: false });
      if (!deferral.ok) return jsonResponse(deferral.status, { error: deferral.error });
      const note = noteWithEvidence(trimmedString(body.note), paymentEvidence(body));
      const noteError = validateActionNote(note);
      const channelError = validateActionChannel(channel);
      const dateError = validateDateOrTimestampValue(nextFollowUpAt, 'nextFollowUpAt');
      if (channelError) return jsonResponse(400, { error: channelError });
      if (noteError) return jsonResponse(400, { error: noteError });
      if (dateError) return jsonResponse(400, { error: dateError });

      const historyEvent = makeTaskHistoryEvent('follow-up-sent', existing, {
        actorId,
        channel,
        waitingFor: existing.waitingFor,
        previousFollowUpAt: existing.followUpAt,
        followUpAt: nextFollowUpAt,
        note,
        createdAt: now,
      });
      const updated = await updateTask(client, existing.id, {
        currentTask: existing,
        expectedVersion,
        patch: {
          status: 'waiting',
          followUpAt: nextFollowUpAt,
          followUpChannel: channel,
        },
        historyEvents: [historyEvent],
        actorId,
        triggerKind: 'task-follow-up-sent',
      });
      return jsonResponse(200, await projectWithPrerequisites(client, updated));
    }

    // Snooze hides an open Task from the today/overdue queue until the given
    // date, then it returns. The due date, status, and ownership are
    // untouched; only the queue hides it.
    if (taskAction.action === 'snooze') {
      if (existing.status === 'done') {
        return jsonResponse(400, { error: 'Completed tasks cannot be snoozed' });
      }
      const rawUntil = trimmedString(body.snoozedUntil);
      const resolvedUntil = rawUntil ? resolveDateInput(rawUntil, 'snoozedUntil') : null;
      if (!resolvedUntil || 'error' in resolvedUntil) {
        return jsonResponse(400, { error: resolvedUntil && 'error' in resolvedUntil ? resolvedUntil.error : 'snoozedUntil is required' });
      }
      const deferral = paymentDeferral(existing, body, berlinToday(), resolvedUntil.date);
      if (!deferral.ok) return jsonResponse(deferral.status, { error: deferral.error });
      const reason = noteWithEvidence(trimmedString(body.reason), paymentEvidence(body), deferral.noSend);
      const reasonError = validateSkipReason(reason);
      if (reasonError) return jsonResponse(400, { error: reasonError });

      const historyEvent = makeTaskHistoryEvent('snoozed', existing, {
        actorId,
        followUpAt: resolvedUntil.date,
        note: reason,
        noSend: deferral.noSend,
        createdAt: now,
      });
      const updated = await updateTask(client, existing.id, {
        currentTask: existing,
        expectedVersion,
        patch: {
          snoozedUntil: resolvedUntil.date,
          snoozeReason: reason,
        },
        historyEvents: [historyEvent],
        actorId,
        triggerKind: 'task-snoozed',
      });
      return jsonResponse(200, await projectWithPrerequisites(client, updated));
    }

    if (taskAction.action === 'unsnooze') {
      if (!existing.snoozedUntil) {
        return jsonResponse(400, { error: 'Task is not snoozed' });
      }
      const historyEvent = makeTaskHistoryEvent('unsnoozed', existing, {
        actorId,
        previousFollowUpAt: existing.snoozedUntil,
        note: existing.snoozeReason,
        createdAt: now,
      });
      const updated = await updateTask(client, existing.id, {
        currentTask: existing,
        expectedVersion,
        patch: {
          snoozedUntil: null,
          snoozeReason: null,
        },
        historyEvents: [historyEvent],
        actorId,
        triggerKind: 'task-unsnoozed',
      });
      return jsonResponse(200, await projectWithPrerequisites(client, updated));
    }

    if (taskAction.action === 'response-received' || taskAction.action === 'unblocked') {
      if (existing.status !== 'waiting') {
        return jsonResponse(400, { error: 'Task must be waiting before it can be unblocked' });
      }
      const note = trimmedString(body.note);
      const noteError = validateActionNote(note);
      if (noteError) return jsonResponse(400, { error: noteError });

      const action = taskAction.action === 'unblocked' ? 'unblocked' : 'response-received';
      const historyEvent = makeTaskHistoryEvent(action, existing, {
        actorId,
        channel: trimmedString(body.channel) || existing.followUpChannel,
        waitingFor: existing.waitingFor,
        previousFollowUpAt: existing.followUpAt,
        note,
        createdAt: now,
      });
      const updated = await updateTask(client, existing.id, {
        currentTask: existing,
        expectedVersion,
        patch: {
          status: 'todo',
          waitingFor: null,
          followUpAt: null,
          followUpChannel: null,
        },
        historyEvents: [historyEvent],
        actorId,
        triggerKind: `task-${action}`,
      });
      return jsonResponse(200, await projectWithPrerequisites(client, updated));
    }

    if (taskAction.action === 'resolve-done') {
      if (existing.status !== 'waiting') {
        return jsonResponse(400, { error: 'Task must be waiting before resolving the wait' });
      }
      const note = trimmedString(body.note);
      const noteError = validateActionNote(note);
      if (noteError) return jsonResponse(400, { error: noteError });
      if (body.force !== undefined && typeof body.force !== 'boolean') {
        return jsonResponse(400, { error: 'force must be true or false' });
      }
      if (body.reason !== undefined && typeof body.reason !== 'string') {
        return jsonResponse(400, { error: 'reason must be non-empty text' });
      }
      const forceChecklist = body.force === true;
      const forceReason = trimmedString(body.reason);
      const checklistError = checklistCompletionError(existing, forceChecklist, forceReason);
      if (checklistError) return jsonResponse(400, { error: checklistError });
      const openChecklistItems = (existing.checklistItems || []).filter((item) => !item.checked).length;

      const updates: TaskPatch & Record<string, unknown> = {
        status: 'done',
        waitingFor: null,
        followUpAt: null,
        followUpChannel: null,
      };
      for (const field of ['comment', 'link', 'externalStatus', 'artifactRefs', 'auditEventRefs']) {
        if (body[field] !== undefined) updates[field] = body[field];
      }

      const taskData = { ...existing, ...updates };
      const effectiveRequiredLinkName = (updates.requiredLinkName !== undefined ? updates.requiredLinkName : existing.requiredLinkName) as string | undefined;
      const effectiveLink = (updates.link !== undefined ? updates.link : existing.link) as string | undefined;
      if (
        effectiveRequiredLinkName
        && !effectiveLink
        && isNonEmptyString(taskData.cardId)
      ) {
        const cardLinkUrl = await resolveCardLinkForTask(client, taskData.cardId, effectiveRequiredLinkName);
        if (cardLinkUrl) {
          updates.link = cardLinkUrl;
          taskData.link = cardLinkUrl;
        }
      }
      const resolvedLink = (updates.link !== undefined ? updates.link : existing.link) as string | undefined;
      if (
        effectiveRequiredLinkName
        && !resolvedLink
        && !skipClosureSuppresses(taskData, 'requiredLink', effectiveRequiredLinkName)
      ) {
        return jsonResponse(400, { error: `Cannot mark task as done: required link '${effectiveRequiredLinkName}' is not filled` });
      }

      const effectiveRequiresFile = existing.requiresFile as boolean | undefined;
      if (effectiveRequiresFile && !skipClosureSuppresses(taskData, 'file')) {
        const files = await listFilesByTask(client, existing.id);
        if (files.length === 0) {
          return jsonResponse(400, { error: 'Cannot mark task as done: required file has not been uploaded' });
        }
      }

      const calendarInviteError = await validateCalendarInviteRequirement(client, taskData);
      if (calendarInviteError) return jsonResponse(400, { error: calendarInviteError });

      const linkedCardError = await validateLinkedCardRequirement(client, taskData);
      if (linkedCardError) return jsonResponse(400, { error: linkedCardError, code: 'linked-card-required' });

      const cardLinkError = await validateRequiredCardLinks(client, taskData);
      if (cardLinkError) return jsonResponse(400, { error: cardLinkError });

      const proofError = await validateDoneProof(client, existing.id, existing, updates);
      if (proofError) return jsonResponse(400, { error: proofError });
      await recordSowOnDeal(client, existing, updates, actorId || '');

      const qnaError = await closeQnaOnDone(client, taskData);
      if (qnaError) return jsonResponse(qnaError.statusCode, { error: qnaError.error });

      updates.completedAt = now;
      if (actorId) updates.completedBy = actorId;
      const resolvedEvent = makeTaskHistoryEvent('wait-resolved', existing, {
        actorId,
        channel: trimmedString(body.channel) || existing.followUpChannel,
        waitingFor: existing.waitingFor,
        previousFollowUpAt: existing.followUpAt,
        note,
        createdAt: now,
      });
      const completedEvent = makeTaskHistoryEvent('completed', existing, {
        actorId,
        note: checklistOverrideNote(openChecklistItems, forceReason) || note,
        createdAt: now,
      });
      const updated = await updateTask(client, existing.id, {
        currentTask: existing,
        expectedVersion,
        patch: updates,
        historyEvents: [resolvedEvent, completedEvent],
        actorId,
        triggerKind: 'task-wait-resolved-done',
      });
      return jsonResponse(200, await projectWithPrerequisites(client, updated));
    }

    return jsonResponse(404, { error: 'Not found' });
  }

  // GET /api/tasks/search?q= — Lightweight Task matches for global search
  if (method === 'GET' && reqPath === '/api/tasks/search') {
    const searchActor = await resolveInteractiveActor(client, event, 'work-read');
    if (!searchActor.ok) return searchActor.response;
    const params = event.queryStringParameters || {};
    const query = typeof params.q === 'string' ? params.q.trim().toLowerCase() : '';
    if (!query) return jsonResponse(400, { error: 'q is required' });
    const limit = params.limit === undefined ? SEARCH_DEFAULT_LIMIT : Number(params.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT) {
      return jsonResponse(400, { error: `limit must be an integer from 1 to ${SEARCH_MAX_LIMIT}` });
    }
    const matches = (await listTaskSearchRowsCached(client))
      .filter((row) => `${row.id} ${row.description} ${row.status}`.toLowerCase().includes(query))
      .sort((left, right) => right.date.localeCompare(left.date) || left.id.localeCompare(right.id));
    return jsonResponse(200, { tasks: matches.slice(0, limit), total: matches.length });
  }

  // GET /api/tasks/updates?since= — Incremental same-day pickup feed.
  //
  // Tasks changed strictly after `since` (an ISO-8601 instant with Z or an
  // offset), oldest first: the hourly queue check limited to what changed
  // since the last one, so work created or becoming due later in the day is
  // picked up the same day instead of waiting for the next daily check. The
  // once-a-day 18:00 Berlin queue check stays the backstop; this feed is what
  // an hourly poll calls with since=<last poll's nextSince>. Optional
  // `owner` (me, a member id/email/name, unassigned, team), `status`
  // (todo, waiting, done, skipped) and `dueOnOrBefore` (a civil YYYY-MM-DD:
  // the task's due date) narrow the rows.
  if (method === 'GET' && reqPath === '/api/tasks/updates') {
    const feedActor = await resolveInteractiveActor(client, event, 'work-read');
    if (!feedActor.ok) return feedActor.response;
    const params = event.queryStringParameters || {};
    const rawSince = typeof params.since === 'string' ? params.since.trim() : '';
    if (!rawSince || Number.isNaN(Date.parse(rawSince))) {
      return jsonResponse(400, { error: 'since must be an ISO-8601 instant (e.g. 2026-12-12T10:00:00Z)' });
    }
    const sinceIso = new Date(rawSince).toISOString();
    if (params.status !== undefined && !isTaskStatus(params.status)) {
      return jsonResponse(400, { error: INVALID_STATUS_ERROR });
    }
    const dueOnOrBefore = params.dueOnOrBefore !== undefined ? String(params.dueOnOrBefore) : undefined;
    if (dueOnOrBefore !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(dueOnOrBefore)) {
      return jsonResponse(400, { error: 'dueOnOrBefore must be a date YYYY-MM-DD' });
    }
    let limit: number;
    try {
      limit = parseCollectionLimit(params.limit);
    } catch (err) {
      if (err instanceof CollectionCursorError) {
        return jsonResponse(400, { error: 'Invalid pagination input', code: 'invalid_pagination_input' });
      }
      throw err;
    }
    const ownerParse = await resolveOwnerFilter(client, params.owner, feedActor.actor);
    if (!ownerParse.ok) return jsonResponse(400, { error: ownerParse.error });
    const ownerFilter = ownerParse.filter;
    const directory = new TeamDirectory(client);
    await directory.loadAll();
    const activeMemberIds = await directory.activeMemberIds();

    const rows = (await listTasksUpdatedSince(client, sinceIso))
      .filter((task) => !params.status || task.status === params.status)
      .filter((task) => !dueOnOrBefore || (task.date || '') <= dueOnOrBefore)
      .filter((task) => !ownerFilter || matchesOwnerFilter(task.assigneeId, ownerFilter, activeMemberIds));
    // An archived Card hides its open Tasks from the pickup feed too.
    const openWithCards = rows.filter((task) => task.cardId && (task.status === 'todo' || task.status === 'waiting'));
    let visibleRows = rows;
    if (openWithCards.length > 0) {
      const distinct = [...new Set(openWithCards.map((task) => task.cardId as string))];
      const cards = await Promise.all(distinct.map((id) => getCard(client, id).catch(() => null)));
      const archived = new Set<string>();
      cards.forEach((card, index) => {
        if (card && card.status === 'archived') archived.add(distinct[index]);
      });
      if (archived.size > 0) {
        visibleRows = rows.filter((task) => !(
          task.cardId && archived.has(task.cardId) && (task.status === 'todo' || task.status === 'waiting')
        ));
      }
    }
    const page = visibleRows.map((task) => taskListRow(task as unknown as Record<string, unknown>)).slice(0, limit);
    const nextSince = page.length ? String((page.at(-1) as { updatedAt?: string }).updatedAt || sinceIso) : sinceIso;
    const responseBody: Record<string, unknown> = {
      tasks: page,
      total: visibleRows.length,
      ...(visibleRows.length > page.length ? { truncated: true } : {}),
      checkedAt: new Date().toISOString(),
      nextSince,
    };
    const ownerReference = ownerFilterUserId(ownerFilter);
    if (ownerReference) responseBody.owner = await directory.project(ownerReference);
    return jsonResponse(200, responseBody);
  }

  // GET /api/tasks/:id — Get a single task
  if (method === 'GET' && reqPath.startsWith('/api/tasks/')) {
    const id = extractTaskId(reqPath);
    if (!id) {
      return jsonResponse(404, { error: 'Not found' });
    }
    const readActor = await resolveInteractiveActor(client, event, 'work-read');
    if (!readActor.ok) return readActor.response;
    const task = await getTask(client, id);
    if (!task) {
      return jsonResponse(404, { error: 'Task not found' });
    }
    return jsonResponse(200, await projectWithPrerequisites(client, task));
  }

  // PUT /api/tasks/:id — Update a task
  if (method === 'PUT' && reqPath.startsWith('/api/tasks/')) {
    const id = extractTaskId(reqPath);
    if (!id) {
      return jsonResponse(404, { error: 'Not found' });
    }

    const updateActor = await resolveInteractiveActor(client, event, 'work-write');
    if (!updateActor.ok) return updateActor.response;
    const actor = updateActor.actor;

    const body = parseBody(event);
    if (!body) {
      return jsonResponse(400, { error: 'Request body is required' });
    }
    const preconditionError = expectedVersionError(body);
    if (preconditionError) return jsonResponse(400, { error: preconditionError });
    const expectedVersion = body.expectedVersion as number;

    // Filter to allowed fields only
    if (body.force !== undefined && typeof body.force !== 'boolean') {
      return jsonResponse(400, { error: 'force must be true or false' });
    }
    if (body.reason !== undefined && typeof body.reason !== 'string') {
      return jsonResponse(400, { error: 'reason must be non-empty text' });
    }
    const updates: TaskPatch & Record<string, unknown> = {};
    for (const field of ALLOWED_UPDATE_FIELDS) {
      if (body[field] !== undefined) {
        updates[field] = body[field];
      }
    }

    if (Object.keys(updates).length === 0) {
      return jsonResponse(400, { error: 'No valid fields to update' });
    }
    for (const field of ['date', 'followUpAt', 'snoozedUntil'] as const) {
      if (updates[field] !== undefined && updates[field] !== null) {
        const resolved = resolveDateInput(updates[field], field);
        if ('error' in resolved) return jsonResponse(400, { error: resolved.error });
        updates[field] = resolved.date;
      }
    }
    if (updates.notBeforeAt !== undefined && updates.notBeforeAt !== null) {
      const timezone = resolveTimezoneInput(body.timezone);
      if ('error' in timezone) return jsonResponse(400, { error: timezone.error });
      const resolved = resolveDateTimeInput(updates.notBeforeAt, 'notBeforeAt', timezone.timezone);
      if ('error' in resolved) return jsonResponse(400, { error: resolved.error });
      updates.notBeforeAt = resolved.date;
    }
    if (updates.status !== undefined && !isTaskStatus(updates.status)) {
      return jsonResponse(400, { error: INVALID_STATUS_ERROR });
    }
    if (updates.status === 'skipped') {
      return jsonResponse(400, { error: SKIPPED_STATUS_ERROR });
    }
    if (updates.cardId !== undefined && updates.cardId !== null && !isNonEmptyString(updates.cardId)) {
      return jsonResponse(400, { error: 'cardId must be a non-empty string or null' });
    }
    if (updates.subject !== undefined && updates.subject !== null) {
      const parsed = await parseTaskSubject(client, updates.subject);
      if ('error' in parsed) return jsonResponse(parsed.statusCode, { error: parsed.error });
      updates.subject = parsed.subject;
    }
    const titleLinks = applyTitleLinksToTaskData(updates);
    if ('error' in titleLinks) {
      return jsonResponse(400, { error: titleLinks.error });
    }
    applyLeadingTagToTaskData(updates);
    const tagsError = validateTaskTags(updates.tags);
    if (tagsError) {
      return jsonResponse(400, { error: tagsError });
    }
    const docContextError = validateTaskDocContext(updates);
    if (docContextError) {
      return jsonResponse(400, { error: docContextError });
    }
    const proofRequirementError = validateProofRequirement(updates.proofRequirement);
    if (proofRequirementError) {
      return jsonResponse(400, { error: proofRequirementError });
    }
    const refsError = validateTaskRefs(updates);
    if (refsError) {
      return jsonResponse(400, { error: refsError });
    }
    if (updates.dependsOn !== undefined) updates.dependsOn = normalizeDependsOn(updates.dependsOn);
    if (updates.templateId !== undefined) {
      if (!isNonEmptyString(updates.templateId) || !await getTemplate(client, updates.templateId)) {
        return jsonResponse(404, { error: 'Template not found' });
      }
    }

    // Verify task exists
    const existing = await getTaskConsistent(client, id);
    if (!existing) {
      return jsonResponse(404, { error: 'Task not found', code: 'task_not_found' });
    }
    if (existing.version !== expectedVersion) {
      throw new TaskVersionConflictError(existing.id, expectedVersion);
    }
    // A skipped Task is edited like a done one (title, assignee, date, ...);
    // only its lifecycle waits for the unskip action.
    if (existing.adoptedSponsorDealId && (updates.proofRequirement !== undefined
        || (updates.templateId !== undefined && updates.templateId !== existing.templateId))) {
      return jsonResponse(409, { error: 'Adopted Tasks retain their reviewed Template role and proof requirement' });
    }
    const nextCard = updates.cardId !== undefined ? updates.cardId : existing.cardId;
    const nextSubject = updates.subject !== undefined ? updates.subject : existing.subject;
    if (nextCard && nextSubject) return jsonResponse(400, { error: SUBJECT_WITH_CARD_ERROR });
    // `date: null` clears the date of a plan Task. An undated Task stays on
    // its plan until it is scheduled, whichever field the patch touches.
    const staysUndated = updates.date === null
      || (updates.date === undefined && existing.date === UNDATED_TASK_DATE);
    if (staysUndated) {
      const refusal = undatedTaskRefusal(
        { cardId: nextCard, subject: nextSubject },
        existing.date === UNDATED_TASK_DATE,
      );
      if (refusal) return jsonResponse(400, { error: refusal });
      if (updates.date === null) updates.date = UNDATED_TASK_DATE;
    }
    if (existing.status === 'skipped' && SKIPPED_TASK_LOCKED_FIELDS.some((field) => updates[field] !== undefined)) {
      return jsonResponse(400, { error: SKIPPED_TASK_LIFECYCLE_ERROR });
    }
    if (titleLinks.moved.length > 0 && !titleLinks.supplied) {
      updates.materials = mergeMaterials(existing.materials || [], titleLinks.moved);
    }

    // Delegated execution must not become assignment or membership
    // administration. Everything else on this route is ordinary Task work an
    // active member may perform on a visible Task.
    if (!actor.testBypass) {
      const nextAssigneeId = isNonEmptyString(updates.assigneeId) ? String(updates.assigneeId).trim() : null;
      const currentAssigneeId = isNonEmptyString(existing.assigneeId) ? existing.assigneeId.trim() : null;
      if (updates.assigneeId !== undefined && nextAssigneeId !== currentAssigneeId) {
        if (!actor.isAdmin) {
          return workAdminForbidden('Changing a Task assignee requires an admin');
        }
        if (nextAssigneeId) {
          const target = await new TeamDirectory(client).project(nextAssigneeId);
          if (!target.active) {
            return jsonResponse(400, { error: 'assigneeId must reference an active team member' });
          }
        }
      }

      if (Object.hasOwn(updates, 'cardId')) {
        const nextCardId = isNonEmptyString(updates.cardId) ? String(updates.cardId).trim() : null;
        const currentCardId = isNonEmptyString(existing.cardId) ? existing.cardId.trim() : null;
        if (nextCardId !== currentCardId && !actor.isAdmin) {
          // Moving a Task in or out of a Card administers that Card.
          for (const affectedCardId of [currentCardId, nextCardId]) {
            if (!affectedCardId) continue;
            const affectedCard = await getCard(client, affectedCardId);
            if (!affectedCard || affectedCard.ownerId !== actor.id) {
              return workAdminForbidden('Changing Task membership requires the Card owner or an admin');
            }
          }
        }
      }
    }

    const historyEvents: TaskHistoryEvent[] = [];

    const effectiveStatus = updates.status !== undefined ? updates.status : existing.status;
    if (existing.status === 'waiting' && updates.status === 'done') {
      return jsonResponse(400, { error: WAITING_COMPLETION_ERROR });
    }
    if (existing.status === 'waiting' && updates.status === 'todo') {
      return jsonResponse(400, { error: WAITING_TODO_ERROR });
    }
    const forceChecklist = body.force === true;
    const forceReason = trimmedString(body.reason);
    if ((body.force !== undefined || body.reason !== undefined) && updates.status !== 'done') {
      return jsonResponse(400, { error: '--force and --reason only apply when marking a Task done' });
    }
    if (updates.status === 'done') {
      const checklistError = checklistCompletionError(existing, forceChecklist, forceReason);
      if (checklistError) return jsonResponse(400, { error: checklistError });
    }
    const openChecklistItems = (existing.checklistItems || []).filter((item) => !item.checked).length;
    if (effectiveStatus === 'waiting') {
      const effectiveWaitingFor = updates.waitingFor !== undefined ? updates.waitingFor : existing.waitingFor;
      const effectiveFollowUpAt = updates.followUpAt !== undefined ? updates.followUpAt : existing.followUpAt;
      const effectiveComment = updates.comment !== undefined ? updates.comment : existing.comment;
      if (
        !isNonEmptyString(effectiveWaitingFor)
        || !isNonEmptyString(effectiveFollowUpAt)
      ) {
        return jsonResponse(400, { error: WAITING_FIELDS_ERROR });
      }
      // Entering waiting, or editing the waiting context itself, needs the
      // full triple (who, when, why). Re-dating or otherwise editing a Task
      // that already waits leaves that context intact instead of demanding it
      // again: the wait reason lives in history, not necessarily in comment.
      const editsWaitingContext = existing.status !== 'waiting'
        || updates.status !== undefined
        || updates.waitingFor !== undefined
        || updates.followUpAt !== undefined
        || updates.followUpChannel !== undefined
        || updates.comment !== undefined;
      if (editsWaitingContext && !isNonEmptyString(effectiveComment)) {
        return jsonResponse(400, { error: WAITING_FIELDS_ERROR });
      }
    }

    // requiredLinkName validation: cannot mark done if requiredLinkName is set but link is empty
    if (updates.status === 'done') {
      const completedAt = new Date().toISOString();
      const taskData = { ...existing, ...updates };
      // A sponsored-post schedule closed with a skip-closure note ("not
      // sponsored this week") while the materials are approved is the same
      // repeat of the Astronomer #303 miss as skipping it (t3009u).
      if (scheduleTaskSlot(existing.templateTaskRef) && taskHasAllowedSkipClosure(taskData)) {
        const approvedRef = await approvedSponsorMaterialsRef(client, existing);
        if (approvedRef) {
          return jsonResponse(400, { error: sponsorPostCloseRefusal(existing.templateTaskRef, approvedRef) });
        }
      }
      const effectiveRequiredLinkName = (updates.requiredLinkName !== undefined ? updates.requiredLinkName : existing.requiredLinkName) as string | undefined;
      const effectiveLink = (updates.link !== undefined ? updates.link : existing.link) as string | undefined;
      if (
        effectiveRequiredLinkName
        && !effectiveLink
        && isNonEmptyString(taskData.cardId)
      ) {
        const cardLinkUrl = await resolveCardLinkForTask(client, taskData.cardId, effectiveRequiredLinkName);
        if (cardLinkUrl) {
          updates.link = cardLinkUrl;
          taskData.link = cardLinkUrl;
        }
      }
      const resolvedLink = (updates.link !== undefined ? updates.link : existing.link) as string | undefined;
      if (
        effectiveRequiredLinkName
        && !resolvedLink
        && !skipClosureSuppresses(taskData, 'requiredLink', effectiveRequiredLinkName)
      ) {
        return jsonResponse(400, { error: `Cannot mark task as done: required link '${effectiveRequiredLinkName}' is not filled` });
      }

      // requiresFile validation: cannot mark done if requiresFile is true and no files uploaded
      const effectiveRequiresFile = (updates.requiresFile !== undefined ? updates.requiresFile : existing.requiresFile) as boolean | undefined;
      if (effectiveRequiresFile && !skipClosureSuppresses(taskData, 'file')) {
        const files = await listFilesByTask(client, id);
        if (files.length === 0) {
          return jsonResponse(400, { error: 'Cannot mark task as done: required file has not been uploaded' });
        }
      }

      const calendarInviteError = existing.status === 'done'
        ? null
        : await validateCalendarInviteRequirement(client, taskData);
      if (calendarInviteError) {
        return jsonResponse(400, { error: calendarInviteError });
      }

      const linkedCardError = existing.status === 'done'
        ? null
        : await validateLinkedCardRequirement(client, taskData);
      if (linkedCardError) {
        return jsonResponse(400, { error: linkedCardError, code: 'linked-card-required' });
      }

      const cardLinkError = await validateRequiredCardLinks(client, taskData);
      if (cardLinkError) {
        return jsonResponse(400, { error: cardLinkError });
      }

      const proofError = await validateDoneProof(client, id, existing, updates);
      if (proofError) {
        return jsonResponse(400, { error: proofError });
      }
      if (existing.status !== 'done') await recordSowOnDeal(client, existing, updates, actor.id);

      if (existing.status !== 'done') {
        const qnaError = await closeQnaOnDone(client, taskData);
        if (qnaError) return jsonResponse(qnaError.statusCode, { error: qnaError.error });
      }

      updates.completedAt = completedAt;
      const actorId = actor.id;
      if (actorId) updates.completedBy = actorId;
      if (existing.status !== 'done') {
        historyEvents.push(makeTaskHistoryEvent('completed', existing, {
          actorId: actorId || undefined,
          note: checklistOverrideNote(openChecklistItems, forceReason)
            || (isNonEmptyString(updates.comment) ? String(updates.comment) : undefined),
          createdAt: completedAt,
        }));
      }
    } else if (
      existing.status === 'done'
      && (updates.status === 'todo' || updates.status === 'waiting')
    ) {
      historyEvents.push(makeTaskHistoryEvent('reopened', existing, {
        actorId: actor.id || undefined,
      }));
      updates.completedAt = null;
      updates.completedBy = null;
    }

    // `comment` appends to the notes log instead of overwriting it: the
    // pre-existing comment becomes the first log entry, so no note is lost.
    if (updates.comment !== undefined && isNonEmptyString(updates.comment)) {
      const log = [...(existing.notesLog || [])];
      if (log.length === 0 && isNonEmptyString(existing.comment)) {
        log.push({
          id: crypto.randomUUID(),
          text: String(existing.comment).trim(),
          ...(isNonEmptyString(existing.createdBy) ? { authorId: String(existing.createdBy).trim() } : {}),
          createdAt: existing.updatedAt,
        });
      }
      log.push({
        id: crypto.randomUUID(),
        text: String(updates.comment).trim(),
        ...(actor.id ? { authorId: actor.id } : {}),
        createdAt: new Date().toISOString(),
      });
      updates.notesLog = log;
    }

    const updated = await updateTask(client, id, {
      currentTask: existing,
      expectedVersion,
      patch: updates,
      historyEvents,
      actorId: actor.id || undefined,
      triggerKind: updates.status === 'done'
        ? 'task-completed'
        : updates.status === 'todo' || updates.status === 'waiting'
          ? 'task-reopened'
          : 'task-updated',
    });

    // Dependents follow the same offset when this Task's date or moment
    // moves: dates shift by whole days, set moments by milliseconds.
    let rescheduled: string[] = [];
    const dateMoved = typeof updates.date === 'string' && updates.date !== existing.date;
    const momentMoved = typeof updates.notBeforeAt === 'string' && updates.notBeforeAt !== existing.notBeforeAt;
    if ((dateMoved || momentMoved) && typeof updated.cardId === 'string' && updated.cardId) {
      const dayShift = dateMoved
        ? Math.round((Date.parse(String(updates.date)) - Date.parse(existing.date)) / 86400000)
        : 0;
      const momentShift = momentMoved && typeof existing.notBeforeAt === 'string'
        ? Date.parse(String(updates.notBeforeAt)) - Date.parse(existing.notBeforeAt)
        : null;
      if ((Number.isFinite(dayShift) && dayShift !== 0) || (momentShift !== null && Number.isFinite(momentShift) && momentShift !== 0)) {
        rescheduled = await rescheduleDependents(client, updated, {
          dateDeltaDays: Number.isFinite(dayShift) ? dayShift : 0,
          momentDeltaMs: momentShift,
        }, actor.id || undefined);
      }
    }

    const projected = await projectWithPrerequisites(client, updated);
    return jsonResponse(200, rescheduled.length > 0 ? { ...projected, rescheduled } : projected);
  }

  // DELETE /api/tasks/:id — Delete a task
  if (method === 'DELETE' && reqPath.startsWith('/api/tasks/')) {
    const id = extractTaskId(reqPath);
    if (!id) {
      return jsonResponse(404, { error: 'Not found' });
    }
    // Deletion is administration, not execution: an operator may not delete
    // their own, a teammate's, or an unassigned Task.
    const deleteActor = await resolveInteractiveActor(client, event, 'work-write');
    if (!deleteActor.ok) return deleteActor.response;
    if (!deleteActor.actor.testBypass && !deleteActor.actor.isAdmin) {
      return workAdminForbidden('Deleting a Task requires an admin');
    }
    const body = parseBody(event);
    if (!body) return jsonResponse(400, { error: 'Request body is required' });
    const preconditionError = expectedVersionError(body);
    if (preconditionError) return jsonResponse(400, { error: preconditionError });
    await deleteTask(
      client,
      id,
      body.expectedVersion as number,
      deleteActor.actor.id || undefined,
    );
    return {
      statusCode: 204,
      headers: JSON_HEADERS,
      body: '',
    };
  }
  return null;
}
