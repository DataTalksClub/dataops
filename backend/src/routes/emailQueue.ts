/**
 * Operator routes for the email outbox, under `/api/email-queue`.
 *
 * Every write is an optimistic-concurrency write on the revision or version
 * the caller saw: a stale revision is a 409, never a silent overwrite. An
 * approval names the revision that was presented to its reviewer and may only
 * come from the account that releases custom mail. Nothing on these routes
 * writes to the CRM: queueing and approving only read it, and a confirmed
 * send records itself through the canonical sent-message route.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { queryTargetMessages } from '../crmWorkspace/reads';
import { getTaskConsistent } from '../db/tasks';
import { resolveInteractiveActor, type VerifiedActor } from '../identity/actor';
import { isBlockedRecipient, OPERATIONS_SENDER, OUTBOX_SENDERS, OWNER_WORK_EMAIL } from '../identity/operatingIdentities';
import { ATTACHMENT_FORBIDDEN, resolveAttachments, type AttachmentOutcome } from '../emailQueue/attachments';
import { OUTBOX_BACKLOG_TASK_ID, syncOutboxBacklogTask } from '../emailQueue/backlogTask';
import { drainEmailQueue, outboxPlan, preSendProblem } from '../emailQueue/drain';
import {
  emailContentHash,
  MAX_DAILY_OUTREACH_LIMIT,
  MAX_REVISIONS_PER_ITEM,
  MIN_DAILY_OUTREACH_LIMIT,
  normalizeAddress,
  OPAQUE_ID_PATTERN,
  OUTBOX_SEND_HOUR_BERLIN,
  pacingView,
  usesSendCap,
  STATUS_GROUPS,
  validateEmailContent,
  validateLinks,
  validateTags,
  type EmailBasis,
  type EmailContent,
  type EmailKind,
  type EmailQueueItem,
  type EmailQueueRevision,
  type EmailQueueStatus,
  type EmailQueueStatusGroup,
  type EmailTemplateBinding,
  type PacingView,
  type PlannedSend,
  type ValidatedEnvelope,
} from '../emailQueue/model';
import {
  EmailQueueConflict,
  emailQueueItemId,
  getEmailQueueItem,
  getEmailQueueSettings,
  listEmailQueueRevisions,
  presentEmailQueueRevision,
  putEmailQueueItem,
  setEmailQueueSettings,
  updateEmailQueueItem,
  type EmailQueueSettings,
} from '../emailQueue/repository';
import { GovernedTemplateError, htmlFromText, renderGovernedTemplate } from '../emailQueue/rendering';
import { noStoreJson, parseJsonObjectEventOrEmpty } from '../http';
import type { LambdaEvent, LambdaResponse } from '../types';

const ID_PATTERN = /^eq-[a-f0-9]{24}$/;
const ROOT = '/api/email-queue';
/** The default approver for custom mail. */
export const CUSTOM_APPROVER_EMAIL = OWNER_WORK_EMAIL;
/** Who approved a governed email: the active template itself. */
export const GOVERNED_APPROVER = 'system:email-outbox-governed';
const MAX_BATCH = 50;
const CONTENT_KEYS = ['from', 'recipients', 'cc', 'bcc', 'replyTo', 'subject', 'text', 'html', 'threadId', 'attachments'] as const;

const json = noStoreJson;
const fail = (statusCode: number, code: string, message: string, extra: Record<string, unknown> = {}): LambdaResponse =>
  json(statusCode, { error: { code, message }, ...extra });
const asResponse = (value: unknown): LambdaResponse => value as LambdaResponse;
const conflict = (error: unknown, item: EmailQueueItem | null): LambdaResponse => {
  const code = error instanceof EmailQueueConflict ? error.code : 'conflict';
  return fail(409, code, 'The item changed; reload it and retry', item ? { item: publicItem(item, new Map(), null) } : {});
};
const governedFailure = (error: GovernedTemplateError): LambdaResponse => {
  if (error.code === 'template_not_found') return fail(404, error.code, error.message);
  if (error.code === 'template_unavailable') return fail(503, error.code, error.message);
  return fail(422, error.code, error.message);
};
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const validateAgainstSender = (input: Record<string, unknown>): ValidatedEnvelope | string =>
  validateEmailContent(input, { senderIdentity: OPERATIONS_SENDER, blocked: isBlockedRecipient });
const attachmentRefusal = (outcome: Extract<AttachmentOutcome<unknown>, { ok: false }>): LambdaResponse =>
  fail(outcome.code === ATTACHMENT_FORBIDDEN ? 403 : 422, outcome.code, outcome.message);
/** A request's content with its attachments resolved to the stored files they name, or the refusal. */
async function contentWithAttachments(
  client: DynamoDBDocumentClient,
  input: Record<string, unknown>,
  actor: VerifiedActor,
): Promise<{ ok: true; input: Record<string, unknown> } | { ok: false; response: LambdaResponse }> {
  const attachments = await resolveAttachments(client, input.attachments, actor);
  if (!attachments.ok) return { ok: false, response: attachmentRefusal(attachments) };
  return { ok: true, input: { ...input, attachments: attachments.value } };
}

async function actorFor(client: DynamoDBDocumentClient, event: LambdaEvent, purpose: 'work-read' | 'work-write') {
  const resolved = await resolveInteractiveActor(client, event, purpose);
  return resolved.ok ? { actor: resolved.actor } : { response: resolved.response };
}

/** An operator delegation names one specific erasure revision. No wildcard or role-wide grant. */
function mayApproveCustom(actor: VerifiedActor, item: EmailQueueItem): boolean {
  if (actor.testBypass) return true;
  if (!actor.isAdmin || !actor.user) return false;
  const email = normalizeAddress(actor.user.email);
  if (email === CUSTOM_APPROVER_EMAIL) return true;
  return email === OPERATIONS_SENDER && actor.id === item.createdBy
    && item.kind === 'transactional' && item.basis === 'custom'
    && item.idempotencyKey.startsWith('privacy-erasure-') && item.content.from === OPERATIONS_SENDER
    && !item.content.attachments?.length && item.contentHash === emailContentHash(item.content)
    && process.env.DATAOPS_ERASURE_APPROVAL === [actor.id, item.id, item.revision, item.contentHash].join(':');
}

function basisLabel(item: Pick<EmailQueueItem, 'basis' | 'template'>): string {
  if (item.basis === 'custom') return 'Custom email';
  return item.template ? `Governed template ${item.template.id}` : 'Governed template';
}

/** The item as the queue view shows it; `plan` and `pacing` place a waiting item on its Berlin send day. */
export function publicItem(item: EmailQueueItem, plan: Map<string, PlannedSend>, pacing: PacingView | null, reply?: { at: string; snippet?: string } | null) {
  const planned = plan.get(item.id);
  const waiting = item.status === 'scheduled' || item.status === 'sending';
  const status: EmailQueueStatus = item.status === 'sent' && reply ? 'replied' : item.status;
  return {
    id: item.id,
    revision: item.revision,
    version: item.version,
    status,
    basis: item.basis,
    basisLabel: basisLabel(item),
    kind: item.kind,
    channel: item.channel,
    from: item.content.from,
    recipients: item.content.recipients,
    cc: item.content.cc,
    bcc: item.content.bcc,
    ...(item.content.replyTo ? { replyTo: item.content.replyTo } : {}),
    subject: item.content.subject,
    text: item.content.text,
    html: item.content.html,
    threadId: item.content.threadId || '',
    attachments: item.content.attachments,
    contentHash: item.contentHash,
    ...(item.template ? { template: item.template } : {}),
    tags: item.tags,
    links: item.links,
    ...(item.campaignId ? { campaignId: item.campaignId } : {}),
    ...(item.organizationId ? { organizationId: item.organizationId } : {}),
    ...(item.contactId ? { contactId: item.contactId } : {}),
    ...(item.dealId ? { dealId: item.dealId } : {}),
    ...(item.taskId ? { taskId: item.taskId } : {}),
    ...(item.classification ? { classification: item.classification } : {}),
    ...(item.importSource ? { importSource: item.importSource } : {}),
    sendDate: waiting && planned ? planned.sendDate : '',
    dailyRemaining: waiting && planned && usesSendCap(item)
      ? pacing?.bySender[item.content.from]?.days.find((day) => day.date === planned.sendDate)?.remaining ?? null
      : null,
    rollovers: waiting && planned ? planned.rollovers : 0,
    position: waiting && planned ? planned.position : null,
    approval: item.approval || null,
    receipt: item.receipt || null,
    failure: item.failure || null,
    reply: reply || null,
    attempts: item.attempts,
    ...(item.nextAttemptAt ? { nextAttemptAt: item.nextAttemptAt } : {}),
    hold: item.hold || null,
    rejection: item.rejection || null,
    changeRequest: item.changeRequest || null,
    ...(item.crmSyncedAt ? { crmSyncedAt: item.crmSyncedAt } : {}),
    ...(item.crmSyncError ? { crmSyncError: item.crmSyncError } : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    history: item.history,
  };
}

/** Replies received after a send, by item id: an inbound message on the thread or from the same person. */
async function repliesByItem(client: DynamoDBDocumentClient, items: EmailQueueItem[]): Promise<Map<string, { at: string; snippet?: string }>> {
  const replies = new Map<string, { at: string; snippet?: string }>();
  const sent = items.filter((item) => item.status === 'sent' && item.receipt && item.organizationId);
  for (const organizationId of new Set(sent.map((item) => item.organizationId!))) {
    const { items: messages } = await queryTargetMessages(client, { targetType: 'organization', targetId: organizationId }, 50);
    for (const item of sent.filter((entry) => entry.organizationId === organizationId)) {
      const addresses = new Set(item.content.recipients.map((recipient) => recipient.email));
      const reply = messages.find((message) => (
        message.direction === 'inbound'
        && String(message.sentAt || '') > item.receipt!.sentAt
        && (message.threadId === item.receipt!.threadId || addresses.has(String(message.personEmail || '').toLowerCase()))
      ));
      if (reply) replies.set(item.id, { at: String(reply.sentAt), ...(reply.snippet ? { snippet: String(reply.snippet).slice(0, 240) } : {}) });
    }
  }
  return replies;
}

async function backlogTaskView(client: DynamoDBDocumentClient) {
  const task = await getTaskConsistent(client, OUTBOX_BACKLOG_TASK_ID);
  return task ? { taskId: task.id, status: task.status, date: task.date, description: task.description } : null;
}

/** The queue, its Berlin pacing and the backlog Task; filters apply to the items only. */
export async function emailQueueView(client: DynamoDBDocumentClient, now: Date, filter: { status?: string; tag?: string; basis?: string; q?: string; campaignId?: string } = {}) {
  const { items, plan, caps } = await outboxPlan(client, now);
  const pacing = pacingView(plan, { now, caps });
  const replies = await repliesByItem(client, items);
  const projected = items.map((item) => publicItem(item, plan, pacing, replies.get(item.id)));
  const counts: Record<EmailQueueStatusGroup, number> = { review: 0, scheduled: 0, sent: 0, problem: 0, all: projected.length };
  for (const item of projected) counts[STATUS_GROUPS[item.status]] += 1;
  const needle = (filter.q || '').trim().toLowerCase();
  const selected = projected.filter((item) => (
    (!filter.status || filter.status === 'all' || filter.status === 'open' || item.status === filter.status || STATUS_GROUPS[item.status] === filter.status)
    && (!filter.tag || item.tags.includes(filter.tag))
    && (!filter.basis || item.basis === filter.basis)
    && (!filter.campaignId || item.campaignId === filter.campaignId)
    && (!needle || `${item.subject} ${item.from} ${item.recipients.map((recipient) => `${recipient.name || ''} ${recipient.email}`).join(' ')}`.toLowerCase().includes(needle))
  ));
  const order: Record<EmailQueueStatusGroup, number> = { review: 0, scheduled: 1, problem: 2, sent: 3, all: 4 };
  selected.sort((a, b) => order[STATUS_GROUPS[a.status]] - order[STATUS_GROUPS[b.status]]
    || a.sendDate.localeCompare(b.sendDate) || (a.position ?? 0) - (b.position ?? 0) || b.updatedAt.localeCompare(a.updatedAt));
  return { items: selected, pacing, backlogTask: await backlogTaskView(client), counts };
}

interface CommonFields {
  idempotencyKey: string;
  kind: EmailKind;
  tags: string[];
  links: { label: string; href: string }[];
  campaignId?: string;
  organizationId?: string;
  contactId?: string;
  dealId?: string;
  taskId?: string;
  classification?: string;
  sendAfter?: string;
  source: string;
  importSource?: string;
}

function commonFields(body: Record<string, unknown>, source: string): CommonFields | string {
  const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  if (!idempotencyKey || idempotencyKey.length > 200) return 'idempotencyKey is required (up to 200 characters)';
  const kind: EmailKind | null = body.kind === undefined || body.kind === 'outreach' ? 'outreach' : body.kind === 'transactional' ? 'transactional' : null;
  if (!kind) return 'kind must be outreach or transactional';
  const tags = validateTags(body.tags);
  if (typeof tags === 'string') return tags;
  const links = validateLinks(body.links);
  if (typeof links === 'string') return links;
  const ids: Record<string, string> = {};
  for (const field of ['campaignId', 'organizationId', 'contactId', 'dealId', 'taskId'] as const) {
    const value = body[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' || !OPAQUE_ID_PATTERN.test(value)) return `${field} must be an opaque id`;
    ids[field] = value;
  }
  let classification: string | undefined;
  if (body.classification !== undefined && body.classification !== null && body.classification !== '') {
    const value = typeof body.classification === 'string' ? body.classification.trim().toLowerCase() : '';
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(value)) return 'classification must be a short lowercase name';
    classification = value;
  }
  let sendAfter: string | undefined;
  if (body.sendAfter !== undefined && body.sendAfter !== null && body.sendAfter !== '') {
    const instant = typeof body.sendAfter === 'string' ? new Date(body.sendAfter) : new Date(NaN);
    if (Number.isNaN(instant.getTime())) return 'sendAfter must be an ISO instant';
    sendAfter = instant.toISOString();
  }
  return {
    idempotencyKey, kind, tags, links, source,
    ...(ids.campaignId ? { campaignId: ids.campaignId } : {}),
    ...(ids.organizationId ? { organizationId: ids.organizationId } : {}),
    ...(ids.contactId ? { contactId: ids.contactId } : {}),
    ...(ids.dealId ? { dealId: ids.dealId } : {}),
    ...(ids.taskId ? { taskId: ids.taskId } : {}),
    ...(classification ? { classification } : {}),
    ...(sendAfter ? { sendAfter } : {}),
    ...(typeof body.importSource === 'string' && body.importSource.trim() ? { importSource: body.importSource.trim().slice(0, 200) } : {}),
  };
}

/** The email content of a request body: nested under `content`, or flat on the body. */
function contentInput(body: Record<string, unknown>): Record<string, unknown> {
  return isRecord(body.content) ? { ...body, ...body.content } : body;
}

const contentOf = (envelope: ValidatedEnvelope, copy: { subject: string; text: string; html: string }): EmailContent => ({
  from: envelope.from,
  recipients: envelope.recipients,
  cc: envelope.cc,
  bcc: envelope.bcc,
  ...(envelope.replyTo ? { replyTo: envelope.replyTo } : {}),
  subject: copy.subject,
  text: copy.text,
  html: copy.html,
  ...(envelope.threadId ? { threadId: envelope.threadId } : {}),
  attachments: envelope.attachments,
});

function newItem(args: {
  id: string; content: EmailContent; basis: EmailBasis; template?: EmailTemplateBinding; governed: boolean;
  common: CommonFields; createdBy: string; now: Date;
}): EmailQueueItem {
  const nowIso = args.now.toISOString();
  // Only an active governed template with nothing but its own copy approves itself: attachments are never the template's, so an
  // email that carries them waits for the owner like any custom email.
  const approved = args.basis === 'governed' && args.governed && args.content.attachments.length === 0;
  const approval: EmailQueueItem['approval'] = approved
    ? { basis: 'governed', reviewedBy: GOVERNED_APPROVER, reviewedAt: nowIso, revision: 1 }
    : undefined;
  return {
    id: args.id,
    revision: 1,
    version: 1,
    status: approved ? 'scheduled' : 'pending-approval',
    basis: args.basis,
    kind: args.common.kind,
    channel: 'email',
    content: args.content,
    contentHash: emailContentHash(args.content),
    ...(args.template ? { template: args.template } : {}),
    idempotencyKey: args.common.idempotencyKey,
    source: args.common.source,
    ...(args.common.importSource ? { importSource: args.common.importSource } : {}),
    tags: args.common.tags,
    links: args.common.links,
    ...(args.common.campaignId ? { campaignId: args.common.campaignId } : {}),
    ...(args.common.organizationId ? { organizationId: args.common.organizationId } : {}),
    ...(args.common.contactId ? { contactId: args.common.contactId } : {}),
    ...(args.common.dealId ? { dealId: args.common.dealId } : {}),
    ...(args.common.taskId ? { taskId: args.common.taskId } : {}),
    ...(args.common.classification ? { classification: args.common.classification } : {}),
    ...(args.common.sendAfter ? { sendAfter: args.common.sendAfter } : {}),
    createdBy: args.createdBy,
    createdAt: nowIso,
    updatedAt: nowIso,
    attempts: 0,
    ...(approved ? { approvedAt: nowIso, approval } : {}),
    history: [{ at: nowIso, action: approved ? 'queued' : 'created', by: args.createdBy, revision: 1, note: approved ? 'Approved by the active governed template' : 'Waiting for review' }],
  };
}

/** Render a governed template for `spec` onto the validated envelope. */
async function renderGoverned(
  spec: Record<string, unknown>,
  envelope: ValidatedEnvelope,
): Promise<{ content: EmailContent; template: EmailTemplateBinding; active: boolean } | LambdaResponse> {
  if (typeof spec.id !== 'string' || !spec.id.trim()) return fail(400, 'invalid_request', 'template.id is required for a governed email');
  if (typeof spec.sectionHeading !== 'string' || !spec.sectionHeading.trim() || spec.sectionHeading.length > 200) {
    return fail(400, 'invalid_request', 'template.sectionHeading is required');
  }
  if (spec.subjectVariant !== undefined && (typeof spec.subjectVariant !== 'string' || spec.subjectVariant.length > 100)) {
    return fail(400, 'invalid_request', 'template.subjectVariant must be short text');
  }
  try {
    return await renderGovernedTemplate({
      templateId: spec.id.trim(),
      sectionHeading: spec.sectionHeading,
      ...(typeof spec.subjectVariant === 'string' ? { subjectVariant: spec.subjectVariant.trim() } : {}),
      values: spec.values,
      recipients: envelope.recipients,
    }, contentOf(envelope, { subject: '', text: '', html: '' }));
  } catch (error) {
    if (error instanceof GovernedTemplateError) return governedFailure(error);
    throw error;
  }
}

const withPlan = async (client: DynamoDBDocumentClient, item: EmailQueueItem) => publicItem(item, (await outboxPlan(client, new Date())).plan, null);

/** Create one item; an identical retry returns the stored item. */
async function createItem(client: DynamoDBDocumentClient, body: Record<string, unknown>, actor: VerifiedActor, now: Date, source: string) {
  const common = commonFields(body, source);
  if (typeof common === 'string') return fail(400, 'invalid_request', common);
  const id = emailQueueItemId(common.idempotencyKey);
  const basis: EmailBasis = body.basis === 'governed' && source !== 'import' ? 'governed' : 'custom';
  const resolved = await contentWithAttachments(client, contentInput(body), actor);
  if (!resolved.ok) return resolved.response;
  // Governed copy comes from the template; the envelope alone is validated here.
  const input = resolved.input;
  const envelope = basis === 'governed'
    ? validateAgainstSender({ ...input, subject: 'governed', text: 'governed', html: undefined })
    : validateAgainstSender(input);
  if (typeof envelope === 'string') return fail(400, 'invalid_request', envelope);

  let content: EmailContent;
  let template: EmailTemplateBinding | undefined;
  let governed = false;
  if (basis === 'governed') {
    if (!isRecord(body.template)) return fail(400, 'invalid_request', 'template is required for a governed email');
    if (input.subject !== undefined || input.text !== undefined || input.html !== undefined) {
      return fail(400, 'invalid_request', 'a governed email is rendered by the server; use basis "custom" to write your own');
    }
    const rendered = await renderGoverned(body.template, envelope);
    if ('statusCode' in rendered) return rendered;
    ({ content, template } = rendered);
    governed = rendered.active && envelope.attachments.length === 0;
  } else {
    if (typeof input.subject !== 'string' || !input.subject.trim() || typeof input.text !== 'string' || !input.text.trim()) {
      return fail(400, 'invalid_request', 'subject and text are required for a custom email');
    }
    content = contentOf(envelope, { subject: envelope.subject, text: envelope.text, html: envelope.html ?? htmlFromText(envelope.text) });
  }
  const existing = await getEmailQueueItem(client, id);
  if (existing) {
    const same = existing.contentHash === emailContentHash(content) && existing.kind === common.kind && existing.basis === basis;
    if (!same) return fail(409, 'duplicate_idempotency_key', 'this idempotencyKey already holds a different email', { item: await withPlan(client, existing) });
    return json(200, { item: await withPlan(client, existing), created: false, duplicate: true });
  }
  const item = newItem({ id, content, basis, ...(template ? { template } : {}), governed, common, createdBy: actor.id, now });
  try {
    await putEmailQueueItem(client, item);
  } catch (error) {
    return conflict(error, await getEmailQueueItem(client, id));
  }
  return json(201, { item: await withPlan(client, item), created: true });
}

async function requireItem(client: DynamoDBDocumentClient, id: string) {
  if (!ID_PATTERN.test(id)) return { response: asResponse(fail(400, 'invalid_request', 'invalid email queue item id')) };
  const item = await getEmailQueueItem(client, id);
  return item ? { item } : { response: asResponse(fail(404, 'not_found', `email queue item ${id} not found`)) };
}

const revisionOf = (body: Record<string, unknown>): number | string => (
  Number.isInteger(body.revision) && (body.revision as number) >= 1 ? body.revision as number : 'revision (the content revision you were shown) is required'
);
const stale = (item: EmailQueueItem) => fail(409, 'revision_conflict', 'The item was edited; reload it and retry', { item: publicItem(item, new Map(), null) });

async function presentReview(client: DynamoDBDocumentClient, item: EmailQueueItem, actor: VerifiedActor): Promise<LambdaResponse> {
  const revision = (await listEmailQueueRevisions(client, item.id)).find((row) => row.revision === item.revision);
  if (!revision || revision.contentHash !== item.contentHash) return stale(item);
  const reviewToken = await presentEmailQueueRevision(client, item.id, item.revision, actor.id);
  const { content } = item;
  return json(200, {
    id: item.id,
    revision: item.revision,
    contentHash: item.contentHash,
    reviewToken,
    content: {
      from: content.from,
      to: content.recipients,
      cc: content.cc,
      bcc: content.bcc,
      ...(content.replyTo ? { replyTo: content.replyTo } : {}),
      subject: content.subject,
      text: content.text,
      html: content.html,
      ...(content.threadId ? { threadId: content.threadId } : {}),
      attachments: content.attachments,
    },
  });
}

type ApprovalOutcome = { ok: true; item: EmailQueueItem } | { ok: false; status: number; code: string; message: string };

/** Approve exactly the revision a review token was presented for; anything else is refused. */
async function approveOne(client: DynamoDBDocumentClient, actor: VerifiedActor, id: string, revision: number, reviewToken: string, now: Date): Promise<ApprovalOutcome> {
  const item = await getEmailQueueItem(client, id);
  if (!item) return { ok: false, status: 404, code: 'not_found', message: `email queue item ${id} not found` };
  if (item.status !== 'pending-approval' && item.status !== 'changes-requested') {
    return { ok: false, status: 409, code: 'not_approvable', message: `an item in ${item.status} cannot be approved` };
  }
  if (item.revision !== revision) return { ok: false, status: 409, code: 'revision_conflict', message: 'The item was edited; review the current revision' };
  if (!mayApproveCustom(actor, item)) return { ok: false, status: 403, code: 'approver_forbidden', message: `This revision requires approval from ${CUSTOM_APPROVER_EMAIL}` };
  const presented = (await listEmailQueueRevisions(client, id)).find((row) => row.revision === item.revision);
  if (!presented || presented.contentHash !== item.contentHash || !reviewToken || presented.presentedTo[actor.id] !== reviewToken) {
    return { ok: false, status: 409, code: 'review_required', message: 'Review this exact revision, then approve with the review token it returns' };
  }
  // Read-only here, and never fatal: the same check runs again at send time, where it stops the email.
  const problem = await preSendProblem(client, item).catch(() => null);
  if (problem) return { ok: false, status: 409, code: problem.code, message: problem.message };
  try {
    const approvedAt = now.toISOString();
    const updated = await updateEmailQueueItem(client, id, {
      expectedVersion: item.version,
      expectedRevision: item.revision,
      expectedStatus: item.status,
      patch: {
        status: 'scheduled',
        approvedAt,
        approval: { basis: 'alexey', reviewedBy: actor.id, reviewedAt: approvedAt, revision: item.revision },
        changeRequest: undefined,
        hold: undefined,
        rejection: undefined,
        failure: undefined,
      },
      history: [{ at: approvedAt, action: 'approved', by: actor.id, revision: item.revision }],
    });
    return { ok: true, item: updated };
  } catch (error) {
    if (error instanceof EmailQueueConflict) return { ok: false, status: 409, code: error.code, message: error.message };
    throw error;
  }
}

/** Bring the backlog Task in line after a change; the change itself is already committed. */
async function refreshBacklog(client: DynamoDBDocumentClient): Promise<void> {
  try {
    const now = new Date();
    const { items, plan } = await outboxPlan(client, now);
    await syncOutboxBacklogTask(client, { items, plan, now });
  } catch (error) {
    console.error(`email_outbox_backlog_refresh_failed: ${(error as Error)?.message || 'unknown error'}`);
  }
}

async function changeStatus(
  client: DynamoDBDocumentClient,
  actor: VerifiedActor,
  item: EmailQueueItem,
  body: Record<string, unknown>,
  options: { allowed: EmailQueueStatus[]; action: string; label: string; patch: Record<string, unknown>; note?: string },
): Promise<LambdaResponse> {
  const revision = revisionOf(body);
  if (typeof revision === 'string') return fail(400, 'invalid_request', revision);
  if (item.revision !== revision) return stale(item);
  if (!options.allowed.includes(item.status)) {
    return fail(409, 'not_allowed', `an item in ${item.status} cannot be ${options.label}`, { item: publicItem(item, new Map(), null) });
  }
  try {
    const updated = await updateEmailQueueItem(client, item.id, {
      expectedVersion: item.version,
      expectedRevision: item.revision,
      patch: options.patch,
      history: [{ at: new Date().toISOString(), action: options.action, by: actor.id, revision: item.revision, ...(options.note ? { note: options.note } : {}) }],
    });
    await refreshBacklog(client);
    return json(200, { item: await withPlan(client, updated) });
  } catch (error) {
    return conflict(error, await getEmailQueueItem(client, item.id));
  }
}

/** Start a new content revision; its approval starts over. */
async function newRevision(
  client: DynamoDBDocumentClient,
  actor: VerifiedActor,
  item: EmailQueueItem,
  next: { content: EmailContent; basis: EmailBasis; template?: EmailTemplateBinding; governed: boolean; action: string; note?: string },
): Promise<LambdaResponse> {
  const now = new Date().toISOString();
  const revision = item.revision + 1;
  const approval: EmailQueueItem['approval'] = next.governed
    ? { basis: 'governed', reviewedBy: GOVERNED_APPROVER, reviewedAt: now, revision }
    : undefined;
  const revisionRow: EmailQueueRevision = {
    revision, contentHash: emailContentHash(next.content), basis: next.basis, createdBy: actor.id, createdAt: now, presentedTo: {},
  };
  try {
    const updated = await updateEmailQueueItem(client, item.id, {
      expectedVersion: item.version,
      expectedRevision: item.revision,
      patch: {
        revision,
        content: next.content,
        contentHash: revisionRow.contentHash,
        basis: next.basis,
        template: next.template,
        status: next.governed ? 'scheduled' : 'pending-approval',
        approval,
        approvedAt: next.governed ? now : undefined,
        changeRequest: undefined,
        hold: undefined,
        failure: undefined,
        nextAttemptAt: undefined,
        ...(next.content.from !== item.content.from ? { slotDate: undefined } : {}),
        newRevision: revisionRow,
      },
      history: [{ at: now, action: next.action, by: actor.id, revision, ...(next.note ? { note: next.note } : {}) }],
    });
    await refreshBacklog(client);
    return json(200, { item: await withPlan(client, updated) });
  } catch (error) {
    return conflict(error, await getEmailQueueItem(client, item.id));
  }
}

const EDITABLE: EmailQueueStatus[] = ['pending-approval', 'changes-requested', 'held'];

async function editItem(client: DynamoDBDocumentClient, actor: VerifiedActor, item: EmailQueueItem, body: Record<string, unknown>): Promise<LambdaResponse> {
  const revision = revisionOf(body);
  if (typeof revision === 'string') return fail(400, 'invalid_request', revision);
  if (item.revision !== revision) return stale(item);
  if (!EDITABLE.includes(item.status)) return fail(409, 'not_editable', `an item in ${item.status} cannot be edited; hold it first`, { item: publicItem(item, new Map(), null) });
  if (item.revision >= MAX_REVISIONS_PER_ITEM) return fail(409, 'too_many_revisions', 'start a new item instead of editing this one further');
  if (!isRecord(body.patch)) return fail(400, 'invalid_request', 'patch is required');
  const patch = body.patch;
  const tags = patch.tags === undefined ? item.tags : validateTags(patch.tags);
  if (typeof tags === 'string') return fail(400, 'invalid_request', tags);
  const links = patch.links === undefined ? item.links : validateLinks(patch.links);
  if (typeof links === 'string') return fail(400, 'invalid_request', links);
  const touched = CONTENT_KEYS.filter((key) => patch[key] !== undefined);
  if (touched.length === 0) {
    try {
      const updated = await updateEmailQueueItem(client, item.id, {
        expectedVersion: item.version,
        expectedRevision: item.revision,
        patch: { tags, links },
        history: [{ at: new Date().toISOString(), action: 'tagged', by: actor.id, revision: item.revision }],
      });
      return json(200, { item: await withPlan(client, updated) });
    } catch (error) {
      return conflict(error, await getEmailQueueItem(client, item.id));
    }
  }
  // A patch replaces whole fields; `null` clears an optional one.
  const current: Record<string, unknown> = { ...item.content };
  for (const key of touched) {
    if (patch[key] === null && !['replyTo', 'threadId', 'html', 'attachments'].includes(key)) return fail(400, 'invalid_request', `${key} cannot be cleared`);
    if (patch[key] === null) delete current[key];
    else current[key] = patch[key];
  }
  // Attachments in a patch name stored files; the ones kept from the current revision are already resolved.
  if (patch.attachments !== undefined && patch.attachments !== null) {
    const attachments = await resolveAttachments(client, patch.attachments, actor);
    if (!attachments.ok) return attachmentRefusal(attachments);
    current.attachments = attachments.value;
  }
  const checked = validateAgainstSender(current);
  if (typeof checked === 'string') return fail(400, 'invalid_request', checked);
  // Edited copy is no longer the template's exact rendering, so a person approves it;
  // the template binding stays, so the item can still be re-rendered from it.
  return newRevision(client, actor, item, {
    content: contentOf(checked, { subject: checked.subject, text: checked.text, html: checked.html ?? htmlFromText(checked.text) }),
    basis: 'custom',
    template: item.template,
    governed: false,
    action: 'edited',
    note: touched.join(', '),
  });
}

async function rerenderItem(client: DynamoDBDocumentClient, actor: VerifiedActor, item: EmailQueueItem, body: Record<string, unknown>): Promise<LambdaResponse> {
  const revision = revisionOf(body);
  if (typeof revision === 'string') return fail(400, 'invalid_request', revision);
  if (item.revision !== revision) return stale(item);
  if (!item.template) return fail(409, 'not_governed', 'only an email rendered from a governed template can be re-rendered');
  if (!EDITABLE.includes(item.status)) return fail(409, 'not_editable', `an item in ${item.status} cannot be re-rendered; hold it first`);
  const envelope = validateAgainstSender({
    ...item.content, subject: 'governed', text: 'governed', html: undefined,
  });
  if (typeof envelope === 'string') return fail(422, 'envelope_invalid', envelope);
  const rendered = await renderGoverned({
    ...item.template,
    ...(body.values !== undefined ? { values: body.values } : {}),
  }, envelope);
  if ('statusCode' in rendered) return rendered;
  const governed = rendered.active && envelope.attachments.length === 0;
  return newRevision(client, actor, item, {
    content: rendered.content,
    basis: 'governed',
    template: rendered.template,
    governed,
    action: governed ? 'rerendered' : 'rerendered-needs-review',
    note: `template ${rendered.template.id} at ${rendered.template.revision}`
      + (!rendered.active ? ' is not active' : envelope.attachments.length ? ' with attachments, which the owner reviews' : ''),
  });
}

const settingsView = (settings: EmailQueueSettings) => ({
  ...settings, timezone: 'Europe/Berlin', sendHourBerlin: OUTBOX_SEND_HOUR_BERLIN,
});

export function isEmailQueueRoute(path: string): boolean {
  return path === ROOT || path.startsWith(`${ROOT}/`);
}

/** `/api/email-queue` and everything below it; null for any other path. */
export async function handleEmailQueueRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if (!isEmailQueueRoute(path)) return null;
  const now = new Date();
  const verb = method.toUpperCase();
  const read = async () => {
    const resolved = await actorFor(client, event, 'work-read');
    return resolved.response ? { response: resolved.response } : { actor: resolved.actor };
  };
  const write = async () => {
    const resolved = await actorFor(client, event, 'work-write');
    return resolved.response ? { response: resolved.response } : { actor: resolved.actor };
  };

  if (path === ROOT && verb === 'GET') {
    const auth = await read();
    if (auth.response) return auth.response;
    const query = event.queryStringParameters || {};
    return json(200, await emailQueueView(client, now, {
      status: query.status, tag: query.tag, basis: query.basis, q: query.q, campaignId: query.campaignId,
    }));
  }
  if (path === `${ROOT}/forecast` && verb === 'GET') {
    const auth = await read();
    if (auth.response) return auth.response;
    return json(200, (await emailQueueView(client, now)).pacing);
  }
  if (path === `${ROOT}/settings` && verb === 'GET') {
    const auth = await read();
    if (auth.response) return auth.response;
    return json(200, settingsView(await getEmailQueueSettings(client)));
  }
  if (path === `${ROOT}/settings` && verb === 'PUT') {
    const auth = await write();
    if (auth.response) return auth.response;
    if (!auth.actor.isAdmin) return fail(403, 'forbidden', 'Changing the daily limit requires an admin');
    const body = parseJsonObjectEventOrEmpty(event);
    if (!body) return fail(400, 'invalid_request', 'Invalid JSON body');
    const dailyLimit = Number(body.dailyLimit);
    if (!Number.isInteger(dailyLimit) || dailyLimit < MIN_DAILY_OUTREACH_LIMIT || dailyLimit > MAX_DAILY_OUTREACH_LIMIT) {
      return fail(400, 'invalid_request', `dailyLimit must be a whole number from ${MIN_DAILY_OUTREACH_LIMIT} to ${MAX_DAILY_OUTREACH_LIMIT}`);
    }
    const overrides = body.senderDailyLimits;
    if (overrides !== undefined && (!isRecord(overrides) || Object.entries(overrides).some(([sender, limit]) => (
      OUTBOX_SENDERS.get(sender)?.defaultDailyLimit === undefined
      || typeof limit !== 'number' || !Number.isInteger(limit)
      || limit < MIN_DAILY_OUTREACH_LIMIT || limit > MAX_DAILY_OUTREACH_LIMIT
    )))) {
      return fail(400, 'invalid_request', `senderDailyLimits must map senders with separate caps to whole numbers from ${MIN_DAILY_OUTREACH_LIMIT} to ${MAX_DAILY_OUTREACH_LIMIT}`);
    }
    if (!Number.isInteger(body.version) || Number(body.version) < 0) {
      return fail(400, 'invalid_request', 'version must be a non-negative whole number');
    }
    const senderDailyLimits = overrides === undefined
      ? (await getEmailQueueSettings(client)).senderDailyLimits
      : overrides as Record<string, number>;
    try {
      return json(200, settingsView(await setEmailQueueSettings(client, { dailyLimit, senderDailyLimits, expectedVersion: Number(body.version), updatedBy: auth.actor.id })));
    } catch (error) {
      return conflict(error, null);
    }
  }
  if (path === `${ROOT}/backlog-task` && verb === 'GET') {
    const auth = await read();
    if (auth.response) return auth.response;
    return json(200, { backlogTask: await backlogTaskView(client) });
  }
  if (path === `${ROOT}/drain` && verb === 'POST') {
    const auth = await write();
    if (auth.response) return auth.response;
    const body = parseJsonObjectEventOrEmpty(event) || {};
    return json(200, await drainEmailQueue(client, {
      ...(Number.isInteger(body.limit) ? { limit: Number(body.limit) } : {}),
      dryRun: body.dryRun === true,
      actorId: auth.actor.id,
    }));
  }
  if (path === `${ROOT}/items` && verb === 'POST') {
    const auth = await write();
    if (auth.response) return auth.response;
    const body = parseJsonObjectEventOrEmpty(event);
    if (!body) return fail(400, 'invalid_request', 'Invalid JSON body');
    const created = await createItem(client, body, auth.actor, now, 'api');
    if (created.statusCode === 201) await refreshBacklog(client);
    return created;
  }
  if (path === `${ROOT}/import` && verb === 'POST') {
    const auth = await write();
    if (auth.response) return auth.response;
    const body = parseJsonObjectEventOrEmpty(event);
    if (!body || !Array.isArray(body.drafts) || body.drafts.length === 0 || body.drafts.length > MAX_BATCH) {
      return fail(400, 'invalid_request', `drafts must list 1 to ${MAX_BATCH} drafts`);
    }
    // An import is one review batch: nothing is stored unless every draft is valid, and nothing is auto-approved.
    const prepared: EmailQueueItem[] = [];
    for (const draft of body.drafts as Record<string, unknown>[]) {
      if (!isRecord(draft)) return fail(400, 'invalid_request', 'every draft must be an object');
      const common = commonFields(draft, 'import');
      if (typeof common === 'string') return fail(400, 'invalid_request', common);
      const resolved = await contentWithAttachments(client, contentInput(draft), auth.actor);
      if (!resolved.ok) return resolved.response;
      const input = resolved.input;
      const envelope = validateAgainstSender(input);
      if (typeof envelope === 'string') return fail(400, 'invalid_request', envelope);
      if (typeof input.subject !== 'string' || !input.subject.trim() || typeof input.text !== 'string' || !input.text.trim()) {
        return fail(400, 'invalid_request', 'every draft needs a subject and text');
      }
      prepared.push(newItem({
        id: emailQueueItemId(common.idempotencyKey),
        content: contentOf(envelope, { subject: envelope.subject, text: envelope.text, html: envelope.html ?? htmlFromText(envelope.text) }),
        basis: 'custom',
        governed: false,
        common,
        createdBy: auth.actor.id,
        now,
      }));
    }
    const stored: EmailQueueItem[] = [];
    const duplicates: EmailQueueItem[] = [];
    for (const item of prepared) {
      const existing = await getEmailQueueItem(client, item.id);
      if (existing) {
        if (existing.contentHash !== item.contentHash) {
          return fail(409, 'duplicate_idempotency_key', `draft "${item.idempotencyKey}" already holds a different email`, { item: publicItem(existing, new Map(), null) });
        }
        duplicates.push(existing);
        continue;
      }
      try {
        await putEmailQueueItem(client, item);
      } catch (error) {
        return conflict(error, await getEmailQueueItem(client, item.id));
      }
      stored.push(item);
    }
    await refreshBacklog(client);
    return json(201, {
      items: [...stored, ...duplicates].map((item) => publicItem(item, new Map(), null)),
      created: stored.length,
      duplicates: duplicates.length,
    });
  }
  if (path === `${ROOT}/approve-batch` && verb === 'POST') {
    const auth = await write();
    if (auth.response) return auth.response;
    const body = parseJsonObjectEventOrEmpty(event);
    if (!body || !Array.isArray(body.items) || body.items.length === 0 || body.items.length > MAX_BATCH) {
      return fail(400, 'invalid_request', `items must list 1 to ${MAX_BATCH} of {id, revision, reviewToken}`);
    }
    const approved: Array<{ id: string; revision: number }> = [];
    const failed: Array<{ id: string; code: string; message: string }> = [];
    for (const entry of body.items as Record<string, unknown>[]) {
      const id = typeof entry?.id === 'string' ? entry.id : '';
      const outcome = isRecord(entry) && ID_PATTERN.test(id) && Number.isInteger(entry.revision) && typeof entry.reviewToken === 'string'
        ? await approveOne(client, auth.actor, id, entry.revision as number, entry.reviewToken.trim(), now)
        : { ok: false as const, status: 400, code: 'invalid_request', message: 'every item needs id, revision and reviewToken' };
      if (outcome.ok) approved.push({ id, revision: outcome.item.revision });
      else failed.push({ id, code: outcome.code, message: outcome.message });
    }
    if (approved.length > 0) await refreshBacklog(client);
    return json(failed.length > 0 ? 409 : 200, { approved, failed });
  }

  const match = path.match(/^\/api\/email-queue\/items\/([^/]+)(?:\/([a-z-]+))?$/);
  if (!match) return fail(404, 'not_found', 'Not found');
  const id = decodeURIComponent(match[1]);
  const action = match[2] || '';

  if (!action && verb === 'GET') {
    const auth = await read();
    if (auth.response) return auth.response;
    const found = await requireItem(client, id);
    if (found.response) return found.response;
    return json(200, {
      item: await withPlan(client, found.item),
      revisions: (await listEmailQueueRevisions(client, id)).map((row) => ({
        revision: row.revision, contentHash: row.contentHash, basis: row.basis, createdBy: row.createdBy, createdAt: row.createdAt,
      })),
    });
  }
  if (action === 'receipt' && verb === 'GET') {
    const auth = await read();
    if (auth.response) return auth.response;
    const found = await requireItem(client, id);
    if (found.response) return found.response;
    return found.item.receipt
      ? json(200, { id, revision: found.item.revision, status: found.item.status, receipt: found.item.receipt, failure: found.item.failure || null })
      : fail(404, 'no_receipt', 'This item has not been sent');
  }
  // Presenting the exact revision is a read: it shows the reviewer this content
  // and returns the token that lets that same reviewer approve it.
  if (action === 'review' && verb === 'GET') {
    const auth = await read();
    if (auth.response) return auth.response;
    const found = await requireItem(client, id);
    if (found.response) return found.response;
    return presentReview(client, found.item, auth.actor);
  }

  const body = parseJsonObjectEventOrEmpty(event) || {};
  const auth = await write();
  if (auth.response) return auth.response;
  const found = await requireItem(client, id);
  if (found.response) return found.response;
  const { item } = found;

  if (action === 'approve' && verb === 'POST') {
    const outcome = await approveOne(client, auth.actor, id, Number(body.revision), typeof body.reviewToken === 'string' ? body.reviewToken.trim() : '', now);
    if (!outcome.ok) return fail(outcome.status, outcome.code, outcome.message);
    await refreshBacklog(client);
    return json(200, { item: await withPlan(client, outcome.item) });
  }
  if (action === 'reject' && verb === 'POST') {
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : undefined;
    return changeStatus(client, auth.actor, item, body, {
      allowed: ['pending-approval', 'changes-requested', 'scheduled', 'held', 'failed', 'blocked'], action: 'rejected', label: 'rejected', note,
      patch: { status: 'rejected', rejection: { by: auth.actor.id, at: new Date().toISOString(), ...(note ? { note } : {}) }, hold: undefined, changeRequest: undefined },
    });
  }
  if (action === 'request-changes' && verb === 'POST') {
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : '';
    if (!note) return fail(400, 'invalid_request', 'note is required to request changes');
    return changeStatus(client, auth.actor, item, body, {
      allowed: ['pending-approval', 'scheduled', 'held'], action: 'changes-requested', label: 'sent back for changes', note,
      patch: { status: 'changes-requested', changeRequest: { by: auth.actor.id, at: new Date().toISOString(), note }, hold: undefined },
    });
  }
  if (action === 'hold' && verb === 'POST') {
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    return changeStatus(client, auth.actor, item, body, {
      allowed: ['scheduled'], action: 'held', label: 'held', note: reason || undefined,
      patch: { status: 'held', hold: { by: auth.actor.id, at: new Date().toISOString(), ...(reason ? { reason } : {}) } },
    });
  }
  if (action === 'release' && verb === 'POST') {
    // A released item rejoins the back of the queue rather than jumping ahead of what was approved meanwhile.
    return changeStatus(client, auth.actor, item, body, {
      allowed: ['held'], action: 'released', label: 'released',
      patch: { status: 'scheduled', approvedAt: new Date().toISOString(), hold: undefined },
    });
  }
  if (action === 'retry' && verb === 'POST') {
    const revision = revisionOf(body);
    if (typeof revision === 'string') return fail(400, 'invalid_request', revision);
    if (item.revision !== revision) return stale(item);
    if (item.status !== 'failed' && item.status !== 'blocked') {
      return fail(409, 'not_retryable', `an item in ${item.status} cannot be retried; only a failed or blocked item can`, { item: publicItem(item, new Map(), null) });
    }
    const problem = await preSendProblem(client, item);
    if (problem) return fail(409, problem.code, problem.message);
    return changeStatus(client, auth.actor, item, body, {
      allowed: ['failed', 'blocked'], action: 'requeued', label: 'retried',
      patch: { status: 'scheduled', approvedAt: new Date().toISOString(), failure: undefined, nextAttemptAt: undefined, attempts: 0 },
    });
  }
  if (action === 'rerender' && verb === 'POST') return rerenderItem(client, auth.actor, item, body);
  if (!action && verb === 'PUT') return editItem(client, auth.actor, item, body);

  return fail(405, 'method_not_allowed', `${verb} is not allowed on ${path}`);
}
