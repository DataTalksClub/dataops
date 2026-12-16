import { hostCopyLinks } from './hostStreamControl';
import { assertOwnerAvailable } from './assertOwnerAvailable';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Card, CardCalendarInvite, TaskStatus } from '../types';
import { getCardConsistent, updateCard, updateCardAdditive } from '../db/cards';
import {
  CardLifecycleConflictError,
  listTasksByCardConsistent,
  TaskVersionConflictError,
  updateTask,
} from '../db/tasks';
import { TaskDependencyError, type TaskReference } from '../db/taskDependencies';
import { listCrmItems } from '../db/sponsorCrm';
import { getTemplate } from '../db/templates';
import { getCalendarHold, listCalendarHolds, putCalendarHold } from '../db/calendarHolds';
import { calendarsMissingInvite, taskRequiresCalendarInvite, makeTaskHistoryEvent } from '../routes/taskValidation';
import { redateCardTemplateTasks } from '../cards/redateTemplateTasks';
import { todayIn } from '../relativeDates';
import { buildGuestInvite, GuestInviteValidationError, type GuestInvite } from './guestInvite';
import { reportGuestInviteFailure, writeGuestInvite } from './guestInviteSync';
import { resolveEventZoom, ZoomMeetingError } from '../zoom/meetings';
import { confirmedTitle, HOLD_ZOOM_LOCATION, inviteStartIso, isPodcastInviteTitle, parseHoldDocumentUrl, podcastInviteTitle, HOLD_ATTENDEE_DENY_LIST, type CalendarHold } from './holds';
import { listPodcastEpisodes, type PodcastEpisode } from '../db/podcastEpisodes';
import { recordTemplateTypes } from '../cards/cardTitlePattern';
import { deleteHoldGoogleEvents, fetchGoogleEvent, findGoneGoogleEvents, HOLD_ORGANIZER, mergeHoldGoogleResults, syncPublicCalendarEntry, syncSilentGoogleCopies, type HoldGoogleDeps, type HoldGoogleResult } from './holdGoogleSync';
import { eventLinkForEventCard, type CardEventLink } from './eventLinks';
import { lumaEventSubtitle } from './lumaEvents';
import { PUBLIC_DTC_EVENTS_CALENDAR, resolveHoldGoogleCalendars } from './dapierBroker';
import { decryptSponsorDocAccessCode, getSponsorDocWithAuthMaterial } from '../db/sponsorDocs';

const SUBTITLE_REASON = 'The public DTC events entry needs the event subtitle, and the Luma page did not provide one. Check that the Luma event is public, then rerun.';

/**
 * The public subtitle of a guest invite Card's entry. A legacy Luma event's
 * own subtitle (undefined while Luma gives none, so the entry waits); the DTC
 * site Event page carries the details itself, so its entry needs none.
 */
async function publicSubtitle(link: CardEventLink, fetchImpl?: typeof fetch): Promise<{ subtitle?: string; waiting: boolean }> {
  if (link.source === 'event-page') return { waiting: false };
  const subtitle = await lumaEventSubtitle(link.url, fetchImpl);
  return { subtitle, waiting: subtitle === undefined };
}

/** AISHL workshops are scheduled by the AISHL site event, which sends its own invite and Zoom. */
const AISHL_TEMPLATE_TYPE = 'aishl-workshop';

export class CardInviteConflictError extends Error {}
export class CardInviteInputError extends Error {}
export class CardInviteGoogleError extends Error {}

export interface InviteTaskClosureItem {
  taskId: string;
  description: string;
  outcome: 'closed' | 'already_closed' | 'blocked';
  status: TaskStatus;
  reason?: string;
  code?: string;
  unmetPrerequisites?: TaskReference[];
}

export interface InviteTaskClosureOutcome {
  outcome: 'closed' | 'already_closed' | 'blocked' | 'no_invite_tasks' | 'not_attempted';
  message: string;
  tasks: InviteTaskClosureItem[];
}

export interface CardInviteSyncResult {
  outcome: 'sent' | 'synced' | 'deferred';
  state: 'synced' | 'deferred';
  eventKey: string;
  googleEventIds: Record<string, string>;
  calendarInvites: CardCalendarInvite[];
  reason?: string;
}

/** A portal-hosted guest document page (what `sponsorDocPathForTemplate` links). */
const DATAOPS_GUEST_DOC = /^https:\/\/[^/]+\/(webinar-docs|workshop-docs|podcast-docs|guest-docs)\/[^/?#]+\/?$/;

/**
 * True when the Card owns or is linked to a hold invitation, so `cards time`
 * must keep its guests (see `isSilentPublicEvent`).
 */
export async function cardHasHoldInvite(client: DynamoDBDocumentClient, card: Card): Promise<boolean> {
  if (card.eventTime?.eventKey.startsWith('hold_')) return true;
  return (await listCalendarHolds(client)).some(hold =>
    hold.cardId === card.id && ['tentative', 'confirmed'].includes(hold.status));
}

/**
 * A public event Card (one with an Event page, or a legacy Luma link) is
 * silent (attendee-free entries, no guest invitation) unless it has a hold
 * invitation or is a podcast, whose private guest invitation always sits
 * beside its public entry. `cards time` and syncCardInvite both decide with
 * this rule, so a podcast rerun keeps its guests.
 */
export function isSilentPublicEvent(eventLink: CardEventLink | null | undefined, holdLinked: boolean, templateType: string | undefined): boolean {
  return Boolean(eventLink && !holdLinked && templateType !== 'podcast');
}

/** The Card's own DataOps guest document wins over any named external link. */
export function cardGuestDocument(card: Card): string | undefined {
  const links = (card.cardLinks || []).filter(link => Boolean(link.url?.trim()));
  const document = links.find(link => DATAOPS_GUEST_DOC.test(link.url.trim()))
    || links.find(link => /^(Podcast document|Workshop document|Webinar document|Event document|Episode brief)$/i.test(link.name))
    || links.find(link => /^Guest materials$/i.test(link.name));
  try { return parseHoldDocumentUrl(document?.url); }
  catch { throw new CardInviteInputError('The Card guest document must be an HTTPS URL.'); }
}

/**
 * Append `?code=...` to a `/podcast-docs/<id>` URL when the document has a
 * decryptable access code so both the guest and Alexey can open it from the
 * calendar invite without looking up the code.
 */
export async function resolveGuestDocumentUrlWithCode(
  client: DynamoDBDocumentClient,
  rawUrl: string | undefined,
): Promise<string | undefined> {
  if (!rawUrl) return rawUrl;
  const match = /^https:\/\/[^/]+\/podcast-docs\/([^/?#]+)\/?$/.exec(rawUrl.trim());
  if (!match) return rawUrl;
  const docId = decodeURIComponent(match[1]);
  try {
    const loaded = await getSponsorDocWithAuthMaterial(client, docId);
    if (!loaded) return rawUrl;
    const accessCode = decryptSponsorDocAccessCode(docId, loaded.accessCodeCiphertext);
    if (!accessCode) return rawUrl;
    return `${rawUrl.replace(/\/$/, '')}?code=${encodeURIComponent(accessCode)}`;
  } catch {
    return rawUrl;
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function parseCardGuests(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 20) throw new Error('guestEmails must contain 1 to 20 guest email addresses');
  const emails = [...new Set(raw.map(email => String(email).trim().toLowerCase()))];
  if (emails.some(email => !EMAIL.test(email) || HOLD_ATTENDEE_DENY_LIST.includes(email) || email === PUBLIC_DTC_EVENTS_CALENDAR)) throw new Error('Every guest needs a permitted email address');
  return emails;
}

/** Names are resolved only when the CRM has one unambiguous contact/email.
 * Explicit Card guest addresses win; never guess from free-form descriptions. */
export async function cardGuests(client: DynamoDBDocumentClient, card: Card): Promise<string[]> {
  if (card.guestEmails?.length) return parseCardGuests(card.guestEmails);
  const holds = (await listCalendarHolds(client)).filter(hold => hold.cardId === card.id && ['tentative', 'confirmed'].includes(hold.status));
  const refs = [...new Set(holds.map(hold => hold.guestRef).filter(Boolean))];
  if (refs.length === 1) return parseCardGuests(refs);
  const people = card.people || [];
  if (!people.length) throw new Error('Set the Card guest email addresses before sending an invite');
  const contacts = people.some(person => !EMAIL.test(person)) ? await listCrmItems(client, 'CONTACT#') : [];
  return parseCardGuests(people.map(person => {
    if (EMAIL.test(person)) return person;
    const matches = contacts.filter(contact => !contact.archivedAt && contact.active !== false && String(contact.name).toLowerCase() === person.toLowerCase());
    if (matches.length !== 1 || !Array.isArray(matches[0].emails) || matches[0].emails.length !== 1) {
      throw new Error(`Set an explicit guest email on the Card for ${person}`);
    }
    return matches[0].emails[0];
  }));
}

export const calendarInviteUrl = (calendar: string, id: string) =>
  `https://calendar.google.com/calendar/event?eid=${Buffer.from(`${id} ${calendar}`).toString('base64url')}`;

export async function closeCardInviteTasks(
  client: DynamoDBDocumentClient,
  card: Card,
  actorId: string,
): Promise<InviteTaskClosureOutcome> {
  const missing = calendarsMissingInvite(card);
  if (missing.length) {
    return {
      outcome: 'not_attempted',
      message: `No live calendar invite on ${missing.join(' and ')} yet; invite task closure was not attempted.`,
      tasks: [],
    };
  }
  const allTasks = await listTasksByCardConsistent(client, card.id);
  const inviteTasks = allTasks.filter(task => taskRequiresCalendarInvite(task as unknown as Record<string, unknown>));
  if (inviteTasks.length === 0) {
    return {
      outcome: 'no_invite_tasks',
      message: 'No calendar invite tasks on this card.',
      tasks: [],
    };
  }
  const items: InviteTaskClosureItem[] = [];
  for (const task of inviteTasks) {
    if (!['todo', 'waiting'].includes(task.status)) {
      items.push({
        taskId: task.id,
        description: task.description,
        outcome: 'already_closed',
        status: task.status,
      });
      continue;
    }
    const now = new Date().toISOString();
    try {
      await updateTask(client, task.id, {
        expectedVersion: task.version, currentTask: task,
        patch: { status: 'done', completedAt: now, completedBy: actorId },
        historyEvents: [makeTaskHistoryEvent('completed', task, { actorId, createdAt: now, note: 'Live Google Calendar entries are linked to this Card.' })],
        actorId, triggerKind: 'calendar-invite-created',
      });
      items.push({
        taskId: task.id,
        description: task.description,
        outcome: 'closed',
        status: 'done',
      });
    } catch (error) {
      if (error instanceof TaskDependencyError) {
        items.push({
          taskId: task.id,
          description: task.description,
          outcome: 'blocked',
          status: task.status,
          reason: error.message,
          code: error.code,
          ...(error.tasks.length > 0 ? { unmetPrerequisites: error.tasks } : {}),
        });
        continue;
      }
      if (error instanceof TaskVersionConflictError || error instanceof CardLifecycleConflictError) {
        items.push({
          taskId: task.id,
          description: task.description,
          outcome: 'blocked',
          status: task.status,
          reason: error.message,
          code: 'task-conflict',
        });
        continue;
      }
      throw error;
    }
  }
  const blocked = items.filter(item => item.outcome === 'blocked');
  if (blocked.length > 0) {
    return {
      outcome: 'blocked',
      message: blocked
        .map(item => `Invite task "${item.description}" (${item.taskId}) remains ${item.status}: ${item.reason}`)
        .join('; '),
      tasks: items,
    };
  }
  const closed = items.filter(item => item.outcome === 'closed');
  if (closed.length > 0) {
    return {
      outcome: 'closed',
      message: closed.map(item => `Closed invite task "${item.description}" (${item.taskId}).`).join(' '),
      tasks: items,
    };
  }
  return {
    outcome: 'already_closed',
    message: items
      .map(item => `Invite task "${item.description}" (${item.taskId}) was already ${item.status}.`)
      .join(' '),
    tasks: items,
  };
}

export async function resolvePodcastCardInviteTitle(
  client: DynamoDBDocumentClient,
  card: Card,
  template?: { type?: string } | null,
  knownEpisode?: PodcastEpisode | null,
): Promise<string | undefined> {
  try {
    const episode = knownEpisode !== undefined
      ? knownEpisode
      : (await listPodcastEpisodes(client)).find(ep => ep.cardId === card.id) || null;
    const episodeGuests = episode?.guests?.map(g => String(g.name || '').trim()).filter(Boolean).join(' & ').trim();
    if (episodeGuests) {
      return podcastInviteTitle(episodeGuests);
    }
    const resolvedTemplate = template !== undefined ? template : await getTemplate(client, card.templateId);
    if (
      resolvedTemplate &&
      typeof resolvedTemplate.type === 'string' &&
      (recordTemplateTypes('podcast-episode') as string[]).includes(resolvedTemplate.type) &&
      card.people?.length
    ) {
      const names = card.people.map(p => String(p || '').trim()).filter(Boolean).join(' & ').trim();
      if (names) return podcastInviteTitle(names);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Both Card time and confirm-hold use this path. Reserve the Card before
 * Google writes; stable eventKey recovers partial writes without duplicates.
 *
 * The verified canonical private Zoom location when the Card value is absent.
 * Real legacy Cards (Louis, Julien, Harish) can lack `eventTime.zoomUrl`
 * while their managed private organizer Calendar entry still carries the old
 * shared room. The organizer location is the exact invite identity already
 * read through the existing Calendar path; a missing or unreadable entry
 * returns undefined so the caller keeps the safe default (no migration).
 */
export async function effectiveInviteZoomUrl(
  card: Pick<Card, 'eventTime'>,
  eventIds: Record<string, string>,
  deps: HoldGoogleDeps,
  fallbackUrl?: string,
): Promise<string | undefined> {
  const stored = card.eventTime?.zoomUrl || fallbackUrl;
  if (stored) return stored;
  const organizerId = eventIds[HOLD_ORGANIZER] || card.eventTime?.googleEventIds?.[HOLD_ORGANIZER];
  if (!organizerId) return undefined;
  const read = await fetchGoogleEvent(organizerId, HOLD_ORGANIZER, deps);
  if (read.state !== 'ok') return undefined;
  const location = (read.event as { location?: string }).location;
  return location || undefined;
}
export async function syncCardInvite(
  client: DynamoDBDocumentClient, card: Card,
  interval: { startIso: string; endIso: string; timeZone: string; durationMinutes: number },
  guests: string[], deps: HoldGoogleDeps, actorId: string,
  source?: CalendarHold,
) {
  const template = await getTemplate(client, card.templateId);
  if (template?.type === AISHL_TEMPLATE_TYPE) return setSiteScheduledTime(client, card, interval, guests);
  if (card.eventTime?.sync === 'syncing' && Date.now() - Date.parse(card.eventTime.syncStartedAt) < 180000) {
    throw new CardInviteConflictError('This Card invitation is syncing; retry shortly');
  }
  if (source && card.eventTime && source.id !== card.eventTime.eventKey) {
    throw new CardInviteConflictError('This Card already owns a different invitation; change its time on the Card.');
  }
  if (source && !card.eventTime && card.calendarInvites?.some(invite => source.googleEventIds[invite.calendar] !== invite.eventId)) {
    throw new CardInviteConflictError('This Card already links a different invitation.');
  }
  let linkedHold = source || (card.eventTime?.eventKey.startsWith('hold_')
    ? await getCalendarHold(client, card.eventTime.eventKey) : null);
  if (!card.eventTime && !linkedHold) {
    const active = (await listCalendarHolds(client)).filter(hold => hold.cardId === card.id && ['tentative', 'confirmed'].includes(hold.status));
    if (active.length > 1) throw new CardInviteConflictError('Multiple calendar holds are linked to this Card; reconcile them before setting time');
    linkedHold = active[0] || null;
  }
  const eventKey = card.eventTime?.eventKey || linkedHold?.id || `card:${card.id}`;
  // A listing an invitation took over keeps its own ids beside the invitation's.
  const listing = card.eventTime?.listing;
  const recordedEventIds = {
    ...(card.eventTime?.googleEventIds || {}),
    ...(linkedHold?.googleEventIds || {}),
  };
  // The standalone public entry is recorded on the Card only, so a rerun or a
  // move updates that same entry instead of leaving the old one behind.
  const publicCopyIds: Record<string, string> = Object.fromEntries(Object.entries(listing?.googleEventIds || recordedEventIds).filter(([calendar]) => calendar === PUBLIC_DTC_EVENTS_CALENDAR));
  const eventIds = { ...recordedEventIds };
  // A legacy public-calendar attendee copy is never part of the guest invite.
  delete eventIds[PUBLIC_DTC_EVENTS_CALENDAR];
  const listingCopyIds: Record<string, string> = Object.fromEntries(Object.entries(listing?.googleEventIds || {}).filter(([calendar]) => calendar !== PUBLIC_DTC_EVENTS_CALENDAR));
  const isListingEntry = (calendar: string, eventId: string) => listing?.googleEventIds[calendar] === eventId;
  // Podcast SOP: the confirmed invite is named for the guest, not the topic.
  // A hold linked to an episode Card keeps the topic in `topic` but confirms as
  // "<Guest> at DataTalks.Club Podcast", fixed in place (same Google event ids).
  const podcastTitle = await resolvePodcastCardInviteTitle(client, card, template);
  const inviteTitle = podcastTitle || linkedHold?.title || card.title || 'DataTalks.Club event';
  const eventLink = await eventLinkForEventCard(client, card);
  const silentPublicEvent = isSilentPublicEvent(eventLink, Boolean(linkedHold), template?.type);
  // A public event Card still sends no guest invitations, but Alexey's host invite carries its own Zoom link
  // (Hub intake 343ae9e9). Only an explicit listing-only write keeps the old Zoom-free silent copies.
  const silentListing = silentPublicEvent && deps.listingOnly === true;
  if (silentPublicEvent && guests.length > 0) {
    throw new CardInviteInputError('Public event Cards create silent calendar entries and do not send guest invitations.');
  }
  if (silentPublicEvent && !card.eventTime && (card.calendarInvites || []).some(invite =>
    !invite.staleAt && resolveHoldGoogleCalendars(deps.calendarIds).includes(invite.calendar))) {
    throw new CardInviteConflictError('This Card has adopted manual Google events. Keep those entries linked with cards invite add instead of creating a second event.');
  }
  const pending: NonNullable<Card['eventTime']> = {
    ...interval, eventKey, googleEventIds: eventIds, sync: 'syncing', syncStartedAt: new Date().toISOString(),
    ...(listing ? { listing } : {}),
  };
  let documentUrl: string | undefined;
  let invite: GuestInvite | undefined;
  if (!silentPublicEvent) {
    try {
      const cardDocument = cardGuestDocument(card);
      documentUrl = (cardDocument && DATAOPS_GUEST_DOC.test(cardDocument) ? cardDocument : undefined)
        || parseHoldDocumentUrl(linkedHold?.documentUrl) || cardDocument;
      documentUrl = await resolveGuestDocumentUrlWithCode(client, documentUrl);
    } catch { throw new CardInviteInputError('The guest document must be an HTTPS URL.'); }
  }
  await assertOwnerAvailable(client, inviteStartIso(interval.startIso), interval.endIso, { ...eventIds, ...listingCopyIds, ...publicCopyIds }, {}, deps.allowBusyDay === true);
  // Every guest invite owns its own Zoom meeting; a time change makes a new one (new link).
  // An event already invited on the old shared room keeps it until it is migrated on purpose
  // with the explicit --dedicated-zoom operator option (same slot, same invite identity).
  let zoom: { url: string; meetingId?: string } | undefined;
  // Without a meeting there is no invite to write: that leg defers like any Google outage and a rerun retries it.
  let zoomProblem: string | undefined;
  if (!silentListing) {
    // A synced or confirmed invite from before per-meeting Zoom has no meeting of its own; a Proposal block has no invite yet.
    const invitedBefore = card.eventTime?.sync === 'synced' || linkedHold?.status === 'confirmed';
    // A silent public event's earlier copies were never an invite, so the shared room is not "its" link: it gets its own meeting.
    const recordedUrl = card.eventTime?.zoomUrl && !(silentPublicEvent && card.eventTime.zoomUrl === HOLD_ZOOM_LOCATION) ? card.eventTime.zoomUrl : undefined;
    // An explicit migration never keeps the shared room: a shared recorded link is not a meeting to keep,
    // and an invited legacy room is replaced by the event's own meeting (reused on rerun via the recorded meeting).
    // When the Card value is absent, the verified canonical private organizer location decides:
    // a dedicated organizer link is kept (no new meeting), a shared one migrates, an unreadable one keeps the safe default.
    const forceDedicated = deps.dedicatedZoom === true;
    let canonicalUrl: string | undefined;
    if (!recordedUrl && !silentPublicEvent && Object.keys(eventIds).length) {
      canonicalUrl = await effectiveInviteZoomUrl(card, eventIds, deps);
    }
    const effectiveRecorded = recordedUrl || canonicalUrl;
    const cleanRecorded = forceDedicated && effectiveRecorded === HOLD_ZOOM_LOCATION ? undefined : effectiveRecorded;
    const legacyFallback = canonicalUrl || HOLD_ZOOM_LOCATION;
    const existingUrl = cleanRecorded || (invitedBefore && !silentPublicEvent && !forceDedicated && Object.keys(eventIds).length ? legacyFallback : undefined);
    try {
      zoom = await resolveEventZoom(client, {
        eventKey, topic: inviteTitle, startIso: interval.startIso, durationMinutes: interval.durationMinutes,
        eventType: template?.type, existingUrl,
      }, deps);
      invite = buildGuestInvite({
        eventKey, eventType: template?.type, title: inviteTitle, guestTitle: podcastTitle, documentUrl, guests, zoomUrl: zoom.url,
        hostLinks: hostCopyLinks(card, zoom.url),
        startIso: interval.startIso, endIso: interval.endIso, timeZone: interval.timeZone,
      }, deps.calendarIds);
    } catch (error) {
      if (!(error instanceof ZoomMeetingError)) throw error;
      zoomProblem = error.message;
    }
  }
  const reserved = await updateCard(client, card.id, {
    expectedVersion: card.version,
    patch: { eventTime: pending, guestEmails: silentPublicEvent ? [] : guests },
  });
  // Every Card with a registration link (its Event page, or a legacy Luma
  // link) owns one standalone public entry on the DTC events calendar beside
  // its guest invite or silent copies: attendee-free,
  // Zoom-free, at the real event time. A silent public event (a course cohort
  // Q&A or Launch) adds the same content as silent organizer + personal hold
  // copies. Each leg is idempotent and recovers its partial writes on retry;
  // the hold itself carries the invitation only, never the public entry.
  const publicEvent = {
    eventKey,
    summary: card.title || 'DataTalks.Club event',
    startIso: interval.startIso,
    endIso: interval.endIso,
    timeZone: interval.timeZone,
    eventLink: eventLink!,
    // The silent copies carry the Card's Q&A links on the host calendar; the public entry never does.
    hostLinks: hostCopyLinks(card, undefined),
  };
  // A silent Card's description is its public subtitle. A guest invite
  // Card's description holds internal scheduling notes and never goes
  // public: its subtitle is a legacy Luma event's own, and an Event page needs none.
  const { subtitle, waiting: waitingForSubtitle } = !eventLink ? { subtitle: undefined, waiting: false }
    : silentPublicEvent ? { subtitle: card.description || undefined, waiting: false }
      : await publicSubtitle(eventLink, deps.fetchImpl);
  /** The standalone public entry; a guest invite waits while a legacy Luma event gives no subtitle. */
  const syncPublicEntry = (): Promise<HoldGoogleResult> => waitingForSubtitle
    ? Promise.resolve({ state: 'deferred', reason: SUBTITLE_REASON, eventIds: { ...publicCopyIds } })
    : syncPublicCalendarEntry({ ...publicEvent, subtitle }, deps, publicCopyIds);
  /** The listing's silent personal copies move with the Card; they wait for the same subtitle. */
  const syncListingCopies = (): Promise<HoldGoogleResult> => waitingForSubtitle
    ? Promise.resolve({ state: 'deferred', reason: SUBTITLE_REASON, eventIds: { ...listingCopyIds } })
    : syncSilentGoogleCopies({ ...publicEvent, eventKey: listing!.eventKey, subtitle }, deps, listingCopyIds);
  // One result per Google leg: the public entry first (when the Card has a
  // registration link), then the listing's silent copies (beside an invitation), then
  // the invitation or the Card's own silent copies.
  const legs: HoldGoogleResult[] = [];
  // Only the listing's own legs: their entries follow the registration link, so none runs without one.
  const listingLegs: HoldGoogleResult[] = [];
  try {
    if (eventLink) {
      const publicEntry = await syncPublicEntry();
      legs.push(publicEntry);
      if (listing) listingLegs.push(publicEntry);
    }
    // A listing that holds only the public entry has no silent copies to move.
    if (listing && eventLink && Object.keys(listingCopyIds).length) {
      const copies = await syncListingCopies();
      legs.push(copies);
      listingLegs.push(copies);
    }
    const personalCopyIds = Object.fromEntries(Object.entries(eventIds).filter(([calendar]) => calendar !== PUBLIC_DTC_EVENTS_CALENDAR));
    legs.push(await (silentListing ? syncSilentGoogleCopies(publicEvent, deps, personalCopyIds)
      : zoomProblem ? Promise.resolve<HoldGoogleResult>({ state: 'deferred', reason: zoomProblem, eventIds: { ...eventIds } })
        : writeGuestInvite(invite!, eventIds, deps)));
  } catch (error) {
    if (error instanceof GuestInviteValidationError) await reportGuestInviteFailure(client, error, { cardId: card.id, actorId });
    throw error;
  }
  const sync = mergeHoldGoogleResults(...legs);
  // Beside a listing the invitation is the last leg alone; the listing's
  // public entry and copies keep their ids to themselves. When no listing leg
  // ran, the ids recorded on the Card stand.
  const invitation = listing ? legs[legs.length - 1] : sync;
  const listingEventIds = listingLegs.length
    ? Object.assign({}, ...listingLegs.map((leg) => leg.eventIds))
    : { ...listing?.googleEventIds };
  // Each leg links the entries it wrote and read back, so a partial sync shows
  // exactly what is live. The Card is synced, and its invite Tasks close, only
  // when every leg is.
  const linkedEventIds = legs.filter((leg) => leg.state === 'synced').flatMap((leg) => Object.entries(leg.eventIds));
  const publicEntryLive = Boolean(eventLink) && legs[0].state === 'synced';
  const updated = await updateCardAdditive(client, reserved, current => {
    // A copy a synced leg restored under a new id leaves the Card's link to the old one dead.
    const invites = withoutSupersededInvites(current, { ...listingCopyIds, ...eventIds }, Object.fromEntries(linkedEventIds));
    if (publicEntryLive) {
      // Exactly one DTC events row: the standalone entry the public leg owns.
      for (let index = invites.length - 1; index >= 0; index--) {
        if (invites[index].calendar === PUBLIC_DTC_EVENTS_CALENDAR) invites.splice(index, 1);
      }
    }
    for (const [calendar, eventId] of linkedEventIds) {
      const index = invites.findIndex(entry => entry.calendar === calendar && entry.eventId === eventId);
      const entry = {
        calendar, eventId, url: calendarInviteUrl(calendar, eventId), createdAt: new Date().toISOString(), createdBy: actorId,
        // Silent copies (the Card's own or its listing's) and the public entry are named for the event.
        ...(silentPublicEvent || calendar === PUBLIC_DTC_EVENTS_CALENDAR || isListingEntry(calendar, eventId) ? { label: card.title || 'Public event' } : {}),
      };
      if (index < 0) invites.push(entry);
      else {
        const refreshed = { ...invites[index] };
        delete refreshed.staleAt;
        invites[index] = { ...refreshed, ...entry };
      }
    }
    return {
      calendarInvites: invites,
      eventTime: {
        ...pending, googleEventIds: invitation.eventIds, sync: sync.state, ...(zoom ? { zoomUrl: zoom.url } : {}), ...(sync.state === 'deferred' ? { reason: sync.reason } : {}),
        ...(listing ? { listing: { ...listing, googleEventIds: listingEventIds } } : {}),
      },
    };
  });
  let storedHold: CalendarHold | undefined;
  if (linkedHold) {
    const preservedTopic = linkedHold.topic || (podcastTitle && linkedHold.title && !isPodcastInviteTitle(linkedHold.title) ? confirmedTitle(linkedHold.title) : undefined);
    // The public entry belongs to the Card, so releasing the hold never has to touch it.
    const inviteEventIds = Object.fromEntries(Object.entries(invitation.eventIds).filter(([calendar]) => calendar !== PUBLIC_DTC_EVENTS_CALENDAR));
    storedHold = {
      ...linkedHold, ...interval, cardId: card.id, title: confirmedTitle(inviteTitle), ...(preservedTopic ? { topic: preservedTopic } : {}), date: todayIn(interval.timeZone, new Date(interval.startIso)),
      googleTitle: confirmedTitle(inviteTitle), guestRef: guests[0], ...(documentUrl ? { documentUrl } : {}),
      status: 'confirmed', confirmedAt: linkedHold.confirmedAt || new Date().toISOString(),
      googleEventIds: inviteEventIds, googleSync: { state: sync.state, ...(sync.state === 'deferred' ? { reason: sync.reason } : {}) },
      updatedAt: new Date().toISOString(), version: linkedHold.version + 1,
    };
    await putCalendarHold(client, storedHold);
  }
  const taskClosure: InviteTaskClosureOutcome = sync.state === 'synced'
    ? await closeCardInviteTasks(client, updated, actorId)
    : {
        outcome: 'not_attempted',
        message: 'Calendar event sync was deferred; invite task closure was not attempted.',
        tasks: [],
      };
  const finalCard = (await getCardConsistent(client, updated.id))!;
  const inviteResult: CardInviteSyncResult = {
    outcome: sync.state === 'deferred' ? 'deferred' : silentListing ? 'synced' : 'sent',
    state: sync.state,
    eventKey,
    googleEventIds: sync.eventIds,
    calendarInvites: finalCard.calendarInvites || [],
    ...(sync.state === 'deferred' ? { reason: sync.reason } : {}),
  };
  return {
    card: finalCard,
    sync,
    invite: inviteResult,
    taskClosure,
    ...(storedHold ? { hold: storedHold } : {}),
  };
}

/**
 * The public DTC events entry of a Card whose private invitation stays as it
 * is (the event lifecycle's `hold_<cardId>`, or a live Card-owned invitation
 * at an unchanged slot): written, or moved in place, at the real
 * event time without reading or writing the invitation, so its guests and
 * their responses stay exactly as they are. The entry is the Card's own
 * listing (`card:<cardId>`), which the lifecycle and a release keep.
 */
export async function syncCardPublicEntry(
  client: DynamoDBDocumentClient, card: Card,
  interval: { startIso: string; endIso: string; timeZone: string },
  deps: HoldGoogleDeps, actorId: string,
): Promise<{ card: Card; sync: HoldGoogleResult } | null> {
  const eventLink = await eventLinkForEventCard(client, card);
  if (!eventLink) return null;
  if (!card.eventTime) throw new CardInviteConflictError('The Card has no event time to place its public entry beside.');
  const listing = card.eventTime.listing;
  const listingKey = listing?.eventKey || `card:${card.id}`;
  // Without a listing, a Card-owned invitation records its public entry beside the invitation's ids.
  const publicCopyIds: Record<string, string> = Object.fromEntries(Object.entries(listing?.googleEventIds || card.eventTime.googleEventIds)
    .filter(([calendar]) => calendar === PUBLIC_DTC_EVENTS_CALENDAR));
  // A guest invite Card's description is internal; the public subtitle is a legacy Luma event's own.
  const { subtitle, waiting } = await publicSubtitle(eventLink, deps.fetchImpl);
  const sync: HoldGoogleResult = waiting
    ? { state: 'deferred', reason: SUBTITLE_REASON, eventIds: publicCopyIds }
    : await syncPublicCalendarEntry({
      eventKey: listingKey, summary: card.title || 'DataTalks.Club event', subtitle, eventLink,
      startIso: interval.startIso, endIso: interval.endIso, timeZone: interval.timeZone,
    }, deps, publicCopyIds);
  if (sync.state !== 'synced') return { card, sync };
  const publicId = sync.eventIds[PUBLIC_DTC_EVENTS_CALENDAR];
  const updated = await updateCardAdditive(client, card, current => {
    if (!current.eventTime) throw new CardInviteConflictError('The Card event time was removed while its public entry synced; rerun cards time.');
    // Exactly one DTC events row: the standalone entry this leg owns.
    const invites = (current.calendarInvites || []).filter(invite => invite.calendar !== PUBLIC_DTC_EVENTS_CALENDAR);
    invites.unshift({
      calendar: PUBLIC_DTC_EVENTS_CALENDAR, eventId: publicId, url: calendarInviteUrl(PUBLIC_DTC_EVENTS_CALENDAR, publicId),
      createdAt: new Date().toISOString(), createdBy: actorId, label: card.title || 'Public event',
    });
    const currentListing = current.eventTime.listing;
    return {
      calendarInvites: invites,
      eventTime: {
        ...current.eventTime,
        listing: { eventKey: currentListing?.eventKey || listingKey, googleEventIds: { ...(currentListing?.googleEventIds || {}), [PUBLIC_DTC_EVENTS_CALENDAR]: publicId } },
      },
    };
  });
  return { card: updated, sync };
}

/** Date-only `cards time` for site-scheduled cards: no Google event, no Zoom, no guest email. */
async function setSiteScheduledTime(
  client: DynamoDBDocumentClient, card: Card,
  interval: { startIso: string; endIso: string; timeZone: string; durationMinutes: number }, guests: string[],
): Promise<{ card: Card; sync: HoldGoogleResult; invite: CardInviteSyncResult; taskClosure: InviteTaskClosureOutcome; hold?: CalendarHold }> {
  const eventKey = card.eventTime?.eventKey || `card:${card.id}`;
  const updated = await updateCard(client, card.id, {
    expectedVersion: card.version,
    patch: { eventTime: { ...interval, eventKey, googleEventIds: {}, sync: 'synced', syncStartedAt: new Date().toISOString() }, guestEmails: guests },
  });
  const reason = 'AISHL cards are scheduled by the AISHL site event; no calendar invite or Zoom was created.';
  const sync: HoldGoogleResult = { state: 'synced', eventIds: {} };
  return {
    card: updated, sync,
    invite: { outcome: 'sent', state: 'synced', eventKey, googleEventIds: {}, calendarInvites: updated.calendarInvites || [], reason } as CardInviteSyncResult,
    taskClosure: { outcome: 'not_attempted', message: reason, tasks: [] } as InviteTaskClosureOutcome,
  };
}

export interface CardInviteCheck {
  state: 'verified' | 'deferred';
  /** Linked invites Google no longer has (marked `staleAt`). */
  stale: CardCalendarInvite[];
  reason?: string;
}

/**
 * The Card's invite links without the ones a calendar sync leaves dead. On a
 * calendar where the sync now records an event id, a link to another id is
 * dead when the sync started from it — Google no longer had that copy and the
 * sync restored the event under a new id — or when it was already marked
 * stale. A listing's own entries are not the invitation's and stay.
 */
export function withoutSupersededInvites(
  card: Pick<Card, 'calendarInvites' | 'eventTime'>,
  previousIds: Record<string, string>,
  currentIds: Record<string, string>,
): CardCalendarInvite[] {
  const listing = new Set(Object.entries(card.eventTime?.listing?.googleEventIds || {})
    .map(([calendar, eventId]) => `${calendar} ${eventId}`));
  return (card.calendarInvites || []).filter(invite =>
    !currentIds[invite.calendar]
    || currentIds[invite.calendar] === invite.eventId
    || listing.has(`${invite.calendar} ${invite.eventId}`)
    || (!invite.staleAt && previousIds[invite.calendar] !== invite.eventId));
}

/**
 * Ask Google whether each linked invite still exists and mark the ones it
 * reports gone as stale. A stale invite stays listed until it is unlinked;
 * no Google event is ever deleted.
 */
export async function verifyCardInvites(
  client: DynamoDBDocumentClient, card: Card, deps: HoldGoogleDeps,
): Promise<{ card: Card; check: CardInviteCheck }> {
  const live = (card.calendarInvites || []).filter(invite => !invite.staleAt);
  const result = await findGoneGoogleEvents(live.map(({ calendar, eventId }) => ({ calendar, eventId })), deps);
  const staleOf = (current: Card) => (current.calendarInvites || []).filter(invite => invite.staleAt);
  if (result.state === 'deferred') return { card, check: { state: 'deferred', stale: staleOf(card), reason: result.reason } };
  if (!result.gone.length) return { card, check: { state: 'verified', stale: staleOf(card) } };
  const gone = new Set(result.gone.map(({ calendar, eventId }) => `${calendar} ${eventId}`));
  const staleAt = new Date().toISOString();
  const updated = await updateCardAdditive(client, card, current => ({
    calendarInvites: (current.calendarInvites || []).map(invite =>
      !invite.staleAt && gone.has(`${invite.calendar} ${invite.eventId}`) ? { ...invite, staleAt } : invite),
  }));
  return { card: updated, check: { state: 'verified', stale: staleOf(updated) } };
}

/** Adopt one already-existing Google event without editing or notifying anyone. */
export async function adoptCardInvite(
  client: DynamoDBDocumentClient,
  card: Card,
  input: { eventId: string; calendar: string; label?: string },
  deps: HoldGoogleDeps,
  actorId: string,
): Promise<{ card: Card; invite: CardCalendarInvite; taskClosure: InviteTaskClosureOutcome }> {
  if (input.calendar !== PUBLIC_DTC_EVENTS_CALENDAR && !resolveHoldGoogleCalendars(deps.calendarIds).includes(input.calendar)) {
    throw new CardInviteInputError(`Calendar ${input.calendar} is not one of the configured DataOps calendars.`);
  }
  const existing = (card.calendarInvites || []).find(invite =>
    invite.eventId === input.eventId && invite.calendar === input.calendar && !invite.staleAt);
  if (existing) return finishAdoptedInvite(client, card, existing, actorId);

  const verified = await findGoneGoogleEvents([{ eventId: input.eventId, calendar: input.calendar }], deps);
  if (verified.state === 'deferred') throw new CardInviteGoogleError(verified.reason);
  if (verified.gone.length) {
    throw new CardInviteInputError(`Google event ${input.eventId} does not exist on ${input.calendar}.`);
  }
  if (input.calendar === PUBLIC_DTC_EVENTS_CALENDAR) {
    const fetched = await fetchGoogleEvent(input.eventId, input.calendar, deps);
    if (fetched.state !== 'ok') throw new CardInviteGoogleError(fetched.state === 'deferred' ? fetched.reason : 'The public calendar event is no longer available.');
    const unsafe = fetched.event as typeof fetched.event & { conferenceData?: unknown };
    const details = `${unsafe.description || ''}\n${unsafe.location || ''}`;
    if (unsafe.attendees?.length || unsafe.conferenceData || /zoom\.us|ops\.dtcdev\.click/i.test(details)) {
      throw new CardInviteInputError('The public DTC events calendar only accepts attendee-free entries without Zoom or internal document links.');
    }
  }

  const now = new Date().toISOString();
  let adopted: CardCalendarInvite = {
    eventId: input.eventId,
    calendar: input.calendar,
    url: calendarInviteUrl(input.calendar, input.eventId),
    ...(input.label ? { label: input.label } : {}),
    createdAt: now,
    createdBy: actorId,
  };
  const updated = await updateCardAdditive(client, card, current => {
    const invites = [...(current.calendarInvites || [])];
    const index = invites.findIndex(invite => invite.eventId === input.eventId && invite.calendar === input.calendar);
    if (index < 0) invites.push(adopted);
    else {
      const currentInvite = invites[index];
      const refreshed = { ...currentInvite };
      delete refreshed.staleAt;
      adopted = {
        ...refreshed,
        url: currentInvite.url || adopted.url,
        ...(currentInvite.label || !input.label ? {} : { label: input.label }),
        ...(currentInvite.createdAt ? {} : { createdAt: now }),
        ...(currentInvite.createdBy ? {} : { createdBy: actorId }),
      };
      invites[index] = adopted;
    }
    return { calendarInvites: invites };
  });
  return finishAdoptedInvite(client, updated, adopted, actorId);
}

async function finishAdoptedInvite(
  client: DynamoDBDocumentClient,
  card: Card,
  invite: CardCalendarInvite,
  actorId: string,
): Promise<{ card: Card; invite: CardCalendarInvite; taskClosure: InviteTaskClosureOutcome }> {
  const taskClosure = calendarsMissingInvite(card).length === 0
    ? await closeCardInviteTasks(client, card, actorId)
    : {
      outcome: 'not_attempted' as const,
      message: 'A live invite is still needed on another required calendar; invite task closure was not attempted.',
      tasks: [],
    };
  const finalCard = (await getCardConsistent(client, card.id))!;
  const finalInvite = (finalCard.calendarInvites || []).find(entry =>
    entry.eventId === invite.eventId && entry.calendar === invite.calendar) || invite;
  return { card: finalCard, invite: finalInvite, taskClosure };
}

/**
 * Unlink an invite reference (every calendar copy of `eventId`, or only the
 * one on `calendar`) from the Card. Without `deleteEvent` the Google event is
 * never touched. With it, the event is deleted first (organizer copy with
 * sendUpdates=none, so nobody is notified; the invite uses the shared fixed
 * Zoom room, so no meeting exists to clean up) and the reference is dropped
 * only once Google confirms. The invitation `cards time` owns can be removed
 * only when it is stale (gone in Google) or being deleted; a live one is moved
 * with `cards time`. Removing an owned invite also clears it from `eventTime`.
 */
export async function unlinkCardInvite(
  client: DynamoDBDocumentClient, card: Card, eventId: string, calendar?: string,
  options: { deleteEvent?: boolean; deps?: HoldGoogleDeps } = {},
): Promise<{ card: Card; removed: CardCalendarInvite[] }> {
  const matches = (invite: CardCalendarInvite) => invite.eventId === eventId && (!calendar || invite.calendar === calendar);
  const removed = (card.calendarInvites || []).filter(matches);
  if (!removed.length) throw new CardInviteInputError(`Card ${card.id} links no invite ${eventId}${calendar ? ` on ${calendar}` : ''}`);
  // The invitation and the listing beside it are both this Card's own entries from cards time.
  const owned = (invite: CardCalendarInvite) =>
    card.eventTime?.googleEventIds?.[invite.calendar] === invite.eventId
    || card.eventTime?.listing?.googleEventIds?.[invite.calendar] === invite.eventId;
  if (!options.deleteEvent && removed.some(invite => owned(invite) && !invite.staleAt)) {
    throw new CardInviteConflictError(`Invite ${eventId} is this Card's own invitation from cards time; move it with: dataops cards time ${card.id} --at "YYYY-MM-DD HH:MM" (or delete it with: dataops cards invite remove ${card.id} ${eventId} --delete-event)`);
  }
  if (options.deleteEvent) {
    if (!options.deps) throw new Error('deleteEvent needs calendar dependencies');
    const result = await deleteHoldGoogleEvents(
      Object.fromEntries(removed.map(invite => [invite.calendar, invite.eventId])),
      { ...options.deps, sendUpdates: 'none' },
    );
    if (result.state === 'deferred') throw new CardInviteConflictError(`Google event not deleted, invite kept: ${result.reason}`);
  }
  const updated = await updateCardAdditive(client, card, current => {
    const ownedCalendars = removed.filter(owned).map(invite => invite.calendar);
    const eventIds = { ...(current.eventTime?.googleEventIds || {}) };
    const listingIds = { ...(current.eventTime?.listing?.googleEventIds || {}) };
    for (const cal of ownedCalendars) {
      delete eventIds[cal];
      delete listingIds[cal];
    }
    return {
      calendarInvites: (current.calendarInvites || []).filter(invite => !matches(invite)),
      ...(current.eventTime && ownedCalendars.length ? {
        eventTime: {
          ...current.eventTime, googleEventIds: eventIds,
          ...(current.eventTime.listing ? { listing: { ...current.eventTime.listing, googleEventIds: listingIds } } : {}),
        },
      } : {}),
    };
  });
  return { card: updated, removed };
}

/**
 * `cards time` dates an undated ("date TBD") event Card, and keeps a Card
 * whose date followed its invitation on the invitation's day: the Card date
 * becomes the event day and its open Template Tasks are re-dated from their
 * offsets. A Card dated independently of its invitation keeps its date.
 */
export async function adoptEventDate(
  client: DynamoDBDocumentClient, card: Card, previous: Card['eventTime'],
): Promise<{ card: Card; movedTasks: number }> {
  if (!card.eventTime || card.eventTime.sync !== 'synced') return { card, movedTasks: 0 };
  const date = todayIn(card.eventTime.timeZone, new Date(card.eventTime.startIso));
  if (card.anchorDate === date) return { card, movedTasks: 0 };
  const updated = await updateCardAdditive(client, card, () => ({ anchorDate: date }));
  const { updatedCount } = await redateCardTemplateTasks(client, { ...updated, anchorDate: date }, {
    previousAnchorDate: card.anchorDate,
    reason: `Adopted event date ${date}`,
  });
  return { card: (await getCardConsistent(client, updated.id))!, movedTasks: updatedCount };
}
