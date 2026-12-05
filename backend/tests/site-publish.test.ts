import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createCard, getCardConsistent, updateCard } from '../src/db/cards';
import { createPerson } from '../src/db/people';
import { getFile } from '../src/db/files';
import { readFile, restoreTaskFileLocation, setFileStorageClientForTests } from '../src/storage';
import { TABLE_ARTIFACTS, TABLE_TEMPLATES } from '../src/db/tableNames';
import { templateLink } from './helpers/cardTemplate';
import { handleCardPublicEventRoutes } from '../src/routes/cardPublicEvent';
import { claimSiteJob, getSiteJob, listSiteJobs, saveSiteJob } from '../src/sitePublish/store';
import { processSitePublish, resumeSitePublish } from '../src/sitePublish/worker';
import { COVER_RETRY_LIMIT, setCoverDependenciesForTests } from '../src/sitePublish/cover';
import { siteDispatchCardId } from '../src/sitePublish/trigger';
import { setSiteTransportForTests, SiteError, getEventByPublicId, PICTURE_CHUNK_BYTES } from '../src/sitePublish/siteClient';
import { evaluatePublicCard, projectionFingerprint, publicFieldsError } from '../src/sitePublish/projection';
import { checksum } from '../src/banners/model';
import type { BannerJob } from '../src/banners/model';
import type { Card, Template } from '../src/types';

const TOKEN = 'synthetic-secret-token-must-not-leak';
const template = (type: string): Template => ({ id: `synthetic-${type}-template`, name: type, type, version: 1, taskDefinitions: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } as Template);
const WORKSHOP = template('workshop');
const WEBINAR = template('webinar');
const PORTRAIT = Buffer.alloc(64); PORTRAIT.write('89504e470d0a1a0a', 0, 'hex');
/** A 1000x1000 PNG header padded to five website chunks, so it is staged without rescaling. */
function sitePng(bytes = PICTURE_CHUNK_BYTES * 4 + 100): Buffer {
  const png = Buffer.alloc(bytes, 7);
  png.write('89504e470d0a1a0a', 0, 'hex'); png.writeUInt32BE(13, 8); png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(1000, 16); png.writeUInt32BE(1000, 20);
  return png;
}
const RENDERED = sitePng();

let db: DynamoDBDocumentClient;
let personId: string;

/** A synthetic website: idempotent on dataops_card_id like the deployed API, records every request. */
const site = {
  requests: [] as Array<{ method: string; url: string; auth?: string; body?: any; chunkHeader?: string }>,
  events: new Map<string, any>(),
  byCard: new Map<string, string>(),
  failCreateOnceAfterApplying: false,
  failPatchOnceAfterApplying: false,
  normalizeDescription: false,
  redirect: false,
  existing: new Map<number, any>(),
  uploads: new Map<string, Map<number, number>>(),
  onChunk: undefined as undefined | ((index: number) => void),
  onGet: undefined as undefined | (() => Promise<void>),
};
function resetSite() {
  Object.assign(site, {
    requests: [], events: new Map(), byCard: new Map(), failCreateOnceAfterApplying: false, failPatchOnceAfterApplying: false,
    normalizeDescription: false, redirect: false, existing: new Map(), uploads: new Map(), onChunk: undefined, onGet: undefined,
  });
}
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fail = (status: number, code: string) => reply(status, { error: { code, message: 'synthetic', request_id: 'r' } });
function siteEvent(n: number, extra: Record<string, unknown> = {}) {
  return { id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, public_id: n, slug: `event-${n}`, public_url: `https://datatalks.club/events/${n}/event-${n}`, status: 'upcoming', ...extra };
}
const allEvents = () => [...site.events.values(), ...site.existing.values()];
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  const headers = init?.headers as Record<string, string> | undefined;
  site.requests.push({ method: init?.method || 'GET', url: String(input), auth: headers?.Authorization, body, chunkHeader: headers?.['X-Banner-Upload-Chunk'] });
  assert.equal(url.origin, 'https://datatalks.club');
  assert.equal(init?.redirect, 'manual');
  if (site.redirect) return new Response('', { status: 302, headers: { location: 'https://evil.example/steal' } });
  if (url.pathname === '/images/authors/ada.jpg') return new Response(PORTRAIT, { status: 200 });
  if (url.pathname === '/api/v1/admin/events/speakers') return reply(200, { items: url.searchParams.get('search') === 'ada' ? [{ short: 'ada', name: 'Ada Lovelace' }] : [] });
  if (url.pathname === '/api/v1/admin/events' && (init?.method || 'GET') === 'GET') {
    const id = Number(url.searchParams.get('public_id'));
    return reply(200, { items: allEvents().filter((event) => event.public_id === id) });
  }
  if (url.pathname === '/api/v1/admin/events' && init?.method === 'POST') {
    if (body.picture_chunk) {
      const chunk = body.picture_chunk;
      const parts = site.uploads.get(chunk.upload_id) || new Map<number, number>();
      if (headers?.['X-Banner-Upload-Chunk'] === '1' && (chunk.chunk_index === 0 || !parts.has(0))) return fail(400, 'banner_upload_not_initialized');
      parts.set(chunk.chunk_index, (parts.get(chunk.chunk_index) || 0) + 1);
      site.uploads.set(chunk.upload_id, parts);
      site.onChunk?.(chunk.chunk_index);
      return reply(200, { picture_upload: { upload_id: chunk.upload_id, received_chunks: parts.size, chunk_count: chunk.chunk_count } });
    }
    // Replay returns the existing event before any picture requirement, as the deployed website does.
    const known = site.byCard.get(body.dataops_card_id);
    if (known) return reply(201, { event: site.events.get(known) });
    const parts = site.uploads.get(body.picture?.upload_id);
    if (!parts || parts.size !== Math.ceil(RENDERED.length / PICTURE_CHUNK_BYTES)) return fail(400, 'event_picture_required');
    site.uploads.delete(body.picture.upload_id);
    const event = { ...siteEvent(site.events.size + 100), ...body, speakers: (body.speakers || []).map((short: string) => ({ short })) };
    delete event.picture; delete event.dataops_card_id; delete event.publish;
    site.events.set(event.id, event); site.byCard.set(body.dataops_card_id, event.id);
    if (site.failCreateOnceAfterApplying) { site.failCreateOnceAfterApplying = false; throw new TypeError('socket hang up'); }
    return reply(201, { event });
  }
  const one = /^\/api\/v1\/admin\/events\/([0-9a-f-]{36})$/.exec(url.pathname);
  const event = one && allEvents().find((entry) => entry.id === one[1]);
  if (one && (init?.method || 'GET') === 'GET') { await site.onGet?.(); return event ? reply(200, { event }) : fail(404, 'not_found'); }
  if (one && init?.method === 'PATCH') {
    Object.assign(event, body.speakers ? { ...body, speakers: body.speakers.map((short: string) => ({ short })) } : body);
    if (site.normalizeDescription && typeof body.description === 'string') event.description = body.description.trimEnd();
    if (site.failPatchOnceAfterApplying) { site.failPatchOnceAfterApplying = false; throw new TypeError('socket hang up'); }
    return reply(200, { event });
  }
  return reply(404, {});
};

/** The native renderer boundary: requestBanner queues a job; the test finishes it like the SQS renderer would. */
const renderer = {
  jobs: new Map<string, BannerJob>(),
  requests: [] as Array<{ cardId: string; input: any }>,
  reset() { this.jobs = new Map(); this.requests = []; },
  finish(id: string) {
    const job = this.jobs.get(id)!;
    job.state = 'succeeded'; job.artifactId = `artifact-${id}`;
  },
};
async function putArtifact(id: string) {
  await db.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: { PK: `ARTIFACT#${id}`, SK: `ARTIFACT#${id}`, id, type: 'image', title: 'Cover', status: 'draft', storageUri: `s3://synthetic-bucket/${id}.png`, checksum: checksum(RENDERED), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } }));
}
function installRenderer() {
  setCoverDependenciesForTests({
    requestBanner: async (_db, cardId, input) => {
      renderer.requests.push({ cardId, input });
      // The native banner id hashes the portrait File ids: a fresh File would mean a new render.
      const id = `banner-${cardId}-${input.speakers.map((speaker) => speaker.portraitFileId).join('-')}`;
      if (!renderer.jobs.has(id)) renderer.jobs.set(id, { id, cardId, state: 'queued' } as BannerJob);
      // Like the native service: a failed job is re-queued under the same id.
      if (renderer.jobs.get(id)!.state === 'failed') Object.assign(renderer.jobs.get(id)!, { state: 'queued', error: '' });
      return { ...renderer.jobs.get(id)! };
    },
    getBannerJob: async (_db, id) => (renderer.jobs.has(id) ? { ...renderer.jobs.get(id)! } : null),
    artifactBytes: async () => RENDERED,
  });
}

function fields(extra: Record<string, unknown> = {}) {
  return {
    title: 'Build a reliable agent', description: 'INTERNAL: guest ada@example.com, zoom https://zoom.us/j/1',
    publicDescription: 'Public text', people: [personId], publicSpeakers: [{ short: 'ada', personId }],
    guestEmails: ['ada@example.com'], cardLinks: [{ name: 'Zoom', url: 'https://zoom.us/j/1' }],
    anchorDate: '2030-06-01',
    eventTime: { startIso: '2030-06-01T16:00:00.000Z', endIso: '2030-06-01T17:00:00.000Z', timeZone: 'Europe/Berlin', durationMinutes: 60, eventKey: 'card:x', googleEventIds: {}, sync: 'synced', syncStartedAt: '2030-01-01T00:00:00.000Z', zoomUrl: 'https://zoom.us/j/1' },
    ...extra,
  };
}
async function newCard(extra: Record<string, unknown> = {}, from: Template = WORKSHOP): Promise<Card> {
  return createCard(db, { id: randomUUID(), ...templateLink(from), selectedOptionalGroups: [], ...fields(extra) } as any);
}
const call = (card: Card, method: string, body?: unknown, query?: Record<string, string>) => handleCardPublicEventRoutes({ path: `/api/cards/${card.id}/public-event`, httpMethod: method, queryStringParameters: query, body: body === undefined ? undefined : JSON.stringify(body) } as any, db);
async function publish(card: Card) {
  const current = (await getCardConsistent(db, card.id))!;
  return call(current, 'POST', { action: 'publish', expectedVersion: current.version });
}
async function edit(card: Card, patch: Record<string, unknown>) {
  return updateCard(db, card.id, { expectedVersion: (await getCardConsistent(db, card.id))!.version, patch });
}
const writes = (method: string) => site.requests.filter((request) => request.method === method && !request.body?.picture_chunk);
const chunks = () => site.requests.filter((request) => request.body?.picture_chunk);
/** What the Cards stream would deliver for a write: old and new images of the Card item. */
const record = (eventName: string, oldCard: unknown, newCard: unknown) => ({
  eventName, dynamodb: { OldImage: oldCard ? marshall(oldCard, { removeUndefinedValues: true, convertClassInstanceToMap: true }) : undefined, NewImage: marshall(newCard, { removeUndefinedValues: true, convertClassInstanceToMap: true }) },
}) as any;

/** Publish, then let the render finish and the worker run to completion, as the stream and banner dispatcher would. */
async function publishAndSync(card: Card): Promise<void> {
  assert.equal((await publish(card))?.statusCode, 202);
  await processSitePublish(db, card.id);
  const job = (await getSiteJob(db, card.id))!;
  if (job.bannerJobId && renderer.jobs.get(job.bannerJobId)?.state === 'queued') {
    renderer.finish(job.bannerJobId); await putArtifact(`artifact-${job.bannerJobId}`);
    await processSitePublish(db, card.id);
  }
}

before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', SKIP_AUTH: 'true', DATAOPS_SITE_CREATE: 'enabled', UPLOAD_DIR: mkdtempSync(path.join(tmpdir(), 'site-publish-')) });
  db = await getClient(await startLocal()); await createTables(db);
  for (const entry of [WORKSHOP, WEBINAR]) await db.send(new PutCommand({ TableName: TABLE_TEMPLATES, Item: { PK: `TEMPLATE#${entry.id}`, SK: `TEMPLATE#${entry.id}`, ...entry } }));
  personId = (await createPerson(db, { name: 'Ada Lovelace' } as any)).id;
});
after(async () => { setSiteTransportForTests(); setCoverDependenciesForTests(); await stopLocal(); });
beforeEach(() => {
  resetSite(); renderer.reset(); installRenderer();
  process.env.DATAOPS_SITE_CREATE = 'enabled';
  setSiteTransportForTests({ fetch: fakeFetch, credential: async () => TOKEN });
});

test('the projection holds only public fields and keeps the public description byte for byte', async () => {
  const card = await newCard({ publicDescription: 'Public text\n\n  ' });
  const eligibility = evaluatePublicCard(card, 'workshop');
  assert.ok(eligibility.ok);
  assert.deepEqual(Object.keys(eligibility.projection).sort(), ['description', 'end_datetime', 'speakers', 'start_datetime', 'timezone', 'title', 'type']);
  assert.equal(eligibility.projection.description, 'Public text\n\n  ');
  const serialized = JSON.stringify(eligibility.projection);
  for (const secret of ['INTERNAL', 'ada@example.com', 'zoom']) assert.ok(!serialized.includes(secret));
  const b = evaluatePublicCard(await newCard({ publicDescription: 'Public text\n\n  ', description: 'other private text', guestEmails: [] }), 'workshop');
  assert.ok(b.ok);
  assert.equal(projectionFingerprint(eligibility.projection), projectionFingerprint(b.projection));
});

test('unsupported, sponsored, legacy Luma, incomplete and gated Cards are refused with an actionable reason', async () => {
  assert.equal((evaluatePublicCard(await newCard(), 'podcast-episode-brief') as any).code, 'unsupported-format');
  assert.equal((evaluatePublicCard(await newCard({ sponsored: true }), 'workshop') as any).code, 'sponsored');
  assert.equal((evaluatePublicCard(await newCard({ cardLinks: [{ name: 'Luma', url: 'https://lu.ma/legacy' }] }), 'workshop') as any).code, 'legacy-luma');
  assert.equal((evaluatePublicCard(await newCard({ publicDescription: ' \n' }), 'workshop') as any).code, 'public-description');
  assert.equal((evaluatePublicCard(await newCard({ publicSpeakers: [] }), 'workshop') as any).code, 'speakers');
  assert.equal((evaluatePublicCard(await newCard({ eventTime: { ...fields().eventTime, status: 'proposed' } }), 'workshop') as any).code, 'event-time');
  const refused = await publish(await newCard({ publicDescription: undefined }));
  assert.equal(refused?.statusCode, 409);
  assert.equal(JSON.parse(refused!.body).code, 'public-description');
  assert.equal(publicFieldsError({ publicSpeakers: [{ short: 'ada', personId: 'stranger' }] }, [personId])?.includes('People entry'), true);
  process.env.DATAOPS_SITE_CREATE = 'disabled';
  const gated = await publish(await newCard());
  assert.equal(JSON.parse(gated!.body).code, 'create-disabled');
  assert.equal(site.requests.length, 0);
});

test('Publish and Retry commit durably and return without calling the website', async () => {
  const card = await newCard();
  const response = await publish(card);
  assert.equal(response?.statusCode, 202);
  assert.equal(JSON.parse(response!.body).publicEvent.status, 'queued');
  assert.equal(site.requests.length, 0, 'the HTTP request never waits for the website');
  assert.equal(renderer.requests.length, 0, 'nor for a cover render');
  const published = (await getCardConsistent(db, card.id))!;
  assert.ok(published.publicSite?.requestedAt);
  const retried = await call(published, 'POST', { action: 'retry' });
  assert.equal(retried?.statusCode, 202);
  assert.equal(site.requests.length, 0);
  const nudged = (await getCardConsistent(db, card.id))!;
  assert.ok(nudged.publicSite?.nudgedAt, 'Retry wakes the worker through the Cards stream');
  assert.equal(nudged.version, published.version, 'the nudge never conflicts with an open editor');
});

test('the Cards stream dispatches public changes, Publish and nudges, but not private edits or the worker bookkeeping', async () => {
  const card = await newCard();
  const site0 = { requestedBy: 'u', requestedAt: '2030-01-01T00:00:00.000Z', mode: 'create' };
  const published = { ...card, publicSite: site0 };
  assert.equal(siteDispatchCardId(record('MODIFY', card, published)), card.id, 'the first Publish');
  assert.equal(siteDispatchCardId(record('MODIFY', published, { ...published, description: 'INTERNAL edit', guestEmails: [], version: 9 })), null);
  assert.equal(siteDispatchCardId(record('MODIFY', published, { ...published, publicDescription: 'New public text' })), card.id);
  assert.equal(siteDispatchCardId(record('MODIFY', published, { ...published, eventTime: { ...published.eventTime, startIso: '2030-06-01T15:00:00.000Z' } })), card.id);
  assert.equal(siteDispatchCardId(record('MODIFY', published, { ...published, eventTime: { ...published.eventTime, googleEventIds: { a: 'b' }, sync: 'pending' } })), null, 'calendar bookkeeping is not public');
  const identity = { ...published, publicSite: { ...site0, siteEventId: 'x', publicId: 5, publicUrl: 'https://datatalks.club/events/5/x' }, cardLinks: [...published.cardLinks!, { name: 'Event page', url: 'https://datatalks.club/events/5/x' }] };
  assert.equal(siteDispatchCardId(record('MODIFY', published, identity)), null, 'recording the listing identity never triggers itself');
  assert.equal(siteDispatchCardId(record('MODIFY', identity, { ...identity, publicSite: { ...identity.publicSite, nudgedAt: '2030-01-02T00:00:00.000Z' } })), card.id);
  assert.equal(siteDispatchCardId(record('MODIFY', card, { ...card, title: 'Unpublished edit' })), null, 'unpublished Cards never dispatch');
  assert.equal(siteDispatchCardId(record('INSERT', undefined, { ...card, guestIntake: { jobId: 'a'.repeat(64), status: 'queued' } })), null);
});

test('the stream handler runs the sync; a website outage never fails the stream batch', async () => {
  const { handler } = await import('../src/handler');
  const card = await newCard();
  await publish(card);
  const published = (await getCardConsistent(db, card.id))!;
  site.redirect = true;
  const result = await handler({ Records: [{ eventSource: 'aws:dynamodb', ...record('MODIFY', card, published) }] }) as any;
  assert.equal(result.statusCode, 200);
  assert.equal((await getSiteJob(db, card.id))!.code, 'site-redirect');
});

test('first Publish renders the cover once, persists portraits before waiting, stages chunks in order and creates one listing', async () => {
  const card = await newCard();
  assert.equal((await publish(card))?.statusCode, 202);
  await processSitePublish(db, card.id);
  let job = (await getSiteJob(db, card.id))!;
  assert.equal(job.status, 'syncing');
  assert.equal(job.code, 'cover-rendering');
  const portrait = job.portraits?.ada;
  assert.ok(portrait, 'the verified portrait File is saved before the render wait');
  assert.equal((await getFile(db, portrait.fileId))?.cardId, card.id);
  const renders = () => renderer.requests.filter((request) => request.cardId === card.id).length;
  assert.equal(renders(), 1);
  // Revisits while the render is in flight neither re-queue it nor make a new portrait File (a new banner id).
  await processSitePublish(db, card.id);
  await resumeSitePublish(db);
  job = (await getSiteJob(db, card.id))!;
  assert.equal(renders(), 1);
  assert.deepEqual(job.portraits?.ada, portrait);
  assert.equal([...renderer.jobs.values()].filter((entry) => entry.cardId === card.id).length, 1);
  assert.equal(site.events.size, 0);
  renderer.finish(job.bannerJobId!); await putArtifact(`artifact-${job.bannerJobId}`);
  await processSitePublish(db, card.id);
  job = (await getSiteJob(db, card.id))!;
  assert.equal(job.status, 'synced');
  const staged = chunks();
  assert.deepEqual(staged.map((request) => request.body.picture_chunk.chunk_index), [0, 1, 2, 3, 4]);
  assert.deepEqual(staged.map((request) => request.chunkHeader), [undefined, '1', '1', '1', '1']);
  assert.equal(new Set(staged.map((request) => request.body.picture_chunk.upload_id)).size, 1);
  const creates = writes('POST');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].body.dataops_card_id, card.id);
  assert.deepEqual(creates[0].body.speakers, ['ada']);
  const body = JSON.stringify(creates[0].body);
  for (const secret of ['INTERNAL', 'ada@example.com', 'zoom.us']) assert.ok(!body.includes(secret), `create body leaked ${secret}`);
  const saved = (await getCardConsistent(db, card.id))!;
  const event = [...site.events.values()][0];
  assert.equal(saved.publicSite?.siteEventId, event.id);
  assert.equal(saved.publicSite?.publicUrl, event.public_url);
  assert.ok(saved.cardLinks?.some((link) => link.name === 'Event page' && link.url === event.public_url));
  assert.ok(site.requests.every((request) => !request.url.includes(TOKEN)));
  // Repeats and concurrent deliveries change nothing.
  assert.equal((await publish(card))?.statusCode, 200);
  await Promise.all([processSitePublish(db, card.id), processSitePublish(db, card.id), resumeSitePublish(db)]);
  assert.equal(site.events.size, 1);
  assert.equal(writes('POST').length, 1);
  assert.equal(writes('PATCH').length, 0);
});

test('a retryable render failure is re-queued a bounded number of times; a terminal one asks for a fix', async () => {
  const card = await newCard();
  await publish(card);
  await processSitePublish(db, card.id);
  const renders = () => renderer.requests.filter((request) => request.cardId === card.id).length;
  const bannerId = (await getSiteJob(db, card.id))!.bannerJobId!;
  Object.assign(renderer.jobs.get(bannerId)!, { state: 'failed', error: 'renderer-cold-activating' });
  await processSitePublish(db, card.id);
  let job = (await getSiteJob(db, card.id))!;
  assert.equal(renders(), 2);
  assert.equal(job.coverRetries, 1);
  assert.equal(job.code, 'cover-rendering');
  Object.assign(renderer.jobs.get(bannerId)!, { state: 'failed', error: 'title-or-name-does-not-fit-template' });
  await processSitePublish(db, card.id);
  job = (await getSiteJob(db, card.id))!;
  assert.equal(job.status, 'blocked');
  assert.equal(job.code, 'cover-failed');
  assert.match(job.message!, /title length/);
  assert.equal(renders(), 2);
  assert.equal(site.events.size, 0);
});

test('operator Retry restarts a cover after retry exhaustion without restaging other jobs', async () => {
  const card = await newCard();
  await publish(card);
  await processSitePublish(db, card.id);
  const bannerId = (await getSiteJob(db, card.id))!.bannerJobId!;
  for (let attempt = 0; attempt <= COVER_RETRY_LIMIT; attempt++) {
    Object.assign(renderer.jobs.get(bannerId)!, { state: 'failed', error: 'renderer-cold-activating' });
    await processSitePublish(db, card.id);
  }
  const blocked = (await getSiteJob(db, card.id))!;
  assert.equal(blocked.code, 'cover-render-retry');
  assert.equal(blocked.retryable, false);
  assert.equal(blocked.coverRetries, COVER_RETRY_LIMIT);

  assert.equal((await call(card, 'POST', { action: 'retry' }))?.statusCode, 202);
  const requeued = (await getSiteJob(db, card.id))!;
  assert.equal(requeued.coverRetries, undefined);
  assert.equal(requeued.bannerJobId, undefined);
  assert.deepEqual(requeued.portraits, blocked.portraits);
  await processSitePublish(db, card.id);
  const restarted = (await getSiteJob(db, card.id))!;
  assert.equal(restarted.code, 'cover-rendering');
  assert.equal(restarted.bannerJobId, bannerId);

  const staging = { uploadId: randomUUID(), nextChunk: 2, startedAt: new Date().toISOString() };
  const createProjection = { title: card.title, type: 'workshop' } as const;
  const createAttemptedAt = new Date().toISOString();
  const lease = (await claimSiteJob(db, card.id))!;
  await saveSiteJob(db, card.id, lease, {
    status: 'failed', code: 'site-unreachable', bannerJobId: bannerId, coverRetries: 1,
    staging, createProjection, createAttemptedAt,
  }, [], true);
  const writesBefore = writes('POST').length;
  assert.equal((await call(card, 'POST', { action: 'retry' }))?.statusCode, 202);
  const resumable = (await getSiteJob(db, card.id))!;
  assert.deepEqual(resumable.staging, staging);
  assert.deepEqual(resumable.createProjection, createProjection);
  assert.equal(resumable.createAttemptedAt, createAttemptedAt);
  assert.equal(resumable.bannerJobId, bannerId);
  assert.equal(resumable.coverRetries, 1);
  assert.equal(writes('POST').length, writesBefore);
});

test('task file recovery stays in the configured bucket and originating task', async (t) => {
  const priorBucket = process.env.TASK_FILES_BUCKET;
  process.env.TASK_FILES_BUCKET = 'synthetic-task-files';
  t.after(() => {
    if (priorBucket === undefined) delete process.env.TASK_FILES_BUCKET;
    else process.env.TASK_FILES_BUCKET = priorBucket;
  });
  const taskId = 'site-cover-example';
  const storagePath = `tasks/${taskId}/synthetic-upload/site-cover.png`;
  const location = restoreTaskFileLocation({ storageProvider: 's3', storagePath }, taskId);
  assert.equal(location.storageUri, `s3://synthetic-task-files/${storagePath}`);
  for (const invalid of ['outside/site-cover.png', 'tasks/other-example/file.png', `tasks/${taskId}/../file.png`]) {
    assert.throws(() => restoreTaskFileLocation({ ...location, storagePath: invalid }, taskId), { code: 'file_storage_mismatch' });
  }
  await assert.rejects(readFile({ ...location, storageUri: `s3://other-bucket/${storagePath}` }), { code: 'file_storage_mismatch' });
});

for (const scenario of ['local-dev', 's3 current', 's3 legacy']) {
  test(`a timed-out upload resumes with the same cover and upload ID (${scenario})`, async (t) => {
    const storedObjects = new Map<string, Buffer>();
    const pictureReads: string[] = [];
    if (scenario.startsWith('s3')) {
      const priorBucket = process.env.TASK_FILES_BUCKET;
      process.env.TASK_FILES_BUCKET = 'synthetic-task-files';
      setFileStorageClientForTests({
        send: (async (command: GetObjectCommand | PutObjectCommand) => {
          assert.equal(command.input.Bucket, 'synthetic-task-files');
          const key = command.input.Key!;
          if (command instanceof PutObjectCommand) {
            assert.equal(command.input.IfNoneMatch, '*');
            assert.ok(Buffer.isBuffer(command.input.Body));
            storedObjects.set(key, command.input.Body);
            return {};
          }
          assert.ok(command instanceof GetObjectCommand);
          pictureReads.push(key);
          assert.ok(storedObjects.has(key));
          return { Body: { transformToByteArray: async () => storedObjects.get(key)! } };
        }) as NonNullable<Parameters<typeof setFileStorageClientForTests>[0]>['send'],
      });
      t.after(() => {
        setFileStorageClientForTests();
        if (priorBucket === undefined) delete process.env.TASK_FILES_BUCKET;
        else process.env.TASK_FILES_BUCKET = priorBucket;
      });
    }
    let credentialReads = 0;
    setSiteTransportForTests({ fetch: fakeFetch, credential: async () => { credentialReads++; return TOKEN; } });
    const card = await newCard();
    await publish(card);
    await processSitePublish(db, card.id);
    const job0 = (await getSiteJob(db, card.id))!;
    renderer.finish(job0.bannerJobId!); await putArtifact(`artifact-${job0.bannerJobId}`);
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = mock.method(Date, 'now', () => realNow() + skew);
    // After chunk 1 the clock jumps past the batch deadline.
    site.onChunk = (index) => { if (index === 1) skew = 120_000; };
    credentialReads = 0;
    await processSitePublish(db, card.id, { deadline: realNow() + 60_000 });
    clock.mock.restore();
    site.onChunk = undefined;
    let job = (await getSiteJob(db, card.id))!;
    assert.equal(credentialReads, 1, 'one credential read for the whole batch');
    assert.equal(job.status, 'syncing');
    assert.equal(job.code, 'cover-uploading');
    assert.equal(job.staging?.nextChunk, 2);
    assert.equal(site.events.size, 0);
    assert.ok(job.picture?.storageUri);
    const originalPicture = job.picture;
    if (scenario === 's3 legacy') {
      // Deployed workers originally persisted the S3 path but discarded its URI.
      // Replace only that metadata to exercise resuming the exact existing upload.
      const { storageUri: _omitted, ...legacy } = originalPicture;
      const lease = (await claimSiteJob(db, card.id))!;
      await saveSiteJob(db, card.id, lease, { picture: legacy }, [], true);
      assert.equal((await getSiteJob(db, card.id))!.picture?.storageUri, undefined);
    }
    assert.ok((await getCardConsistent(db, card.id))!.publicSite?.nudgedAt, 'the continuation is dispatched before the invocation ends');
    await processSitePublish(db, card.id);
    job = (await getSiteJob(db, card.id))!;
    assert.equal(job.status, 'synced');
    if (scenario.startsWith('s3')) {
      assert.deepEqual(pictureReads, [originalPicture.storagePath], 'reuses the existing S3 cover');
      assert.equal(storedObjects.size, 2, 'one portrait and one cover, without restorage');
    }
    const staged = chunks().map((request) => [request.body.picture_chunk.upload_id, request.body.picture_chunk.chunk_index]);
    assert.deepEqual(staged.map(([, index]) => index), [0, 1, 2, 3, 4], 'each chunk exactly once, in order');
    assert.equal(new Set(staged.map(([id]) => id)).size, 1, 'the same upload id across batches');
    assert.equal(site.events.size, 1);
  });
}

test('a possibly applied create is replayed with the same Card key before anything is staged again', async () => {
  const card = await newCard();
  site.failCreateOnceAfterApplying = true;
  await publishAndSync(card);
  let job = (await getSiteJob(db, card.id))!;
  assert.equal(job.status, 'failed');
  assert.equal(job.retryable, true);
  assert.ok(job.createAttemptedAt);
  assert.equal(site.events.size, 1);
  const stagedBefore = chunks().length;
  // An edit before the retry: the replay sends what the first attempt sent; the edit follows as an update.
  await edit(card, { title: 'Renamed before retry' });
  await processSitePublish(db, card.id);
  job = (await getSiteJob(db, card.id))!;
  assert.equal(chunks().length, stagedBefore, 'no needless restaging');
  const creates = writes('POST');
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[1].body, creates[0].body);
  assert.equal(job.status, 'synced');
  assert.equal(site.events.size, 1);
  assert.deepEqual(writes('PATCH').map((request) => request.body), [{ title: 'Renamed before retry' }]);
});

test('a replay whose staged picture expired stages it again under a fresh upload id', async () => {
  const card = await newCard();
  await publish(card);
  await processSitePublish(db, card.id);
  let job = (await getSiteJob(db, card.id))!;
  renderer.finish(job.bannerJobId!); await putArtifact(`artifact-${job.bannerJobId}`);
  // Simulate a crash after the create was sent but before it reached the website, then the website's TTL.
  const token = (await claimSiteJob(db, card.id))!;
  const projection = (evaluatePublicCard((await getCardConsistent(db, card.id))!, 'workshop') as any).projection;
  await saveSiteJob(db, card.id, token, { createAttemptedAt: new Date().toISOString(), createProjection: projection, staging: { uploadId: randomUUID(), nextChunk: 5, startedAt: new Date(Date.now() - 2 * 3600_000).toISOString() } }, [], true);
  await processSitePublish(db, card.id);
  job = (await getSiteJob(db, card.id))!;
  assert.equal(job.status, 'synced');
  const creates = writes('POST');
  assert.equal(creates.length, 2);
  assert.notEqual(creates[0].body.picture.upload_id, creates[1].body.picture.upload_id);
  assert.equal(site.events.size, 1);
});

test('a replay does not reactivate an event cancelled after the first create', async () => {
  const card = await newCard();
  site.failCreateOnceAfterApplying = true;
  await publishAndSync(card);
  const [event] = site.events.values();
  event.status = 'cancelled';
  const stagedBefore = chunks().length;
  await processSitePublish(db, card.id);
  const job = (await getSiteJob(db, card.id))!;
  assert.equal(job.status, 'blocked');
  assert.equal(job.code, 'site-event-inactive');
  assert.equal(job.siteEventId, undefined);
  assert.equal(site.events.size, 1);
  assert.equal(chunks().length, stagedBefore);
  assert.equal(writes('PATCH').length, 0);
});

test('updates read the website first: a lost PATCH response is never repeated and site normalization causes no retry', async () => {
  const card = await newCard();
  await publishAndSync(card);
  await edit(card, { description: 'INTERNAL: new private notes', guestEmails: ['other@example.com'] });
  await processSitePublish(db, card.id);
  assert.equal(writes('PATCH').length, 0, 'private edits send nothing');
  const base = (await getCardConsistent(db, card.id))!.eventTime!;
  site.failPatchOnceAfterApplying = true;
  await edit(card, { eventTime: { ...base, startIso: '2030-06-02T16:00:00.000Z', endIso: '2030-06-02T17:00:00.000Z' } });
  await processSitePublish(db, card.id);
  assert.equal((await getSiteJob(db, card.id))!.status, 'failed');
  await processSitePublish(db, card.id);
  assert.deepEqual(writes('PATCH').map((request) => request.body), [{ start_datetime: '2030-06-02T16:00:00.000Z', end_datetime: '2030-06-02T17:00:00.000Z' }], 'the schedule change is sent once');
  assert.equal((await getSiteJob(db, card.id))!.status, 'synced');
  site.normalizeDescription = true;
  await edit(card, { publicDescription: 'Better public text  \n' });
  await processSitePublish(db, card.id);
  await processSitePublish(db, card.id);
  await resumeSitePublish(db);
  const patches = writes('PATCH').map((request) => request.body);
  assert.deepEqual(patches.slice(1), [{ description: 'Better public text  \n' }]);
  assert.ok(patches.every((patch) => !('picture' in patch) && !('slug' in patch)), 'banner and slug are never changed by an update');
  assert.equal((await getSiteJob(db, card.id))!.status, 'synced');
});

test('a save during an active sync is not lost: the lease holder runs again for the contending trigger', async () => {
  const card = await newCard();
  await publishAndSync(card);
  await edit(card, { publicDescription: 'First edit' });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  site.onGet = async () => { site.onGet = undefined; entered(); await gate; };
  const holder = processSitePublish(db, card.id);
  await inside;
  await edit(card, { publicDescription: 'Second edit during the sync' });
  assert.equal(await processSitePublish(db, card.id), 'busy');
  release();
  await holder;
  assert.equal([...site.events.values()][0].description, 'Second edit during the sync');
  assert.equal((await getSiteJob(db, card.id))!.syncedProjection?.description, 'Second edit during the sync');
});

const FDE_DESCRIPTION = `${'In this webinar we talk about forward deployed engineering in data teams. '.repeat(8).slice(0, 590)}\n\n    `;
function fdeEvent(extra: Record<string, unknown> = {}) {
  return {
    id: 'b51157b7-6015-4288-8dfa-b7b66d64c953', public_id: 477, slug: 'forward-deployed-engineering-in-data',
    public_url: 'https://datatalks.club/events/477/forward-deployed-engineering-in-data',
    status: 'upcoming',
    title: 'Forward Deployed Engineering in Data', type: 'webinar', description: FDE_DESCRIPTION,
    start_datetime: '2027-01-25T14:15:00+01:00', end_datetime: '2027-01-25T15:15:00+01:00', timezone: 'Europe/Berlin',
    speakers: [{ short: 'alexeygrigorev', name: 'Alexey Grigorev' }], ...extra,
  };
}
const fdeCard = (extra: Record<string, unknown> = {}) => newCard({
  title: 'Forward Deployed Engineering in Data', publicDescription: undefined, publicSpeakers: [],
  cardLinks: [{ name: 'Event page', url: 'https://datatalks.club/events/477/forward-deployed-engineering-in-data' }],
  eventTime: { ...fields().eventTime, startIso: '2027-01-25T13:15:00.000Z', endIso: '2027-01-25T14:15:00.000Z', timeZone: 'Europe/Berlin' },
  ...extra,
}, WEBINAR);

test('the FDE event adopts after an exact read-only preflight with zero website writes and its exact 596-character description', async () => {
  assert.equal(FDE_DESCRIPTION.length, 596);
  assert.notEqual(FDE_DESCRIPTION.trim(), FDE_DESCRIPTION);
  site.existing.set(477, fdeEvent());
  const card = await fdeCard();
  const preflight = JSON.parse((await call(card, 'GET', undefined, { check: '1' }))!.body).publicEvent;
  assert.equal(preflight.ready, true);
  assert.equal(preflight.mode, 'adopt');
  assert.equal(preflight.check.ok, true);
  assert.equal(preflight.check.seedDescription, true);
  assert.deepEqual(preflight.check.fields.map((entry: any) => entry.field), ['status', 'public_url', 'title', 'type', 'start_datetime', 'end_datetime', 'timezone', 'speakers', 'description']);
  await publish(card);
  await processSitePublish(db, card.id);
  assert.deepEqual(site.requests.filter((request) => request.method !== 'GET').map((request) => request.url), [], 'adoption writes nothing to the website');
  const saved = (await getCardConsistent(db, card.id))!;
  assert.equal(saved.publicDescription, FDE_DESCRIPTION, 'the exact website bytes, trailing whitespace included');
  assert.equal(saved.publicSite?.siteEventId, 'b51157b7-6015-4288-8dfa-b7b66d64c953');
  assert.equal(saved.description, card.description, 'the private description is untouched');
  const job = (await getSiteJob(db, card.id))!;
  assert.equal(job.status, 'synced');
  assert.equal(job.adoptedDescription?.length, 596);
  assert.equal(job.syncedProjection?.speakers, undefined, 'website speakers stay website-owned');
  await processSitePublish(db, card.id);
  await resumeSitePublish(db);
  assert.equal(site.requests.filter((request) => request.method !== 'GET').length, 0);
  assert.equal(renderer.requests.filter((request) => request.cardId === card.id).length, 0, 'no cover is made for an adopted event');
  // Later public edits update the same listing.
  await edit(card, { title: 'Forward Deployed Engineering in Data Teams' });
  await processSitePublish(db, card.id);
  assert.deepEqual(writes('PATCH').map((request) => request.body), [{ title: 'Forward Deployed Engineering in Data Teams' }]);
});

test('adoption stops on an otherwise matching cancelled listing', async () => {
  site.existing.set(477, fdeEvent({ status: 'cancelled' }));
  const card = await fdeCard();
  const view = JSON.parse((await call(card, 'GET', undefined, { check: '1' }))!.body).publicEvent;
  assert.equal(view.check.ok, false);
  assert.deepEqual(view.check.fields.filter((entry: any) => !entry.equal).map((entry: any) => entry.field), ['status']);
  await publish(card);
  await processSitePublish(db, card.id);
  const job = (await getSiteJob(db, card.id))!;
  assert.equal(job.code, 'adopt-mismatch');
  assert.equal(job.siteEventId, undefined);
  assert.equal(site.requests.filter((request) => request.method !== 'GET').length, 0);
});

test('adoption is refused without any write when the Card and the website event differ', async () => {
  site.existing.set(477, fdeEvent());
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ publicDescription: FDE_DESCRIPTION.trim() }, 'description'],
    [{ title: 'FDE' }, 'title'],
    [{ eventTime: { ...fields().eventTime, startIso: '2027-01-25T14:15:00.000Z', endIso: '2027-01-25T15:15:00.000Z', timeZone: 'Europe/Berlin' } }, 'start_datetime,end_datetime'],
    [{ eventTime: { ...fields().eventTime, startIso: '2027-01-25T13:15:00.000Z', endIso: '2027-01-25T14:15:00.000Z', timeZone: 'Europe/London' } }, 'timezone'],
    [{ publicSpeakers: [{ short: 'ada', personId }] }, 'speakers'],
  ];
  for (const [extra, field] of cases) {
    const card = await fdeCard(extra);
    const check = JSON.parse((await call(card, 'GET', undefined, { check: '1' }))!.body).publicEvent.check;
    assert.equal(check.ok, false);
    assert.deepEqual(check.fields.filter((entry: any) => !entry.equal).map((entry: any) => entry.field), field.split(','));
    await publish(card);
    await processSitePublish(db, card.id);
    const job = (await getSiteJob(db, card.id))!;
    assert.equal(job.status, 'blocked');
    assert.equal(job.code, 'adopt-mismatch');
    assert.ok(job.message!.includes(field.replace(',', ', ')));
    assert.equal(job.siteEventId, undefined);
  }
  const exact = await fdeCard({ publicDescription: FDE_DESCRIPTION, publicSpeakers: [] });
  assert.equal(JSON.parse((await call(exact, 'GET', undefined, { check: '1' }))!.body).publicEvent.check.ok, true);
  assert.equal(site.requests.filter((request) => request.method !== 'GET').length, 0);
  const wrongId = await fdeCard({ cardLinks: [{ name: 'Event page', url: 'https://datatalks.club/events/12/event-12' }] });
  site.existing.set(13, siteEvent(13));
  await publish(wrongId);
  await processSitePublish(db, wrongId.id);
  assert.equal((await getSiteJob(db, wrongId.id))!.code, 'adopt-missing');
});

test('the backstop resumes pending work first and reaches every listing in turn', async () => {
  // Only this test's listings: retire the rows earlier tests left behind.
  for (const job of await listSiteJobs(db)) {
    const token = await claimSiteJob(db, job.cardId);
    if (token) await saveSiteJob(db, job.cardId, token, { status: 'retired' }, [], true);
  }
  const ids: string[] = [];
  for (let n = 0; n < 7; n++) {
    site.existing.set(500 + n, fdeEvent({ id: `00000000-0000-4000-8000-${String(500 + n).padStart(12, '0')}`, public_id: 500 + n, public_url: `https://datatalks.club/events/${500 + n}/fde-${n}`, slug: `fde-${n}` }));
    const card = await fdeCard({ cardLinks: [{ name: 'Event page', url: `https://datatalks.club/events/${500 + n}/fde-${n}` }] });
    await publish(card);
    await processSitePublish(db, card.id);
    ids.push(card.id);
  }
  const pending = await fdeCard({ cardLinks: [{ name: 'Event page', url: 'https://datatalks.club/events/507/fde-7' }] });
  site.existing.set(507, fdeEvent({ id: '00000000-0000-4000-8000-000000000507', public_id: 507, public_url: 'https://datatalks.club/events/507/fde-7', slug: 'fde-7' }));
  await publish(pending);
  const first = await resumeSitePublish(db, { limit: 3 });
  assert.equal(first.checked, 3);
  assert.equal((await getSiteJob(db, pending.id))!.status, 'synced', 'the queued listing goes first');
  const seen = new Set<string>();
  for (let run = 0; run < 4; run++) {
    const before = new Map(await Promise.all(ids.map(async (id) => [id, (await getSiteJob(db, id))!.lastCheckedAt] as const)));
    await resumeSitePublish(db, { limit: 3 });
    for (const id of ids) if ((await getSiteJob(db, id))!.lastCheckedAt !== before.get(id)) seen.add(id);
  }
  assert.deepEqual([...seen].sort(), [...ids].sort(), 'no listing is starved behind the first rows');
});

test('the credential stays on datatalks.club: a redirect is refused and failures carry no secrets', async () => {
  site.existing.set(477, fdeEvent());
  const card = await fdeCard();
  site.redirect = true;
  await publish(card);
  await processSitePublish(db, card.id);
  const job = (await getSiteJob(db, card.id))!;
  assert.equal(job.code, 'site-redirect');
  assert.equal(job.retryable, false);
  assert.ok(!JSON.stringify(job).includes(TOKEN));
  assert.ok(site.requests.every((request) => request.url.startsWith('https://datatalks.club/')), 'the redirect target is never requested');
  setSiteTransportForTests({ fetch: async () => reply(500, { detail: TOKEN }), credential: async () => TOKEN });
  await assert.rejects(() => getEventByPublicId(1), (error: unknown) => error instanceof SiteError && !error.message.includes(TOKEN) && error.retryable);
});
