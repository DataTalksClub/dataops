/**
 * Newsletter send-gate escalation (Weekly #305): the side effects of the
 * Friday check, the Sunday 18:00 Berlin hard gate and the Monday morning
 * alarm, plus same-day escalation of Relay failures on test-send/schedule.
 *
 * Pure evaluation lives in ./sendGates.ts; this module creates the urgent
 * Tasks and sends the direct emails. It fails closed per issue: one issue's
 * failure is collected, never aborts the run.
 *
 * Delivery contract (AC6):
 *
 *   - Friday: urgent Task assigned to Orin plus an email to Orin.
 *   - Sunday: ONE dedicated email to Alexey (no Cc), plus the tracking Task
 *     for Orin. A tray reminder to Orin or a note on the DataOps task does
 *     not count as asking Alexey.
 *   - Monday: alarm email to Alexey (Cc Orin) plus the tracking Task.
 *   - Relay auth/transport failure on test-send or schedule: an urgent Task
 *     and an email to Orin (Cc Alexey) the same day, never parked as HOLD.
 *
 * Every email goes from Orin's mailbox through the same path as the guest
 * reminder alerts (deliverRenderedEmail), linked to its owning Task, and is
 * sent at most once per gate, issue and send day (the Task records what was
 * sent). Test and schedule steps themselves stay owner-only: only Alexey
 * signed in personally can approve, test-send, record the receipt or
 * schedule (agents and scoped API tokens get 403 newsletter_owner_required),
 * and queueing confirms under his personal Relay login, never an API token.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { createTask, getTaskConsistent, updateTask } from '../db/tasks';
import { getUsersByNormalizedEmail } from '../db/users';
import { listNewsletterIssues, type NewsletterIssue } from '../db/newsletterIssues';
import { OPERATIONS_SENDER, OWNER_WORK_EMAIL } from '../identity/operatingIdentities';
import { deliverRenderedEmail } from '../sponsorDocs/emailDelivery';
import { berlinDate } from '../sponsorFinance/core';
import { addDays } from '../relativeDates';
import { makeTaskHistoryEvent } from '../routes/taskValidation';
import type { Task } from '../types';
import { publicOrigin, webViewUrl } from './draftApproval';
import type { IssueBlockSet } from './blocks';
import { getBlockSet } from './blocksStore';
import {
  burningIssues,
  dueSendGates,
  evaluateIssueGate,
  gateCandidates,
  gateIssueLabel,
  gateSendDay,
  type IssueGateState,
  type SendGateKind,
} from './sendGates';

export const SEND_GATE_ACTOR = 'system:newsletter-send-gates';
export const SEND_GATE_TAGS = ['newsletter-send-gate'] as const;
/** Runbook the gate Tasks point at. */
export const SEND_GATE_SOP_ID = 'sop.newsletter.mailchimp.schedule-a-newsletter-on-mailchimp';

export interface GateEmail {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  taskId: string;
}

export type GateEmailSender = (client: DynamoDBDocumentClient, email: GateEmail) => Promise<{ sent: boolean; reason?: string }>;

const deliverGateEmail: GateEmailSender = async (client, email) => {
  const delivery = await deliverRenderedEmail(client, {
    draft: { subject: email.subject, body: email.body },
    recipients: email.to,
    cc: email.cc ?? [],
    exactCc: true,
    taskId: email.taskId,
  });
  return delivery.state === 'sent'
    ? { sent: true }
    : { sent: false, reason: delivery.reason || delivery.state || delivery.message };
};

async function resolveOrinUserId(client: DynamoDBDocumentClient): Promise<string | null> {
  const users = (await getUsersByNormalizedEmail(client, OPERATIONS_SENDER)).filter((user) => user.disabled !== true);
  if (users.length !== 1) {
    console.error(`newsletter_send_gate_skipped: assignee ${OPERATIONS_SENDER} resolves to ${users.length} active users`);
    return null;
  }
  return users[0].id;
}

const reviewLink = (issueId: string): string => `${publicOrigin()}/newsletter-issues/${encodeURIComponent(issueId)}/preview`;

function statusLines(state: IssueGateState): string {
  const mark = (ok: boolean) => (ok ? 'done' : 'MISSING');
  return [
    `Owner approval: ${mark(state.approved)}`,
    `Test received: ${mark(state.testReceived)}`,
    `Scheduled in Relay: ${mark(state.scheduled)}`,
    ...(state.stale.length ? [`Stale dates: ${state.stale.length} (blocks approval)`] : []),
  ].join('\n');
}

function previewBlock(issue: NewsletterIssue, set: IssueBlockSet | null, state: IssueGateState): string {
  if (!set) return 'No draft yet.';
  const lines = [
    `Subject: ${set.subject || '(empty)'}`,
    `Preview: ${set.previewText || '(empty)'}`,
    `Review and approve in one click (signed in personally as Alexey): ${reviewLink(issue.id)}`,
    `Exact email as the web view shows it: ${webViewUrl(set.webViewToken)}`,
  ];
  if (state.approved && set.approval) {
    lines.push(`Approve the current revision in one step (signed in personally as Alexey): dataops newsletter approve ${issue.id} --version ${set.version} --hash ${set.approval.payloadHash}`);
  }
  return lines.join('\n');
}

function gateTaskId(gate: SendGateKind, issueId: string, sendDay: string): string {
  return `newsletter-${gate}-gate-${issueId}-${sendDay}`;
}

interface GateTaskSync {
  taskId: string;
  created: boolean;
  reopened: boolean;
  closed: boolean;
}

async function closeOpenTask(client: DynamoDBDocumentClient, taskId: string, note: string): Promise<boolean> {
  const existing = await getTaskConsistent(client, taskId);
  if (!existing || (existing.status !== 'todo' && existing.status !== 'waiting')) return false;
  await updateTask(client, existing.id, {
    currentTask: existing,
    expectedVersion: existing.version,
    actorId: SEND_GATE_ACTOR,
    triggerKind: 'newsletter-send-gate-secured',
    patch: { status: 'done', completedBy: SEND_GATE_ACTOR, comment: note },
    historyEvents: [makeTaskHistoryEvent('completed', existing, { actorId: SEND_GATE_ACTOR, note })],
  });
  return true;
}

/**
 * Bring one gate Task in line with the finding. Unsecured findings keep one
 * open Task dated today (so it sorts before the bulk queue); secured ones
 * close it. Never touches a person's own note beyond the derived comment.
 */
async function syncGateTask(
  client: DynamoDBDocumentClient,
  options: {
    id: string;
    issue: NewsletterIssue;
    gate: SendGateKind;
    sendDay: string;
    today: string;
    secured: boolean;
    description: string;
    comment: string;
    orinUserId: string | null;
  },
): Promise<GateTaskSync> {
  const key = `${options.gate}:${options.issue.id}:${options.sendDay}`;
  const existing = await getTaskConsistent(client, options.id);
  if (options.secured) {
    const closed = await closeOpenTask(client, options.id, `Secured: ${options.comment}`);
    return { taskId: options.id, created: false, reopened: false, closed };
  }
  const today = options.today;
  if (!existing) {
    await createTask(client, {
      id: options.id,
      description: options.description,
      date: today,
      status: 'todo',
      ...(options.orinUserId ? { assigneeId: options.orinUserId } : {}),
      createdBy: SEND_GATE_ACTOR,
      source: SEND_GATE_ACTOR,
      tags: [...SEND_GATE_TAGS, `newsletter-${options.gate}-gate`],
      link: reviewLink(options.issue.id),
      comment: options.comment,
      isMilestone: true,
      instructionDocId: SEND_GATE_SOP_ID,
      newsletterSendGateKey: key,
    }, { actorId: SEND_GATE_ACTOR, triggerKind: `newsletter-${options.gate}-gate` });
    return { taskId: options.id, created: true, reopened: false, closed: false };
  }
  if ((existing.status === 'done' || existing.status === 'skipped') || existing.newsletterSendGateKey !== key) {
    const updated = await updateTask(client, existing.id, {
      currentTask: existing,
      expectedVersion: existing.version,
      actorId: SEND_GATE_ACTOR,
      triggerKind: `newsletter-${options.gate}-gate`,
      patch: {
        status: 'todo',
        date: today,
        description: options.description,
        comment: options.comment,
        completedAt: null,
        completedBy: null,
        skippedAt: null,
        skippedBy: null,
        skipReason: null,
        newsletterSendGateKey: key,
      },
      historyEvents: [makeTaskHistoryEvent('reopened', existing, { actorId: SEND_GATE_ACTOR, followUpAt: today, note: options.comment })],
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
    actorId: SEND_GATE_ACTOR,
    triggerKind: 'newsletter-send-gate-emailed',
    patch: { newsletterSendGateEmailedAt: new Date().toISOString() } as Partial<Task> as Record<string, unknown>,
  }).catch((error) => {
    console.error(`newsletter_send_gate_email_marker_failed task ${taskId}: ${(error as Error).message}`);
  });
}

export interface GateRunIssue {
  issueId: string;
  label: string;
  sendDay: string;
  state: IssueGateState;
  taskId: string | null;
  emailed: boolean;
}

export interface GateRunResult {
  today: string;
  gates: SendGateKind[];
  issues: GateRunIssue[];
  emailsSent: number;
  tasksSynced: number;
  failures: string[];
  summary: string;
}

const GATE_EMAIL: Record<SendGateKind, { to: (issue: NewsletterIssue) => string[]; cc: string[]; subject: (label: string) => string }> = {
  friday: {
    to: () => [OPERATIONS_SENDER],
    cc: [],
    subject: (label) => `Friday check: ${label} is not scheduled in Relay`,
  },
  sunday: {
    // ONE dedicated message to Alexey, nobody on Cc.
    to: () => [OWNER_WORK_EMAIL],
    cc: [],
    subject: (label) => `ACTION NEEDED: ${label} is not ready for the Monday send`,
  },
  monday: {
    to: () => [OWNER_WORK_EMAIL],
    cc: [OPERATIONS_SENDER],
    subject: (label) => `Monday alarm: ${label} is still not scheduled`,
  },
};

function gateEmailBody(gate: SendGateKind, issue: NewsletterIssue, state: IssueGateState, set: IssueBlockSet | null, sendDay: string): string {
  const head = gate === 'friday'
    ? `The Friday check found the next Monday issue not secured in Relay. Get it to "only owner approval left" today: approve the exact email, test-send it, record the test receipt, then schedule it.`
    : gate === 'sunday'
      ? `The Sunday 18:00 Berlin hard gate found the Monday issue not ready. It will not go out at Monday 10:00 Europe/Berlin unless you act now: open the review link below (signed in personally), approve the exact email, confirm the test arrived, and schedule it.`
      : `The Monday send is today at 10:00 Europe/Berlin and the issue is still not scheduled. Schedule it now, or reply with send-with-fixes vs move-to-next-issue so it never silently hangs.`;
  return [
    head,
    '',
    `Issue: ${state.label}`,
    `Send day: ${sendDay} (Monday 10:00 Europe/Berlin)`,
    '',
    statusLines(state),
    ...(state.missing.length ? ['', `Missing: ${state.missing.join(', ')}`] : []),
    ...(state.stale.length ? ['', 'Stale dates (block approval):', ...state.stale.map((problem) => `- ${problem.message}`)] : []),
    '',
    previewBlock(issue, set, state),
    '',
    'Only Alexey, signed in personally, can approve, test-send, confirm the test or schedule (agents and scoped API tokens get 403 newsletter_owner_required); queueing confirms under his personal Relay login, never an API token.',
    `Task: ${gateTaskId(gate, issue.id, sendDay)}`,
  ].join('\n');
}

async function sendOnce(
  client: DynamoDBDocumentClient,
  task: Task | null,
  taskId: string,
  email: Omit<GateEmail, 'taskId'>,
  sendEmail: GateEmailSender,
): Promise<boolean> {
  if (task && typeof task.newsletterSendGateEmailedAt === 'string' && task.newsletterSendGateEmailedAt) return false;
  const result = await sendEmail(client, { ...email, taskId });
  if (result.sent) await markEmailed(client, taskId);
  else console.error(`newsletter_send_gate_email_failed task ${taskId}: ${result.reason || 'unknown'}`);
  return result.sent;
}

export interface RelayFailureEscalation {
  taskId: string;
  emailed: boolean;
}

/**
 * Same-day escalation of a Relay auth/transport failure on test-send or
 * schedule. Creates or refreshes one urgent Task per issue, operation and
 * day for Orin and emails Orin (Cc Alexey). Never throws: a failed
 * escalation is logged, never masks the original error.
 */
export async function escalateRelayFailure(
  client: DynamoDBDocumentClient,
  options: { issue: NewsletterIssue; operation: 'test-send' | 'schedule'; error: Error },
  deps: { sendEmail?: GateEmailSender } = {},
): Promise<RelayFailureEscalation> {
  const fallback: RelayFailureEscalation = { taskId: '', emailed: false };
  try {
    const today = berlinDate(new Date());
    const taskId = `newsletter-relay-failure-${options.issue.id}-${options.operation}-${today}`;
    const orinUserId = await resolveOrinUserId(client);
    const comment = [
      `Relay ${options.operation} failed for ${gateIssueLabel(options.issue)}: ${options.error.message}`,
      'Resolve the Relay auth/transport today; do not park this as HOLD.',
      `Review: ${reviewLink(options.issue.id)}`,
    ].join('\n');
    const existing = await getTaskConsistent(client, taskId);
    if (!existing) {
      await createTask(client, {
        id: taskId,
        description: `Relay ${options.operation} failed for ${gateIssueLabel(options.issue)} — resolve today`,
        date: today,
        status: 'todo',
        ...(orinUserId ? { assigneeId: orinUserId } : {}),
        createdBy: SEND_GATE_ACTOR,
        source: SEND_GATE_ACTOR,
        tags: [...SEND_GATE_TAGS, 'newsletter-relay-failure'],
        link: reviewLink(options.issue.id),
        comment,
        isMilestone: true,
        instructionDocId: SEND_GATE_SOP_ID,
        newsletterSendGateKey: `relay-failure:${options.issue.id}:${options.operation}:${today}`,
      }, { actorId: SEND_GATE_ACTOR, triggerKind: 'newsletter-relay-failure' });
    } else if (existing.status === 'done' || existing.status === 'skipped') {
      await updateTask(client, existing.id, {
        currentTask: existing,
        expectedVersion: existing.version,
        actorId: SEND_GATE_ACTOR,
        triggerKind: 'newsletter-relay-failure',
        patch: {
          status: 'todo', date: today, comment,
          completedAt: null, completedBy: null, skippedAt: null, skippedBy: null, skipReason: null,
        },
        historyEvents: [makeTaskHistoryEvent('reopened', existing, { actorId: SEND_GATE_ACTOR, followUpAt: today, note: comment })],
      });
    }
    const task = await getTaskConsistent(client, taskId);
    const emailed = await sendOnce(client, task, taskId, {
      to: [OPERATIONS_SENDER],
      cc: [OWNER_WORK_EMAIL],
      subject: `Relay ${options.operation} failed for ${gateIssueLabel(options.issue)} — resolve today`,
      body: [
        `Relay ${options.operation} for ${gateIssueLabel(options.issue)} failed with a transport/auth error:`,
        '',
        options.error.message,
        '',
        ...comment.split('\n').slice(1),
      ].join('\n'),
    }, deps.sendEmail || deliverGateEmail);
    return { taskId, emailed };
  } catch (error) {
    console.error(`newsletter_relay_failure_escalation_failed: ${(error as Error).message}`);
    return fallback;
  }
}

export async function runNewsletterSendGates(
  client: DynamoDBDocumentClient,
  now: Date = new Date(),
  deps: { sendEmail?: GateEmailSender } = {},
): Promise<GateRunResult> {
  const sendEmail = deps.sendEmail || deliverGateEmail;
  const today = berlinDate(now);
  const gates = dueSendGates(now);
  const result: GateRunResult = { today, gates, issues: [], emailsSent: 0, tasksSynced: 0, failures: [], summary: '' };
  if (!gates.length) {
    result.summary = `No send gate due on ${today}.`;
    return result;
  }
  const issues = await listNewsletterIssues(client, addDays(today, -60), addDays(today, 14));
  const sets = new Map<string, IssueBlockSet | null>();
  const readSet = async (issueId: string): Promise<IssueBlockSet | null> => {
    if (!sets.has(issueId)) {
      try {
        sets.set(issueId, await getBlockSet(client, issueId));
      } catch (error) {
        result.failures.push(`Could not read the draft of issue ${issueId}: ${(error as Error).message}`);
        sets.set(issueId, null);
      }
    }
    return sets.get(issueId) ?? null;
  };
  const orinUserId = await resolveOrinUserId(client);
  for (const gate of gates) {
    const sendDay = gateSendDay(today, gate);
    const candidates = gate === 'monday'
      ? issues.filter((issue) => issue.kind === 'weekly' && issue.status !== 'cancelled' && issue.publicationDate === sendDay)
      : gateCandidates(issues, sendDay);
    if (!candidates.length) {
      try {
        const description = `No weekly issue is planned for the ${sendDay} send`;
        const comment = `The ${gate} send check found no active weekly issue for send day ${sendDay}. Plan the issue or confirm the pause; a Monday with no issue is a missed send.`;
        const sync = await syncGateTask(client, {
          id: `newsletter-${gate}-gate-no-issue-${sendDay}`,
          today,
          issue: { id: 'none', publicationDate: sendDay } as NewsletterIssue,
          gate,
          sendDay,
          secured: false,
          description,
          comment,
          orinUserId,
        });
        result.tasksSynced += sync.created || sync.reopened ? 1 : 0;
        result.issues.push({ issueId: 'none', label: `No issue (${sendDay})`, sendDay, state: evaluateIssueGate({ id: 'none', kind: 'weekly', publicationDate: sendDay, status: 'planned' } as NewsletterIssue, null), taskId: sync.taskId, emailed: false });
      } catch (error) {
        result.failures.push(`No-issue ${gate} gate for ${sendDay} failed: ${(error as Error).message}`);
      }
      continue;
    }
    if (await closeOpenTask(client, `newsletter-${gate}-gate-no-issue-${sendDay}`, `A weekly issue is now planned for the ${sendDay} send.`)) {
      result.tasksSynced += 1;
    }
    for (const issue of candidates) {
      try {
        const set = await readSet(issue.id);
        const state = evaluateIssueGate(issue, set);
        if (state.sent || state.ready) {
          const sync = await syncGateTask(client, {
            id: gateTaskId(gate, issue.id, sendDay),
            today,
            issue,
            gate,
            sendDay,
            secured: true,
            description: `${gateIssueLabel(issue)} secured for the ${sendDay} send`,
            comment: state.sent ? 'Sent.' : 'Approved, test received and scheduled.',
            orinUserId,
          });
          result.tasksSynced += sync.closed ? 1 : 0;
          // An earlier gate's Task for the same send must not linger open.
          for (const other of (['friday', 'sunday', 'monday'] as SendGateKind[]).filter((kind) => kind !== gate)) {
            const otherSendDay = gateSendDay(today, other);
            if (await closeOpenTask(client, gateTaskId(other, issue.id, otherSendDay), `Secured for the ${sendDay} send.`)) {
              result.tasksSynced += 1;
            }
          }
          result.issues.push({ issueId: issue.id, label: state.label, sendDay, state, taskId: sync.taskId, emailed: false });
          continue;
        }
        const spec = GATE_EMAIL[gate];
        const sync = await syncGateTask(client, {
          id: gateTaskId(gate, issue.id, sendDay),
          today,
          issue,
          gate,
          sendDay,
          secured: false,
          description: `${spec.subject(state.label)} (missing: ${state.missing.join(', ') || 'unknown'})`,
          comment: gateEmailBody(gate, issue, state, set, sendDay),
          orinUserId,
        });
        result.tasksSynced += sync.created || sync.reopened ? 1 : 0;
        const task = await getTaskConsistent(client, sync.taskId);
        const emailed = await sendOnce(client, task, sync.taskId, {
          to: spec.to(issue),
          ...(spec.cc.length ? { cc: spec.cc } : {}),
          subject: spec.subject(state.label),
          body: gateEmailBody(gate, issue, state, set, sendDay),
        }, sendEmail);
        if (emailed) result.emailsSent += 1;
        result.issues.push({ issueId: issue.id, label: state.label, sendDay, state, taskId: sync.taskId, emailed });
      } catch (error) {
        result.failures.push(`${gate} gate for issue ${issue.id} failed: ${(error as Error).message}`);
      }
    }
  }
  const open = result.issues.filter((item) => !item.state.ready && !item.state.sent).length;
  result.summary = `${gates.join('+')} gate${gates.length === 1 ? '' : 's'} for ${today}: ${open} issue${open === 1 ? '' : 's'} unsecured, ${result.emailsSent} email${result.emailsSent === 1 ? '' : 's'} sent`
    + (result.failures.length ? `, ${result.failures.length} failure${result.failures.length === 1 ? '' : 's'}` : '');
  return result;
}

/** The burning list for the daily DataOps task check: same-day or overdue sends first. */
export async function burningSendGates(
  client: DynamoDBDocumentClient,
  todayBerlin: string,
): Promise<IssueGateState[]> {
  const issues = await listNewsletterIssues(client, addDays(todayBerlin, -60), addDays(todayBerlin, 1));
  const sets = new Map<string, IssueBlockSet | null>();
  for (const issue of issues) {
    try {
      sets.set(issue.id, await getBlockSet(client, issue.id));
    } catch {
      sets.set(issue.id, null);
    }
  }
  return burningIssues(issues, sets, todayBerlin);
}
