/**
 * `dataops newsletter report --send`: reply to the sponsor in the Gmail thread
 * of the booking's `email-sponsor` send, from Orin's mailbox, then close the
 * slot's `send-performance-to-sponsor` Task with the Gmail message id. The
 * route comes only from the booking; a missing route stops the send.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import type { NewsletterIssue, NewsletterSlotPosition } from '../db/newsletterIssues';
import { listTasksByCardConsistent, updateTask } from '../db/tasks';
import { updateDeliverableAtomic } from '../db/sponsorCrm';
import { deliverRenderedEmail, SPONSOR_DOC_EMAIL_FROM } from '../sponsorDocs/emailDelivery';
import { buildSponsorStatsReport } from './statsReport';
import { issueDeliverables, SLOT_CHANNEL } from './slotBooking';
import { assessSponsorReport, REPORT_SEND_TASK_REFS } from './reportReadiness';
import { requireSponsorRoute, SponsorRouteError } from './sponsorRoute';

export class ReportSendError extends Error {
  constructor(readonly statusCode: number, message: string, readonly code: string, readonly detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ReportSendError';
  }
}

export async function prepareIssueReport(
  client: DynamoDBDocumentClient,
  issue: NewsletterIssue,
  position: NewsletterSlotPosition,
  contactName?: string,
) {
  if (issue.status === 'cancelled') throw new ReportSendError(409, `Newsletter issue ${issue.id} is cancelled`, 'issue_cancelled');
  const tasks = issue.cardId ? await listTasksByCardConsistent(client, issue.cardId) : [];
  const task = tasks.find(candidate => candidate.templateTaskRef === REPORT_SEND_TASK_REFS[position]);
  const readiness = assessSponsorReport(issue, position, task, tasks);
  if (readiness.error || !task) {
    throw new ReportSendError(409, readiness.error || 'Sponsor report send Task is missing', 'sponsor_report_incomplete');
  }
  if (readiness.skippedChannels.length === 3) {
    throw new ReportSendError(409, `Sponsor report blocked for Card ${issue.cardId}, send Task ${task.id}: all channels were skipped and there are no complete metrics to report.`, 'sponsor_report_incomplete');
  }
  const report = buildSponsorStatsReport(issue, position, { contactName, skippedChannels: readiness.skippedChannels });
  return { task, report };
}

export async function sendIssueReport(
  client: DynamoDBDocumentClient,
  issue: NewsletterIssue,
  options: { slot: NewsletterSlotPosition; contactName: string; actorId: string },
) {
  const { slot: position, contactName, actorId } = options;
  const where = `The ${position} slot of ${issue.id}`;
  const slot = issue.slots?.[position];
  if (!slot?.sponsor) throw new ReportSendError(422, `${where} has no booked sponsor`, 'slot_not_booked');
  if (!contactName.trim()) throw new ReportSendError(400, 'contactName is required to send the report', 'contact_required');
  const { task, report } = await prepareIssueReport(client, issue, position, contactName);
  if (task.status !== 'todo' && task.status !== 'waiting') {
    throw new ReportSendError(409, `Task ${task.id} (${task.templateTaskRef}) is already ${task.status}; the report was not sent`, task.status === 'done' ? 'already_sent' : 'send_task_skipped');
  }

  let route;
  try {
    route = requireSponsorRoute(slot.route, where);
  } catch (error) {
    if (error instanceof SponsorRouteError) throw new ReportSendError(422, error.message, 'sponsor_route_missing');
    throw error;
  }
  if (route.sender !== SPONSOR_DOC_EMAIL_FROM) {
    throw new ReportSendError(422, `${where} route sender is ${route.sender}; reports are sent from ${SPONSOR_DOC_EMAIL_FROM}`, 'sponsor_route_sender');
  }
  const delivery = await deliverRenderedEmail(client, {
    draft: { subject: 'Newsletter performance', body: report.message },
    recipientEmail: route.to,
    taskId: task.id,
    cc: route.cc,
    threadId: route.threadRef,
  });
  if (delivery.state !== 'sent' || !delivery.messageId) {
    console.error(JSON.stringify({ level: 'ERROR', message: 'sponsor report not sent', issueId: issue.id, slot: position, reason: delivery.reason, detail: delivery.message }));
    throw new ReportSendError(502, delivery.message || `The report was not sent (${delivery.reason || delivery.state})`, delivery.reason || 'not_sent', { emailDelivery: delivery });
  }

  const now = new Date().toISOString();
  const comment = `Sponsor report sent in thread ${route.threadRef} to ${route.to} (Gmail message ID: ${delivery.messageId})`;
  try {
    await updateTask(client, task.id, {
      currentTask: task,
      expectedVersion: task.version,
      actorId,
      triggerKind: 'sponsor-report-sent',
      patch: { status: 'done', completedAt: now, completedBy: actorId, comment, externalStatus: `Gmail message ${delivery.messageId}` },
    });
  } catch (error) {
    console.error(JSON.stringify({ level: 'ERROR', message: 'sponsor report sent but task not closed', taskId: task.id, gmailMessageId: delivery.messageId, reason: (error as Error).message }));
    throw new ReportSendError(500, `The report was sent (Gmail message ${delivery.messageId}) but Task ${task.id} was not closed: ${(error as Error).message}`, 'task_not_closed', { emailDelivery: delivery });
  }
  // Record the send on the slot's deal deliverable, so the Sponsors tab shows
  // when the sponsor got its numbers. A booking by sponsor name alone has no
  // deliverable; that is fine, but a missing or stale deliverable on a
  // deal-backed booking is logged loudly instead of failing the sent report.
  try {
    const channel = SLOT_CHANNEL[issue.kind]?.[position];
    const deliverables = channel ? (await issueDeliverables(client, issue.id)).filter((item) => item.channel === channel) : [];
    for (const deliverable of deliverables) {
      if (deliverable.statsSentAt) continue;
      await updateDeliverableAtomic(client, deliverable, { statsSentAt: now }, actorId);
    }
    if (channel && !deliverables.length) {
      console.error(JSON.stringify({ level: 'ERROR', message: 'sponsor report sent but no deliverable to stamp statsSentAt', issueId: issue.id, slot: position, gmailMessageId: delivery.messageId }));
    }
  } catch (error) {
    console.error(JSON.stringify({ level: 'ERROR', message: 'sponsor report sent but statsSentAt not recorded', issueId: issue.id, slot: position, gmailMessageId: delivery.messageId, reason: (error as Error).message }));
  }
  return { emailDelivery: delivery, taskId: task.id, route };
}
