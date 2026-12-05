import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
installOwnerAvailabilityFixture();
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DEFAULT_HOLD_GOOGLE_CALENDARS, PUBLIC_DTC_EVENTS_CALENDAR } from '../src/calendar/dapierBroker';
import {
  HOLD_ORGANIZER,
  createHoldGoogleEvents,
  deleteHoldGoogleEvents,
  mergeHoldGoogleResults,
  syncPublicCalendarEntry,
  syncSilentGoogleCopies,
} from '../src/calendar/holdGoogleSync';

function captureGoogle() {
  const calls: Array<{ url: URL; method: string; body?: any }> = [];
  const events = new Map<string, Map<string, any>>();
  let sequence = 0;
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url.pathname === '/api/agent/token') return Response.json({ access_token: 'test-google' });
    if (url.pathname.endsWith('/calendars/primary')) return Response.json({ id: HOLD_ORGANIZER });
    const match = url.pathname.match(/\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
    const calendar = decodeURIComponent(match![1]);
    const id = match![2] && decodeURIComponent(match![2]);
    const store = events.get(calendar) || new Map<string, any>();
    events.set(calendar, store);
    if (method === 'GET' && !id) return Response.json({ items: [...store.values()].filter((e) =>
      !url.searchParams.has('iCalUID') || e.iCalUID === url.searchParams.get('iCalUID')) });
    if (method === 'GET') return Response.json(store.get(id!) || {}, { status: store.has(id!) ? 200 : 404 });
    if (method === 'POST' && id === 'import') {
      const event = { ...body, id: `event-${++sequence}` };
      store.set(event.id, event);
      return Response.json(event);
    }
    if (method === 'POST' && !id) {
      assert.equal(calendar, PUBLIC_DTC_EVENTS_CALENDAR);
      assert.ok(!('attendees' in body));
      const event = { ...body, id: `event-${++sequence}` };
      store.set(event.id, event);
      return Response.json(event);
    }
    if (method === 'PATCH') {
      const event = { ...store.get(id!), ...body };
      store.set(id!, event);
      return Response.json(event);
    }
    if (method === 'DELETE') { store.delete(id!); return new Response(null, { status: 204 }); }
    throw new Error(`unexpected ${method}`);
  }) as typeof fetch;
  return { calls, events, fetchImpl };
}

const deps = (fetchImpl: typeof fetch) => ({ credential: 'test-machine', connectionId: 'orin-selected', fetchImpl });
const proposal = (attendees?: string[]) => ({
  eventKey: 'hold_copies400', summary: '(Proposal) Copies', startIso: '2026-11-12T11:30:00.000Z',
  endIso: '2026-11-12T12:30:00.000Z', timeZone: 'Europe/Berlin', description: '', ...(attendees ? { attendees } : {}),
});
const uid = `${createHash('sha256').update('hold_copies400').digest('hex')}@google.com`;
const imports = (calls: Array<{ url: URL; method: string; body?: any }>) =>
  calls.filter((c) => c.method === 'POST' && c.url.pathname.endsWith('/import'));

describe('hold google copies: importable payloads, silent copies', () => {
  it('copies import with the target calendar as sole attendee; organizer stays guest-only', async () => {
    const google = captureGoogle();
    const sync = await createHoldGoogleEvents(proposal(['guest@example.com']), deps(google.fetchImpl));
    assert.equal(sync.state, 'synced', JSON.stringify(sync));
    assert.deepEqual(Object.keys(sync.eventIds).sort(), [HOLD_ORGANIZER, ...DEFAULT_HOLD_GOOGLE_CALENDARS].sort());
    const made = imports(google.calls);
    assert.equal(made.length, 2);
    for (const call of made) {
      const calendar = decodeURIComponent(call.url.pathname.split('/')[4]);
      assert.equal(call.body.iCalUID, uid, 'copies share the organizer iCalUID');
      assert.equal(call.body.organizer.email, HOLD_ORGANIZER, 'organizer stays orin');
      if (calendar === HOLD_ORGANIZER) {
        // The organizer import stays attendee-free: the organizer PATCH is the
        // single guest invitation. It never lists the copy calendars.
        assert.deepEqual(call.body.attendees, []);
      } else {
        // The import constraint: calendar owner must be organizer or attendee.
        assert.deepEqual(call.body.attendees, [{ email: calendar }]);
      }
      for (const copy of DEFAULT_HOLD_GOOGLE_CALENDARS) {
        if (calendar === HOLD_ORGANIZER) {
          assert.ok(!call.body.attendees.some((a: any) => a.email === copy), 'organizer never invites copy calendars');
        }
      }
      // The organizer PATCH is the single guest invitation.
      const organizerPatch = google.calls.find((c) => c.method === 'PATCH' &&
        decodeURIComponent(c.url.pathname).includes(HOLD_ORGANIZER));
      assert.ok(organizerPatch);
      assert.equal(organizerPatch.url.searchParams.get('sendUpdates'), 'all');
      assert.deepEqual(organizerPatch.body.attendees, [{ email: 'guest@example.com' }]);
      // Copies retain their own calendar as attendee after the silent PATCH
      // (PATCH omits the key, so the import-written value survives).
      for (const copy of DEFAULT_HOLD_GOOGLE_CALENDARS) {
        const stored = [...google.events.get(copy)!.values()];
        assert.equal(stored.length, 1);
        assert.deepEqual(stored[0].attendees, [{ email: copy }]);
      }
    }
  });

  it('copy PATCH/DELETE stay silent; organizer invite/cancel carries guests', async () => {
    const google = captureGoogle();
    const created = await createHoldGoogleEvents(proposal(), deps(google.fetchImpl));
    assert.equal(created.state, 'synced');
    const patches = google.calls.filter((c) => c.method === 'PATCH');
    // A guestless proposal PATCHes only the copies (the organizer block
    // already matches, so the silent organizer PATCH is skipped).
    assert.equal(patches.length, 1);
    for (const patch of patches) {
      const calendar = decodeURIComponent(patch.url.pathname.split('/')[4]);
      if (calendar === HOLD_ORGANIZER) continue; // proposal PATCH not asserted here
      assert.equal(patch.url.searchParams.get('sendUpdates'), 'none');
      assert.ok(!('attendees' in patch.body), 'copies never email attendees');
      assert.ok(!('guestsCanModify' in patch.body));
    }
    google.calls.length = 0;
    const released = await deleteHoldGoogleEvents(created.eventIds, deps(google.fetchImpl));
    assert.equal(released.state, 'synced');
    const deletes = google.calls.filter((c) => c.method === 'DELETE');
    assert.equal(deletes.length, 2);
    for (const del of deletes) {
      const calendar = decodeURIComponent(del.url.pathname.split('/')[4]);
      assert.equal(del.url.searchParams.get('sendUpdates'), calendar === HOLD_ORGANIZER ? 'all' : 'none');
    }
    // Organizer copy is cancelled last so guests see one cancellation.
    assert.ok(decodeURIComponent(deletes[deletes.length - 1].url.pathname).includes(HOLD_ORGANIZER));
    assert.ok([...google.events.values()].every((store) => store.size === 0), 'release deletes all copies');
  });

  it('refuses a public calendar in the guest invite target set', async () => {
    const google = captureGoogle();
    const result = await createHoldGoogleEvents(proposal(['guest@example.com']), {
      ...deps(google.fetchImpl), calendarIds: [PUBLIC_DTC_EVENTS_CALENDAR],
    });
    assert.equal(result.state, 'deferred');
    assert.match(result.reason, /cannot be written to the public DTC events calendar/i);
    assert.equal(google.calls.length, 0);
  });

  it('writes and adopts only attendee-free YouTube/Luma public entries', async () => {
    const google = captureGoogle();
    const event = {
      eventKey: 'card:public-event', summary: 'Public event', subtitle: 'A public subtitle',
      startIso: '2026-11-12T16:00:00.000Z', endIso: '2026-11-12T17:00:00.000Z',
      timeZone: 'Europe/Berlin', eventLink: { url: 'https://luma.com/public-event', source: 'luma' as const },
    };
    const created = await syncPublicCalendarEntry(event, deps(google.fetchImpl));
    assert.equal(created.state, 'synced');
    const eventId = created.eventIds[PUBLIC_DTC_EVENTS_CALENDAR];
    const saved = google.events.get(PUBLIC_DTC_EVENTS_CALENDAR)!.get(eventId)!;
    assert.equal(saved.location, 'https://www.youtube.com/datatalksclub');
    assert.match(saved.description, /A public subtitle/);
    assert.match(saved.description, /Stream: https:\/\/www\.youtube\.com\/datatalksclub/);
    assert.match(saved.description, /Luma: https:\/\/luma\.com\/public-event/);
    assert.ok(!saved.attendees);
    assert.equal(google.events.get(HOLD_ORGANIZER)?.size || 0, 0);
    assert.equal(google.events.get(DEFAULT_HOLD_GOOGLE_CALENDARS[0])?.size || 0, 0);
    assert.equal(google.calls.filter((call) => call.method === 'POST' && call.url.pathname.endsWith('/events')).length, 1);

    google.events.get(PUBLIC_DTC_EVENTS_CALENDAR)!.delete(eventId);
    google.events.get(PUBLIC_DTC_EVENTS_CALENDAR)!.set('manual-sop-copy', {
      id: 'manual-sop-copy', status: 'confirmed', summary: event.summary,
      description: `Subtitle\nStream: https://www.youtube.com/datatalksclub\nLuma: ${event.eventLink.url}`,
      location: 'https://www.youtube.com/datatalksclub',
      start: { dateTime: event.startIso, timeZone: event.timeZone }, end: { dateTime: event.endIso, timeZone: event.timeZone },
    });
    const adopted = await syncPublicCalendarEntry(event, deps(google.fetchImpl));
    assert.equal(adopted.eventIds[PUBLIC_DTC_EVENTS_CALENDAR], 'manual-sop-copy');
    assert.equal(google.events.get(PUBLIC_DTC_EVENTS_CALENDAR)!.size, 1, 'manual SOP entry is updated, not duplicated');
  });

  it('writes a site-only event entry with its DTC Event page as the registration link', async () => {
    const google = captureGoogle();
    const event = {
      eventKey: 'card:site-webinar', summary: 'Site-only webinar',
      startIso: '2026-12-16T16:00:00.000Z', endIso: '2026-12-16T17:00:00.000Z',
      timeZone: 'Europe/Berlin', eventLink: { url: 'https://datatalks.club/events/468/database-ci-cd', source: 'event-page' as const },
    };
    const created = await syncPublicCalendarEntry(event, deps(google.fetchImpl));
    assert.equal(created.state, 'synced', JSON.stringify(created));
    const saved = google.events.get(PUBLIC_DTC_EVENTS_CALENDAR)!.get(created.eventIds[PUBLIC_DTC_EVENTS_CALENDAR])!;
    assert.equal(saved.description, 'Stream: https://www.youtube.com/datatalksclub\nRegister: https://datatalks.club/events/468/database-ci-cd');
    assert.ok(!/luma/i.test(JSON.stringify(saved)), 'a site-only entry never mentions Luma');
    assert.ok(!saved.attendees);
  });

  it('leaves a public event with guests or Zoom details untouched', async () => {
    const google = captureGoogle();
    const event = {
      eventKey: 'card:unsafe-public-event', summary: 'Unsafe event',
      startIso: '2026-11-12T16:00:00.000Z', endIso: '2026-11-12T17:00:00.000Z',
      timeZone: 'Europe/Berlin', eventLink: { url: 'https://luma.com/unsafe-event', source: 'luma' as const },
    };
    google.events.set(PUBLIC_DTC_EVENTS_CALENDAR, new Map([['unsafe-live-copy', {
      id: 'unsafe-live-copy', summary: event.summary,
      description: `Zoom link: https://zoom.us/j/123\nLuma: ${event.eventLink.url}`,
      location: 'https://www.youtube.com/datatalksclub',
      start: { dateTime: event.startIso }, end: { dateTime: event.endIso },
      attendees: [{ email: 'guest@example.com' }],
    }]]));
    const result = await syncPublicCalendarEntry(event, deps(google.fetchImpl));
    assert.equal(result.state, 'deferred');
    assert.match(result.reason, /attendees or private meeting details/i);
    assert.equal(google.calls.some((call) => call.url.pathname.includes('/events') && (call.method === 'PATCH' || call.method === 'POST')), false);
    assert.match(google.events.get(PUBLIC_DTC_EVENTS_CALENDAR)!.get('unsafe-live-copy')!.description, /zoom\.us/);
  });

  it('adopts an unlinked native public entry across both DTC hostnames without duplicating it', async () => {
    const path = '/events/468/database-ci-cd';
    const hosts = ['prod.datatalks.club', 'datatalks.club'];
    const apexUrl = `https://datatalks.club${path}`;
    const streamUrl = 'https://www.youtube.com/datatalksclub';
    for (const savedHost of hosts) {
      for (const inputHost of hosts) {
        const google = captureGoogle();
        const event = {
          eventKey: 'card:site-webinar', summary: 'Site-only webinar',
          startIso: '2026-12-16T16:00:00.000Z', endIso: '2026-12-16T17:00:00.000Z',
          timeZone: 'Europe/Berlin',
          eventLink: { url: `https://${inputHost}${path}`, source: 'event-page' as const },
        };
        const publicEntries = new Map([['manual-sop-copy', {
          id: 'manual-sop-copy', status: 'confirmed', summary: event.summary,
          description: `Stream: ${streamUrl}\nRegister: https://${savedHost}${path}`,
          location: streamUrl,
          start: { dateTime: event.startIso }, end: { dateTime: event.endIso },
        }]]);
        google.events.set(PUBLIC_DTC_EVENTS_CALENDAR, publicEntries);

        const synced = await syncPublicCalendarEntry(event, deps(google.fetchImpl));

        assert.equal(synced.state, 'synced');
        assert.equal(synced.eventIds[PUBLIC_DTC_EVENTS_CALENDAR], 'manual-sop-copy');
        assert.equal(publicEntries.size, 1);
        assert.equal(publicEntries.get('manual-sop-copy')!.description, `Stream: ${streamUrl}\nRegister: ${apexUrl}`);
        assert.equal(google.calls.some((call) => call.method === 'POST' && call.url.pathname.endsWith('/events')), false);
      }
    }
  });

  describe('silent personal copies of a public Luma event', () => {
    const cohortEvent = {
      eventKey: 'card:cohort-qa', summary: 'Gen AI 2026: Pre-Course Live Q&A', subtitle: 'Ask anything about the course',
      startIso: '2026-11-10T16:00:00.000Z', endIso: '2026-11-10T17:00:00.000Z',
      timeZone: 'Europe/Berlin', eventLink: { url: 'https://lu.ma/cohort-qa', source: 'luma' as const },
    };

    it('mirror the public content on Orin and personal calendars without inviting or emailing anyone', async () => {
      const google = captureGoogle();
      const sync = await syncSilentGoogleCopies(cohortEvent, deps(google.fetchImpl));
      assert.equal(sync.state, 'synced', JSON.stringify(sync));
      assert.deepEqual(Object.keys(sync.eventIds).sort(), [HOLD_ORGANIZER, ...DEFAULT_HOLD_GOOGLE_CALENDARS].sort());
      assert.equal(google.events.get(PUBLIC_DTC_EVENTS_CALENDAR)?.size || 0, 0, 'the public entry is the other leg, never this one');
      for (const calendar of [HOLD_ORGANIZER, ...DEFAULT_HOLD_GOOGLE_CALENDARS]) {
        const stored = [...google.events.get(calendar)!.values()];
        assert.equal(stored.length, 1);
        assert.equal(stored[0].summary, cohortEvent.summary);
        assert.equal(stored[0].description, `${cohortEvent.subtitle}\nStream: https://www.youtube.com/datatalksclub\nLuma: ${cohortEvent.eventLink.url}`);
        assert.equal(stored[0].location, 'https://www.youtube.com/datatalksclub');
        assert.ok(!/zoom/i.test(JSON.stringify(stored[0])), 'copies carry no Zoom details');
        if (calendar === HOLD_ORGANIZER) {
          assert.deepEqual(stored[0].attendees, [], 'the organizer copy stays attendee-free');
        } else {
          // The import constraint: a copy lists only its own calendar, so the
          // silent PATCH can never email a real guest.
          assert.deepEqual(stored[0].attendees, [{ email: calendar }]);
        }
      }
      const patches = google.calls.filter((call) => call.method === 'PATCH');
      assert.ok(patches.length >= 1);
      for (const patch of patches) assert.equal(patch.url.searchParams.get('sendUpdates'), 'none', 'copies never send updates');
    });

    it('update in place on a rerun without new events', async () => {
      const google = captureGoogle();
      const first = await syncSilentGoogleCopies(cohortEvent, deps(google.fetchImpl));
      assert.equal(first.state, 'synced');
      google.calls.length = 0;
      const again = await syncSilentGoogleCopies(cohortEvent, deps(google.fetchImpl), first.eventIds);
      assert.equal(again.state, 'synced', JSON.stringify(again));
      assert.deepEqual(again.eventIds, first.eventIds);
      assert.equal(google.calls.filter((call) => call.method === 'POST' && call.url.pathname.endsWith('/import')).length, 0, 'a rerun imports nothing new');
    });

    it('refuse private details and non-Luma links before any Google write', async () => {
      const google = captureGoogle();
      const privateEvent = { ...cohortEvent, subtitle: 'Join Zoom link: https://zoom.us/j/123' };
      const refused = await syncSilentGoogleCopies(privateEvent, deps(google.fetchImpl));
      assert.equal(refused.state, 'deferred');
      assert.match(refused.reason, /private meeting or document details/i);
      const notLuma = { ...cohortEvent, eventLink: { url: 'https://example.com/cohort-qa', source: 'luma' as const } };
      const noLuma = await syncSilentGoogleCopies(notLuma, deps(google.fetchImpl));
      assert.equal(noLuma.state, 'deferred');
      assert.match(noLuma.reason, /DTC site Event page .* or a legacy Luma event URL/i);
      // An "Event page" off the supported DTC site form is refused the same way.
      for (const url of ['https://datatalks.club.example.test/events/468/database-ci-cd', 'https://datatalks.club/events.html']) {
        const offSite = await syncSilentGoogleCopies({ ...cohortEvent, eventLink: { url, source: 'event-page' as const } }, deps(google.fetchImpl));
        assert.equal(offSite.state, 'deferred', url);
      }
      assert.equal(google.calls.length, 0, 'nothing was written to Google');
    });
  });

  it('mergeHoldGoogleResults merges ids and joins deferral reasons', () => {
    const merged = mergeHoldGoogleResults(
      { state: 'synced', eventIds: { public: 'p1' } },
      { state: 'deferred', reason: 'copies failed', eventIds: { organizer: 'o1' } },
    );
    assert.deepEqual(merged, { state: 'deferred', reason: 'copies failed', eventIds: { public: 'p1', organizer: 'o1' } });
    const allSynced = mergeHoldGoogleResults(
      { state: 'synced', eventIds: { public: 'p1' } },
      { state: 'synced', eventIds: { organizer: 'o1', personal: 'a1' } },
    );
    assert.deepEqual(allSynced, { state: 'synced', eventIds: { public: 'p1', organizer: 'o1', personal: 'a1' } });
  });
});
