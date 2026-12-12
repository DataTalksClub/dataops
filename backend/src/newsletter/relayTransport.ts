/**
 * Relay as transport only: hand the owner-approved, frozen newsletter payload
 * to Relay's native campaign API and let Relay test-send or schedule it.
 *
 * DataOps never sends blocks, never asks Relay to render, and never reads
 * content back. The only Relay endpoints used are the client campaign API
 * (`docs/api.md` "Campaign API" in DataTalksClub/relay):
 *
 *   GET  /api/campaigns/<key>            status of the campaign DataOps created
 *   PUT  /api/campaigns/<key>            save the payload as a draft campaign
 *   POST /api/campaigns/<key>/test-send  send the draft to allow-listed testers
 *   POST /api/campaigns/<key>/queue      confirm a future `scheduled_at`
 *   POST /api/campaigns/<key>/cancel     cancel before sending starts
 *
 * Guards: every call needs a current owner approval and the frozen payload
 * whose hash it names (nothing reaches Relay before approval); scheduling takes
 * a lock on the draft with an optimistic write before any Relay call, so a
 * double click or a second tab cannot schedule twice; a retry after a lost
 * response adopts a campaign Relay already holds with the same payload hash
 * instead of creating another; a test send is recorded under its request id so
 * replaying it returns the first result instead of sending again.
 *
 * The API key is read from the DataOps secret store, sent only as a header,
 * and never logged or returned.
 */
import type { NewsletterIssue } from '../db/newsletterIssues';
import { createHash } from 'crypto';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_ARTIFACTS } from '../db/tableNames';
import { OWNER_WORK_EMAIL } from '../identity/operatingIdentities';
import { readRuntimeSecret } from '../secrets/reader';
import type { DraftDelivery, DraftLastTest, DraftTestReceipt, IssueBlockSet } from './blocks';
import { BlocksError } from './blocksErrors';
import {
  appendBlockRevisions,
  BlockSetVersionConflict,
  deleteWebView,
  getFrozenPayload,
  putBlockSet,
  putWebView,
  requireBlockSet,
  type FrozenPayload,
} from './blocksStore';
import type { BlockActor } from './blocksEdit';
import { approvalState, LOCKED_DELIVERY, payloadHashOf, renderDraft, testReceiptState } from './draftApproval';
import { staleDateProblems } from './draftReadiness';
import { SUBJECT_SUFFIX } from './sponsorBlocks';

export type RelayTarget = 'production' | 'dev';

export const RELAY_TARGET_CONFIG: Record<RelayTarget, { url: string; secret: string; secretField?: string }> = {
  production: { url: 'https://relay.datatalks.club', secret: 'relay-production.dtc-newsletter-api-key' },
  // The dev secret's value is a JSON object of keys; the API key is RELAY_API_KEY.
  dev: { url: 'https://dev.relay.datatalks.club', secret: 'relay-dev.api-keys', secretField: 'RELAY_API_KEY' },
};

/** The newsletter's Relay client and audience (`docs/public-signup/README.md` in Relay). */
export const RELAY_CLIENT = 'dtc-newsletter';
export const DEFAULT_RELAY_AUDIENCE = 'dtc';
export const RELAY_TIMEOUT_MS = 20_000;
/** Primary recipient recorded on the test receipt; every send also includes the fixed copy below. */
export const TEST_RECIPIENT = OWNER_WORK_EMAIL;
export const TEST_RECIPIENTS: readonly string[] = [TEST_RECIPIENT, 'dev+orin@dtcdev.click'];
/**
 * The shortest lead DataOps accepts. Relay itself only needs `scheduled_at` to
 * be in the future when it is queued (a past time would be sent at once), so a
 * minute leaves room for the save, re-read and queue calls.
 */
export const MIN_SCHEDULE_LEAD_MS = 60_000;
/** Right before queueing, the saved time must still be at least this far ahead, or nothing is queued. */
export const MIN_QUEUE_LEAD_MS = 15_000;
export const MAX_SCHEDULE_AHEAD_MS = 60 * 86_400_000;

export function relayTarget(): RelayTarget {
  return process.env.RELAY_NEWSLETTER_TARGET === 'dev' ? 'dev' : 'production';
}

export function relayAudience(): string {
  return (process.env.RELAY_NEWSLETTER_AUDIENCE || DEFAULT_RELAY_AUDIENCE).trim();
}

export class RelayError extends Error {
  constructor(message: string, public readonly status = 502, public readonly code = 'relay_error', public readonly relayStatus = 0) {
    super(message);
  }
}

export interface RelayDeps {
  fetchImpl: typeof fetch;
  readSecret: (name: string) => Promise<string>;
  now: () => number;
}

const deps: RelayDeps = { fetchImpl: (...args) => globalThis.fetch(...args), readSecret: readRuntimeSecret, now: () => Date.now() };

/** Tests swap the network, the secret store and the clock; returns a restore function. */
export function setRelayDepsForTests(next: Partial<RelayDeps>): () => void {
  const previous = { ...deps };
  Object.assign(deps, next);
  return () => Object.assign(deps, previous);
}

async function relayKey(target: RelayTarget): Promise<string> {
  const config = RELAY_TARGET_CONFIG[target];
  let raw: string;
  try {
    raw = await deps.readSecret(config.secret);
  } catch (error) {
    throw new RelayError(
      `Relay ${target} API key unavailable: DataOps secret ${config.secret} could not be read (${(error as Error).message}).`,
      503,
      'relay_credentials_missing',
    );
  }
  let key = raw.trim();
  if (config.secretField) {
    try {
      key = String((JSON.parse(raw) as Record<string, unknown>)[config.secretField] || '').trim();
    } catch {
      key = '';
    }
  }
  if (!key) throw new RelayError(`DataOps secret ${config.secret} has no Relay API key.`, 503, 'relay_credentials_missing');
  return key;
}

export interface RelayCampaign {
  external_key: string;
  status: string;
  subject?: string;
  preview_text?: string;
  html_body?: string;
  text_body?: string;
  scheduled_at?: string | null;
  sent_at?: string | null;
  metadata?: Record<string, unknown>;
  recipient_count?: number;
  sent_count?: number;
}

export interface CampaignBody {
  subject: string;
  preview_text: string;
  html_body: string;
  text_body: string;
  scheduled_at?: string;
  metadata: Record<string, unknown>;
}

export interface TestSendResult {
  status: string;
  sent_count?: number;
  recipients?: { email: string; message_id?: string }[];
  not_attempted?: string[];
  unconfirmed_email?: string;
}

export interface QueueResult {
  campaign: RelayCampaign;
  queued?: boolean;
  already_queued?: boolean;
  scheduled?: boolean;
}

export interface RelayCampaignClient {
  target: RelayTarget;
  getCampaign(key: string): Promise<RelayCampaign | null>;
  putCampaign(key: string, body: CampaignBody): Promise<RelayCampaign>;
  testSend(key: string, emails: string[]): Promise<TestSendResult>;
  queue(key: string): Promise<QueueResult>;
  cancel(key: string): Promise<{ campaign: RelayCampaign; cancelled: boolean }>;
}

export async function relayCampaignClient(target: RelayTarget = relayTarget()): Promise<RelayCampaignClient> {
  const config = RELAY_TARGET_CONFIG[target];
  const key = await relayKey(target);
  const scope = { client: RELAY_CLIENT, audience: relayAudience() };

  async function call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    const label = `Relay ${target} ${method} ${path.split('?')[0]}`;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    let response: Response;
    try {
      response = await deps.fetchImpl(`${config.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          accept: 'application/json',
          ...(payload ? { 'content-type': 'application/json' } : {}),
        },
        body: payload,
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      });
    } catch (error) {
      const name = (error as { name?: string })?.name;
      const reason = name === 'TimeoutError' || name === 'AbortError' ? `timed out after ${RELAY_TIMEOUT_MS / 1000}s` : (error as Error)?.message || 'network error';
      throw new RelayError(`${label} failed: ${reason}. The outcome is unknown; check the delivery status before retrying.`, 504, 'relay_unreachable');
    }
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const hint = response.status === 403 && !text.trim().startsWith('{')
        ? " (a bare 403 is Relay's CloudFront WAF body-size rule: the campaign path must be exempt for authenticated API writes)"
        : '';
      throw new RelayError(`${label} returned HTTP ${response.status}: ${text.slice(0, 300)}${hint}`, response.status === 404 ? 404 : 502, 'relay_http_error', response.status);
    }
    if (data === null) throw new RelayError(`${label} returned a non-JSON body.`, 502, 'relay_bad_response', response.status);
    return { status: response.status, data: data as T };
  }

  const path = (campaignKey: string, suffix = '') => `/api/campaigns/${encodeURIComponent(campaignKey)}${suffix}`;
  return {
    target,
    async getCampaign(campaignKey) {
      try {
        const query = `?client=${encodeURIComponent(scope.client)}&audience=${encodeURIComponent(scope.audience)}`;
        return (await call<{ campaign: RelayCampaign }>('GET', `${path(campaignKey)}${query}`)).data.campaign;
      } catch (error) {
        if (error instanceof RelayError && error.relayStatus === 404) return null;
        throw error;
      }
    },
    async putCampaign(campaignKey, body) {
      return (await call<{ campaign: RelayCampaign }>('PUT', path(campaignKey), { ...scope, ...body })).data.campaign;
    },
    async testSend(campaignKey, emails) {
      return (await call<TestSendResult>('POST', path(campaignKey, '/test-send'), { ...scope, emails })).data;
    },
    async queue(campaignKey) {
      return (await call<QueueResult>('POST', path(campaignKey, '/queue'), scope)).data;
    },
    async cancel(campaignKey) {
      return (await call<{ campaign: RelayCampaign; cancelled: boolean }>('POST', path(campaignKey, '/cancel'), scope)).data;
    },
  };
}

// ------------------------------------------------------------------ guards

/** One Relay campaign per delivery attempt; a cancelled campaign cannot be edited again in Relay. */
export function campaignKeyFor(set: Pick<IssueBlockSet, 'issueId'>, issueNumber: number | undefined, attempt: number): string {
  const base = `dataops-newsletter-${issueNumber ? `${issueNumber}-` : ''}${set.issueId.slice(0, 12)}`;
  return attempt > 1 ? `${base}-r${attempt}` : base;
}

function currentAttempt(set: IssueBlockSet): number {
  const delivery = set.delivery;
  if (!delivery) return 1;
  const attempt = delivery.attempt || 1;
  return delivery.state === 'cancelled' ? attempt + 1 : attempt;
}

/** The frozen payload of the current approval, re-verified byte for byte. */
export async function approvedPayload(client: DynamoDBDocumentClient, set: IssueBlockSet, kind: NewsletterIssue['kind']): Promise<FrozenPayload> {
  const render = renderDraft(set, { kind });
  if (approvalState(set, render) !== 'current' || !set.approval) {
    throw new BlocksError(
      set.approval
        ? 'The approval is stale: the draft changed after it was approved. Review and approve the current email first.'
        : 'The draft has no owner approval. Review the email and approve it first; nothing goes to Relay before that.',
      409,
      'approval_required',
    );
  }
  const payload = await getFrozenPayload(client, set.issueId, set.approval.payloadHash);
  if (!payload || payloadHashOf(payload) !== set.approval.payloadHash) {
    throw new BlocksError('The approved payload is missing or does not match its hash; approve the draft again.', 409, 'approval_payload_invalid');
  }
  if (kind === 'weekly' && !payload.subject.trim().endsWith(SUBJECT_SUFFIX)) {
    throw new BlocksError(
      `The weekly subject must end with the "${SUBJECT_SUFFIX.trim()}" suffix; save the subject again to add it automatically, then approve, test and schedule the new version.`,
      422,
      'subject_suffix_missing',
    );
  }
  return payload;
}

const metadataFor = (payload: FrozenPayload) => ({
  source_system: 'dataops-newsletter',
  dataops_issue_id: payload.issueId,
  dataops_payload_sha256: payload.payloadHash,
  dataops_draft_version: payload.draftVersion,
});

const campaignBody = (payload: FrozenPayload, scheduledAt?: string): CampaignBody => ({
  subject: payload.subject,
  preview_text: payload.previewText,
  html_body: payload.html,
  text_body: payload.text,
  ...(scheduledAt ? { scheduled_at: scheduledAt } : {}),
  metadata: metadataFor(payload),
});

const sameHtml = (campaign: RelayCampaign, payload: FrozenPayload) =>
  createHash('sha256').update(campaign.html_body || '').digest('hex') === createHash('sha256').update(payload.html).digest('hex');

function holdsPayload(campaign: RelayCampaign, payload: FrozenPayload): boolean {
  return campaign.metadata?.dataops_payload_sha256 === payload.payloadHash;
}

// ------------------------------------------------------------------ test send

/** A test-send lock older than this was left by a request that died; it no longer blocks anything. */
export const TEST_LOCK_MS = 2 * 60_000;

function testLocked(set: IssueBlockSet): boolean {
  return Boolean(set.testLock && Date.now() - Date.parse(set.testLock.at) < TEST_LOCK_MS);
}

/** Release the test lock and remember the outcome, so the review page can ask the owner to confirm that test. */
async function releaseTestLock(client: DynamoDBDocumentClient, issueId: string, requestId: string, lastTest: DraftLastTest): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const set = await requireBlockSet(client, issueId);
    if (set.testLock?.requestId !== requestId) return;
    try {
      await putBlockSet(client, { ...set, testLock: null, lastTest, version: set.version + 1 }, set.version);
      return;
    } catch (error) {
      if (!(error instanceof BlockSetVersionConflict)) throw error;
    }
  }
}

const testKey = (issueId: string, requestId: string) => ({ PK: `NL_DELIVERY#${issueId}`, SK: `TEST#${requestId}` });

export interface TestSendOutcome {
  requestId: string;
  campaignKey: string;
  emails: string[];
  status: string;
  sentCount: number;
  replayed: boolean;
  detail: TestSendResult | null;
}

/** Always send to both fixed destinations, regardless of the acting owner. */
function ownerRecipients(input: unknown): string[] {
  if (input !== undefined && input !== null) {
    const given = Array.isArray(input) ? input.map((item) => String(item || '').trim().toLowerCase()) : null;
    if (!given || given.some((email) => !TEST_RECIPIENTS.includes(email))) {
      throw new BlocksError(`Test emails go only to ${TEST_RECIPIENTS.join(' and ')}; leave out "emails".`, 400, 'test_recipient_not_owner');
    }
  }
  return [...TEST_RECIPIENTS];
}

function cleanRequestId(input: unknown): string {
  const value = String(input || '').trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(value)) throw new BlocksError('requestId (8-80 letters, digits, - or _) is required so a retry never sends twice.', 400, 'request_id_missing');
  return value;
}

/**
 * Send the approved payload to TEST_RECIPIENT through Relay. The draft
 * campaign it needs is created (or refreshed) with exactly the approved bytes;
 * nothing is queued.
 */
export async function testSendApproved(
  client: DynamoDBDocumentClient,
  issue: Pick<NewsletterIssue, 'id' | 'issueNumber' | 'kind'>,
  input: { emails: unknown; requestId: unknown },
  actor: BlockActor,
): Promise<TestSendOutcome> {
  const emails = ownerRecipients(input.emails);
  const requestId = cleanRequestId(input.requestId);
  const set = await requireBlockSet(client, issue.id);
  if (set.delivery && LOCKED_DELIVERY.has(set.delivery.state)) {
    throw new BlocksError('The approved email is already scheduled in Relay; test sends go before scheduling.', 409, 'draft_locked');
  }
  const payload = await approvedPayload(client, set, issue.kind);
  const campaignKey = campaignKeyFor(set, issue.issueNumber, currentAttempt(set));
  const now = new Date().toISOString();
  const prior = (await client.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: testKey(issue.id, requestId), ConsistentRead: true }))).Item;
  if (!prior) {
    // The test lock: a schedule cannot start while a test send rewrites the draft campaign.
    if (testLocked(set)) throw new BlocksError('Another test send is running; try again in a moment.', 409, 'test_send_running');
    try {
      await putBlockSet(client, { ...set, testLock: { requestId, at: now }, version: set.version + 1, updatedAt: now }, set.version);
    } catch (error) {
      if (error instanceof BlockSetVersionConflict) throw new BlocksError('The draft changed (or is being scheduled); reload and try again.', 409, 'draft_version_conflict');
      throw error;
    }
  }
  try {
    await client.send(new PutCommand({
      TableName: TABLE_ARTIFACTS,
      Item: {
        ...testKey(issue.id, requestId),
        state: 'sending',
        campaignKey,
        emails,
        payloadHash: payload.payloadHash,
        approvedVersion: set.approval?.draftVersion,
        requestedAt: now,
        requestedBy: actor.id,
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    }));
  } catch (error) {
    if ((error as { name?: string })?.name !== 'ConditionalCheckFailedException') throw error;
    const recorded = (await client.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: testKey(issue.id, requestId), ConsistentRead: true }))).Item || {};
    return {
      requestId,
      campaignKey: String(recorded.campaignKey || campaignKey),
      emails: (recorded.emails as string[]) || emails,
      status: String(recorded.state || 'unknown'),
      sentCount: Number(recorded.sentCount || 0),
      replayed: true,
      detail: (recorded.detail as TestSendResult) || null,
    };
  }
  let detail: TestSendResult | null = null;
  let status = 'failed';
  let error = '';
  try {
    const relay = await relayCampaignClient();
    const existing = await relay.getCampaign(campaignKey);
    if (existing && existing.status !== 'draft') {
      throw new BlocksError(`Relay campaign ${campaignKey} is ${existing.status}, not a draft; it cannot take a test send.`, 409, 'relay_campaign_not_draft');
    }
    const saved = await relay.putCampaign(campaignKey, campaignBody(payload));
    if (!sameHtml(saved, payload)) throw new RelayError(`Relay stored different HTML for ${campaignKey} than the approved payload; nothing was sent.`, 502, 'relay_payload_mismatch');
    detail = await relay.testSend(campaignKey, emails);
    status = detail.status || 'unknown';
  } catch (failure) {
    error = (failure as Error).message;
    throw failure;
  } finally {
    const done = new Date().toISOString();
    await releaseTestLock(client, issue.id, requestId, {
      requestId,
      payloadHash: payload.payloadHash,
      approvedVersion: set.approval?.draftVersion || 0,
      recipient: emails[0],
      status: error ? 'failed' : status,
      at: done,
    });
    await client.send(new UpdateCommand({
      TableName: TABLE_ARTIFACTS,
      Key: testKey(issue.id, requestId),
      UpdateExpression: 'SET #state = :state, sentCount = :sent, detail = :detail, finishedAt = :at, #error = :error',
      ExpressionAttributeNames: { '#state': 'state', '#error': 'error' },
      ExpressionAttributeValues: { ':state': error ? 'failed' : status, ':sent': detail?.sent_count || 0, ':detail': detail, ':at': done, ':error': error },
    }));
    await appendBlockRevisions(client, issue.id, [{
      blockId: '',
      blockType: 'draft',
      origin: 'test-send',
      createdAt: done,
      actorUserId: actor.id,
      actorName: actor.name,
      detail: error
        ? `test send of payload ${payload.payloadHash.slice(0, 12)} to ${emails.join(', ')} failed: ${error}`
        : `test send of payload ${payload.payloadHash.slice(0, 12)} to ${emails.join(', ')} via Relay campaign ${campaignKey}: ${status}`,
      before: null,
      after: null,
    }]).catch(() => undefined);
  }
  return { requestId, campaignKey, emails, status, sentCount: detail?.sent_count || 0, replayed: false, detail };
}

// ------------------------------------------------------------------ test receipt

/**
 * Record that the owner received the test email of the current approval and
 * accepted it. Scheduling needs this receipt for the exact approved version
 * and payload hash; any later edit clears it.
 */
export async function recordTestReceipt(
  client: DynamoDBDocumentClient,
  issue: Pick<NewsletterIssue, 'id' | 'kind'>,
  input: { version: unknown; payloadHash: unknown; testRequestId: unknown },
  actor: BlockActor,
): Promise<{ set: IssueBlockSet; receipt: DraftTestReceipt }> {
  const testRequestId = cleanRequestId(input.testRequestId);
  for (let attempt = 0; ; attempt += 1) {
    const set = await requireBlockSet(client, issue.id);
    const approval = set.approval;
    if (!approval || approvalState(set, renderDraft(set, { kind: issue.kind })) !== 'current') {
      throw new BlocksError('The draft has no current owner approval; approve the current email and send a test first.', 409, 'approval_required');
    }
    if (issue.kind === 'weekly' && !set.subject.trim().endsWith(SUBJECT_SUFFIX)) {
      throw new BlocksError(
        `The weekly subject must end with the "${SUBJECT_SUFFIX.trim()}" suffix; save the subject again to add it automatically, then approve, test and schedule the new version.`,
        422,
        'subject_suffix_missing',
      );
    }
    if (input.version !== approval.draftVersion || input.payloadHash !== approval.payloadHash) {
      throw new BlocksError(
        `The approval is now for version ${approval.draftVersion}; confirm the test email of the current approval.`,
        409,
        'draft_changed',
        { approvedVersion: approval.draftVersion, payloadHash: approval.payloadHash },
      );
    }
    const test = (await client.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: testKey(issue.id, testRequestId), ConsistentRead: true }))).Item;
    const recipients = (test?.emails as string[] | undefined) || [];
    if (!test || test.state !== 'provider_accepted' || test.payloadHash !== approval.payloadHash || test.approvedVersion !== approval.draftVersion
      || recipients.length !== TEST_RECIPIENTS.length || !TEST_RECIPIENTS.every((email) => recipients.includes(email))) {
      throw new BlocksError(
        'No accepted test send of the current approval to the owner matches this request; send a test of the current email first.',
        409,
        'test_send_required',
      );
    }
    const now = new Date().toISOString();
    const receipt: DraftTestReceipt = {
      approvedVersion: approval.draftVersion,
      payloadHash: approval.payloadHash,
      testRequestId,
      campaignKey: String(test.campaignKey || ''),
      recipient: TEST_RECIPIENT,
      receivedAt: now,
      receivedBy: actor.id,
      receivedByName: actor.name,
    };
    try {
      await putBlockSet(client, { ...set, testReceipt: receipt, version: set.version + 1, updatedAt: now }, set.version);
    } catch (error) {
      if (error instanceof BlockSetVersionConflict && attempt < 5) continue;
      throw error;
    }
    await client.send(new UpdateCommand({
      TableName: TABLE_ARTIFACTS,
      Key: testKey(issue.id, testRequestId),
      UpdateExpression: 'SET receivedAt = :at, receivedBy = :by',
      ExpressionAttributeValues: { ':at': now, ':by': actor.id },
    }));
    await appendBlockRevisions(client, issue.id, [{
      blockId: '',
      blockType: 'draft',
      origin: 'test-receipt',
      createdAt: now,
      actorUserId: actor.id,
      actorName: actor.name,
      detail: `owner received the test email of approved version ${approval.draftVersion} (payload ${approval.payloadHash.slice(0, 12)}, test ${testRequestId}) and accepted it`,
      before: null,
      after: null,
    }]);
    return { set: { ...set, testReceipt: receipt, version: set.version + 1, updatedAt: now }, receipt };
  }
}

// ------------------------------------------------------------------ schedule / cancel

function cleanScheduledAt(input: unknown): string {
  const raw = String(input || '').trim();
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) throw new BlocksError('scheduledAt must be an ISO timestamp with a UTC offset, e.g. 2027-01-10T08:00:00Z.', 400, 'schedule_invalid');
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) throw new BlocksError('scheduledAt is not a valid timestamp.', 400, 'schedule_invalid');
  const lead = at - deps.now();
  if (lead < MIN_SCHEDULE_LEAD_MS) {
    throw new BlocksError(`scheduledAt must be at least ${MIN_SCHEDULE_LEAD_MS / 60_000} minute in the future, so Relay schedules it instead of sending now.`, 400, 'schedule_too_soon');
  }
  if (lead > MAX_SCHEDULE_AHEAD_MS) throw new BlocksError('scheduledAt is more than 60 days ahead.', 400, 'schedule_too_far');
  return new Date(at).toISOString();
}

/** A "scheduling" lock older than this was left by a request that died mid-way; it may be retried or cancelled. */
export const STUCK_SCHEDULING_MS = 5 * 60_000;

const stuck = (delivery: DraftDelivery) => delivery.state === 'scheduling' && Date.now() - Date.parse(delivery.updatedAt) > STUCK_SCHEDULING_MS;

async function writeDelivery(client: DynamoDBDocumentClient, set: IssueBlockSet, delivery: DraftDelivery): Promise<IssueBlockSet> {
  const next: IssueBlockSet = { ...set, delivery, version: set.version + 1, updatedAt: delivery.updatedAt };
  await putBlockSet(client, next, set.version);
  return next;
}

/**
 * Schedule the approved payload in Relay for `scheduledAt`. `payloadHash` is
 * the hash the owner confirmed; `expectedVersion` the draft version on screen.
 */
export async function scheduleApproved(
  client: DynamoDBDocumentClient,
  issue: Pick<NewsletterIssue, 'id' | 'issueNumber' | 'kind' | 'publicationDate'>,
  input: { scheduledAt: unknown; payloadHash: unknown; expectedVersion: unknown; requestId: unknown },
  actor: BlockActor,
): Promise<{ set: IssueBlockSet; delivery: DraftDelivery; adopted: boolean; replayed: boolean }> {
  const requestId = cleanRequestId(input.requestId);
  const scheduledAt = cleanScheduledAt(input.scheduledAt);
  let set = await requireBlockSet(client, issue.id);
  const current = set.delivery;
  if (current && (current.state === 'scheduled' || (current.state === 'scheduling' && !stuck(current)))) {
    if (current.requestId === requestId) return { set, delivery: current, adopted: false, replayed: true };
    throw new BlocksError(`The approved email is already ${current.state} in Relay (campaign ${current.campaignKey}).`, 409, 'already_scheduled', { delivery: current });
  }
  if (input.expectedVersion !== set.version) {
    throw new BlocksError(`The draft is at version ${set.version}, not ${String(input.expectedVersion)}: reload before scheduling.`, 409, 'draft_version_conflict', { currentVersion: set.version });
  }
  if (testLocked(set)) throw new BlocksError('A test send is running; schedule once it has finished.', 409, 'test_send_running');
  const payload = await approvedPayload(client, set, issue.kind);
  if (input.payloadHash !== payload.payloadHash) {
    throw new BlocksError('The confirmed payload is not the approved one; review the approved email again.', 409, 'payload_not_confirmed');
  }
  if (testReceiptState(set, payload) !== 'current') {
    throw new BlocksError(
      'Send a test of the approved email to yourself and confirm you received it before scheduling; the receipt must be for this exact approval.',
      409,
      'test_receipt_required',
    );
  }
  // The send day may have moved earlier since approval; re-run the stale-date
  // lint against the current publication date before anything reaches Relay.
  const stale = staleDateProblems(set, issue.publicationDate);
  if (stale.length) {
    throw new BlocksError(
      `The send day is ${issue.publicationDate} but the draft still dates content on or before it: ${stale.map((problem) => problem.message).join(' ')}`,
      422,
      'stale_dates',
      { problems: stale },
    );
  }
  let attempt = currentAttempt(set);
  let campaignKey = campaignKeyFor(set, issue.issueNumber, attempt);
  const now = new Date().toISOString();
  const base = {
    draftVersion: set.version,
    payloadHash: payload.payloadHash,
    campaignKey,
    audience: relayAudience(),
    scheduledAt,
    requestedAt: now,
    requestedBy: actor.id,
    requestedByName: actor.name,
    attempt,
    requestId,
  };
  // The lock: only one writer moves the draft into "scheduling".
  try {
    set = await writeDelivery(client, set, { ...base, state: 'scheduling', updatedAt: now } as DraftDelivery);
  } catch (error) {
    if (error instanceof BlockSetVersionConflict) {
      throw new BlocksError('Another change reached the draft first; reload before scheduling.', 409, 'draft_version_conflict');
    }
    throw error;
  }

  let adopted = false;
  let relayStatus = '';
  let actualAt = scheduledAt;
  let failure: Error | null = null;
  let held: Hold = 'unknown';
  let relay: RelayCampaignClient | null = null;
  try {
    relay = await relayCampaignClient();
    let existing = await relay.getCampaign(campaignKey);
    if (existing?.status === 'cancelled') {
      // Cancelled in Relay directly: that campaign can never be edited again; use the next one.
      attempt += 1;
      campaignKey = campaignKeyFor(set, issue.issueNumber, attempt);
      existing = await relay.getCampaign(campaignKey);
    }
    if (existing && existing.status !== 'draft') {
      if (!holdsPayload(existing, payload) || !HELD_STATUSES.has(existing.status)) {
        throw new RelayError(`Relay campaign ${campaignKey} is ${existing.status} with a different payload; nothing was changed.`, 409, 'relay_campaign_conflict');
      }
      // An earlier attempt reached Relay (its response was lost): record what Relay really holds.
      adopted = true;
      relayStatus = existing.status;
      actualAt = existing.scheduled_at ? new Date(existing.scheduled_at).toISOString() : scheduledAt;
    } else {
      const saved = await relay.putCampaign(campaignKey, campaignBody(payload, scheduledAt));
      if (!sameHtml(saved, payload) || !saved.scheduled_at || Date.parse(saved.scheduled_at) !== Date.parse(scheduledAt)) {
        throw new RelayError(`Relay stored a different payload or time for ${campaignKey}; it was not queued.`, 502, 'relay_payload_mismatch');
      }
      // Re-read right before queueing: queueing a campaign without its time would send it now.
      const check = await relay.getCampaign(campaignKey);
      if (!check || check.status !== 'draft' || !check.scheduled_at || Date.parse(check.scheduled_at) !== Date.parse(scheduledAt)
        || !sameHtml(check, payload) || Date.parse(check.scheduled_at) - deps.now() < MIN_QUEUE_LEAD_MS) {
        throw new RelayError(`Relay campaign ${campaignKey} changed before it was queued (status ${check?.status || 'missing'}); it was not queued.`, 409, 'relay_campaign_changed');
      }
      const queued = await relay.queue(campaignKey);
      relayStatus = queued.campaign?.status || '';
      if (!queued.scheduled && !queued.already_queued) {
        throw new RelayError(`Relay did not confirm a schedule for ${campaignKey} (status ${relayStatus || 'unknown'}). Check the campaign in Relay.`, 502, 'relay_schedule_unconfirmed');
      }
    }
    held = 'held';
  } catch (error) {
    failure = error as Error;
    // The outcome of a failed call is unknown: ask Relay what it holds before unlocking anything.
    const found = relay ? await reconcile(relay, campaignKey, payload) : { hold: 'not-held' as Hold };
    held = found.hold;
    if (found.campaign) {
      relayStatus = found.campaign.status;
      if (found.hold === 'held' && found.campaign.scheduled_at) actualAt = new Date(found.campaign.scheduled_at).toISOString();
    }
  }

  const done = new Date().toISOString();
  const state: DraftDelivery['state'] = held === 'held'
    ? (mapRelayStatus(relayStatus) ?? 'scheduled')
    : held === 'unknown'
      ? 'scheduling'
      : 'failed';
  const delivery = {
    ...base,
    campaignKey,
    attempt,
    scheduledAt: actualAt,
    state,
    ...(relayStatus ? { relayStatus } : {}),
    ...(failure ? { error: failure.message } : {}),
    updatedAt: done,
  } as DraftDelivery;
  if (held === 'held') await putWebView(client, payload.webViewToken, issue.id, payload.payloadHash);
  set = await writeDeliveryWithRetry(client, issue.id, delivery);
  const what = held === 'held'
    ? `payload ${payload.payloadHash.slice(0, 12)} ${adopted || failure ? 'held' : 'scheduled'} in Relay campaign ${campaignKey} for ${actualAt} (audience ${base.audience})`
    : `scheduling payload ${payload.payloadHash.slice(0, 12)} for ${scheduledAt} ${state === 'scheduling' ? 'has an unknown outcome (the draft stays locked)' : 'failed'}`;
  await appendBlockRevisions(client, issue.id, [{
    blockId: '',
    blockType: 'draft',
    origin: 'schedule',
    createdAt: done,
    actorUserId: actor.id,
    actorName: actor.name,
    detail: failure ? `${what}: ${failure.message}` : what,
    before: null,
    after: null,
  }]);
  if (failure && held !== 'held') throw failure;
  return { set, delivery, adopted: adopted || Boolean(failure), replayed: false };
}

/** Relay statuses in which a campaign holds (or has sent) its payload. */
const HELD_STATUSES = new Set(['scheduled', 'queued', 'sending', 'sent', 'paused']);

/** Map a Relay campaign status to the DataOps delivery state. */
export function mapRelayStatus(relayStatus: string): DraftDelivery['state'] | null {
  switch (relayStatus) {
    case 'scheduled':
    case 'queued':
      return 'scheduled';
    case 'sending':
      return 'sending';
    case 'sent':
      return 'sent';
    case 'paused':
      return 'paused';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return null;
  }
}

type Hold = 'held' | 'not-held' | 'unknown';

async function reconcile(relay: RelayCampaignClient, campaignKey: string, payload: FrozenPayload): Promise<{ hold: Hold; campaign?: RelayCampaign }> {
  try {
    const campaign = await relay.getCampaign(campaignKey);
    if (!campaign) return { hold: 'not-held' };
    if (HELD_STATUSES.has(campaign.status) && holdsPayload(campaign, payload)) return { hold: 'held', campaign };
    if (HELD_STATUSES.has(campaign.status)) return { hold: 'unknown', campaign }; // Someone else's payload is live: keep the lock.
    return { hold: 'not-held', campaign };
  } catch {
    return { hold: 'unknown' };
  }
}

async function writeDeliveryWithRetry(client: DynamoDBDocumentClient, issueId: string, delivery: DraftDelivery): Promise<IssueBlockSet> {
  for (let attempt = 0; ; attempt += 1) {
    const fresh = await requireBlockSet(client, issueId);
    try {
      return await writeDelivery(client, fresh, delivery);
    } catch (error) {
      if (!(error instanceof BlockSetVersionConflict) || attempt >= 5) throw error;
    }
  }
}

/** Cancel a scheduled delivery before Relay starts sending; the draft becomes editable again. */
export async function cancelScheduled(
  client: DynamoDBDocumentClient,
  issue: { id: string },
  actor: BlockActor,
): Promise<{ set: IssueBlockSet; delivery: DraftDelivery }> {
  const set = await requireBlockSet(client, issue.id);
  const delivery = set.delivery;
  if (!delivery || (delivery.state !== 'scheduled' && delivery.state !== 'failed' && !stuck(delivery))) {
    throw new BlocksError('Nothing is scheduled for this draft.', 409, 'nothing_scheduled');
  }
  const relay = await relayCampaignClient();
  const existing = await relay.getCampaign(delivery.campaignKey);
  if (!existing) {
    // A 404 does not prove nothing is pending (another scope, or a credential
    // that cannot see it): keep the delivery as it is rather than unlock it.
    throw new RelayError(
      `Relay does not show campaign ${delivery.campaignKey} to DataOps (HTTP 404), so DataOps cannot confirm it is cancelled; the delivery was not changed. Check the campaign in Relay.`,
      409,
      'relay_campaign_missing',
    );
  }
  let relayStatus = existing.status;
  if (existing.status !== 'cancelled') {
    const result = await relay.cancel(delivery.campaignKey);
    relayStatus = result.campaign?.status || relayStatus;
    if (relayStatus !== 'cancelled') {
      throw new RelayError(`Relay did not cancel campaign ${delivery.campaignKey} (status ${relayStatus}); it may already be sending.`, 409, 'relay_cancel_refused');
    }
  }
  const now = new Date().toISOString();
  await deleteWebView(client, set.webViewToken).catch(() => undefined);
  const next = await writeDeliveryWithRetry(client, issue.id, { ...delivery, state: 'cancelled', relayStatus, updatedAt: now });
  await appendBlockRevisions(client, issue.id, [{
    blockId: '',
    blockType: 'draft',
    origin: 'cancel',
    createdAt: now,
    actorUserId: actor.id,
    actorName: actor.name,
    detail: `Relay campaign ${delivery.campaignKey} cancelled; the draft is editable again`,
    before: null,
    after: null,
  }]);
  return { set: next, delivery: next.delivery as DraftDelivery };
}

// ------------------------------------------------------------------ unschedule for an edit

const unscheduleFailed = (message: string, status = 502) => new BlocksError(message, status, 'unschedule_failed');

/**
 * The first half of editing a scheduled draft: cancel its Relay campaign and
 * read it back to verify Relay will not send it. Writes nothing to the draft;
 * the caller commits the edit together with the returned cancelled delivery
 * (./blocksEdit.ts `commitContent`). When Relay cannot be reached, refuses
 * the cancel, or has started sending, it throws `unschedule_failed` and the
 * caller leaves the draft untouched: an edit never claims success while a
 * stale email may still go out.
 *
 * Only an explicit `cancelled` status read back from Relay clears the edit.
 * A 404 (no campaign under this key, client and audience) is not proof that
 * nothing will be sent: the campaign may sit under another scope, or the
 * credential may not see it. It counts as unconfirmed, like a timeout or 403.
 */
export async function unscheduleForEdit(
  client: DynamoDBDocumentClient,
  set: IssueBlockSet,
): Promise<{ delivery: DraftDelivery; detail: string }> {
  const delivery = set.delivery;
  if (!delivery || !LOCKED_DELIVERY.has(delivery.state)) throw new Error('unscheduleForEdit needs a scheduled delivery');
  if (delivery.state === 'scheduling' && !stuck(delivery)) {
    throw new BlocksError(
      'The approved email is being scheduled in Relay right now. Wait for that to finish, then edit: the edit cancels the schedule first.',
      409,
      'schedule_in_progress',
      { delivery },
    );
  }
  const key = delivery.campaignKey;
  let relay: RelayCampaignClient;
  try {
    relay = await relayCampaignClient();
  } catch (error) {
    throw unscheduleFailed(`The scheduled email could not be cancelled in Relay (${(error as Error).message}); the draft was not changed.`);
  }
  const read = async (): Promise<RelayCampaign | null> => {
    try {
      return await relay.getCampaign(key);
    } catch (error) {
      throw unscheduleFailed(`Relay campaign ${key} could not be read (${(error as Error).message}), so the schedule is not confirmed cancelled; the draft was not changed.`);
    }
  };
  const missing = () => unscheduleFailed(
    `Relay does not show campaign ${key} to DataOps (HTTP 404), so DataOps cannot confirm the scheduled email will not go out; the draft was not changed. Check the campaign in Relay.`,
  );
  let campaign = await read();
  if (!campaign) throw missing();
  let cancelled = false;
  if (campaign.status !== 'cancelled') {
    if (campaign.status === 'sending' || campaign.status === 'sent') {
      throw unscheduleFailed(`Relay is already ${campaign.status === 'sent' ? 'done sending' : 'sending'} campaign ${key}; it can no longer be unscheduled, and the draft was not changed.`, 409);
    }
    let cancelError = '';
    try {
      await relay.cancel(key);
    } catch (error) {
      cancelError = (error as Error).message;
    }
    // Verify with Relay itself, whatever the cancel call answered.
    campaign = await read();
    if (!campaign) throw missing();
    if (campaign.status !== 'cancelled') {
      throw unscheduleFailed(
        `Relay did not cancel campaign ${key} (status ${campaign.status}${cancelError ? `; ${cancelError}` : ''}); the draft was not changed.`,
        campaign.status === 'sending' || campaign.status === 'sent' ? 409 : 502,
      );
    }
    cancelled = true;
  }
  await deleteWebView(client, set.webViewToken).catch(() => undefined);
  const now = new Date().toISOString();
  return {
    delivery: { ...delivery, state: 'cancelled', relayStatus: campaign.status, updatedAt: now },
    detail: `Relay campaign ${key} ${cancelled ? 'cancelled' : 'already cancelled'} (verified) to edit the draft; it goes back to draft and needs a new approval, test and schedule`,
  };
}

/**
 * The edit lost its write race after Relay already cancelled the campaign:
 * record the cancellation so DataOps never shows a schedule Relay no longer has.
 */
export async function recordUnscheduled(client: DynamoDBDocumentClient, issueId: string, cancelled: DraftDelivery): Promise<void> {
  const fresh = await requireBlockSet(client, issueId);
  if (fresh.delivery?.campaignKey !== cancelled.campaignKey || !LOCKED_DELIVERY.has(fresh.delivery.state)) return;
  await writeDeliveryWithRetry(client, issueId, { ...fresh.delivery, state: 'cancelled', relayStatus: cancelled.relayStatus, updatedAt: cancelled.updatedAt });
}

/**
 * Read the campaign from Relay (after scheduling only) and bring the delivery
 * state in line with it: a campaign Relay holds with this payload is
 * scheduled (and locks the draft); one Relay cancelled is cancelled.
 */
export async function refreshDelivery(client: DynamoDBDocumentClient, issue: { id: string }): Promise<DraftDelivery | null> {
  const set = await requireBlockSet(client, issue.id);
  const delivery = set.delivery;
  if (!delivery || delivery.state === 'cancelled') return delivery || null;
  const payload = await getFrozenPayload(client, issue.id, delivery.payloadHash);
  const campaign = await (await relayCampaignClient()).getCampaign(delivery.campaignKey);
  const relayStatus = campaign?.status || 'missing';
  let state: DraftDelivery['state'] = delivery.state;
  let scheduledAt = delivery.scheduledAt;
  if (campaign && payload && HELD_STATUSES.has(campaign.status) && holdsPayload(campaign, payload)) {
    state = mapRelayStatus(campaign.status) ?? 'scheduled';
    if (campaign.scheduled_at) scheduledAt = new Date(campaign.scheduled_at).toISOString();
    await putWebView(client, payload.webViewToken, issue.id, payload.payloadHash);
  } else if (campaign?.status === 'cancelled') {
    state = 'cancelled';
    await deleteWebView(client, set.webViewToken).catch(() => undefined);
  } else if (campaign?.status === 'failed') {
    state = 'failed';
  } else if (delivery.state === 'scheduling' && stuck(delivery) && (!campaign || campaign.status === 'draft')) {
    state = 'failed';
  }
  if (relayStatus === delivery.relayStatus && state === delivery.state && scheduledAt === delivery.scheduledAt) return delivery;
  const next = await writeDeliveryWithRetry(client, issue.id, { ...delivery, state, scheduledAt, relayStatus, updatedAt: new Date().toISOString() });
  return next.delivery || null;
}
