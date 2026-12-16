import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_HOLD_GOOGLE_CALENDARS, PUBLIC_DTC_EVENTS_CALENDAR } from '../src/calendar/dapierBroker';
import { buildGuestInvite } from '../src/calendar/guestInvite';
import { writeGuestInvite } from '../src/calendar/guestInviteSync';
import { HOLD_ORGANIZER, syncPublicCalendarEntry } from '../src/calendar/holdGoogleSync';
import { hostStreamControlUrl } from '../src/calendar/hostStreamControl';
import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
import { holdGoogleProvider } from './helpers/hold-google';

const card = { id: '00000000-1111-2222-3333-444444444444', status: 'active' as const,
  stage: 'doing' as const, livestream: {
    mode: 'auto' as const, privacy: 'unlisted' as const, updatedAt: '2026-01-01T00:00:00Z', updatedBy: 'fixture',
  } };
const zoomUrl = 'https://zoom.us/j/12345678901';
const documentUrl = 'https://dataops.example/podcast-docs/fixture';
const hostCalendar = DEFAULT_HOLD_GOOGLE_CALENDARS[0];
const otherCalendar = 'producer@example.test';
const guest = 'guest@example.test';
const title = 'Isolated Unlisted streaming fixture';
const slot = { startIso: '2031-02-01T14:00:00Z', endIso: '2031-02-01T14:30:00Z', timeZone: 'Europe/Berlin' };
const control = hostStreamControlUrl(card, zoomUrl)!;
const calendarPath = (calendar: string) => `/calendars/${encodeURIComponent(calendar)}/events`;

test('existing private host copy alone exposes End Stream and can be retried without an invite', async () => {
  installOwnerAvailabilityFixture();
  const provider = holdGoogleProvider();
  const deps = { calendarIds: [hostCalendar, otherCalendar], credential: 'fixture-token',
    connectionId: 'fixture-calendar', brokerUrl: 'https://dapier.example.test', fetchImpl: provider.fetchImpl };
  const existing = buildGuestInvite({ eventKey: `card:${card.id}`, title, zoomUrl, documentUrl, guests: [guest], ...slot }, deps.calendarIds);
  const added = await writeGuestInvite(existing, {}, deps);
  assert.equal(added.state, 'synced');
  const publicCopy = await syncPublicCalendarEntry({
    ...slot, eventKey: existing.eventKey, summary: title,
    eventLink: { source: 'event-page', url: 'https://datatalks.club/events/1234/isolated-test' },
  }, deps, {});
  assert.equal(publicCopy.state, 'synced');
  const originalCount = provider.calls.length;

  const invite = buildGuestInvite({ eventKey: existing.eventKey, title, zoomUrl, documentUrl, guests: [guest],
    hostLinks: { zoomUrl, streamUrl: control }, ...slot }, deps.calendarIds);
  const first = await writeGuestInvite(invite, added.eventIds, deps);
  const retry = await writeGuestInvite(invite, first.eventIds, deps);
  assert.equal(first.state, 'synced');
  assert.deepEqual(retry, first);
  assert.deepEqual(first.eventIds, added.eventIds);

  for (const [calendar, providerEvents] of provider.events) {
    const [event] = providerEvents.values();
    assert.equal(providerEvents.size, 1);
    if (calendar === hostCalendar) {
      assert.equal(event.description.split(control).length, 2);
      assert.deepEqual(event.description.split('\n\n').slice(0, 2), [
        `Zoom link: ${zoomUrl}`, `End Stream: ${control}`,
      ]);
      assert.ok(event.description.includes(documentUrl));
      assert.equal(event.location, zoomUrl);
      assert.equal(event.visibility, 'private');
      assert.deepEqual(event.attendees, [{ email: hostCalendar }]);
    } else {
      assert.ok(!event.description.includes(control));
      if (calendar === HOLD_ORGANIZER) {
        assert.ok(event.attendees.some((person: { email: string }) => person.email === guest));
      }
    }
  }
  assert.equal(provider.events.get(PUBLIC_DTC_EVENTS_CALENDAR)?.size, 1);
  const writes = provider.calls.slice(originalCount).filter(call => call.method !== 'GET' && call.url.hostname === 'www.googleapis.com');
  assert.ok(writes.every(call => call.method === 'PATCH'));
  assert.ok(writes.every(call => call.url.searchParams.get('sendUpdates') === 'none'));
  for (const call of writes.filter(call => JSON.stringify(call.body).includes(control))) {
    assert.ok(call.url.pathname.includes(calendarPath(hostCalendar)));
  }

  // A copy carrying a real guest is not a private host copy.
  const ownerCopy = provider.events.get(hostCalendar)!.get(first.eventIds[hostCalendar])!;
  ownerCopy.attendees.push({ email: guest });
  await writeGuestInvite(invite, first.eventIds, deps);
  assert.ok(!provider.events.get(hostCalendar)!.get(first.eventIds[hostCalendar])!.description.includes(control));
});

test('missing Zoom or disabled and closed streams cannot add host controls', () => {
  assert.equal(control, `https://datatalks.club/host/streams/${card.id}/`);
  assert.equal(hostStreamControlUrl(card, 'https://example.test/12345678901'), undefined);
  assert.equal(hostStreamControlUrl({ ...card, status: 'archived' }, zoomUrl), undefined);
  assert.equal(hostStreamControlUrl({ ...card, livestream: { ...card.livestream, mode: 'manual' } }, zoomUrl), undefined);
});
