/**
 * A sponsored Card has no DataOps-published listing: its livestream opt-in
 * goes to the website event behind the Event page linked on the Card, and only
 * once that event is proven to be the Card's own. Nothing else is ever written
 * to that event.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createCard, getCardConsistent, updateCard } from '../src/db/cards';
import { createCardFromTemplate } from '../src/db/templates';
import { TABLE_ARTIFACTS, TABLE_CARDS, TABLE_TEMPLATES } from '../src/db/tableNames';
import { templateLink } from './helpers/cardTemplate';
import { handleCardLivestreamRoutes } from '../src/routes/cardLivestream';
import { evaluatePublicCard } from '../src/sitePublish/projection';
import { getSiteJob } from '../src/sitePublish/store';
import { setSiteTransportForTests, SITE_CREDENTIAL_SECRET, SITE_LIVESTREAM_CREDENTIAL_SECRET } from '../src/sitePublish/siteClient';
import { LIVESTREAM_DEFAULT_ACTOR } from '../src/livestream/model';
import { getLivestreamRow, livestreamDispatchCardId, resumeLivestreamSync, syncCardLivestream } from '../src/livestream/sync';
import { linkedEventPage, planLinkedEvent, usesLinkedEvent, verifyLinkedEvent } from '../src/livestream/linkedEvent';
import { templateCardProjection } from '../src/templates/cardTemplateProjection';
import { policy } from './helpers/eventPolicy';
import { sanitizeWebsiteLivestream } from '../src/livestream/client';
import { runEventPreflight } from '../src/livestream/preflight';
import type { Card, Template } from '../src/types';

const PODCAST = { id: 'synthetic-linked-podcast', name: 'podcast', type: 'podcast', origin: 'git', version: 1, taskDefinitions: [], eventPolicy: { ...policy('podcast'), zoom: { enabled: true, url: 'https://zoom.us/j/11122233344?pwd=x' } }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } as Template;
const SPONSOR_POST = { ...PODCAST, id: 'synthetic-linked-post', name: 'Sponsored social post', type: 'sponsor-post' } as Template;
const LIVESTREAM_TOKEN = 'synthetic-livestream-token-must-not-leak';
const EVENT = '00000000-0000-4000-8000-000000000469';
const PAGE = 'https://datatalks.club/events/469/giving-agents-reliable-access';
const ZOOM = 'https://us06web.zoom.us/j/81234567890?pwd=synthetic';
const MEETING = '81234567890';
const START = '2030-06-01T17:00:00.000Z';
const END = '2030-06-01T18:00:00.000Z';
const TITLE = 'Giving agents reliable access';
const AUTO = { mode: 'auto', privacy: 'public', updatedBy: 'operator-1', updatedAt: '2026-01-02T00:00:00.000Z' };

let db: DynamoDBDocumentClient;

/** A synthetic datatalks.club: the event is read with the listing token, its livestream with the livestream token; every request is recorded. */
const site = {
  requests: [] as Array<{ method: string; path: string; query: string; auth?: string; body?: any }>,
  event: {} as Record<string, unknown>,
  stream: { source_ref: '', mode: 'off', state: 'off' } as Record<string, unknown>,
  putStatus: 200,
};
const resetSite = (event: Record<string, unknown> = {}) => Object.assign(site, {
  requests: [],
  putStatus: 200,
  stream: { source_ref: '', mode: 'off', state: 'off' },
  event: {
    id: EVENT, public_id: 469, slug: 'giving-agents-reliable-access', public_url: PAGE, status: 'upcoming', title: TITLE, type: 'podcast',
    start_datetime: '2030-06-01T17:00:00+00:00', end_datetime: '2030-06-01T18:00:00+00:00', timezone: 'Europe/Berlin',
    // DataOps-created listings run as "custom"; the sponsor's listing is not streamed from its platform field.
    platform: 'custom', location: 'https://www.youtube.com/@DataTalksClub/', zoom_join_url: ZOOM, description: 'Sponsor text', speakers: [],
    ...event,
  },
});
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const method = init?.method || 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  site.requests.push({ method, path: url.pathname, query: url.search, auth: (init?.headers as Record<string, string>)?.Authorization, body });
  assert.equal(url.origin, 'https://datatalks.club');
  assert.equal(init?.redirect, 'manual');
  if (url.pathname === '/api/v1/admin/events' && method === 'GET') return reply(200, { items: site.event ? [site.event] : [] });
  if (url.pathname === `/api/v1/admin/events/${EVENT}/livestream` || url.pathname === `/api/v1/admin/events/${EVENT}/livestream/retry`) {
    if (method === 'GET') return reply(200, { ...site.stream, detail: 'provider body that must never be stored' });
    if (method === 'POST') return reply(200, { ...site.stream, state: 'waiting' });
    if (site.putStatus !== 200) return reply(site.putStatus, { error: { code: 'forbidden', detail: 'provider body that must never be stored' } });
    site.stream = { ...site.stream, ...body, state: body.mode === 'auto' ? 'waiting' : body.mode, zoom_meeting_id: body.zoom_meeting_id };
    return reply(200, { ...site.stream, stream_key: 'SECRET-KEY-must-not-appear', studio_page_url: 'https://datatalks.club/studio/events/469' });
  }
  return reply(404, {});
};

const time = () => ({ startIso: START, endIso: END, timeZone: 'Europe/Berlin', durationMinutes: 60, eventKey: 'hold_x', googleEventIds: {}, sync: 'synced', syncStartedAt: '2026-01-01T00:00:00.000Z', status: 'approved', zoomUrl: ZOOM });
function cardFields(extra: Record<string, unknown> = {}) {
  return {
    title: TITLE, anchorDate: '2030-06-01', sponsored: true, livestream: AUTO,
    cardLinks: [{ name: 'Event page', url: PAGE }], eventTime: time(),
    templateDefinitionSnapshot: { ...(templateLink(PODCAST) as any).templateDefinitionSnapshot, eventPolicy: { zoom: { enabled: true } } },
    ...extra,
  };
}
const newCard = (extra: Record<string, unknown> = {}): Promise<Card> => createCard(db, { id: randomUUID(), ...templateLink(PODCAST), selectedOptionalGroups: [], ...cardFields(extra) } as any);
const call = (card: Card, method: string, body?: unknown) =>
  handleCardLivestreamRoutes({ path: `/api/cards/${card.id}/livestream`, httpMethod: method, body: body === undefined ? undefined : JSON.stringify(body) } as any, db);
async function set(card: Card, body: Record<string, unknown>) {
  const current = (await getCardConsistent(db, card.id))!;
  return call(current, 'POST', { action: 'set', expectedVersion: current.version, ...body });
}
const of = (method: string) => site.requests.filter((request) => request.method === method);
/** What the Cards stream delivers for a Card write. */
const record = (oldImage: unknown, newImage: unknown) => ({ eventName: oldImage ? 'MODIFY' : 'INSERT', dynamodb: { OldImage: oldImage ? marshall(oldImage as object, { removeUndefinedValues: true }) : undefined, NewImage: marshall(newImage as object, { removeUndefinedValues: true }) } }) as any;
const listingWrites = () => site.requests.filter((request) => request.method === 'PATCH' || request.method === 'DELETE'
  || (request.method === 'POST' && !request.path.endsWith('/livestream/retry')) || (request.method === 'PUT' && !request.path.endsWith('/livestream')));

before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', SKIP_AUTH: 'true' });
  db = await getClient(await startLocal()); await createTables(db);
  for (const template of [PODCAST, SPONSOR_POST]) await db.send(new PutCommand({ TableName: TABLE_TEMPLATES, Item: { PK: `TEMPLATE#${template.id}`, SK: `TEMPLATE#${template.id}`, ...template } }));
});
after(async () => { setSiteTransportForTests(); await stopLocal(); });
beforeEach(() => {
  resetSite();
  setSiteTransportForTests({
    fetch: fakeFetch,
    credential: async (secret) => {
      assert.ok(secret === SITE_CREDENTIAL_SECRET || secret === SITE_LIVESTREAM_CREDENTIAL_SECRET);
      return secret === SITE_LIVESTREAM_CREDENTIAL_SECRET ? LIVESTREAM_TOKEN : 'publish-token';
    },
  });
});

test('only a sponsored Card without a bound listing streams through its linked Event page', async () => {
  assert.equal(usesLinkedEvent(await newCard()), true);
  assert.equal(usesLinkedEvent(await newCard({ sponsored: false })), false, 'an ordinary Card streams through its DataOps listing');
  assert.equal(usesLinkedEvent(await newCard({ publicSite: { requestedBy: 'u', requestedAt: '2026-01-01T00:00:00.000Z', mode: 'adopt', siteEventId: '00000000-0000-4000-8000-000000000477' } })), false, 'a bound listing wins');
});

test('the Card must link exactly one datatalks.club Event page', () => {
  assert.deepEqual(linkedEventPage({ cardLinks: [{ name: 'Event page', url: 'https://prod.datatalks.club/events/469/giving-agents-reliable-access/' }] }), { linked: true, url: PAGE }, 'the pre-cutover host and a trailing slash read as the canonical page');
  assert.deepEqual(linkedEventPage({ cardLinks: [{ name: 'Registration', url: PAGE }] }), { linked: true, url: PAGE }, 'the URL decides, not the link name');
  const two = linkedEventPage({ cardLinks: [{ name: 'Event page', url: PAGE }, { name: 'Other', url: 'https://datatalks.club/events/470/another-event' }] }) as { code: string };
  assert.equal(two.code, 'ambiguous-event-page');
  assert.equal((linkedEventPage({ cardLinks: [{ name: 'Luma', url: 'https://luma.com/pme3hwya' }] }) as { code: string }).code, 'non-dtc-event-page');
  const none = linkedEventPage({ cardLinks: [] }) as { waiting: boolean; code: string };
  assert.deepEqual([none.waiting, none.code], [true, 'event-page-missing'], 'no page yet only waits');
  // A legacy Luma link beside the Event page does not make the page ambiguous.
  assert.deepEqual(linkedEventPage({ cardLinks: [{ name: 'Luma', url: 'https://luma.com/pme3hwya' }, { name: 'Event page', url: PAGE }] }), { linked: true, url: PAGE });
});

test('same DTC identity: the opt-in is sent to the verified event with the livestream token, and nothing else is written anywhere', async () => {
  const card = await newCard();
  assert.equal(await syncCardLivestream(db, card.id), 'synced');
  assert.equal(of('PUT').length, 1);
  assert.equal(of('PUT')[0].path, `/api/v1/admin/events/${EVENT}/livestream`);
  assert.equal(of('PUT')[0].auth, `Bearer ${LIVESTREAM_TOKEN}`);
  assert.deepEqual(of('PUT')[0].body, { mode: 'auto', zoom_meeting_id: MEETING, source_ref: `dataops:card:${card.id}`, privacy: 'public' });
  assert.equal(of('GET').find((request) => request.path === '/api/v1/admin/events')?.auth, 'Bearer publish-token', 'the event is only read, with the listing token');
  assert.equal(of('GET').find((request) => request.path === '/api/v1/admin/events')?.query, '?public_id=469');
  assert.deepEqual(listingWrites(), [], 'the sponsor listing is never created, updated or adopted');
  // The Card keeps no listing and no publication job: the deliberate block on publishing sponsored events stands.
  const stored = (await getCardConsistent(db, card.id))!;
  assert.equal(stored.publicSite, undefined);
  assert.equal(stored.version, card.version, 'the Card itself is not written');
  assert.equal(await getSiteJob(db, card.id), null);
  assert.deepEqual(evaluatePublicCard(stored, 'podcast'), { ok: false, code: 'sponsored', message: 'Sponsored events are published with their sponsor on the website, not from the Card.' });
  const row = (await getLivestreamRow(db, card.id))!;
  assert.deepEqual([row.status, row.sentKey !== undefined], ['synced', true]);
  assert.ok(!JSON.stringify(row).includes('SECRET-KEY'), 'no response body is stored');
  // Level-triggered: an unchanged opt-in is not sent again.
  site.requests = [];
  assert.equal(await syncCardLivestream(db, card.id), 'synced');
  assert.equal(of('PUT').length, 0);
  // The backstop reads the state back through the same verified event.
  site.stream.state = 'prepared';
  assert.ok((await resumeLivestreamSync(db)).checked >= 1);
  assert.ok(site.requests.some((request) => request.method === 'GET' && request.path.endsWith('/livestream')));
  assert.deepEqual(listingWrites(), []);
});

test('an explicit Off or Manual is kept and sent as chosen; the automatic default is not applied again', async () => {
  const card = await newCard();
  assert.equal((await set(card, { mode: 'off' })).statusCode, 200);
  assert.equal((await getCardConsistent(db, card.id))!.livestream?.mode, 'off');
  assert.equal(await syncCardLivestream(db, card.id), 'synced');
  assert.equal(of('PUT').length, 1);
  assert.deepEqual(of('PUT')[0].body, { mode: 'off', zoom_meeting_id: MEETING, source_ref: `dataops:card:${card.id}`, privacy: 'public' });
  assert.equal((await getLivestreamRow(db, card.id))!.status, 'synced');
  site.requests = [];
  assert.equal((await set(card, { mode: 'manual' })).statusCode, 200);
  await syncCardLivestream(db, card.id);
  assert.equal(of('PUT').at(-1)!.body.mode, 'manual');
  // A privacy change alone keeps the chosen mode.
  await set(card, { privacy: 'unlisted' });
  await syncCardLivestream(db, card.id);
  assert.deepEqual([of('PUT').at(-1)!.body.mode, of('PUT').at(-1)!.body.privacy], ['manual', 'unlisted']);
  await syncCardLivestream(db, card.id);
  await resumeLivestreamSync(db);
  assert.equal((await getCardConsistent(db, card.id))!.livestream?.mode, 'manual');
});

test('a website event that is not the same event is refused with what differs; nothing is sent until it matches', async () => {
  for (const [change, field] of [
    [{ title: 'Another webinar entirely' }, 'title'],
    [{ start_datetime: '2030-06-01T19:00:00+00:00' }, 'start_datetime'],
    [{ timezone: 'Europe/Kyiv' }, 'timezone'],
    [{ type: 'webinar' }, 'type'],
    [{ status: 'past' }, 'status'],
    [{ slug: 'renamed', public_url: 'https://datatalks.club/events/469/renamed' }, 'public_url'],
    [{ zoom_join_url: 'https://us06web.zoom.us/j/99887766554?pwd=x' }, 'zoom'],
  ] as const) {
    resetSite({ ...change });
    const card = await newCard();
    assert.equal(await syncCardLivestream(db, card.id), 'blocked', field);
    const row = (await getLivestreamRow(db, card.id))!;
    assert.equal(row.code, 'identity-mismatch', field);
    assert.ok(row.message!.includes(`(${field})`), row.message);
  }
  assert.equal(of('PUT').length, 0, 'a differing event is never written to');
  // Asked again only once the Card's event changes or Retry is pressed.
  const card = await newCard();
  resetSite({ title: 'Another webinar entirely' });
  await syncCardLivestream(db, card.id);
  site.requests = [];
  assert.equal(await syncCardLivestream(db, card.id), 'blocked');
  assert.equal(site.requests.length, 0, 'the website is not asked again for the same inputs');
  resetSite();
  const retried = await call((await getCardConsistent(db, card.id))!, 'POST', { action: 'retry' });
  assert.equal(retried.statusCode, 202, retried.body);
  assert.equal(of('PUT').length, 1);
  assert.equal(JSON.parse(retried.body).livestream.link.state, 'verified');
});

test('missing, ambiguous and non-DTC identity, an unconfirmed time and a meeting that is not the event\'s own are refused without asking the website', async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ cardLinks: [{ name: 'Luma', url: 'https://luma.com/pme3hwya' }] }, 'non-dtc-event-page'],
    [{ cardLinks: [{ name: 'Event page', url: PAGE }, { name: 'Other', url: 'https://datatalks.club/events/470/another-event' }] }, 'ambiguous-event-page'],
    [{ eventTime: { ...time(), status: 'proposed' } }, 'event-time'],
    [{ eventTime: { ...time(), status: 'released' } }, 'event-time'],
    [{ eventTime: Object.fromEntries(Object.entries(time()).filter(([key]) => key !== 'zoomUrl')) }, 'zoom-not-dedicated'],
    [{ eventTime: { ...time(), zoomUrl: 'https://example.com/j/81234567890' } }, 'zoom-not-dedicated'],
    [{ livestream: { ...AUTO, zoomMeetingId: '99887766554' } }, 'zoom-override'],
  ];
  for (const [change, code] of cases) {
    const card = await newCard(change);
    assert.equal(await syncCardLivestream(db, card.id), 'blocked', code);
    const row = (await getLivestreamRow(db, card.id))!;
    assert.equal(row.code, code, row.message);
    assert.equal(row.retryable, false);
  }
  // A Template that is not an event format cannot stream at all.
  const post = await newCard({ ...templateLink(SPONSOR_POST) });
  assert.equal(await syncCardLivestream(db, post.id), 'blocked');
  assert.equal((await getLivestreamRow(db, post.id))!.code, 'unsupported-format');
  assert.equal(site.requests.length, 0, 'a Card that cannot stream is refused from the Card alone');
  assert.equal(of('PUT').length, 0);
});

test('without its Event page the Card waits and says how to link it; the backstop does not ask the website either', async () => {
  const card = await newCard({ cardLinks: [] });
  assert.equal(await syncCardLivestream(db, card.id), 'waiting-listing');
  const row = (await getLivestreamRow(db, card.id))!;
  assert.match(row.message!, /links its datatalks\.club Event page.*dataops cards link <card-id> "Event page"/);
  assert.equal(site.requests.length, 0);
  const read = await call(card, 'GET');
  assert.deepEqual([JSON.parse(read.body).livestream.link.state, JSON.parse(read.body).livestream.website], ['waiting', null]);
  const retry = await call(card, 'POST', { action: 'retry' });
  assert.deepEqual([retry.statusCode, JSON.parse(retry.body).code], [409, 'no-listing']);
  // The website not knowing the event is a block, not a wait.
  const linked = await newCard();
  resetSite(); site.event = {};
  assert.equal(await syncCardLivestream(db, linked.id), 'blocked');
  assert.equal((await getLivestreamRow(db, linked.id))!.code, 'event-missing');
  assert.equal(of('PUT').length, 0);
});

test('retry re-sends a refused opt-in to the verified event and proxies the website retry', async () => {
  const card = await newCard();
  site.putStatus = 403;
  assert.equal(await syncCardLivestream(db, card.id), 'failed');
  assert.equal((await getLivestreamRow(db, card.id))!.code, 'site-forbidden');
  site.requests = [];
  assert.equal(await syncCardLivestream(db, card.id), 'failed');
  // The event is looked up again to know where it would go, but the refused send itself is not repeated.
  assert.deepEqual(site.requests.map((request) => request.method), ['GET'], 'a non-retryable refusal is not repeated until something changes');
  site.putStatus = 200;
  site.requests = [];
  const retried = await call((await getCardConsistent(db, card.id))!, 'POST', { action: 'retry' });
  assert.equal(retried.statusCode, 202, retried.body);
  // The event is read back to find the stream; the only writes are the opt-in and the website's own retry.
  assert.deepEqual(site.requests.filter((request) => request.method !== 'GET').map((request) => [request.method, request.path.endsWith('/livestream/retry') ? 'retry' : 'opt-in']),
    [['PUT', 'opt-in'], ['POST', 'retry']]);
  assert.ok(site.requests.filter((request) => request.path.endsWith('/livestream') || request.path.endsWith('/livestream/retry')).every((request) => request.auth === `Bearer ${LIVESTREAM_TOKEN}`), 'the stream is touched with the livestream token only');
  assert.ok(site.requests.filter((request) => request.path === '/api/v1/admin/events').every((request) => request.auth === 'Bearer publish-token' && request.method === 'GET'), 'the listing token only reads the event');
  const view = JSON.parse(retried.body).livestream;
  assert.deepEqual([view.link.state, view.link.publicId, view.website.state, view.sync.status], ['verified', 469, 'waiting', 'synced']);
});

test('a livestream another Card manages is never overwritten, not even with off', async () => {
  const card = await newCard();
  resetSite(); site.stream = { source_ref: 'dataops:card:11111111-1111-4111-8111-111111111111', mode: 'auto', state: 'prepared' };
  assert.equal(await syncCardLivestream(db, card.id), 'blocked');
  const row = (await getLivestreamRow(db, card.id))!;
  assert.deepEqual([row.code, row.message], ['stream-owned-elsewhere', "The linked website event's livestream is managed by another Card (11111111-1111-4111-8111-111111111111). Link this Card to its own event, or turn its livestream off."]);
  assert.equal(of('PUT').length, 0);
  // The website's own default, an empty owner and this Card's own earlier send are fine to replace.
  site.requests = [];
  for (const kind of ['none', 'website default', 'own earlier send']) {
    const own = await newCard();
    const source_ref = kind === 'none' ? '' : kind === 'website default' ? 'auto-default:publish' : `dataops:card:${own.id}`;
    site.stream = { source_ref, mode: 'auto', state: 'waiting' };
    assert.equal(await syncCardLivestream(db, own.id), 'synced', kind);
  }
  assert.equal(of('PUT').length, 3, "each is replaced by the Card's own opt-in");
});

test('a Card made before the default is not changed: without an opt-in nothing is resolved, sent or recorded', async () => {
  const card = await newCard({ livestream: undefined });
  const before = await getCardConsistent(db, card.id);
  assert.equal(await syncCardLivestream(db, card.id), 'absent');
  assert.equal(await getLivestreamRow(db, card.id), null, 'no reconciliation row appears');
  site.requests = [];
  await resumeLivestreamSync(db);
  assert.equal(site.requests.filter((request) => JSON.stringify(request.body ?? '').includes(card.id)).length, 0, 'nothing is ever sent for it');
  assert.equal(await getLivestreamRow(db, card.id), null, 'the backstop finds no row to visit');
  assert.deepEqual(await getCardConsistent(db, card.id), before);
  // Its publication stays blocked, as before.
  assert.equal(evaluatePublicCard(before!, 'podcast').ok, false);
});

test('linking the Event page, or changing what is checked against it, dispatches a sync; unrelated edits do not', async () => {
  const card = await newCard({ cardLinks: [] });
  const before = (await getCardConsistent(db, card.id))!;
  const linked = { ...before, cardLinks: [{ name: 'Event page', url: PAGE }] };
  assert.equal(livestreamDispatchCardId(record(before, linked)), card.id, 'the link that names the event');
  assert.equal(livestreamDispatchCardId(record(linked, { ...linked, description: 'internal edit' })), null);
  assert.equal(livestreamDispatchCardId(record(linked, { ...linked, title: 'Renamed' })), card.id, 'the title is checked against the website');
  assert.equal(livestreamDispatchCardId(record(linked, { ...linked, eventTime: { ...time(), startIso: '2030-06-02T17:00:00.000Z', endIso: '2030-06-02T18:00:00.000Z' } })), card.id, 'so is the time');
  // An ordinary Card keeps its triggers: a title or time change reaches the website through its listing sync.
  const ordinary = { ...linked, sponsored: false, publicSite: { requestedBy: 'u', requestedAt: '2026-01-01T00:00:00.000Z', mode: 'adopt', siteEventId: EVENT } };
  assert.equal(livestreamDispatchCardId(record(ordinary, { ...ordinary, title: 'Renamed' })), null);
  assert.equal(livestreamDispatchCardId(record(ordinary, { ...ordinary, cardLinks: [] })), null);
});

test('a new sponsored Card starts on the automatic default and streams once its Event page is linked', async () => {
  const { card } = await createCardFromTemplate(db, { ...templateCardProjection(PODCAST), title: TITLE, anchorDate: '2030-06-01', templateId: PODCAST.id, stage: 'preparation', status: 'active', sponsored: true }, PODCAST, '2030-06-01');
  assert.deepEqual([card.livestream?.mode, card.livestream?.updatedBy], ['auto', LIVESTREAM_DEFAULT_ACTOR], 'the same default as any other Zoom-event Card');
  assert.equal(livestreamDispatchCardId(record(null, card)), card.id, 'creation reaches the sync through the Cards stream');
  assert.equal(await syncCardLivestream(db, card.id), 'waiting-listing');
  assert.equal(site.requests.length, 0, 'with no Event page linked nothing is asked or sent');
  // The operator confirms the time on a dedicated Zoom meeting and links the event's existing Event page.
  let current = (await getCardConsistent(db, card.id))!;
  await updateCard(db, card.id, { expectedVersion: current.version, patch: { eventTime: time() } });
  current = (await getCardConsistent(db, card.id))!;
  await updateCard(db, card.id, { expectedVersion: current.version, patch: { cardLinks: [{ name: 'Event page', url: PAGE }] } });
  const after = (await getCardConsistent(db, card.id))!;
  assert.equal(livestreamDispatchCardId(record(current, after)), card.id, 'the link reaches the sync through the Cards stream');
  assert.equal(await syncCardLivestream(db, card.id), 'synced');
  assert.deepEqual(of('PUT').at(-1)!.body, { mode: 'auto', zoom_meeting_id: MEETING, source_ref: `dataops:card:${card.id}`, privacy: 'public' });
  assert.deepEqual(listingWrites(), [], 'the sponsor listing is not touched');
  assert.equal((await getCardConsistent(db, card.id))!.publicSite, undefined, 'and never adopted');
});

test('the T-1h preflight checks the stream through the verified linked event', async () => {
  const card = await newCard();
  // Due within the hour, with no host invite to read in Google: only its stream is looked at.
  const startIso = new Date(Date.now() + 30 * 60_000).toISOString();
  const endIso = new Date(Date.now() + 90 * 60_000).toISOString();
  resetSite({ start_datetime: startIso, end_datetime: endIso });
  await db.send(new PutCommand({ TableName: TABLE_CARDS, Item: { PK: `CARD#${card.id}`, SK: `CARD#${card.id}`, ...card, eventTime: { ...time(), startIso, endIso } } }));
  const fetched: string[] = [];
  const result = await runEventPreflight(db, {
    now: new Date(), calendar: {} as any, pageOperator: async () => {},
    website: {
      get: async (id) => { fetched.push(id); return sanitizeWebsiteLivestream({ mode: 'auto', state: 'waiting' }); },
      retry: async (id) => { fetched.push(id); return sanitizeWebsiteLivestream({ mode: 'auto', state: 'waiting' }); },
    },
  });
  assert.ok(result.checked >= 1);
  assert.deepEqual(fetched, [EVENT], 'the stream is read from the event behind the verified Event page');
  assert.deepEqual(listingWrites(), []);
});

test('the plan is checked against the Card before the website: a verified event is the same one the plan named', async () => {
  const card = await newCard();
  const plan = await planLinkedEvent(db, card);
  assert.equal(plan.kind, 'source');
  if (plan.kind !== 'source') return;
  assert.deepEqual([plan.source.publicId, plan.source.meeting, plan.source.eventPageUrl], [469, MEETING, PAGE]);
  assert.equal(verifyLinkedEvent(plan.source, card, null).ok, false);
  const verified = verifyLinkedEvent(plan.source, card, { ...site.event, start_datetime: '2030-06-01T19:00:00+00:00' } as any) as { code: string };
  assert.equal(verified.code, 'identity-mismatch');
  assert.equal(site.requests.length, 0, 'planning reads no website');
});

test('the website view keeps the owner reference and nothing else new', () => {
  const view = sanitizeWebsiteLivestream({ source_ref: 'dataops:card:abc', mode: 'auto', zoom_meeting_id: '81234567890' });
  assert.equal(view.sourceRef, 'dataops:card:abc');
  assert.equal(sanitizeWebsiteLivestream({ source_ref: '' }).sourceRef, null);
  assert.equal(sanitizeWebsiteLivestream({ source_ref: 'https://evil.example/?token=x' }).sourceRef, null);
});
