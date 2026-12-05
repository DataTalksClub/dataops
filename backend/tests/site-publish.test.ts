import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createCard, getCardConsistent, updateCard } from '../src/db/cards';
import { TABLE_TEMPLATES } from '../src/db/tableNames';
import { templateLink } from './helpers/cardTemplate';
import { handleCardPublicEventRoutes } from '../src/routes/cardPublicEvent';
import { getSiteJob } from '../src/sitePublish/store';
import { processSitePublish, resumeSitePublish } from '../src/sitePublish/worker';
import { setCoverPreparerForTests, SyncBlocked, SyncWaiting } from '../src/sitePublish/cover';
import { setSiteTransportForTests, SiteError, getEventByPublicId } from '../src/sitePublish/siteClient';
import { evaluatePublicCard, projectionFingerprint, publicFieldsError } from '../src/sitePublish/projection';
import type { Card, Template } from '../src/types';

const TOKEN = 'synthetic-secret-token-must-not-leak';
const WORKSHOP: Template = { id: 'synthetic-workshop-template', name: 'Workshop', type: 'workshop', version: 1, taskDefinitions: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } as Template;
const PNG = Buffer.alloc(24); PNG.write('89504e470d0a1a0a', 0, 'hex');

let db: DynamoDBDocumentClient;

/** A synthetic website: idempotent on dataops_card_id, records every request. */
const site = {
  requests: [] as Array<{ method: string; url: string; auth?: string; body?: any }>,
  events: new Map<string, any>(),
  failCreateOnceAfterApplying: false,
  redirect: false,
  existing: new Map<number, any>(),
  uploads: new Map<string, number>(),
};
function resetSite() {
  site.requests = []; site.events = new Map(); site.failCreateOnceAfterApplying = false; site.redirect = false; site.existing = new Map(); site.uploads = new Map();
}
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function siteEvent(n: number, extra: Record<string, unknown> = {}) {
  return { id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, public_id: n, slug: `event-${n}`, public_url: `https://datatalks.club/events/${n}/event-${n}`, ...extra };
}
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  const headers = init?.headers as Record<string, string> | undefined;
  site.requests.push({ method: init?.method || 'GET', url: String(input), auth: headers?.Authorization, body });
  assert.equal(url.origin, 'https://datatalks.club');
  assert.equal(init?.redirect, 'manual');
  if (site.redirect) return new Response('', { status: 302, headers: { location: 'https://evil.example/steal' } });
  if (url.pathname === '/images/authors/ada.jpg') return new Response(PNG, { status: 200 });
  if (url.pathname === '/api/v1/admin/events/speakers') return reply(200, { items: ['ada', 'grace'].includes(url.searchParams.get('search')!) ? [{ short: url.searchParams.get('search'), name: 'Ada Lovelace' }] : [] });
  if (url.pathname === '/api/v1/admin/events' && init?.method === 'GET') {
    const id = Number(url.searchParams.get('public_id'));
    return reply(200, { items: site.existing.has(id) ? [site.existing.get(id)] : [] });
  }
  if (url.pathname === '/api/v1/admin/events' && init?.method === 'POST') {
    if (body.picture_chunk) { site.uploads.set(body.picture_chunk.upload_id, (site.uploads.get(body.picture_chunk.upload_id) || 0) + 1); return reply(202, {}); }
    let event = [...site.events.values()].find((entry) => entry.dataops_card_id === body.dataops_card_id);
    if (!event) { event = { ...siteEvent(site.events.size + 100), ...body, dataops_card_id: body.dataops_card_id }; site.events.set(event.id, event); }
    if (site.failCreateOnceAfterApplying) { site.failCreateOnceAfterApplying = false; throw new TypeError('socket hang up'); }
    return reply(201, { event });
  }
  const patch = /^\/api\/v1\/admin\/events\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (patch && init?.method === 'PATCH') {
    const event = site.events.get(patch[1]) || [...site.existing.values()].find((entry) => entry.id === patch[1]);
    Object.assign(event, body);
    return reply(200, { event });
  }
  return reply(404, {});
};

const publishedCover = async () => ({ bytes: PNG, portraits: {} });
function fields(extra: Record<string, unknown> = {}) {
  return {
    title: 'Build a reliable agent', description: 'INTERNAL: guest ada@example.com, zoom https://zoom.us/j/1',
    publicDescription: 'Public text', people: ['person-ada'], publicSpeakers: [{ short: 'ada', personId: 'person-ada' }],
    guestEmails: ['ada@example.com'], cardLinks: [{ name: 'Zoom', url: 'https://zoom.us/j/1' }],
    anchorDate: '2030-06-01',
    eventTime: { startIso: '2030-06-01T16:00:00.000Z', endIso: '2030-06-01T17:00:00.000Z', timeZone: 'Europe/Berlin', durationMinutes: 60, eventKey: 'card:x', googleEventIds: {}, sync: 'synced', syncStartedAt: '2030-01-01T00:00:00.000Z', zoomUrl: 'https://zoom.us/j/1' },
    ...extra,
  };
}
let counter = 0;
async function newCard(extra: Record<string, unknown> = {}, template: Template = WORKSHOP): Promise<Card> {
  const id = `card-site-${++counter}`;
  return createCard(db, { id, ...templateLink(template), selectedOptionalGroups: [], ...fields(extra) } as any);
}
const call = (card: Card, method: string, body?: unknown) => handleCardPublicEventRoutes({ path: `/api/cards/${card.id}/public-event`, httpMethod: method, body: body === undefined ? undefined : JSON.stringify(body) } as any, db);
async function publish(card: Card) {
  const current = (await getCardConsistent(db, card.id))!;
  return call(current, 'POST', { action: 'publish', expectedVersion: current.version });
}
const writes = (method: string) => site.requests.filter((request) => request.method === method && !request.body?.picture_chunk);

before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', SKIP_AUTH: 'true' });
  db = await getClient(await startLocal()); await createTables(db);
  await db.send(new PutCommand({ TableName: TABLE_TEMPLATES, Item: { PK: `TEMPLATE#${WORKSHOP.id}`, SK: `TEMPLATE#${WORKSHOP.id}`, ...WORKSHOP } }));
});
after(async () => { setSiteTransportForTests(); setCoverPreparerForTests(); await stopLocal(); });
beforeEach(() => {
  resetSite();
  setSiteTransportForTests({ fetch: fakeFetch, credential: async () => TOKEN });
  setCoverPreparerForTests(publishedCover);
});

test('the projection holds only public fields and never the internal Card data', async () => {
  const card = await newCard();
  const eligibility = evaluatePublicCard(card, 'workshop');
  assert.ok(eligibility.ok);
  assert.deepEqual(Object.keys(eligibility.projection).sort(), ['description', 'end_datetime', 'speakers', 'start_datetime', 'timezone', 'title', 'type']);
  const serialized = JSON.stringify(eligibility.projection);
  for (const secret of ['INTERNAL', 'ada@example.com', 'zoom']) assert.ok(!serialized.includes(secret));
});

test('unsupported, sponsored, legacy Luma and incomplete Cards are refused with an actionable reason', async () => {
  assert.equal((evaluatePublicCard(await newCard(), 'podcast-episode-brief') as any).code, 'unsupported-format');
  assert.equal((evaluatePublicCard(await newCard({ sponsored: true }), 'workshop') as any).code, 'sponsored');
  assert.equal((evaluatePublicCard(await newCard({ cardLinks: [{ name: 'Luma', url: 'https://lu.ma/legacy' }] }), 'workshop') as any).code, 'legacy-luma');
  assert.equal((evaluatePublicCard(await newCard({ publicDescription: ' ' }), 'workshop') as any).code, 'public-description');
  assert.equal((evaluatePublicCard(await newCard({ publicSpeakers: [] }), 'workshop') as any).code, 'speakers');
  assert.equal((evaluatePublicCard(await newCard({ eventTime: { ...fields().eventTime, status: 'proposed' } }), 'workshop') as any).code, 'event-time');
  const refused = await publish(await newCard({ publicDescription: undefined }));
  assert.equal(refused?.statusCode, 409);
  assert.equal(JSON.parse(refused!.body).code, 'public-description');
  assert.equal(publicFieldsError({ publicSpeakers: [{ short: 'ada', personId: 'stranger' }] }, ['person-ada'])?.includes('People entry'), true);
});

test('the first Publish creates one listing with its cover and records the UUID and URL on the Card', async () => {
  const card = await newCard();
  const response = await publish(card);
  assert.equal(response?.statusCode, 202);
  const creates = writes('POST');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].body.dataops_card_id, card.id);
  assert.ok(creates[0].body.picture.upload_id);
  assert.equal(site.uploads.get(creates[0].body.picture.upload_id), 1);
  assert.deepEqual(creates[0].body.speakers, ['ada']);
  const body = JSON.stringify(creates[0].body);
  for (const secret of ['INTERNAL', 'ada@example.com', 'zoom.us']) assert.ok(!body.includes(secret), `create body leaked ${secret}`);
  const saved = (await getCardConsistent(db, card.id))!;
  const event = [...site.events.values()][0];
  assert.equal(saved.publicSite?.siteEventId, event.id);
  assert.equal(saved.publicSite?.publicUrl, event.public_url);
  assert.ok(saved.cardLinks?.some((link) => link.name === 'Event page' && link.url === event.public_url));
  assert.equal((await getSiteJob(db, card.id))?.status, 'synced');
  assert.ok(site.requests.every((request) => !request.url.includes(TOKEN)));
});

test('repeating Publish and concurrent workers create no second listing', async () => {
  const card = await newCard();
  await publish(card);
  const again = await publish(card);
  assert.equal(again?.statusCode, 200);
  await Promise.all([processSitePublish(db, card.id), processSitePublish(db, card.id), resumeSitePublish(db)]);
  assert.equal(site.events.size, 1);
  assert.equal(writes('POST').length, 1);
  assert.equal(writes('PATCH').length, 0);
});

test('a lost create response is repeated safely and returns the same listing', async () => {
  const card = await newCard();
  site.failCreateOnceAfterApplying = true;
  await publish(card);
  let job = (await getSiteJob(db, card.id))!;
  assert.equal(job.status, 'failed');
  assert.equal(job.retryable, true);
  assert.equal(site.events.size, 1);
  // The Card is edited before the retry: the repeated create still sends what the first attempt sent.
  await updateCard(db, card.id, { expectedVersion: (await getCardConsistent(db, card.id))!.version, patch: { title: 'Renamed before retry' } });
  await processSitePublish(db, card.id);
  job = (await getSiteJob(db, card.id))!;
  assert.equal(site.events.size, 1);
  const creates = writes('POST');
  assert.equal(creates.length, 2);
  assert.equal(creates[1].body.title, 'Build a reliable agent');
  assert.equal(job.status, 'synced');
  // The later edit follows as a field update, never a second create.
  assert.deepEqual(writes('PATCH').map((request) => request.body), [{ title: 'Renamed before retry' }]);
  assert.equal([...site.events.values()][0].title, 'Renamed before retry');
});

test('later saves update only the changed public fields; private edits send nothing', async () => {
  const card = await newCard();
  await publish(card);
  const edit = async (patch: Record<string, unknown>) => {
    await updateCard(db, card.id, { expectedVersion: (await getCardConsistent(db, card.id))!.version, patch });
    await processSitePublish(db, card.id);
  };
  await edit({ description: 'INTERNAL: new private notes', guestEmails: ['other@example.com'] });
  assert.equal(writes('PATCH').length, 0);
  await edit({ publicDescription: 'Better public text' });
  assert.deepEqual(writes('PATCH').map((request) => request.body), [{ description: 'Better public text' }]);
  const base = (await getCardConsistent(db, card.id))!.eventTime!;
  await edit({ eventTime: { ...base, startIso: '2030-06-02T16:00:00.000Z', endIso: '2030-06-02T17:00:00.000Z' } });
  assert.deepEqual(writes('PATCH')[1].body, { start_datetime: '2030-06-02T16:00:00.000Z', end_datetime: '2030-06-02T17:00:00.000Z' });
  assert.ok(!('timezone' in writes('PATCH')[1].body) && !('picture' in writes('PATCH')[1].body));
  await processSitePublish(db, card.id);
  assert.equal(writes('PATCH').length, 2);
});

test('an already linked native Event page is adopted by its exact public id without any write', async () => {
  site.existing.set(477, siteEvent(477, { title: 'Existing real event' }));
  site.existing.set(4770, siteEvent(4770));
  const card = await newCard({ cardLinks: [{ name: 'Event page', url: 'https://datatalks.club/events/477/event-477' }], eventTime: undefined, anchorDate: '2020-01-01' });
  await publish(card);
  assert.deepEqual(site.requests.filter((request) => request.method !== 'GET' || request.url.includes('/images/')).map((request) => request.method), []);
  const gets = site.requests.map((request) => request.url);
  assert.ok(gets.every((url) => !url.includes('/speakers')), 'adoption does not touch speakers');
  const saved = (await getCardConsistent(db, card.id))!;
  assert.equal(saved.publicSite?.siteEventId, site.existing.get(477).id);
  assert.equal((await getSiteJob(db, card.id))?.status, 'synced');
  await processSitePublish(db, card.id);
  assert.equal(writes('PATCH').length, 0);
  await updateCard(db, card.id, { expectedVersion: saved.version, patch: { publicDescription: 'Edited later' } });
  await processSitePublish(db, card.id);
  assert.deepEqual(writes('PATCH').map((request) => request.body), [{ description: 'Edited later' }]);
  assert.equal(await getEventByPublicId(999), null);
});

test('adoption refuses a lookup that does not return the exact public id', async () => {
  const card = await newCard({ cardLinks: [{ name: 'Event page', url: 'https://datatalks.club/events/12/event-12' }] });
  site.existing.set(12, siteEvent(13));
  await publish(card);
  const job = (await getSiteJob(db, card.id))!;
  assert.equal(job.status, 'blocked');
  assert.equal(job.code, 'adopt-missing');
  assert.equal(job.siteEventId, undefined);
});

test('missing portraits and renderer waits are actionable statuses and Retry resumes the same listing', async () => {
  const card = await newCard();
  setCoverPreparerForTests(async () => { throw new SyncBlocked('portrait-missing', 'Speaker "ada" has no published portrait on datatalks.club.'); });
  await publish(card);
  let job = (await getSiteJob(db, card.id))!;
  assert.equal(job.status, 'blocked');
  assert.match(job.message!, /no published portrait/);
  assert.equal(site.events.size, 0);
  const view = JSON.parse((await call(card, 'GET'))!.body).publicEvent;
  assert.equal(view.status, 'blocked');
  // The backstop leaves a blocked job alone until the Card changes or Retry is pressed.
  setCoverPreparerForTests(async () => { throw new SyncWaiting('cover-rendering', 'Rendering the cover…'); });
  await resumeSitePublish(db);
  assert.equal((await getSiteJob(db, card.id))!.status, 'blocked');
  const retry = await call(card, 'POST', { action: 'retry' });
  assert.equal(retry?.statusCode, 202);
  job = (await getSiteJob(db, card.id))!;
  assert.equal(job.status, 'syncing');
  assert.equal(job.message, 'Rendering the cover…');
  setCoverPreparerForTests(publishedCover);
  await resumeSitePublish(db);
  assert.equal((await getSiteJob(db, card.id))!.status, 'synced');
  assert.equal(site.events.size, 1);
});

test('the credential stays on datatalks.club: a redirect is refused and failures carry no secrets', async () => {
  const card = await newCard();
  site.redirect = true;
  await publish(card);
  const job = (await getSiteJob(db, card.id))!;
  assert.equal(job.code, 'site-redirect');
  assert.equal(job.retryable, false);
  assert.ok(!JSON.stringify(job).includes(TOKEN));
  assert.ok(site.requests.every((request) => request.url.startsWith('https://datatalks.club/')), 'the redirect target is never requested');
  setSiteTransportForTests({ fetch: async () => reply(500, { detail: TOKEN }), credential: async () => TOKEN });
  await assert.rejects(() => getEventByPublicId(1), (error: unknown) => error instanceof SiteError && !error.message.includes(TOKEN) && error.retryable);
});

test('the fingerprint ignores nothing public and nothing private', async () => {
  const a = evaluatePublicCard(await newCard(), 'workshop');
  const b = evaluatePublicCard(await newCard({ description: 'different private text', guestEmails: [] }), 'workshop');
  assert.ok(a.ok && b.ok);
  assert.equal(projectionFingerprint(a.projection), projectionFingerprint(b.projection));
  assert.notEqual(projectionFingerprint(a.projection), projectionFingerprint({ ...a.projection, title: 'Other' }));
});
