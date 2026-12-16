import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
installOwnerAvailabilityFixture();
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DEFAULT_HOLD_GOOGLE_CALENDARS, PUBLIC_DTC_EVENTS_CALENDAR } from '../src/calendar/dapierBroker';
import { HOLD_ORGANIZER } from '../src/calendar/holdGoogleSync';
import { setOwnerCalendarProviderClientsForTests } from '../src/calendar/ownerCalendarOverlay';
import { getClient } from '../src/db/client';
import { createCard, getCardConsistent } from '../src/db/cards';
import { createTemplate } from '../src/db/templates';
import { setCalendarHoldGoogleDepsForTests } from '../src/routes/calendarHolds';
import { type EventPolicy } from '../src/events/policy';
import { getEventRecord } from '../src/events/store';
import { configureTaskChecklistStore } from '../src/taskChecklist';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { templateLink } from './helpers/cardTemplate';
import { LUMA_SUBTITLE, holdGoogleProvider } from './helpers/hold-google';
import { withOwnerAvailability } from './helpers/owner-availability';
import { OWNER_PERSONAL_CALENDAR } from '../src/identity/operatingIdentities';
import { createTaskChecklistFixture } from './helpers/task-checklist-fixture';
import { handler } from '../src/handler';

/**
 * A podcast Card with a Luma link and a private guest invitation but no hold
 * (its invitation is the Card's own, or the event lifecycle's) gets its public
 * DTC events entry from `cards time` without losing or re-inviting its guests.
 */

const LUMA = 'https://luma.com/podcast-without-hold';
const STREAM = 'https://www.youtube.com/datatalksclub';
const PUBLIC_DESCRIPTION = `${LUMA_SUBTITLE}\nStream: ${STREAM}\nLuma: ${LUMA}`;
const [ALEXEY_PERSONAL] = DEFAULT_HOLD_GOOGLE_CALENDARS;
const GUEST = 'guest@example.invalid';
const SECOND_GUEST = 'second-guest@example.invalid';
const ZOOM = 'https://zoom.us/j/975318642';
/**
 * The fixture day and its neighbours, kept ahead of today: the owner calendar
 * guard reads today and later only, so a fixed date would let a past booking
 * through without the conflict or the refusal these scenarios expect.
 */
const baseDay = new Date();
baseDay.setUTCDate(baseDay.getUTCDate() + 10);
const DAY = (offset = 0) => { const date = new Date(baseDay); date.setUTCDate(date.getUTCDate() + offset); return date.toISOString().slice(0, 10); };

const POLICY: EventPolicy = {
  timeZone: 'Europe/Berlin', durationMinutes: 60, windows: { evening: '17:00' }, expiresDays: 7,
  titles: { proposed: '[Proposed] {title}', approved: '{title}' },
  description: '{topic}\n\nGuest form: {documentUrl}', inviteText: 'Zoom: {zoomUrl}',
  guests: { proposal: true, approved: true, requiredEmails: [ALEXEY_PERSONAL], leadMinutes: 5 },
  zoom: { enabled: true, url: ZOOM },
  calendarAcceptance: { enabled: true, quorum: 'any' },
  notifications: {
    propose: { calendar: 'all', emails: [] }, approve: { calendar: 'all', emails: [] },
    reschedule: { calendar: 'all', emails: [] }, release: { calendar: 'all', emails: [] },
  },
};

async function invoke(method: string, path: string, body?: unknown, queryStringParameters = {}) {
  const res = await handler({ httpMethod: method, path, body: body === undefined ? null : JSON.stringify(body), queryStringParameters }, {});
  return { code: res.statusCode, data: JSON.parse(res.body), raw: res.body };
}

describe('cards time on a podcast Card with a Luma link and a guest invitation but no hold', () => {
  let db: DynamoDBDocumentClient;
  let checklistFixture: ReturnType<typeof createTaskChecklistFixture>;
  before(async () => {
    checklistFixture = createTaskChecklistFixture();
    configureTaskChecklistStore(checklistFixture.store);
    db = await getClient(await startLocal());
    await createTables(db);
  });
  after(async () => {
    setCalendarHoldGoogleDepsForTests({});
    configureTaskChecklistStore(null);
    installOwnerAvailabilityFixture();
    checklistFixture.cleanup();
    await stopLocal();
  });

  type Provider = ReturnType<typeof holdGoogleProvider>;
  function google() {
    const provider = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ fetchImpl: provider.fetchImpl, credential: 'test', connectionId: 'orin' });
    return provider;
  }
  async function podcastCard(label: string, eventPolicy?: EventPolicy) {
    const template = await createTemplate(db, { name: label, type: 'podcast', ...(eventPolicy ? { eventPolicy } : {}), taskDefinitions: [] });
    return (await createCard(db, {
      ...templateLink(template as any), title: label, anchorDate: DAY(-1), people: ['Guest Name'],
      guestEmails: [GUEST], cardLinks: [{ name: 'Luma', url: LUMA }],
    }))!;
  }
  const time = (cardId: string, at: string, body: Record<string, unknown> = {}) =>
    invoke('POST', `/api/cards/${cardId}/time`, { at, duration: 60, tz: 'Europe/Berlin', ...body });
  const publicEvents = (provider: Provider) => [...(provider.events.get(PUBLIC_DTC_EVENTS_CALENDAR)?.values() || [])];
  const publicRows = (card: { calendarInvites?: Array<{ calendar: string; eventId: string }> }) =>
    (card.calendarInvites || []).filter((invite) => invite.calendar === PUBLIC_DTC_EVENTS_CALENDAR);
  const attendees = (event: { attendees?: Array<{ email: string }> }) => (event.attendees || []).map((a) => a.email.toLowerCase()).sort();
  /** Organizer PATCHes that notify guests. */
  const guestNotifications = (provider: Provider) => provider.calls.filter((call) =>
    call.method === 'PATCH' && call.url.searchParams.get('sendUpdates') === 'all'
    && decodeURIComponent(call.url.pathname).includes(HOLD_ORGANIZER)).length;
  function assertSopEntry(entry: any, title: string, startIso: string, endIso: string) {
    assert.equal(entry.summary, title);
    assert.equal(entry.start.dateTime, startIso, 'the real event time, not the invitation join lead');
    assert.equal(entry.end.dateTime, endIso);
    assert.equal(entry.location, STREAM);
    assert.equal(entry.description, PUBLIC_DESCRIPTION);
    assert.deepEqual(entry.attendees || [], [], 'no guests on the public entry');
    assert.ok(!('conferenceData' in entry) && !JSON.stringify(entry).includes('zoom.us'), 'no Zoom on the public entry');
  }

  it('a Card-owned invitation keeps its guests on every rerun, with or without --guests, beside exactly one public entry', async () => {
    const provider = google();
    const card = await podcastCard('No hold');

    const first = await time(card.id, `${DAY(0)} 12:30`, { guestEmails: [GUEST] });
    assert.equal(first.code, 200, first.raw);
    assert.equal(first.data.invite.outcome, 'sent');
    const organizerId = first.data.card.eventTime.googleEventIds[HOLD_ORGANIZER];
    assert.ok(attendees(provider.events.get(HOLD_ORGANIZER)!.get(organizerId)).includes(GUEST));
    assert.equal(publicEvents(provider).length, 1);
    assertSopEntry(publicEvents(provider)[0], 'No hold', `${DAY(0)}T11:30:00.000Z`, `${DAY(0)}T12:30:00.000Z`);

    // Without --guests the rerun keeps the invitation's guest; it never writes the invitation empty.
    const rerun = await time(card.id, `${DAY(0)} 12:30`);
    assert.equal(rerun.code, 200, rerun.raw);
    assert.deepEqual(rerun.data.card.guestEmails, [GUEST]);
    assert.equal(rerun.data.card.eventTime.googleEventIds[HOLD_ORGANIZER], organizerId);
    assert.ok(attendees(provider.events.get(HOLD_ORGANIZER)!.get(organizerId)).includes(GUEST), 'the guest is still invited');
    assert.equal(publicEvents(provider).length, 1, 'still exactly one public entry');
    assert.equal(publicRows(rerun.data.card).length, 1);
    assert.equal(publicRows(rerun.data.card)[0].eventId, publicEvents(provider)[0].id);

    const again = await time(card.id, `${DAY(0)} 12:30`, { guestEmails: [GUEST] });
    assert.equal(again.code, 200, again.raw);
    assert.equal(publicEvents(provider).length, 1);
    assert.equal(guestNotifications(provider), 1, 'only the first run invited the guest');
  });

  it('an approved event invitation at the same slot is left alone: only the public entry is added, once', async () => {
    const provider = google();
    const card = await podcastCard('Event owned', POLICY);
    const proposed = await invoke('POST', `/api/events/${card.id}/propose`, {
      date: DAY(-1), time: '18:00', timeZone: 'Europe/Berlin', guestEmails: [SECOND_GUEST, GUEST], title: 'Event owned', documentUrl: LUMA,
    });
    assert.equal(proposed.code, 201, proposed.raw);
    const approved = await invoke('POST', `/api/events/${card.id}/approve`, {});
    assert.equal(approved.code, 200, approved.raw);
    const holdId = `hold_${card.id}`;
    const before = (await getEventRecord(db, holdId))!;
    const inviteIds = before.googleEventIds;
    const organizerBefore = structuredClone(provider.events.get(HOLD_ORGANIZER)!.get(inviteIds[HOLD_ORGANIZER]));
    const notificationsBefore = guestNotifications(provider);

    for (const body of [{ guestEmails: [GUEST, SECOND_GUEST] }, {}]) {
      const timed = await time(card.id, `${DAY(-1)} 18:00`, body);
      assert.equal(timed.code, 200, timed.raw);
      const after = (await getEventRecord(db, holdId))!;
      assert.equal(after.status, 'approved', 'not returned to proposed');
      assert.equal(after.version, before.version, 'no lifecycle operation was started');
      assert.deepEqual(provider.events.get(HOLD_ORGANIZER)!.get(inviteIds[HOLD_ORGANIZER]), organizerBefore, 'the invitation and its guests are untouched');
      assert.equal(guestNotifications(provider), notificationsBefore, 'nobody was re-invited');
      assert.equal(publicEvents(provider).length, 1, 'exactly one public entry');
      assertSopEntry(publicEvents(provider)[0], 'Event owned', `${DAY(-1)}T17:00:00.000Z`, `${DAY(-1)}T18:00:00.000Z`);
      const stored = (await getCardConsistent(db, card.id))!;
      assert.equal(stored.eventTime!.eventKey, holdId);
      assert.deepEqual(stored.eventTime!.googleEventIds, inviteIds, 'eventTime keeps the invitation only');
      assert.deepEqual(stored.eventTime!.listing, { eventKey: `card:${card.id}`, googleEventIds: { [PUBLIC_DTC_EVENTS_CALENDAR]: publicEvents(provider)[0].id } });
      assert.equal(publicRows(stored).length, 1);
      assert.deepEqual([...stored.guestEmails!].sort(), [GUEST, SECOND_GUEST].sort());
    }
    const listed = await invoke('GET', `/api/cards/${card.id}/calendar-invites`, undefined, { verify: '1' });
    assert.equal(listed.data.check.state, 'verified');
    assert.ok(listed.data.invites.every((invite: { staleAt?: string }) => !invite.staleAt));

    // A real move reschedules the invitation and moves the same public entry in place.
    const publicId = publicEvents(provider)[0].id;
    const moved = await time(card.id, `${DAY(0)} 17:00`);
    assert.equal(moved.code, 200, moved.raw);
    assert.equal((await getEventRecord(db, holdId))!.status, 'proposed', 'a move is a reschedule');
    assert.equal(publicEvents(provider).length, 1);
    assert.equal(publicEvents(provider)[0].id, publicId);
    assertSopEntry(publicEvents(provider)[0], 'Event owned', `${DAY(0)}T16:00:00.000Z`, `${DAY(0)}T17:00:00.000Z`);
    const movedAttendees = attendees(provider.events.get(HOLD_ORGANIZER)!.get(inviteIds[HOLD_ORGANIZER]));
    assert.ok([GUEST, SECOND_GUEST].every((email) => movedAttendees.includes(email)), 'the move keeps every guest');
    assert.equal(publicRows((await getCardConsistent(db, card.id))!).length, 1);
  });

  function refuseOwnerCalendar() {
    const refusing = withOwnerAvailability(async () => Response.json({}), true);
    setOwnerCalendarProviderClientsForTests({ readSecret: async () => 'synthetic', fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/agent/token')) return Response.json({ access_token: 'synthetic' });
      if (url.endsWith('/freeBusy')) return Response.json({ error: { code: 403, message: 'Request had insufficient authentication scopes.' } }, { status: 403 });
      return refusing(input, init);
    } });
  }

  it('a live Card-owned invitation at the same slot is not rewritten: the public entry syncs without an owner calendar read', async () => {
    const provider = google();
    const card = await podcastCard('Owner unread');
    const first = await time(card.id, `${DAY(0)} 12:30`, { guestEmails: [GUEST] });
    assert.equal(first.code, 200, first.raw);
    const organizerId = first.data.card.eventTime.googleEventIds[HOLD_ORGANIZER];
    const organizerBefore = structuredClone(provider.events.get(HOLD_ORGANIZER)!.get(organizerId));
    const notificationsBefore = guestNotifications(provider);
    refuseOwnerCalendar();
    try {
      for (const body of [{ guestEmails: [GUEST] }, {}]) {
        const rerun = await time(card.id, `${DAY(0)} 12:30`, body);
        assert.equal(rerun.code, 200, rerun.raw);
        assert.deepEqual(provider.events.get(HOLD_ORGANIZER)!.get(organizerId), organizerBefore, 'the invitation and its guests are untouched');
        assert.equal(guestNotifications(provider), notificationsBefore, 'nobody was re-invited');
        assert.equal(publicEvents(provider).length, 1, 'exactly one public entry');
        assertSopEntry(publicEvents(provider)[0], 'Owner unread', `${DAY(0)}T11:30:00.000Z`, `${DAY(0)}T12:30:00.000Z`);
        assert.equal(publicRows(rerun.data.card).length, 1);
        assert.equal(rerun.data.card.eventTime.googleEventIds[HOLD_ORGANIZER], organizerId);
        assert.deepEqual(rerun.data.card.guestEmails, [GUEST]);
      }
      // A move still books through the owner calendar guard.
      const moved = await time(card.id, `${DAY(1)} 12:30`);
      assert.equal(moved.code, 503, moved.raw);
      assert.equal(moved.data.code, 'owner_calendar_unavailable_or_conflict');
    } finally {
      installOwnerAvailabilityFixture();
    }
  });

  it('an agreed slot on a soft-busy owner day books only with the explicit --allow-busy-day override', async () => {
    const provider = google();
    const card = await podcastCard('Busy day override');
    // The owner's own soft blocks overlap the agreed 17:00-18:00 Berlin slot.
    const busy = withOwnerAvailability(async () => Response.json({}), true);
    setOwnerCalendarProviderClientsForTests({ readSecret: async () => 'synthetic', fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/agent/token')) return Response.json({ access_token: 'synthetic' });
      if (url.endsWith('/freeBusy')) return Response.json({ calendars: { [OWNER_PERSONAL_CALENDAR]: { busy: [
        { start: `${DAY(0)}T13:00:00Z`, end: `${DAY(0)}T17:00:00Z` }, { start: `${DAY(0)}T16:00:00Z`, end: `${DAY(0)}T17:00:00Z` }] } } });
      if (url.includes('/events')) return Response.json({ items: [] });
      return busy(input, init);
    } });
    try {
      const refused = await time(card.id, `${DAY(0)} 17:00`, { guestEmails: [GUEST] });
      assert.equal(refused.code, 409, refused.raw);
      assert.equal(refused.data.code, 'owner_calendar_unavailable_or_conflict');
      assert.equal(publicEvents(provider).length, 0, 'the default still refuses before any calendar write');
      assert.equal((await time(card.id, `${DAY(0)} 17:00`, { guestEmails: [GUEST], allowBusyDay: 'yes' })).code, 400);
      const booked = await time(card.id, `${DAY(0)} 17:00`, { guestEmails: [GUEST], allowBusyDay: true });
      assert.equal(booked.code, 200, booked.raw);
      assert.equal(booked.data.card.eventTime.startIso, `${DAY(0)}T16:00:00.000Z`);
      assert.ok(booked.data.card.eventTime.googleEventIds[HOLD_ORGANIZER], 'the guest invitation was booked');
    } finally {
      installOwnerAvailabilityFixture();
    }
  });

  it('an owner calendar Google refuses is named, never a bare 500', async () => {
    google();
    const card = await podcastCard('Owner refused');
    refuseOwnerCalendar();
    try {
      const refused = await time(card.id, `${DAY(0)} 12:30`, { guestEmails: [GUEST] });
      assert.equal(refused.code, 503, refused.raw);
      assert.equal(refused.data.code, 'owner_calendar_unavailable_or_conflict');
      assert.match(refused.data.error, /HTTP 403 on the freebusy read \(Request had insufficient authentication scopes\.\)/);
    } finally {
      installOwnerAvailabilityFixture();
    }
  });
});
