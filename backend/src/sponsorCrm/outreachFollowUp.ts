/**
 * Automatic CRM follow-up Tasks for qualified sent sponsorship outreach.
 *
 * Follows `sop.sales.crm.adding-deals-in-crm-table`:
 * - One owned `sponsor-company` Task per active unaccepted opportunity/thread
 *   (or `sponsor-deal` only when explicitly linked to an `agreed` deal).
 * - Due after 5 working days (Mon–Fri) from the actual sent proposal date
 *   (Europe/Berlin civil date), unless an intentional follow-up / prospect
 *   date was provided.
 * - Never triggers on unclassified routine mail, billing/invoices/payments,
 *   bounced mail, or unsent drafts.
 * - Respects do-not-contact, snooze rules (including the two-nudge snooze
 *   threshold), existing waiting/intentional dates, and unrelated tasks.
 * - Never opens a deal and never sends any mail.
 * - Retry- and concurrency-safe via a conditional claim row in
 *   `TABLE_SPONSOR_CRM` committed atomically with the Task in `TABLE_TASKS`.
 */
import { createHash } from 'crypto';
import { GetCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { TABLE_SPONSOR_CRM, TABLE_TASKS } from '../db/tableNames';
import { getTaskConsistent, listTasksByStatus, updateTask } from '../db/tasks';
import { transactWrite } from '../db/transactWrite';
import { loadAssignmentPolicy } from '../db/workspaceSettings';
import type { CrmRecord } from '../db/sponsorCrm';
import { addDays, isCalendarDate, todayIn } from '../relativeDates';
import { makeTaskHistoryEvent } from '../routes/taskValidation';
import type { Task, TaskSubject } from '../types';

export const OUTREACH_FOLLOWUP_SOURCE = 'sponsor-outreach-followup';
export const OUTREACH_FOLLOWUP_TAGS = ['sponsor-outreach', 'follow-up'] as const;
export const OUTREACH_FOLLOWUP_INSTRUCTION_DOC_ID = 'sop.sales.crm.adding-deals-in-crm-table';
export const OUTREACH_FOLLOWUP_ACTOR = 'system:sponsor-outreach';
export const OUTREACH_WORKING_DAYS = 5;
export const REPLY_REVIEW_WORKING_DAYS = 1;

export const QUALIFIED_OUTREACH_CLASSIFICATIONS = new Set([
  'sponsorship-outreach',
  'sponsorship-proposal',
  'sponsor-outreach',
  'proposal',
  'outreach',
  'nudge',
]);

export const EXCLUDED_OUTREACH_CLASSIFICATIONS = new Set([
  'billing',
  'invoice',
  'payment',
  'receipt',
  'routine',
  'admin',
  'delivery',
  'newsletter',
  'support',
  'logistics',
  'bounce',
  'other',
]);

const WORK_MAILBOX_DOMAIN = '@datatalks.club';
const BOUNCE_PATTERN = /\b(550\s+5\.\d+\.\d+|delivery status notification|address not found|mail delivery subsystem|undeliverable|inbox inactive|bounced)\b/i;
const BILLING_PATTERN = /\b(invoice\s*#?\d*|payment\s+(received|confirmed|reminder|due|link)|remittance|receipt|vat\s+id|billing\s+details|bank\s+transfer|credit\s+note|purchase\s+order|po\s*#)\b/i;
const SPONSORSHIP_OUTREACH_PATTERN = /\b(sponsor(?:ship|ing|ed)?|media\s+kit|rate\s+card|sponsorship\s+proposal|proposal|zoomcamp\s+20\d{2}|workshop\s+sponsor|newsletter\s+sponsor|partner(?:ship)?\s+(?:proposal|package|opportunity|options))\b/i;
const OPEN_TASK_STATUSES = new Set(['todo', 'waiting']);

export interface OutreachFollowUpInput {
  organization: CrmRecord;
  contact?: CrmRecord | null;
  deal?: CrmRecord | null;
  direction: 'inbound' | 'outbound';
  threadId: string;
  messageId?: string;
  sourceKey?: string;
  sentAt: string;
  subject?: string;
  snippet?: string;
  personEmail?: string;
  mailbox?: string;
  classification?: string;
  outreach?: boolean;
  isDraft?: boolean;
  followUpAt?: string;
  nudgeCount?: number;
  assigneeId?: string;
  actorId?: string;
  channel?: string;
}

export type OutreachFollowUpOutcome = 'created' | 'existing' | 'updated' | 'skipped' | 'none';

export interface OutreachFollowUpResult {
  outcome: OutreachFollowUpOutcome;
  taskId?: string;
  date?: string;
  status?: string;
  subject?: TaskSubject;
  assigneeId?: string;
  reason?: string;
}

interface OutreachClaim {
  PK: string;
  SK: string;
  recordType: 'sponsor-outreach-followup-claim';
  organizationId: string;
  threadId: string;
  taskId: string;
  subjectType: TaskSubject['type'];
  subjectId: string;
  lastMessageId?: string;
  lastSourceKey?: string;
  createdAt: string;
  updatedAt?: string;
}

/** Stable claim key in `TABLE_SPONSOR_CRM`: one active follow-up per org + thread. */
export function outreachClaimKey(organizationId: string, threadId: string): string {
  return `SPONSOR_OUTREACH_FOLLOWUP#${organizationId}#${threadId.trim()}`;
}

/** Deterministic Task ID for an org + thread outreach follow-up. */
export function outreachTaskId(organizationId: string, threadId: string): string {
  const hash = createHash('sha256')
    .update(`outreach-followup:${organizationId}:${threadId.trim()}`)
    .digest('hex')
    .slice(0, 32);
  return `outreach-followup-${hash}`;
}

/** Convert a date or ISO timestamp into an Europe/Berlin civil date (YYYY-MM-DD). */
export function civilDateOf(timestamp: string): string {
  const trimmed = timestamp.trim();
  if (isCalendarDate(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return todayIn('Europe/Berlin', parsed);
  }
  return todayIn('Europe/Berlin');
}

/** Add `workingDays` (Monday–Friday) to a YYYY-MM-DD civil date. */
export function addWorkingDays(startDay: string, workingDays: number): string {
  let current = startDay;
  let remaining = Math.max(0, Math.floor(workingDays));
  while (remaining > 0) {
    current = addDays(current, 1);
    const dow = new Date(`${current}T00:00:00Z`).getUTCDay();
    if (dow !== 0 && dow !== 6) {
      remaining -= 1;
    }
  }
  return current;
}

function isRecordDnc(record: CrmRecord | null | undefined): boolean {
  if (!record) return false;
  if (record.doNotContact === true || record.dnc === true) return true;
  return Array.isArray(record.tags) && record.tags.includes('do-not-contact');
}

function isRecordSnoozed(record: CrmRecord | null | undefined): boolean {
  if (!record) return false;
  return Array.isArray(record.tags) && record.tags.includes('snoozed');
}

export function classifyOutreachMessage(input: Pick<
  OutreachFollowUpInput,
  'direction' | 'subject' | 'snippet' | 'mailbox' | 'classification' | 'outreach' | 'isDraft' | 'channel'
>): { qualified: true; trigger: 'explicit-classification' | 'inferred-sponsorship-outreach' } | { qualified: false; reason: string } {
  if (input.direction !== 'outbound') {
    return { qualified: false, reason: 'not-outbound' };
  }
  if (input.isDraft === true) {
    return { qualified: false, reason: 'draft-not-sent' };
  }
  const normalizedClass = typeof input.classification === 'string' ? input.classification.trim().toLowerCase() : '';
  if (input.outreach === false) {
    return { qualified: false, reason: 'explicitly-excluded' };
  }
  if (normalizedClass && EXCLUDED_OUTREACH_CLASSIFICATIONS.has(normalizedClass)) {
    return { qualified: false, reason: `excluded-classification:${normalizedClass}` };
  }
  if (normalizedClass && !QUALIFIED_OUTREACH_CLASSIFICATIONS.has(normalizedClass)) {
    return { qualified: false, reason: `unrecognized-classification:${normalizedClass}` };
  }
  if (input.channel && input.channel !== 'email' && input.outreach !== true && !normalizedClass) {
    return { qualified: false, reason: 'non-email-channel' };
  }
  if (typeof input.mailbox === 'string' && input.mailbox.trim()) {
    const mailbox = input.mailbox.trim().toLowerCase();
    if (!mailbox.endsWith(WORK_MAILBOX_DOMAIN)) {
      return { qualified: false, reason: 'non-work-mailbox' };
    }
  }

  const combinedText = `${input.subject || ''} ${input.snippet || ''}`.trim();
  if (combinedText && BOUNCE_PATTERN.test(combinedText)) {
    return { qualified: false, reason: 'bounced-message' };
  }

  const explicitlyQualified = input.outreach === true || (normalizedClass !== '' && QUALIFIED_OUTREACH_CLASSIFICATIONS.has(normalizedClass));
  if (!explicitlyQualified && combinedText && BILLING_PATTERN.test(combinedText)) {
    return { qualified: false, reason: 'billing-or-finance-mail' };
  }

  if (explicitlyQualified) {
    return { qualified: true, trigger: 'explicit-classification' };
  }

  if (combinedText && SPONSORSHIP_OUTREACH_PATTERN.test(combinedText)) {
    return { qualified: true, trigger: 'inferred-sponsorship-outreach' };
  }

  return { qualified: false, reason: 'unclassified-routine-mail' };
}

function buildGmailThreadLink(threadId: string, mailbox?: string): string | undefined {
  const trimmed = threadId.trim();
  if (!trimmed || trimmed.startsWith('touch-')) return undefined;
  const authuser = mailbox && mailbox.trim() ? mailbox.trim().toLowerCase() : 'alexey@datatalks.club';
  return `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(authuser)}#all/${encodeURIComponent(trimmed)}`;
}

function buildFollowUpDescription(input: OutreachFollowUpInput): string {
  const orgName = String(input.organization.displayName || input.organization.name || input.organization.id);
  const contactName = input.contact?.name ? String(input.contact.name).trim() : '';
  const recipient = contactName || (input.personEmail ? input.personEmail.trim() : '');
  const topic = typeof input.subject === 'string' && input.subject.trim()
    ? input.subject.trim()
    : 'sponsorship outreach';
  const withPart = recipient ? ` with ${recipient}` : '';
  return `${orgName}: follow up on ${topic}${withPart}`.slice(0, 500);
}

function buildFollowUpComment(input: OutreachFollowUpInput, sentDay: string): string {
  const parts: string[] = [
    `Automatic CRM follow-up from sent sponsorship outreach on ${sentDay}.`,
    `Thread: ${input.threadId.trim()}.`,
  ];
  if (input.messageId?.trim()) parts.push(`Sent message ID: ${input.messageId.trim()}.`);
  if (input.mailbox?.trim()) parts.push(`Mailbox: ${input.mailbox.trim().toLowerCase()}.`);
  if (input.sourceKey?.trim()) parts.push(`Source key: ${input.sourceKey.trim()}.`);
  if (input.snippet?.trim()) parts.push(`Summary: ${input.snippet.trim().slice(0, 300)}`);
  parts.push('Internal review reminder only; no email has been sent and no deal was opened.');
  return parts.join(' ').slice(0, 2000);
}

async function readClaim(client: DynamoDBDocumentClient, organizationId: string, threadId: string): Promise<OutreachClaim | null> {
  const key = outreachClaimKey(organizationId, threadId);
  const res = await client.send(new GetCommand({
    TableName: TABLE_SPONSOR_CRM,
    Key: { PK: key, SK: key },
    ConsistentRead: true,
  }));
  return (res.Item as OutreachClaim | undefined) || null;
}

const isConditionConflict = (error: unknown): boolean => {
  const name = (error as Error)?.name || '';
  return name === 'ConditionalCheckFailedException' || name === 'TransactionCanceledException';
};

async function findExistingThreadTask(
  client: DynamoDBDocumentClient,
  subject: TaskSubject,
  threadId: string,
): Promise<Task | null> {
  const needle = threadId.trim();
  if (!needle) return null;
  const openTasks = [
    ...(await listTasksByStatus(client, 'todo')),
    ...(await listTasksByStatus(client, 'waiting')),
  ];
  const matches = openTasks.filter((task) => {
    if (task.subject?.type !== subject.type || task.subject?.id !== subject.id) return false;
    const link = String(task.link || '');
    const comment = String(task.comment || '');
    const description = String(task.description || '');
    return link.includes(needle) || comment.includes(needle) || description.includes(needle);
  });
  matches.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || a.id.localeCompare(b.id));
  return matches[0] || null;
}

async function resolveAssignee(
  client: DynamoDBDocumentClient,
  input: OutreachFollowUpInput,
): Promise<string | undefined> {
  const orgOwner = typeof input.organization.owner === 'string' && input.organization.owner.trim()
    ? input.organization.owner.trim()
    : undefined;
  const explicitAssignee = typeof input.assigneeId === 'string' && input.assigneeId.trim()
    ? input.assigneeId.trim()
    : undefined;
  const actorCandidate = typeof input.actorId === 'string' && input.actorId.trim() && !input.actorId.startsWith('system:')
    ? input.actorId.trim()
    : undefined;
  const candidates = [explicitAssignee, orgOwner, actorCandidate].filter((v): v is string => Boolean(v));
  const policy = await loadAssignmentPolicy(client, candidates);
  for (const candidate of candidates) {
    const chosen = policy.assigneeFor(candidate);
    if (chosen) return chosen;
  }
  return policy.defaultAssigneeId || undefined;
}

async function handleInboundReplyOnClaimedThread(
  client: DynamoDBDocumentClient,
  input: OutreachFollowUpInput,
): Promise<OutreachFollowUpResult> {
  const claim = await readClaim(client, input.organization.id, input.threadId);
  if (!claim) {
    return { outcome: 'none', reason: 'inbound-no-outreach-task' };
  }
  const messageId = input.messageId?.trim();
  const sourceKey = input.sourceKey?.trim();
  if ((messageId && claim.lastMessageId === messageId) || (sourceKey && claim.lastSourceKey === sourceKey)) {
    const existing = await getTaskConsistent(client, claim.taskId);
    return {
      outcome: 'existing',
      taskId: claim.taskId,
      ...(existing ? { date: existing.date, status: existing.status, subject: existing.subject, assigneeId: existing.assigneeId } : {}),
      reason: 'duplicate-inbound-message',
    };
  }
  const existing = await getTaskConsistent(client, claim.taskId);
  if (!existing) {
    return { outcome: 'none', reason: 'claimed-task-missing' };
  }

  const replyDay = civilDateOf(input.sentAt);
  const nextWorkingDay = addWorkingDays(replyDay, REPLY_REVIEW_WORKING_DAYS);
  const now = new Date().toISOString();
  const actorId = input.actorId || OUTREACH_FOLLOWUP_ACTOR;
  const replyNote = `Inbound reply received on ${replyDay} (thread ${input.threadId.trim()}${messageId ? `, message ${messageId}` : ''})${input.snippet ? `: ${input.snippet.trim().slice(0, 240)}` : ''}`;
  const historyEvent = makeTaskHistoryEvent('noted', existing, {
    actorId,
    note: replyNote.slice(0, 1000),
  });

  // Preserve waiting on Alexey (internal draft review); otherwise reopen / pull review to next working day.
  const waitingOnInternal = existing.status === 'waiting' && existing.followUpChannel === 'internal';
  const shouldPullDate = !waitingOnInternal && (existing.status === 'done' || String(existing.date || '') > nextWorkingDay);
  const nextStatus = existing.status === 'done' || (existing.status === 'waiting' && !waitingOnInternal) ? 'todo' : existing.status;
  const nextDate = shouldPullDate ? nextWorkingDay : existing.date;
  const nextComment = [existing.comment, replyNote].filter(Boolean).join('\n').slice(0, 4000);

  const updated = await updateTask(client, existing.id, {
    expectedVersion: existing.version,
    currentTask: existing,
    actorId,
    triggerKind: 'sponsor-outreach-reply',
    patch: {
      status: nextStatus,
      date: nextDate,
      comment: nextComment,
      ...(existing.status === 'waiting' && !waitingOnInternal ? { waitingFor: null, followUpAt: null, followUpChannel: null } : {}),
    },
    historyEvents: [historyEvent],
  });

  try {
    await client.send(new UpdateCommand({
      TableName: TABLE_SPONSOR_CRM,
      Key: { PK: claim.PK, SK: claim.SK },
      UpdateExpression: 'SET updatedAt = :now' + (messageId ? ', lastMessageId = :msgId' : '') + (sourceKey ? ', lastSourceKey = :srcKey' : ''),
      ExpressionAttributeValues: {
        ':now': now,
        ...(messageId ? { ':msgId': messageId } : {}),
        ...(sourceKey ? { ':srcKey': sourceKey } : {}),
      },
    }));
  } catch {
    // Non-fatal: task update already committed.
  }

  return {
    outcome: 'updated',
    taskId: updated.id,
    date: updated.date,
    status: updated.status,
    subject: updated.subject,
    assigneeId: updated.assigneeId,
    reason: 'inbound-reply-review-scheduled',
  };
}

/**
 * Ensure an owned, dated CRM follow-up Task exists for a qualified sent
 * sponsorship outreach (or update an existing claimed thread Task on an
 * inbound reply). Safe to call on retries and concurrent requests.
 */
export async function syncOutreachFollowUp(
  client: DynamoDBDocumentClient,
  input: OutreachFollowUpInput,
): Promise<OutreachFollowUpResult> {
  const threadId = typeof input.threadId === 'string' ? input.threadId.trim() : '';
  if (!threadId) {
    return { outcome: 'none', reason: 'missing-thread-id' };
  }

  if (input.direction === 'inbound') {
    return handleInboundReplyOnClaimedThread(client, input);
  }

  const classification = classifyOutreachMessage(input);
  if (!classification.qualified) {
    return { outcome: 'none', reason: classification.reason };
  }

  if (input.organization.archivedAt || input.organization.active === false) {
    return { outcome: 'skipped', reason: 'organization-archived' };
  }
  if (input.contact && (input.contact.archivedAt || input.contact.active === false)) {
    return { outcome: 'skipped', reason: 'contact-archived' };
  }
  if (isRecordDnc(input.organization) || isRecordDnc(input.contact)) {
    return { outcome: 'skipped', reason: 'do-not-contact' };
  }
  if (typeof input.nudgeCount === 'number' && input.nudgeCount >= 2) {
    return { outcome: 'skipped', reason: 'snooze-after-two-nudges' };
  }
  if (isRecordSnoozed(input.organization) || isRecordSnoozed(input.contact)) {
    return { outcome: 'skipped', reason: 'snoozed' };
  }

  // Subject routing per SOP: sponsor-deal only when explicitly linked to an agreed deal;
  // before the client's explicit yes, always sponsor-company.
  let subject: TaskSubject = { type: 'sponsor-company', id: input.organization.id };
  if (input.deal) {
    if (input.deal.archivedAt || input.deal.active === false || input.deal.status === 'lost') {
      return { outcome: 'skipped', reason: 'deal-closed-or-archived' };
    }
    if (input.deal.status === 'agreed') {
      subject = { type: 'sponsor-deal', id: input.deal.id };
    }
  }

  const sentDay = civilDateOf(input.sentAt);
  const dueDate = input.followUpAt && isCalendarDate(input.followUpAt)
    ? input.followUpAt
    : addWorkingDays(sentDay, OUTREACH_WORKING_DAYS);

  const existingClaim = await readClaim(client, input.organization.id, threadId);
  if (existingClaim) {
    const existingTask = await getTaskConsistent(client, existingClaim.taskId);
    if (existingTask && OPEN_TASK_STATUSES.has(String(existingTask.status))) {
      // Never overwrite intentional dates, waiting state, or existing open work.
      return {
        outcome: 'existing',
        taskId: existingTask.id,
        date: existingTask.date,
        status: existingTask.status,
        subject: existingTask.subject,
        assigneeId: existingTask.assigneeId,
        reason: 'already-tracked',
      };
    }
    // If the same message is replayed after the task was completed, do not reopen it.
    const messageId = input.messageId?.trim();
    const sourceKey = input.sourceKey?.trim();
    if (
      (messageId && existingClaim.lastMessageId === messageId)
      || (sourceKey && existingClaim.lastSourceKey === sourceKey)
      || (!messageId && !sourceKey)
    ) {
      return {
        outcome: 'existing',
        taskId: existingClaim.taskId,
        ...(existingTask ? { date: existingTask.date, status: existingTask.status, subject: existingTask.subject, assigneeId: existingTask.assigneeId } : {}),
        reason: 'already-tracked',
      };
    }
    // A genuinely new outbound nudge on a thread whose previous follow-up task was completed:
    // reopen the same task with preserved history and new 5-working-day due date.
    if (existingTask && existingTask.status === 'done') {
      const actorId = input.actorId || OUTREACH_FOLLOWUP_ACTOR;
      const note = `Follow-up outreach sent on ${sentDay} (thread ${threadId}${messageId ? `, message ${messageId}` : ''}); next review set for ${dueDate}.`;
      const reopened = await updateTask(client, existingTask.id, {
        expectedVersion: existingTask.version,
        currentTask: existingTask,
        actorId,
        triggerKind: 'sponsor-outreach-followup',
        patch: {
          status: 'todo',
          date: dueDate,
          comment: [existingTask.comment, note].filter(Boolean).join('\n').slice(0, 4000),
        },
        historyEvents: [makeTaskHistoryEvent('reopened', existingTask, { actorId, note })],
      });
      await client.send(new UpdateCommand({
        TableName: TABLE_SPONSOR_CRM,
        Key: { PK: existingClaim.PK, SK: existingClaim.SK },
        UpdateExpression: 'SET updatedAt = :now' + (messageId ? ', lastMessageId = :msgId' : '') + (sourceKey ? ', lastSourceKey = :srcKey' : ''),
        ExpressionAttributeValues: {
          ':now': new Date().toISOString(),
          ...(messageId ? { ':msgId': messageId } : {}),
          ...(sourceKey ? { ':srcKey': sourceKey } : {}),
        },
      })).catch(() => undefined);
      return {
        outcome: 'updated',
        taskId: reopened.id,
        date: reopened.date,
        status: reopened.status,
        subject: reopened.subject,
        assigneeId: reopened.assigneeId,
        reason: 'reopened-for-new-outreach',
      };
    }
  }

  // Check for an already-open operator task for this exact thread so we never duplicate it
  // or overwrite its intentional date/waiting state.
  const matchedExistingTask = await findExistingThreadTask(client, subject, threadId);
  const now = new Date().toISOString();
  const claimKey = outreachClaimKey(input.organization.id, threadId);
  const messageId = input.messageId?.trim();
  const sourceKey = input.sourceKey?.trim();

  if (matchedExistingTask) {
    const adoptClaim: OutreachClaim = {
      PK: claimKey,
      SK: claimKey,
      recordType: 'sponsor-outreach-followup-claim',
      organizationId: input.organization.id,
      threadId,
      taskId: matchedExistingTask.id,
      subjectType: subject.type,
      subjectId: subject.id,
      ...(messageId ? { lastMessageId: messageId } : {}),
      ...(sourceKey ? { lastSourceKey: sourceKey } : {}),
      createdAt: now,
      updatedAt: now,
    };
    try {
      await transactWrite(client, [{
        Put: {
          TableName: TABLE_SPONSOR_CRM,
          Item: adoptClaim,
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      }]);
    } catch (error) {
      if (!isConditionConflict(error)) throw error;
    }
    return {
      outcome: 'existing',
      taskId: matchedExistingTask.id,
      date: matchedExistingTask.date,
      status: matchedExistingTask.status,
      subject: matchedExistingTask.subject,
      assigneeId: matchedExistingTask.assigneeId,
      reason: 'matched-existing-thread-task',
    };
  }

  const taskId = outreachTaskId(input.organization.id, threadId);
  const assigneeId = await resolveAssignee(client, input);
  const link = buildGmailThreadLink(threadId, input.mailbox);
  const claimItem: OutreachClaim = {
    PK: claimKey,
    SK: claimKey,
    recordType: 'sponsor-outreach-followup-claim',
    organizationId: input.organization.id,
    threadId,
    taskId,
    subjectType: subject.type,
    subjectId: subject.id,
    ...(messageId ? { lastMessageId: messageId } : {}),
    ...(sourceKey ? { lastSourceKey: sourceKey } : {}),
    createdAt: now,
    updatedAt: now,
  };

  const taskItem: Record<string, unknown> = {
    PK: `TASK#${taskId}`,
    SK: `TASK#${taskId}`,
    id: taskId,
    version: 1,
    description: buildFollowUpDescription(input),
    date: dueDate,
    status: 'todo',
    source: OUTREACH_FOLLOWUP_SOURCE,
    tags: [...OUTREACH_FOLLOWUP_TAGS],
    subject,
    instructionDocId: OUTREACH_FOLLOWUP_INSTRUCTION_DOC_ID,
    browserRequirement: 'headless',
    comment: buildFollowUpComment(input, sentDay),
    ...(link ? { link } : {}),
    ...(assigneeId ? { assigneeId } : {}),
    createdBy: input.actorId || OUTREACH_FOLLOWUP_ACTOR,
    taskHistory: [],
    createdAt: now,
    updatedAt: now,
  };

  try {
    await transactWrite(client, [
      {
        Put: {
          TableName: TABLE_SPONSOR_CRM,
          Item: claimItem,
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      },
      {
        Put: {
          TableName: TABLE_TASKS,
          Item: taskItem,
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      },
    ]);
    return {
      outcome: 'created',
      taskId,
      date: dueDate,
      status: 'todo',
      subject,
      ...(assigneeId ? { assigneeId } : {}),
    };
  } catch (error) {
    if (!isConditionConflict(error)) throw error;
    const racedClaim = await readClaim(client, input.organization.id, threadId);
    const racedTask = racedClaim ? await getTaskConsistent(client, racedClaim.taskId) : await getTaskConsistent(client, taskId);
    return {
      outcome: 'existing',
      taskId: racedClaim?.taskId || taskId,
      ...(racedTask ? { date: racedTask.date, status: racedTask.status, subject: racedTask.subject, assigneeId: racedTask.assigneeId } : {}),
      reason: 'concurrent-claim-resolved',
    };
  }
}
