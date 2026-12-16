import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { calendarInviteDeps } from '../db/calendarHolds';
import { listAllCards } from '../db/cards';
import { cardHostQnaLinks, hostQnaSource, resolveHostQnaLinks, type HostQnaLinks, type SiteQnaEvent } from '../qna/hostLinks';
import { getEventByPublicId } from '../sitePublish/siteClient';
import type { Card } from '../types';
import { fetchGoogleEvent, holdEventUid, patchGoogleEventCopy, type HoldGoogleDeps, type LiveGoogleEvent } from './holdGoogleSync';
import { HOST_COPY_CALENDAR, hostCopyLinks, privateHostDescription, withoutHostCopyLines } from './hostStreamControl';

/**
 * The host's private calendar copy of an event.
 *
 * `cards time` writes it with every host link the Card carries at that moment
 * (`hostLinks`). The Q&A links usually arrive later, when the event is
 * published and its room is opened, so this module brings an existing copy up
 * to date: it reads the copy, rebuilds its description from the Card as it is
 * now, and rewrites only that copy, silently. The organizer invitation, its
 * guests and the public entry are never touched.
 */

export interface HostCopyDeps {
  calendar: HoldGoogleDeps;
  /** Reads the website's event; a Card with no Q&A link of its own takes the room the website reports. */
  siteEvent?: (publicId: number) => Promise<SiteQnaEvent | null>;
}

export type HostCopyOutcome =
  | { state: 'synced'; eventId: string; changed: boolean; description: string; links?: HostQnaLinks }
  | { state: 'skipped'; reason: string }
  | { state: 'deferred'; eventId: string; reason: string };

/** The Card's own entry on the host calendar: its invitation's or its listing's, never one adopted by hand. */
export function hostCopyEventId(card: Pick<Card, 'eventTime' | 'calendarInvites'>): string | undefined {
  return card.eventTime?.googleEventIds?.[HOST_COPY_CALENDAR]
    || card.eventTime?.listing?.googleEventIds?.[HOST_COPY_CALENDAR]
    || (card.calendarInvites || []).find(invite => invite.calendar === HOST_COPY_CALENDAR && !invite.staleAt)?.eventId;
}

/**
 * What the host copy should say now. Only a copy DataOps wrote for this Card,
 * with no outside attendee, can take host links. End Stream waits for an
 * approved event, as it does when the invitation itself is written.
 */
export function hostCopyPlan(
  card: Pick<Card, 'id' | 'livestream' | 'status' | 'stage' | 'eventTime' | 'cardLinks' | 'references'>,
  live: LiveGoogleEvent,
  qna: HostQnaLinks | undefined = cardHostQnaLinks(card),
): { description: string; changed: boolean; links?: HostQnaLinks } | { skip: string } {
  // An event the Event lifecycle owns keeps the Google identity of its Card.
  const keys = [card.eventTime?.eventKey, card.eventTime?.listing?.eventKey, `card:${card.id}`].filter(Boolean) as string[];
  if (!live.iCalUID || !keys.some(key => holdEventUid(key) === live.iCalUID)) {
    return { skip: 'not a copy DataOps wrote for this Card' };
  }
  const location = (live.location || '').trim();
  const zoomUrl = /^https:\/\/[^/]*zoom\.us\//i.test(location) ? location : undefined;
  const all = hostCopyLinks(card, zoomUrl);
  const approved = !card.eventTime?.status || card.eventTime.status === 'approved';
  const description = privateHostDescription(
    withoutHostCopyLines(live.description || ''), HOST_COPY_CALENDAR, live.attendees || [],
    { ...all, qna, streamUrl: approved ? all.streamUrl : undefined },
  );
  if (!description) {
    return { skip: qna || all.streamUrl ? 'the copy is not independent of its guests' : 'the Card carries no host links' };
  }
  return { description, changed: description !== (live.description || '') || live.visibility !== 'private', links: qna };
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

/** What a sync of this Card's host copy would do; nothing is written. */
export async function previewCardHostCopy(card: Card, deps: HostCopyDeps): Promise<
  | { state: 'planned' | 'current'; eventId: string; description: string; changed: boolean; links?: HostQnaLinks }
  | { state: 'skipped'; reason: string }
  | { state: 'deferred'; eventId: string; reason: string }
> {
  const located = await locate(card, deps.calendar);
  if (located.state !== 'ok') return located;
  const plan = hostCopyPlan(card, located.live, await resolveHostQnaLinks(card, deps));
  if ('skip' in plan) return { state: 'skipped', reason: plan.skip };
  return {
    state: plan.changed ? 'planned' : 'current', eventId: located.eventId,
    description: plan.description, changed: plan.changed, links: plan.links,
  };
}

export async function syncCardHostCopy(card: Card, deps: HostCopyDeps): Promise<HostCopyOutcome> {
  const located = await locate(card, deps.calendar);
  if (located.state === 'skipped') return located;
  if (located.state === 'deferred') return located;
  const plan = hostCopyPlan(card, located.live, await resolveHostQnaLinks(card, deps));
  if ('skip' in plan) return { state: 'skipped', reason: plan.skip };
  if (!plan.changed) return { state: 'synced', eventId: located.eventId, changed: false, description: plan.description, links: plan.links };
  const written = await patchGoogleEventCopy(
    HOST_COPY_CALENDAR, located.eventId, { description: plan.description, visibility: 'private' }, located.live.etag, deps.calendar,
  );
  if (written.state !== 'ok') {
    return { state: 'deferred', eventId: located.eventId, reason: written.state === 'gone' ? 'the Google event is gone' : written.reason };
  }
  const same = (text: string) => text.replace(/\r\n/g, '\n').trimEnd();
  if (same(written.event.description || '') !== same(plan.description) || written.event.visibility !== 'private') {
    return { state: 'deferred', eventId: located.eventId, reason: 'Google did not read the copy back as written' };
  }
  return { state: 'synced', eventId: located.eventId, changed: true, description: plan.description, links: plan.links };
}

export interface HostCopySweepRow {
  cardId: string;
  title: string;
  startIso: string | null;
  state: 'changed' | 'current' | 'skipped' | 'deferred';
  reason?: string;
  eventId?: string;
  description?: string;
  links?: HostQnaLinks;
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
  rows: HostCopySweepRow[];
}

/** Bring every given Card's host copy up to date, a few at a time; one Card never stops the others. */
export async function syncHostCopies(cards: Card[], deps: HostCopyDeps, options: { dryRun?: boolean } = {}): Promise<HostCopySweep> {
  const sweep: HostCopySweep = { dryRun: options.dryRun === true, cards: cards.length, changed: 0, current: 0, skipped: 0, deferred: 0, rows: [] };
  const queue = [...cards];
  const worker = async (): Promise<void> => {
    for (let card = queue.shift(); card; card = queue.shift()) {
      const outcome = options.dryRun ? await previewCardHostCopy(card, deps) : await syncCardHostCopy(card, deps);
      const base = { cardId: card.id, title: String(card.title || ''), startIso: card.eventTime?.startIso || null };
      let row: HostCopySweepRow;
      if (outcome.state === 'skipped') { row = { ...base, state: 'skipped', reason: outcome.reason }; sweep.skipped++; }
      else if (outcome.state === 'deferred') { row = { ...base, state: 'deferred', reason: outcome.reason, eventId: outcome.eventId }; sweep.deferred++; }
      else {
        const changed = outcome.state === 'synced' ? outcome.changed : outcome.state === 'planned';
        row = { ...base, state: changed ? 'changed' : 'current', eventId: outcome.eventId, description: outcome.description, links: outcome.links };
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
 * After a Card write that changed its Q&A links or Event page: bring its
 * host copy up to date now, so the links reach the calendar without waiting
 * for the event preflight. Null when the write changed nothing the copy shows.
 */
export async function refreshHostCopyAfterCardWrite(
  client: DynamoDBDocumentClient, before: Card, after: Card, now = new Date(),
): Promise<HostCopyOutcome | null> {
  if (hostQnaSource(before) === hostQnaSource(after) || !hostCopyEventId(after)) return null;
  if (after.eventTime && Date.parse(after.eventTime.endIso) <= now.getTime()) return null;
  const outcome = await syncCardHostCopy(after, { calendar: await calendarInviteDeps({}, client), siteEvent: getEventByPublicId });
  console.log('host copy refresh after Card write', { cardId: after.id, state: outcome.state, changed: (outcome as { changed?: boolean }).changed, reason: (outcome as { reason?: string }).reason });
  return outcome;
}

export async function hostCopyDeps(client: DynamoDBDocumentClient): Promise<HostCopyDeps> {
  return { calendar: await calendarInviteDeps({}, client), siteEvent: getEventByPublicId };
}
