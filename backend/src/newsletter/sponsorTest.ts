/**
 * A test copy of the approved newsletter for the booked sponsor, with a copy
 * for the owner (docs/newsletter-email.md "Sponsor test copy").
 *
 * The internal test (./relayTransport.ts `testSendApproved`) goes only to the
 * fixed owner destinations, and Relay's campaign test-send refuses any other
 * address, so a sponsor copy goes through DataOps' sponsor mail channel
 * instead: Orin's mailbox via the Gmail API (`deliverRenderedEmail`), as a
 * new email with a "[TEST]" subject. It is not a reply in the booking thread:
 * Gmail threads a message only when its subject matches the thread's.
 *
 * The server fixes every recipient: To is the slot's recorded sponsor route
 * (the address `email-sponsor` used for this booking), or the proof recipient
 * the owner recorded from the sponsor's own request (./sponsorProof.ts), Cc is the owner,
 * nothing else. The request names the sponsor, recipient, version and payload
 * hash the owner confirmed; any of them changing refuses the send. The content is the current approval's frozen
 * payload, re-verified against its hash, with only the per-recipient
 * Mailchimp account links disabled (as on the public web view).
 *
 * Nothing else changes: no Relay call, and the draft item (approval, test
 * receipt, last test, delivery, version) is never written. Each request is
 * recorded once under its request id, and a replay returns that record
 * without sending again. One sponsor test per slot runs at a time.
 */
import { createHash } from 'crypto';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import type { NewsletterIssue, NewsletterSlotPosition } from '../db/newsletterIssues';
import { listTasksByCardConsistent } from '../db/tasks';
import { TABLE_ARTIFACTS } from '../db/tableNames';
import { isBlockedRecipient, isOwnOrganization, OWNER_WORK_EMAIL } from '../identity/operatingIdentities';
import { deliverRenderedEmail, SPONSOR_DOC_EMAIL_FROM, type SponsorDocEmailDelivery } from '../sponsorDocs/emailDelivery';
import type { BlockActor } from './blocksEdit';
import { BlocksError } from './blocksErrors';
import { appendBlockRevisions, requireBlockSet } from './blocksStore';
import { approvalState, renderDraft } from './draftApproval';
import { disableAccountLinks, disableAccountLinksText } from './emailRender';
import { approvedPayload } from './relayTransport';
import { currentSponsorProof, type SponsorProofRecipient } from './sponsorProof';
import { requireSponsorRoute, ROUTE_SOURCE_TASK_REFS, SponsorRouteError } from './sponsorRoute';

/** The only copy: the owner's work mailbox. */
export const SPONSOR_TEST_CC: readonly string[] = [OWNER_WORK_EMAIL];
/** A sponsor-test lock older than this was left by a request that died. */
export const SPONSOR_TEST_LOCK_MS = 2 * 60_000;

export type SponsorTestState = 'sending' | 'sent' | 'failed' | 'unknown';

export interface SponsorTestRecord {
  requestId: string;
  slot: NewsletterSlotPosition;
  sponsor: string;
  recipient: string;
  cc: string[];
  sender: string;
  payloadHash: string;
  approvedVersion: number;
  subject: string;
  sentHtmlSha256: string;
  state: SponsorTestState;
  requestedAt: string;
  requestedBy: string;
  requestedByName?: string | null;
  finishedAt?: string;
  gmailMessageId?: string;
  gmailThreadId?: string;
  reason?: string;
  error?: string;
}

export interface SponsorTestTarget {
  slot: NewsletterSlotPosition;
  sponsor: string;
  ready: boolean;
  reason?: string;
  recipient: string | null;
  cc: string[];
  sender: string;
  approvedVersion: number | null;
  payloadHash: string | null;
  /** Set when the recipient is a recorded proof recipient rather than the booking route. */
  proofRecipient?: { contactId: string; messageId: string };
}

const recordKey = (issueId: string, requestId: string) => ({ PK: `NL_DELIVERY#${issueId}`, SK: `SPONSOR_TEST#${requestId}` });
const lockKey = (issueId: string, slot: string) => ({ PK: `NL_DELIVERY#${issueId}`, SK: `SPONSOR_TEST_LOCK#${slot}` });

/** Gmail reasons after which the email may have gone out. */
const UNKNOWN_REASONS = new Set(['gmail_unreachable', 'gmail_message_id_missing']);

function cleanSlot(input: unknown, issue: Pick<NewsletterIssue, 'kind'>): NewsletterSlotPosition {
  const slot = String(input || '').trim();
  if (slot === 'primary' || (slot === 'secondary' && issue.kind === 'weekly')) return slot;
  throw new BlocksError(`slot must be primary${issue.kind === 'weekly' ? ' or secondary' : ''}.`, 400, 'slot_invalid');
}

function cleanRequestId(input: unknown): string {
  const value = String(input || '').trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(value)) throw new BlocksError('requestId (8-80 letters, digits, - or _) is required so a retry never sends twice.', 400, 'request_id_missing');
  return value;
}

/** Who a sponsor test of `slot` goes to, from the booking alone; `reason` says why it cannot go yet. */
function slotTarget(issue: Pick<NewsletterIssue, 'id' | 'slots'>, slot: NewsletterSlotPosition, proof: SponsorProofRecipient | null = null): Omit<SponsorTestTarget, 'approvedVersion' | 'payloadHash'> {
  const booked = issue.slots?.[slot];
  const sponsor = String(booked?.sponsor || '').trim();
  const base = { slot, sponsor, cc: [...SPONSOR_TEST_CC], sender: SPONSOR_DOC_EMAIL_FROM, recipient: null };
  if (!sponsor) return { ...base, ready: false, reason: `The ${slot} slot has no booked sponsor.` };
  if (isOwnOrganization({ organizationId: booked?.organizationId, name: sponsor })) {
    return { ...base, ready: false, reason: 'The slot is booked for DataTalks.Club itself; use "Send test to me".' };
  }
  if (proof) {
    const recipient = proof.recipient.trim().toLowerCase();
    const proofBase = { ...base, recipient, proofRecipient: { contactId: proof.contactId, messageId: proof.messageId } };
    if (isBlockedRecipient(recipient) || SPONSOR_TEST_CC.includes(recipient)) {
      return { ...proofBase, ready: false, reason: `The proof recipient ${recipient} is not a sponsor mailbox.` };
    }
    return { ...proofBase, ready: true };
  }
  let route;
  try {
    route = requireSponsorRoute(booked?.route, `The ${slot} slot of ${issue.id}`);
  } catch (error) {
    if (error instanceof SponsorRouteError) {
      return { ...base, ready: false, reason: 'No sponsor address is recorded yet. Send the sponsor email (email-sponsor) first; the test goes to the address it used.' };
    }
    throw error;
  }
  const recipient = route.to.trim().toLowerCase();
  if (route.sender !== SPONSOR_DOC_EMAIL_FROM) {
    return { ...base, recipient, ready: false, reason: `The sponsor route was sent from ${route.sender}, not ${SPONSOR_DOC_EMAIL_FROM}.` };
  }
  if (isBlockedRecipient(recipient) || SPONSOR_TEST_CC.includes(recipient)) {
    return { ...base, recipient, ready: false, reason: `The sponsor route address ${recipient} is not a sponsor mailbox.` };
  }
  return { ...base, recipient, ready: true };
}

/** Every sponsor test recorded for the issue, newest first. Read-only. */
export async function listSponsorTests(client: DynamoDBDocumentClient, issueId: string): Promise<SponsorTestRecord[]> {
  const items: SponsorTestRecord[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new QueryCommand({
      TableName: TABLE_ARTIFACTS,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: { ':pk': `NL_DELIVERY#${issueId}`, ':sk': 'SPONSOR_TEST#' },
      ExclusiveStartKey: start,
      ConsistentRead: true,
    }));
    for (const item of page.Items || []) items.push(publicRecord(item));
    start = page.LastEvaluatedKey;
  } while (start);
  return items.sort((left, right) => right.requestedAt.localeCompare(left.requestedAt));
}

function publicRecord(item: Record<string, unknown>): SponsorTestRecord {
  const { PK: _pk, SK: _sk, ...rest } = item;
  return rest as unknown as SponsorTestRecord;
}

/** Who a sponsor test of `slot` would reach and for which approval; reads only. */
export async function sponsorTestTarget(
  client: DynamoDBDocumentClient,
  issue: Pick<NewsletterIssue, 'id' | 'kind' | 'slots'>,
  slotInput: unknown,
): Promise<SponsorTestTarget> {
  const slot = cleanSlot(slotInput, issue);
  const target = slotTarget(issue, slot, await currentSponsorProof(client, issue, slot));
  const set = await requireBlockSet(client, issue.id);
  const current = set.approval && approvalState(set, renderDraft(set, { kind: issue.kind })) === 'current' ? set.approval : null;
  return {
    ...target,
    ...(target.ready && !current ? { ready: false, reason: 'The draft has no current owner approval; approve the current email first.' } : {}),
    approvedVersion: current?.draftVersion ?? null,
    payloadHash: current?.payloadHash ?? null,
  };
}

async function takeLock(client: DynamoDBDocumentClient, issueId: string, slot: string, requestId: string): Promise<void> {
  const now = Date.now();
  try {
    await client.send(new PutCommand({
      TableName: TABLE_ARTIFACTS,
      Item: { ...lockKey(issueId, slot), requestId, lockedAt: now },
      ConditionExpression: 'attribute_not_exists(PK) OR lockedAt < :stale',
      ExpressionAttributeValues: { ':stale': now - SPONSOR_TEST_LOCK_MS },
    }));
  } catch (error) {
    if ((error as { name?: string })?.name === 'ConditionalCheckFailedException') {
      throw new BlocksError('Another sponsor test of this slot is being sent; wait for it to finish.', 409, 'sponsor_test_running');
    }
    throw error;
  }
}

async function releaseLock(client: DynamoDBDocumentClient, issueId: string, slot: string, requestId: string): Promise<void> {
  await client.send(new DeleteCommand({
    TableName: TABLE_ARTIFACTS,
    Key: lockKey(issueId, slot),
    ConditionExpression: 'requestId = :id',
    ExpressionAttributeValues: { ':id': requestId },
  })).catch(() => undefined);
}

/** The slot's `email-sponsor` Task: the send that established the route owns this one too. */
async function owningTaskId(client: DynamoDBDocumentClient, issue: Pick<NewsletterIssue, 'id' | 'cardId'>, slot: NewsletterSlotPosition): Promise<string> {
  const ref = Object.entries(ROUTE_SOURCE_TASK_REFS).find(([, position]) => position === slot)?.[0];
  const task = issue.cardId && ref ? (await listTasksByCardConsistent(client, issue.cardId)).find((item) => item.templateTaskRef === ref) : undefined;
  if (!task) throw new BlocksError(`${issue.id} has no ${ref || 'email-sponsor'} Task to own the sponsor test.`, 422, 'sponsor_test_task_missing');
  return task.id;
}

function outcomeOf(delivery: SponsorDocEmailDelivery): SponsorTestState {
  if (delivery.state === 'sent' && delivery.messageId) return 'sent';
  const reason = delivery.reason || '';
  if (UNKNOWN_REASONS.has(reason) || /^gmail_http_5\d\d$/.test(reason)) return 'unknown';
  return 'failed';
}

export interface SponsorTestOutcome {
  record: SponsorTestRecord;
  replayed: boolean;
}

/**
 * Send the approved payload to the slot's booked sponsor with a copy for the
 * owner. `sponsor`, `recipient`, `version` and `payloadHash` are what the owner saw.
 */
export async function sendSponsorTest(
  client: DynamoDBDocumentClient,
  issue: Pick<NewsletterIssue, 'id' | 'kind' | 'slots' | 'cardId'>,
  input: { slot: unknown; sponsor: unknown; recipient: unknown; version: unknown; payloadHash: unknown; requestId: unknown },
  actor: BlockActor,
): Promise<SponsorTestOutcome> {
  const slot = cleanSlot(input.slot, issue);
  const requestId = cleanRequestId(input.requestId);
  const prior = (await client.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: recordKey(issue.id, requestId), ConsistentRead: true }))).Item;
  if (prior) return { record: publicRecord(prior), replayed: true };

  const target = slotTarget(issue, slot, await currentSponsorProof(client, issue, slot));
  if (!target.ready || !target.recipient) {
    throw new BlocksError(target.reason || 'The slot has no sponsor to test.', 422, 'sponsor_test_not_ready');
  }
  const confirmedSponsor = String(input.sponsor || '').trim();
  if (confirmedSponsor !== target.sponsor) {
    throw new BlocksError(
      `The ${slot} slot is now booked for ${target.sponsor}, not ${confirmedSponsor || '(none)'}; reload and confirm the sponsor again.`,
      409,
      'sponsor_changed',
      { sponsor: target.sponsor, recipient: target.recipient },
    );
  }
  const confirmed = String(input.recipient || '').trim().toLowerCase();
  if (confirmed !== target.recipient) {
    throw new BlocksError(
      `The booked sponsor's address is now ${target.recipient}, not ${confirmed || '(none)'}; reload and confirm the recipient again.`,
      409,
      'sponsor_recipient_changed',
      { recipient: target.recipient },
    );
  }
  const set = await requireBlockSet(client, issue.id);
  const payload = await approvedPayload(client, set, issue.kind);
  const approvedVersion = set.approval!.draftVersion;
  if (input.version !== approvedVersion || input.payloadHash !== payload.payloadHash) {
    throw new BlocksError(
      `The approval is now for version ${approvedVersion}; review the current approved email before sending it to the sponsor.`,
      409,
      'draft_changed',
      { approvedVersion, payloadHash: payload.payloadHash },
    );
  }
  const taskId = await owningTaskId(client, issue, slot);
  const html = disableAccountLinks(payload.html);
  const text = disableAccountLinksText(payload.text);
  const subject = `[TEST] ${payload.subject}`;
  const now = new Date().toISOString();
  const record: SponsorTestRecord = {
    requestId,
    slot,
    sponsor: target.sponsor,
    recipient: target.recipient,
    cc: [...target.cc],
    sender: target.sender,
    payloadHash: payload.payloadHash,
    approvedVersion,
    subject,
    sentHtmlSha256: createHash('sha256').update(html).digest('hex'),
    state: 'sending',
    requestedAt: now,
    requestedBy: actor.id,
    requestedByName: actor.name,
  };

  await takeLock(client, issue.id, slot, requestId);
  try {
    try {
      await client.send(new PutCommand({
        TableName: TABLE_ARTIFACTS,
        Item: { ...recordKey(issue.id, requestId), ...record },
        ConditionExpression: 'attribute_not_exists(PK)',
      }));
    } catch (error) {
      if ((error as { name?: string })?.name !== 'ConditionalCheckFailedException') throw error;
      const recorded = (await client.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: recordKey(issue.id, requestId), ConsistentRead: true }))).Item || {};
      return { record: publicRecord(recorded), replayed: true };
    }

    let delivery: SponsorDocEmailDelivery | null = null;
    let state: SponsorTestState = 'unknown';
    let error = '';
    try {
      delivery = await deliverRenderedEmail(client, {
        draft: { subject, body: text, html },
        recipients: [target.recipient],
        cc: [...target.cc],
        taskId,
      });
      state = outcomeOf(delivery);
      if (state !== 'sent') error = delivery.message || delivery.reason || delivery.state;
    } catch (failure) {
      // An exception after the request was built leaves the outcome open.
      error = (failure as Error).message;
    }
    const finished: SponsorTestRecord = {
      ...record,
      state,
      finishedAt: new Date().toISOString(),
      ...(delivery?.messageId ? { gmailMessageId: delivery.messageId } : {}),
      ...(delivery?.threadId ? { gmailThreadId: delivery.threadId } : {}),
      ...(delivery?.reason ? { reason: delivery.reason } : {}),
      ...(error ? { error: state === 'unknown' ? `${error} The email may have been sent: check Orin's Sent folder before sending another test.` : error } : {}),
    };
    await client.send(new UpdateCommand({
      TableName: TABLE_ARTIFACTS,
      Key: recordKey(issue.id, requestId),
      UpdateExpression: 'SET #state = :state, finishedAt = :at, gmailMessageId = :mid, gmailThreadId = :tid, reason = :reason, #error = :error',
      ExpressionAttributeNames: { '#state': 'state', '#error': 'error' },
      ExpressionAttributeValues: {
        ':state': finished.state,
        ':at': finished.finishedAt,
        ':mid': finished.gmailMessageId || '',
        ':tid': finished.gmailThreadId || '',
        ':reason': finished.reason || '',
        ':error': finished.error || '',
      },
    }));
    await appendBlockRevisions(client, issue.id, [{
      blockId: '',
      blockType: 'draft',
      origin: 'sponsor-test',
      createdAt: finished.finishedAt!,
      actorUserId: actor.id,
      actorName: actor.name,
      detail: `sponsor test of payload ${payload.payloadHash.slice(0, 12)} (approved version ${approvedVersion}) from ${target.sender} to ${target.recipient}, cc ${target.cc.join(', ')}: ${finished.state}`
        + (finished.gmailMessageId ? ` (Gmail message ${finished.gmailMessageId})` : '')
        + (finished.error ? `: ${finished.error}` : ''),
      before: null,
      after: null,
    }]).catch(() => undefined);
    return { record: finished, replayed: false };
  } finally {
    await releaseLock(client, issue.id, slot, requestId);
  }
}
