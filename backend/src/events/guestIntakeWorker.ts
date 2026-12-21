import { resolveGuestAcceptanceTask } from './guestIntakeCompletion';
import { validateGuestAgreement } from './guestAgreement';
import { makeTaskHistoryEvent } from '../routes/taskValidation';
import { resumeGuestPortalTimeChoices } from './guestIntakePortal';
import { claimGuestSlotAllocator, releaseAllocator, allocationDates } from './guestIntakeAllocator';
export { claimGuestSlotAllocator } from './guestIntakeAllocator';
import { UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_ARTIFACTS } from '../db/tableNames';
import { getCardConsistent, updateCardAdditive } from '../db/cards';
import { getTaskConsistent, updateTask, listTasksByCardConsistent } from '../db/tasks';
import { createSponsorDoc } from '../db/sponsorDocs';
import { getEventRecord } from './store';
import { guestIntakeKey, getGuestIntakeJob, saveGuestIntakeJob, claimGuestIntakeJob, releaseGuestIntakeLease, listResumableGuestIntakes, type GuestIntakeJob } from './guestIntakeStore';
import { proposeEvent, rescheduleEvent, retryEventOperation, resolveCardEventPolicy, pollEventCalendarAcceptances } from './service';
import { guestEventSlots } from './guestIntakeSlots';
import { loadGuestFirstContact } from './guestFirstContact';
import { deliverGuestFirstContact, guestFirstContactCanResume } from './guestFirstContactDelivery';
import { getSponsorDocTemplate } from '../sponsorDocs/templates';
import { addDays } from '../podcast/recordingSlots';
import { berlinToday } from '../calendar/ownerCalendarOverlay';
import { APPROVED_GUEST_EVENT_TYPES } from './guestIntakePolicy';

async function projectJob(db: DynamoDBDocumentClient, job: GuestIntakeJob) {
  const card = await getCardConsistent(db, job.cardId);
  if (!card) throw new Error('Invitation Card is missing');
  await updateCardAdditive(db, card, () => ({ guestIntake: { jobId: job.id, taskId: job.taskId, status: job.status, skipEmail: job.skipEmail,
    ...(job.guestEmail ? { recipient: job.guestEmail } : {}), ...(job.messageId ? { messageId: job.messageId } : {}), ...(job.sentAt ? { sentAt: job.sentAt } : {}), ...(job.startIso ? { startIso: job.startIso } : {}), ...(job.error ? { error: job.error } : {}) } }));
}
async function recordFailure(db: DynamoDBDocumentClient, job: GuestIntakeJob, error: unknown) {
  const previousReportedError = job.lastReportedError;
  job.status = 'failed'; job.error = (error as Error).message || 'Invitation preparation failed';
  const task = await getTaskConsistent(db, job.taskId);
  // Any durable dispatch claim without proven pre-provider failure needs reconciliation, never a blind resend.
  job.retryable = guestFirstContactCanResume(task?.podcastFirstContact);
  job.lastReportedError = job.error;
  await saveGuestIntakeJob(db, job);
  await projectJob(db, job);
  if (task && previousReportedError !== job.error) await updateTask(db, task.id, { currentTask: task, expectedVersion: task.version, patch: { comment: `${job.error}. ${job.retryable ? 'DataOps will resume this same invitation automatically after the issue is fixed.' : 'Delivery outcome requires reconciliation before any retry.'}` }, actorId: job.actorId, triggerKind: 'guest-intake-failed' });
}
const needsSentSettle = (job: GuestIntakeJob) => !!job.messageId && (job.status !== 'sent' || job.error !== undefined || job.lastReportedError !== undefined);
/**
 * A stored Gmail message id proves the first contact already went out. Settle such a job as sent and drop any stale
 * error, idempotently and without a lease: this path never sends, so it is safe from a read, the stream, or the backstop.
 * Returns the settled job; a job without a message id is returned unchanged.
 */
export async function settleSentGuestIntake(db: DynamoDBDocumentClient, job: GuestIntakeJob): Promise<GuestIntakeJob> {
  if (!needsSentSettle(job)) return job;
  try {
    await db.send(new UpdateCommand({ TableName: TABLE_ARTIFACTS, Key: guestIntakeKey(job.id),
      UpdateExpression: 'SET #s = :sent, updatedAt = :now REMOVE #e, lastReportedError, pendingKind',
      ConditionExpression: 'messageId = :mid', ExpressionAttributeNames: { '#s': 'status', '#e': 'error' },
      ExpressionAttributeValues: { ':sent': 'sent', ':now': new Date().toISOString(), ':mid': job.messageId } }));
  } catch (e) { if ((e as Error).name !== 'ConditionalCheckFailedException') throw e; }
  const settled = (await getGuestIntakeJob(db, job.id)) ?? job;
  const card = await getCardConsistent(db, settled.cardId);
  if (card?.guestIntake?.jobId === settled.id && settled.status === 'sent' && (card.guestIntake.status !== 'sent' || card.guestIntake.error)) await projectJob(db, settled);
  return settled;
}
/** Returns true when this call leased the job and worked on it; false when there was nothing for it to do. */
export async function processGuestIntake(db: DynamoDBDocumentClient, id: string): Promise<boolean> {
  let job = await getGuestIntakeJob(db, id);
  // Already delivered (any status): only settle the record, never lease or send again.
  if (job?.messageId) { const changed = needsSentSettle(job); await settleSentGuestIntake(db, job); return changed; }
  if (!job || !APPROVED_GUEST_EVENT_TYPES.has(job.type) || ['sent', 'skipped', 'contact-pending', 'cancelled'].includes(job.status) || job.retryable === false) return false;
  const intakeTask = await getTaskConsistent(db, job.taskId);
  if (intakeTask?.status === 'done') return false;
  if (!await claimGuestIntakeJob(db, job)) throw new Error('Invitation is already being prepared; retry after its lease');
  job = (await getGuestIntakeJob(db, id))!;
  let allocator = false;
  let dates: string[] = [];
  try {
    // A stored Gmail message id proves the first contact already went out: settle the job, never send again.
    if (job.messageId) {
      job.status = 'sent'; delete job.error; delete job.lastReportedError;
      await saveGuestIntakeJob(db, job); await projectJob(db, job); return true;
    }
    const card = await getCardConsistent(db, job.cardId);
    if (!card || card.status === 'archived' || !intakeTask) {
      job.status = 'cancelled'; job.retryable = false;
      job.error = !card || card.status === 'archived'
        ? 'Invitation cancelled because its Card was archived or removed'
        : 'Invitation cancelled because its Task is missing';
      await saveGuestIntakeJob(db, job); if (card) await projectJob(db, job); return true;
    }
    if (card.status === 'parked') {
      if (job.status !== 'paused') {
        job.status = 'paused'; job.error = 'Invitation paused while its Card is parked';
        await saveGuestIntakeJob(db, job); await projectJob(db, job);
      }
      return true;
    }
    if (card.anchorDate && job.requestedDate && card.anchorDate !== job.requestedDate) throw new Error('Invitation date differs from the Card date; reconcile the guest agreement before retrying. The old slot was not replayed.');
    if (!job.guestEmail || !job.policy?.enabled) throw new Error('Guest email and enabled event intake policy are required');
    validateGuestAgreement(job, job.requestedDate);
    job.status = 'preparing'; delete job.error;
    await saveGuestIntakeJob(db, job); await projectJob(db, job);
    const { policy } = await resolveCardEventPolicy(db, card);
    // Intake owns exactly one first-contact letter; lifecycle transition templates must not send a second one.
    if (Object.values(policy.notifications).some(n => n.emails.length)) throw new Error('Guest intake requires lifecycle email notifications to be empty; configure the editable first-contact template instead');
    const base = (process.env.DATAOPS_PORTAL_URL || 'https://ops.dtcdev.click').replace(/\/$/, '');
    const created = await createSponsorDoc(db, { id: `sdoc-${job.id.slice(0,24)}`, cardId: card.id, template: job.policy.formTemplate, title: card.title || 'Guest event', createdBy: job.actorId,
      content: { ...(job.guestTimezone ? { guestTimezone: job.guestTimezone } : {}) } });
    job.docId = created.doc.id;
    const formPath = `/${job.policy.formTemplate}-docs`;
    const docUrl = `${base}${formPath}/${encodeURIComponent(job.docId)}`;
    const formUrl = `${docUrl}?code=${encodeURIComponent(created.accessCode)}`;
    const currentCard = (await getCardConsistent(db, card.id))!;
    const linkName = getSponsorDocTemplate(job.policy.formTemplate).defaultLinkType;
    await updateCardAdditive(db, currentCard, c => ({ cardLinks: [...(c.cardLinks || []).filter(l => l.name !== linkName), { name: linkName, url: docUrl }] }));
    await saveGuestIntakeJob(db, job);
    let event = await getEventRecord(db, `hold_${card.id}`);
    if (!event) {
      const candidates = await guestEventSlots(db, job, policy, 1);
      if (!candidates.length) throw new Error('No available event time was found inside the guest agreement');
      const candidate = candidates[0];
      dates = allocationDates(new Date(Date.parse(candidate.startIso) - policy.guests.leadMinutes * 60000).toISOString(), candidate.endIso);
      allocator = await claimGuestSlotAllocator(db, id, dates);
      if (!allocator) throw new Error(`Another invitation is reserving ${dates.join(', ')}; retry after its short lease`);
      // Listing is advisory: refresh the chosen interval under its date lease.
      const slots = await guestEventSlots(db, { ...job, requestedDate: candidate.date, requestedTime: candidate.time, timeZone: 'Europe/Berlin' }, policy, 1);
      const slot = slots[0];
      if (!slot) throw new Error('The selected event time became unavailable; retry allocation');
      job.selectedDate = slot.date; job.selectedTime = slot.time; job.selectedWindow = slot.window; job.startIso = slot.startIso;
      await saveGuestIntakeJob(db, job);
      // Validate the editable copy before the first guest-facing Calendar operation.
      if (!job.skipEmail) await loadGuestFirstContact(db, { type: job.type, templateId: job.policy.emailTemplateId, guestName: job.guestName, topic: job.topic, startIso: slot.startIso, guestTimezone: job.guestTimezone, formUrl, accessCode: created.accessCode });
      const result = await proposeEvent(db, card.id, { date: slot.date, time: slot.time, title: card.title, topic: job.topic, guestNames: job.guestName, guestTimezone: job.guestTimezone, guestEmails: [job.guestEmail], documentUrl: formUrl,
        operationKey: `guest-intake-${id.slice(0,32)}`, actor: job.actorId, suppressGuestNotifications: job.skipEmail });
      if (result.sync.state !== 'synced') throw new Error(`Calendar invitation is pending: ${result.sync.reason || 'provider unavailable'}`);
      event = result.event;
    } else {
      validateGuestAgreement(job, event.date);
      if (event.status !== 'proposed' && event.status !== 'approved') {
        job.status = 'cancelled'; job.retryable = false; job.error = 'Invitation cancelled because its linked event was released';
        await saveGuestIntakeJob(db, job); await projectJob(db, job); return true;
      }
      const op = event.operations.at(-1);
      if (op && op.state !== 'complete') {
        const result = await retryEventOperation(db, card.id, { operationKey: op.key, actor: job.actorId });
        if (result.sync.state !== 'synced') throw new Error(`Calendar invitation is pending: ${result.sync.reason || 'provider unavailable'}`);
        event = result.event;
      }
      // Activate a quiet hold or re-propose a legacy staff-approved hold that the intake never prepared.
      const legacyApprovedHold = event.status === 'approved' && !event.guestAcceptance && !intakeTask.podcastFirstContact;
      if (!job.skipEmail && ((!event.policy.guests.proposal && event.status === 'proposed') || legacyApprovedHold)) {
        await loadGuestFirstContact(db, { type: job.type, templateId: job.policy.emailTemplateId, guestName: job.guestName, topic: job.topic && event.renderValues.topic, startIso: event.startIso, guestTimezone: job.guestTimezone, formUrl, accessCode: created.accessCode });
        const notified = await rescheduleEvent(db, card.id, { date: event.date, time: event.time, title: card.title, topic: event.renderValues.topic, guestNames: job.guestName, guestTimezone: job.guestTimezone,
          guestEmails: [job.guestEmail], documentUrl: formUrl, operationKey: `guest-intake-notify-${id.slice(0,32)}`, actor: job.actorId, expectedEventVersion: event.version, activateGuestIntake: true });
        if (notified.sync.state !== 'synced') throw new Error(`Calendar invitation is pending: ${notified.sync.reason || 'provider unavailable'}`);
        event = notified.event;
      }
    }
    job.holdId = event.id; job.startIso = event.startIso;
    await saveGuestIntakeJob(db, job);
    if (allocator) { await releaseAllocator(db, id, dates); allocator = false; }
    if (job.skipEmail) {
      job.status = 'skipped'; await saveGuestIntakeJob(db, job); await projectJob(db, job); return true;
    }
    const delivery = await deliverGuestFirstContact(db, { type: job.type, templateId: job.policy.emailTemplateId, guestName: job.guestName, topic: job.topic && event.renderValues.topic, startIso: event.startIso, guestTimezone: job.guestTimezone,
      formUrl, accessCode: created.accessCode, taskId: job.taskId, holdId: event.id, docId: job.docId, recipient: job.guestEmail, actorId: job.actorId });
    if (delivery.state !== 'sent' || !delivery.messageId) throw new Error(`First-contact email is pending: ${delivery.reason || delivery.state}`);
    job.messageId = delivery.messageId; job.sentAt = delivery.sentAt || new Date().toISOString(); delete job.error;
    const task = await getTaskConsistent(db, job.taskId);
    if (task && task.status !== 'done') await updateTask(db, task.id, { currentTask: task, expectedVersion: task.version, patch: { status: 'waiting', waitingFor: job.guestEmail, followUpAt: addDays(berlinToday(), job.policy.followUpDays), comment: `Invitation sent to ${job.guestEmail}; Gmail message ID ${delivery.messageId}. Waiting for the guest's time choice.` }, historyEvents: task.status !== 'waiting' ? [makeTaskHistoryEvent('waiting-started', task, { actorId: job.actorId, createdAt: new Date().toISOString(), note: 'First invitation delivered; waiting for guest time choice.' })] : [], actorId: job.actorId, triggerKind: 'guest-intake-sent' });
    const proofUrl = `https://mail.google.com/mail/u/orin@datatalks.club/#all/${encodeURIComponent(delivery.messageId)}`;
    const sentCard = (await getCardConsistent(db, card.id))!;
    await updateCardAdditive(db, sentCard, c => ({ cardLinks: [...(c.cardLinks || []).filter(l => l.name !== 'Guest email'), { name: 'Guest email', url: proofUrl }] }));
    const tasks = await listTasksByCardConsistent(db, card.id);
    for (const ref of job.policy.firstContactTaskRefs || []) {
      const manual = tasks.find(t => t.templateTaskRef === ref);
      if (!manual || !['todo','waiting'].includes(manual.status)) continue;
      await updateTask(db, manual.id, { currentTask: manual, expectedVersion: manual.version, patch: { status: 'done', completedAt: new Date().toISOString(), completedBy: job.actorId, link: proofUrl, comment: `First invitation delivered by intake Task ${job.taskId}; Gmail message ID ${delivery.messageId}; Calendar event ${event.id}.` }, historyEvents: [makeTaskHistoryEvent('completed', manual, { actorId: job.actorId, createdAt: new Date().toISOString(), note: `Automated invitation proof: ${proofUrl}` })], actorId: job.actorId, triggerKind: 'guest-intake-automated-step' });
    }
    job.status = 'sent'; delete job.lastReportedError; await saveGuestIntakeJob(db, job); await projectJob(db, job);
    const latestEvent = await getEventRecord(db, event.id);
    if (latestEvent) await resolveGuestAcceptanceTask(db, card.id, latestEvent);
    return true;
  } catch (error) { await recordFailure(db, job, error); throw error; }
  finally { if (allocator) await releaseAllocator(db, id, dates); await releaseGuestIntakeLease(db, job); }
}
export async function resumeGuestIntakes(db: DynamoDBDocumentClient) {
  const jobs = await listResumableGuestIntakes(db);
  const outcomes: Array<{ id: string; ok: boolean }> = [];
  // Bound each scheduled invocation while prioritizing queued work over retries so one failed job never starves others.
  const priority = (j: GuestIntakeJob) => (j.status === 'queued' || j.status === 'preparing' ? 0 : j.status === 'failed' ? 1 : 2);
  // Only jobs that were actually leased count toward the bound: a pending row the worker has nothing to do for
  // (its Task is done, say) must not take a slot forever and starve newer queued invitations behind it.
  for (const job of jobs.sort((a,b) => priority(a) - priority(b) || a.updatedAt.localeCompare(b.updatedAt))) {
    if (outcomes.length >= 5) break;
    try { if (await processGuestIntake(db, job.id)) outcomes.push({ id: job.id, ok: true }); }
    catch { outcomes.push({ id: job.id, ok: false }); }
  }
  return { checked: outcomes.length, outcomes };
}
export async function pollGuestIntakeAcceptances(db: DynamoDBDocumentClient) {
  // Includes new explicit standalone event proposals, never historical proposals lacking the marker.
  await resumeGuestPortalTimeChoices(db);
  return pollEventCalendarAcceptances(db, { automaticOnly: true });
}
