import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createCard, getCardConsistent, updateCard } from '../src/db/cards';
import { createTask, getTaskConsistent } from '../src/db/tasks';
import { createUser } from '../src/db/users';
import { TABLE_CARDS, TABLE_TEMPLATES } from '../src/db/tableNames';
import { templateLink } from './helpers/cardTemplate';
import { handleCardLivestreamRoutes } from '../src/routes/cardLivestream';
import { desiredLivestream, eventZoomMeetingId, zoomMeetingIdFromUrl } from '../src/livestream/model';
import { getLivestreamRow, livestreamDispatchCardId, resumeLivestreamSync, syncCardLivestream } from '../src/livestream/sync';
import { STREAM_LINK_SOP, recordLivestreamEvidence } from '../src/livestream/evidence';
import { sanitizeWebsiteLivestream } from '../src/livestream/client';
import { setSiteTransportForTests, SITE_CREDENTIAL_SECRET, SITE_LIVESTREAM_CREDENTIAL_SECRET, SiteError } from '../src/sitePublish/siteClient';
import type { Card, Template } from '../src/types';

const WORKSHOP = { id: 'synthetic-livestream-workshop', name: 'workshop', type: 'workshop', version: 1, taskDefinitions: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } as Template;
const LIVESTREAM_TOKEN = 'synthetic-livestream-token-must-not-leak';
const SITE_EVENT = '00000000-0000-4000-8000-000000000477';
const WATCH = 'https://www.youtube.com/watch?v=abcDEF12345';

let db: DynamoDBDocumentClient;

/** A synthetic website livestream API: records every request, answers like the contract. */
const site = {
  requests: [] as Array<{ method: string; path: string; auth?: string; body?: any }>,
  status: 200,
  state: { state: 'waiting', watch_url: null as string | null } as Record<string, unknown>,
  credentialMissing: false,
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const headers = init?.headers as Record<string, string>;
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  site.requests.push({ method: init?.method || 'GET', path: url.pathname, auth: headers?.Authorization, body });
  assert.equal(url.origin, 'https://datatalks.club');
  assert.equal(init?.redirect, 'manual');
  if (site.status !== 200) return reply(site.status, { error: 'not_found', detail: 'provider body that must never be stored' });
  return reply(200, {
    event_id: SITE_EVENT, mode: body?.mode ?? 'auto', zoom_meeting_id: body?.zoom_meeting_id ?? '123456789', source_ref: 'x', privacy: 'public',
    provider_ready: true, studio_url: null, prepare_at: '2030-06-01T15:00:00Z', attempts: 1, last_error: null, studio_page_url: 'https://datatalks.club/studio/events/477',
    stream_key: 'SECRET-KEY-must-not-appear', ...site.state,
  });
};

function cardFields(extra: Record<string, unknown> = {}) {
  return {
    title: 'Build a reliable agent', anchorDate: '2030-06-01',
    publicSite: { requestedBy: 'u', requestedAt: '2030-01-01T00:00:00.000Z', mode: 'adopt', siteEventId: SITE_EVENT, publicId: 477 },
    eventTime: { startIso: '2030-06-01T16:00:00.000Z', endIso: '2030-06-01T17:00:00.000Z', timeZone: 'Europe/Berlin', durationMinutes: 60, eventKey: 'card:x', googleEventIds: {}, sync: 'synced', syncStartedAt: '2030-01-01T00:00:00.000Z', zoomUrl: 'https://us06web.zoom.us/j/123456789?pwd=abc' },
    ...extra,
  };
}
const newCard = (extra: Record<string, unknown> = {}): Promise<Card> =>
  createCard(db, { id: randomUUID(), ...templateLink(WORKSHOP), selectedOptionalGroups: [], ...cardFields(extra) } as any);
const call = (card: Card, method: string, body?: unknown, headers?: Record<string, string>) =>
  handleCardLivestreamRoutes({ path: `/api/cards/${card.id}/livestream`, httpMethod: method, headers, body: body === undefined ? undefined : JSON.stringify(body) } as any, db);
async function set(card: Card, body: Record<string, unknown>) {
  const current = (await getCardConsistent(db, card.id))!;
  return call(current, 'POST', { action: 'set', expectedVersion: current.version, ...body });
}
const puts = () => site.requests.filter((request) => request.method === 'PUT');

before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', SKIP_AUTH: 'true' });
  db = await getClient(await startLocal()); await createTables(db);
  await db.send(new PutCommand({ TableName: TABLE_TEMPLATES, Item: { PK: `TEMPLATE#${WORKSHOP.id}`, SK: `TEMPLATE#${WORKSHOP.id}`, ...WORKSHOP } }));
});
after(async () => { setSiteTransportForTests(); await stopLocal(); });
beforeEach(() => {
  Object.assign(site, { requests: [], status: 200, state: { state: 'waiting', watch_url: null }, credentialMissing: false });
  setSiteTransportForTests({
    fetch: fakeFetch,
    credential: async (secret) => {
      if (secret === SITE_LIVESTREAM_CREDENTIAL_SECRET && site.credentialMissing) throw new SiteError('credential-not-configured', 'The website connection for this feature is not configured yet.', false);
      return secret === SITE_LIVESTREAM_CREDENTIAL_SECRET ? LIVESTREAM_TOKEN : 'publish-token';
    },
  });
});

test('the Zoom meeting comes from the event link unless the operator overrides it', () => {
  assert.equal(zoomMeetingIdFromUrl('https://us06web.zoom.us/j/123456789?pwd=abc'), '123456789');
  assert.equal(zoomMeetingIdFromUrl('https://zoom.us/w/98765432101'), '98765432101');
  assert.equal(zoomMeetingIdFromUrl('https://evil.example/j/123456789'), null);
  assert.equal(zoomMeetingIdFromUrl('http://zoom.us/j/123456789'), null);
  // A Card still on its event policy's shared room streams that room.
  const shared = { templateDefinitionSnapshot: { eventPolicy: { zoom: { enabled: true, url: 'https://us06web.zoom.us/j/11122233344?pwd=x' } } } } as any;
  assert.equal(eventZoomMeetingId(shared), '11122233344');
  assert.equal(eventZoomMeetingId({ ...shared, eventTime: { zoomUrl: 'https://zoom.us/j/123456789' } }), '123456789', 'the event\'s own meeting wins');
  assert.equal(eventZoomMeetingId({ templateDefinitionSnapshot: { eventPolicy: { zoom: { enabled: false, url: 'https://zoom.us/j/11122233344' } } } } as any), null);
});

test('automation accepts a Card whose only meeting is its event policy room', async () => {
  const card = await newCard({
    eventTime: Object.fromEntries(Object.entries(cardFields().eventTime).filter(([key]) => key !== 'zoomUrl')),
    templateDefinitionSnapshot: { ...(templateLink(WORKSHOP) as any).templateDefinitionSnapshot, eventPolicy: { zoom: { enabled: true, url: 'https://us06web.zoom.us/j/11122233344?pwd=x' } } },
  });
  const saved = await set(card, { mode: 'auto' });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(JSON.parse(saved.body).livestream.config.eventZoomMeetingId, '11122233344');
  const stored = (await getCardConsistent(db, card.id))!;
  assert.equal((desiredLivestream(stored) as any).body.zoom_meeting_id, '11122233344');
});

test('the opt-in is stored on the Card with its version; conflicts and bad input are refused', async () => {
  const card = await newCard();
  const first = await set(card, { mode: 'auto' });
  assert.equal(first.statusCode, 200, first.body);
  const view = JSON.parse(first.body).livestream;
  assert.deepEqual(view.config, { mode: 'auto', privacy: 'public', zoomMeetingId: '123456789', zoomMeetingSource: 'event', eventZoomMeetingId: '123456789' });
  const stored = (await getCardConsistent(db, card.id))!;
  assert.equal(stored.version, card.version + 1);
  assert.equal(stored.livestream?.mode, 'auto');
  assert.equal(stored.livestream?.zoomMeetingId, undefined, 'the event meeting is not copied as an override');
  assert.equal((await getLivestreamRow(db, card.id))?.status, 'pending');

  const stale = await call(card, 'POST', { action: 'set', expectedVersion: card.version, mode: 'manual' });
  assert.equal(stale.statusCode, 409);
  assert.equal((await set(card, { mode: 'live' })).statusCode, 400);
  assert.equal((await set(card, { zoomMeetingId: 'zoom-123' })).statusCode, 400);
  assert.equal((await set(card, { privacy: 'private' })).statusCode, 400);

  const override = await set(card, { zoomMeetingId: '111 222 3333', privacy: 'unlisted' });
  assert.equal(override.statusCode, 200, override.body);
  assert.deepEqual(JSON.parse(override.body).livestream.config, { mode: 'auto', privacy: 'unlisted', zoomMeetingId: '1112223333', zoomMeetingSource: 'override', eventZoomMeetingId: '123456789' });
  const cleared = await set(card, { zoomMeetingId: null });
  assert.equal(JSON.parse(cleared.body).livestream.config.zoomMeetingSource, 'event');

  const { zoomUrl: _zoom, ...withoutZoom } = cardFields().eventTime;
  const noZoom = await newCard({ eventTime: withoutZoom });
  const created = await set(noZoom, { mode: 'auto' });
  assert.equal(created.statusCode, 200, 'auto without a meeting lets the website create one at T-60');
  assert.equal(JSON.parse(created.body).livestream.config.zoomMeetingSource, 'none');
  assert.equal((await set(noZoom, { mode: 'manual' })).statusCode, 200, 'manual needs no meeting');
});

test('only the Card owner or an admin changes the livestream; the generic Card write cannot set it', async () => {
  const member = await createUser(db, { email: `member-${randomUUID()}@example.test`, name: 'Member', passwordHash: 'unused', role: 'operator' } as any);
  const card = await newCard();
  const denied = await call(card, 'POST', { action: 'set', expectedVersion: card.version, mode: 'auto' }, { 'x-user-id': member.id });
  assert.equal(denied.statusCode, 403);
  const read = await call(card, 'GET', undefined, { 'x-user-id': member.id });
  assert.equal(read.statusCode, 200, 'any member reads the state');
  const owned = await newCard({ ownerId: member.id });
  assert.equal((await call(owned, 'POST', { action: 'set', expectedVersion: owned.version, mode: 'manual' }, { 'x-user-id': member.id })).statusCode, 200);
});

test('the sync PUTs the opt-in with the dedicated livestream token, once per change, and sends off when the Card closes', async () => {
  const card = await newCard();
  await set(card, { mode: 'auto' });
  site.requests = [];
  assert.equal(await syncCardLivestream(db, card.id), 'synced');
  assert.equal(puts().length, 1);
  assert.equal(puts()[0].path, `/api/v1/admin/events/${SITE_EVENT}/livestream`);
  assert.equal(puts()[0].auth, `Bearer ${LIVESTREAM_TOKEN}`);
  assert.deepEqual(puts()[0].body, { mode: 'auto', zoom_meeting_id: '123456789', source_ref: `dataops:card:${card.id}`, privacy: 'public' });
  assert.equal(await syncCardLivestream(db, card.id), 'synced');
  assert.equal(puts().length, 1, 'an unchanged opt-in is not sent again');

  // A new Zoom link on the event changes the derived meeting.
  const current = (await getCardConsistent(db, card.id))!;
  await updateCard(db, card.id, { expectedVersion: current.version, patch: { eventTime: { ...current.eventTime!, zoomUrl: 'https://zoom.us/j/987654321' } } });
  await syncCardLivestream(db, card.id);
  assert.equal(puts().at(-1)!.body.zoom_meeting_id, '987654321');

  // Released event: mode off, the website event itself is never touched.
  const moved = (await getCardConsistent(db, card.id))!;
  await updateCard(db, card.id, { expectedVersion: moved.version, patch: { eventTime: { ...moved.eventTime!, status: 'released' } } });
  await syncCardLivestream(db, card.id);
  assert.equal(puts().at(-1)!.body.mode, 'off');
  assert.ok(site.requests.every((request) => request.path.endsWith('/livestream')), 'only the livestream resource is called');
  assert.ok(!site.requests.some((request) => request.method === 'DELETE' || request.method === 'PATCH'));
  const row = (await getLivestreamRow(db, card.id))!;
  assert.equal(row.status, 'synced');
  assert.ok(!JSON.stringify(row).includes('SECRET-KEY'), 'no response body is stored');
});

test('archiving the Card sends off through the stream trigger', async () => {
  const card = await newCard();
  await set(card, { mode: 'manual' });
  const before = (await getCardConsistent(db, card.id))!;
  const archived = { ...before, status: 'archived', stage: 'done', taskCount: 1, openTaskCount: 0, completedAt: '2030-06-02T00:00:00.000Z', completedBy: 'u', activeStageBeforeCompletion: 'after-event' };
  const record = (oldImage: unknown, newImage: unknown) => ({ eventName: 'MODIFY', dynamodb: { OldImage: marshall(oldImage, { removeUndefinedValues: true }), NewImage: marshall(newImage, { removeUndefinedValues: true }) } }) as any;
  assert.equal(livestreamDispatchCardId(record(before, archived)), card.id);
  assert.equal(livestreamDispatchCardId(record(before, { ...before, description: 'internal edit' })), null, 'unrelated edits do not dispatch');
  assert.equal(livestreamDispatchCardId(record(before, { ...before, livestream: { ...before.livestream, privacy: 'unlisted' } })), card.id);
  assert.equal(livestreamDispatchCardId(record({ ...before, livestream: undefined }, { ...before, livestream: undefined, title: 'x' })), null, 'no opt-in, nothing to send');
  await db.send(new PutCommand({ TableName: TABLE_CARDS, Item: { PK: `CARD#${card.id}`, SK: `CARD#${card.id}`, ...archived } }));
  site.requests = [];
  await syncCardLivestream(db, card.id);
  assert.equal(puts()[0].body.mode, 'off');
  assert.deepEqual(desiredLivestream((await getCardConsistent(db, card.id))!), { ok: true, siteEventId: SITE_EVENT, body: { mode: 'off', zoom_meeting_id: '123456789', source_ref: `dataops:card:${card.id}`, privacy: 'public' } });
});

test('a website without the livestream API (404/501) or a missing credential is a state, not a failure', async () => {
  const card = await newCard();
  await set(card, { mode: 'auto' });
  for (const status of [404, 501]) {
    site.status = status;
    const read = await call(card, 'GET');
    assert.equal(read.statusCode, 200);
    const website = JSON.parse(read.body).livestream.website;
    assert.deepEqual({ available: website.available, code: website.code }, { available: false, code: 'site-not-ready' });
    assert.ok(!read.body.includes('provider body'));
    assert.equal(await syncCardLivestream(db, card.id), 'not-ready');
    assert.equal((await getLivestreamRow(db, card.id))!.status, 'not-ready');
  }
  site.status = 200;
  site.credentialMissing = true;
  const read = await call(card, 'GET');
  assert.equal(JSON.parse(read.body).livestream.website.code, 'credential-not-configured');
  assert.equal(await syncCardLivestream(db, card.id), 'not-configured');
  site.credentialMissing = false;
  // The backstop converges once the website is ready.
  const result = await resumeLivestreamSync(db);
  assert.ok(result.checked >= 1);
  assert.equal((await getLivestreamRow(db, card.id))!.status, 'synced');
});

test('a Card without its website event waits, then syncs; GET without a listing makes no website call', async () => {
  const card = await newCard({ publicSite: undefined });
  await set(card, { mode: 'manual' });
  site.requests = [];
  assert.equal(JSON.parse((await call(card, 'GET')).body).livestream.website, null);
  assert.equal(await syncCardLivestream(db, card.id), 'waiting-listing');
  assert.equal(site.requests.length, 0);
});

test('retry re-sends a refused opt-in and proxies the website retry', async () => {
  const card = await newCard();
  await set(card, { mode: 'auto' });
  site.status = 403;
  assert.equal(await syncCardLivestream(db, card.id), 'failed');
  site.requests = [];
  assert.equal(await syncCardLivestream(db, card.id), 'failed');
  assert.equal(site.requests.length, 0, 'a non-retryable refusal is not repeated until something changes');
  site.status = 200;
  site.state = { state: 'prepared', watch_url: null };
  const retried = await call((await getCardConsistent(db, card.id))!, 'POST', { action: 'retry' });
  assert.equal(retried.statusCode, 202, retried.body);
  assert.ok(site.requests.some((request) => request.method === 'POST' && request.path.endsWith('/livestream/retry')));
  assert.equal(puts().length, 1);
  assert.equal(JSON.parse(retried.body).livestream.website.state, 'prepared');
});

test('read-back writes exactly one evidence note per state and broadcast to the stream-link Task', async () => {
  const card = await newCard();
  const task = await createTask(db, { cardId: card.id, description: 'Add the stream link to the website', date: '2030-06-01', instructionDocId: STREAM_LINK_SOP } as any);
  await createTask(db, { cardId: card.id, description: 'Unrelated', date: '2030-06-01' } as any);
  await set(card, { mode: 'auto' });
  site.state = { state: 'prepared', watch_url: WATCH };
  await call(card, 'GET');
  await call(card, 'GET');
  await Promise.all([call(card, 'GET'), call(card, 'GET')]);
  let notes = (await getTaskConsistent(db, task.id))!.notesLog || [];
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /^Livestream prepared: https:\/\/www\.youtube\.com\/watch\?v=abcDEF12345\. Observed \d{4}-.*\[livestream:prepared:abcDEF12345\]$/);
  site.state = { state: 'waiting', watch_url: WATCH };
  await call(card, 'GET');
  site.state = { state: 'live', watch_url: WATCH };
  await call(card, 'GET');
  await call(card, 'GET');
  notes = (await getTaskConsistent(db, task.id))!.notesLog || [];
  assert.deepEqual(notes.map((note) => /\[livestream:([a-z]+):/.exec(note.text)?.[1]), ['prepared', 'live']);
  assert.ok(!JSON.stringify(notes).includes('SECRET-KEY'));

  const noTask = await newCard();
  assert.equal(await recordLivestreamEvidence(db, noTask, sanitizeWebsiteLivestream({ state: 'live', watch_url: WATCH })), 'no-task');
});

test('website responses are reduced to an allow-list with checked URLs', () => {
  const view = sanitizeWebsiteLivestream({
    state: 'failed', watch_url: 'https://evil.example/watch?v=abc', studio_url: 'https://studio.youtube.com/video/abcDEF12345/livestreaming',
    stream_key: 'secret', ingestion_address: 'rtmp://x', last_error: { code: 'meeting_not_started', message: 'Zoom meeting\nnot started', at: '2030-06-01T16:01:00Z' }, attempts: 2,
  });
  assert.equal(view.watchUrl, null);
  assert.equal(view.studioUrl, 'https://studio.youtube.com/video/abcDEF12345/livestreaming');
  assert.deepEqual(view.lastError, { code: 'meeting_not_started', message: 'Zoom meeting not started', at: '2030-06-01T16:01:00Z' });
  assert.ok(!JSON.stringify(view).includes('secret') && !JSON.stringify(view).includes('rtmp'));
  assert.equal(SITE_CREDENTIAL_SECRET === SITE_LIVESTREAM_CREDENTIAL_SECRET, false);
});

test('a failure is noted once per website attempt, and an operator Retry is noted with who asked', async () => {
  const card = await newCard();
  const task = await createTask(db, { cardId: card.id, description: 'Add the stream link to the website', date: '2030-06-01', instructionDocId: STREAM_LINK_SOP } as any);
  await set(card, { mode: 'auto' });
  site.state = { state: 'failed', watch_url: null, attempts: 1, last_error: { code: 'zoom_not_started', message: 'The host did not start Zoom.', at: null } };
  await call(card, 'GET');
  await call(card, 'GET');
  site.state = { state: 'prepared', watch_url: WATCH, attempts: 2 };
  assert.equal((await call((await getCardConsistent(db, card.id))!, 'POST', { action: 'retry' })).statusCode, 202);
  site.state = { state: 'failed', watch_url: WATCH, attempts: 2, last_error: { code: 'zoom_not_started', message: 'x', at: null } };
  await call(card, 'GET');
  const notes = ((await getTaskConsistent(db, task.id))!.notesLog || []).map((note) => note.text);
  assert.equal(notes.filter((text) => text.includes('[livestream:failed:')).length, 2);
  assert.ok(notes.some((text) => /^Livestream failed \(zoom_not_started\)/.test(text)));
  assert.ok(notes.some((text) => /^Livestream retry requested by .+ Website state after retry: prepared\./.test(text)));
});

test('watch and Studio links are kept only on their exact https hosts', () => {
  const view = sanitizeWebsiteLivestream({ livestream: {
    state: 'live', state_label: 'Live\non YouTube', watch_url: 'https://youtu.be/abcDEF12345', studio_page_url: 'https://datatalks.club/studio/events/481',
    studio_url: 'rtmp://a.rtmp.youtube.com/live2/key',
  } });
  assert.equal(view.watchUrl, 'https://youtu.be/abcDEF12345');
  assert.equal(view.studioPageUrl, 'https://datatalks.club/studio/events/481');
  assert.equal(view.studioUrl, null);
  assert.equal(view.stateLabel, 'Live on YouTube');
  assert.equal(sanitizeWebsiteLivestream({ watch_url: 'https://www.youtube.com/watch?v=abc&key=x' }).watchUrl, null);
  assert.equal(sanitizeWebsiteLivestream({ watch_url: 'https://user@www.youtube.com/watch?v=abcDEF12345' }).watchUrl, null);
});
