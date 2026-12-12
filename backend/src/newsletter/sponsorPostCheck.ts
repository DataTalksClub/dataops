/**
 * Sponsored-post check (t3009u): as soon as the sponsor materials are approved
 * («как материалы согласовали»), the sponsored LinkedIn and X posts are
 * scheduled in Typefully (set 182343) — the check automation alerts Orin when
 * they are not, before the newsletter send day and until they are scheduled.
 *
 * Pure slot evaluation lives in ./sponsorSocialSchedule.ts; this module runs
 * the daily pass: one urgent Task per issue and send day for Orin plus a
 * single email, closed automatically once the posts are scheduled. It never
 * sends sponsor email. Side-effect shape mirrors ./sendGateAlerts.ts.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { createTask, getTaskConsistent, listTasksByCardConsistent, updateTask } from '../db/tasks';
import { getUsersByNormalizedEmail } from '../db/users';
import { listNewsletterIssues, type NewsletterIssue } from '../db/newsletterIssues';
import { OPERATIONS_SENDER } from '../identity/operatingIdentities';
import { deliverRenderedEmail } from '../sponsorDocs/emailDelivery';
import { berlinDate } from '../sponsorFinance/core';
import { makeTaskHistoryEvent } from '../routes/taskValidation';
import type { Task } from '../types';
import { publicOrigin } from './draftApproval';
import { gateIssueLabel } from './sendGates';
import {
  SPONSOR_TYPEFULLY_SET,
  unscheduledSponsorPostSlots,
  type SponsorPostSlotState,
} from './sponsorSocialSchedule';

export const SPONSOR_POST_CHECK_ACTOR = 'system:newsletter-sponsor-posts';
export const SPONSOR_POST_CHECK_TAGS = ['newsletter-sponsor-posts'] as const;
/** Runbook for scheduling the sponsored posts. */
export const SPONSOR_POST_CHECK_SOP_ID = 'sop.social-media.typefully.create-sponsored-partner-posts';

export interface SponsorPostEmail {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  taskId: string;
}

export type SponsorPostEmailSender = (client: DynamoDBDocumentClient, email: SponsorPostEmail) => Promise<{ sent: boolean; reason?: string }>;

const deliverCheckEmail: SponsorPostEmailSender = async (client, email) => {
  const delivery = await deliverRenderedEmail(client, {
    draft: { subject: email.subject, body: email.body },
    recipients: email.to,
    cc: email.cc ?? [],
    exactCc: true,
    taskId: email.taskId,
  });
  return delivery.state === 'sent'
    ? { sent: true }
    : { sent: false, reason: delivery.state || delivery.reason || delivery.message };
};

async function resolveOrinUserId(client: DynamoDBDocumentClient): Promise<string | null> {
  const users = (await getUsersByNormalizedEmail(client, OPERATIONS_SENDER)).filter((user) => user.disabled !== true);
  if (users.length !== 1) {
    console.error(`newsletter_sponsor_post_check_skipped: assignee ${OPERATIONS_SENDER} resolves to ${users.length} active users`);
    return null;
  }
  return users[0].id;
}

const checkTaskId = (issueId: string, sendDay: string): string => `newsletter-sponsor-posts-${issueId}-${sendDay}`;

const cardLink = (cardId: string): string => `${publicOrigin()}/cards?cardId=${encodeURIComponent(cardId)}`;

function slotLines(slots: SponsorPostSlotState[]): string {
  return slots.map((state) => {
    const label = state.slot === 'secondary' ? 'Secondary slot' : 'Main slot';
    return `${label}: materials approved, still to schedule: ${state.openScheduleRefs.join(', ')}`;
  }).join('\n');
}

function checkComment(issue: NewsletterIssue, slots: SponsorPostSlotState[], cardId: string): string {
  return [
    `Sponsor materials for ${gateIssueLabel(issue)} are approved («как материалы согласовали») but the sponsored posts are not scheduled yet:`,
    '',
    slotLines(slots),
    '',
    `Schedule them now in Typefully (set ${SPONSOR_TYPEFULLY_SET}), for a slot in the newsletter week where possible. Do not wait for the send.`,
    `Card: ${cardLink(cardId)}`,
  ].join('\n');
}

interface CheckTaskSync {
  taskId: string;
  created: boolean;
  reopened: boolean;
  closed: boolean;
}

async function closeOpenCheckTask(client: DynamoDBDocumentClient, taskId: string, note: string): Promise<boolean> {
  const existing = await getTaskConsistent(client, taskId);
  if (!existing || (existing.status !== 'todo' && existing.status !== 'waiting')) return false;
  await updateTask(client, existing.id, {
    currentTask: existing,
    expectedVersion: existing.version,
    actorId: SPONSOR_POST_CHECK_ACTOR,
    triggerKind: 'newsletter-sponsor-posts-secured',
    patch: { status: 'done', completedBy: SPONSOR_POST_CHECK_ACTOR, comment: note },
    historyEvents: [makeTaskHistoryEvent('completed', existing, { actorId: SPONSOR_POST_CHECK_ACTOR, note })],
  });
  return true;
}

async function syncCheckTask(
  client: DynamoDBDocumentClient,
  options: {
    id: string;
    issue: NewsletterIssue;
    sendDay: string;
    today: string;
    slots: SponsorPostSlotState[];
    cardId: string;
    orinUserId: string | null;
  },
): Promise<CheckTaskSync> {
  const key = `sponsor-posts:${options.issue.id}:${options.sendDay}`;
  const description = `Sponsor posts not scheduled for ${gateIssueLabel(options.issue)} (materials approved)`;
  const comment = checkComment(options.issue, options.slots, options.cardId);
  const existing = await getTaskConsistent(client, options.id);
  if (!existing) {
    await createTask(client, {
      id: options.id,
      description,
      date: options.today,
      status: 'todo',
      ...(options.orinUserId ? { assigneeId: options.orinUserId } : {}),
      createdBy: SPONSOR_POST_CHECK_ACTOR,
      source: SPONSOR_POST_CHECK_ACTOR,
      tags: [...SPONSOR_POST_CHECK_TAGS],
      link: cardLink(options.cardId),
      comment,
      isMilestone: true,
      instructionDocId: SPONSOR_POST_CHECK_SOP_ID,
      newsletterSendGateKey: key,
    }, { actorId: SPONSOR_POST_CHECK_ACTOR, triggerKind: 'newsletter-sponsor-posts' });
    return { taskId: options.id, created: true, reopened: false, closed: false };
  }
  if (existing.status === 'done' || existing.status === 'skipped' || existing.newsletterSendGateKey !== key) {
    const updated = await updateTask(client, existing.id, {
      currentTask: existing,
      expectedVersion: existing.version,
      actorId: SPONSOR_POST_CHECK_ACTOR,
      triggerKind: 'newsletter-sponsor-posts',
      patch: {
        status: 'todo',
        date: options.today,
        description,
        comment,
        completedAt: null,
        completedBy: null,
        skippedAt: null,
        skippedBy: null,
        skipReason: null,
        newsletterSendGateKey: key,
      },
      historyEvents: [makeTaskHistoryEvent('reopened', existing, { actorId: SPONSOR_POST_CHECK_ACTOR, followUpAt: options.today, note: comment })],
    });
    return { taskId: updated.id, created: false, reopened: true, closed: false };
  }
  return { taskId: existing.id, created: false, reopened: false, closed: false };
}

async function markEmailed(client: DynamoDBDocumentClient, taskId: string): Promise<void> {
  const task = await getTaskConsistent(client, taskId);
  if (!task || (task.status !== 'todo' && task.status !== 'waiting')) return;
  await updateTask(client, task.id, {
    currentTask: task,
    expectedVersion: task.version,
    actorId: SPONSOR_POST_CHECK_ACTOR,
    triggerKind: 'newsletter-sponsor-posts-emailed',
    patch: { newsletterSendGateEmailedAt: new Date().toISOString() } as Partial<Task> as Record<string, unknown>,
  }).catch((error) => {
    console.error(`newsletter_sponsor_post_email_marker_failed task ${taskId}: ${(error as Error).message}`);
  });
}

async function sendOnce(
  client: DynamoDBDocumentClient,
  task: Task | null,
  taskId: string,
  email: Omit<SponsorPostEmail, 'taskId'>,
  sendEmail: SponsorPostEmailSender,
): Promise<boolean> {
  if (task && typeof task.newsletterSendGateEmailedAt === 'string' && task.newsletterSendGateEmailedAt) return false;
  const result = await sendEmail(client, { ...email, taskId });
  if (result.sent) await markEmailed(client, taskId);
  else console.error(`newsletter_sponsor_post_email_failed task ${taskId}: ${result.reason || 'unknown'}`);
  return result.sent;
}

export interface SponsorPostCheckIssue {
  issueId: string;
  label: string;
  sendDay: string;
  slots: SponsorPostSlotState[];
  taskId: string | null;
  emailed: boolean;
}

export interface SponsorPostCheckResult {
  today: string;
  issues: SponsorPostCheckIssue[];
  tasksSynced: number;
  emailsSent: number;
  failures: string[];
  summary: string;
}

const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * One daily pass: for every active weekly or stand-alone issue with a Card,
 * flag slots whose sponsor materials are approved but whose sponsored posts
 * are not scheduled yet. Runs every day (not only on gates) so the alert
 * lands before the send day and repeats — without re-emailing — until the
 * posts are scheduled.
 */
export async function runNewsletterSponsorPostCheck(
  client: DynamoDBDocumentClient,
  now: Date = new Date(),
  deps: { sendEmail?: SponsorPostEmailSender } = {},
): Promise<SponsorPostCheckResult> {
  const sendEmail = deps.sendEmail || deliverCheckEmail;
  const today = berlinDate(now);
  const result: SponsorPostCheckResult = { today, issues: [], tasksSynced: 0, emailsSent: 0, failures: [], summary: '' };
  const issues = await listNewsletterIssues(client, addDays(today, -30), addDays(today, 14));
  const orinUserId = await resolveOrinUserId(client);
  for (const issue of issues) {
    if (issue.kind !== 'weekly' && issue.kind !== 'standalone') continue;
    if (issue.status === 'cancelled' || issue.status === 'sent' || !issue.cardId) continue;
    const sendDay = issue.publicationDate;
    const taskId = checkTaskId(issue.id, sendDay);
    try {
      const tasks = await listTasksByCardConsistent(client, issue.cardId);
      const slots = unscheduledSponsorPostSlots(tasks);
      if (!slots.length) {
        const closed = await closeOpenCheckTask(client, taskId, `Sponsor posts for the ${sendDay} send are scheduled.`);
        result.tasksSynced += closed ? 1 : 0;
        result.issues.push({ issueId: issue.id, label: gateIssueLabel(issue), sendDay, slots: [], taskId: null, emailed: false });
        continue;
      }
      const sync = await syncCheckTask(client, {
        id: taskId, issue, sendDay, today, slots, cardId: issue.cardId, orinUserId,
      });
      result.tasksSynced += sync.created || sync.reopened ? 1 : 0;
      const task = await getTaskConsistent(client, sync.taskId);
      const emailed = await sendOnce(client, task, sync.taskId, {
        to: [OPERATIONS_SENDER],
        subject: `Sponsor posts not scheduled: ${gateIssueLabel(issue)}`,
        body: checkComment(issue, slots, issue.cardId),
      }, sendEmail);
      if (emailed) result.emailsSent += 1;
      result.issues.push({ issueId: issue.id, label: gateIssueLabel(issue), sendDay, slots, taskId: sync.taskId, emailed });
    } catch (error) {
      result.failures.push(`sponsor-post check for issue ${issue.id} failed: ${(error as Error).message}`);
    }
  }
  const flagged = result.issues.filter((item) => item.slots.length > 0).length;
  result.summary = `sponsor-post check for ${today}: ${flagged} issue${flagged === 1 ? '' : 's'} with approved materials and unscheduled posts, ${result.emailsSent} email${result.emailsSent === 1 ? '' : 's'} sent`
    + (result.failures.length ? `, ${result.failures.length} failure${result.failures.length === 1 ? '' : 's'}` : '');
  return result;
}
