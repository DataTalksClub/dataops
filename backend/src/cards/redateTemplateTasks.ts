import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { listTasksByCardConsistent, updateTask } from '../db/tasks';
import { addDays, isCalendarDate } from '../relativeDates';
import { makeTaskHistoryEvent } from '../routes/taskValidation';
import { dateFromTemplateOffset } from '../templates/cardTemplateProjection';
import type { Card, Task } from '../types';

const OPEN_STATUSES = new Set(['todo', 'waiting']);

export interface RedateTaskChange {
  taskId: string;
  description: string;
  status: string;
  templateTaskRef?: string;
  /** Absent for hand-owned Tasks shifted by the anchor delta. */
  templateOffsetDays?: number;
  from: string;
  to: string;
}

export interface RedateCardTasksResult {
  cardId: string;
  anchorDate: string | null;
  dryRun: boolean;
  changes: RedateTaskChange[];
  updatedCount: number;
}

function isEndAnchored(task: Task): boolean {
  const anchor = (task as { templateAnchor?: string }).templateAnchor
    ?? task.templateDefinitionSnapshot?.templateAnchor;
  return anchor === 'end';
}

/**
 * Whole-day shift between two Card anchors, or null when the move carries
 * no shift (missing or unchanged anchor). Civil dates only: rescheduling a
 * Card by N days shifts its dependent Tasks by the same N days.
 */
export function anchorShiftDays(
  previousAnchorDate: string | null | undefined,
  anchorDate: string | null | undefined,
): number | null {
  const from = typeof previousAnchorDate === 'string' ? previousAnchorDate.slice(0, 10) : '';
  const to = typeof anchorDate === 'string' ? anchorDate.slice(0, 10) : '';
  if (!isCalendarDate(from) || !isCalendarDate(to) || from === to) return null;
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

/**
 * Re-date open (`todo` and `waiting`) start-anchored Template Tasks on a Card
 * to `card.anchorDate + templateOffsetDays`. Open hand-owned Tasks (no
 * template offset) shift by the anchor delta instead, so rescheduling a Card
 * moves its dependent Tasks with it and no per-Task edits are needed — but
 * only when the previous anchor is known. Done and skipped Tasks keep their
 * existing dates, and end-anchored (publication) Tasks stay pinned to the
 * release date.
 */
export async function redateCardTemplateTasks(
  client: DynamoDBDocumentClient,
  card: Card,
  options: { dryRun?: boolean; actorId?: string; reason?: string; previousAnchorDate?: string | null } = {},
): Promise<RedateCardTasksResult> {
  const dryRun = options.dryRun === true;
  if (!card.anchorDate) {
    return { cardId: card.id, anchorDate: null, dryRun, changes: [], updatedCount: 0 };
  }
  const anchorDate = card.anchorDate.slice(0, 10);
  const previousAnchorDate = typeof options.previousAnchorDate === 'string'
    ? options.previousAnchorDate.slice(0, 10)
    : null;
  const delta = anchorShiftDays(previousAnchorDate, anchorDate);
  const tasks = await listTasksByCardConsistent(client, card.id);
  const changes: RedateTaskChange[] = [];
  let updatedCount = 0;

  for (const task of tasks) {
    if (task.adoptedSponsorDealId) continue;
    if (!OPEN_STATUSES.has(task.status)) continue;
    if (isEndAnchored(task)) continue;
    let to: string;
    let templateOffsetDays: number | undefined;
    let defaultNote: string;
    if (typeof task.templateOffsetDays === 'number') {
      templateOffsetDays = task.templateOffsetDays;
      to = dateFromTemplateOffset(anchorDate, task.templateOffsetDays);
      const offsetLabel = task.templateOffsetDays >= 0
        ? `+${task.templateOffsetDays}`
        : String(task.templateOffsetDays);
      defaultNote = `Re-dated to Card anchor ${anchorDate} (${offsetLabel}d): ${task.date} -> ${to}`;
    } else {
      if (delta === null || delta === 0 || !isCalendarDate(task.date)) continue;
      to = addDays(task.date, delta);
      const deltaLabel = delta >= 0 ? `+${delta}` : String(delta);
      defaultNote = `Card anchor moved ${previousAnchorDate} -> ${anchorDate} (${deltaLabel}d): ${task.date} -> ${to}`;
    }
    if (task.date === to) continue;

    changes.push({
      taskId: task.id,
      description: task.description,
      status: task.status,
      ...(task.templateTaskRef ? { templateTaskRef: task.templateTaskRef } : {}),
      ...(templateOffsetDays !== undefined ? { templateOffsetDays } : {}),
      from: task.date,
      to,
    });

    if (!dryRun) {
      const note = options.reason || defaultNote;
      await updateTask(client, task.id, {
        expectedVersion: task.version,
        currentTask: task,
        patch: {
          date: to,
          ...(task.templateDefinitionSnapshot
            ? { templateDefinitionSnapshot: { ...task.templateDefinitionSnapshot, date: to } }
            : {}),
        },
        ...(options.actorId ? { actorId: options.actorId } : {}),
        historyEvents: [
          makeTaskHistoryEvent('scheduled', task, {
            ...(options.actorId ? { actorId: options.actorId } : {}),
            createdAt: new Date().toISOString(),
            note,
          }),
        ],
        triggerKind: 'task-scheduled',
      });
      updatedCount += 1;
    }
  }

  return { cardId: card.id, anchorDate, dryRun, changes, updatedCount };
}
