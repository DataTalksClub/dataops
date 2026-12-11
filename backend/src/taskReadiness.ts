import { todayIn } from './relativeDates';
import type { Task } from './types';

/**
 * When an open Task is due and when it is deferred, as the ready list reads
 * it. This is the web queue's rule (`frontend/src/core/task-attention.js`)
 * on the server; `tests/api-tasks-ready.test.ts` keeps the two in step.
 */

const dayOf = (value: unknown): string => String(value || '').slice(0, 10);

function hasFollowUp(task: Pick<Task, 'status' | 'waitingFor' | 'followUpAt'>): boolean {
  return task.status === 'waiting' || Boolean(task.waitingFor) || Boolean(task.followUpAt);
}

/**
 * The day an open Task next needs action: a waiting Task's follow-up day
 * (timestamps belong to their Europe/Berlin day), any other Task's due date.
 */
export function taskAttentionDay(task: Pick<Task, 'status' | 'waitingFor' | 'followUpAt' | 'date'>): string {
  if (!hasFollowUp(task)) return dayOf(task.date);
  const value = task.followUpAt;
  if (!value || /^\d{4}-\d{2}-\d{2}$/.test(value)) return dayOf(value);
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) ? todayIn('Europe/Berlin', instant) : '';
}

/**
 * Snoozed, following up later, or timed for a later moment. Waiting and
 * snooze dates resume on their calendar day; `notBeforeAt` is an exact
 * moment.
 */
export function isTaskDeferred(
  task: Pick<Task, 'status' | 'waitingFor' | 'followUpAt' | 'snoozedUntil' | 'notBeforeAt' | 'date'>,
  today: string,
  nowMs: number,
): boolean {
  return dayOf(task.snoozedUntil) > today
    || (hasFollowUp(task) && taskAttentionDay(task) > today)
    || (task.notBeforeAt ? Date.parse(task.notBeforeAt) > nowMs : false);
}

/**
 * Due now: open, not deferred, and either waiting on a follow-up that has
 * come due, or a to-do whose date has arrived. A to-do scheduled for a later
 * day is not due yet, whatever its prerequisites say.
 */
export function isTaskDue(
  task: Pick<Task, 'status' | 'waitingFor' | 'followUpAt' | 'snoozedUntil' | 'notBeforeAt' | 'date'>,
  today: string,
  nowMs: number,
): boolean {
  if (task.status !== 'todo' && task.status !== 'waiting') return false;
  if (isTaskDeferred(task, today, nowMs)) return false;
  return task.status === 'waiting' || dayOf(task.date) <= today;
}

/**
 * The web queue's urgency segment for a Task that `isTaskDue` accepted:
 * overdue, a follow-up that has come due, due today, or (only for a waiting
 * Task without a follow-up date) open.
 */
export function dueSegment(
  task: Pick<Task, 'status' | 'waitingFor' | 'followUpAt' | 'date'>,
  today: string,
): 'overdue' | 'follow-up' | 'today' | 'open' {
  if (hasFollowUp(task)) {
    const followUp = taskAttentionDay(task);
    return followUp && followUp <= today ? 'follow-up' : 'open';
  }
  const due = dayOf(task.date);
  if (due && due < today) return 'overdue';
  if (due === today) return 'today';
  return 'open';
}

/** Most urgent first; `open` can only be a waiting Task with no follow-up date. */
export const DUE_SEGMENT_ORDER: ReadonlyArray<ReturnType<typeof dueSegment>> = ['overdue', 'follow-up', 'today', 'open'];
