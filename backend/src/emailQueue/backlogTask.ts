/**
 * One actionable Task for Orin while the email outbox owes mail.
 *
 * The Task is derived from the queue, never written by hand: it is `todo`
 * today when approved mail is waiting for its slot or something cannot go
 * out, it is dated to the next Berlin send day when the daily cap pushes the
 * backlog past today, and it is completed when the backlog has drained. It
 * only changes when that derived state changes, so a person's own note,
 * assignee or waiting state on the Task is left alone in between.
 */
import { getTaskConsistent, TaskVersionConflictError, updateTask, createTask } from '../db/tasks';
import { getUsersByNormalizedEmail } from '../db/users';
import { OPERATIONS_SENDER } from '../identity/operatingIdentities';
import { makeTaskHistoryEvent } from '../routes/taskValidation';
import type { Task } from '../types';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { ATTENTION_STATUSES, SENDABLE_STATUSES, berlinDay, type EmailQueueItem, type PlannedSend } from './model';

export const OUTBOX_BACKLOG_TASK_ID = 'email-outbox-backlog';
export const OUTBOX_BACKLOG_TAGS = ['email-outbox', 'send-backlog'] as const;
export const OUTBOX_BACKLOG_ACTOR = 'system:email-outbox';
export const OUTBOX_BACKLOG_LINK = '/email-queue';

type BacklogState =
  | { kind: 'none'; key: 'none' }
  | { kind: 'due'; key: string; waiting: number; attention: number; nextDate: string }
  | { kind: 'later'; key: string; waiting: number; attention: number; nextDate: string };

/**
 * What the backlog Task should say now. `sendable` are approved items with a
 * planned send day; an item a person put on hold is not sendable.
 */
export function backlogState(
  items: EmailQueueItem[],
  plan: Map<string, PlannedSend>,
  today: string,
): BacklogState {
  const attention = items.filter((item) => ATTENTION_STATUSES.has(item.status)).length;
  const waiting = items.filter((item) => item.status === 'scheduled' && plan.has(item.id));
  if (waiting.length === 0 && attention === 0) return { kind: 'none', key: 'none' };
  const due = waiting.filter((item) => (plan.get(item.id)?.sendDate ?? today) <= today).length;
  const nextDate = waiting.map((item) => plan.get(item.id)!.sendDate).sort()[0] ?? today;
  if (due > 0 || attention > 0) {
    return { kind: 'due', key: `due:${today}:${due}:${attention}`, waiting: due, attention, nextDate: today };
  }
  return { kind: 'later', key: `later:${nextDate}:${waiting.length}`, waiting: waiting.length, attention, nextDate };
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function taskText(state: Exclude<BacklogState, { kind: 'none' }>): { description: string; comment: string } {
  const attention = state.attention > 0 ? ` ${plural(state.attention, 'item')} cannot go out and need attention.` : '';
  if (state.kind === 'due') {
    return {
      description: `Send ${plural(state.waiting, 'approved email')} waiting in the email outbox${state.attention ? `; ${state.attention} blocked` : ''}`,
      comment: [
        `${plural(state.waiting, 'approved email')} can go out today. Open the email queue and run the send.`,
        ...(state.attention ? [`${plural(state.attention, 'item')} failed, are blocked or have an unknown result; reconcile them before retrying.`] : []),
      ].join(' '),
    };
  }
  return {
    description: `Email outbox: ${plural(state.waiting, 'approved email')} paced to ${state.nextDate}${state.attention ? `; ${state.attention} blocked` : ''}`,
    comment: `The daily send cap is used up for today. The next email goes out on ${state.nextDate} (Europe/Berlin); no action is needed before then.`,
  };
}

/**
 * Bring the backlog Task in line with the queue. Returns the Task's id, or
 * null when the queue owes nothing and no Task exists. Drains that overlap
 * reach the Task at once, so a write can meet another drain's: on a version
 * conflict the Task is read again and the sync starts over, up to three times.
 */
export async function syncOutboxBacklogTask(
  client: DynamoDBDocumentClient,
  view: { items: EmailQueueItem[]; plan: Map<string, PlannedSend>; now: Date },
): Promise<{ taskId: string; status: string; date: string; description: string } | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await syncOutboxBacklogTaskOnce(client, view);
    } catch (error) {
      if (!(error instanceof TaskVersionConflictError) || attempt === 2) throw error;
    }
  }
}

async function syncOutboxBacklogTaskOnce(
  client: DynamoDBDocumentClient,
  view: { items: EmailQueueItem[]; plan: Map<string, PlannedSend>; now: Date },
): Promise<{ taskId: string; status: string; date: string; description: string } | null> {
  const today = berlinDay(view.now);
  const state = backlogState(view.items, view.plan, today);
  const existing = await getTaskConsistent(client, OUTBOX_BACKLOG_TASK_ID);
  if (state.kind === 'none') {
    if (existing && (existing.status === 'todo' || existing.status === 'waiting')) {
      await closeTask(client, existing, today, 'The email outbox backlog is clear; nothing is waiting.');
    }
    return null;
  }
  const text = taskText(state);
  if (!existing) {
    const users = (await getUsersByNormalizedEmail(client, OPERATIONS_SENDER)).filter((user) => user.disabled !== true);
    if (users.length !== 1) {
      // Loud: without exactly one active Orin the backlog has nobody to act on it.
      console.error(`email_outbox_backlog_task_skipped: assignee ${OPERATIONS_SENDER} resolves to ${users.length} active users`);
      return null;
    }
    await createTask(client, {
      id: OUTBOX_BACKLOG_TASK_ID,
      description: text.description,
      date: state.nextDate,
      status: 'todo',
      assigneeId: users[0].id,
      assignee: users[0].name || users[0].email,
      createdBy: OUTBOX_BACKLOG_ACTOR,
      source: OUTBOX_BACKLOG_ACTOR,
      tags: [...OUTBOX_BACKLOG_TAGS],
      link: OUTBOX_BACKLOG_LINK,
      comment: text.comment,
      outboxBacklogState: state.key,
    }, { actorId: OUTBOX_BACKLOG_ACTOR, triggerKind: 'email-outbox-backlog' });
    return { taskId: OUTBOX_BACKLOG_TASK_ID, status: 'todo', date: state.nextDate, description: text.description };
  }
  // Unchanged derived state: leave whatever the assignee did with the Task.
  if (existing.outboxBacklogState === state.key && existing.status !== 'done' && existing.status !== 'skipped') {
    return { taskId: existing.id, status: existing.status, date: existing.date, description: existing.description };
  }
  const updated = await updateTask(client, existing.id, {
    currentTask: existing,
    expectedVersion: existing.version,
    actorId: OUTBOX_BACKLOG_ACTOR,
    triggerKind: 'email-outbox-backlog',
    patch: {
      status: 'todo',
      date: state.nextDate,
      description: text.description,
      comment: text.comment,
      ...(existing.status === 'done' || existing.status === 'skipped' ? { completedAt: null, completedBy: null, skippedAt: null, skippedBy: null, skipReason: null } : {}),
      outboxBacklogState: state.key,
    },
    historyEvents: [makeTaskHistoryEvent(existing.status === 'done' || existing.status === 'skipped' ? 'reopened' : 'scheduled', existing, {
      actorId: OUTBOX_BACKLOG_ACTOR,
      followUpAt: state.nextDate,
      note: text.comment,
    })],
  });
  return { taskId: updated.id, status: updated.status, date: updated.date, description: updated.description };
}

async function closeTask(client: DynamoDBDocumentClient, task: Task, today: string, note: string): Promise<void> {
  await updateTask(client, task.id, {
    currentTask: task,
    expectedVersion: task.version,
    actorId: OUTBOX_BACKLOG_ACTOR,
    triggerKind: 'email-outbox-backlog',
    patch: { status: 'done', completedBy: OUTBOX_BACKLOG_ACTOR, comment: note, outboxBacklogState: 'drained' },
    historyEvents: [makeTaskHistoryEvent('completed', task, { actorId: OUTBOX_BACKLOG_ACTOR, note })],
  });
}
