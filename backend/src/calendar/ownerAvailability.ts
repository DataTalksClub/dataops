import { OWNER_PERSONAL_CALENDAR } from '../identity/operatingIdentities';

const GOOGLE = 'https://www.googleapis.com/calendar/v3';
export type AvailabilityEvent = {
  id?: string; iCalUID?: string; summary?: string; status?: string; transparency?: string; htmlLink?: string;
  start?: { date?: string; dateTime?: string }; end?: { date?: string; dateTime?: string };
  calendarId?: string;
};

/** Only placeholders, never named lunches, meetings, routines or hard No blocks. */
export function isSoftEvent(event: AvailabilityEvent): boolean {
  return /^(lunch|lunchtime|lunch break|обед|dtc event block|datatalks\.club event|dtc event|dtc buffer)$/i.test((event.summary || '').trim());
}

function bounds(event: AvailabilityEvent): [number, number] {
  return [Date.parse(event.start?.dateTime || `${event.start?.date}T00:00:00Z`), Date.parse(event.end?.dateTime || `${event.end?.date}T00:00:00Z`)];
}

/** Google scopes that allow querying free/busy (owner availability). The narrow
 * `calendar.events.owned` grant alone does not cover freebusy reads. */
const FREEBUSY_SCOPES = new Set([
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.events.readonly',
]);
/** Google scopes that allow enumerating the account's calendar list (including hidden calendars). */
const CALENDAR_LIST_SCOPES = new Set([
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.calendarlist',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
]);

/** What the owner connection's grant lets this read do.
 * `account` is the broker-verified Google account of the token; when absent the
 * account is read from Google (needs a calendar metadata scope).
 * `scopes` are the granted scopes; when absent the grant is assumed to allow listing calendars.
 */
export type OwnerCalendarAccess = { account?: string; scopes?: string[] };

export function canListOwnerCalendars(scopes?: string[]): boolean {
  return !scopes || scopes.some(scope => CALENDAR_LIST_SCOPES.has(scope));
}

/** Whether the owner grant can query free/busy. Unknown (absent) scopes are assumed capable. */
export function canQueryOwnerFreebusy(scopes?: string[]): boolean {
  return !scopes || scopes.some(scope => FREEBUSY_SCOPES.has(scope));
}

/** Read the owner's calendars with every page: all calendars (including hidden) when the grant can
 * list them, otherwise the primary calendar, which freebusy-capable scopes cover.
 * Freebusy closes gaps from private/redacted events; only fully explained busy time can be softened.
 */
export async function readOwnerAvailability(run: typeof fetch, token: string, from: string, to: string, access: OwnerCalendarAccess = {}): Promise<AvailabilityEvent[]> {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  async function request(path: string, body?: unknown): Promise<any> {
    const response = await run(`${GOOGLE}${path}`, { headers, signal: AbortSignal.timeout(15000), ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    if (!response.ok) {
      // Name the read Google refused and its reason, so a revoked grant or missing scope is fixable from the message.
      const read = path.startsWith('/freeBusy') ? 'freebusy' : path.startsWith('/users/me/calendarList') ? 'calendar list'
        : path.startsWith('/calendars/primary') ? 'account' : 'calendar events';
      let reason = '';
      try { reason = String((await response.json())?.error?.message || '').replace(/\s+/g, ' ').trim().slice(0, 200); } catch { /* no JSON body */ }
      const scopeHint = read === 'freebusy' && response.status === 403
        ? ' The owner calendar grant is missing a freebusy scope; reconnect it with calendar.freebusy (or calendar.readonly).'
        : '';
      throw new Error(`Owner calendar availability returned HTTP ${response.status} on the ${read} read${reason ? ` (${reason})` : ''}; no time can be booked.${scopeHint}`);
    }
    return response.json();
  }
  // The broker verifies the token's Google account; only ask Google when it did not say.
  const account = access.account || (await request('/calendars/primary')).id;
  if (String(account || '').toLowerCase() !== OWNER_PERSONAL_CALENDAR) throw new Error('Availability requires Alexey’s Google Calendar connection; the organizer connection cannot enumerate his calendars');
  const calendars = new Set<string>([OWNER_PERSONAL_CALENDAR]);
  let page: string | undefined;
  if (canListOwnerCalendars(access.scopes)) do {
    const data = await request(`/users/me/calendarList?showHidden=true&maxResults=250${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`);
    if (!Array.isArray(data.items)) throw new Error('Invalid owner calendar list; availability is unknown');
    for (const calendar of data.items) if (!calendar.deleted && calendar.id) calendars.add(calendar.id);
    page = data.nextPageToken;
  } while (page);
  // Widen UTC bounds to include the complete Berlin dates in either DST offset.
  const timeMin = new Date(Date.parse(`${from}T00:00:00Z`) - 86400000).toISOString();
  const timeMax = new Date(Date.parse(`${to}T00:00:00Z`) + 2 * 86400000).toISOString();
  const result: AvailabilityEvent[] = [];
  const ids = [...calendars];
  for (let offset = 0; offset < ids.length; offset += 50) {
    const group = ids.slice(offset, offset + 50);
    const freebusy = await request('/freeBusy', { timeMin, timeMax, items: group.map(id => ({ id })) });
    for (const id of group) {
      const availability = freebusy.calendars?.[id];
      if (!availability || availability.errors?.length || !Array.isArray(availability.busy)) throw new Error('Owner calendar freebusy is incomplete; no time can be booked');
      const events: AvailabilityEvent[] = [];
      page = undefined;
      do {
        const query = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', maxResults: '2500', ...(page ? { pageToken: page } : {}) });
        const data = await request(`/calendars/${encodeURIComponent(id)}/events?${query}`);
        if (!Array.isArray(data.items)) throw new Error('Invalid owner calendar events; availability is unknown');
        events.push(...data.items.map((event: AvailabilityEvent) => ({ ...event, calendarId: id })));
        page = data.nextPageToken;
      } while (page);
      result.push(...events);
      for (const busy of availability.busy) {
        let gaps: Array<[number, number]> = [[Date.parse(busy.start), Date.parse(busy.end)]];
        if (!gaps.every(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && start < end)) throw new Error('Invalid freebusy interval; availability is unknown');
        for (const event of events) {
          if (event.status === 'cancelled' || event.transparency === 'transparent') continue;
          const [start, end] = bounds(event);
          gaps = gaps.flatMap(([a,b]) => start >= b || end <= a || !Number.isFinite(start + end) ? [[a,b]] : [...(a < start ? [[a,start]] : []), ...(end < b ? [[end,b]] : [])]) as Array<[number,number]>;
        }
        result.push(...gaps.map(([start,end], i) => ({ id: `freebusy:${busy.start}:${i}`, calendarId: id, summary: 'Busy (freebusy)', start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(end).toISOString() } })));
      }
    }
  }
  return result;
}
