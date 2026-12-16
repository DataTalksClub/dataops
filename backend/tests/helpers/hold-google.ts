import assert from 'node:assert/strict';
import { DEFAULT_HOLD_GOOGLE_CALENDARS, PUBLIC_DTC_EVENTS_CALENDAR } from '../../src/calendar/dapierBroker';
import { HOLD_ORGANIZER } from '../../src/calendar/holdGoogleSync';
import { zoomFake } from './zoom-fake';

/** The subtitle the fake Luma event page carries for every event (`<subtitle> - <speakers>`). */
export const LUMA_SUBTITLE = 'Public subtitle - Guest Speaker';
const LUMA_PAGE = `<html><head><meta property="og:title" content="Event · Luma">`
  + `<meta property="og:description" content="${LUMA_SUBTITLE}&#10;Opening of the Luma description&hellip;"></head></html>`;

const [HOST] = DEFAULT_HOLD_GOOGLE_CALENDARS;

export function holdGoogleProvider() {
  const events = new Map<string, Map<string, any>>();
  const calls: Array<{ url: URL; method: string; body?: any }> = [];
  let sequence = 0;
  let revision = 0;
  const zoom = zoomFake();
  const state = {
    account: HOLD_ORGANIZER, failCalendar: '', loseInviteResponse: false, lumaStatus: 200,
    /** The Google Calendar connections the broker lists for the agent (see fetchDapierConnections). */
    connections: [] as Array<Record<string, unknown>>,
  };
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    // A guest invite Card's public subtitle comes from its Luma event page. That read is not a Google call.
    if (/^(luma\.com|lu\.ma)$/.test(url.hostname)) {
      return new Response(state.lumaStatus === 200 ? LUMA_PAGE : 'not found', { status: state.lumaStatus });
    }
    const zoomResponse = zoom.handle(url, method, init.body ? JSON.parse(init.body) : undefined);
    if (zoomResponse) return zoomResponse;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    // A token names the connection it was minted for; the host's own connection answers as the host calendar.
    if (url.pathname === '/api/agent/token') return Response.json({ access_token: `test-google:${body?.connection_id || ''}` });
    if (url.pathname === '/api/agent/connections') return Response.json({ connections: state.connections });
    // Like Google, a conditional read fails when the revision it names is another resource's.
    if (method === 'GET' && new Headers(init.headers || {}).get('If-Match')) return new Response('', { status: 412 });
    if (url.pathname.endsWith('/calendars/primary')) {
      const token = String(new Headers(init.headers || {}).get('Authorization') || '');
      return Response.json({ id: token.endsWith(':host-calendar') ? HOST : state.account });
    }
    const match = url.pathname.match(/\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
    assert.ok(match, `unexpected ${method} ${url.pathname}`);
    const calendar = decodeURIComponent(match[1]);
    const id = match[2] && decodeURIComponent(match[2]);
    if (calendar === state.failCalendar) return Response.json({}, { status: 503 });
    const store = events.get(calendar) || new Map<string, any>();
    events.set(calendar, store);
    if (method === 'GET' && !id) return Response.json({ items: [...store.values()].filter((e) =>
      !url.searchParams.has('iCalUID') || e.iCalUID === url.searchParams.get('iCalUID')) });
    if (method === 'GET') return Response.json(store.get(id!) || {}, { status: store.has(id!) ? 200 : 404 });
    if (method === 'POST' && id === 'import') {
      // A copy is Orin's event on another calendar; the host's own entry belongs to its calendar alone.
      assert.ok(body.organizer.email === HOLD_ORGANIZER || body.organizer.email === calendar);
      if (calendar === HOLD_ORGANIZER) {
        // The organizer invite carries real guests only (the required
        // attendees ride along, including Orin's personal Gmail as a guest).
        // The DTC copy calendar is never invited from the organizer event;
        // copies are imported, never emailed.
        assert.ok(!(body.attendees || []).some((a: any) => a.email === PUBLIC_DTC_EVENTS_CALENDAR), 'organizer invite must not invite the public calendar');
      } else {
        // Google only imports onto a calendar whose owner is the organizer or
        // an attendee: each copy imports its own target calendar as the sole
        // attendee. Imports send no email; the copy PATCH strips attendees.
        assert.deepEqual(body.attendees, [{ email: calendar }]);
      }
      // The host's own entry arrives with its calendar's default reminders, as an import can: the sync turns them off.
      const event = body.organizer.email === calendar
        ? { ...body, id: `event-${++sequence}`, etag: `"r${++revision}"`, reminders: { useDefault: true, overrides: [] } }
        : { ...body, id: `event-${++sequence}`, etag: `"r${++revision}"` };
      store.set(event.id, event);
      return Response.json(event);
    }
    if (method === 'POST' && !id) {
      assert.equal(calendar, PUBLIC_DTC_EVENTS_CALENDAR, 'insert is reserved for standalone public events');
      assert.ok(!('attendees' in body) || body.attendees.length === 0);
      const event = { ...body, id: `event-${++sequence}`, etag: `"r${++revision}"` };
      store.set(event.id, event);
      return Response.json(event);
    }
    if (method === 'PATCH') {
      assert.ok(store.has(id!));
      assert.ok(!('conferenceData' in body));
      // Like Google, a write moves the event to a new revision.
      const event = { ...store.get(id!), ...body, etag: `"r${++revision}"` };
      store.set(id!, event);
      if (calendar === PUBLIC_DTC_EVENTS_CALENDAR) {
        assert.equal(url.searchParams.get('sendUpdates'), 'none');
        assert.ok(!('attendees' in body));
      }
      if (calendar !== HOLD_ORGANIZER) {
        assert.equal(url.searchParams.get('sendUpdates'), 'none');
        assert.ok(!('attendees' in body));
        assert.ok(!('guestsCanModify' in body));
      }
      if (calendar === HOLD_ORGANIZER && url.searchParams.get('sendUpdates') === 'all' && state.loseInviteResponse) {
        state.loseInviteResponse = false;
        throw new Error('response lost after committed invitation');
      }
      return Response.json(event);
    }
    if (method === 'DELETE') { store.delete(id!); return new Response(null, { status: 204 }); }
    throw new Error(`unexpected ${method}`);
  }) as typeof fetch;
  return { events, calls, state, fetchImpl, zoomMeetings: zoom.meetings, zoomCalls: zoom.calls };
}
