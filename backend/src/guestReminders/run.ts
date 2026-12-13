/**
 * The guest reminder automation: sends the week-before, day-before and day-of reminders
 * of every confirmed podcast, webinar and workshop guest, with no person or
 * agent in the loop.
 *
 * Each run looks at the open reminder Tasks (`remind-guest-7d`,
 * `remind-guest-1d`), and for each one whose window is open it resolves every
 * placeholder of its knowledge template section from structured data (the
 * Card, its private guest calendar invite, the DTC site event, the guest
 * intake), sends it through the same path as `dataops email send-template`
 * and completes the Task with the Gmail message ID.
 *
 * It fails closed. When any fact is missing (no guest email, no DTC event, no
 * Zoom link on the guest's private invite, an unapproved template...) nothing
 * is sent: the Task stays open with a BLOCKED note naming what to fill, it
 * surfaces in the owner's queue, and the dev alert channel is paged when the
 * event is close or a template blocker is detected during preflight. The next
 * run sends when due once the blocker is fixed.
 *
 * The speaker's Zoom link is private. It is read from the guest's own calendar
 * invite (and the Card's `eventTime.zoomUrl`, where the invite flow records
 * it) and goes only to the guest. If the DTC site event's public join URL is
 * that same room, the run refuses to send and raises the leak instead.
 */
import { randomUUID } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { dtcEventPageUrlsForEventCard } from '../calendar/eventLinks';
import { inviteStartIso } from '../calendar/holds';
import { fetchGoogleEvent, HOLD_ORGANIZER, type HoldGoogleDeps, type LiveGoogleEvent } from '../calendar/holdGoogleSync';
import { EVENT_CARD_FORMATS, type EventCardFormat } from '../cards/eventFormats';
import { calendarInviteDeps } from '../db/calendarHolds';
import { getCardConsistent, listAllCards, updateCardAdditive } from '../db/cards';
import { CardLifecycleConflictError } from '../db/taskCardLifecycle';
import {
  createTask,
  getTaskConsistent,
  listTasksByCardConsistent,
  listTasksByStatus,
  TaskVersionConflictError,
  updateTask,
} from '../db/tasks';
import { getTemplate } from '../db/templates';
import { deliverKnowledgeTemplateEmail, renderKnowledgeTemplateSection } from '../emailTemplates/sendTemplate';
import { getGuestIntakeJob, type GuestIntakeJob } from '../events/guestIntakeStore';
import { publishOperatorAlarm } from '../export/dynamoPitrCheck';
import { getPerson } from '../db/people';
import { listCrmRecords } from '../db/sponsorCrm';
import { OPERATIONS_SENDER, OWNER_WORK_EMAIL } from '../identity/operatingIdentities';
import { resolveNativeEventQna } from '../qna/service';
import { makeTaskHistoryEvent } from '../routes/taskValidation';
import { getEventByPublicId, publicIdFromEventUrl, type SiteEvent } from '../sitePublish/siteClient';
import { berlinDate } from '../sponsorFinance/core';
import { deliverRenderedEmail, lookupGmailMessageById } from '../sponsorDocs/emailDelivery';
import { loadKnowledgeEmailTemplate, type KnowledgeEmailTemplate } from '../sponsorDocs/knowledgeEmailTemplate';
import type { Card, GuestReminderState, Task, Template } from '../types';
import {
  GUEST_REMINDER_ACTOR,
  GUEST_REMINDER_ALERT_MINUTES,
  GUEST_REMINDER_SECTIONS,
  GUEST_REMINDER_TEMPLATE_ID,
  occurrenceReminderSource,
  occurrenceReminderTaskId,
  parseOccurrenceReminderSource,
  reminderMessageIdHeader,
  reminderWindow,
  sectionByKey,
  sectionForTask,
  windowPhase,
  type GuestReminderSection,
  type ReminderWindow,
} from './schedule';
import {
  DTC_HOST,
  firstName,
  isZoomUrl,
  joinNames,
  placeholdersIn,
  programTypeFact,
  resolvePlaceholders,
  zoomMeetingNumber,
  type Fact,
  type ReminderFacts,
} from './values';
import { mailtoAddresses, resolveSpeakerRecipients, type EmailClaim, type SpeakerIdentity, type SpeakerResolution } from './speakers';

export const GUEST_REMINDER_AUTOMATION_ID = 'guest-reminders';
// Give the current Lambda invocation and Gmail time to finish before reclaiming a send.
const SEND_CLAIM_GRACE_MS = 2 * 60_000;

/** How far back and ahead of today the run looks for open reminder Tasks by their date. */
const TASK_DATE_LOOKBACK_DAYS = 30;
const TASK_DATE_LOOKAHEAD_DAYS = 10;
/** Before its window opens, a reminder is checked this early so a missing field is raised while there is time to fill it. */
const PREFLIGHT_MINUTES = 2 * 24 * 60;
const RSVP_LINE = 'Invite not accepted line';

/** Addresses that are never the guest: DataTalks.Club's own mailboxes. */
const HOUSE_ADDRESSES = new Set([OWNER_WORK_EMAIL, OPERATIONS_SENDER].map((address) => address.toLowerCase()));

export interface GuestReminderDeps {
  /** The DTC site event by public id; the live site client by default. */
  siteEvent?: (publicId: number) => Promise<SiteEvent | null>;
  /** Google Calendar access for reading the guest's private invite. */
  calendar?: HoldGoogleDeps;
  /** Shared dev alert channel. */
  pageOperator?: typeof publishOperatorAlarm;
}

export interface GuestReminderRunOptions {
  now?: Date;
  /** Resolve and render everything, write nothing, send nothing. */
  dryRun?: boolean;
  /** Only this Card's reminder Tasks. */
  cardId?: string;
  deps?: GuestReminderDeps;
}

export type GuestReminderOutcomeState =
  | 'scheduled'
  | 'would-send'
  | 'sent'
  | 'blocked'
  | 'superseded'
  | 'missed'
  | 'not-applicable'
  | 'busy'
  | 'error';

export interface GuestReminderEmailPreview {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  threadId?: string;
  templateRevision: string;
}

export interface GuestReminderOutcome {
  taskId: string;
  cardId: string;
  cardTitle: string;
  section: GuestReminderSection['key'];
  state: GuestReminderOutcomeState;
  eventStart?: string;
  opensAt?: string;
  closesAt?: string;
  blockers?: string[];
  /**
   * Every structured field a reminder can use, independent of the template
   * text: `ok`, or what is missing and how to fill it. The Zoom link itself is
   * never echoed here.
   */
  fields?: Record<string, string>;
  /**
   * The DTC speakers the reminder is addressed to, each with the guest email
   * verified as theirs, and the other guests of the invite, who stay on it
   * but are not reminder recipients.
   */
  recipients?: { speakers: Array<{ short: string; name: string; email: string; source: string }>; otherAttendees: string[] };
  guestRsvps?: GuestRsvp[];
  notifyOrin?: boolean;
  email?: GuestReminderEmailPreview;
  gmailMessageId?: string;
  message?: string;
}

export interface GuestReminderRunResult {
  dryRun: boolean;
  at: string;
  outcomes: GuestReminderOutcome[];
  counts: Record<GuestReminderOutcomeState, number>;
}

/** Everything one reminder needs, read once per Card. */
interface CardContext {
  card: Card;
  templateType: string | undefined;
  tasks: Task[];
  /** Every guest on the private guest invite (`Card.guestEmails`), speakers or not. */
  guests: string[];
  /** Who the reminder goes to: one verified email per DTC speaker, a subset of `guests`. */
  speakers: SpeakerResolution;
  guestRsvps: GuestRsvp[];
  inviteProblem?: string;
  siteEvent: SiteEvent | null;
  facts: Omit<ReminderFacts, 'timing'>;
  /** Problems that block every reminder of this Card, beyond the placeholders. */
  blockers: string[];
  /** A guest-less event (only the host speaks): reminders do not apply. */
  noGuest: boolean;
  /** The Zoom link read from the live invite when the Card does not record it yet. */
  zoomBackfill?: string;
}

type RsvpStatus = 'accepted' | 'needsAction' | 'tentative' | 'declined' | 'unknown';
interface GuestRsvp { email: string; status: RsvpStatus }

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const known = (value: string): Fact => ({ ok: true, value });
const unknown = (problem: string): Fact => ({ ok: false, problem });

function gmailUrl(messageId: string): string {
  return `https://mail.google.com/mail/u/${OPERATIONS_SENDER}/#all/${encodeURIComponent(messageId)}`;
}

/** A Gmail thread id from a Gmail web link saved on a Task (`#sent/<id>`, `#all/<id>`, `#inbox/<id>`). */
export function gmailThreadIdFromLink(link: string | undefined): string | undefined {
  const match = String(link || '').match(/^https:\/\/mail\.google\.com\/mail\/[^#]*#(?:sent|all|inbox|label\/[^/]+)\/([0-9a-f]{16})$/i);
  return match ? match[1] : undefined;
}

function sameInstant(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = Date.parse(String(left || ''));
  const b = Date.parse(String(right || ''));
  return Number.isFinite(a) && Number.isFinite(b) && a === b;
}

function normalizeIso(value: string | null | undefined): string | null {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// ── Facts ──────────────────────────────────────────────────────────────

async function readSiteEvent(client: DynamoDBDocumentClient, card: Card, deps: GuestReminderDeps): Promise<{ event: SiteEvent | null; problem?: string }> {
  const pageUrls = await dtcEventPageUrlsForEventCard(client, card);
  if (pageUrls.length > 1) {
    return {
      event: null,
      problem: `the Card links multiple DTC site Event pages (${pageUrls.join(', ')}); keep only this event's public_url`,
    };
  }
  const pageUrl = pageUrls[0] || null;
  const publicId = pageUrl ? publicIdFromEventUrl(pageUrl) : null;
  if (!publicId) return { event: null, problem: 'the Card has no DTC site "Event page" link; publish the event on datatalks.club and save its public_url as the Card "Event page" link' };
  try {
    const event = await (deps.siteEvent || getEventByPublicId)(publicId);
    if (!event) return { event: null, problem: `DTC event ${publicId} does not exist on datatalks.club; fix the Card "Event page" link` };
    return { event };
  } catch (error) {
    return { event: null, problem: `DTC event ${publicId} could not be read (${(error as Error).message})` };
  }
}

interface GuestSpeakers {
  names: Fact;
  noGuest: boolean;
  resolution: SpeakerResolution;
  guestTimeZone?: string;
}

/** The public DTC speakers of the event, the host excluded, named from the event or the People register. */
async function eventSpeakers(client: DynamoDBDocumentClient, card: Card, siteEvent: SiteEvent | null): Promise<SpeakerIdentity[]> {
  const listed = (siteEvent?.speakers || [])
    .map((speaker) => (typeof speaker === 'string' ? { short: speaker, name: '' } : speaker as { short?: string; name?: string }))
    .map((speaker) => ({ short: String(speaker.short || '').trim(), name: String(speaker.name || '').trim() }))
    .filter((speaker) => speaker.short && speaker.short !== DTC_HOST.short);
  if (listed.every((speaker) => speaker.name)) return listed;
  const people = (await Promise.all((card.people || []).map((id) => getPerson(client, id).catch(() => undefined))))
    .filter((person): person is NonNullable<typeof person> => Boolean(person));
  return listed.map((speaker) => speaker.name ? speaker : { ...speaker, name: people.find((person) => person.slug === speaker.short)?.name?.trim() || '' });
}

/** Structured records tying a guest email to a person: the guest intake, the Card "Guest email" link, CRM contacts. */
async function guestEmailClaims(client: DynamoDBDocumentClient, card: Card, guests: string[], intake: GuestIntakeJob | null): Promise<{ claims: EmailClaim[]; problem?: string }> {
  const claims: EmailClaim[] = [];
  if (intake?.guestEmail) claims.push({ email: intake.guestEmail.toLowerCase(), ...(intake.guestName?.trim() ? { name: intake.guestName.trim() } : {}), source: 'guest intake' });
  for (const link of card.cardLinks || []) {
    if (link.name?.trim().toLowerCase() !== 'guest email') continue;
    for (const email of mailtoAddresses(link.url)) claims.push({ email, source: 'Card "Guest email" link' });
  }
  if (guests.length) {
    const wanted = new Set(guests);
    let contacts: Awaited<ReturnType<typeof listCrmRecords>>;
    // Unread is not verified: without CRM, a guest email could belong to someone else.
    try { contacts = await listCrmRecords(client, 'contact'); } catch (error) {
      return { claims, problem: `the CRM contacts could not be read to verify the speaker's address (${(error as Error).message}); the next run tries again` };
    }
    for (const contact of contacts) {
      const name = typeof contact.name === 'string' ? contact.name.trim() : '';
      const emails = Array.isArray(contact.emails) ? contact.emails : [];
      for (const value of emails) {
        const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
        if (wanted.has(email)) claims.push({ email, ...(name ? { name } : {}), source: 'CRM contact' });
      }
    }
  }
  return { claims };
}

async function guestSpeakers(client: DynamoDBDocumentClient, card: Card, guests: string[], siteEvent: SiteEvent | null): Promise<GuestSpeakers> {
  const speakers = await eventSpeakers(client, card, siteEvent);
  const intake = card.guestIntake?.jobId ? await getGuestIntakeJob(client, card.guestIntake.jobId).catch(() => null) : null;
  if (guests.length === 0 && siteEvent && speakers.length === 0) {
    return { names: unknown('the event has no guest'), noGuest: true, resolution: { ok: false, problem: 'the event has no guest', otherAttendees: [] } };
  }
  const claimed = await guestEmailClaims(client, card, guests, intake);
  const resolution: SpeakerResolution = claimed.problem
    ? { ok: false, problem: claimed.problem, otherAttendees: guests }
    : resolveSpeakerRecipients({ speakers, guests, claims: claimed.claims });
  if (!resolution.ok) return { names: unknown(resolution.problem), noGuest: false, resolution };
  const intakeEmail = intake?.guestEmail?.toLowerCase();
  const names = resolution.speakers.map((speaker) => speaker.name
    ? firstName(speaker.name)
    : (intakeEmail === speaker.email && intake?.guestName?.trim() ? firstName(intake.guestName) : ''));
  const unnamed = resolution.speakers.filter((_, index) => !names[index]).map((speaker) => speaker.short);
  const guestTimeZone = resolution.speakers.length === 1 && intakeEmail === resolution.speakers[0].email ? intake?.guestTimezone : undefined;
  return {
    names: unnamed.length
      ? unknown(`DTC speaker ${unnamed.join(', ')} has no name on the event or the People register; set the speaker name`)
      : known(joinNames(names)),
    noGuest: false,
    resolution,
    ...(guestTimeZone ? { guestTimeZone } : {}),
  };
}

const FIX_GUEST_INVITE = 'send or repair the guest calendar invite with `dataops cards time` / `dataops cards invite guests` (sop.events.calendar.create-a-calender-invite-for-the-guests-speaker-for-an-event)';

type GuestInvite = { ok: true; event: LiveGoogleEvent; rsvps: GuestRsvp[] } | { ok: false; problem: string };

function rsvpStatus(status: string | undefined): RsvpStatus {
  switch (status?.toLowerCase()) {
    case 'accepted': return 'accepted';
    case 'needsaction': return 'needsAction';
    case 'tentative': return 'tentative';
    case 'declined': return 'declined';
    default: return 'unknown';
  }
}

async function readGuestInvite(card: Card, guests: string[], calendar: HoldGoogleDeps): Promise<GuestInvite> {
  if (!guests.length) return { ok: false, problem: 'the Card has no guest, so no guest calendar invite' };
  const organizerEventId = card.eventTime?.googleEventIds?.[HOLD_ORGANIZER];
  if (!organizerEventId) {
    return { ok: false, problem: `the Card has no private guest calendar invite on ${HOLD_ORGANIZER}; ${FIX_GUEST_INVITE}` };
  }
  const fetched = await fetchGoogleEvent(organizerEventId, HOLD_ORGANIZER, calendar);
  if (fetched.state === 'gone') return { ok: false, problem: `the guest calendar invite ${organizerEventId} is cancelled or gone; ${FIX_GUEST_INVITE}` };
  if (fetched.state === 'deferred') return { ok: false, problem: `the guest calendar invite could not be read (${fetched.reason})` };
  const live = fetched.event;
  const attendees = new Map(
    (live.attendees || []).map((attendee) => [
      String(attendee.email || '').trim().toLowerCase(),
      rsvpStatus(attendee.responseStatus),
    ]),
  );
  const absent = guests.filter((guest) => !attendees.has(guest));
  if (absent.length) return { ok: false, problem: `${absent.join(', ')} ${absent.length === 1 ? 'is' : 'are'} not on the guest calendar invite; add with \`dataops cards invite guests\`` };
  if (!card.eventTime?.startIso || !sameInstant(live.start?.dateTime, inviteStartIso(card.eventTime.startIso))) {
    return { ok: false, problem: `the guest calendar invite starts at ${live.start?.dateTime || 'an unknown time'}, not five minutes before the event start; ${FIX_GUEST_INVITE}` };
  }
  return { ok: true, event: live, rsvps: guests.map((email) => ({ email, status: attendees.get(email) ?? 'unknown' })) };
}

function speakerZoomFact(card: Card, invite: GuestInvite): { fact: Fact; backfill?: string } {
  if (!invite.ok) return { fact: unknown(invite.problem) };
  const location = String(invite.event.location || '').trim();
  if (!isZoomUrl(location)) return { fact: unknown(`the guest calendar invite has no Zoom link as its location; ${FIX_GUEST_INVITE}; never put it on the DTC event join URL`) };
  const declined = invite.rsvps.filter(({ status }) => status === 'declined').map(({ email }) => email);
  if (declined.length) return { fact: unknown(`${declined.join(', ')} declined the guest calendar invite; confirm a new time before sending a reminder`) };
  const stored = card.eventTime?.zoomUrl;
  if (stored && zoomMeetingNumber(stored) !== zoomMeetingNumber(location)) {
    return { fact: unknown('the Zoom link on the guest calendar invite differs from the one the Card records; repair the invite through DataOps') };
  }
  return { fact: known(location), ...(stored ? {} : { backfill: location }) };
}

async function qnaFact(
  client: DynamoDBDocumentClient,
  card: Card,
  siteEvent: SiteEvent | null,
  siteProblem?: string,
): Promise<Fact> {
  const resolved = await resolveNativeEventQna(client, card, {
    siteEvent,
    siteProblem,
    requireSiteEvent: true,
  });
  return resolved.ok ? known(resolved.url) : unknown(resolved.problem);
}

async function loadCardContext(
  client: DynamoDBDocumentClient,
  card: Card,
  deps: GuestReminderDeps,
  preloaded: { template?: Template | null; tasks?: Task[] } = {},
): Promise<CardContext> {
  const template = preloaded.template !== undefined ? preloaded.template : (card.templateId ? await getTemplate(client, card.templateId) : null);
  const tasks = preloaded.tasks ?? await listTasksByCardConsistent(client, card.id);
  const guests = [...new Set((card.guestEmails || []).map((email) => email.trim().toLowerCase()).filter((email) => email && !HOUSE_ADDRESSES.has(email)))];
  const blockers: string[] = [];

  const site = await readSiteEvent(client, card, deps);
  const siteEvent = site.event;
  const eventPageUrl: Fact = siteEvent?.public_url ? known(siteEvent.public_url) : unknown(site.problem || 'the DTC event has no public page');
  if (siteEvent && ['draft', 'cancelled', 'archived'].includes(String(siteEvent.status || ''))) {
    blockers.push(`DTC event ${siteEvent.public_id} is ${siteEvent.status}, not published`);
  }

  let eventStart: Fact;
  let eventEnd: Fact;
  const time = card.eventTime;
  if (!time?.startIso || !time.endIso) {
    eventStart = unknown('the Card has no event time; set it with `dataops cards time`');
    eventEnd = eventStart;
  } else if (time.status === 'proposed' || time.status === 'released') {
    eventStart = unknown(`the Card event time is ${time.status}, not confirmed`);
    eventEnd = eventStart;
  } else if (!siteEvent) {
    eventStart = unknown(site.problem || 'the DTC event is missing');
    eventEnd = eventStart;
  } else if (!sameInstant(siteEvent.start_datetime, time.startIso) || !sameInstant(siteEvent.end_datetime, time.endIso)) {
    eventStart = unknown(`the DTC event (${siteEvent.start_datetime} to ${siteEvent.end_datetime}) and the Card event time (${time.startIso} to ${time.endIso}) differ; fix whichever is wrong`);
    eventEnd = eventStart;
  } else {
    eventStart = known(time.startIso);
    eventEnd = known(time.endIso);
  }

  const names = await guestSpeakers(client, card, guests, siteEvent);
  const calendar = deps.calendar || await calendarInviteDeps({}, client);
  // Only verified speakers' responses drive reminders. Coordinators keep their invitations.
  const invitees = names.resolution.ok ? names.resolution.speakers.map((speaker) => speaker.email) : guests;
  const invite = await readGuestInvite(card, invitees, calendar);
  const zoom = speakerZoomFact(card, invite);
  const privateUrl = invite.ok ? invite.event.location?.trim() : undefined;
  const publicUrl = String(siteEvent?.zoom_join_url || '').trim();
  const privateMeeting = zoomMeetingNumber(privateUrl);
  if (siteEvent && privateUrl && (privateUrl === publicUrl || (privateMeeting && zoomMeetingNumber(publicUrl) === privateMeeting))) {
    blockers.push(`PRIVACY: the speaker's private Zoom room is set as the public join URL of DTC event ${siteEvent.public_id}, which the site emails to every registrant; clear it with \`dtc events update ${siteEvent.public_id} --join-url ""\` and keep the speaker room only on the guest invite`);
  }

  return {
    card,
    templateType: template?.type,
    tasks,
    guests,
    speakers: names.resolution,
    guestRsvps: invite.ok ? invite.rsvps : invitees.map((email) => ({ email, status: 'unknown' })),
    ...(!invite.ok ? { inviteProblem: invite.problem } : {}),
    siteEvent,
    noGuest: names.noGuest,
    blockers,
    ...(zoom.backfill ? { zoomBackfill: zoom.backfill } : {}),
    facts: {
      guestFirstNames: names.names,
      programType: siteEvent ? programTypeFact(siteEvent.type) : unknown(site.problem || 'the DTC event is missing'),
      eventStart,
      eventEnd,
      eventPageUrl,
      speakerZoomUrl: zoom.fact,
      qnaUrl: await qnaFact(client, card, siteEvent, site.problem),
      eventTitle: siteEvent?.title?.trim() ? known(siteEvent.title.trim()) : unknown(site.problem || 'the DTC event has no title'),
      ...(names.guestTimeZone ? { guestTimeZone: names.guestTimeZone } : {}),
    },
  };
}

const FIELD_LABELS: Array<[keyof Omit<ReminderFacts, 'timing' | 'guestTimeZone'>, string]> = [
  ['guestFirstNames', 'guest name'],
  ['programType', 'event type'],
  ['eventStart', 'event time'],
  ['eventPageUrl', 'DTC event page'],
  ['speakerZoomUrl', 'speaker Zoom link'],
  ['qnaUrl', 'Q&A room'],
];

function fieldReport(context: CardContext): Record<string, string> {
  const report: Record<string, string> = {
    'guest email': context.speakers.ok ? 'ok' : `missing: ${context.speakers.problem}`,
  };
  for (const [key, label] of FIELD_LABELS) {
    const fact = context.facts[key];
    report[label] = fact.ok ? 'ok' : `missing: ${fact.problem}`;
  }
  return report;
}

// ── Template ───────────────────────────────────────────────────────────

/** The `heading` section of the knowledge template and its text block. */
export function findTemplateSection(markdown: string, heading: string): { heading: string; text: string } | null {
  const lines = markdown.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^(#{2,6})\s+(.+?)\s*#*\s*$/);
    if (!match || match[2].trim().toLowerCase() !== heading.toLowerCase()) continue;
    const level = match[1].length;
    let end = lines.length;
    for (let next = index + 1; next < lines.length; next += 1) {
      const nested = /^#+(?=\s)/.exec(lines[next])?.[0].length;
      if (nested && nested <= level) { end = next; break; }
    }
    const fence = lines.slice(index + 1, end).join('\n').match(/```(?:text|txt)?\s*\r?\n([\s\S]*?)\r?\n```/i);
    if (fence) return { heading: match[2].trim(), text: fence[1] };
  }
  return null;
}

/** The `Subject:` line the template gives a subject variant (`1. Week before` then `Subject: ...`). */
export function subjectLine(markdown: string, variant: string): string | null {
  const lines = markdown.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const item = lines[index].match(/^\s*\d+\.\s+(.+?)\s*$/);
    if (!item || item[1].toLowerCase() !== variant.toLowerCase()) continue;
    for (let next = index + 1; next < lines.length; next += 1) {
      if (lines[next].trim()) return /^\s*Subject:/i.test(lines[next]) ? lines[next].trim() : null;
    }
  }
  return null;
}

// ── Task writes ────────────────────────────────────────────────────────

const fingerprint = (blockers: string[]) => blockers.join('\n');

async function patchTask(
  client: DynamoDBDocumentClient,
  task: Task,
  patch: Parameters<typeof updateTask>[2]['patch'],
  options: { history?: Task['taskHistory']; triggerKind: string },
): Promise<Task> {
  return updateTask(client, task.id, {
    currentTask: task,
    expectedVersion: task.version,
    patch,
    historyEvents: options.history || [],
    actorId: GUEST_REMINDER_ACTOR,
    triggerKind: options.triggerKind,
  });
}

function note(text: string) {
  return { id: randomUUID(), text, authorId: GUEST_REMINDER_ACTOR, createdAt: new Date().toISOString() };
}

/** Keep an automation-owned Task out of the queue until the automation should have closed it. */
async function keepScheduled(client: DynamoDBDocumentClient, task: Task, window: ReminderWindow): Promise<void> {
  const wasBlocked = task.guestReminder?.state === 'blocked';
  if (task.notBeforeAt === window.surfacesAt && !wasBlocked) return;
  try {
    await patchTask(client, task, {
      notBeforeAt: window.surfacesAt,
      ...(wasBlocked ? {
        guestReminder: null,
        comment: 'Automatic: DataOps sends this reminder on its own; every field it needs is filled.',
        notesLog: [...(task.notesLog || []), note('Blocker cleared: every field the reminder needs is filled; DataOps sends it when it is due.')],
      } : {}),
    }, { triggerKind: 'guest-reminder-scheduled' });
  } catch (error) {
    if (error instanceof TaskVersionConflictError) {
      const latest = await getTaskConsistent(client, task.id);
      if (latest && latest.notBeforeAt === window.surfacesAt && latest.guestReminder?.state !== 'blocked') return;
    }
    throw error;
  }
}

async function alertBlocked(
  task: Task,
  context: CardContext,
  section: GuestReminderSection,
  blockers: string[],
  pageOperator: typeof publishOperatorAlarm,
  eventStart?: string | null,
): Promise<boolean> {
  const cardUrl = `https://ops.dtcdev.click/cards?cardId=${context.card.id}`;
  const reminder = `${section.label} for "${context.card.title}".`;
  try {
    const alert = await pageOperator({
      alarmName: 'dataops-v1-guest-reminder-blocked',
      description: reminder,
      reason: [reminder, `Card: ${cardUrl}`, `Task: ${task.id}`, ...(eventStart ? [`Event start: ${eventStart}`] : []), ...blockers].join('\n'),
      subject: '[DataOps] Guest reminder blocked',
    });
    if (alert.published) return true;
    console.error(`Guest reminder alert for Task ${task.id} could not be published: no operator topic configured`);
  } catch (error) {
    console.error(`Guest reminder alert for Task ${task.id} could not be published: ${(error as Error).message}`);
  }
  return false;
}

async function block(
  client: DynamoDBDocumentClient,
  task: Task,
  context: CardContext,
  section: GuestReminderSection,
  blockers: string[],
  now: Date,
  options: { pageOperator: typeof publishOperatorAlarm; occurrenceStart?: string | null; alertEarly?: boolean; retainClaim?: boolean },
): Promise<void> {
  const print = fingerprint(blockers);
  const prior = task.guestReminder;
  const eventStart = options.occurrenceStart ?? context.card.eventTime?.startIso;
  const occurrenceStart = normalizeIso(eventStart) || taskRecordedOccurrenceStart(task);
  const soon = eventStart ? Date.parse(eventStart) - now.getTime() <= GUEST_REMINDER_ALERT_MINUTES * 60_000 : true;
  const alertFingerprint = `dev-alert\n${occurrenceStart || ''}\n${print}`;
  const alert = (soon || options.alertEarly) && prior?.alertedFingerprint !== alertFingerprint;
  const alerted = alert ? await alertBlocked(task, context, section, blockers, options.pageOperator, eventStart) : false;
  const claim = options.retainClaim && prior?.state === 'sending' ? prior : undefined;
  const stateKind = claim ? 'sending' : 'blocked';
  const changed = prior?.state !== stateKind || prior.notedFingerprint !== print;
  if (changed || alerted || task.notBeforeAt) {
    const comment = `BLOCKED, ${claim ? 'send unconfirmed' : 'not sent'}: ${blockers.join(' | ')}`;
    const state: GuestReminderState = {
      section: section.key,
      ...(occurrenceStart ? { occurrenceStart } : {}),
      state: stateKind,
      messageIdHeader: claim?.messageIdHeader || reminderMessageIdHeader(task.id, section.key),
      ...(claim?.claimedAt ? { claimedAt: claim.claimedAt } : {}),
      ...(prior?.rsvpNotice ? { rsvpNotice: prior.rsvpNotice } : {}),
      blockers,
      blockedAt: changed ? now.toISOString() : prior?.blockedAt || now.toISOString(),
      notedFingerprint: print,
      ...(alerted ? { alertedFingerprint: alertFingerprint } : prior?.alertedFingerprint ? { alertedFingerprint: prior.alertedFingerprint } : {}),
    };
    await patchTask(client, task, {
      guestReminder: state,
      notBeforeAt: null,
      ...(changed ? { comment, notesLog: [...(task.notesLog || []), note(comment)] } : {}),
      ...(!task.assigneeId && context.card.ownerId ? { assigneeId: context.card.ownerId } : {}),
    }, { triggerKind: 'guest-reminder-blocked' });
  }
  if (alert && !alerted) {
    throw new Error('The guest reminder remains blocked and its dev alert could not be published; the next run retries the alert.');
  }
}

async function skip(
  client: DynamoDBDocumentClient,
  task: Task,
  reason: string,
  now: Date,
  guestReminder?: GuestReminderState,
): Promise<Task> {
  return patchTask(client, task, {
    status: 'skipped',
    skipReason: reason,
    skippedAt: now.toISOString(),
    skippedBy: GUEST_REMINDER_ACTOR,
    notBeforeAt: null,
    comment: reason,
    ...(guestReminder ? {
      guestReminder: {
        ...guestReminder,
        ...(task.guestReminder?.rsvpNotice ? { rsvpNotice: task.guestReminder.rsvpNotice } : {}),
      },
    } : {}),
  }, { history: [makeTaskHistoryEvent('skipped', task, { actorId: GUEST_REMINDER_ACTOR, note: reason })], triggerKind: 'guest-reminder-skipped' });
}

async function complete(
  client: DynamoDBDocumentClient,
  task: Task,
  section: GuestReminderSection,
  sent: { gmailMessageId: string; threadId?: string; sentAt: string; to?: string },
  occurrenceStartIso?: string | null,
): Promise<Task> {
  const fresh = (await getTaskConsistent(client, task.id)) || task;
  const occurrenceStart = normalizeIso(occurrenceStartIso) || taskRecordedOccurrenceStart(fresh);
  const comment = `Sent automatically by DataOps${sent.to ? ` to ${sent.to}` : ''} (${section.label.toLowerCase()}; Gmail message ID: ${sent.gmailMessageId}${sent.threadId ? `, thread ${sent.threadId}` : ''}).`;
  return patchTask(client, fresh, {
    status: 'done',
    completedAt: sent.sentAt,
    completedBy: GUEST_REMINDER_ACTOR,
    link: gmailUrl(sent.gmailMessageId),
    externalStatus: `Gmail message ${sent.gmailMessageId}`,
    comment,
    notBeforeAt: null,
    guestReminder: {
      section: section.key,
      ...(occurrenceStart ? { occurrenceStart } : {}),
      state: 'sent',
      messageIdHeader: reminderMessageIdHeader(task.id, section.key),
      gmailMessageId: sent.gmailMessageId,
      ...(fresh.guestReminder?.rsvpNotice ? { rsvpNotice: fresh.guestReminder.rsvpNotice } : {}),
      ...(sent.threadId ? { threadId: sent.threadId } : {}),
      sentAt: sent.sentAt,
    },
  }, { history: [makeTaskHistoryEvent('completed', fresh, { actorId: GUEST_REMINDER_ACTOR, note: comment })], triggerKind: 'guest-reminder-sent' });
}

// ── Occurrence scoping ─────────────────────────────────────────────────

function confirmedFutureOccurrenceStart(card: Card, now: Date): string | null {
  const time = card.eventTime;
  if (!time?.startIso || !time.endIso) return null;
  if (time.status === 'proposed' || time.status === 'released') return null;
  const startMs = Date.parse(time.startIso);
  const endMs = Date.parse(time.endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  if (startMs <= now.getTime()) return null;
  return new Date(startMs).toISOString();
}

function taskBoundOccurrenceStart(task: Task): string | null {
  return parseOccurrenceReminderSource(task.source)?.occurrenceStart || null;
}

function taskRecordedOccurrenceStart(task: Task): string | null {
  return normalizeIso(task.guestReminder?.occurrenceStart) || taskBoundOccurrenceStart(task);
}

function hasActiveSendClaim(state: GuestReminderState, now: Date): boolean {
  return Boolean(state.claimedAt && now.getTime() - Date.parse(state.claimedAt) < SEND_CLAIM_GRACE_MS);
}

function occurrenceTaskDate(section: GuestReminderSection, occurrenceStartIso: string): string {
  const targetIso = section.key === 'day-of' ? occurrenceStartIso : reminderWindow(section, occurrenceStartIso).opensAt;
  return berlinDate(new Date(targetIso));
}

function occurrenceCreationWindowOpen(section: GuestReminderSection, occurrenceStartIso: string, now: Date): boolean {
  const phase = windowPhase(reminderWindow(section, occurrenceStartIso), now);
  return section.key === 'week-before' ? phase === 'not-yet' : phase !== 'closed';
}

function impliedOccurrenceDates(task: Task, section: GuestReminderSection): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(task.date || ''))) return [];
  const offset = typeof task.templateOffsetDays === 'number'
    ? task.templateOffsetDays
    : task.templateDefinitionSnapshot?.templateOffsetDays;
  if (typeof offset === 'number') return [addDays(task.date, -offset)];
  return section.key === 'week-before' ? [addDays(task.date, 7)] : [task.date, addDays(task.date, 1)];
}

/**
 * Whether a closed (`done` or `skipped`) reminder Task already covers
 * `occurrenceStartIso`. Legacy manual Tasks carry no `guestReminder` metadata,
 * so their implied anchor date and completion timestamp preserve historical
 * receipts without treating an earlier occurrence's send as the new one's.
 */
export function isClosedTaskCoveringOccurrence(
  task: Task,
  section: GuestReminderSection,
  card: Card,
  occurrenceStartIso: string,
): boolean {
  if (task.status !== 'done' && task.status !== 'skipped') return false;
  if (task.guestReminder?.state === 'superseded-occurrence') return false;
  const recorded = taskRecordedOccurrenceStart(task);
  if (recorded) return sameInstant(recorded, occurrenceStartIso);

  const occurrenceAnchorDate = berlinDate(new Date(occurrenceStartIso));
  const implied = impliedOccurrenceDates(task, section);
  if (implied.includes(occurrenceAnchorDate)) return true;

  const resolvedAt = normalizeIso(task.completedAt || task.skippedAt);
  const window = reminderWindow(section, occurrenceStartIso);
  if (resolvedAt && Date.parse(resolvedAt) >= Date.parse(window.opensAt)) return true;

  const syncStartedAt = normalizeIso(card.eventTime?.syncStartedAt);
  const latestImplied = [...implied].sort().at(-1);
  if (
    resolvedAt
    && syncStartedAt
    && Date.parse(resolvedAt) >= Date.parse(syncStartedAt)
    && (!latestImplied || berlinDate(new Date(resolvedAt)) > latestImplied)
  ) {
    return true;
  }
  return false;
}

function hasCompletedEventStream(tasks: Task[], siteEvent?: SiteEvent | null): boolean {
  if (tasks.some((task) => task.templateTaskRef === 'actual-stream' && (task.status === 'done' || task.status === 'skipped'))) {
    return true;
  }
  if (siteEvent) {
    const status = String(siteEvent.status || '').toLowerCase();
    if (['past', 'completed', 'cancelled', 'archived'].includes(status)) return true;
    if (String((siteEvent as { recording_url?: unknown }).recording_url || '').trim()) return true;
  }
  return false;
}

function isOpenTaskForOccurrence(task: Task, currentStartIso: string | null): boolean {
  if (task.status !== 'todo' && task.status !== 'waiting') return false;
  const bound = taskBoundOccurrenceStart(task);
  return !bound || !currentStartIso || sameInstant(bound, currentStartIso);
}

function isDateInGlobalRange(date: string, today: string): boolean {
  return date >= addDays(today, -TASK_DATE_LOOKBACK_DAYS) && date <= addDays(today, TASK_DATE_LOOKAHEAD_DAYS);
}

function mayNeedOccurrenceSynthesis(card: Card, tasks: Task[], now: Date, explicitCard: boolean): boolean {
  if (card.status !== 'active' || card.stage === 'after-event') return false;
  const confirmedStartIso = confirmedFutureOccurrenceStart(card, now);
  if (!confirmedStartIso || hasCompletedEventStream(tasks)) return false;
  const today = berlinDate(now);
  for (const section of GUEST_REMINDER_SECTIONS) {
    if ((card.excludedTemplateTasks?.refs || []).includes(section.taskRef)) continue;
    const sectionTasks = tasks.filter((task) => sectionForTask(task)?.key === section.key);
    if (!reminderSeedTask(section, tasks)) continue;
    if (sectionTasks.some((task) => isOpenTaskForOccurrence(task, confirmedStartIso))) continue;
    if (sectionTasks.some((task) => isClosedTaskCoveringOccurrence(task, section, card, confirmedStartIso))) continue;
    if (!occurrenceCreationWindowOpen(section, confirmedStartIso, now)) continue;
    if (!explicitCard && !isDateInGlobalRange(occurrenceTaskDate(section, confirmedStartIso), today)) continue;
    return true;
  }
  return false;
}

function reminderSeedTask(section: GuestReminderSection, tasks: Task[]): Task | undefined {
  const seedSection = section.sourceSection || section.key;
  const candidates = tasks.filter((task) => sectionForTask(task)?.key === seedSection);
  return candidates.find((task) => task.templateTaskRef === section.taskRef) || candidates[0];
}

function buildOccurrenceReminderTaskData(
  card: Card,
  section: GuestReminderSection,
  occurrenceStartIso: string,
  attempt: number,
  seedTask: Task | undefined,
  dependsOnTaskId: string | undefined,
) {
  const id = occurrenceReminderTaskId(card.id, section.key, occurrenceStartIso, attempt);
  const window = reminderWindow(section, occurrenceStartIso);
  const date = occurrenceTaskDate(section, occurrenceStartIso);
  const description = `Automatic: ${section.label.toLowerCase()}${section.key === 'day-of' ? ' with Zoom' : ''} (${date})`;
  const assigneeId = seedTask?.assigneeId || card.ownerId;
  const dependsOn = section.sourceSection ? seedTask?.dependsOn : (dependsOnTaskId ? [dependsOnTaskId] : undefined);
  return {
    id,
    cardId: card.id,
    description,
    date,
    status: 'todo' as const,
    source: occurrenceReminderSource(section.key, occurrenceStartIso),
    comment: 'Automatic: DataOps sends this reminder on its own; keep the Card fields filled.',
    notBeforeAt: window.surfacesAt,
    instructionDocId: GUEST_REMINDER_TEMPLATE_ID,
    phase: seedTask?.phase || 'pre-event-reminders',
    isMilestone: true,
    proofRequirement: {
      label: 'Gmail message ID of the automated reminder',
      required: true,
      type: 'comment' as const,
    },
    ...(assigneeId ? { assigneeId } : {}),
    ...(seedTask?.tags?.length ? { tags: [...seedTask.tags] } : {}),
    ...(seedTask?.sourceDocIds?.length ? { sourceDocIds: [...seedTask.sourceDocIds] } : {}),
    ...(dependsOn?.length ? { dependsOn: [...dependsOn] } : {}),
  };
}

async function ensureOccurrenceReminderTask(
  client: DynamoDBDocumentClient,
  card: Card,
  section: GuestReminderSection,
  occurrenceStartIso: string,
  attempt: number,
  seedTask: Task | undefined,
  dependsOnTaskId: string | undefined,
  now: Date,
): Promise<Task> {
  const data = buildOccurrenceReminderTaskData(card, section, occurrenceStartIso, attempt, seedTask, dependsOnTaskId);
  for (let retry = 0; retry < 3; retry += 1) {
    const existing = await getTaskConsistent(client, data.id);
    if (existing) return existing;
    try {
      return await createTask(client, data, {
        actorId: GUEST_REMINDER_ACTOR,
        triggerKind: 'guest-reminder-occurrence-created',
        historyEvents: [{
          id: randomUUID(),
          taskId: data.id,
          cardId: card.id,
          action: 'scheduled',
          actorId: GUEST_REMINDER_ACTOR,
          note: `Scheduled ${section.label.toLowerCase()} for event start ${occurrenceStartIso}.`,
          createdAt: now.toISOString(),
        }],
      });
    } catch (error) {
      const after = await getTaskConsistent(client, data.id);
      if (after) return after;
      if (error instanceof CardLifecycleConflictError && retry < 2) continue;
      if (/already exists/i.test((error as Error).message || '') && retry < 2) continue;
      throw error;
    }
  }
  const finalRead = await getTaskConsistent(client, data.id);
  if (finalRead) return finalRead;
  throw new Error(`Could not create occurrence reminder Task ${data.id} for Card ${card.id}`);
}

async function supersedeOccurrenceTask(
  client: DynamoDBDocumentClient,
  task: Task,
  section: GuestReminderSection,
  previousOccurrenceStart: string,
  nextOccurrenceStart: string,
  now: Date,
): Promise<Task> {
  const reason = `Superseded: event rescheduled from ${previousOccurrenceStart} to ${nextOccurrenceStart}.`;
  return skip(client, task, reason, now, {
    section: section.key,
    occurrenceStart: previousOccurrenceStart,
    state: 'superseded-occurrence',
    supersededByOccurrence: nextOccurrenceStart,
    messageIdHeader: reminderMessageIdHeader(task.id, section.key),
  });
}

function replaceTaskInList(tasks: Task[], updated: Task): void {
  const index = tasks.findIndex((item) => item.id === updated.id);
  if (index >= 0) tasks[index] = updated;
  else tasks.push(updated);
}

async function prepareCardReminderTasks(
  client: DynamoDBDocumentClient,
  context: CardContext,
  options: { now: Date; dryRun: boolean; explicitCard: boolean; pageOperator: typeof publishOperatorAlarm },
): Promise<{
  entries: Array<{ section: GuestReminderSection; task: Task }>;
  outcomes: GuestReminderOutcome[];
  tasks: Task[];
}> {
  const { now, dryRun, explicitCard, pageOperator } = options;
  const { card } = context;
  const workingTasks = [...context.tasks];
  const entries: Array<{ section: GuestReminderSection; task: Task }> = [];
  const outcomes: GuestReminderOutcome[] = [];
  const today = berlinDate(now);
  const currentCardStartIso = normalizeIso(card.eventTime?.startIso);
  const confirmedStartIso = confirmedFutureOccurrenceStart(card, now);
  const canSynthesize = confirmedStartIso !== null
    && card.stage !== 'after-event'
    && !context.noGuest
    && !hasCompletedEventStream(workingTasks, context.siteEvent);

  for (const section of GUEST_REMINDER_SECTIONS) {
    const sectionTasks = workingTasks.filter((task) => sectionForTask(task)?.key === section.key);
    let blockedOnStaleClaim = false;

    for (const openTask of sectionTasks.filter((task) => task.status === 'todo' || task.status === 'waiting')) {
      const boundStart = taskBoundOccurrenceStart(openTask);
      if (!boundStart || !currentCardStartIso || sameInstant(boundStart, currentCardStartIso)) continue;

      const prior = openTask.guestReminder;
      if (prior?.state === 'sent' && prior.gmailMessageId) {
        if (!dryRun) {
          const done = await complete(client, openTask, section, {
            gmailMessageId: prior.gmailMessageId,
            threadId: prior.threadId,
            sentAt: prior.sentAt || now.toISOString(),
          }, boundStart);
          replaceTaskInList(workingTasks, done);
        }
        continue;
      }
      if (prior?.state === 'sending') {
        if (hasActiveSendClaim(prior, now)) {
          outcomes.push({ taskId: openTask.id, cardId: card.id, cardTitle: card.title || '', section: section.key, state: 'busy', eventStart: boundStart, message: 'Another run is handling this Task.' });
          blockedOnStaleClaim = true;
          break;
        }
        if (dryRun) {
          const blockers = [`an earlier send for ${boundStart} is still unconfirmed; check Orin's Gmail Sent before rescheduling reminders`];
          outcomes.push({
            taskId: openTask.id,
            cardId: card.id,
            cardTitle: card.title || '',
            section: section.key,
            state: 'blocked',
            eventStart: boundStart,
            blockers,
          });
          blockedOnStaleClaim = true;
          break;
        }
        const lookup = await lookupGmailMessageById({
          messageId: prior.messageIdHeader || reminderMessageIdHeader(openTask.id, section.key),
        });
        if (lookup.state === 'found') {
          const done = await complete(client, openTask, section, {
            gmailMessageId: lookup.messageId,
            threadId: lookup.threadId,
            sentAt: prior.claimedAt || now.toISOString(),
          }, boundStart);
          replaceTaskInList(workingTasks, done);
          continue;
        }
        if (lookup.state === 'unknown') {
          const blockers = [`an earlier send's outcome for ${boundStart} is unknown (${lookup.reason}); check Orin's Gmail Sent for the reminder before anything is resent`];
          await block(client, openTask, { ...context, tasks: workingTasks }, section, blockers, now, { pageOperator, occurrenceStart: boundStart, retainClaim: true });
          outcomes.push({
            taskId: openTask.id,
            cardId: card.id,
            cardTitle: card.title || '',
            section: section.key,
            state: 'blocked',
            eventStart: boundStart,
            blockers,
          });
          blockedOnStaleClaim = true;
          break;
        }
        const skipped = await supersedeOccurrenceTask(client, openTask, section, boundStart, currentCardStartIso, now);
        replaceTaskInList(workingTasks, skipped);
        continue;
      }
      if (!dryRun) {
        const skipped = await supersedeOccurrenceTask(client, openTask, section, boundStart, currentCardStartIso, now);
        replaceTaskInList(workingTasks, skipped);
      }
    }

    if (blockedOnStaleClaim) continue;

    const activeOpen = workingTasks.find((task) => sectionForTask(task)?.key === section.key
      && isOpenTaskForOccurrence(task, currentCardStartIso));
    if (activeOpen) {
      if (explicitCard || isDateInGlobalRange(activeOpen.date, today)) {
        entries.push({ section, task: activeOpen });
      }
      continue;
    }

    if (!canSynthesize || !confirmedStartIso) continue;
    if ((card.excludedTemplateTasks?.refs || []).includes(section.taskRef)) continue;
    const updatedSectionTasks = workingTasks.filter((task) => sectionForTask(task)?.key === section.key);
    const seedTask = reminderSeedTask(section, workingTasks);
    if (!seedTask) continue;
    if (updatedSectionTasks.some((task) => isClosedTaskCoveringOccurrence(task, section, card, confirmedStartIso))) continue;
    if (!occurrenceCreationWindowOpen(section, confirmedStartIso, now)) continue;

    const targetDate = occurrenceTaskDate(section, confirmedStartIso);
    if (!explicitCard && !isDateInGlobalRange(targetDate, today)) continue;

    const attempt = updatedSectionTasks.filter((task) => task.guestReminder?.state === 'superseded-occurrence'
      && sameInstant(taskBoundOccurrenceStart(task), confirmedStartIso)).length;
    const dependsOnWeekId = section.key === 'day-of'
      ? entries.find((entry) => entry.section.key === 'week-before')?.task.id
      : undefined;
    const expectedId = occurrenceReminderTaskId(card.id, section.key, confirmedStartIso, attempt);

    if (dryRun) {
      const existing = workingTasks.find((task) => task.id === expectedId) || await getTaskConsistent(client, expectedId);
      if (existing) {
        if (existing.status === 'todo' || existing.status === 'waiting') {
          replaceTaskInList(workingTasks, existing);
          entries.push({ section, task: existing });
        }
        continue;
      }
      const synthetic: Task = {
        ...buildOccurrenceReminderTaskData(card, section, confirmedStartIso, attempt, seedTask, dependsOnWeekId),
        version: 1,
        taskHistory: [],
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      workingTasks.push(synthetic);
      entries.push({ section, task: synthetic });
      continue;
    }

    const created = await ensureOccurrenceReminderTask(
      client,
      card,
      section,
      confirmedStartIso,
      attempt,
      seedTask,
      dependsOnWeekId,
      now,
    );
    replaceTaskInList(workingTasks, created);
    if (created.status === 'todo' || created.status === 'waiting') {
      entries.push({ section, task: created });
    }
  }

  return { entries, outcomes, tasks: workingTasks };
}

// ── One reminder ───────────────────────────────────────────────────────

function emptyCounts(): Record<GuestReminderOutcomeState, number> {
  return { scheduled: 0, 'would-send': 0, sent: 0, blocked: 0, superseded: 0, missed: 0, 'not-applicable': 0, busy: 0, error: 0 };
}

function hasZoomLink(draft: { subject: string; body: string }): boolean {
  return /(?:^|[^\w-])zoom\.us\b/i.test(`${draft.subject}\n${draft.body}`);
}

/** The Gmail thread a section replies in: the earlier reminder's for the same occurrence, from its recorded send or its saved Gmail link. */
function replyThread(section: GuestReminderSection, tasks: Task[], card: Card, occurrenceStartIso?: string | null): string | undefined {
  if (!section.replyInThreadOf) return undefined;
  const earlierSection = sectionByKey(section.replyInThreadOf);
  const matching = tasks.filter((task) => sectionForTask(task)?.key === earlierSection.key
    && task.status === 'done'
    && (!occurrenceStartIso || isClosedTaskCoveringOccurrence(task, earlierSection, card, occurrenceStartIso)));
  const earlier = matching.at(-1);
  const threadId = earlier && (earlier.guestReminder?.threadId || gmailThreadIdFromLink(earlier.link));
  return threadId || undefined;
}

/** Keep non-reminder prerequisites and retire an unsent week-before reminder when a later one is due. */
function openPrerequisites(task: Task, section: GuestReminderSection, tasks: Task[], currentStartIso: string | null): { siblings: Task[]; others: Task[] } {
  const byId = new Map(tasks.map((candidate) => [candidate.id, candidate]));
  const open = (task.dependsOn || []).map((id) => byId.get(id)).filter((candidate): candidate is Task => Boolean(candidate) && !['done', 'skipped'].includes(candidate!.status));
  const siblings = section.key !== 'week-before'
    ? tasks.filter((candidate) => candidate.id !== task.id
      && sectionForTask(candidate)?.key === 'week-before'
      && candidate.guestReminder?.state !== 'sending'
      && isOpenTaskForOccurrence(candidate, currentStartIso))
    : [];
  return {
    siblings,
    others: open.filter((candidate) => !sectionForTask(candidate)),
  };
}

/** Deliver the internal RSVP notice under the heads-up Task's send claim. */
async function notifyOrinAboutRsvp(
  client: DynamoDBDocumentClient,
  claimed: Task,
  context: CardContext,
  unaccepted: GuestRsvp[],
): Promise<Task> {
  const state = claimed.guestReminder!;
  if (state.rsvpNotice?.gmailMessageId || unaccepted.length === 0) return claimed;
  const messageId = reminderMessageIdHeader(claimed.id, state.section).replace('@', '.rsvp@');
  let gmailMessageId: string | undefined;
  if (state.rsvpNotice) {
    const lookup = await lookupGmailMessageById({ messageId });
    if (lookup.state === 'unknown') throw new Error(`The RSVP notice is unconfirmed (${lookup.reason}); the next run checks Gmail again.`);
    if (lookup.state === 'found') gmailMessageId = lookup.messageId;
  } else {
    claimed = await patchTask(client, claimed, {
      guestReminder: { ...state, rsvpNotice: {} },
    }, { triggerKind: 'guest-reminder-rsvp-claim' });
  }
  if (!gmailMessageId) {
    const { card } = context;
    const result = await deliverRenderedEmail(client, {
      draft: {
        subject: `[DataOps] Guest RSVP outstanding for ${card.title}`,
        body: [
          `The guest RSVP is outstanding for ${card.title}.`,
          ...unaccepted.map(({ email, status }) => `${email}: ${status}`),
          `Event start: ${card.eventTime?.startIso}`,
          `https://ops.dtcdev.click/cards?cardId=${card.id}`,
        ].join('\n'),
      },
      recipientEmail: OPERATIONS_SENDER,
      recipients: [OPERATIONS_SENDER],
      taskId: claimed.id,
      cc: [],
      exactCc: true,
      messageId,
    });
    if (result.state !== 'sent' || !result.messageId) {
      throw new Error(`The RSVP notice for Orin is unconfirmed (${result.reason || result.state}); the next run checks Gmail again.`);
    }
    gmailMessageId = result.messageId;
  }
  return patchTask(client, claimed, {
    guestReminder: { ...state, rsvpNotice: { gmailMessageId } },
  }, { triggerKind: 'guest-reminder-rsvp-sent' });
}

async function processReminder(
  client: DynamoDBDocumentClient,
  task: Task,
  section: GuestReminderSection,
  context: CardContext,
  template: KnowledgeEmailTemplate | null,
  templateProblem: string | null,
  options: { now: Date; dryRun: boolean; pageOperator: typeof publishOperatorAlarm },
): Promise<GuestReminderOutcome> {
  const { now, dryRun, pageOperator } = options;
  const { card } = context;
  const headsUp = section.key === 'day-before';
  const checksRsvp = section.key !== 'day-of';
  const unaccepted = context.guestRsvps.filter(({ status }) => status !== 'accepted' && status !== 'unknown');
  const notifyOrin = headsUp && unaccepted.length > 0;
  const cc = headsUp ? [] : [OWNER_WORK_EMAIL];
  const base: GuestReminderOutcome = {
    taskId: task.id, cardId: card.id, cardTitle: card.title || '', section: section.key, state: 'scheduled',
    ...(context.noGuest ? {} : { fields: fieldReport(context) }),
    ...(context.speakers.ok ? { recipients: { speakers: context.speakers.speakers, otherAttendees: context.speakers.otherAttendees } } : {}),
    ...(context.guestRsvps.length ? { guestRsvps: context.guestRsvps } : {}),
    ...(notifyOrin ? { notifyOrin: true } : {}),
  };
  const recipients = context.speakers.ok ? context.speakers.speakers.map((speaker) => speaker.email) : [];
  const startIso = card.eventTime?.startIso;
  const normalizedStartIso = normalizeIso(startIso);
  const messageIdHeader = reminderMessageIdHeader(task.id, section.key);
  const skipState = (): GuestReminderState => ({
    section: section.key,
    ...(normalizedStartIso ? { occurrenceStart: normalizedStartIso } : {}),
    state: 'skipped',
    messageIdHeader,
  });
  if (context.noGuest) {
    if (!dryRun) await skip(client, task, 'Not applicable: the event has no guest speaker, so there is no guest to remind.', now, skipState());
    return { ...base, state: 'not-applicable', message: 'The event has no guest speaker.' };
  }
  if (!startIso || !normalizedStartIso) {
    const blockers = ['the Card has no event time; set it with `dataops cards time`'];
    if (!dryRun) await block(client, task, context, section, blockers, now, { pageOperator });
    return { ...base, state: 'blocked', blockers };
  }
  const window = reminderWindow(section, startIso);
  const timed = { ...base, eventStart: startIso, opensAt: window.opensAt, closesAt: window.closesAt };

  // A send that was claimed but never recorded: ask Gmail before anything else.
  const prior = task.guestReminder;
  if (prior?.state === 'sent' && prior.gmailMessageId) {
    if (!dryRun) await complete(client, task, section, { gmailMessageId: prior.gmailMessageId, threadId: prior.threadId, sentAt: prior.sentAt || now.toISOString() }, normalizedStartIso);
    return { ...timed, state: 'sent', gmailMessageId: prior.gmailMessageId, message: 'Already sent; Task completed.' };
  }
  if (prior?.state === 'sending' && !dryRun) {
    if (hasActiveSendClaim(prior, now)) return { ...timed, state: 'busy', message: 'Another run is handling this Task.' };
    const lookup = await lookupGmailMessageById({ messageId: prior.messageIdHeader || messageIdHeader });
    if (lookup.state === 'found') {
      await complete(client, task, section, { gmailMessageId: lookup.messageId, threadId: lookup.threadId, sentAt: prior.claimedAt || now.toISOString() }, normalizedStartIso);
      return { ...timed, state: 'sent', gmailMessageId: lookup.messageId, message: 'Found the earlier send in Gmail; Task completed.' };
    }
    if (lookup.state === 'unknown') {
      const blockers = [`an earlier send's outcome is unknown (${lookup.reason}); check Orin's Gmail Sent for the reminder before anything is resent`];
      await block(client, task, context, section, blockers, now, { pageOperator, occurrenceStart: normalizedStartIso, retainClaim: true });
      return { ...timed, state: 'blocked', blockers };
    }
  }

  const phase = windowPhase(window, now);
  if (phase === 'closed') {
    const reason = section.key === 'week-before'
      ? `Superseded: the week-before reminder was not sent before ${window.closesAt}; later reminders carry the event details.`
      : `Missed: the ${section.label.toLowerCase()} window closed at ${window.closesAt}${prior?.blockers?.length ? ` (blocked: ${prior.blockers.join(' | ')})` : ''}.`;
    if (!dryRun) {
      if (section.key !== 'week-before' && !await alertBlocked(task, context, section, [reason], pageOperator, normalizedStartIso)) {
        return { ...timed, state: 'error', message: `The ${section.label.toLowerCase()} was missed and its dev alert could not be published; the next run retries the alert.` };
      }
      await skip(client, task, reason, now, skipState());
    }
    return { ...timed, state: section.key === 'week-before' ? 'superseded' : 'missed', message: reason };
  }

  // Resolve everything. Before the window, this is the preflight that raises a missing field early.
  const blockers = [...context.blockers];
  if (templateProblem) blockers.push(templateProblem);
  const programType = context.facts.programType.ok ? context.facts.programType.value : null;
  const heading = programType || headsUp ? section.heading(programType || '') : null;
  const found = template && heading ? findTemplateSection(template.markdown, heading) : null;
  const rsvpLine = checksRsvp && unaccepted.length && template ? findTemplateSection(template.markdown, RSVP_LINE) : null;
  const missingSection = template && ((heading && !found) ? heading : (checksRsvp && unaccepted.length && !rsvpLine ? RSVP_LINE : null));
  if (missingSection) blockers.push(`the template ${GUEST_REMINDER_TEMPLATE_ID} has no "${missingSection}" section with a text block`);
  if (checksRsvp && context.inviteProblem) blockers.push(`guest RSVP: ${context.inviteProblem}`);
  else if (checksRsvp && context.guestRsvps.some(({ status }) => status === 'unknown')) blockers.push('guest RSVP: the private calendar invite has no recognized response for a guest');
  if (!programType) {
    // Without the event type there is no section to read; name every missing field instead.
    for (const [field, status] of Object.entries(fieldReport(context))) {
      if (status !== 'ok' && field !== 'guest email' && !(field === 'guest name' && !context.speakers.ok)) blockers.push(`${field}: ${status.replace(/^missing: /, '')}`);
    }
  }
  // The subject line of the section's variant uses placeholders too.
  const subjectText = template ? (subjectLine(template.markdown, section.subjectVariant) || '') : '';
  const sendDate = berlinDate(phase === 'not-yet' ? new Date(window.opensAt) : now);
  const timing = sendDate === berlinDate(new Date(startIso)) ? 'today' : 'tomorrow';
  const sectionText = [subjectText, found?.text, rsvpLine?.text].filter(Boolean).join('\n');
  const resolution = found ? resolvePlaceholders(placeholdersIn(sectionText), { ...context.facts, timing }) : { values: {}, missing: [] };
  blockers.push(...resolution.missing);
  // RECIPIENT_NAME is server-owned: it is the guest first name(s), passed as the recipient name.
  // The recipients are the verified DTC speakers; without them nothing goes out.
  if (!context.speakers.ok) blockers.push(`guest email: ${context.speakers.problem}`);
  else if (programType && !context.facts.guestFirstNames.ok) blockers.push(`<RECIPIENT_NAME>: ${context.facts.guestFirstNames.problem}`);
  const recipientName = context.facts.guestFirstNames.ok ? context.facts.guestFirstNames.value : undefined;
  const deps = openPrerequisites(task, section, context.tasks, normalizedStartIso);
  for (const other of deps.others) blockers.push(`prerequisite Task "${other.description}" (${other.id}) is still ${other.status}`);

  const preflight = phase === 'not-yet' && now.getTime() >= Date.parse(window.opensAt) - PREFLIGHT_MINUTES * 60_000;
  if (blockers.length && (phase === 'open' || preflight || dryRun)) {
    if (!dryRun) {
      await block(client, task, context, section, blockers, now, {
        pageOperator,
        occurrenceStart: normalizedStartIso,
        alertEarly: Boolean(templateProblem || missingSection),
      });
      if (headsUp && phase === 'open' && template && !found) {
        const fresh = await getTaskConsistent(client, task.id);
        if (fresh?.guestReminder?.state === 'blocked' && (fresh.status === 'todo' || fresh.status === 'waiting')) {
          await skip(client, fresh, `Missed: ${blockers.join(' | ')}`, now, skipState());
          return { ...timed, state: 'missed', blockers };
        }
      }
    }
    // A dry run blocked only on the template's approval still shows the exact email, for review.
    const onlyApproval = dryRun && found && blockers.length === 1 && blockers[0] === templateProblem && template;
    if (onlyApproval) {
      const preview = await renderKnowledgeTemplateSection({
        templateId: GUEST_REMINDER_TEMPLATE_ID, sectionHeading: found.heading, subjectVariant: section.subjectVariant, values: resolution.values, recipientName,
        ...(rsvpLine ? { afterOpeningParagraphSection: rsvpLine.heading } : {}),
      }, template);
      if (preview.ok && (!headsUp || !hasZoomLink(preview.draft))) {
        const threadId = replyThread(section, context.tasks, card, normalizedStartIso);
        return { ...timed, state: 'blocked', blockers, email: {
          to: recipients, cc, subject: preview.draft.subject, body: preview.draft.body,
          ...(threadId ? { threadId } : {}), templateRevision: preview.template.revision,
        } };
      }
    }
    return { ...timed, state: 'blocked', blockers };
  }

  const threadId = replyThread(section, context.tasks, card, normalizedStartIso);
  if (phase === 'not-yet' && !preflight && !dryRun) {
    await keepScheduled(client, task, window);
    return { ...timed, state: 'scheduled' };
  }

  // Render exactly what goes out.
  const rendered = await renderKnowledgeTemplateSection({
    templateId: GUEST_REMINDER_TEMPLATE_ID,
    sectionHeading: found!.heading,
    subjectVariant: section.subjectVariant,
    values: resolution.values,
    recipientName,
    ...(rsvpLine ? { afterOpeningParagraphSection: rsvpLine.heading } : {}),
  }, template!);
  if (!rendered.ok) {
    const renderBlockers = [`the template section did not render: ${rendered.message}`];
    if (!dryRun) {
      await block(client, task, context, section, renderBlockers, now, {
        pageOperator, occurrenceStart: normalizedStartIso, alertEarly: true,
      });
    }
    return { ...timed, state: 'blocked', blockers: renderBlockers };
  }
  if (headsUp && hasZoomLink(rendered.draft)) {
    const renderBlockers = ['the Day before heads-up section contains a Zoom link; remove the link from that section'];
    if (!dryRun) await block(client, task, context, section, renderBlockers, now, { pageOperator, occurrenceStart: normalizedStartIso, alertEarly: true });
    return { ...timed, state: 'blocked', blockers: renderBlockers };
  }
  const email: GuestReminderEmailPreview = {
    to: recipients,
    cc,
    subject: rendered.draft.subject,
    body: rendered.draft.body,
    ...(threadId ? { threadId } : {}),
    templateRevision: rendered.template.revision,
  };
  if (dryRun) return { ...timed, state: phase === 'open' ? 'would-send' : 'scheduled', email };
  if (phase === 'not-yet') {
    await keepScheduled(client, task, window);
    return { ...timed, state: 'scheduled' };
  }

  // Claim, then send: a concurrent run loses the version race and sends nothing.
  let claimed: Task;
  try {
    for (const sibling of deps.siblings) {
      const siblingSection = sectionForTask(sibling) || sectionByKey('week-before');
      await skip(
        client,
        sibling,
        `Superseded by the ${section.label.toLowerCase()}, which carries the same event details.`,
        now,
        {
          section: siblingSection.key,
          occurrenceStart: normalizedStartIso,
          state: 'skipped',
          messageIdHeader: reminderMessageIdHeader(sibling.id, siblingSection.key),
        },
      );
    }
    claimed = await patchTask(client, task, {
      guestReminder: {
        section: section.key,
        occurrenceStart: normalizedStartIso,
        state: 'sending',
        messageIdHeader,
        claimedAt: now.toISOString(),
        ...(prior?.rsvpNotice ? { rsvpNotice: prior.rsvpNotice } : {}),
      },
    }, { triggerKind: 'guest-reminder-claim' });
  } catch (error) {
    if (error instanceof TaskVersionConflictError) return { ...timed, state: 'busy', message: 'Another run is handling this Task.' };
    throw error;
  }

  if (context.zoomBackfill) {
    // Record the invite's Zoom link where the invite flow keeps it, so the Card holds it from now on.
    await updateCardAdditive(client, card, (current) => (current.eventTime && !current.eventTime.zoomUrl
      ? { eventTime: { ...current.eventTime, zoomUrl: context.zoomBackfill } }
      : {})).catch((error) => console.error(`Could not record the Zoom link on Card ${card.id}: ${(error as Error).message}`));
  }

  if (notifyOrin) claimed = await notifyOrinAboutRsvp(client, claimed, context, unaccepted);

  const send = (thread?: string) => deliverKnowledgeTemplateEmail(client, {
    recipientEmail: recipients[0],
    recipientName,
    recipients,
    taskId: task.id,
    cc,
    exactCc: true,
    ...(thread ? { threadId: thread } : {}),
    messageId: messageIdHeader,
  }, rendered);
  let result = await send(threadId);
  // The earlier thread could not be read (a manual link, say): nothing was sent, so start the thread instead.
  if (threadId && result.delivery.state !== 'sent' && result.delivery.reason === 'thread_not_found') result = await send();
  const delivery = result.delivery;
  if (delivery.state === 'sent' && delivery.messageId) {
    await complete(client, claimed, section, { gmailMessageId: delivery.messageId, threadId: delivery.threadId, sentAt: delivery.sentAt || now.toISOString(), to: recipients.join(', ') }, normalizedStartIso);
    return { ...timed, state: 'sent', gmailMessageId: delivery.messageId, email: { ...email, ...(delivery.threadId ? { threadId: delivery.threadId } : {}) } };
  }
  // Not sent. A failure Gmail may still have delivered stays `sending`, so the next run asks Gmail first.
  const reason = `${delivery.reason || delivery.state}: ${delivery.message || 'no detail'}`;
  const current = (await getTaskConsistent(client, task.id)) || claimed;
  const definitelyNotSent = !['gmail_unreachable', 'gmail_message_id_missing'].includes(String(delivery.reason)) && !/^gmail_http_5/.test(String(delivery.reason));
  if (definitelyNotSent) {
    await block(client, current, context, section, [`email delivery failed (${reason})`], now, { pageOperator, occurrenceStart: normalizedStartIso });
  }
  return { ...timed, state: 'error', message: `Delivery not confirmed (${reason})` };
}

// ── Run ────────────────────────────────────────────────────────────────

async function candidateCardIds(client: DynamoDBDocumentClient, now: Date, cardId?: string): Promise<string[]> {
  if (cardId) return [cardId];
  const open = (task: Task) => (task.status === 'todo' || task.status === 'waiting') && Boolean(sectionForTask(task)) && Boolean(task.cardId);
  const today = berlinDate(now);
  const range = { startDate: addDays(today, -TASK_DATE_LOOKBACK_DAYS), endDate: addDays(today, TASK_DATE_LOOKAHEAD_DAYS) };
  const horizonCardDate = addDays(today, TASK_DATE_LOOKAHEAD_DAYS + 7);
  const [todo, waiting, cards] = await Promise.all([
    listTasksByStatus(client, 'todo', range),
    listTasksByStatus(client, 'waiting', range),
    listAllCards(client),
  ]);
  const ids = new Set<string>();
  for (const task of [...todo, ...waiting]) {
    if (open(task)) ids.add(task.cardId!);
  }
  for (const card of cards) {
    if (card.status !== 'active' || card.stage === 'after-event') continue;
    const confirmedStart = confirmedFutureOccurrenceStart(card, now);
    if (!confirmedStart) continue;
    if (berlinDate(new Date(confirmedStart)) <= horizonCardDate) ids.add(card.id);
  }
  return [...ids];
}

export async function runGuestReminders(client: DynamoDBDocumentClient, options: GuestReminderRunOptions = {}): Promise<GuestReminderRunResult> {
  const now = options.now || new Date();
  const dryRun = options.dryRun === true;
  const deps = options.deps || {};
  const pageOperator = deps.pageOperator || publishOperatorAlarm;
  const explicitCard = Boolean(options.cardId);
  const outcomes: GuestReminderOutcome[] = [];

  let template: KnowledgeEmailTemplate | null = null;
  let templateProblem: string | null = null;
  try {
    template = await loadKnowledgeEmailTemplate(GUEST_REMINDER_TEMPLATE_ID, { refresh: true });
    if (template.status !== 'active') {
      templateProblem = `the reminder template ${GUEST_REMINDER_TEMPLATE_ID} is "${template.status}", not "active". Review its wording and publish an active version before the reminder window closes.`;
    }
  } catch (error) {
    templateProblem = `the reminder template ${GUEST_REMINDER_TEMPLATE_ID} could not be loaded (${(error as Error).message})`;
  }

  const cardIds = await candidateCardIds(client, now, options.cardId);
  const today = berlinDate(now);

  for (const cardId of cardIds) {
    const card = await getCardConsistent(client, cardId);
    if (!card || card.status !== 'active') continue;
    const allCardTasks = await listTasksByCardConsistent(client, cardId);
    const openReminders = allCardTasks.filter((task) => (task.status === 'todo' || task.status === 'waiting')
      && Boolean(sectionForTask(task))
      && (explicitCard || isDateInGlobalRange(task.date, today)));
    if (openReminders.length === 0 && !mayNeedOccurrenceSynthesis(card, allCardTasks, now, explicitCard)) {
      continue;
    }
    const cardTemplate = card.templateId ? await getTemplate(client, card.templateId) : null;
    if (!(EVENT_CARD_FORMATS as readonly string[]).includes(String(cardTemplate?.type))) continue;

    let context: CardContext;
    try {
      context = await loadCardContext(client, card, deps, { template: cardTemplate, tasks: allCardTasks });
    } catch (error) {
      for (const task of openReminders) {
        outcomes.push({ taskId: task.id, cardId, cardTitle: card.title || '', section: sectionForTask(task)!.key, state: 'error', message: (error as Error).message });
      }
      continue;
    }

    let prepared: Awaited<ReturnType<typeof prepareCardReminderTasks>>;
    try {
      prepared = await prepareCardReminderTasks(client, context, { now, dryRun, explicitCard, pageOperator });
    } catch (error) {
      console.error(`Guest reminder occurrence preparation for Card ${cardId} failed: ${(error as Error).message}`);
      for (const task of openReminders) {
        outcomes.push({ taskId: task.id, cardId, cardTitle: card.title || '', section: sectionForTask(task)!.key, state: 'error', message: (error as Error).message });
      }
      continue;
    }
    outcomes.push(...prepared.outcomes);

    for (const { section, task } of prepared.entries) {
      try {
        // Re-read on live runs: an earlier section of this Card may have changed it (a superseded week-before reminder).
        const fresh = dryRun ? task : await getTaskConsistent(client, task.id);
        if (!fresh || !['todo', 'waiting'].includes(fresh.status)) continue;
        const contextNow = dryRun
          ? { ...context, tasks: prepared.tasks }
          : { ...context, tasks: await listTasksByCardConsistent(client, card.id) };
        outcomes.push(await processReminder(client, fresh, section, contextNow, template, templateProblem, { now, dryRun, pageOperator }));
      } catch (error) {
        if (error instanceof TaskVersionConflictError || error instanceof CardLifecycleConflictError) {
          outcomes.push({ taskId: task.id, cardId, cardTitle: card.title || '', section: section.key, state: 'busy', message: 'Another run is handling this Task.' });
          continue;
        }
        console.error(`Guest reminder for Task ${task.id} failed: ${(error as Error).message}`);
        outcomes.push({ taskId: task.id, cardId, cardTitle: card.title || '', section: section.key, state: 'error', message: (error as Error).message });
      }
    }
  }

  const counts = emptyCounts();
  for (const outcome of outcomes) counts[outcome.state] += 1;
  return { dryRun, at: now.toISOString(), outcomes, counts };
}

/** `2 sent, 1 blocked, 4 scheduled` for the automations overview. */
export function guestReminderSummary(result: GuestReminderRunResult): string {
  const parts = (Object.entries(result.counts) as Array<[GuestReminderOutcomeState, number]>)
    .filter(([, count]) => count > 0)
    .map(([state, count]) => `${count} ${state}`);
  return parts.length ? parts.join(', ') : 'nothing due';
}

export type { EventCardFormat };
