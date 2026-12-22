import { HOST_LINE, HOST_STREAM_CONTROL_PATH, privateHostDescription, type HostCopyLinks } from './hostStreamControl';
import { assertOwnerAvailable, OwnerAvailabilityError, type OwnerAvailabilityClock } from './assertOwnerAvailable';
/**
 * Google mirroring for calendar holds, per SOP
 * `sop.events.calendar.creating-tentative-event-on-google-calendar`.
 *
 * A tentative hold creates `(Proposal) {title}` on the organizer and each
 * configured personal Google calendar; confirm turns the organizer mirror
 * into the guest invite — Zoom location + description, required attendees, window
 * start −5 min, `sendUpdates=all`; never Google Meet (no conferenceData is
 * ever sent). Release deletes it. A personal copy Google cancelled or deleted
 * is restored on the same event identity by the next sync; a cancelled or
 * missing organizer event still defers. DataOps is the source of truth: when
 * the broker credential is unavailable the hold is still created locally and
 * the Google leg stays `deferred` instead of failing the request — with an
 * operator path in the reason (connection selection, Dapier grant or machine
 * credential).
 */

import { createHash } from 'node:crypto';

import { DTC_EVENT_PAGE_FORMAT, dtcEventPageUrlFromText, type CardEventLink } from './eventLinks';
import { lumaUrlFromText } from './lumaEvents';

import {
  CREDENTIAL_OPERATOR_HINT,
  DAPIER_AGENT,
  DAPIER_BASE_URL,
  CONNECTION_OPERATOR_HINT,
  dapierTokenProblem,
  readDapierCredential,
  PUBLIC_DTC_EVENTS_CALENDAR,
  resolveHoldGoogleCalendars,
} from './dapierBroker';

export interface HoldGoogleEvent {
  eventKey: string;
  summary: string;
  startIso: string;
  endIso: string;
  timeZone: string;
  description: string;
  /** Host-only links for Alexey's personal copy. */
  hostLinks?: HostCopyLinks;
  /** Private host entry belonging to the Card that owns this invitation. */
  hostEntryUid?: string;
  /** Zoom meeting room (confirmed invites). Never Google Meet. */
  location?: string;
  /** Emails invited when the hold confirms; proposals stay attendee-free. */
  attendees?: string[];
  /** Private organizer metadata binding calendar-accept polling to hold + generation. */
  extendedProperties?: { private?: Record<string, string> };
  /** Reset attendee responseStatus to needsAction on reschedule so prior accepts cannot carry over. */
  resetAttendeeResponses?: boolean;
  /** True when updating a reconciled pre-existing DataOps invitation: require matching stored provider IDs on every target calendar; never import, create, or delete. */
  preserveExistingIdentity?: boolean;
  /** True on silent metadata-only reconciliation (`event update`): verify live slot/attendees when preserving adopted identity and omit attendees/start/end when unchanged. */
  metadataOnly?: boolean;
}

export interface HoldGoogleDeps {
  fetchImpl?: typeof fetch;
  brokerUrl?: string;
  /** When set (via tests), skips Secrets Manager lookup. */
  credential?: string;
  agent?: string;
  connectionId?: string;
  calendarIds?: string[];
  /** Override Google sendUpdates on organizer cancellation (e.g. 'none' on tentative TTL expiry so no guest email is ever sent). */
  sendUpdates?: 'all' | 'none';
  /** Pinned clock for the owner-availability check (tests); defaults to the current day. */
  clock?: OwnerAvailabilityClock;
  /** Explicit cards time --allow-busy-day: book over owner calendar conflicts for this one write. */
  allowBusyDay?: boolean;
  /** `cards time --listing-only`: a public event Card writes only its attendee-free, Zoom-free listing entries (no host invite, no Zoom meeting). */
  listingOnly?: boolean;
  /** Explicit cards time --dedicated-zoom: replace a legacy shared Zoom room with the event's own meeting at the same slot. */
  dedicatedZoom?: boolean;
}

export type HoldGoogleResult =
  | { state: 'synced'; eventIds: Record<string, string> }
  | { state: 'deferred'; reason: string; eventIds: Record<string, string> };

let fetcher: typeof fetch = fetch;

export function setHoldGoogleFetchForTests(value: typeof fetch | undefined): void {
  if (value) fetcher = value;
}

/** The fetch every calendar-side call goes through (tests swap it); Zoom calls share it. */
export function currentCalendarFetch(): typeof fetch {
  return fetcher;
}

async function accessToken(deps: HoldGoogleDeps): Promise<{ token: string } | { problem: string }> {
  const {
    brokerUrl = DAPIER_BASE_URL,
    agent = DAPIER_AGENT,
    connectionId = '',
  } = deps;

  if (!connectionId.trim()) return { problem: `No Dapier calendar connection selected. ${CONNECTION_OPERATOR_HINT}` };

  let credential = deps.credential;
  let problem: string | undefined;
  if (!credential) {
    const resolved = await readDapierCredential(undefined);
    credential = resolved.credential;
    problem = resolved.problem;
  }
  if (!credential) {
    const base = problem || `No calendar broker credential in this environment. ${CREDENTIAL_OPERATOR_HINT}`;
    const withHint = base.includes('Through Dapier') ? base : `${base} ${CREDENTIAL_OPERATOR_HINT}`;
    return { problem: `${withHint} (hold stored; Google leg deferred)` };
  }

  const run = deps.fetchImpl || fetcher;
  let tokenRes: Response;
  try {
    tokenRes = await run(`${brokerUrl.replace(/\/$/, '')}/api/agent/token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ connection_id: connectionId, agent }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return { problem: 'the calendar broker could not be reached' };
  }
  if (!tokenRes.ok) return { problem: dapierTokenProblem(tokenRes.status, connectionId, agent) };
  let data: { access_token?: string };
  try { data = await tokenRes.json() as { access_token?: string }; }
  catch { return { problem: 'the calendar broker returned an invalid token response' }; }
  if (!data.access_token) return { problem: 'the calendar broker returned no access token' };
  return { token: data.access_token };
}

async function googleFetch(deps: HoldGoogleDeps, url: string, init: RequestInit): Promise<Response> {
  const run = deps.fetchImpl || fetcher;
  return run(url, init);
}

/** Orin owns the event; SOP target calendars contain copies of that same event. */
export const HOLD_ORGANIZER = 'orin@datatalks.club';
const GOOGLE = 'https://www.googleapis.com/calendar/v3';
const USERINFO = 'https://www.googleapis.com/oauth2/v3/userinfo';
const eventsUrl = (calendar: string) => `${GOOGLE}/calendars/${encodeURIComponent(calendar)}/events`;

/** The stable identity of every Google copy DataOps writes for one event key. */
export function holdEventUid(eventKey: string): string {
  return `${createHash('sha256').update(eventKey).digest('hex')}@google.com`;
}

/** Bounds for Google error text surfaced in googleSync.reason (secret-free: body only, never headers/tokens). */
export const GOOGLE_ERROR_MESSAGE_LIMIT = 200;
const GOOGLE_ERROR_BODY_LIMIT = 4096;

/**
 * Summarize a Google Calendar error response for googleSync.reason: HTTP
 * status plus the JSON error body's `error.message` / `errors[].reason`,
 * bounded in length. Only the response body is read — no request headers,
 * tokens, or payloads are ever included.
 */
export function googleErrorDetail(status: number, bodyText: string): string {
  let message = '';
  let reason = '';
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: unknown; errors?: unknown } };
    const err = parsed?.error;
    if (typeof err?.message === 'string') message = err.message.trim();
    const errors = Array.isArray(err?.errors) ? (err.errors as Array<{ reason?: unknown; message?: unknown }>) : [];
    const first = errors.find((e) => typeof e?.reason === 'string' || typeof e?.message === 'string');
    if (typeof first?.reason === 'string') reason = first.reason.trim();
    if (!message && typeof first?.message === 'string') message = first.message.trim();
  } catch {
    // Non-JSON body: status only.
  }
  const prefix = `Google Calendar returned HTTP ${status}`;
  const detail = [message, reason].filter(Boolean).join(' — ').slice(0, GOOGLE_ERROR_MESSAGE_LIMIT);
  return detail ? `${prefix}: ${detail}` : prefix;
}

async function readBodyText(response: Response, limit: number): Promise<string> {
  try {
    return (await response.text()).slice(0, limit);
  } catch {
    return '';
  }
}

function eventBody(event: HoldGoogleEvent) {
  return {
    summary: event.summary,
    description: event.description,
    location: event.location || '',
    guestsCanModify: true,
    attendees: (event.attendees || []).map((email) =>
      event.resetAttendeeResponses ? { email, responseStatus: 'needsAction' } : { email },
    ),
    start: { dateTime: event.startIso, timeZone: event.timeZone },
    end: { dateTime: event.endIso, timeZone: event.timeZone },
    ...(event.extendedProperties ? { extendedProperties: event.extendedProperties } : {}),
  };
}

async function syncEvents(
  event: HoldGoogleEvent,
  deps: HoldGoogleDeps,
  existing: Record<string, string>,
): Promise<HoldGoogleResult> {
  const eventIds = { ...existing };
  const deferred = (reason: string): HoldGoogleResult => ({ state: 'deferred', reason, eventIds });
  const calendars = resolveHoldGoogleCalendars(deps.calendarIds);
  if (calendars.includes(PUBLIC_DTC_EVENTS_CALENDAR) || eventIds[PUBLIC_DTC_EVENTS_CALENDAR]) {
    return deferred('Guest invites and holds cannot be written to the public DTC events calendar.');
  }
  if (event.metadataOnly && deps.sendUpdates && deps.sendUpdates !== 'none') {
    return deferred('Silent metadata updates cannot send calendar notifications.');
  }
  if (event.preserveExistingIdentity) {
    const targetCalendars = [HOLD_ORGANIZER, ...calendars];
    if (
      targetCalendars.some((cal) => !eventIds[cal]) ||
      Object.keys(eventIds).some((cal) => !targetCalendars.includes(cal))
    ) {
      return deferred('Google event organizer or identity does not match the Orin invitation.');
    }
  }
  const resolved = await accessToken(deps);
  if ('problem' in resolved) return deferred(resolved.problem);
  const headers = { Authorization: `Bearer ${resolved.token}`, 'Content-Type': 'application/json' };
  async function request(url: string, method = 'GET', body?: unknown): Promise<any> {
    const response = await googleFetch(deps, url, {
      method, headers, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      // Bounded body only on errors; success bodies are parsed whole so a
      // large recovery listing is never truncated mid-JSON.
      throw new Error(googleErrorDetail(response.status, await readBodyText(response, GOOGLE_ERROR_BODY_LIMIT)));
    }
    try {
      return await response.json();
    } catch {
      throw new Error('Google Calendar returned an unreadable response; retry the hold after checking the Orin connection.');
    }
  }
  /** Whether `request` failed with that HTTP status (it names the status first in its message). */
  const httpStatusIs = (error: unknown, status: number): boolean =>
    error instanceof Error && error.message.startsWith(`Google Calendar returned HTTP ${status}`);
  /** The stored personal copy as Google has it now; undefined once Google deleted it (404/410). */
  const readStoredCopy = async (calendar: string, eventId: string): Promise<any> => {
    try {
      return await request(`${eventsUrl(calendar)}/${encodeURIComponent(eventId)}`);
    } catch (error) {
      if (httpStatusIs(error, 404) || httpStatusIs(error, 410)) return undefined;
      throw error;
    }
  };
  /** Delete a copy silently. A copy Google deleted already answers 404 or 410, which counts as dropped. */
  const dropCopy = async (calendar: string, eventId: string): Promise<void> => {
    const dropped = await googleFetch(deps, `${eventsUrl(calendar)}/${encodeURIComponent(eventId)}?sendUpdates=none`,
      { method: 'DELETE', headers, signal: AbortSignal.timeout(15000) });
    if (!dropped.ok && dropped.status !== 404 && dropped.status !== 410) {
      throw new Error(googleErrorDetail(dropped.status, await readBodyText(dropped, GOOGLE_ERROR_BODY_LIMIT)));
    }
  };
  try {
    // Fail before writing anything with a token for the wrong Google identity.
    const account = await request(`${GOOGLE}/calendars/primary`);
    if (account.id?.toLowerCase() !== HOLD_ORGANIZER) {
      return deferred('Calendar invitations require the Orin Google Calendar connection. Select it in calendar settings.');
    }
    const calendars = resolveHoldGoogleCalendars(deps.calendarIds);
    if (calendars.includes('primary') || calendars.includes(HOLD_ORGANIZER)) {
      return deferred('Hold calendars must name personal calendars explicitly; primary is the Orin organizer calendar.');
    }
    await assertOwnerAvailable(undefined, event.startIso, event.endIso, eventIds, deps.clock, deps.allowBusyDay === true, event.hostEntryUid);
    // Stable opaque UID enables recovery after partial writes without leaking the hold id.
    const uid = holdEventUid(event.eventKey);
    const normNonOrganizerEmails = (values: string[]) =>
      [...new Set(values.map((v) => v.trim().toLowerCase()).filter((v) => v && v !== HOLD_ORGANIZER))].sort();
    const desiredNonOrganizerGuests = normNonOrganizerEmails(event.attendees || []);
    const body = eventBody(event);
    const { attendees, guestsCanModify, ...copyBody } = body;
    const liveByCalendar = new Map<string, any>();
    let organizer: any;
    for (const calendar of [HOLD_ORGANIZER, ...calendars]) {
      let current: any;
      /** A stored personal copy Google no longer has: `stub` while its cancelled stub is still there, else deleted (404/410). */
      let goneCopy: { eventId: string; stub: boolean } | undefined;
      if (event.preserveExistingIdentity) {
        const stored = await readStoredCopy(calendar, eventIds[calendar]);
        if (
          !stored ||
          stored.id !== eventIds[calendar] ||
          stored.status === 'cancelled' ||
          stored.organizer?.email?.toLowerCase() !== HOLD_ORGANIZER ||
          stored.iCalUID !== uid
        ) {
          throw new Error('Google event organizer or identity does not match the Orin invitation.');
        }
        if (event.metadataOnly) {
          const sameSlot =
            Date.parse(stored.start?.dateTime || '') === Date.parse(event.startIso) &&
            Date.parse(stored.end?.dateTime || '') === Date.parse(event.endIso);
          if (!sameSlot) {
            throw new Error('Google event organizer or identity does not match the Orin invitation.');
          }
          if (calendar === HOLD_ORGANIZER) {
            const liveGuests = normNonOrganizerEmails(
              (stored.attendees || []).map((a: any) => String(a?.email || '')),
            );
            if (JSON.stringify(liveGuests) !== JSON.stringify(desiredNonOrganizerGuests)) {
              throw new Error('Google event organizer or identity does not match the Orin invitation.');
            }
          }
        }
        current = stored;
      } else if (eventIds[calendar]) {
        // The organizer event is the invitation itself: cancelled or missing,
        // the sync still defers on it. A personal copy Google cancelled or
        // deleted is recovered below on the same iCalUID, so one dead copy no
        // longer defers the organizer invitation with it.
        if (calendar === HOLD_ORGANIZER) {
          current = await request(`${eventsUrl(calendar)}/${encodeURIComponent(eventIds[calendar])}`);
        } else {
          const stored = await readStoredCopy(calendar, eventIds[calendar]);
          if (stored?.status === 'cancelled') goneCopy = { eventId: eventIds[calendar], stub: true };
          else if (stored) current = stored;
          else goneCopy = { eventId: eventIds[calendar], stub: false };
        }
      }
      if (!current) {
        const found = await request(`${eventsUrl(calendar)}?iCalUID=${encodeURIComponent(uid)}`);
        const matches = (found.items || []).filter((item: any) => item.status !== 'cancelled');
        if (matches.length > 1) throw new Error('Google event identity has multiple calendar copies; reconcile before sending.');
        current = matches[0];
      }
      if (!current) {
        // Google documents importing matching UIDs on organizer and attendee
        // calendars to show copies regardless of invitation auto-add settings.
        // Imports send no email. Only the organizer PATCH below sends the invite.
        // Google only accepts an import when the calendar owner is the
        // organizer or an attendee: the Orin organizer owns none of the copy
        // calendars, so each copy imports its own target calendar as the sole
        // attendee (imports send no email). The copy PATCH below omits
        // attendees, so no real guests are ever added or emailed — each copy
        // simply retains its own calendar as attendee. Note the personal copy
        // address doubles as a required guest on the organizer invite
        // (HOLD_REQUIRED_ATTENDEES); that overlap is intentional, not a copy
        // leak. The organizer import stays attendee-free: the organizer PATCH
        // below is the single guest invitation (sendUpdates=all), and a retry
        // after a lost invite response must find a silent organizer block.
        const isCopy = calendar !== HOLD_ORGANIZER;
        // Google names an imported event after the local part of an
        // "@google.com" iCalUID, so the re-import lands on the gone copy's
        // id. A cancelled stub still holds that id: it is already gone, and
        // the delete is silent, so it is dropped first.
        if (goneCopy?.stub) await dropCopy(calendar, goneCopy.eventId);
        try {
          current = await request(`${eventsUrl(calendar)}/import`, 'POST', {
            ...body,
            attendees: isCopy ? [{ email: calendar }] : [],
            iCalUID: uid,
            organizer: { email: HOLD_ORGANIZER },
          });
        } catch (error) {
          // Google can still hold the id and refuse the re-import as a
          // duplicate, answering "use the update method": the stored copy is
          // restored in place instead, silently.
          if (!goneCopy || !httpStatusIs(error, 409)) throw error;
          current = await request(`${eventsUrl(calendar)}/${encodeURIComponent(goneCopy.eventId)}?sendUpdates=none`,
            'PATCH', { ...copyBody, status: 'confirmed' });
          if (current.iCalUID !== uid || current.organizer?.email?.toLowerCase() !== HOLD_ORGANIZER) {
            // Not the invitation after all: leave the copy gone rather than a
            // foreign live event on the invitation's id.
            await dropCopy(calendar, goneCopy.eventId);
            throw new Error('Google Calendar refused to re-import the stored copy and did not restore it as the invitation; reconcile the copy before sending.');
          }
        }
      }
      if (!current.id || current.status === 'cancelled' || current.organizer?.email?.toLowerCase() !== HOLD_ORGANIZER || current.iCalUID !== uid) {
        throw new Error('Google event organizer or identity does not match the Orin invitation.');
      }
      eventIds[calendar] = current.id;
      liveByCalendar.set(calendar, current);
      if (calendar === HOLD_ORGANIZER) organizer = current;
    }
    const liveOrganizerGuests = normNonOrganizerEmails(
      (organizer.attendees || []).map((a: any) => String(a?.email || '')),
    );
    const organizerAttendeesUnchanged =
      !event.resetAttendeeResponses &&
      JSON.stringify(liveOrganizerGuests) === JSON.stringify(desiredNonOrganizerGuests);
    // Update organizer last, once both target blocks exist. On a retry after
    // an uncertain response, compare the live event before sending updates.
    for (const calendar of [...calendars, HOLD_ORGANIZER]) {
      const isOrganizer = calendar === HOLD_ORGANIZER;
      const liveCurrent = liveByCalendar.get(calendar);
      const url = `${eventsUrl(calendar)}/${encodeURIComponent(eventIds[calendar])}`;
      const sameInvite = isOrganizer && Object.entries(body).every(([key, value]) => {
        if (key === 'attendees') {
          if (event.resetAttendeeResponses && (organizer.attendees || []).some((a: any) => a.responseStatus && a.responseStatus !== 'needsAction')) {
            return false;
          }
          return organizerAttendeesUnchanged;
        }
        if (key === 'start' || key === 'end') {
          return Date.parse(organizer[key]?.dateTime) === Date.parse((value as { dateTime: string }).dateTime) &&
            organizer[key]?.timeZone === event.timeZone;
        }
        if (key === 'location' || key === 'description') return (organizer[key] || '') === value;
        if (key === 'extendedProperties') {
          return JSON.stringify(organizer.extendedProperties?.private || {}) === JSON.stringify(event.extendedProperties?.private || {});
        }
        return JSON.stringify(organizer[key]) === JSON.stringify(value);
      });
      if (sameInvite) continue;
      const organizerUpdates = deps.sendUpdates ?? (event.attendees?.length ? 'all' : 'none');
      const sameLiveSlot =
        event.metadataOnly === true &&
        Boolean(liveCurrent) &&
        Date.parse(liveCurrent.start?.dateTime || '') === Date.parse(event.startIso) &&
        Date.parse(liveCurrent.end?.dateTime || '') === Date.parse(event.endIso) &&
        (!liveCurrent.start?.timeZone || liveCurrent.start.timeZone === event.timeZone) &&
        (!liveCurrent.end?.timeZone || liveCurrent.end.timeZone === event.timeZone);
      const patchBody: Record<string, unknown> = isOrganizer ? { ...body } : { ...copyBody };
      if (!isOrganizer) {
        const description = privateHostDescription(event.description, calendar, liveCurrent.attendees || [], event.hostLinks);
        if (description) {
          patchBody.description = description;
          patchBody.visibility = 'private';
        }
      }
      if (isOrganizer && organizerAttendeesUnchanged) {
        delete patchBody.attendees;
      }
      if (sameLiveSlot) {
        delete patchBody.start;
        delete patchBody.end;
      }
      await request(`${url}${isOrganizer ? `?sendUpdates=${organizerUpdates}` : '?sendUpdates=none'}`,
        'PATCH', patchBody);
    }
    return { state: 'synced', eventIds };
  } catch (error) {
    if (error instanceof OwnerAvailabilityError) throw error;
    const reason = error instanceof Error && error.message.startsWith('Google ')
      ? error.message : 'Google Calendar sync could not complete; retry the hold after checking the Orin connection.';
    return deferred(reason);
  }
}

export async function createHoldGoogleEvents(event: HoldGoogleEvent, deps: HoldGoogleDeps): Promise<HoldGoogleResult> {
  return syncEvents(event, deps, {});
}

export async function updateHoldGoogleEvents(
  eventIds: Record<string, string>, event: HoldGoogleEvent, deps: HoldGoogleDeps,
): Promise<HoldGoogleResult> {
  // Existing independent calendar events must be reconciled explicitly, never
  // emailed from a personal organizer or silently duplicated under Orin.
  if (Object.keys(eventIds).length && !eventIds[HOLD_ORGANIZER]) {
    return { state: 'deferred', eventIds, reason: 'Existing Google blocks require organizer reconciliation before sending an Orin invite.' };
  }
  return syncEvents(event, deps, eventIds);
}

export interface PublicCalendarEvent {
  eventKey: string;
  summary: string;
  subtitle?: string;
  /** Host-only links for Alexey's personal copy of a public event. */
  hostLinks?: HostCopyLinks;
  startIso: string;
  endIso: string;
  timeZone: string;
  /** The registration link: the DTC site Event page, or a legacy Card's Luma event. */
  eventLink: CardEventLink;
}

const YOUTUBE_STREAM_URL = 'https://www.youtube.com/datatalksclub';
const PRIVATE_DETAIL_PATTERN = new RegExp(
  `zoom\\.us|ops\\.dtcdev\\.click|conferenceData|passcode|${HOST_STREAM_CONTROL_PATH.source}|${HOST_LINE.source}`, 'i',
);

/** The registration link, re-checked at the Google boundary before it is sent. */
function eventRegistrationUrl(link: CardEventLink): string | null {
  if (link.source === 'event-page') return dtcEventPageUrlFromText(link.url);
  return lumaUrlFromText(link.url) ? link.url : null;
}

/** The public-safe body shared by the DTC events entry and its personal copies. */
function publicEventBodyParts(event: PublicCalendarEvent, registrationUrl: string): { subtitle: string; description: string } {
  const subtitle = event.subtitle?.trim() || '';
  const linkLine = event.eventLink.source === 'event-page' ? `Register: ${registrationUrl}` : `Luma: ${registrationUrl}`;
  const description = [subtitle, `Stream: ${YOUTUBE_STREAM_URL}`, linkLine].filter(Boolean).join('\n');
  return { subtitle, description };
}

function containsRegistrationUrl(description: string, source: CardEventLink['source'], registrationUrl: string): boolean {
  if (source === 'luma') return description.includes(registrationUrl);
  // An existing Google entry may still contain the pre-cutover hostname.
  const links = description.match(/https:\/\/[^\s<>"']+/g) || [];
  return links.some((link) => dtcEventPageUrlFromText(link) === registrationUrl);
}

/**
 * Combine independent Google legs (public DTC events entry + silent personal
 * copies) into one result: synced only when every leg synced, otherwise
 * deferred with the joined reasons while the written legs stay recorded.
 */
export function mergeHoldGoogleResults(...results: HoldGoogleResult[]): HoldGoogleResult {
  const eventIds = Object.assign({}, ...results.map((result) => result.eventIds));
  const reasons = results
    .filter((result): result is Extract<HoldGoogleResult, { state: 'deferred' }> => result.state === 'deferred')
    .map((result) => result.reason);
  return reasons.length
    ? { state: 'deferred', reason: reasons.join(' '), eventIds }
    : { state: 'synced', eventIds };
}

/**
 * Public event copy rules. This path writes one standalone event owned by the
 * public calendar, without attendees or conference data. Existing manual SOP
 * entries are adopted by matching title, time and registration URL before insertion.
 * A recorded entry id is updated in place, so a rerun or a move never leaves
 * the previous entry behind.
 */
export async function syncPublicCalendarEntry(
  event: PublicCalendarEvent,
  deps: HoldGoogleDeps,
  existing: Record<string, string> = {},
): Promise<HoldGoogleResult> {
  const eventIds = { ...existing };
  const deferred = (reason: string): HoldGoogleResult => ({ state: 'deferred', reason, eventIds });
  const registrationUrl = eventRegistrationUrl(event.eventLink);
  if (!registrationUrl) {
    return deferred(`Public calendar entries require the DTC site Event page (${DTC_EVENT_PAGE_FORMAT}) or a legacy Luma event URL.`);
  }
  const { subtitle, description } = publicEventBodyParts(event, registrationUrl);
  if (PRIVATE_DETAIL_PATTERN.test(subtitle)) {
    return deferred('Public calendar subtitle contains private meeting or document details.');
  }
  const resolved = await accessToken(deps);
  if ('problem' in resolved) return deferred(resolved.problem);
  const headers = { Authorization: `Bearer ${resolved.token}`, 'Content-Type': 'application/json' };
  const url = eventsUrl(PUBLIC_DTC_EVENTS_CALENDAR);
  async function request(target: string, method = 'GET', body?: unknown): Promise<any> {
    const response = await googleFetch(deps, target, {
      method, headers, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(googleErrorDetail(response.status, await readBodyText(response, GOOGLE_ERROR_BODY_LIMIT)));
    try { return await response.json(); }
    catch { throw new Error('Google Calendar returned an unreadable response.'); }
  }
  try {
    const account = await request(`${GOOGLE}/calendars/primary`);
    if (account.id?.toLowerCase() !== HOLD_ORGANIZER) {
      return deferred('Public event sync requires the Orin Google Calendar connection.');
    }
  } catch {
    return deferred('Google Calendar public event sync could not verify the Orin connection.');
  }
  const start = { dateTime: event.startIso, timeZone: event.timeZone };
  const end = { dateTime: event.endIso, timeZone: event.timeZone };
  const dataopsEventKey = createHash('sha256').update(event.eventKey).digest('hex');
  const body = {
    summary: event.summary,
    description,
    location: YOUTUBE_STREAM_URL,
    start,
    end,
    extendedProperties: { private: { dataopsEventKey } },
  };
  if (PRIVATE_DETAIL_PATTERN.test(body.description)) {
    return deferred('Public calendar entry contains private meeting or document details.');
  }
  // Attendees or private meeting details never belong on a public entry.
  const unsafe = (event: any) => Boolean(event && (event.attendees?.length || event.conferenceData
    || /zoom\.us|ops\.dtcdev\.click/i.test(`${event.description || ''}\n${event.location || ''}`)));
  try {
    let current: any;
    if (eventIds[PUBLIC_DTC_EVENTS_CALENDAR]) {
      try { current = await request(`${url}/${encodeURIComponent(eventIds[PUBLIC_DTC_EVENTS_CALENDAR])}`); }
      catch (error) {
        if (!(error instanceof Error) || !/HTTP (404|410)/.test(error.message)) throw error;
      }
      // Gone, cancelled, or not a standalone entry: a recorded id may point at
      // a legacy attendee copy of the guest invite, which is never reused or
      // edited, so the entry below is matched or created as if none was recorded.
      if (current?.status === 'cancelled' || unsafe(current)) current = undefined;
    }
    if (!current) {
      const found = await request(`${url}?timeMin=${encodeURIComponent(event.startIso)}&timeMax=${encodeURIComponent(event.endIso)}&singleEvents=true&maxResults=250`);
      const matches = (found.items || []).filter((item: any) =>
        item.status !== 'cancelled' && item.summary === event.summary &&
        Date.parse(item.start?.dateTime || '') === Date.parse(event.startIso) &&
        Date.parse(item.end?.dateTime || '') === Date.parse(event.endIso) &&
        item.location === body.location &&
        containsRegistrationUrl(String(item.description || ''), event.eventLink.source, registrationUrl),
      );
      if (matches.length > 1) return deferred('Multiple matching public event entries exist; reconcile them before syncing.');
      current = matches[0];
    }
    if (unsafe(current)) {
      return deferred('The public calendar event has attendees or private meeting details; it was left untouched.');
    }
    const saved = current?.id
      ? await request(`${url}/${encodeURIComponent(current.id)}?sendUpdates=none`, 'PATCH', body)
      : await request(`${url}?sendUpdates=none`, 'POST', body);
    if (!saved.id) return deferred('Google Calendar did not return the public event id.');
    eventIds[PUBLIC_DTC_EVENTS_CALENDAR] = saved.id;
    return { state: 'synced', eventIds };
  } catch {
    return deferred('Google Calendar public event sync could not complete; retry after checking the Orin connection.');
  }
}

/**
 * Silent personal copies of a public event. The SOP outcome for every
 * DataTalks.Club live event (course Q&A and Launch included) is one entry on
 * the DTC events calendar, orin@datatalks.club and Alexey's personal calendar.
 * The public leg is `syncPublicCalendarEntry`; this adds the same content as
 * organizer + personal hold copies: attendee-free, Zoom-free, and silent —
 * imports send no email and with no attendees the organizer PATCH keeps
 * `sendUpdates=none`, so nobody is ever invited or notified. The event page
 * itself is published upstream (`dtc events create` on the DTC site); this
 * path only mirrors the Card's existing registration link.
 */
export async function syncSilentGoogleCopies(
  event: PublicCalendarEvent,
  deps: HoldGoogleDeps,
  existing: Record<string, string> = {},
): Promise<HoldGoogleResult> {
  const registrationUrl = eventRegistrationUrl(event.eventLink);
  if (!registrationUrl) {
    return { state: 'deferred', reason: `Personal copies of a public event require the DTC site Event page (${DTC_EVENT_PAGE_FORMAT}) or a legacy Luma event URL.`, eventIds: { ...existing } };
  }
  const { subtitle, description } = publicEventBodyParts(event, registrationUrl);
  if (PRIVATE_DETAIL_PATTERN.test(`${subtitle}\n${description}`)) {
    return { state: 'deferred', reason: 'Personal copies of a public event cannot contain private meeting or document details.', eventIds: { ...existing } };
  }
  return syncEvents({
    eventKey: event.eventKey,
    summary: event.summary,
    description,
    location: YOUTUBE_STREAM_URL,
    ...(event.hostLinks ? { hostLinks: event.hostLinks } : {}),
    startIso: event.startIso,
    endIso: event.endIso,
    timeZone: event.timeZone,
  }, deps, existing);
}

/** Cancel each copy; only the organizer sends cancellation notifications. */
export async function deleteHoldGoogleEvents(
  eventIds: Record<string, string>, deps: HoldGoogleDeps,
): Promise<HoldGoogleResult> {
  if (!Object.keys(eventIds).length) return { state: 'synced', eventIds };
  if (eventIds[PUBLIC_DTC_EVENTS_CALENDAR]) {
    return { state: 'deferred', reason: 'Public calendar entries are managed separately from holds and guest invites.', eventIds };
  }
  const resolved = await accessToken(deps);
  if ('problem' in resolved) return { state: 'deferred', reason: resolved.problem, eventIds };
  try {
    const organizerUpdates = deps.sendUpdates ?? 'all';
    for (const [calendar, id] of Object.entries(eventIds).sort(([a], [b]) =>
      Number(a === HOLD_ORGANIZER) - Number(b === HOLD_ORGANIZER))) {
      const res = await googleFetch(deps,
        `${eventsUrl(calendar)}/${encodeURIComponent(id)}${calendar === HOLD_ORGANIZER ? `?sendUpdates=${organizerUpdates}` : '?sendUpdates=none'}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${resolved.token}` }, signal: AbortSignal.timeout(15000) });
      if (!res.ok && res.status !== 404 && res.status !== 410) {
        return { state: 'deferred', reason: googleErrorDetail(res.status, await readBodyText(res, GOOGLE_ERROR_BODY_LIMIT)), eventIds };
      }
    }
    return { state: 'synced', eventIds };
  } catch {
    return { state: 'deferred', reason: 'Google Calendar cancellation could not complete.', eventIds };
  }
}

export interface LiveGoogleEvent {
  id: string;
  status?: string;
  iCalUID?: string;
  summary?: string;
  description?: string;
  visibility?: string;
  location?: string;
  organizer?: { email?: string };
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  extendedProperties?: { private?: Record<string, string> };
  attendees?: Array<{ email?: string; responseStatus?: string }>;
  reminders?: { useDefault?: boolean; overrides?: unknown[] };
  etag?: string;
}

export type GoogleEventFetch =
  | { state: 'ok'; event: LiveGoogleEvent }
  | { state: 'gone' }
  | { state: 'deferred'; reason: string };

/** Read several live Google events with one broker token: `gone` covers 404/410 and `cancelled`. */
export async function fetchGoogleEvents(
  targets: Array<{ eventId: string; calendar: string }>,
  deps: HoldGoogleDeps,
): Promise<GoogleEventFetch[]> {
  const resolved = await accessToken(deps);
  if ('problem' in resolved) return targets.map(() => ({ state: 'deferred', reason: resolved.problem }));
  const headers = { Authorization: `Bearer ${resolved.token}`, 'Content-Type': 'application/json' };
  return Promise.all(targets.map(async ({ eventId, calendar }): Promise<GoogleEventFetch> => {
    try {
      const url = `${eventsUrl(calendar)}/${encodeURIComponent(eventId)}`;
      const response = await googleFetch(deps, url, { headers, signal: AbortSignal.timeout(15000) });
      if (response.status === 404 || response.status === 410) return { state: 'gone' };
      if (!response.ok) {
        return { state: 'deferred', reason: googleErrorDetail(response.status, await readBodyText(response, GOOGLE_ERROR_BODY_LIMIT)) };
      }
      const event = (await response.json()) as LiveGoogleEvent;
      if (event.status === 'cancelled') return { state: 'gone' };
      return { state: 'ok', event };
    } catch {
      return { state: 'deferred', reason: `Google Calendar event could not be read from ${calendar}.` };
    }
  }));
}

/**
 * The account a write must go out as, or the reason the selected connection
 * is not that account's. It is the primary calendar's id; a connection that
 * holds event scopes alone (the host's own) may not read it, Google answers
 * 403, and the account is then the email OAuth's userinfo returns.
 */
async function connectionProblem(deps: HoldGoogleDeps, token: string, account: string): Promise<string | undefined> {
  const headers = { Authorization: `Bearer ${token}` };
  try {
    let id: unknown;
    const primary = await googleFetch(deps, `${GOOGLE}/calendars/primary`, { headers, signal: AbortSignal.timeout(15000) });
    if (primary.ok) id = (await primary.json()).id;
    else {
      if (primary.status !== 403) return `Google Calendar answered HTTP ${primary.status} for the selected calendar connection's account.`;
      const userinfo = await googleFetch(deps, USERINFO, { headers, signal: AbortSignal.timeout(15000) });
      if (!userinfo.ok) return `Google answered HTTP ${userinfo.status} for the selected calendar connection's account.`;
      id = (await userinfo.json()).email;
    }
    if (String(id || '').toLowerCase() !== account) {
      return account === HOLD_ORGANIZER
        ? 'Calendar invitations require the Orin Google Calendar connection. Select it in calendar settings.'
        : `A write for ${account} requires the Google Calendar connection of that account.`;
    }
  } catch {
    return "Google Calendar could not read the selected calendar connection's account.";
  }
  return undefined;
}

/** A silent rewrite of one entry on a personal calendar. */
export interface GoogleCopyPatch {
  description: string;
  visibility: 'private';
  summary?: string;
  start?: { dateTime: string; timeZone: string };
  end?: { dateTime: string; timeZone: string };
  reminders?: { useDefault: false; overrides: [] };
}

/**
 * Rewrite the description of one personal copy silently. It never touches the
 * organizer invitation, sends no notification, and goes out only through the
 * Orin connection every DataOps calendar write uses.
 */
export async function patchGoogleEventCopy(
  calendar: string, eventId: string, patch: GoogleCopyPatch,
  expectedEtag: string | undefined, deps: HoldGoogleDeps, account: string = HOLD_ORGANIZER,
): Promise<GoogleEventFetch> {
  const resolved = await accessToken(deps);
  if ('problem' in resolved) return { state: 'deferred', reason: resolved.problem };
  const problem = await connectionProblem(deps, resolved.token, account);
  if (problem) return { state: 'deferred', reason: problem };
  // The revision guard belongs to the event write alone: on any other read Google would answer 412.
  const headers: Record<string, string> = { Authorization: `Bearer ${resolved.token}`, 'Content-Type': 'application/json' };
  if (expectedEtag) headers['If-Match'] = expectedEtag;
  try {
    const response = await googleFetch(deps, `${eventsUrl(calendar)}/${encodeURIComponent(eventId)}?sendUpdates=none`,
      { method: 'PATCH', headers, body: JSON.stringify(patch), signal: AbortSignal.timeout(15000) });
    if (!response.ok) {
      return { state: 'deferred', reason: googleErrorDetail(response.status, await readBodyText(response, GOOGLE_ERROR_BODY_LIMIT)) };
    }
    return { state: 'ok', event: await response.json() as LiveGoogleEvent };
  } catch {
    return { state: 'deferred', reason: `Google Calendar event could not be updated on ${calendar}.` };
  }
}

/** The one live event of a calendar under an iCalendar UID DataOps wrote; `gone` when Google holds none. */
export async function findGoogleEventByUid(calendar: string, uid: string, deps: HoldGoogleDeps): Promise<GoogleEventFetch> {
  const resolved = await accessToken(deps);
  if ('problem' in resolved) return { state: 'deferred', reason: resolved.problem };
  try {
    const response = await googleFetch(deps, `${eventsUrl(calendar)}?iCalUID=${encodeURIComponent(uid)}`,
      { headers: { Authorization: `Bearer ${resolved.token}` }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) return { state: 'deferred', reason: googleErrorDetail(response.status, await readBodyText(response, GOOGLE_ERROR_BODY_LIMIT)) };
    const live = ((await response.json()) as { items?: LiveGoogleEvent[] }).items || [];
    const matches = live.filter(event => event.status !== 'cancelled');
    if (matches.length > 1) {
      return { state: 'deferred', reason: `Google Calendar holds more than one ${calendar} entry with the identity of the host entry; reconcile them first.` };
    }
    return matches[0] ? { state: 'ok', event: matches[0] } : { state: 'gone' };
  } catch {
    return { state: 'deferred', reason: `Google Calendar events could not be listed from ${calendar}.` };
  }
}

/** What the host's own entry says: its title, its description and its time. */
export interface HostEntryBody {
  summary: string;
  description: string;
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
}

/**
 * Import the host's own entry on the host calendar. It is a private event
 * under a DataOps identity whose only attendee and organizer is that calendar,
 * so it invites nobody and depends on no invitation. Imports send no email.
 * Reminders are the account's own: written through the host's own connection
 * (`account` = that calendar) the entry reminds nobody; through any other
 * connection the host's calendar reminds for it as for any other event.
 */
export async function importGoogleHostEntry(
  calendar: string, uid: string, body: HostEntryBody, deps: HoldGoogleDeps, account: string = HOLD_ORGANIZER,
): Promise<GoogleEventFetch> {
  const resolved = await accessToken(deps);
  if ('problem' in resolved) return { state: 'deferred', reason: resolved.problem };
  const problem = await connectionProblem(deps, resolved.token, account);
  if (problem) return { state: 'deferred', reason: problem };
  const headers: Record<string, string> = { Authorization: `Bearer ${resolved.token}`, 'Content-Type': 'application/json' };
  try {
    const response = await googleFetch(deps, `${eventsUrl(calendar)}/import`, {
      method: 'POST', headers, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        ...body, iCalUID: uid, organizer: { email: calendar }, attendees: [{ email: calendar }],
        guestsCanModify: false, anyoneCanAddSelf: false, visibility: 'private',
        reminders: { useDefault: false, overrides: [] },
        extendedProperties: { private: { dataopsHostEntry: uid } },
      }),
    });
    if (!response.ok) return { state: 'deferred', reason: googleErrorDetail(response.status, await readBodyText(response, GOOGLE_ERROR_BODY_LIMIT)) };
    return { state: 'ok', event: await response.json() as LiveGoogleEvent };
  } catch {
    return { state: 'deferred', reason: `Google Calendar could not create the host entry on ${calendar}.` };
  }
}

/** Delete one personal entry silently; a calendar that no longer holds it counts as deleted. */
export async function deleteGoogleEventCopy(calendar: string, eventId: string, deps: HoldGoogleDeps): Promise<GoogleEventFetch> {
  const resolved = await accessToken(deps);
  if ('problem' in resolved) return { state: 'deferred', reason: resolved.problem };
  try {
    const response = await googleFetch(deps, `${eventsUrl(calendar)}/${encodeURIComponent(eventId)}?sendUpdates=none`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${resolved.token}` }, signal: AbortSignal.timeout(15000) });
    if (!response.ok && response.status !== 404 && response.status !== 410) {
      return { state: 'deferred', reason: googleErrorDetail(response.status, await readBodyText(response, GOOGLE_ERROR_BODY_LIMIT)) };
    }
    return { state: 'gone' };
  } catch {
    return { state: 'deferred', reason: `Google Calendar event could not be deleted on ${calendar}.` };
  }
}

/** Read one live Google event: `gone` covers 404/410 and `cancelled`. */
export async function fetchGoogleEvent(
  eventId: string,
  calendar: string,
  deps: HoldGoogleDeps,
): Promise<GoogleEventFetch> {
  return (await fetchGoogleEvents([{ eventId, calendar }], deps))[0];
}

/** Add speakers only to the existing private organizer invitation. Never create
 * an event or write a public/personal calendar copy through this operation. */
export async function addPrivateInviteGuests(
  eventKey: string, eventId: string, guests: string[], deps: HoldGoogleDeps,
): Promise<{ added: string[]; attendees: string[] }> {
  if (guests.some(email => email.toLowerCase() === PUBLIC_DTC_EVENTS_CALENDAR)) throw new Error('The public events calendar cannot be invited as a guest.');
  const resolved = await accessToken(deps);
  if ('problem' in resolved) throw new Error(resolved.problem);
  const headers = { Authorization: `Bearer ${resolved.token}`, 'Content-Type': 'application/json' };
  const request = async (url: string, init: RequestInit = {}) => {
    const response = await googleFetch(deps, url, { ...init, headers: { ...headers, ...init.headers }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(googleErrorDetail(response.status, await readBodyText(response, GOOGLE_ERROR_BODY_LIMIT)));
    return response.json() as Promise<any>;
  };
  const account = await request(`${GOOGLE}/calendars/primary`);
  if (account.id?.toLowerCase() !== HOLD_ORGANIZER) throw new Error('Private invitations require the Orin Google Calendar connection.');
  const url = `${eventsUrl(HOLD_ORGANIZER)}/${encodeURIComponent(eventId)}`;
  const current = await request(url);
  const uid = holdEventUid(eventKey);
  if (current.id !== eventId || current.status === 'cancelled' || current.organizer?.email?.toLowerCase() !== HOLD_ORGANIZER
    || current.iCalUID !== uid || !/^https:\/\/[^/]*zoom\.us\//i.test(current.location || '')
    || !Array.isArray(current.attendees) || !current.attendees.length
    || current.attendees.some((a: any) => a.email?.toLowerCase() === PUBLIC_DTC_EVENTS_CALENDAR)) {
    throw new Error('The Card must own an existing private Zoom invitation; public or silent calendar entries cannot receive guests.');
  }
  const existing = new Set<string>(current.attendees.map((a: any) => String(a.email || '').toLowerCase()));
  const added = guests.filter(email => !existing.has(email));
  if (added.length) {
    if (!current.etag) throw new Error('Google did not return an event revision; cannot safely update attendees.');
    await request(`${url}?sendUpdates=all`, {
      method: 'PATCH', headers: { 'If-Match': current.etag },
      body: JSON.stringify({ attendees: [...current.attendees, ...added.map(email => ({ email }))] }),
    });
  }
  return { added, attendees: [...existing, ...added] };
}

/**
 * Which of these calendar events Google no longer has: 404/410, or an event
 * whose status is `cancelled`. Read-only; nothing is ever deleted here.
 */
export async function findGoneGoogleEvents(
  events: Array<{ calendar: string; eventId: string }>,
  deps: HoldGoogleDeps,
): Promise<{ state: 'ok'; gone: Array<{ calendar: string; eventId: string }> } | { state: 'deferred'; reason: string }> {
  if (!events.length) return { state: 'ok', gone: [] };
  const resolved = await accessToken(deps);
  if ('problem' in resolved) return { state: 'deferred', reason: resolved.problem };
  const headers = { Authorization: `Bearer ${resolved.token}` };
  const gone: Array<{ calendar: string; eventId: string }> = [];
  try {
    for (const event of events) {
      const response = await googleFetch(deps, `${eventsUrl(event.calendar)}/${encodeURIComponent(event.eventId)}`,
        { headers, signal: AbortSignal.timeout(15000) });
      if (response.status === 404 || response.status === 410) { gone.push(event); continue; }
      if (!response.ok) {
        return { state: 'deferred', reason: googleErrorDetail(response.status, await readBodyText(response, GOOGLE_ERROR_BODY_LIMIT)) };
      }
      const body = await response.json() as { status?: string };
      if (body.status === 'cancelled') gone.push(event);
    }
  } catch {
    return { state: 'deferred', reason: 'Google Calendar events could not be read.' };
  }
  return { state: 'ok', gone };
}
