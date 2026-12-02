import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTemplate } from '../src/db/templates';
import { createCard, getCardConsistent } from '../src/db/cards';
import { saveCalendarOverlaySettings } from '../src/db/calendar';
import { setCalendarHoldGoogleDepsForTests } from '../src/db/calendarHolds';
import { configureTaskChecklistStore } from '../src/taskChecklist';
import { createTaskChecklistFixture } from './helpers/task-checklist-fixture';
import { syncCardInvite } from '../src/calendar/cardInvite';
import { HOLD_ORGANIZER, type HoldGoogleDeps } from '../src/calendar/holdGoogleSync';
import { HOLD_ZOOM_LOCATION } from '../src/calendar/holds';
import { getZoomMeeting, releaseEventZoom, resolveEventZoom } from '../src/zoom/meetings';
import { approveEvent, proposeEvent, rescheduleEvent, releaseEvent } from '../src/events/service';
import { holdGoogleProvider } from './helpers/hold-google';
import { policy } from './helpers/eventPolicy';
import { templateLink } from './helpers/cardTemplate';

const GUEST = 'dev+zoom-test@dtcdev.click';
const ZOOM_LINK = /^https:\/\/zoom\.us\/j\/\d+$/;
let client: DynamoDBDocumentClient;
let google: ReturnType<typeof holdGoogleProvider>;
let templateId: string;
let checklist: ReturnType<typeof createTaskChecklistFixture>;
let n = 0;
const deps = (): HoldGoogleDeps => ({ credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
const slot = (startIso: string) => ({ startIso, endIso: new Date(Date.parse(startIso) + 3600000).toISOString(), timeZone: 'Europe/Berlin', durationMinutes: 60 });
async function card() {
  n++;
  return createCard(client, {
    ...templateLink({ id: templateId, version: 1 } as any),
    title: `Zoom test ${n}`, anchorDate: `2026-12-${String(10 + n).padStart(2, '0')}`, people: ['Zoom Tester'], guestEmails: [GUEST],
  });
}

describe('one Zoom meeting per event (Hub intake 7c2bebd5)', () => {
  before(async () => {
    installOwnerAvailabilityFixture();
    checklist = createTaskChecklistFixture();
    configureTaskChecklistStore(checklist.store);
    client = await getClient(await startLocal());
    await createTables(client);
    await saveCalendarOverlaySettings(client, { connectionId: 'orin-calendar' }, 'test-operator');
    const eventPolicy = policy('webinar');
    for (const notification of Object.values(eventPolicy.notifications)) notification.emails = [];
    templateId = (await createTemplate(client, { name: 'Webinar', type: 'webinar', eventPolicy, taskDefinitions: [] })).id;
  });
  after(async () => {
    setCalendarHoldGoogleDepsForTests({});
    configureTaskChecklistStore(null);
    checklist.cleanup();
    await stopLocal();
  });

  it('resolveEventZoom: unchanged slot reuses the meeting; a moved slot makes a new one and deletes the old', async () => {
    google = holdGoogleProvider();
    const input = { eventKey: 'unit-1', topic: 'Unit', startIso: '2030-01-01T10:00:00.000Z', durationMinutes: 60 };
    const first = await resolveEventZoom(client, input, deps());
    assert.match(first.url, ZOOM_LINK);
    assert.deepEqual(await resolveEventZoom(client, input, deps()), first, 'same slot, same meeting');
    assert.equal(google.zoomMeetings.size, 1);
    const moved = await resolveEventZoom(client, { ...input, startIso: '2030-01-02T10:00:00.000Z' }, deps());
    assert.notEqual(moved.url, first.url, 'a time change changes the link');
    assert.deepEqual([...google.zoomMeetings.keys()], [moved.meetingId], 'the superseded meeting is deleted');
    assert.equal(google.zoomCalls.find(c => c.method === 'POST')!.body.start_time, '2030-01-01T10:00:00Z');
    assert.equal((await getZoomMeeting(client, 'unit-1'))!.joinUrl, moved.url);
    await releaseEventZoom(client, 'unit-1', deps());
    assert.equal(google.zoomMeetings.size, 0);
    assert.equal(await getZoomMeeting(client, 'unit-1'), null);
  });

  it('an event already invited on the old shared room keeps it: no meeting is created, nothing migrates', async () => {
    google = holdGoogleProvider();
    const kept = await resolveEventZoom(client, { eventKey: 'legacy-1', topic: 'Legacy', startIso: '2030-01-01T10:00:00.000Z', durationMinutes: 60, existingUrl: HOLD_ZOOM_LOCATION }, deps());
    assert.equal(kept.url, HOLD_ZOOM_LOCATION);
    assert.equal(google.zoomCalls.length, 0);
  });

  it('a Zoom outage defers the invite instead of falling back to the shared room', async () => {
    google = holdGoogleProvider();
    const failing: HoldGoogleDeps = { ...deps(), fetchImpl: (async (input: any, init: any) =>
      String(input).includes('api.zoom.us') ? new Response('{}', { status: 500 }) : google.fetchImpl(input, init)) as typeof fetch };
    const result = await syncCardInvite(client, await card(), slot('2030-03-04T10:00:00.000Z'), [GUEST], failing, 'test-operator');
    assert.equal(result.sync.state, 'deferred');
    assert.match((result.sync as { reason: string }).reason, /Zoom API refused/);
    assert.equal(google.events.size === 0 || [...google.events.values()].every(store => store.size === 0), true, 'no invite written');
  });

  it('cards time: each Card gets its own meeting; the link is on the Card and both invites; a move changes the link and moves the invite', async () => {
    google = holdGoogleProvider();
    const a = await syncCardInvite(client, await card(), slot('2030-03-05T10:00:00.000Z'), [GUEST], deps(), 'test-operator');
    const b = await syncCardInvite(client, await card(), slot('2030-03-05T10:00:00.000Z'), [GUEST], deps(), 'test-operator');
    const linkA = a.card.eventTime!.zoomUrl!;
    assert.match(linkA, ZOOM_LINK);
    assert.notEqual(linkA, b.card.eventTime!.zoomUrl, 'two Cards never share a meeting');
    assert.notEqual(linkA, HOLD_ZOOM_LOCATION);
    for (const [calendar, eventId] of Object.entries(a.sync.eventIds)) {
      const live = google.events.get(calendar)!.get(eventId);
      assert.equal(live.location, linkA, `${calendar} location`);
      assert.match(live.description, new RegExp(`Zoom link: ${linkA}`));
    }
    const idsBefore = { ...a.sync.eventIds };
    const moved = await syncCardInvite(client, (await getCardConsistent(client, a.card.id))!, slot('2030-03-06T11:00:00.000Z'), [GUEST], deps(), 'test-operator');
    const linkMoved = moved.card.eventTime!.zoomUrl!;
    assert.match(linkMoved, ZOOM_LINK);
    assert.notEqual(linkMoved, linkA, 'moving the time changes the link');
    assert.deepEqual(moved.sync.eventIds, idsBefore, 'the same invite moves in place');
    const organizer = google.events.get(HOLD_ORGANIZER)!.get(idsBefore[HOLD_ORGANIZER]);
    assert.equal(organizer.location, linkMoved);
    assert.equal(new Date(organizer.start.dateTime).toISOString(), '2030-03-06T10:55:00.000Z');
    assert.ok(![...google.zoomMeetings.values()].some(m => m.join_url === linkA), 'the old meeting is deleted');
    const same = await syncCardInvite(client, (await getCardConsistent(client, a.card.id))!, slot('2030-03-06T11:00:00.000Z'), [GUEST], deps(), 'test-operator');
    assert.equal(same.card.eventTime!.zoomUrl, linkMoved, 'a rerun at the same time keeps the link');
  });

  it('event lifecycle (template zoom integration): propose makes the meeting, approve keeps it, reschedule changes it, release deletes it', async () => {
    google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ ...deps() });
    const c = await card();
    const proposed = await proposeEvent(client, c.id, { date: '2030-04-01', time: '18:00', guestEmails: [GUEST], deps: deps(), actor: 'test-operator' });
    const link1 = proposed.event.renderValues.zoomUrl;
    assert.match(link1, ZOOM_LINK);
    assert.equal((await getCardConsistent(client, c.id))!.eventTime!.zoomUrl, link1, 'the link is on the Card');
    const approved = await approveEvent(client, c.id, { deps: deps(), actor: 'test-operator' });
    assert.equal(approved.event.renderValues.zoomUrl, link1, 'approve keeps the meeting');
    const moved = await rescheduleEvent(client, c.id, { date: '2030-04-02', time: '18:00', guestEmails: [GUEST], deps: deps(), actor: 'test-operator' });
    const link2 = moved.event.renderValues.zoomUrl;
    assert.notEqual(link2, link1, 'reschedule changes the link');
    assert.equal(google.events.get(HOLD_ORGANIZER)!.get(moved.event.googleEventIds[HOLD_ORGANIZER]).location, link2);
    assert.deepEqual([...google.zoomMeetings.values()].map(m => m.join_url), [link2], 'only the current meeting is live');
    await releaseEvent(client, c.id, { deps: deps(), actor: 'test-operator' });
    assert.equal(google.zoomMeetings.size, 0, 'release deletes the meeting');
  });
});
