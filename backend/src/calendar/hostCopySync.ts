import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { calendarInviteDeps } from '../db/calendarHolds';
import { getCardConsistent, listAllCards } from '../db/cards';
import { cardHostQnaLinks, hostQnaSource, resolveHostQnaLinks, type HostQnaLinks, type SiteQnaEvent } from '../qna/hostLinks';
import { getEventByPublicId } from '../sitePublish/siteClient';
import type { Card } from '../types';
import {
  deleteGoogleEventCopy, fetchGoogleEvent, findGoogleEventByUid, holdEventUid, importGoogleHostEntry, patchGoogleEventCopy,
  HOLD_ORGANIZER, type GoogleCopyPatch, type GoogleEventFetch, type HoldGoogleDeps, type HostEntryBody, type LiveGoogleEvent,
} from './holdGoogleSync';
import { fetchDapierConnections } from './ownerCalendarOverlay';
import {
  HOST_COPY_CALENDAR, hostCopyLines, hostCopyLinks, privateHostDescription, withoutHostCopyLines, type HostCopyLinks,
} from './hostStreamControl';

/**
 * The host's calendar entry of an event, carrying the links the host opens.
 *
 * Every invitation DataOps writes leaves a copy on the host's own calendar. A
 * copy with no other attendee takes the host lines itself: `cards time` writes
 * it with every host link the Card carries at that moment. The Q&A links
 * usually arrive later, when the event is published and its room is opened, so
 * this module brings that copy up to date: it reads the copy, rebuilds its
 * description from the Card as it is now, and rewrites only that copy,
 * silently.
 *
 * The copy of an invitation its guests also read has no description of its
 * own. Such an event gets a private entry of the host's own beside the
 * invitation, `<title> (host links)`: no attendee, no reminder, the
 * invitation's text plus the host lines. It follows the invitation's title and
 * time, and goes when the invitation is released or the last host link with it.
 * The organizer invitation, its guests and the public entry are never touched.
 */

export interface HostCopyDeps {
  calendar: HoldGoogleDeps;
  /** Reads the website's event; a Card with no Q&A link of its own takes the room the website reports. */
  siteEvent?: (publicId: number) => Promise<SiteQnaEvent | null>;
  /**
   * The host's own calendar connection, asked for when the host's own entry
   * is written. Reminders are the account's own: through this connection the
   * entry reminds nobody, through any other the host's calendar reminds for
   * it as for any other event.
   */
  own?: () => Promise<HoldGoogleDeps | undefined>;
}

/** The host's own connection when one is looked up; never fails the caller. */
async function ownConnection(deps: HostCopyDeps): Promise<HoldGoogleDeps | undefined> {
  return deps.own ? deps.own().catch(() => undefined) : undefined;
}

/** The host's own entry of a Card as Google holds it, read through the host's own connection or the selected one. */
async function findHostEntry(cardId: string, deps: HostCopyDeps): Promise<GoogleEventFetch> {
  const uid = hostEntryUid(cardId);
  const own = await ownConnection(deps);
  const found = own ? await findGoogleEventByUid(HOST_COPY_CALENDAR, uid, own) : undefined;
  // A read the host's own connection cannot make is made through the selected one.
  return found && found.state !== 'deferred' ? found : findGoogleEventByUid(HOST_COPY_CALENDAR, uid, deps.calendar);
}

export type HostCopyOutcome =
  | { state: 'synced'; eventId: string; changed: boolean; description: string; links?: HostQnaLinks; where: 'copy' | 'entry' }
  | { state: 'removed'; eventId: string }
  | { state: 'skipped'; reason: string }
  | { state: 'deferred'; eventId?: string; reason: string };

export type HostCopyPreview =
  | { state: 'planned' | 'current'; eventId: string; description: string; changed: boolean; links?: HostQnaLinks; where: 'copy' | 'entry' }
  | { state: 'removal'; eventId: string }
  | { state: 'skipped'; reason: string }
  | { state: 'deferred'; eventId?: string; reason: string };

/** The Card's own entry on the host calendar: its invitation's or its listing's, never one adopted by hand. */
export function hostCopyEventId(card: Pick<Card, 'eventTime' | 'calendarInvites'>): string | undefined {
  return card.eventTime?.googleEventIds?.[HOST_COPY_CALENDAR]
    || card.eventTime?.listing?.googleEventIds?.[HOST_COPY_CALENDAR]
    || (card.calendarInvites || []).find(invite => invite.calendar === HOST_COPY_CALENDAR && !invite.staleAt)?.eventId;
}

/** What on a Card the host's copy or entry follows: its Q&A links, its Event page and its time. */
export function hostCopySource(card: Card): string {
  return JSON.stringify([hostQnaSource(card), card.eventTime?.startIso, card.eventTime?.endIso]);
}

export type HostCopyPlan =
  /** The copy takes the host lines itself. */
  | { target: 'copy'; description: string; changed: boolean; links?: HostQnaLinks }
  /** The copy is one the guests read too: the host lines go to the host's own entry beside it. */
  | { target: 'entry'; entry: HostEntryBody; links?: HostQnaLinks }
  /** No host line is left on an event whose guests read its copy: an entry written earlier goes. */
  | { target: 'remove' }
  | { skip: string };

/**
 * What the host's calendar should show now. Only a copy DataOps wrote for this
 * Card can take host links, and only when no guest reads it. End Stream waits
 * for an approved event, as it does when the invitation itself is written.
 */
export function hostCopyPlan(
  card: Pick<Card, 'id' | 'title' | 'livestream' | 'status' | 'stage' | 'eventTime' | 'cardLinks' | 'references'>,
  live: LiveGoogleEvent,
  qna: HostQnaLinks | undefined = cardHostQnaLinks(card),
  now = new Date(),
): HostCopyPlan {
  // An event the Event lifecycle owns keeps the Google identity of its Card.
  const keys = [card.eventTime?.eventKey, card.eventTime?.listing?.eventKey, `card:${card.id}`].filter(Boolean) as string[];
  if (!live.iCalUID || !keys.some(key => holdEventUid(key) === live.iCalUID)) {
    return { skip: 'not a copy DataOps wrote for this Card' };
  }
  const location = (live.location || '').trim();
  const zoomUrl = /^https:\/\/[^/]*zoom\.us\//i.test(location) ? location : undefined;
  const all = hostCopyLinks(card, zoomUrl);
  const approved = !card.eventTime?.status || card.eventTime.status === 'approved';
  const links = { ...all, qna, streamUrl: approved ? all.streamUrl : undefined };
  const base = withoutHostCopyLines(live.description || '');
  const description = privateHostDescription(base, HOST_COPY_CALENDAR, live.attendees || [], links);
  if (description) {
    return { target: 'copy', description, changed: description !== (live.description || '') || live.visibility !== 'private', links: qna };
  }
  if (!(live.attendees || []).some(attendee => attendee.email?.toLowerCase() !== HOST_COPY_CALENDAR)) {
    return { skip: qna || all.streamUrl ? 'the copy is not independent of its guests' : 'the Card carries no host links' };
  }
  // The guests read this copy. Its own entry is written for an event still ahead only.
  if (Date.parse(card.eventTime?.endIso || '') <= now.getTime()) {
    return { skip: 'the invitation is shared with its guests and the event has ended' };
  }
  if (!hostCopyLines(links).length) return { target: 'remove' };
  return { target: 'entry', entry: hostEntryBody(card, live, base, links), links: qna };
}

/** The identity of the host's own entry of a Card: one per Card, whatever its invitation's. */
export const hostEntryUid = (cardId: string): string => holdEventUid(`card:${cardId}:host-entry`);

export const HOST_ENTRY_TITLE_SUFFIX = ' (host links)';

/** What the host's own entry says: the invitation as the host's calendar shows it, plus the host lines. */
function hostEntryBody(
  card: Pick<Card, 'title' | 'eventTime'>, live: LiveGoogleEvent, base: string, links: HostCopyLinks,
): HostEntryBody {
  const time = card.eventTime;
  const timeZone = live.start?.timeZone || time?.timeZone || 'UTC';
  return {
    summary: `${(live.summary || card.title || 'DataTalks.Club event').trim()}${HOST_ENTRY_TITLE_SUFFIX}`,
    description: privateHostDescription(base, HOST_COPY_CALENDAR, [{ email: HOST_COPY_CALENDAR }], links) || base,
    start: { dateTime: live.start?.dateTime || time?.startIso || '', timeZone },
    end: { dateTime: live.end?.dateTime || time?.endIso || '', timeZone },
  };
}

const sameText = (a: string, b: string) => a.replace(/\r\n/g, '\n').trimEnd() === b.replace(/\r\n/g, '\n').trimEnd();
const sameTime = (live: { dateTime?: string; timeZone?: string } | undefined, wanted: { dateTime: string; timeZone: string }) =>
  Date.parse(live?.dateTime || '') === Date.parse(wanted.dateTime) && (!live?.timeZone || live.timeZone === wanted.timeZone);

/** How the live host entry differs from what it should say; undefined when it already does. */
export function hostEntryPatch(live: LiveGoogleEvent, body: HostEntryBody): GoogleCopyPatch | undefined {
  const patch: GoogleCopyPatch = { description: body.description, visibility: 'private' };
  if ((live.summary || '').trim() !== body.summary) patch.summary = body.summary;
  if (!sameTime(live.start, body.start)) patch.start = body.start;
  if (!sameTime(live.end, body.end)) patch.end = body.end;
  if (live.reminders?.useDefault !== false) patch.reminders = { useDefault: false, overrides: [] };
  const same = sameText(live.description || '', body.description) && live.visibility === 'private'
    && !patch.summary && !patch.start && !patch.end && !patch.reminders;
  return same ? undefined : patch;
}

type Located =
  | { state: 'skipped'; reason: string }
  | { state: 'deferred'; eventId: string; reason: string }
  | { state: 'ok'; eventId: string; live: LiveGoogleEvent };

async function locate(card: Pick<Card, 'eventTime' | 'calendarInvites'>, deps: HoldGoogleDeps): Promise<Located> {
  // A write in flight owns the copy; it carries the Card's links itself.
  if (card.eventTime?.sync === 'syncing' && Date.now() - Date.parse(card.eventTime.syncStartedAt) < 180000) {
    return { state: 'skipped', reason: 'the Card invitation is syncing; retry after it completes' };
  }
  const eventId = hostCopyEventId(card);
  if (!eventId) return { state: 'skipped', reason: 'the Card has no entry on the host calendar' };
  const read = await fetchGoogleEvent(eventId, HOST_COPY_CALENDAR, deps);
  if (read.state === 'gone') return { state: 'deferred', eventId, reason: 'the Google event is gone' };
  if (read.state === 'deferred') return { state: 'deferred', eventId, reason: read.reason };
  return { state: 'ok', eventId, live: read.event };
}

/**
 * Bring the host's own entry of a Card to what it should say; it is created
 * when Google holds none. It is written through the host's own connection,
 * where its reminders are the host's; a connection Google refuses for this
 * write (a scope it lacks, an account that changed) steps aside for the
 * selected one, where the entry is written as before and simply reminds.
 */
async function syncHostEntry(
  cardId: string, body: HostEntryBody, links: HostQnaLinks | undefined, deps: HostCopyDeps,
): Promise<HostCopyOutcome> {
  const own = await ownConnection(deps);
  const through = own ? await writeHostEntry(cardId, body, links, own, HOST_COPY_CALENDAR) : undefined;
  if (!own) return writeHostEntry(cardId, body, links, deps.calendar, HOLD_ORGANIZER);
  if (through?.state !== 'deferred') return through!;
  console.log("host entry not written through the host's own connection; writing it through the selected one", { cardId, reason: through.reason });
  return writeHostEntry(cardId, body, links, deps.calendar, HOLD_ORGANIZER);
}

async function writeHostEntry(
  cardId: string, body: HostEntryBody, links: HostQnaLinks | undefined, calendar: HoldGoogleDeps, account: string,
): Promise<HostCopyOutcome> {
  const uid = hostEntryUid(cardId);
  const found = await findGoogleEventByUid(HOST_COPY_CALENDAR, uid, calendar);
  if (found.state === 'deferred') return { state: 'deferred', reason: found.reason };
  let live: LiveGoogleEvent;
  let created = false;
  if (found.state === 'gone') {
    const imported = await importGoogleHostEntry(HOST_COPY_CALENDAR, uid, body, calendar, account);
    if (imported.state !== 'ok') {
      return {
        state: 'deferred',
        reason: imported.state === 'gone' ? 'Google Calendar did not return the host entry it imported' : imported.reason,
      };
    }
    live = imported.event;
    created = true;
  } else live = found.event;
  // An import may keep the calendar's own reminders or visibility: the difference is written once.
  const patch = hostEntryPatch(live, body);
  if (!patch) return { state: 'synced', eventId: live.id, changed: created, description: body.description, links, where: 'entry' };
  const written = await patchGoogleEventCopy(HOST_COPY_CALENDAR, live.id, patch, live.etag, calendar, account);
  if (written.state !== 'ok') {
    return { state: 'deferred', eventId: live.id, reason: written.state === 'gone' ? 'the Google event is gone' : written.reason };
  }
  if (hostEntryPatch(written.event, body)) {
    return { state: 'deferred', eventId: live.id, reason: 'Google did not read the host entry back as written' };
  }
  return { state: 'synced', eventId: written.event.id, changed: true, description: body.description, links, where: 'entry' };
}

/** What a sync of this Card's copy would do; nothing is written. */
export async function previewCardHostCopy(card: Card, deps: HostCopyDeps, now = new Date()): Promise<HostCopyPreview> {
  const located = await locate(card, deps.calendar);
  if (located.state !== 'ok') return located;
  const plan = hostCopyPlan(card, located.live, await resolveHostQnaLinks(card, deps), now);
  if ('skip' in plan) return { state: 'skipped', reason: plan.skip };
  const entry = await findHostEntry(card.id, deps);
  if (plan.target === 'remove') {
    return entry.state === 'ok' ? { state: 'removal', eventId: entry.event.id }
      : entry.state === 'gone' ? { state: 'skipped', reason: 'the Card carries no host links' } : { state: 'deferred', reason: entry.reason };
  }
  if (plan.target === 'copy') {
    return {
      state: plan.changed ? 'planned' : 'current', eventId: located.eventId,
      description: plan.description, changed: plan.changed, links: plan.links, where: 'copy',
    };
  }
  if (entry.state === 'deferred') return { state: 'deferred', reason: entry.reason };
  const changed = entry.state === 'gone' || Boolean(hostEntryPatch(entry.event, plan.entry));
  return {
    state: changed ? 'planned' : 'current', eventId: entry.state === 'ok' ? entry.event.id : '',
    description: plan.entry.description, changed, links: plan.links, where: 'entry',
  };
}

export async function syncCardHostCopy(card: Card, deps: HostCopyDeps, now = new Date()): Promise<HostCopyOutcome> {
  const located = await locate(card, deps.calendar);
  if (located.state !== 'ok') return located;
  const plan = hostCopyPlan(card, located.live, await resolveHostQnaLinks(card, deps), now);
  if ('skip' in plan) return { state: 'skipped', reason: plan.skip };
  if (plan.target === 'remove') {
    const outcome = await removeCardHostEntry(card.id, deps.calendar);
    return outcome.state === 'skipped' ? { state: 'skipped', reason: 'the Card carries no host links' } : outcome;
  }
  if (plan.target === 'entry') return syncHostEntry(card.id, plan.entry, plan.links, deps);
  if (!plan.changed) {
    return { state: 'synced', eventId: located.eventId, changed: false, description: plan.description, links: plan.links, where: 'copy' };
  }
  const written = await patchGoogleEventCopy(
    HOST_COPY_CALENDAR, located.eventId, { description: plan.description, visibility: 'private' }, located.live.etag, deps.calendar,
  );
  if (written.state !== 'ok') {
    return { state: 'deferred', eventId: located.eventId, reason: written.state === 'gone' ? 'the Google event is gone' : written.reason };
  }
  if (!sameText(written.event.description || '', plan.description) || written.event.visibility !== 'private') {
    return { state: 'deferred', eventId: located.eventId, reason: 'Google did not read the copy back as written' };
  }
  return { state: 'synced', eventId: located.eventId, changed: true, description: plan.description, links: plan.links, where: 'copy' };
}

export interface HostCopySweepRow {
  cardId: string;
  title: string;
  startIso: string | null;
  state: 'changed' | 'current' | 'skipped' | 'deferred' | 'removed';
  reason?: string;
  eventId?: string;
  description?: string;
  links?: HostQnaLinks;
  /** `copy` is the Card's own entry on the host calendar; `entry` the host's own entry beside an invitation guests read. */
  where?: 'copy' | 'entry';
}

export interface HostCopySweep {
  dryRun: boolean;
  /** Cards examined. */
  cards: number;
  /** Copies rewritten, or that a run would rewrite. */
  changed: number;
  current: number;
  skipped: number;
  deferred: number;
  /** Host entries removed, or that a run would remove. */
  removed: number;
  rows: HostCopySweepRow[];
}

/** Bring every given Card's host copy up to date, a few at a time; one Card never stops the others. */
export async function syncHostCopies(cards: Card[], deps: HostCopyDeps, options: { dryRun?: boolean } = {}): Promise<HostCopySweep> {
  const sweep: HostCopySweep = {
    dryRun: options.dryRun === true, cards: cards.length, changed: 0, current: 0, skipped: 0, deferred: 0, removed: 0, rows: [],
  };
  const queue = [...cards];
  const worker = async (): Promise<void> => {
    for (let card = queue.shift(); card; card = queue.shift()) {
      const outcome = options.dryRun ? await previewCardHostCopy(card, deps) : await syncCardHostCopy(card, deps);
      const base = { cardId: card.id, title: String(card.title || ''), startIso: card.eventTime?.startIso || null };
      let row: HostCopySweepRow;
      if (outcome.state === 'skipped') { row = { ...base, state: 'skipped', reason: outcome.reason }; sweep.skipped++; }
      else if (outcome.state === 'deferred') {
        row = { ...base, state: 'deferred', reason: outcome.reason, ...(outcome.eventId ? { eventId: outcome.eventId } : {}) }; sweep.deferred++;
      }
      else if (outcome.state === 'removed' || outcome.state === 'removal') {
        row = { ...base, state: 'removed', eventId: outcome.eventId }; sweep.removed++;
      } else {
        const changed = outcome.state === 'planned' || (outcome.state === 'synced' && outcome.changed);
        row = { ...base, state: changed ? 'changed' : 'current', eventId: outcome.eventId, description: outcome.description, links: outcome.links, where: outcome.where };
        sweep[changed ? 'changed' : 'current']++;
      }
      sweep.rows.push(row);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
  return sweep;
}

/** The Cards a sweep covers: `upcoming` is every event that has not ended, `all` every event. */
export async function hostCopySweepCards(client: DynamoDBDocumentClient, scope: 'upcoming' | 'all', now = new Date()): Promise<Card[]> {
  const nowMs = now.getTime();
  return (await listAllCards(client)).filter(card => card.eventTime
    && (scope === 'all' || Date.parse(card.eventTime.endIso) > nowMs));
}

/**
 * After a Card write that changed its Q&A links, its Event page or its time:
 * bring its copy or entry up to date now, so the links reach the calendar
 * without waiting for the event preflight. Null when the write changed nothing
 * they show.
 */
export async function refreshHostCopyAfterCardWrite(
  client: DynamoDBDocumentClient, before: Card, after: Card, now = new Date(),
): Promise<HostCopyOutcome | null> {
  if (hostCopySource(before) === hostCopySource(after) || !hostCopyEventId(after)) return null;
  if (after.eventTime && Date.parse(after.eventTime.endIso) <= now.getTime()) return null;
  const outcome = await syncCardHostCopy(after, hostCopyDepsFor(await calendarInviteDeps({}, client)), now);
  console.log('host copy refresh after Card write', { cardId: after.id, state: outcome.state, changed: (outcome as { changed?: boolean }).changed, reason: (outcome as { reason?: string }).reason });
  return outcome;
}

/**
 * After the Card's invitation was written or moved: its copy or the host's
 * own entry follows it now. Never fails the invitation write; the event
 * preflight syncs again at T-24h and T-1h.
 */
export async function syncHostCopyAfterInviteWrite(
  client: DynamoDBDocumentClient, cardId: string, calendar: HoldGoogleDeps,
): Promise<HostCopyOutcome | null> {
  try {
    const card = await getCardConsistent(client, cardId);
    if (!card?.eventTime) return null;
    const outcome = await syncCardHostCopy(card, hostCopyDepsFor(calendar));
    console.log('host copy sync after invitation write', {
      cardId, state: outcome.state, where: (outcome as { where?: string }).where, changed: (outcome as { changed?: boolean }).changed,
      eventId: (outcome as { eventId?: string }).eventId, reason: (outcome as { reason?: string }).reason,
    });
    return outcome;
  } catch (failure) {
    console.error('Host copy sync after invitation write failed:', failure);
    return null;
  }
}

/** The host's own entry of a Card whose invitation was released or deleted. Nothing to do when Google holds none. */
export async function removeCardHostEntry(cardId: string, calendar: HoldGoogleDeps): Promise<HostCopyOutcome> {
  const found = await findGoogleEventByUid(HOST_COPY_CALENDAR, hostEntryUid(cardId), calendar);
  if (found.state === 'deferred') return { state: 'deferred', reason: found.reason };
  if (found.state === 'gone') return { state: 'skipped', reason: 'the Card has no host entry of its own' };
  const dropped = await deleteGoogleEventCopy(HOST_COPY_CALENDAR, found.event.id, calendar);
  return dropped.state === 'deferred'
    ? { state: 'deferred', eventId: found.event.id, reason: dropped.reason }
    : { state: 'removed', eventId: found.event.id };
}

/** Everything a sync of the host's copy or entry reads: the selected calendar connection, the website, the host's own connection. */
export function hostCopyDepsFor(calendar: HoldGoogleDeps): HostCopyDeps {
  return { calendar, siteEvent: getEventByPublicId, own: () => hostOwnConnection(calendar) };
}

export async function hostCopyDeps(client: DynamoDBDocumentClient): Promise<HostCopyDeps> {
  return hostCopyDepsFor(await calendarInviteDeps({}, client));
}

/** The host's own connection when the broker holds a writable one for the host calendar; undefined otherwise. */
export async function hostOwnConnection(calendar: HoldGoogleDeps): Promise<HoldGoogleDeps | undefined> {
  const listed = await fetchDapierConnections({
    brokerUrl: calendar.brokerUrl, brokerCredential: calendar.credential, agent: calendar.agent, fetch: calendar.fetchImpl,
  });
  const own = listed.connections.find(connection => connection.accountId?.toLowerCase() === HOST_COPY_CALENDAR);
  return own ? { ...calendar, connectionId: own.connectionId } : undefined;
}
