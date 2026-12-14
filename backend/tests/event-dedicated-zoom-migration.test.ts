import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
installOwnerAvailabilityFixture();
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DeleteCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTemplate } from '../src/db/templates';
import { createCard, getCardConsistent, updateCard } from '../src/db/cards';
import { saveCalendarOverlaySettings } from '../src/db/calendar';
import { setCalendarHoldGoogleDepsForTests } from '../src/db/calendarHolds';
import { TABLE_CALENDAR } from '../src/db/tableNames';
import { configureTaskChecklistStore } from '../src/taskChecklist';
import { createTaskChecklistFixture } from './helpers/task-checklist-fixture';
import { HOLD_ORGANIZER, type HoldGoogleDeps } from '../src/calendar/holdGoogleSync';
import { HOLD_ZOOM_LOCATION } from '../src/calendar/holds';
import { getEventRecord } from '../src/events/store';
import { approveEvent, proposeEvent, setEventEmailSenderForTests } from '../src/events/service';
import { holdGoogleProvider } from './helpers/hold-google';
import { policy } from './helpers/eventPolicy';
import { templateLink } from './helpers/cardTemplate';
import { handler } from '../src/handler';

// Synthetic only: dev addresses, local DynamoDB, fake Google, counting email sender.
const GUEST = 'dev+dedicated-event-zoom@dtcdev.click';
const DEDICATED = /^https:\/\/zoom\.us\/j\/\d+$/;

let client: DynamoDBDocumentClient;
let google: ReturnType<typeof holdGoogleProvider>;
let templateId: string;
let checklist: ReturnType<typeof createTaskChecklistFixture>;
let emailsSent = 0;
let n = 0;

const deps = (): HoldGoogleDeps => ({ credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
const zoomPosts = () => google.zoomCalls.filter((c) => c.method === 'POST').length;
/** Organizer PATCHes that notify guests. */
const guestNotifications = () => google.calls.filter((call) =>
  call.method === 'PATCH' && call.url.searchParams.get('sendUpdates') === 'all'
  && decodeURIComponent(call.url.pathname).includes(HOLD_ORGANIZER)).length;
const organizer = (googleEventIds: Record<string, string>) =>
  google.events.get(HOLD_ORGANIZER)!.get(googleEventIds[HOLD_ORGANIZER])!;

async function invoke(method: string, path: string, body?: unknown) {
  const res = await handler({ httpMethod: method, path, body: body === undefined ? null : JSON.stringify(body), queryStringParameters: {} }, {});
  return { code: res.statusCode, data: JSON.parse(res.body), raw: res.body };
}
const cardTime = (cardId: string, at: string, body: Record<string, unknown> = {}) =>
  invoke('POST', `/api/cards/${cardId}/time`, { at, duration: 60, tz: 'Europe/Berlin', ...body });

/**
 * An approved Event-record hold downgraded to the legacy prod shape: the
 * shared room on the Event and the organizer invite, no zoomUrl on the Card,
 * no recorded meeting — as DataOps guest hold 469 reads live.
 */
async function legacyApprovedHold(date: string, clock: string) {
  n++;
  const card = await createCard(client, {
    ...templateLink({ id: templateId, version: 1 } as any),
    title: `Dedicated event Zoom ${n}`, anchorDate: date, people: ['Synthetic Guest'], guestEmails: [GUEST],
  });
  await proposeEvent(client, card.id, { date, time: clock, guestEmails: [GUEST], deps: deps(), actor: 'test-operator' });
  const approved = await approveEvent(client, card.id, { deps: deps(), actor: 'test-operator' });
  const record = (await getEventRecord(client, approved.event.id))!;
  const proposedLink = record.renderValues.zoomUrl;
  assert.match(proposedLink, DEDICATED);
  const before = {
    generation: record.generation, version: record.version,
    googleEventIds: { ...record.googleEventIds }, startIso: record.startIso, endIso: record.endIso,
  };
  const live = organizer(record.googleEventIds);
  live.attendees = (live.attendees || []).map((a: any) => ({
    ...a, responseStatus: String(a.email).toLowerCase() === GUEST ? 'accepted' : (a.responseStatus || 'needsAction'),
  }));
  live.location = HOLD_ZOOM_LOCATION;
  live.description = String(live.description).split(proposedLink).join(HOLD_ZOOM_LOCATION);
  await client.send(new UpdateCommand({
    TableName: TABLE_CALENDAR, Key: { PK: `CALHOLD#${record.id}`, SK: `CALHOLD#${record.id}` },
    UpdateExpression: 'SET renderValues.zoomUrl = :z', ExpressionAttributeValues: { ':z': HOLD_ZOOM_LOCATION },
  }));
  const fresh = (await getCardConsistent(client, card.id))!;
  const { zoomUrl: _dropped, ...timeWithoutZoom } = fresh.eventTime!;
  await updateCard(client, card.id, { expectedVersion: fresh.version, patch: { eventTime: timeWithoutZoom } });
  assert.equal((await getCardConsistent(client, card.id))!.eventTime?.zoomUrl, undefined, 'stored Card value is absent');
  await client.send(new DeleteCommand({
    TableName: TABLE_CALENDAR, Key: { PK: `ZOOMMTG#${record.id}`, SK: `ZOOMMTG#${record.id}` },
  }));
  return { cardId: card.id, holdId: record.id, before, proposedLink };
}

describe('approved same-slot dedicated Zoom migration (Hub intake 60b62eaa)', () => {
  before(async () => {
    checklist = createTaskChecklistFixture();
    configureTaskChecklistStore(checklist.store);
    client = await getClient(await startLocal());
    await createTables(client);
    await saveCalendarOverlaySettings(client, { connectionId: 'orin-calendar' }, 'test-operator');
    templateId = (await createTemplate(client, { name: 'Podcast', type: 'podcast', eventPolicy: policy('podcast'), taskDefinitions: [] })).id;
    setEventEmailSenderForTests(async () => { emailsSent++; return { messageId: `synthetic-${emailsSent}` }; });
  });
  beforeEach(() => {
    google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ ...deps() });
  });
  after(async () => {
    setEventEmailSenderForTests(null);
    setCalendarHoldGoogleDepsForTests({});
    configureTaskChecklistStore(null);
    checklist.cleanup();
    await stopLocal();
  });

  it('migrates an approved legacy hold in place at the same slot: approved state, RSVP, generation and Google IDs held', async () => {
    const { cardId, before } = await legacyApprovedHold('2026-12-15', '18:00');
    const posts = zoomPosts(); const notified = guestNotifications(); const sent = emailsSent;
    const writes = google.calls.length;

    const res = await cardTime(cardId, '2026-12-15 18:00', { dedicatedZoom: true });
    assert.equal(res.code, 200, res.raw);
    const link: string = res.data.event.renderValues.zoomUrl;
    assert.match(link, DEDICATED);
    assert.notEqual(link, HOLD_ZOOM_LOCATION);
    assert.equal(res.data.event.status, 'approved', 'approved state held');
    assert.equal(res.data.event.generation, before.generation, 'generation held');
    assert.equal(res.data.event.startIso, before.startIso, 'same slot');
    assert.equal(res.data.event.endIso, before.endIso, 'same slot');
    assert.deepEqual(res.data.event.googleEventIds, before.googleEventIds, 'same Google event identity, no duplicate records');
    assert.equal(res.data.event.version, before.version + 2, 'one metadata-only update committed (plan + reconcile)');
    assert.deepEqual(res.data.event.operations.at(-1)?.desired.emails, [], 'no new proposal message');
    assert.equal(res.data.event.operations.at(-1)?.transition, 'update', 'migration is metadata-only, not a reschedule');
    assert.equal(res.data.sync.state, 'synced');
    assert.deepEqual(res.data.sync.eventIds, before.googleEventIds);

    // The exact private organizer invite, the Card and the approved hold agree on the new meeting.
    const live = organizer(before.googleEventIds);
    assert.equal(live.location, link, 'organizer invite carries the dedicated meeting');
    assert.ok(String(live.description).includes(link), 'organizer description carries the dedicated link');
    assert.equal(
      (live.attendees || []).find((a: any) => String(a.email).toLowerCase() === GUEST)?.responseStatus,
      'accepted', 'old roster RSVP held',
    );
    assert.equal(res.data.card.eventTime.zoomUrl, link, 'Card carries the dedicated meeting');
    assert.equal(res.data.card.eventTime.status, 'approved');
    assert.equal(res.data.card.eventTime.startIso, before.startIso);
    const stored = (await getEventRecord(client, `hold_${cardId}`))!;
    assert.equal(stored.status, 'approved');
    assert.equal(stored.generation, before.generation);
    assert.equal(stored.renderValues.zoomUrl, link);

    // One meeting created, the shared room untouched, nobody re-notified.
    assert.equal(zoomPosts(), posts + 1, 'exactly one dedicated meeting created');
    assert.equal(google.zoomCalls.filter((c) => c.method === 'DELETE').length, 0, 'no meeting deleted');
    assert.ok(![...google.zoomMeetings.values()].some((m: any) => m.join_url === HOLD_ZOOM_LOCATION));
    assert.equal(guestNotifications(), notified, 'no guest notification sent');
    assert.equal(emailsSent, sent, 'no email sent');
    assert.ok(google.calls.length > writes, 'the organizer invite was patched in place');
  });

  it('a migrated hold is a no-op on rerun: same link, no new meeting, version unchanged', async () => {
    const { cardId } = await legacyApprovedHold('2026-12-16', '18:00');
    const first = await cardTime(cardId, '2026-12-16 18:00', { dedicatedZoom: true });
    assert.equal(first.code, 200, first.raw);
    const link: string = first.data.event.renderValues.zoomUrl;
    assert.match(link, DEDICATED);
    const version: number = first.data.event.version;
    const posts = zoomPosts(); const sent = emailsSent;

    const rerun = await cardTime(cardId, '2026-12-16 18:00', { dedicatedZoom: true });
    assert.equal(rerun.code, 200, rerun.raw);
    assert.equal(rerun.data.event.renderValues.zoomUrl, link, 'rerun keeps the dedicated link');
    assert.equal(rerun.data.event.version, version, 'already dedicated: nothing committed');
    assert.equal(rerun.data.event.status, 'approved');
    assert.equal(zoomPosts(), posts, 'rerun creates no new meeting');
    assert.equal(emailsSent, sent, 'rerun sends no email');
  });

  it('a normal same-slot reschedule keeps the shared room and changes nothing', async () => {
    const { cardId, before } = await legacyApprovedHold('2026-12-17', '18:00');
    const posts = zoomPosts(); const sent = emailsSent;

    const res = await cardTime(cardId, '2026-12-17 18:00');
    assert.equal(res.code, 200, res.raw);
    assert.equal(res.data.event.status, 'approved');
    assert.equal(res.data.event.generation, before.generation);
    assert.equal(res.data.event.version, before.version, 'same slot without the flag commits nothing');
    assert.equal(res.data.event.renderValues.zoomUrl, HOLD_ZOOM_LOCATION, 'shared room kept');
    assert.deepEqual(res.data.event.googleEventIds, before.googleEventIds);
    assert.equal(zoomPosts(), posts, 'no meeting created');
    assert.equal(emailsSent, sent, 'no email sent');
  });

  it('a changed-slot reschedule still resets approval with a fresh proposal', async () => {
    const { cardId, before } = await legacyApprovedHold('2026-12-18', '18:00');
    const sent = emailsSent;

    const res = await cardTime(cardId, '2026-12-19 18:00');
    assert.equal(res.code, 200, res.raw);
    assert.equal(res.data.event.status, 'proposed', 'a real move still resets approval');
    assert.equal(res.data.event.generation, before.generation + 1);
    assert.notDeepEqual(res.data.event.startIso, before.startIso);
    assert.equal(emailsSent, sent, 'policy notifications in this fixture send no email');
  });
});
