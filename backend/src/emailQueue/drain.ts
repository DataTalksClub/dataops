/**
 * The outbox drain: hand approved, due items to the sender, one cap slot at a
 * time, and record what Gmail actually did.
 *
 * Order of one send: reconcile what an earlier attempt left unknown, check
 * that the recipient may still be mailed, claim the slot and the item in one
 * transaction, send, then record the receipt. A send whose result is unknown
 * (the connection dropped after the request left) is never retried until
 * Gmail has been asked whether it holds that exact Message-ID.
 *
 * The CRM is written only after a confirmed send, through the same route a
 * person records a sent message with, so the message record and the follow-up
 * Task are created exactly once per thread.
 */
import { randomUUID } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { queryTargetMessages } from '../crmWorkspace/reads';
import { getCrmRecord } from '../db/sponsorCrm';
import { getTaskConsistent, updateTask } from '../db/tasks';
import { isBlockedRecipient, OPERATIONS_SENDER, OUTBOX_SENDERS } from '../identity/operatingIdentities';
import { handleSponsorCrmRoutes } from '../routes/sponsorCrm';
import { getCurrentConfig } from '../sponsorCommunications/repositoryConfig';
import { getSponsorItem } from '../sponsorCommunications/repository';
import { suppressionKey } from '../sponsorCommunications/core';
import { loadHmacKeyring } from '../sponsorCommunications/secrets';
import {
  deliverRenderedEmail,
  lookupGmailMessageById,
  UNKNOWN_GMAIL_RESULT_REASONS,
} from '../sponsorDocs/emailDelivery';
import type { LambdaEvent } from '../types';
import { loadAttachments, missingAttachment } from './attachments';
import { syncOutboxBacklogTask } from './backlogTask';
import { erasureDeliveryProblem } from './erasureDelivery';
import {
  ATTENTION_STATUSES,
  MAX_SEND_ATTEMPTS,
  outboxMessageId,
  planSchedule,
  retryDelayMinutes,
  SENDABLE_STATUSES,
  SEND_LEASE_MS,
  berlinDay,
  usesSendCap,
  type EmailQueueItem,
  type SenderCap,
} from './model';
import {
  claimSendSlot,
  getEmailQueueItem,
  getEmailQueueSettings,
  listEmailQueueItems,
  readCapUsage,
  updateEmailQueueItem,
} from './repository';

export const DRAIN_WORKER = `drain:${randomUUID()}`;
const RECONCILE_RETRY_MS = 5 * 60_000;
const DEFAULT_DRAIN_LIMIT = 25;
/** An inbound reply in these words ends the conversation, whatever was queued for it. */
const STOP_REPLY_PATTERN = /\b(stop|unsubscribe|opt[- ]?out|do not (?:e-?mail|contact|send)|don'?t (?:e-?mail|contact|send)|remove (?:me|us)|no more emails|leave me alone)\b/i;

export interface DrainOptions {
  now?: Date;
  /** Most items one run may send. */
  limit?: number;
  /** Report what would be sent and change nothing. */
  dryRun?: boolean;
  /** Who approved the sends being recorded; the approver of each item when omitted. */
  actorId?: string;
}

export interface DrainResult {
  dryRun: boolean;
  claimed: number;
  sent: number;
  failed: number;
  unknown: number;
  blocked: number;
  /** A sender's cap is holding some mail for a later Berlin day. */
  capReached: boolean;
  remainingToday: number;
  remainingTodayBySender: Record<string, number>;
  wouldSend: { id: string; sendDate: string }[];
  backlogTask: { taskId: string; status: string; date: string; description: string } | null;
}

interface SendProblem { code: string; message: string }

function isDoNotContact(record: Record<string, unknown> | null | undefined): boolean {
  if (!record) return false;
  return record.doNotContact === true || record.dnc === true
    || (Array.isArray(record.tags) && record.tags.includes('do-not-contact'));
}

/**
 * Why this item may not be mailed now. Runs immediately before the send, from
 * current records: an approval never overrides a later stop request.
 */
export async function preSendProblem(client: DynamoDBDocumentClient, item: EmailQueueItem): Promise<SendProblem | null> {
  const { content } = item;
  const erasureProblem = await erasureDeliveryProblem(item);
  if (erasureProblem) return erasureProblem;
  const missing = await missingAttachment(client, item);
  if (missing) return missing;
  if (!OUTBOX_SENDERS.has(content.from)) {
    return { code: 'unsupported_sender_identity', message: `${content.from} is not a registered email outbox sender; no email was sent.` };
  }
  const addresses = [...content.recipients.map((recipient) => recipient.email), ...content.cc, ...content.bcc];
  const blocked = addresses.find((address) => isBlockedRecipient(address));
  if (blocked) return { code: 'blocked_recipient', message: `Emails are never sent to ${blocked}.` };

  const [organization, contact] = await Promise.all([
    item.organizationId ? getCrmRecord(client, 'organization', item.organizationId) : Promise.resolve(null),
    item.contactId ? getCrmRecord(client, 'contact', item.contactId) : Promise.resolve(null),
  ]);
  if (item.organizationId && (!organization || organization.archivedAt || organization.active === false)) {
    return { code: 'organization_archived', message: 'The recipient organization is archived or inactive.' };
  }
  if (organization && isDoNotContact(organization)) {
    return { code: 'do_not_contact', message: 'The recipient organization is marked do-not-contact.' };
  }
  if (item.contactId && (!contact || contact.archivedAt || contact.active === false)) {
    return { code: 'contact_archived', message: 'The recipient contact is archived or inactive.' };
  }
  if (contact && isDoNotContact(contact)) {
    return { code: 'do_not_contact', message: 'The recipient contact is marked do-not-contact.' };
  }

  // The suppression list is keyed by HMAC; it exists only where the sponsor send configuration does.
  const config = await getCurrentConfig(client);
  if (config) {
    const { keyring } = await loadHmacKeyring();
    for (const address of addresses) {
      for (const version of config.hmacAcceptedVersions) {
        const suppression = await getSponsorItem<{ status?: string }>(client, 'EMAIL_SUPPRESSION', suppressionKey(version, address, keyring));
        if (suppression?.status === 'active') return { code: 'suppressed_recipient', message: `${address} is on the suppression list.` };
      }
    }
  }

  // A stop reply on this thread, or from this person to the organization, since the item was created.
  const since = item.createdAt;
  const targets: Array<Parameters<typeof queryTargetMessages>[1]> = [];
  if (item.organizationId) targets.push({ targetType: 'organization', targetId: item.organizationId });
  if (item.contactId) targets.push({ targetType: 'contact', targetId: item.contactId });
  const recipients = new Set(content.recipients.map((recipient) => recipient.email));
  for (const target of targets) {
    const { items } = await queryTargetMessages(client, target, 50);
    const stop = items.find((message) => (
      message.direction === 'inbound'
      && String(message.sentAt || '') > since
      && (message.threadId === content.threadId || recipients.has(String(message.personEmail || '').toLowerCase()))
      && STOP_REPLY_PATTERN.test(String(message.snippet || ''))
    ));
    if (stop) return { code: 'stop_reply', message: `An inbound reply asked to stop: "${String(stop.snippet).slice(0, 120)}".` };
  }
  return null;
}

async function mark(
  client: DynamoDBDocumentClient,
  item: EmailQueueItem,
  expectedStatus: EmailQueueItem['status'],
  patch: Record<string, unknown>,
  action: string,
  note: string | undefined,
  by: string,
): Promise<EmailQueueItem> {
  return updateEmailQueueItem(client, item.id, {
    expectedVersion: item.version,
    expectedStatus,
    patch: { failure: undefined, nextAttemptAt: undefined, ...patch },
    history: [{ at: new Date().toISOString(), action, by, revision: item.revision, ...(note ? { note } : {}) }],
  });
}

function receiptOf(item: EmailQueueItem, messageId: string, threadId: string | undefined, sentAt: string): NonNullable<EmailQueueItem['receipt']> {
  return {
    provider: 'gmail',
    messageId,
    ...(threadId ? { threadId } : {}),
    subject: item.content.subject,
    to: item.content.recipients.map((recipient) => recipient.email),
    cc: item.content.cc,
    sentAt,
  };
}

/**
 * Record a confirmed send in the CRM, once. The message and its follow-up Task
 * go through the canonical sent-message route, which is itself idempotent per
 * message; `crmSyncedAt` then seals the item so no later pass repeats it.
 */
async function recordConfirmedSend(client: DynamoDBDocumentClient, item: EmailQueueItem): Promise<void> {
  if (item.crmSyncedAt || !item.receipt || !item.organizationId) return;
  const first = item.content.recipients[0];
  const payload = {
    personEmail: first.email,
    direction: 'outbound',
    threadId: item.receipt.threadId || item.content.threadId || `outbox-${item.id}`,
    messageId: item.receipt.messageId,
    mailbox: item.content.from,
    subject: item.content.subject,
    snippet: item.content.text.slice(0, 500),
    ...(item.classification ? { classification: item.classification } : {}),
    outreach: item.kind === 'outreach',
    sentAt: item.receipt.sentAt,
    ...(item.dealId ? { dealId: item.dealId } : {}),
    sourceKey: `email-outbox:${item.id}`,
  };
  const event = {
    httpMethod: 'POST',
    path: '/api/sponsor-crm/messages',
    headers: { 'content-type': 'application/json', 'x-user-id': item.approval?.reviewedBy || '' },
    body: JSON.stringify(payload),
    queryStringParameters: {},
  } as unknown as LambdaEvent;
  let outcome: { ok: boolean; followUp?: unknown; error?: string };
  try {
    const response = await handleSponsorCrmRoutes('/api/sponsor-crm/messages', 'POST', event, client);
    const parsed = JSON.parse(response.body || '{}') as { followUp?: unknown; error?: string };
    outcome = response.statusCode < 300
      ? { ok: true, ...(parsed.followUp !== undefined ? { followUp: parsed.followUp } : {}) }
      : { ok: false, error: parsed.error || `HTTP ${response.statusCode}` };
  } catch (error) {
    outcome = { ok: false, error: (error as Error).message };
  }
  const fresh = await getEmailQueueItem(client, item.id);
  if (!fresh) return;
  if (outcome.ok) {
    await updateEmailQueueItem(client, item.id, {
      expectedVersion: fresh.version,
      patch: { crmSyncedAt: new Date().toISOString(), crmSyncError: undefined, ...(outcome.followUp !== undefined ? { crmFollowUp: outcome.followUp } : {}) },
      history: [{ at: new Date().toISOString(), action: 'crm-recorded', by: fresh.approval?.reviewedBy || 'system:email-outbox', revision: fresh.revision }],
    }).catch(() => undefined);
    return;
  }
  await updateEmailQueueItem(client, item.id, {
    expectedVersion: fresh.version,
    patch: { crmSyncError: { at: new Date().toISOString(), error: outcome.error } },
    history: [{ at: new Date().toISOString(), action: 'crm-record-failed', by: 'system:email-outbox', revision: fresh.revision, note: outcome.error }],
  }).catch(() => undefined);
}

/** A note on the owning Task, so the sent email shows where the work was done. Best effort. */
async function noteOnOwningTask(client: DynamoDBDocumentClient, item: EmailQueueItem): Promise<void> {
  if (!item.taskId || !item.receipt) return;
  try {
    const task = await getTaskConsistent(client, item.taskId);
    if (!task) return;
    const text = `Email sent from the outbox (${item.id}; Gmail message ID: ${item.receipt.messageId})`;
    if ((task.notesLog || []).some((note) => note.text === text)) return;
    const now = new Date().toISOString();
    await updateTask(client, task.id, {
      currentTask: task,
      expectedVersion: task.version,
      actorId: 'system:email-outbox',
      triggerKind: 'outbox-email-sent',
      patch: { notesLog: [...(task.notesLog || []), { id: randomUUID(), text, authorId: 'system:email-outbox', createdAt: now }] },
      historyEvents: [{ id: randomUUID(), taskId: task.id, ...(task.cardId ? { cardId: task.cardId } : {}), action: 'noted', actorId: 'system:email-outbox', note: text, createdAt: now }],
    });
  } catch {
    // The sent receipt on the item is the record; the Task note is a convenience.
  }
}

async function settleSent(
  client: DynamoDBDocumentClient,
  item: EmailQueueItem,
  expectedStatus: EmailQueueItem['status'],
  messageId: string,
  threadId: string | undefined,
  sentAt: string,
  action: string,
): Promise<void> {
  const sent = await mark(client, item, expectedStatus, {
    status: 'sent',
    receipt: receiptOf(item, messageId, threadId, sentAt),
    attempt: undefined,
  }, action, `Gmail message ${messageId}`, 'system:email-outbox');
  await noteOnOwningTask(client, sent);
  await recordConfirmedSend(client, sent);
}

/**
 * Ask Gmail whether an attempt whose result is unknown was accepted. A found
 * message becomes a receipt; a definite absence returns the item to the queue;
 * an unanswered question leaves the item `unknown` and un-retried.
 */
async function reconcileUnknown(
  client: DynamoDBDocumentClient,
  item: EmailQueueItem,
  now: Date,
  counts: DrainResult,
): Promise<void> {
  const messageId = item.attempt?.messageId;
  if (!messageId) {
    // Nothing was handed to Gmail under a known id: the attempt is known not to have left.
    await mark(client, item, 'unknown', { status: 'scheduled' }, 'reconciled', 'No send was in flight; returned to the queue', 'system:email-outbox');
    return;
  }
  const sender = OUTBOX_SENDERS.get(item.content.from);
  const lookup = sender
    ? await lookupGmailMessageById({ messageId, outboxSender: sender })
    : { state: 'unknown' as const, reason: `${item.content.from} is not a registered email outbox sender` };
  if (lookup.state === 'found') {
    counts.sent += 1;
    await settleSent(client, item, 'unknown', lookup.messageId, lookup.threadId || item.content.threadId, item.attempt?.claimedAt || now.toISOString(), 'reconciled-sent');
    return;
  }
  if (lookup.state === 'not_found') {
    // Gmail holds nothing for this Message-ID, so a retry cannot duplicate the email.
    await mark(client, item, 'unknown', {
      status: 'scheduled',
      failure: { at: now.toISOString(), reason: 'reconciled_not_sent', message: 'Gmail holds no message for the earlier attempt; it will be sent again.' },
    }, 'reconciled', 'Gmail holds nothing for the earlier attempt', 'system:email-outbox');
    return;
  }
  await mark(client, item, 'unknown', {
    nextAttemptAt: new Date(now.getTime() + RECONCILE_RETRY_MS).toISOString(),
    failure: { at: now.toISOString(), reason: 'reconcile_unavailable', message: `Gmail could not say whether the email left (${lookup.reason}); nothing is retried until it can.` },
  }, 'reconcile-deferred', lookup.reason, 'system:email-outbox');
}

async function sendOne(
  client: DynamoDBDocumentClient,
  item: EmailQueueItem,
  now: Date,
  counts: DrainResult,
): Promise<void> {
  const { content } = item;
  const sender = OUTBOX_SENDERS.get(content.from);
  if (!sender) throw new Error(`${content.from} is not a registered email outbox sender`);
  const messageId = item.attempt!.messageId;
  // The attachments are read and checked against the approved references before Gmail is asked for anything.
  const attachments = await loadAttachments(client, item);
  if (!attachments.ok) {
    counts.blocked += 1;
    await mark(client, item, 'sending', {
      status: 'blocked',
      failure: { at: now.toISOString(), reason: attachments.code, message: attachments.message, fatal: true },
    }, 'blocked', attachments.message, 'system:email-outbox');
    return;
  }
  const delivery = await deliverRenderedEmail(client, {
    draft: { subject: content.subject, body: content.text, html: content.html },
    recipients: content.recipients.map((recipient) => recipient.email),
    recipientName: content.recipients[0].name || null,
    taskId: item.taskId || `email-queue:${item.id}`,
    cc: content.cc,
    bcc: content.bcc,
    ...(content.threadId ? { threadId: content.threadId } : {}),
    exactSubject: true,
    exactCc: true,
    ...(content.replyTo ? { replyTo: content.replyTo } : {}),
    ...(attachments.value.length ? { attachments: attachments.value } : {}),
    messageId,
    outboxSender: { ...sender, from: content.from },
  });
  if (delivery.state === 'sent') {
    counts.sent += 1;
    await settleSent(client, item, 'sending', delivery.messageId!, delivery.threadId || content.threadId, delivery.sentAt || now.toISOString(), 'sent');
    return;
  }
  if (delivery.state === 'skipped') {
    counts.blocked += 1;
    await mark(client, item, 'sending', {
      status: 'blocked',
      failure: { at: now.toISOString(), reason: delivery.reason || 'skipped', message: delivery.message, fatal: true },
    }, 'blocked', delivery.message, 'system:email-outbox');
    return;
  }
  if (delivery.reason && UNKNOWN_GMAIL_RESULT_REASONS.has(delivery.reason)) {
    counts.unknown += 1;
    await mark(client, item, 'sending', {
      status: 'unknown',
      failure: { at: now.toISOString(), reason: delivery.reason, message: delivery.message },
      nextAttemptAt: new Date(now.getTime() + RECONCILE_RETRY_MS).toISOString(),
    }, 'send-unknown', delivery.message, 'system:email-outbox');
    return;
  }
  // Gmail definitely did not accept it (or was never asked): retry with backoff, or stop trying.
  const attempts = item.attempts;
  const delay = retryDelayMinutes(attempts);
  if (delay === null || attempts >= MAX_SEND_ATTEMPTS) {
    counts.failed += 1;
    await mark(client, item, 'sending', {
      status: 'failed',
      failure: { at: now.toISOString(), reason: delivery.reason || 'send_failed', message: delivery.message, fatal: true },
    }, 'send-failed', delivery.message, 'system:email-outbox');
    return;
  }
  counts.failed += 1;
  await mark(client, item, 'sending', {
    status: 'scheduled',
    failure: { at: now.toISOString(), reason: delivery.reason || 'send_failed', message: delivery.message },
    nextAttemptAt: new Date(now.getTime() + delay * 60_000).toISOString(),
  }, 'send-deferred', delivery.message, 'system:email-outbox');
}

/** The send plan for approved items, from the stored cap counters. */
export async function outboxPlan(client: DynamoDBDocumentClient, now: Date) {
  const [items, settings] = await Promise.all([listEmailQueueItems(client), getEmailQueueSettings(client)]);
  const today = berlinDay(now);
  const queue = items.flatMap((item) => (item.status === 'scheduled' && item.approvedAt
    ? [{
      id: item.id,
      from: item.content.from,
      approvedAt: item.approvedAt,
      paced: usesSendCap(item),
      sendAfter: item.sendAfter,
      slotDate: item.slotDate,
    }]
    : []));
  const limits = { [OPERATIONS_SENDER]: settings.dailyLimit, ...settings.senderDailyLimits };
  const caps: Record<string, SenderCap> = Object.fromEntries(await Promise.all(
    Object.entries(limits).map(async ([sender, dailyLimit]) => [
      sender, { dailyLimit, usage: await readCapUsage(client, sender, today) },
    ]),
  ));
  return {
    items,
    plan: planSchedule(queue, { now, caps }),
    today,
    caps,
  };
}

/** Send what is due now, or report what would be sent. */
export async function drainEmailQueue(client: DynamoDBDocumentClient, options: DrainOptions = {}): Promise<DrainResult> {
  const now = options.now || new Date();
  const limit = Math.max(1, Math.min(options.limit || DEFAULT_DRAIN_LIMIT, 100));
  const result: DrainResult = {
    dryRun: options.dryRun === true, claimed: 0, sent: 0, failed: 0, unknown: 0, blocked: 0, capReached: false,
    remainingToday: 0, remainingTodayBySender: {}, wouldSend: [], backlogTask: null,
  };
  if (!options.dryRun) {
    // 1. A claim whose worker died is an unknown result until Gmail is asked.
    const stale = (await listEmailQueueItems(client)).filter((item) => item.status === 'sending' && item.attempt && item.attempt.leaseExpiresAt <= now.toISOString());
    for (const item of stale) {
      await mark(client, item, 'sending', { status: 'unknown' }, 'lease-expired', `The send did not report back within ${SEND_LEASE_MS / 60_000} minutes`, 'system:email-outbox');
    }
    // 2. Unknown results are settled before anything new is handed to Gmail.
    const unknown = (await listEmailQueueItems(client)).filter((item) => item.status === 'unknown' && (!item.nextAttemptAt || item.nextAttemptAt <= now.toISOString()));
    for (const item of unknown) {
      await reconcileUnknown(client, item, now, result).catch((error: unknown) => {
        console.error(`email_outbox_reconcile_failed: ${item.id}: ${(error as Error)?.message || 'unknown error'}`);
      });
    }
    // 3. A confirmed send whose CRM record failed earlier is recorded now.
    const unrecorded = (await listEmailQueueItems(client)).filter((item) => item.status === 'sent' && item.receipt && item.organizationId && !item.crmSyncedAt);
    for (const item of unrecorded) await recordConfirmedSend(client, item);
  }

  const { items, plan, today, caps } = await outboxPlan(client, now);
  const recordPacing = (senderCaps: Record<string, SenderCap>) => {
    result.remainingTodayBySender = Object.fromEntries(Object.entries(senderCaps).map(([sender, cap]) => [
      sender, Math.max(0, cap.dailyLimit - (cap.usage[today] || 0)),
    ]));
    result.remainingToday = result.remainingTodayBySender[OPERATIONS_SENDER];
    result.capReached ||= items.some((item) => (
      result.remainingTodayBySender[item.content.from] === 0 && (plan.get(item.id)?.rollovers || 0) > 0
    ));
  };
  recordPacing(caps);
  const due = items
    .filter((item) => item.status === 'scheduled' && plan.has(item.id) && plan.get(item.id)!.scheduledAt <= now.toISOString())
    .sort((a, b) => plan.get(a.id)!.position - plan.get(b.id)!.position);
  result.wouldSend = due.slice(0, limit).map((item) => ({ id: item.id, sendDate: plan.get(item.id)!.sendDate }));
  if (options.dryRun) return result;

  // Send uncapped mail first, then claim the day's slots in queue order.
  const ordered = [...due].sort((a, b) => Number(usesSendCap(a)) - Number(usesSendCap(b))
    || plan.get(a.id)!.position - plan.get(b.id)!.position);
  for (const item of ordered) {
    if (result.claimed >= limit) break;
    if (item.nextAttemptAt && item.nextAttemptAt > now.toISOString()) continue;
    const problem = await preSendProblem(client, item);
    if (problem) {
      result.blocked += 1;
      await mark(client, item, 'scheduled', {
        status: 'blocked',
        failure: { at: now.toISOString(), reason: problem.code, message: problem.message, fatal: true },
      }, 'blocked', problem.message, 'system:email-outbox').catch(() => undefined);
      continue;
    }
    const outcome = await claimSendSlot(client, {
      item, day: today, limit: caps[item.content.from].dailyLimit, worker: DRAIN_WORKER, now,
    });
    if (outcome === 'changed') continue;
    if (outcome === 'cap_reached') {
      result.capReached = true;
      continue;
    }
    const claimed = await getEmailQueueItem(client, item.id);
    if (!claimed || claimed.status !== 'sending') continue;
    result.claimed += 1;
    try {
      await sendOne(client, claimed, now, result);
    } catch (error) {
      // The item stays claimed; when its lease lapses the next pass reconciles it by Message-ID.
      console.error(`email_outbox_send_error: ${item.id}: ${(error as Error)?.message || 'unknown error'}`);
    }
  }
  const fresh = await outboxPlan(client, now);
  recordPacing(fresh.caps);
  result.backlogTask = await syncOutboxBacklogTask(client, { items: fresh.items, plan: fresh.plan, now });
  return result;
}

/** Bring the backlog Task in line with the queue without sending anything. */
export async function refreshOutboxBacklogTask(client: DynamoDBDocumentClient, now: Date = new Date()) {
  const { items, plan } = await outboxPlan(client, now);
  return syncOutboxBacklogTask(client, { items, plan, now });
}

/** Items that still owe an email or need attention, for the queue view. */
export function openOutbox(items: EmailQueueItem[]): EmailQueueItem[] {
  return items.filter((item) => SENDABLE_STATUSES.has(item.status) || ATTENTION_STATUSES.has(item.status));
}
