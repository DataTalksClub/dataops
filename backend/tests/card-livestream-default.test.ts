/**
 * New Cards stream by default: a Card created from a Template that runs its
 * events on Zoom starts with the livestream opt-in `auto`, stored on the Card
 * like any operator choice. It reaches datatalks.club with the listing through
 * the ordinary site sync, and only an explicit Off replaces it. Nothing here
 * touches a real Card, website, calendar or Zoom: the Templates mirror the
 * live ones and the website is a fake that follows the deployed contract.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PutCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { handler } from '../src/handler';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createCard, getCardConsistent, updateCard } from '../src/db/cards';
import { createPerson } from '../src/db/people';
import { createCardFromTemplate } from '../src/db/templates';
import { TABLE_ARTIFACTS, TABLE_CARDS, TABLE_TEMPLATES } from '../src/db/tableNames';
import { templateCardProjection } from '../src/templates/cardTemplateProjection';
import { listPendingArtifacts } from '../src/events/guestIntakeStore';
import { ensureEventSlotCards } from '../src/cards/eventSlots';
import { checksum } from '../src/banners/model';
import type { BannerJob } from '../src/banners/model';
import { getSiteJob, nudgeSitePublish } from '../src/sitePublish/store';
import { setCoverDependenciesForTests } from '../src/sitePublish/cover';
import { PICTURE_CHUNK_BYTES, setSiteTransportForTests, SITE_LIVESTREAM_CREDENTIAL_SECRET } from '../src/sitePublish/siteClient';
import { defaultLivestream, desiredLivestream, LIVESTREAM_DEFAULT_ACTOR } from '../src/livestream/model';
import { getLivestreamRow, LIVESTREAM_PENDING, livestreamDispatchCardId, resumeLivestreamSync, syncCardLivestream } from '../src/livestream/sync';
import type { Card, Template } from '../src/types';
import { policy } from './helpers/eventPolicy';
import { templateLink } from './helpers/cardTemplate';

// The live Templates: webinar, workshop and podcast run their events on Zoom (the old shared room); office hours has no event policy.
const SHARED_ROOM = '11122233344';
const zoom = (enabled: boolean) => ({ ...policy('webinar'), zoom: { enabled, url: 'https://zoom.us/j/11122233344?pwd=x' } });
const template = (id: string, type: string, extra: Record<string, unknown> = {}): Template => ({
  id, name: id, type, origin: 'git', version: 1, taskDefinitions: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...extra,
}) as Template;
const WEBINAR = template('synthetic-default-webinar', 'webinar', { eventPolicy: zoom(true) });
const IN_PERSON_WORKSHOP = template('synthetic-default-in-person', 'workshop-in-person', { eventPolicy: zoom(false) });
const OFFICE_HOURS = template('synthetic-default-office-hours', 'office-hours');
const COURSE = template('synthetic-default-course', 'course', {
  taskDefinitions: [{ refId: 'pre-course-qa', description: 'Run the Pre-Course Live Q&A', offsetDays: -14, linkCard: { templateType: 'webinar', slot: 'Pre-Course Live Q&A' } }],
});

const TOKEN = 'synthetic-publish-token-must-not-leak';
const LIVESTREAM_TOKEN = 'synthetic-livestream-token-must-not-leak';
const PORTRAIT = Buffer.alloc(64); PORTRAIT.write('89504e470d0a1a0a', 0, 'hex');
/** A 1000x1000 PNG header padded to five website chunks, so it is staged without rescaling. */
function coverPng(): Buffer {
  const png = Buffer.alloc(PICTURE_CHUNK_BYTES * 4 + 100, 7);
  png.write('89504e470d0a1a0a', 0, 'hex'); png.writeUInt32BE(13, 8); png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(1000, 16); png.writeUInt32BE(1000, 20);
  return png;
}
const COVER = coverPng();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TIME = {
  startIso: '2030-06-01T16:00:00.000Z', endIso: '2030-06-01T17:00:00.000Z', timeZone: 'Europe/Berlin', durationMinutes: 60,
  eventKey: 'card:x', googleEventIds: {}, sync: 'synced' as const, syncStartedAt: '2030-01-01T00:00:00.000Z',
};
const MARKER = { requestedBy: 'u', requestedAt: '2030-01-01T00:00:00.000Z', mode: 'create' as const };

let db: DynamoDBDocumentClient;
let personId: string;

interface WebsiteRow { eventId: string; mode: string; zoomMeetingId: string | null; privacy: string; sourceRef: string; state: string }
/**
 * A synthetic datatalks.club admin API that follows the deployed contract.
 * A listing DataOps creates carries no platform, so the website files it as
 * "custom" and its own auto-default (Zoom-platform events only) never opts it
 * in: the livestream row exists once DataOps sends the Card's opt-in, and
 * `auto` is refused while the event is still a draft.
 */
const site = {
  requests: [] as Array<{ method: string; path: string; auth?: string; body?: any }>,
  events: new Map<string, any>(),
  byCard: new Map<string, string>(),
  uploads: new Map<string, Set<number>>(),
  livestreams: new Map<string, WebsiteRow>(),
  /** Refuse every livestream write, like a credential without the scope. */
  refuse: false,
};
function resetSite() {
  Object.assign(site, { requests: [], events: new Map(), byCard: new Map(), uploads: new Map(), livestreams: new Map(), refuse: false });
}
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fail = (status: number, code: string) => reply(status, { error: { code, message: 'provider body that must never be stored', request_id: 'r' } });
const livestreamView = (row: WebsiteRow) => ({
  event_id: row.eventId, mode: row.mode, state: row.state, state_label: null, privacy: row.privacy, zoom_meeting_id: row.zoomMeetingId, source_ref: row.sourceRef,
  provider_ready: true, watch_url: null, studio_url: null, studio_page_url: `https://datatalks.club/studio/events/${row.eventId}`, prepare_at: '2030-06-01T15:00:00Z',
  attempts: 0, last_error: null, updated_at: '2030-06-01T14:00:00Z', stream_key: 'SECRET-KEY-must-not-appear',
});
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const method = init?.method || 'GET';
  const headers = init?.headers as Record<string, string>;
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  site.requests.push({ method, path: url.pathname, auth: headers?.Authorization, body });
  assert.equal(url.origin, 'https://datatalks.club');
  assert.equal(init?.redirect, 'manual');
  if (url.pathname === '/images/authors/ada.jpg') return new Response(PORTRAIT, { status: 200 });
  if (url.pathname === '/api/v1/admin/events/speakers') return reply(200, { items: url.searchParams.get('search') === 'ada' ? [{ short: 'ada', name: 'Ada Lovelace' }] : [] });
  if (url.pathname === '/api/v1/admin/events' && method === 'GET') {
    const id = Number(url.searchParams.get('public_id'));
    return reply(200, { items: [...site.events.values()].filter((event) => event.public_id === id) });
  }
  if (url.pathname === '/api/v1/admin/events' && method === 'POST') {
    if (body.picture_chunk) {
      const chunk = body.picture_chunk;
      const parts = site.uploads.get(chunk.upload_id) ?? new Set<number>();
      parts.add(chunk.chunk_index);
      site.uploads.set(chunk.upload_id, parts);
      return reply(200, { picture_upload: { upload_id: chunk.upload_id, received_chunks: parts.size, chunk_count: chunk.chunk_count } });
    }
    const known = site.byCard.get(body.dataops_card_id);
    if (known) return reply(201, { event: site.events.get(known) });
    const parts = site.uploads.get(body.picture?.upload_id);
    if (!parts || parts.size !== Math.ceil(COVER.length / PICTURE_CHUNK_BYTES)) return fail(400, 'event_picture_required');
    site.uploads.delete(body.picture.upload_id);
    const n = site.events.size + 100;
    // Like the deployed website: no platform sent means "custom".
    const event = {
      id: uuid(n), public_id: n, slug: `event-${n}`, public_url: `https://datatalks.club/events/${n}/event-${n}`,
      status: body.publish ? 'upcoming' : 'draft', platform: String(body.platform || 'custom'), title: body.title, type: body.type,
    };
    site.events.set(event.id, event); site.byCard.set(body.dataops_card_id, event.id);
    // The website's own default opts in a published Zoom-platform event that has no row yet.
    if (event.platform === 'zoom' && event.status === 'upcoming') {
      site.livestreams.set(event.id, { eventId: event.id, mode: 'auto', zoomMeetingId: null, privacy: 'public', sourceRef: 'auto-default:publish', state: 'waiting' });
    }
    return reply(201, { event });
  }
  const stream = /^\/api\/v1\/admin\/events\/([0-9a-f-]{36})\/livestream(?:\/retry)?$/.exec(url.pathname);
  if (stream) {
    assert.equal(headers?.Authorization, `Bearer ${LIVESTREAM_TOKEN}`, 'the livestream token, never the publish token');
    const event = site.events.get(stream[1]);
    const row = site.livestreams.get(stream[1]);
    if (!event) return fail(404, 'not_found');
    if (method === 'GET' || method === 'POST') return row ? reply(200, { livestream: livestreamView(row) }) : fail(404, 'not_found');
    if (site.refuse) return fail(403, 'forbidden');
    if (body.mode === 'auto' && event.status !== 'upcoming') return fail(409, 'event_not_published');
    const next = { eventId: event.id, mode: body.mode, zoomMeetingId: body.zoom_meeting_id || null, privacy: body.privacy, sourceRef: body.source_ref, state: body.mode === 'auto' ? 'waiting' : body.mode };
    site.livestreams.set(event.id, next);
    return reply(200, { livestream: livestreamView(next) });
  }
  const one = /^\/api\/v1\/admin\/events\/([0-9a-f-]{36})$/.exec(url.pathname);
  const event = one && site.events.get(one[1]);
  if (one && method === 'GET') return event ? reply(200, { event }) : fail(404, 'not_found');
  if (one && method === 'PATCH') { Object.assign(event, body); return reply(200, { event }); }
  return fail(404, 'not_found');
};

/** The native renderer boundary: requestBanner queues a job; the test finishes it like the SQS renderer would. */
const renderer = { jobs: new Map<string, BannerJob>() };
function installRenderer() {
  renderer.jobs.clear();
  setCoverDependenciesForTests({
    requestBanner: async (_db, cardId, input) => {
      const id = `banner-${cardId}-${input.speakers.map((speaker) => speaker.portraitFileId).join('-')}`;
      if (!renderer.jobs.has(id)) renderer.jobs.set(id, { id, cardId, state: 'queued' } as BannerJob);
      if (renderer.jobs.get(id)!.state === 'failed') Object.assign(renderer.jobs.get(id)!, { state: 'queued', error: '' });
      return { ...renderer.jobs.get(id)! };
    },
    getBannerJob: async (_db, id) => (renderer.jobs.has(id) ? { ...renderer.jobs.get(id)! } : null),
    artifactBytes: async () => COVER,
  });
}
async function putArtifact(id: string) {
  await db.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: { PK: `ARTIFACT#${id}`, SK: `ARTIFACT#${id}`, id, type: 'image', title: 'Cover', status: 'draft', storageUri: `s3://synthetic-bucket/${id}.png`, checksum: checksum(COVER), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } }));
}

const invoke = (method: string, path: string, body?: unknown) => handler({ httpMethod: method, path, body: body === undefined ? null : JSON.stringify(body) }, {});
const parsed = async (response: Awaited<ReturnType<typeof invoke>>) => JSON.parse(response.body);
const livestreamCall = (cardId: string, method: string, body?: unknown) => invoke(method, `/api/cards/${cardId}/livestream`, body);
/** `POST /api/cards/:id/livestream` at the Card's current version. */
const set = async (cardId: string, body: Record<string, unknown>) => livestreamCall(cardId, 'POST', { action: 'set', expectedVersion: (await getCardConsistent(db, cardId))!.version, ...body });
const stored = (cardId: string) => getCardConsistent(db, cardId) as Promise<Card>;
const puts = (cardId: string) => site.requests.filter((request) => request.method === 'PUT' && request.body.source_ref === `dataops:card:${cardId}`);
const websiteRow = (card: Card) => site.livestreams.get(card.publicSite!.siteEventId!);

/** What the Cards stream delivers for a Card write: the old and the new image. */
const record = (eventName: string, oldCard: unknown, newCard: unknown) => ({
  eventName, dynamodb: { OldImage: oldCard ? marshall(oldCard, { removeUndefinedValues: true, convertClassInstanceToMap: true }) : undefined, NewImage: marshall(newCard, { removeUndefinedValues: true, convertClassInstanceToMap: true }) },
}) as any;
/**
 * Deliver one Cards stream record to the Lambda, as the stream does: the
 * handler runs the listing sync and the livestream sync for it. Returns the
 * image that was delivered and the Card as it reads back after the handler.
 */
async function deliver(eventName: 'INSERT' | 'MODIFY', before: Card | null, cardId: string) {
  const image = await stored(cardId);
  const result = await handler({ Records: [{ eventSource: 'aws:dynamodb', ...record(eventName, before, image) }] }, {}) as any;
  assert.equal(result.statusCode, 200);
  return { image, current: await stored(cardId) };
}
/** A Card write followed by its stream record. */
async function step(cardId: string, write: () => Promise<unknown>) {
  const before = await stored(cardId);
  await write();
  return deliver('MODIFY', before, cardId);
}
const patch = async (cardId: string, fields: Record<string, unknown>) => updateCard(db, cardId, { expectedVersion: (await stored(cardId)).version, patch: fields });
/** Create a Card through the API and deliver its INSERT record, as the stream does right after. */
async function newCard(body: Record<string, unknown>) {
  const response = await parsed(await invoke('POST', '/api/cards', body));
  assert.equal(response.statusCode ?? 201, 201, response.error ?? 'created');
  const card = await stored(response.card.id);
  await deliver('INSERT', null, card.id);
  return card;
}
/** What an operator does before a Publish: confirms the time, writes the public text and picks a speaker. */
async function makePublishable(cardId: string) {
  await step(cardId, async () => {
    const card = await stored(cardId);
    await updateCard(db, cardId, { expectedVersion: card.version, patch: {
      eventTime: { ...TIME, status: 'approved' }, publicDescription: 'Public text', people: [personId], publicSpeakers: [{ short: 'ada', personId }],
    } });
  });
}
/** Publish, let the cover render finish and the worker create the listing, each Card write delivered to the stream. */
async function publish(cardId: string) {
  await step(cardId, async () => {
    const response = await parsed(await invoke('POST', `/api/cards/${cardId}/public-event`, { action: 'publish', expectedVersion: (await stored(cardId)).version }));
    assert.equal(response.publicEvent?.status, 'queued', response.error ?? 'published');
  });
  const job = (await getSiteJob(db, cardId))!;
  assert.equal(job.code, 'cover-rendering');
  const banner = renderer.jobs.get(job.bannerJobId!)!;
  banner.state = 'succeeded'; banner.artifactId = `artifact-${banner.id}`;
  await putArtifact(`artifact-${banner.id}`);
  const listings = site.events.size;
  const rendered = await step(cardId, () => nudgeSitePublish(db, cardId));
  assert.equal(site.events.size, listings + 1, 'the worker created the listing');
  // Recording the listing identity is a Card write of its own.
  const listed = await deliver('MODIFY', rendered.image, cardId);
  assert.ok(listed.current.publicSite?.siteEventId);
  return listed.current;
}
/** Replace the stored Card wholesale, as the lifecycle routes do for a status change. */
async function replace(cardId: string, change: (card: Card) => Card) {
  await step(cardId, async () => {
    const next = change(await stored(cardId));
    await db.send(new PutCommand({ TableName: TABLE_CARDS, Item: { PK: `CARD#${cardId}`, SK: `CARD#${cardId}`, ...next } }));
  });
  return stored(cardId);
}
const ARCHIVED: Partial<Card> = { status: 'archived', stage: 'done', taskCount: 1, openTaskCount: 0, completedAt: '2030-06-02T00:00:00.000Z', completedBy: 'u', activeStageBeforeCompletion: 'after-event' };
const isPending = async (cardId: string) => (await listPendingArtifacts(db, LIVESTREAM_PENDING)).some((row: any) => row.cardId === cardId);

before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', SKIP_AUTH: 'true', DATAOPS_SITE_CREATE: 'enabled', UPLOAD_DIR: mkdtempSync(path.join(tmpdir(), 'livestream-default-')) });
  db = await getClient(await startLocal()); await createTables(db);
  for (const entry of [WEBINAR, IN_PERSON_WORKSHOP, OFFICE_HOURS, COURSE]) {
    await db.send(new PutCommand({ TableName: TABLE_TEMPLATES, Item: { PK: `TEMPLATE#${entry.id}`, SK: `TEMPLATE#${entry.id}`, ...entry } }));
  }
  personId = (await createPerson(db, { name: 'Ada Lovelace' } as any)).id;
});
after(async () => { setSiteTransportForTests(); setCoverDependenciesForTests(); await stopLocal(); });
beforeEach(() => {
  resetSite(); installRenderer();
  process.env.DATAOPS_SITE_CREATE = 'enabled';
  setSiteTransportForTests({ fetch: fakeFetch, credential: async (secret) => (secret === SITE_LIVESTREAM_CREDENTIAL_SECRET ? LIVESTREAM_TOKEN : TOKEN) });
});

test('a new webinar Card streams by default: the opt-in is stored at creation and reaches the website with its listing', async () => {
  const card = await newCard({ templateId: WEBINAR.id, title: 'Build a reliable agent', anchorDate: '2030-06-01' });
  assert.deepEqual(card.livestream, { mode: 'auto', privacy: 'public', updatedBy: LIVESTREAM_DEFAULT_ACTOR, updatedAt: card.createdAt });
  assert.equal(desiredLivestream(card), null, 'nothing is sent while there is no website event');

  // The Cards stream saw the new Card: nothing to send yet, and the Card says so.
  assert.equal(puts(card.id).length, 0);
  assert.equal((await getLivestreamRow(db, card.id))?.status, 'waiting-listing');
  const waiting = (await parsed(await livestreamCall(card.id, 'GET'))).livestream;
  assert.deepEqual([waiting.config.mode, waiting.config.privacy, waiting.listing, waiting.sync.status], ['auto', 'public', false, 'waiting-listing']);

  // Confirm the time, publish, let the cover render and the worker create the listing.
  await makePublishable(card.id);
  const listed = await publish(card.id);
  const siteEventId = listed.publicSite!.siteEventId!;
  assert.equal(site.events.get(siteEventId).platform, 'custom');
  assert.equal(puts(card.id).length, 1);
  const sent = puts(card.id)[0];
  assert.equal(sent.path, `/api/v1/admin/events/${siteEventId}/livestream`);
  assert.equal(sent.auth, `Bearer ${LIVESTREAM_TOKEN}`);
  // The event's own meeting, else the shared room of its policy: the selection the stream always used.
  assert.deepEqual(sent.body, { mode: 'auto', zoom_meeting_id: SHARED_ROOM, privacy: 'public', source_ref: `dataops:card:${card.id}` });
  assert.deepEqual(websiteRow(listed), { eventId: siteEventId, mode: 'auto', zoomMeetingId: SHARED_ROOM, privacy: 'public', sourceRef: `dataops:card:${card.id}`, state: 'waiting' });

  const synced = (await parsed(await livestreamCall(card.id, 'GET'))).livestream;
  assert.deepEqual([synced.config.mode, synced.sync.status, synced.website.mode, synced.website.state], ['auto', 'synced', 'auto', 'waiting']);
  assert.ok(!JSON.stringify(await getLivestreamRow(db, card.id)).includes('SECRET-KEY'));
});

test('the meeting the event gets later, at or after the listing, is the one that is streamed', async () => {
  const card = await newCard({ templateId: WEBINAR.id, title: 'Dedicated Zoom', anchorDate: '2030-06-01' });
  await makePublishable(card.id);
  // `cards time` links the event's own meeting before the Publish.
  await step(card.id, async () => patch(card.id, { eventTime: { ...(await stored(card.id)).eventTime!, zoomUrl: 'https://zoom.us/j/987654321' } }));
  const listed = await publish(card.id);
  assert.equal(puts(card.id).at(-1)!.body.zoom_meeting_id, '987654321');
  // A reschedule makes a fresh meeting: the website follows the event's link again.
  await step(card.id, () => patch(card.id, { eventTime: { ...TIME, status: 'approved', zoomUrl: 'https://zoom.us/j/998877665' } }));
  assert.deepEqual([puts(card.id).at(-1)!.body.mode, puts(card.id).at(-1)!.body.zoom_meeting_id, websiteRow(listed)?.zoomMeetingId], ['auto', '998877665', '998877665']);
});

test('explicit Off wins before and after the listing, and survives other edits, a Retry and the backstop', async () => {
  // Turned off before the Card has a listing: nothing is sent until there is one; then Off is what the website gets.
  const early = await newCard({ templateId: WEBINAR.id, title: 'No stream', anchorDate: '2030-06-01' });
  await step(early.id, () => set(early.id, { mode: 'off' }));
  assert.equal((await stored(early.id)).livestream?.mode, 'off');
  assert.equal((await getLivestreamRow(db, early.id))?.status, 'waiting-listing');
  assert.equal(await isPending(early.id), false, 'an Off Card without a listing is not revisited');
  await makePublishable(early.id);
  const listed = await publish(early.id);
  assert.equal(puts(early.id).length, 1);
  assert.deepEqual([puts(early.id)[0].body.mode, websiteRow(listed)?.mode], ['off', 'off']);

  // Turned off after the Card streams, while the website refuses the send: a Retry sends Off again.
  const live = await newCard({ templateId: WEBINAR.id, title: 'Turned off later', anchorDate: '2030-06-01' });
  await makePublishable(live.id);
  const liveListed = await publish(live.id);
  assert.equal(websiteRow(liveListed)?.mode, 'auto');
  site.refuse = true;
  await step(live.id, () => set(live.id, { mode: 'off' }));
  assert.equal((await getLivestreamRow(db, live.id))?.status, 'failed');
  assert.equal(websiteRow(liveListed)?.mode, 'auto', 'a refused send changes nothing on the website');
  site.refuse = false;
  assert.equal((await livestreamCall(live.id, 'POST', { action: 'retry' })).statusCode, 202);
  assert.deepEqual([puts(live.id).at(-1)!.body.mode, websiteRow(liveListed)?.mode], ['off', 'off']);

  // A settings-only edit, an unrelated edit and the backstop keep it Off.
  await step(live.id, () => set(live.id, { privacy: 'unlisted', zoomMeetingId: '555666777' }));
  assert.deepEqual([(await stored(live.id)).livestream?.mode, puts(live.id).at(-1)!.body.mode, puts(live.id).at(-1)!.body.zoom_meeting_id], ['off', 'off', '555666777']);
  const sent = puts(live.id).length;
  await step(live.id, () => patch(live.id, { description: 'internal edit' }));
  await resumeLivestreamSync(db);
  assert.equal(puts(live.id).length, sent);
  assert.equal(websiteRow(liveListed)?.mode, 'off');
});

test('a settings-only edit never turns a streaming Card off', async () => {
  const card = await newCard({ templateId: WEBINAR.id, title: 'Settings only', anchorDate: '2030-06-01' });
  assert.equal((await set(card.id, { privacy: 'unlisted' })).statusCode, 200);
  let current = await stored(card.id);
  assert.deepEqual([current.livestream?.mode, current.livestream?.privacy], ['auto', 'unlisted']);
  assert.equal((await set(card.id, { zoomMeetingId: '222 333 4444' })).statusCode, 200);
  current = await stored(card.id);
  assert.deepEqual([current.livestream?.mode, current.livestream?.zoomMeetingId], ['auto', '2223334444']);
  assert.notEqual(current.livestream?.updatedBy, LIVESTREAM_DEFAULT_ACTOR, "the edit is the operator's, not the default's");
  // The website receives the Card as it stands once it has a listing.
  await step(card.id, () => makePublishable(card.id));
  await publish(card.id);
  assert.deepEqual(puts(card.id).at(-1)!.body, { mode: 'auto', zoom_meeting_id: '2223334444', privacy: 'unlisted', source_ref: `dataops:card:${card.id}` });
});

test('a Card that is not a DataTalks.Club broadcast starts without an opt-in and is never sent', async () => {
  assert.equal('livestream' in templateCardProjection(WEBINAR), false, 'the Template projection alone never carries it; only creation writes the default');
  assert.equal(defaultLivestream(IN_PERSON_WORKSHOP, {}), undefined);
  assert.equal(defaultLivestream(OFFICE_HOURS, {}), undefined);
  for (const entry of [IN_PERSON_WORKSHOP, OFFICE_HOURS]) {
    const card = await newCard({ templateId: entry.id, title: `Not a broadcast: ${entry.type}`, anchorDate: '2030-06-01' });
    assert.equal(card.livestream, undefined, entry.type);
    assert.equal(await getLivestreamRow(db, card.id), null, entry.type);
    // Even with a listing there is nothing to send, and the stream never dispatches the Card.
    await step(card.id, () => db.send(new UpdateCommand({ TableName: TABLE_CARDS, Key: { PK: `CARD#${card.id}`, SK: `CARD#${card.id}` }, UpdateExpression: 'SET publicSite = :site', ExpressionAttributeValues: { ':site': { ...MARKER, siteEventId: uuid(900) } } })));
    const current = await stored(card.id);
    assert.equal(desiredLivestream(current), null, entry.type);
    assert.equal(livestreamDispatchCardId(record('MODIFY', card, current)), null, entry.type);
    assert.equal(await syncCardLivestream(db, card.id), 'absent', entry.type);
  }
  // A sponsored event is a broadcast too. Its listing is published with its sponsor, not from the Card,
  // so its opt-in waits for the Event page linked on the Card (card-livestream-linked-event.test.ts).
  const sponsored = await newCard({ templateId: WEBINAR.id, title: 'Sponsored webinar', anchorDate: '2030-06-01', sponsored: true });
  assert.deepEqual([sponsored.livestream?.mode, sponsored.livestream?.updatedBy], ['auto', LIVESTREAM_DEFAULT_ACTOR]);
  const view = (await parsed(await livestreamCall(sponsored.id, 'GET'))).livestream;
  assert.deepEqual([view.config.mode, view.link.state, view.listing], ['auto', 'waiting', false]);
  assert.equal(site.requests.length, 0, 'nothing is asked or sent before the Event page is linked');
});

test('every supported creation path gives the same default; a client cannot supply or skip it', async () => {
  // The dry run reports it and writes nothing.
  const dry = await parsed(await invoke('POST', '/api/cards', { templateId: WEBINAR.id, title: 'Dry run', anchorDate: '2030-06-01', dryRun: true }));
  assert.equal(dry.card.livestream.mode, 'auto');
  assert.equal(await getCardConsistent(db, dry.card.id), null);
  // It is system-owned like the other fields the Card write owns.
  const supplied = await parsed(await invoke('POST', '/api/cards', { templateId: WEBINAR.id, title: 'Supplied', anchorDate: '2030-06-01', livestream: { mode: 'off' } }));
  assert.match(supplied.error, /^livestream is system-owned/);
  // A course's event slot: the same POST makes the slot's own Card from the webinar Template.
  const course = await newCard({ templateId: COURSE.id, title: 'ML Zoomcamp', anchorDate: '2030-06-01' });
  assert.equal(course.livestream, undefined, 'the course itself is not a broadcast');
  const slots = await ensureEventSlotCards(db, { id: '', isAdmin: true, testBypass: true } as any, course, { apply: true });
  assert.equal(slots[0].outcome, 'linked', 'the slot already has the Card the POST made');
  assert.equal((await stored(slots[0].cardId!)).livestream?.mode, 'auto');
  // The scheduled path of an automatic Template.
  const scheduled = await createCardFromTemplate(db, { ...templateCardProjection(WEBINAR), title: 'Scheduled', anchorDate: '2030-06-01', templateId: WEBINAR.id, stage: 'preparation', status: 'active' }, WEBINAR, '2030-06-01');
  assert.equal(scheduled.card.livestream?.mode, 'auto');
  const scheduledOther = await createCardFromTemplate(db, { ...templateCardProjection(OFFICE_HOURS), title: 'Scheduled other', anchorDate: '2030-06-01', templateId: OFFICE_HOURS.id, stage: 'preparation', status: 'active' }, OFFICE_HOURS, '2030-06-01');
  assert.equal(scheduledOther.card.livestream, undefined);
});

test('an existing Card without an opt-in is left alone: never turned on by the default, never Off by omission', async () => {
  // The shape Cards made before the default have, even from a Zoom Template: no `livestream` at all.
  const legacy = await createCard(db, { id: randomUUID(), ...templateLink(WEBINAR), selectedOptionalGroups: [], title: 'Made before the default', anchorDate: '2030-06-01' } as any);
  assert.equal(legacy.livestream, undefined);
  assert.equal(desiredLivestream(legacy), null);
  assert.equal(await syncCardLivestream(db, legacy.id), 'absent');
  assert.equal(await getLivestreamRow(db, legacy.id), null);
  assert.equal(livestreamDispatchCardId(record('MODIFY', legacy, { ...legacy, title: 'Edited' })), null);
  assert.equal((await parsed(await livestreamCall(legacy.id, 'GET'))).livestream.config.mode, 'off', 'as before, a Card without an opt-in reads Off');
  // Privacy or Zoom alone is refused: Off is a choice, not what an omitted mode becomes.
  for (const body of [{ privacy: 'unlisted' }, { zoomMeetingId: '555666777' }]) {
    const refused = await parsed(await set(legacy.id, body));
    assert.equal(refused.code, 'mode-required');
    assert.match(refused.error, /no livestream setting yet; choose a mode/);
  }
  const untouched = await stored(legacy.id);
  assert.deepEqual([untouched.livestream, untouched.version], [undefined, legacy.version]);
  assert.equal(await getLivestreamRow(db, legacy.id), null);
  // An explicit choice is stored as for any other Card, and then kept by a settings-only edit.
  assert.equal((await set(legacy.id, { mode: 'manual' })).statusCode, 200);
  assert.equal((await set(legacy.id, { privacy: 'unlisted' })).statusCode, 200);
  assert.deepEqual([(await stored(legacy.id)).livestream?.mode, (await stored(legacy.id)).livestream?.privacy], ['manual', 'unlisted']);
});

test('a released event or a closed Card sends Off, whatever the Card holds', async () => {
  const released = await newCard({ templateId: WEBINAR.id, title: 'Released event', anchorDate: '2030-06-01' });
  await makePublishable(released.id);
  const releasedListed = await publish(released.id);
  assert.equal(websiteRow(releasedListed)?.mode, 'auto');
  await step(released.id, () => patch(released.id, { eventTime: { ...TIME, status: 'released' } }));
  assert.deepEqual([puts(released.id).at(-1)!.body.mode, websiteRow(releasedListed)?.mode], ['off', 'off']);
  assert.equal((await stored(released.id)).livestream?.mode, 'auto', 'the Card keeps its setting for a reopened event');
  assert.equal((await parsed(await livestreamCall(released.id, 'GET'))).livestream.closed, true);

  const archived = await newCard({ templateId: WEBINAR.id, title: 'Archived event', anchorDate: '2030-06-01' });
  await makePublishable(archived.id);
  const archivedListed = await publish(archived.id);
  await replace(archived.id, (card) => ({ ...card, ...ARCHIVED, version: card.version + 1 }));
  assert.deepEqual([puts(archived.id).at(-1)!.body.mode, websiteRow(archivedListed)?.mode], ['off', 'off']);
  assert.equal((await set(archived.id, { mode: 'auto' })).statusCode, 409, 'a closed Card cannot be switched back on');
});

test('a Card closed before it was ever listed leaves the backstop, and returns when reopened', async () => {
  const card = await newCard({ templateId: WEBINAR.id, title: 'Never listed', anchorDate: '2030-06-01' });
  assert.equal(await isPending(card.id), true);
  await replace(card.id, (current) => ({ ...current, ...ARCHIVED, version: current.version + 1 }));
  assert.equal(await isPending(card.id), false);
  const row = await getLivestreamRow(db, card.id);
  assert.deepEqual([row?.status, row?.message], ['waiting-listing', 'This Card is closed and has no datatalks.club event; nothing is sent.']);
  // Unarchiving restores the Card as it was.
  await replace(card.id, (current) => ({ ...card, version: current.version + 1 }));
  assert.equal(await isPending(card.id), true);
  assert.equal(puts(card.id).length, 0);
});
