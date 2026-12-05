/**
 * Syncs one Card's public datatalks.club listing.
 *
 * Idempotent and level-triggered: each pass reads the Card, builds its public
 * projection and brings the website in line with it. Triggers only start a
 * pass and carry no data: the Cards table stream (the first Publish, a save
 * that changes a public field, Retry, a finished cover render, a batch that ran
 * out of time) and the scheduled backstop. No HTTP request waits for the
 * website.
 *
 * A pass runs under the job's exclusive lease. A trigger that finds the lease
 * held leaves `rerunAt`, and the holder runs once more after releasing it, so
 * a save made during a sync is never lost. Every write is repeatable: the
 * final create replays with the stable Card UUID (`dataops_card_id`), and an
 * update first reads the website and sends only the fields that still differ,
 * so a lost PATCH response never repeats a schedule (calendar/ICS) change.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { CardVersionConflictError, getCardConsistent, updateCard, updateCardAdditive } from '../db/cards';
import { getTemplate } from '../db/templates';
import { TABLE_CARDS } from '../db/tableNames';
import { EVENT_PAGE_LINK_NAME } from '../calendar/eventLinks';
import type { Card } from '../types';
import type { EventCardFormat } from '../cards/eventFormats';
import { preparePicture, SyncBlocked, SyncWaiting } from './cover';
import { adoptionPreflight, changedFields, evaluatePublicCard, projectionFingerprint, remoteEquals, type Eligibility, type ProjectionField, type PublicProjection } from './projection';
import { createEvent, getEvent, getEventByPublicId, patchEvent, SiteError, stagePictureChunk, withSiteBatch, type SiteEvent } from './siteClient';
import { claimSiteJob, getSiteJob, listSiteJobs, nudgeSitePublish, requestSiteRerun, saveSiteJob, type SitePublishJob } from './store';

const MAX_PASSES = 4;
const MAX_RERUNS = 3;
/** Listings reconciled per backstop run at most; the least recently checked go first, so every row is reached in turn. */
const BACKSTOP_LIMIT = 100;
const RETIRE_AFTER_END_MS = 24 * 60 * 60 * 1000;
/** The website keeps staged chunks for one hour; restage well before that. */
export const STAGING_TTL_MS = 50 * 60 * 1000;
/** Time kept back from the invocation deadline for the final create call and the job writes. */
const FINISH_RESERVE_MS = 25_000;
const DEFAULT_BUDGET_MS = 60_000;

/** The batch ran out of time with work left; a dispatch through the Cards stream continues it. */
export class SyncContinue extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Creating new listings waits until the website's idempotent create is deployed and confirmed. */
export const siteCreateEnabled = () => process.env.DATAOPS_SITE_CREATE === 'enabled';

type Save = (fields: Partial<SitePublishJob>, removed?: (keyof SitePublishJob)[]) => Promise<void>;
interface Pass { db: DynamoDBDocumentClient; cardId: string; save: Save; deadline: number }

const SYNCED = { status: 'synced' as const, message: 'Synced with datatalks.club.' };
const CLEARED: (keyof SitePublishJob)[] = ['code', 'retryable', 'blockedCardVersion'];

function identityFields(event: SiteEvent): Pick<SitePublishJob, 'siteEventId' | 'publicId' | 'publicUrl'> {
  return { siteEventId: event.id, publicId: event.public_id, ...(event.public_url ? { publicUrl: event.public_url } : {}) };
}

/**
 * Record the listing identity on the Card. The `publicSite` identity is
 * bookkeeping and does not bump the Card version; only a missing Event page
 * link (a newly created listing) is a versioned Card edit.
 */
async function writeIdentity(db: DynamoDBDocumentClient, card: Card, job: Pick<SitePublishJob, 'siteEventId' | 'publicId' | 'publicUrl'>): Promise<void> {
  if (!job.siteEventId) return;
  if (card.publicSite?.siteEventId !== job.siteEventId || card.publicSite?.publicUrl !== job.publicUrl) {
    await db.send(new UpdateCommand({
      TableName: TABLE_CARDS, Key: { PK: `CARD#${card.id}`, SK: `CARD#${card.id}` },
      UpdateExpression: 'SET publicSite.siteEventId = :id, publicSite.publicId = :publicId' + (job.publicUrl ? ', publicSite.publicUrl = :url' : ''),
      ConditionExpression: 'attribute_exists(publicSite)',
      ExpressionAttributeValues: { ':id': job.siteEventId, ':publicId': job.publicId, ...(job.publicUrl ? { ':url': job.publicUrl } : {}) },
    }));
  }
  if (!job.publicUrl) return;
  const linked = [...(card.cardLinks || []), ...(card.references || [])].some((link) => link.url === job.publicUrl);
  if (linked) return;
  await updateCardAdditive(db, card, (current) => ({
    cardLinks: [...(current.cardLinks || []).filter((link) => link.name !== EVENT_PAGE_LINK_NAME), { name: EVENT_PAGE_LINK_NAME, url: job.publicUrl! }],
  }));
}

/** One reconciliation pass. Returns true when it wrote to the website or the Card, so the caller verifies convergence. */
async function pass(ctx: Pass): Promise<boolean> {
  const { db, cardId, save } = ctx;
  const job = await getSiteJob(db, cardId);
  const card = await getCardConsistent(db, cardId);
  if (!job) return false;
  if (!card || (card.status !== 'active' && card.status !== 'parked')) {
    await save({ status: 'retired', message: 'The Card is gone, done or archived; its public listing is no longer synced.' });
    return false;
  }
  const template = await getTemplate(db, card.templateId);
  const bound = Boolean(job.siteEventId);
  const eligibility = evaluatePublicCard(card, template?.type, bound);
  if (!eligibility.ok) {
    await save({ status: 'blocked', code: eligibility.code, message: eligibility.message, retryable: false, blockedCardVersion: card.version });
    return false;
  }
  if (!bound) {
    if (eligibility.mode === 'adopt') return adopt(ctx, card, job, eligibility);
    return create(ctx, card, job, eligibility.format, eligibility.projection);
  }
  return update(ctx, card, job, eligibility.projection);
}

/**
 * Bind an already linked native Event page: an exact read-only equality check
 * of the website event against the Card, then its identity is recorded. No
 * website write of any kind. A Card without a Public description takes the
 * website's exact text.
 */
async function adopt(ctx: Pass, card: Card, job: SitePublishJob, eligibility: Extract<Eligibility, { ok: true }>): Promise<boolean> {
  const { db, save } = ctx;
  const event = await getEventByPublicId(eligibility.adoptPublicId!);
  if (!event) throw new SyncBlocked('adopt-missing', `datatalks.club has no event with public id ${eligibility.adoptPublicId}. Check the Event page link on the Card.`);
  const preflight = adoptionPreflight(eligibility, event);
  if (!preflight.ok) {
    const differing = preflight.fields.filter((entry) => !entry.equal).map((entry) => entry.field).join(', ');
    throw new SyncBlocked('adopt-mismatch', `The linked website event differs from the Card (${differing}). Run the check (dataops cards public <card> --check), make them match, then press Retry. Nothing was changed on the website.`);
  }
  let projection = eligibility.projection;
  let adoptedDescription: SitePublishJob['adoptedDescription'];
  if (preflight.seedDescription) {
    const text = event.description as string;
    try {
      // Only into an empty field: a description typed meanwhile is compared on the next pass instead.
      await updateCard(db, card.id, { expectedVersion: card.version, patch: { publicDescription: text } });
    } catch (error) {
      if (error instanceof CardVersionConflictError) return true;
      throw error;
    }
    projection = { ...projection, description: text };
    adoptedDescription = { sha256: createHash('sha256').update(text, 'utf8').digest('hex'), length: text.length };
  }
  const identity = identityFields(event);
  await save({
    ...identity, adoptPublicId: eligibility.adoptPublicId, mode: 'adopt', ...(adoptedDescription ? { adoptedDescription } : {}),
    syncedProjection: projection, syncedFingerprint: projectionFingerprint(projection),
    status: 'synced', message: 'Adopted the existing website event; nothing was republished.', lastSyncedAt: new Date().toISOString(),
  }, CLEARED);
  await writeIdentity(db, (await getCardConsistent(db, card.id)) || card, identity);
  return true;
}

function createBody(cardId: string, sent: PublicProjection, uploadId: string): Record<string, unknown> {
  return {
    dataops_card_id: cardId, publish: true, picture: { upload_id: uploadId },
    title: sent.title, description: sent.description, type: sent.type, speakers: sent.speakers,
    start_datetime: sent.start_datetime, end_datetime: sent.end_datetime, timezone: sent.timezone,
  };
}

async function finishCreate(ctx: Pass, card: Card, sent: PublicProjection, event: SiteEvent): Promise<boolean> {
  const identity = identityFields(event);
  await ctx.save({
    ...identity, ...SYNCED, syncedProjection: sent, syncedFingerprint: projectionFingerprint(sent), lastSyncedAt: new Date().toISOString(),
  }, [...CLEARED, 'createAttemptedAt', 'staging']);
  await writeIdentity(ctx.db, (await getCardConsistent(ctx.db, card.id)) || card, identity);
  return true;
}

/**
 * Create the listing: automatic cover, chunks staged in order under one
 * upload id with progress saved after each chunk, then the final create keyed
 * by the Card UUID. A possibly applied create is replayed first, with the same
 * key and body, before anything is staged again.
 */
async function create(ctx: Pass, card: Card, job: SitePublishJob, format: EventCardFormat, projection: PublicProjection): Promise<boolean> {
  const { save } = ctx;
  if (!siteCreateEnabled()) throw new SyncBlocked('create-disabled', 'Creating new datatalks.club listings from DataOps is not enabled on this deployment yet. Link an existing Event page to adopt it.');
  if (job.createAttemptedAt && job.createProjection && job.staging) {
    try { return await finishCreate(ctx, card, job.createProjection, await createEvent(createBody(card.id, job.createProjection, job.staging.uploadId))); }
    catch (error) {
      if (!(error instanceof SiteError && error.code === 'picture-required')) throw error;
      // Not created, and the staged picture is gone: stage it again under a fresh upload id.
      await save({}, ['createAttemptedAt', 'staging']);
      return true;
    }
  }
  if (job.status !== 'syncing' || job.code !== 'cover-uploading') await save({ status: 'syncing', message: 'Preparing the cover…' }, ['code', 'retryable']);
  const bytes = await preparePicture(ctx.db, card, job, format, save);
  const count = job.picture!.chunkCount;
  let staging = job.staging;
  if (!staging || Date.now() - Date.parse(staging.startedAt) > STAGING_TTL_MS) {
    staging = { uploadId: randomUUID(), nextChunk: 0, startedAt: new Date().toISOString() };
    await save({ staging });
  }
  try {
    for (let index = staging.nextChunk; index < count; index++) {
      if (Date.now() > ctx.deadline - FINISH_RESERVE_MS) {
        await save({ status: 'syncing', code: 'cover-uploading', message: `Uploading the cover (${index} of ${count} parts)…` });
        throw new SyncContinue('cover-uploading', 'Continuing the cover upload.');
      }
      await stagePictureChunk(bytes, staging.uploadId, index);
      staging = { ...staging, nextChunk: index + 1 };
      await save({ staging });
    }
  } catch (error) {
    if (error instanceof SiteError && error.code === 'picture-required') { await save({}, ['staging']); return true; }
    throw error;
  }
  const sent = job.createProjection ?? projection;
  await save({ createProjection: sent, createAttemptedAt: new Date().toISOString(), status: 'syncing', message: 'Creating the website listing…' }, ['code']);
  try { return await finishCreate(ctx, card, sent, await createEvent(createBody(card.id, sent, staging.uploadId))); }
  catch (error) {
    if (error instanceof SiteError && error.code === 'picture-required') { await save({}, ['createAttemptedAt', 'staging']); return true; }
    throw error;
  }
}

/**
 * Bring an existing listing in line with the Card. Only fields that changed
 * since the last sync are considered, and of those only the ones the website
 * does not already show are sent. A website that normalizes a value it was
 * sent therefore never causes a retry loop, and the schedule is only sent when
 * it really differs.
 */
async function update(ctx: Pass, card: Card, job: SitePublishJob, projection: PublicProjection): Promise<boolean> {
  const { db, save } = ctx;
  await writeIdentity(db, card, job);
  const fields = changedFields(job.syncedProjection, projection);
  if (!fields.length) {
    const end = projection.end_datetime ? Date.parse(projection.end_datetime) : NaN;
    if (Number.isFinite(end) && end + RETIRE_AFTER_END_MS < Date.now()) {
      await save({ status: 'retired', message: 'The event is over; its public listing is no longer synced.' });
    } else if (job.status !== 'synced' || job.code) await save({ ...SYNCED }, CLEARED);
    return false;
  }
  await save({ status: 'syncing', message: 'Updating the website listing…' }, ['code', 'retryable']);
  const remote = await getEvent(job.siteEventId!);
  const body: Record<string, unknown> = {};
  for (const field of fields) if (!remoteEquals(field, projection, remote)) body[field] = projection[field];
  // The website checks end >= start against stored values; a schedule change always sends both ends.
  if ('start_datetime' in body || 'end_datetime' in body) {
    for (const field of ['start_datetime', 'end_datetime'] as ProjectionField[]) if (projection[field] !== undefined) body[field] = projection[field];
  }
  if (Object.keys(body).length) await patchEvent(job.siteEventId!, body);
  await save({ ...SYNCED, syncedProjection: projection, syncedFingerprint: projectionFingerprint(projection), lastSyncedAt: new Date().toISOString() }, CLEARED);
  return Object.keys(body).length > 0;
}

function failureFields(error: unknown, cardVersion?: number): Partial<SitePublishJob> {
  if (error instanceof SyncContinue) return {};
  if (error instanceof SyncWaiting) return { status: 'syncing', code: error.code, message: error.message };
  if (error instanceof SyncBlocked) return { status: 'blocked', code: error.code, message: error.message, retryable: false, blockedCardVersion: cardVersion };
  if (error instanceof SiteError) {
    return { status: 'failed', code: error.code, message: error.message, retryable: error.retryable, ...(error.retryable ? {} : { blockedCardVersion: cardVersion }) };
  }
  // Unknown errors never reach the status: it is shown to operators and returned by the API.
  return { status: 'failed', code: 'internal', message: 'DataOps could not finish the sync; it will retry automatically.', retryable: true };
}

export type ProcessResult = 'absent' | 'busy' | 'done';

/**
 * Run the sync for one Card within `deadline` (epoch ms). Returns 'busy' when
 * another worker holds the lease; that worker then runs again for this trigger.
 */
export async function processSitePublish(db: DynamoDBDocumentClient, cardId: string, options: { deadline?: number } = {}): Promise<ProcessResult> {
  const deadline = options.deadline ?? Date.now() + DEFAULT_BUDGET_MS;
  const initial = await getSiteJob(db, cardId);
  if (!initial || initial.status === 'retired') return 'absent';
  let continueLater = false;
  for (let run = 0; run <= MAX_RERUNS; run++) {
    const claimedAt = Date.now();
    let token = await claimSiteJob(db, cardId, claimedAt);
    if (!token) {
      if (run > 0) return 'done';
      // Leave a rerun request, then try once more: either the holder sees it after releasing, or this claim succeeds.
      await requestSiteRerun(db, cardId);
      token = await claimSiteJob(db, cardId);
      if (!token) return 'busy';
    }
    const lease = token;
    const save: Save = async (fields, removed) => {
      if (!await saveSiteJob(db, cardId, lease, fields, removed)) throw new Error('Site publish lease was lost');
    };
    try {
      await withSiteBatch(async () => {
        for (let index = 0; index < MAX_PASSES; index++) if (!await pass({ db, cardId, save, deadline })) break;
      });
    } catch (error) {
      if (error instanceof SyncContinue) continueLater = true;
      const card = await getCardConsistent(db, cardId).catch(() => null);
      const fields = failureFields(error, card?.version);
      if (!(error instanceof SyncWaiting || error instanceof SyncBlocked || error instanceof SiteError || error instanceof SyncContinue)) {
        console.error('site publish failed', { cardId, error: (error as Error)?.name });
      }
      if (Object.keys(fields).length) await saveSiteJob(db, cardId, lease, fields).catch(() => false);
    } finally {
      await saveSiteJob(db, cardId, lease, { lastCheckedAt: new Date().toISOString() }, [], true).catch(() => false);
    }
    const after = await getSiteJob(db, cardId);
    if (continueLater || !after || after.status === 'retired' || !(Number(after.rerunAt) >= claimedAt) || Date.now() > deadline - FINISH_RESERVE_MS) break;
  }
  // Work remains and this invocation is out of time: wake the next one through the Cards stream.
  if (continueLater) await nudgeSitePublish(db, cardId).catch((error) => console.error('site publish continuation failed', { cardId, error: (error as Error)?.name }));
  return 'done';
}

const rank = (job: SitePublishJob): number => {
  if (job.status === 'queued' || job.status === 'syncing') return 0;
  if (job.status === 'failed' && job.retryable !== false) return 1;
  if (job.status === 'blocked' || job.status === 'failed') return 2;
  return 3;
};

/**
 * Scheduled backstop: pending work first, then every other listing from the
 * least recently checked, within the invocation's time budget. A missed
 * trigger or a crashed worker still converges, and no listing is starved by
 * the ones in front of it.
 */
export async function resumeSitePublish(db: DynamoDBDocumentClient, options: { deadline?: number; limit?: number } = {}): Promise<{ checked: number; pending: number }> {
  const deadline = options.deadline ?? Date.now() + DEFAULT_BUDGET_MS;
  const limit = options.limit ?? BACKSTOP_LIMIT;
  const jobs = (await listSiteJobs(db)).filter((job) => job.status !== 'retired')
    .sort((a, b) => rank(a) - rank(b) || String(a.lastCheckedAt || '').localeCompare(String(b.lastCheckedAt || '')));
  let checked = 0;
  for (const job of jobs) {
    if (checked >= limit || Date.now() > deadline - FINISH_RESERVE_MS) break;
    // A blocked or non-retryable failure waits for a Card change or an operator Retry.
    if (rank(job) === 2 && job.blockedCardVersion !== undefined) {
      const card = await getCardConsistent(db, job.cardId);
      if (card && card.version === job.blockedCardVersion && (card.status === 'active' || card.status === 'parked')) continue;
    }
    if (await processSitePublish(db, job.cardId, { deadline }).catch(() => 'absent') === 'done') checked++;
  }
  return { checked, pending: jobs.filter((job) => rank(job) < 3).length };
}
