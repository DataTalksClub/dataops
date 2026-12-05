/**
 * Syncs one Card's public datatalks.club listing.
 *
 * Idempotent and level-triggered: each pass reads the Card, builds its public
 * projection and brings the website in line with it. Triggers (the first
 * Publish, a Card save, a finished cover render, the scheduled backstop) only
 * start a pass; none carries data. The pass runs under the job lease, so
 * concurrent triggers do one run, and an uncertain outcome is repeated safely:
 * creating again returns the same listing (`dataops_card_id`), and updating
 * again sends only the fields that still differ from the last synced values.
 */
import { randomUUID } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCardConsistent, updateCardAdditive } from '../db/cards';
import { getTemplate } from '../db/templates';
import { EVENT_PAGE_LINK_NAME } from '../calendar/eventLinks';
import type { Card } from '../types';
import { prepareCover, SyncBlocked, SyncWaiting } from './cover';
import { changedFields, evaluatePublicCard, projectionFingerprint, type PublicProjection } from './projection';
import { createEvent, getEventByPublicId, patchEvent, SiteError, stagePicture, type SiteEvent } from './siteClient';
import { claimSiteJob, getSiteJob, listSiteJobCardIds, saveSiteJob, type SitePublishJob } from './store';

const MAX_PASSES = 3;
const BACKSTOP_LIMIT = 10;
const RETIRE_AFTER_END_MS = 24 * 60 * 60 * 1000;

type Save = (fields: Partial<SitePublishJob>, removed?: (keyof SitePublishJob)[]) => Promise<void>;

async function writeIdentity(db: DynamoDBDocumentClient, card: Card, job: SitePublishJob): Promise<void> {
  if (!job.siteEventId || !job.publicUrl) return;
  const linked = [...(card.cardLinks || []), ...(card.references || [])].some((link) => link.url === job.publicUrl);
  if (card.publicSite?.siteEventId === job.siteEventId && linked) return;
  await updateCardAdditive(db, card, (current) => ({
    publicSite: { ...current.publicSite!, siteEventId: job.siteEventId!, publicId: job.publicId!, publicUrl: job.publicUrl! },
    cardLinks: [...(current.cardLinks || []).filter((link) => link.name !== EVENT_PAGE_LINK_NAME), { name: EVENT_PAGE_LINK_NAME, url: job.publicUrl! }],
  }));
}

function identityFields(event: SiteEvent): Pick<SitePublishJob, 'siteEventId' | 'publicId' | 'publicUrl'> {
  return { siteEventId: event.id, publicId: event.public_id, publicUrl: event.public_url };
}

/** One reconciliation pass. Returns true when it wrote to the website or Card, so the caller verifies convergence. */
async function pass(db: DynamoDBDocumentClient, cardId: string, save: Save): Promise<boolean> {
  const job = await getSiteJob(db, cardId);
  const card = await getCardConsistent(db, cardId);
  if (!job) return false;
  if (!card || (card.status !== 'active' && card.status !== 'parked')) {
    await save({ status: 'retired', message: 'The Card is gone, done or archived; its public listing is no longer synced.' });
    return false;
  }
  const template = await getTemplate(db, card.templateId);
  const eligibility = evaluatePublicCard(card, template?.type);
  if (!eligibility.ok) {
    await save({ status: 'blocked', code: eligibility.code, message: eligibility.message, retryable: false, blockedCardVersion: card.version });
    return false;
  }
  const { projection } = eligibility;
  const fingerprint = projectionFingerprint(projection);
  await save({ status: 'syncing', mode: eligibility.mode }, ['code', 'retryable']);

  if (!job.siteEventId) {
    if (eligibility.mode === 'adopt') return adopt(db, card, job, eligibility.adoptPublicId!, projection, save);
    return create(db, card, job, eligibility.format, projection, save);
  }
  await writeIdentity(db, card, job);
  if (job.syncedFingerprint === fingerprint) {
    const end = projection.end_datetime ? Date.parse(projection.end_datetime) : NaN;
    if (Number.isFinite(end) && end + RETIRE_AFTER_END_MS < Date.now()) {
      await save({ status: 'retired', message: 'The event is over; its public listing is no longer synced.' });
    } else await save({ status: 'synced', message: 'Synced with datatalks.club.' }, ['code', 'retryable', 'blockedCardVersion']);
    return false;
  }
  const body = changedFields(job.syncedProjection, projection);
  if (Object.keys(body).length) await patchEvent(job.siteEventId, body);
  await save({ status: 'synced', message: 'Synced with datatalks.club.', syncedProjection: projection, syncedFingerprint: fingerprint, lastSyncedAt: new Date().toISOString() }, ['code', 'retryable', 'blockedCardVersion']);
  return Object.keys(body).length > 0;
}

/** Adopt an already linked native Event page: verify it, record its identity, change nothing on the website. */
async function adopt(db: DynamoDBDocumentClient, card: Card, job: SitePublishJob, publicId: number, projection: PublicProjection, save: Save): Promise<boolean> {
  const event = await getEventByPublicId(publicId);
  if (!event) throw new SyncBlocked('adopt-missing', `datatalks.club has no event with public id ${publicId}. Check the Event page link on the Card.`);
  const identity = identityFields(event);
  await save({ ...identity, adoptPublicId: publicId, syncedProjection: projection, syncedFingerprint: projectionFingerprint(projection), status: 'synced', message: 'Adopted the existing website event; nothing was republished.', lastSyncedAt: new Date().toISOString() }, ['code', 'retryable', 'blockedCardVersion']);
  await writeIdentity(db, card, { ...job, ...identity });
  return true;
}

async function create(db: DynamoDBDocumentClient, card: Card, job: SitePublishJob, format: Parameters<typeof prepareCover>[3], projection: PublicProjection, save: Save): Promise<boolean> {
  // A repeated create sends exactly what the first attempt sent; later edits follow as updates.
  const sent = job.syncedProjection ?? projection;
  const cover = await prepareCover(db, card, job, format);
  const uploadId = job.uploadId || randomUUID();
  await save({ uploadId, portraits: cover.portraits, syncedProjection: sent });
  await stagePicture(cover.bytes, uploadId);
  const event = await createEvent({
    dataops_card_id: card.id, publish: true, picture: { upload_id: uploadId },
    title: sent.title, description: sent.description, type: sent.type, speakers: sent.speakers,
    start_datetime: sent.start_datetime, end_datetime: sent.end_datetime, timezone: sent.timezone,
  });
  const identity = identityFields(event);
  await save({ ...identity, syncedProjection: sent, syncedFingerprint: projectionFingerprint(sent), lastSyncedAt: new Date().toISOString() });
  await writeIdentity(db, card, { ...job, ...identity });
  return true;
}

function failureFields(error: unknown, cardVersion?: number): { fields: Partial<SitePublishJob>; keep: boolean } {
  if (error instanceof SyncWaiting) return { fields: { status: 'syncing', code: error.code, message: error.message }, keep: true };
  if (error instanceof SyncBlocked) return { fields: { status: 'blocked', code: error.code, message: error.message, retryable: false, blockedCardVersion: cardVersion }, keep: false };
  if (error instanceof SiteError) {
    return { fields: { status: 'failed', code: error.code, message: error.message, retryable: error.retryable, ...(error.retryable ? {} : { blockedCardVersion: cardVersion }) }, keep: false };
  }
  // Unknown errors never reach the status: it is shown to operators and returned by the API.
  return { fields: { status: 'failed', code: 'internal', message: 'DataOps could not finish the sync; it will retry automatically.', retryable: true }, keep: false };
}

/** Run the sync for one Card. Returns false when another worker holds the lease or the job is absent. */
export async function processSitePublish(db: DynamoDBDocumentClient, cardId: string): Promise<boolean> {
  const initial = await getSiteJob(db, cardId);
  if (!initial || initial.status === 'retired') return false;
  const token = await claimSiteJob(db, cardId);
  if (!token) return false;
  const save: Save = async (fields, removed) => {
    if (!await saveSiteJob(db, cardId, token, fields, removed)) throw new Error('Site publish lease was lost');
  };
  try {
    for (let index = 0; index < MAX_PASSES; index++) if (!await pass(db, cardId, save)) break;
  } catch (error) {
    const card = await getCardConsistent(db, cardId).catch(() => null);
    const { fields } = failureFields(error, card?.version);
    if (!(error instanceof SyncWaiting || error instanceof SyncBlocked || error instanceof SiteError)) console.error('site publish failed', { cardId, error: (error as Error)?.name });
    await saveSiteJob(db, cardId, token, fields).catch(() => false);
  } finally {
    await saveSiteJob(db, cardId, token, {}, [], true).catch(() => false);
  }
  return true;
}

/** Scheduled backstop: every enabled listing is reconciled, so a missed trigger or a crashed worker still converges. */
export async function resumeSitePublish(db: DynamoDBDocumentClient): Promise<{ checked: number }> {
  let checked = 0;
  for (const cardId of await listSiteJobCardIds(db)) {
    if (checked >= BACKSTOP_LIMIT) break;
    const job = await getSiteJob(db, cardId);
    if (!job || job.status === 'retired') continue;
    // A blocked or non-retryable failure waits for a Card change or an operator Retry.
    if ((job.status === 'blocked' || (job.status === 'failed' && job.retryable === false)) && job.blockedCardVersion !== undefined) {
      const card = await getCardConsistent(db, cardId);
      if (card && card.version === job.blockedCardVersion) continue;
    }
    if (await processSitePublish(db, cardId).catch(() => false)) checked++;
  }
  return { checked };
}

/** Best-effort immediate sync after a trigger; the backstop covers a failure here. */
export async function kickSitePublish(db: DynamoDBDocumentClient, card: Pick<Card, 'id' | 'publicSite'>): Promise<void> {
  if (!card.publicSite) return;
  try { await processSitePublish(db, card.id); }
  catch (error) { console.error('site publish kick failed', { cardId: card.id, error: (error as Error)?.name }); }
}
