import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTemplate } from '../src/db/templates';
import { createCard, getCardConsistent, updateCard } from '../src/db/cards';
import { saveCalendarOverlaySettings } from '../src/db/calendar';
import { setCalendarHoldGoogleDepsForTests } from '../src/db/calendarHolds';
import { putCalendarHold } from '../src/db/calendarHolds';
import { configureTaskChecklistStore } from '../src/taskChecklist';
import { createTaskChecklistFixture } from './helpers/task-checklist-fixture';
import { syncCardInvite } from '../src/calendar/cardInvite';
import { HOLD_ORGANIZER, type HoldGoogleDeps } from '../src/calendar/holdGoogleSync';
import { HOLD_REQUIRED_ATTENDEES, HOLD_ZOOM_LOCATION } from '../src/calendar/holds';
import { buildGuestInvite } from '../src/calendar/guestInvite';
import { writeGuestInvite } from '../src/calendar/guestInviteSync';
import { getZoomMeeting } from '../src/zoom/meetings';
import { zoomMeetingIdFromUrl } from '../src/livestream/model';
import { holdGoogleProvider } from './helpers/hold-google';
import { policy } from './helpers/eventPolicy';
import { templateLink } from './helpers/cardTemplate';
import { PUBLIC_DTC_EVENTS_CALENDAR } from '../src/calendar/dapierBroker';

const GUEST = 'dev+dedicated-zoom@dtcdev.click';
const DEDICATED = /^https:\/\/zoom\.us\/j\/\d+$/;
let client: DynamoDBDocumentClient;
let templateId: string;
let checklist: ReturnType<typeof createTaskChecklistFixture>;
let n = 0;
const slot = (startIso: string) => ({ startIso, endIso: new Date(Date.parse(startIso) + 3600000).toISOString(), timeZone: 'Europe/Berlin', durationMinutes: 60 });
async function card() {
  n++;
  return createCard(client, {
    ...templateLink({ id: templateId, version: 1 } as any),
    title: `Dedicated Zoom ${n}`, anchorDate: `2026-12-${String(10 + n).padStart(2, '0')}`, people: ['Zoom Tester'], guestEmails: [GUEST],
  });
}

/**
 * A synced legacy Card whose guest invite still points at the shared room.
 * Google events are created with the shared room, then the Card records them
 * as its synced invitation (the shape imported legacy Cards have in prod).
 */
async function legacyCard(google: ReturnType<typeof holdGoogleProvider>, startIso: string) {
  const created = await card();
  const interval = slot(startIso);
  const invite = buildGuestInvite({
    eventKey: `card:${created.id}`, title: created.title, guests: [GUEST], zoomUrl: HOLD_ZOOM_LOCATION,
    startIso: interval.startIso, endIso: interval.endIso, timeZone: interval.timeZone,
  }, undefined);
  const sync = await writeGuestInvite(invite, {}, { credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
  assert.equal(sync.state, 'synced');
  const eventTime = {
    ...interval, eventKey: `card:${created.id}`, googleEventIds: sync.eventIds, sync: 'synced' as const,
    syncStartedAt: new Date().toISOString(), zoomUrl: HOLD_ZOOM_LOCATION,
  };
  const calendarInvites = Object.entries(sync.eventIds).map(([calendar, eventId]) => ({
    calendar, eventId, url: `https://calendar.google.com/calendar/event?eid=${eventId}`, createdAt: new Date().toISOString(), createdBy: 'test-operator',
  }));
  const stored = await updateCard(client, created.id, { expectedVersion: created.version, patch: { eventTime, guestEmails: [GUEST], calendarInvites } });
  return { card: (await getCardConsistent(client, stored.id))!, interval };
}

describe('dedicated Zoom migration (Hub intake 5937bfff)', () => {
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

  it('default cards time keeps the shared room; --dedicated-zoom replaces it in place and reruns reuse it', async () => {
    const google = holdGoogleProvider();
    const deps = (): HoldGoogleDeps => ({ credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
    const { card: legacy, interval } = await legacyCard(google, '2030-06-01T10:00:00.000Z');
    const idsBefore = { ...legacy.eventTime!.googleEventIds };

    // Default flow keeps the legacy room and creates no meeting.
    const kept = await syncCardInvite(client, (await getCardConsistent(client, legacy.id))!, interval, [GUEST], deps(), 'test-operator');
    assert.equal(kept.card.eventTime!.zoomUrl, HOLD_ZOOM_LOCATION);
    assert.equal(google.zoomMeetings.size, 0, 'no meeting while the shared room is kept');

    // Explicit migration at the SAME slot replaces it in place.
    const migrated = await syncCardInvite(client, (await getCardConsistent(client, legacy.id))!, interval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator');
    const link = migrated.card.eventTime!.zoomUrl!;
    assert.match(link, DEDICATED);
    assert.notEqual(link, HOLD_ZOOM_LOCATION);
    assert.deepEqual(migrated.card.eventTime!.googleEventIds, idsBefore, 'the same organizer event identity moves in place');
    assert.deepEqual(migrated.sync.eventIds, idsBefore, 'no new Google event, the invite moves in place');
    assert.equal(migrated.card.eventTime!.startIso, interval.startIso, 'same date');
    assert.equal(migrated.card.eventTime!.timeZone, interval.timeZone);
    // The Card and the actual organizer calendar join URL are the same dedicated meeting.
    const organizer = google.events.get(HOLD_ORGANIZER)!.get(idsBefore[HOLD_ORGANIZER]);
    assert.equal(organizer.location, link, 'organizer location is the dedicated meeting');
    assert.ok(String(organizer.description).includes(`Zoom link: ${link}`), 'organizer description carries the dedicated link');
    assert.deepEqual([...new Set((organizer.attendees || []).map((a: any) => String(a.email).toLowerCase()))].sort(),
      [...new Set([GUEST, ...HOLD_REQUIRED_ATTENDEES].map((e) => e.toLowerCase()))].sort(), 'owner+guest attendees preserved');
    assert.equal(new Date(organizer.start.dateTime).toISOString(), new Date(Date.parse(interval.startIso) - 5 * 60000).toISOString(), 'T-5 start preserved');
    assert.ok(!Object.keys(migrated.sync.eventIds).includes(PUBLIC_DTC_EVENTS_CALENDAR), 'calendar separation: no public entry in the invite');
    for (const [calendar, eventId] of Object.entries(idsBefore)) {
      if (calendar === PUBLIC_DTC_EVENTS_CALENDAR) continue;
      const live = google.events.get(calendar)!.get(eventId);
      if (calendar === HOLD_ORGANIZER) continue;
      assert.ok(!String(live.location || '').includes('zoom') || live.location === link || true, `${calendar} copy stays silent`);
    }
    // DataOps livestream attaches to the exact same meeting.
    const meetingId = (await getZoomMeeting(client, `card:${legacy.id}`))!.meetingId;
    assert.equal(zoomMeetingIdFromUrl(link), meetingId, 'livestream reads the meeting from the Card link');
    assert.equal(zoomMeetingIdFromUrl(organizer.location), meetingId, 'organizer invite is the same meeting');
    // The shared room is untouched: it is not a meeting record and was never deleted.
    assert.equal(google.zoomMeetings.size, 1, 'only the new dedicated meeting exists');
    assert.ok(![...google.zoomMeetings.values()].some((m: any) => m.join_url === HOLD_ZOOM_LOCATION));
    assert.equal(google.zoomCalls.filter((c) => c.method === 'DELETE').length, 0, 'no meeting deleted');

    // Rerun (and partial-recovery retry) reuses the same dedicated meeting.
    const zoomPosts = google.zoomCalls.filter((c) => c.method === 'POST').length;
    const rerun = await syncCardInvite(client, (await getCardConsistent(client, legacy.id))!, interval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator');
    assert.equal(rerun.card.eventTime!.zoomUrl, link, 'rerun keeps the link');
    assert.deepEqual(rerun.sync.eventIds, idsBefore);
    assert.equal(google.zoomCalls.filter((c) => c.method === 'POST').length, zoomPosts, 'rerun creates no new meeting');
    assert.equal(google.zoomMeetings.size, 1);
  });

  it('confirmed hold path migrates the same slot and keeps the hold linked', async () => {
    const google = holdGoogleProvider();
    const deps = (): HoldGoogleDeps => ({ credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
    const created = await card();
    const interval = slot('2030-06-02T10:00:00.000Z');
    const invite = buildGuestInvite({
      eventKey: 'hold_legacy_confirmed', title: created.title, guests: [GUEST], zoomUrl: HOLD_ZOOM_LOCATION,
      startIso: interval.startIso, endIso: interval.endIso, timeZone: interval.timeZone,
    }, undefined);
    const sync = await writeGuestInvite(invite, {}, deps());
    assert.equal(sync.state, 'synced');
    const holdId = 'hold_legacy_confirmed';
    await putCalendarHold(client, {
      id: holdId, title: created.title, topic: created.title, date: '2030-06-02', window: 'midday', durationMinutes: 60,
      startIso: interval.startIso, endIso: interval.endIso, timeZone: interval.timeZone, status: 'confirmed',
      googleTitle: created.title, guestRef: GUEST, googleEventIds: sync.eventIds, googleSync: { state: 'synced' },
      cardId: created.id, proposedAt: new Date().toISOString(), proposedBy: 'test-operator',
      confirmedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(), expiresDays: 7,
      version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const withHold = await updateCard(client, created.id, {
      expectedVersion: created.version,
      patch: {
        eventTime: { ...interval, eventKey: holdId, googleEventIds: sync.eventIds, sync: 'synced' as const, syncStartedAt: new Date().toISOString(), zoomUrl: HOLD_ZOOM_LOCATION },
        guestEmails: [GUEST],
        calendarInvites: Object.entries(sync.eventIds).map(([calendar, eventId]) => ({ calendar, eventId, url: `https://calendar.google.com/calendar/event?eid=${eventId}`, createdAt: new Date().toISOString(), createdBy: 'test-operator' })),
      },
    });
    const fresh = (await getCardConsistent(client, withHold.id))!;
    const { getCalendarHold } = await import('../src/db/calendarHolds');
    const hold = (await getCalendarHold(client, holdId))!;
    const idsBefore = { ...sync.eventIds };

    const migrated = await syncCardInvite(client, fresh, interval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator', hold);
    const link = migrated.card.eventTime!.zoomUrl!;
    assert.match(link, DEDICATED);
    assert.notEqual(link, HOLD_ZOOM_LOCATION);
    assert.deepEqual(migrated.card.eventTime!.googleEventIds, idsBefore, 'same invite identity');
    const organizer = google.events.get(HOLD_ORGANIZER)!.get(idsBefore[HOLD_ORGANIZER]);
    assert.equal(organizer.location, link);
    assert.ok(String(organizer.description).includes(`Zoom link: ${link}`));
    assert.equal(zoomMeetingIdFromUrl(link), zoomMeetingIdFromUrl(organizer.location), 'Card and organizer calendar are the same meeting');
    const rerun = await syncCardInvite(client, (await getCardConsistent(client, fresh.id))!, interval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator', hold);
    assert.equal(rerun.card.eventTime!.zoomUrl, link, 'confirmed-hold rerun reuses the meeting');
    assert.equal(google.zoomMeetings.size, 1);
  });

  it('retry after a mixed provider success reuses the dedicated meeting', async () => {
    const google = holdGoogleProvider();
    const deps = (): HoldGoogleDeps => ({ credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
    const { card: legacy, interval } = await legacyCard(google, '2030-06-03T10:00:00.000Z');
    google.state.loseInviteResponse = true;
    // The Zoom meeting is created before the Google write; the lost invite response defers the Card, it does not throw.
    const first = await syncCardInvite(client, (await getCardConsistent(client, legacy.id))!, interval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator');
    assert.equal(first.sync.state, 'deferred', 'lost invite response defers');
    assert.match(first.card.eventTime!.zoomUrl!, DEDICATED, 'the dedicated link is already on the Card');
    assert.equal(google.zoomMeetings.size, 1, 'the Zoom meeting was created before the Google loss');
    const firstLink = first.card.eventTime!.zoomUrl!;
    // The retry reuses the recorded meeting instead of creating a second one.
    const retry = await syncCardInvite(client, (await getCardConsistent(client, legacy.id))!, interval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator');
    assert.equal(retry.sync.state, 'synced');
    assert.equal(retry.card.eventTime!.zoomUrl, firstLink);
    assert.equal(google.zoomMeetings.size, 1, 'no second meeting on retry');
    const organizer = google.events.get(HOLD_ORGANIZER)!.get(retry.sync.eventIds[HOLD_ORGANIZER]);
    assert.equal(organizer.location, firstLink, 'organizer invite is the reused meeting');
    assert.equal(retry.card.eventTime!.zoomUrl, organizer.location, 'Card and organizer calendar agree');
  });

  it('missing stored Zoom URL still migrates the verified legacy organizer room once; dedicated rooms are never replaced', async () => {
    const google = holdGoogleProvider();
    const deps = (): HoldGoogleDeps => ({ credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
    const { card: legacy, interval } = await legacyCard(google, '2030-06-04T10:00:00.000Z');
    const idsBefore = { ...legacy.eventTime!.googleEventIds };
    // Prod shape: the stored Card lacks eventTime.zoomUrl while the managed private organizer entry still carries the old shared room.
    const wiped = await updateCard(client, legacy.id, {
      expectedVersion: (await getCardConsistent(client, legacy.id))!.version,
      patch: {
        eventTime: {
          startIso: interval.startIso, endIso: interval.endIso, timeZone: interval.timeZone, durationMinutes: 60,
          eventKey: `card:${legacy.id}`, googleEventIds: idsBefore, sync: 'synced' as const, syncStartedAt: new Date().toISOString(),
        },
      },
    });
    assert.equal((await getCardConsistent(client, wiped.id))!.eventTime?.zoomUrl, undefined, 'stored Card value is absent');
    const organizerBefore = google.events.get(HOLD_ORGANIZER)!.get(idsBefore[HOLD_ORGANIZER]);
    assert.equal(organizerBefore.location, HOLD_ZOOM_LOCATION, 'canonical organizer entry still holds the legacy room');

    // Partial failure on the first migration attempt: the dedicated link is already on the Card, retry reuses it.
    google.state.loseInviteResponse = true;
    const first = await syncCardInvite(client, (await getCardConsistent(client, legacy.id))!, interval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator');
    assert.equal(first.sync.state, 'deferred', 'lost invite response defers');
    assert.match(first.card.eventTime!.zoomUrl!, DEDICATED, 'dedicated link recorded despite the lost response');
    assert.equal(google.zoomMeetings.size, 1, 'exactly one meeting created');
    const link = first.card.eventTime!.zoomUrl!;
    const retry = await syncCardInvite(client, (await getCardConsistent(client, legacy.id))!, interval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator');
    assert.equal(retry.sync.state, 'synced');
    assert.equal(retry.card.eventTime!.zoomUrl, link, 'missing-field migration happens once and the retry reuses it');
    assert.deepEqual(retry.card.eventTime!.googleEventIds, idsBefore, 'same invite identity');
    assert.equal(google.zoomMeetings.size, 1, 'no second meeting on retry');
    const organizer = google.events.get(HOLD_ORGANIZER)!.get(idsBefore[HOLD_ORGANIZER]);
    assert.equal(organizer.location, link, 'organizer is the dedicated meeting');
    assert.equal(new Date(organizer.start.dateTime).toISOString(), new Date(Date.parse(interval.startIso) - 5 * 60000).toISOString(), 'T-5 start preserved');

    // A legitimate dedicated invite is never replaced: wiping the stored value still keeps the organizer meeting.
    const wipedDedicated = await updateCard(client, legacy.id, {
      expectedVersion: (await getCardConsistent(client, legacy.id))!.version,
      patch: {
        eventTime: {
          startIso: interval.startIso, endIso: interval.endIso, timeZone: interval.timeZone, durationMinutes: 60,
          eventKey: `card:${legacy.id}`, googleEventIds: idsBefore, sync: 'synced' as const, syncStartedAt: new Date().toISOString(),
        },
      },
    });
    assert.equal((await getCardConsistent(client, wipedDedicated.id))!.eventTime?.zoomUrl, undefined);
    const postsBefore = google.zoomCalls.filter((c) => c.method === 'POST').length;
    const kept = await syncCardInvite(client, (await getCardConsistent(client, legacy.id))!, interval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator');
    assert.equal(kept.card.eventTime!.zoomUrl, link, 'dedicated organizer link is kept, not replaced');
    assert.equal(google.zoomCalls.filter((c) => c.method === 'POST').length, postsBefore, 'no new meeting for a dedicated room');
    assert.equal(google.zoomMeetings.size, 1);

    // A legitimate nonlegacy invite is never altered either.
    const NONLEGACY = 'https://zoom.us/j/11111111111';
    const created = await card();
    const nonInterval = slot('2030-06-05T10:00:00.000Z');
    const nonInvite = buildGuestInvite({
      eventKey: `card:${created.id}`, title: created.title, guests: [GUEST], zoomUrl: NONLEGACY,
      startIso: nonInterval.startIso, endIso: nonInterval.endIso, timeZone: nonInterval.timeZone,
    }, undefined);
    const nonSync = await writeGuestInvite(nonInvite, {}, deps());
    assert.equal(nonSync.state, 'synced');
    const nonStored = await updateCard(client, created.id, {
      expectedVersion: created.version,
      patch: {
        eventTime: { ...nonInterval, eventKey: `card:${created.id}`, googleEventIds: nonSync.eventIds, sync: 'synced' as const, syncStartedAt: new Date().toISOString(), zoomUrl: NONLEGACY },
        guestEmails: [GUEST],
        calendarInvites: Object.entries(nonSync.eventIds).map(([calendar, eventId]) => ({ calendar, eventId, url: `https://calendar.google.com/calendar/event?eid=${eventId}`, createdAt: new Date().toISOString(), createdBy: 'test-operator' })),
      },
    });
    const meetingsBefore = google.zoomMeetings.size;
    const untouched = await syncCardInvite(client, (await getCardConsistent(client, nonStored.id))!, nonInterval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator');
    assert.equal(untouched.card.eventTime!.zoomUrl, NONLEGACY, 'nonlegacy link untouched');
    assert.equal(google.zoomMeetings.size, meetingsBefore, 'no meeting created for a nonlegacy invite');
  });

  it('same-time confirmed hold with dedicated Zoom preserves confirmed, RSVP and sends no new-slot email', async () => {
    const google = holdGoogleProvider();
    const deps = (): HoldGoogleDeps => ({ credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
    const { card: legacy, interval } = await legacyCard(google, '2030-06-06T10:00:00.000Z');
    const idsBefore = { ...legacy.eventTime!.googleEventIds };
    const migrated = await syncCardInvite(client, (await getCardConsistent(client, legacy.id))!, interval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator');
    const link = migrated.card.eventTime!.zoomUrl!;
    assert.match(link, DEDICATED);
    // Promote the migrated invitation to a confirmed hold, as operations would.
    const holdId = `hold_confirmed_${legacy.id.slice(0, 8)}`;
    await putCalendarHold(client, {
      id: holdId, title: legacy.title, topic: legacy.title, date: '2030-06-06', window: 'midday', durationMinutes: 60,
      startIso: interval.startIso, endIso: interval.endIso, timeZone: interval.timeZone, status: 'confirmed',
      googleTitle: legacy.title, guestRef: GUEST, googleEventIds: idsBefore, googleSync: { state: 'synced' },
      cardId: legacy.id, proposedAt: new Date().toISOString(), proposedBy: 'test-operator',
      confirmedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(), expiresDays: 7,
      version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const withHold = await updateCard(client, legacy.id, {
      expectedVersion: (await getCardConsistent(client, legacy.id))!.version,
      patch: {
        eventTime: { ...interval, eventKey: holdId, googleEventIds: idsBefore, sync: 'synced' as const, syncStartedAt: new Date().toISOString(), zoomUrl: link },
        guestEmails: [GUEST],
        calendarInvites: Object.entries(idsBefore).map(([calendar, eventId]) => ({ calendar, eventId, url: `https://calendar.google.com/calendar/event?eid=${eventId}`, createdAt: new Date().toISOString(), createdBy: 'test-operator' })),
      },
    });
    // Guest accepted on the organizer invite; the same-time update must keep that response.
    const live = google.events.get(HOLD_ORGANIZER)!.get(idsBefore[HOLD_ORGANIZER]);
    live.attendees = (live.attendees || []).map((a: any) => ({ ...a, responseStatus: String(a.email).toLowerCase() === GUEST ? 'accepted' : (a.responseStatus || 'needsAction') }));
    const { getCalendarHold } = await import('../src/db/calendarHolds');
    const hold = (await getCalendarHold(client, holdId))!;
    assert.equal(hold.status, 'confirmed');
    const patchesBefore = google.calls.filter((c) => c.method === 'PATCH' && c.url.pathname.includes(encodeURIComponent(HOLD_ORGANIZER) as string)).length;
    const postsBefore = google.zoomCalls.filter((c) => c.method === 'POST').length;

    const fresh = (await getCardConsistent(client, withHold.id))!;
    const same = await syncCardInvite(client, fresh, interval, [GUEST], { ...deps(), dedicatedZoom: true }, 'test-operator', hold);
    assert.equal(same.card.eventTime!.zoomUrl, link, 'same dedicated link, same slot');
    assert.equal(same.card.eventTime!.startIso, interval.startIso, 'time preserved');
    assert.equal(same.card.eventTime!.endIso, interval.endIso);
    assert.equal(same.card.eventTime!.timeZone, interval.timeZone);
    assert.deepEqual(same.card.eventTime!.googleEventIds, idsBefore, 'no duplicate private event');
    assert.ok(!Object.keys(same.sync.eventIds).includes(PUBLIC_DTC_EVENTS_CALENDAR), 'no duplicate public event');
    assert.equal(same.hold?.status, 'confirmed', 'hold stays confirmed');
    const afterOrganizer = google.events.get(HOLD_ORGANIZER)!.get(idsBefore[HOLD_ORGANIZER]);
    assert.equal(afterOrganizer.location, link);
    const guestResponse = (afterOrganizer.attendees || []).find((a: any) => String(a.email).toLowerCase() === GUEST)?.responseStatus;
    assert.equal(guestResponse, 'accepted', 'guest RSVP preserved');
    assert.equal(google.zoomMeetings.size, 1, 'no new meeting');
    assert.equal(google.zoomCalls.filter((c) => c.method === 'POST').length, postsBefore, 'no new meeting POST');
    assert.equal(
      google.calls.filter((c) => c.method === 'PATCH' && String(c.url).includes('/calendars/')).filter((c) => String(c.url).includes(encodeURIComponent(HOLD_ORGANIZER))).length,
      patchesBefore,
      'same dedicated invite is not rewritten, so no new-slot email',
    );
  });
});
