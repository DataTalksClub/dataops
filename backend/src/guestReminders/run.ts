/**
 * The guest reminder automation: sends the week-before and day-of reminders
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
 * surfaces in the owner's queue, and an event less than two days away also
 * emails Orin and Alexey. The next run sends once the field is filled.
 *
 * The speaker's Zoom link is private. It is read from the guest's own calendar
 * invite (and the Card's `eventTime.zoomUrl`, where the invite flow records
 * it) and goes only to the guest. If the DTC site event's public join URL is
 * that same room, the run refuses to send and raises the leak instead.
 */
import { randomUUID } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { eventPageUrlForCard } from '../calendar/eventLinks';
import { inviteStartIso } from '../calendar/holds';
import { fetchGoogleEvent, HOLD_ORGANIZER, type HoldGoogleDeps } from '../calendar/holdGoogleSync';
import { EVENT_CARD_FORMATS, type EventCardFormat } from '../cards/eventFormats';
import { calendarInviteDeps } from '../db/calendarHolds';
import { getCardConsistent, updateCardAdditive } from '../db/cards';
import {
  getTaskConsistent,
  listTasksByCardConsistent,
  listTasksByStatus,
  TaskVersionConflictError,
  updateTask,
} from '../db/tasks';
import { getTemplate } from '../db/templates';
import { renderKnowledgeTemplateSection, sendKnowledgeTemplateEmail } from '../emailTemplates/sendTemplate';
import { getGuestIntakeJob } from '../events/guestIntakeStore';
import { OPERATIONS_SENDER, OWNER_WORK_EMAIL } from '../identity/operatingIdentities';
import { resolveSharedCourseQna } from '../qna/service';
import { makeTaskHistoryEvent } from '../routes/taskValidation';
import { getEventByPublicId, publicIdFromEventUrl, type SiteEvent } from '../sitePublish/siteClient';
import { berlinDate } from '../sponsorFinance/core';
import { deliverRenderedEmail, lookupGmailMessageById } from '../sponsorDocs/emailDelivery';
import { loadKnowledgeEmailTemplate, type KnowledgeEmailTemplate } from '../sponsorDocs/knowledgeEmailTemplate';
import type { Card, GuestReminderState, Task } from '../types';
import {
  GUEST_REMINDER_ACTOR,
  GUEST_REMINDER_ALERT_MINUTES,
  GUEST_REMINDER_SECTIONS,
  GUEST_REMINDER_TEMPLATE_ID,
  GUEST_REMINDER_TASK_REFS,
  reminderMessageIdHeader,
  reminderWindow,
  sectionByKey,
  sectionForTaskRef,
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

export const GUEST_REMINDER_AUTOMATION_ID = 'guest-reminders';

/** How far back and ahead of today the run looks for open reminder Tasks by their date. */
const TASK_DATE_LOOKBACK_DAYS = 30;
const TASK_DATE_LOOKAHEAD_DAYS = 10;
/** Before its window opens, a reminder is checked this early so a missing field is raised while there is time to fill it. */
const PREFLIGHT_MINUTES = 2 * 24 * 60;

/** Addresses that are never the guest: DataTalks.Club's own mailboxes. */
const HOUSE_ADDRESSES = new Set([OWNER_WORK_EMAIL, OPERATIONS_SENDER].map((address) => address.toLowerCase()));

export interface GuestReminderDeps {
  /** The DTC site event by public id; the live site client by default. */
  siteEvent?: (publicId: number) => Promise<SiteEvent | null>;
  /** Google Calendar access for reading the guest's private invite. */
  calendar?: HoldGoogleDeps;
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
  guests: string[];
  facts: Omit<ReminderFacts, 'timing'>;
  /** Problems that block every reminder of this Card, beyond the placeholders. */
  blockers: string[];
  /** A guest-less event (only the host speaks): reminders do not apply. */
  noGuest: boolean;
  /** The Zoom link read from the live invite when the Card does not record it yet. */
  zoomBackfill?: string;
}

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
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

// ── Facts ──────────────────────────────────────────────────────────────

async function readSiteEvent(card: Card, deps: GuestReminderDeps): Promise<{ event: SiteEvent | null; problem?: string }> {
  const pageUrl = eventPageUrlForCard(card);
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

interface GuestNames { names: Fact; noGuest: boolean }

async function guestNames(client: DynamoDBDocumentClient, card: Card, guests: string[], siteEvent: SiteEvent | null): Promise<GuestNames & { guestTimeZone?: string }> {
  const speakers = (siteEvent?.speakers || [])
    .map((speaker) => (typeof speaker === 'string' ? { short: speaker, name: '' } : speaker as { short?: string; name?: string }))
    .filter((speaker) => speaker.short !== DTC_HOST.short);
  const intake = card.guestIntake?.jobId ? await getGuestIntakeJob(client, card.guestIntake.jobId).catch(() => null) : null;
  const guestTimeZone = guests.length === 1 ? intake?.guestTimezone : undefined;
  if (guests.length === 0) {
    if (siteEvent && speakers.length === 0) return { names: unknown('the event has no guest'), noGuest: true };
    return { names: unknown('the Card has no guest email; add it with `dataops cards invite guests <card> --guests EMAIL`'), noGuest: false, guestTimeZone };
  }
  if (guests.length === 1 && intake?.guestName?.trim() && intake.guestEmail?.toLowerCase() === guests[0]) {
    return { names: known(firstName(intake.guestName)), noGuest: false, guestTimeZone };
  }
  const named = speakers.map((speaker) => firstName(String(speaker.name || ''))).filter(Boolean);
  if (named.length === guests.length) return { names: known(joinNames(named)), noGuest: false, guestTimeZone };
  return {
    names: unknown(`the Card has ${plural(guests.length, 'guest email')} but the DTC event lists ${plural(named.length, 'guest speaker')}; make the DTC event speakers match the guests`),
    noGuest: false,
    guestTimeZone,
  };
}

/**
 * The speaker's private Zoom link: the location of the guest's calendar
 * invite on Orin's calendar, checked against the Card's recorded link, the
 * guests on the invite and its time. The DTC event's public join link is
 * never a source.
 */
async function speakerZoomFact(card: Card, guests: string[], calendar: HoldGoogleDeps): Promise<{ fact: Fact; backfill?: string }> {
  const fix = 'send or repair the guest calendar invite with `dataops cards time` / `dataops cards invite guests` (sop.events.calendar.create-a-calender-invite-for-the-guests-speaker-for-an-event); never put it on the DTC event join URL';
  const stored = card.eventTime?.zoomUrl;
  const organizerEventId = card.eventTime?.googleEventIds?.[HOLD_ORGANIZER];
  if (!organizerEventId) {
    return { fact: unknown(`the Card has no private guest calendar invite on ${HOLD_ORGANIZER}; ${fix}`) };
  }
  const fetched = await fetchGoogleEvent(organizerEventId, HOLD_ORGANIZER, calendar);
  if (fetched.state === 'gone') return { fact: unknown(`the guest calendar invite ${organizerEventId} is cancelled or gone; ${fix}`) };
  // Unreadable is not verified: the next run tries again.
  if (fetched.state === 'deferred') return { fact: unknown(`the guest calendar invite could not be read (${fetched.reason})`) };
  const live = fetched.event;
  const location = String(live.location || '').trim();
  if (!isZoomUrl(location)) return { fact: unknown(`the guest calendar invite has no Zoom link as its location; ${fix}`) };
  const attendees = new Set((live.attendees || []).map((attendee) => String(attendee.email || '').toLowerCase()));
  const absent = guests.filter((guest) => !attendees.has(guest));
  if (absent.length) return { fact: unknown(`${absent.join(', ')} ${absent.length === 1 ? 'is' : 'are'} not on the guest calendar invite; add with \`dataops cards invite guests\``) };
  if (!card.eventTime?.startIso || !sameInstant(live.start?.dateTime, inviteStartIso(card.eventTime.startIso))) {
    return { fact: unknown(`the guest calendar invite starts at ${live.start?.dateTime || 'an unknown time'}, not five minutes before the event start; ${fix}`) };
  }
  if (stored && zoomMeetingNumber(stored) !== zoomMeetingNumber(location)) {
    return { fact: unknown('the Zoom link on the guest calendar invite differs from the one the Card records; repair the invite through DataOps') };
  }
  return { fact: known(location), ...(stored ? {} : { backfill: location }) };
}

async function qnaFact(client: DynamoDBDocumentClient, card: Card): Promise<Fact> {
  const shared = await resolveSharedCourseQna(client, card).catch(() => null);
  const own = card.qna && !card.qna.closedAt ? card.qna : null;
  const fromLink = [...(card.cardLinks || []), ...(card.references || [])]
    .find((link) => /\bq\s*&\s*a\b/i.test(link.name || '') && /^https:\/\/qna\.dtcdev\.click\/r\//.test(link.url || ''))?.url;
  const url = shared?.room.url || own?.url || fromLink;
  return url ? known(url) : unknown('the Card has no audience Q&A room; create it with `dataops cards qna` or add the Card link "Q&A"');
}

async function loadCardContext(client: DynamoDBDocumentClient, card: Card, deps: GuestReminderDeps): Promise<CardContext> {
  const template = card.templateId ? await getTemplate(client, card.templateId) : null;
  const tasks = await listTasksByCardConsistent(client, card.id);
  const guests = [...new Set((card.guestEmails || []).map((email) => email.trim().toLowerCase()).filter((email) => email && !HOUSE_ADDRESSES.has(email)))];
  const blockers: string[] = [];

  const site = await readSiteEvent(card, deps);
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

  const names = await guestNames(client, card, guests, siteEvent);
  const calendar = deps.calendar || await calendarInviteDeps({}, client);
  const zoom = guests.length ? await speakerZoomFact(card, guests, calendar) : { fact: unknown('the Card has no guest, so no guest calendar invite') };
  if (zoom.fact.ok && siteEvent && zoomMeetingNumber(String(siteEvent.zoom_join_url || '')) === zoomMeetingNumber(zoom.fact.value)) {
    blockers.push(`PRIVACY: the speaker's private Zoom room is set as the public join URL of DTC event ${siteEvent.public_id}, which the site emails to every registrant; clear it with \`dtc events update ${siteEvent.public_id} --join-url ""\` and keep the speaker room only on the guest invite`);
  }

  return {
    card,
    templateType: template?.type,
    tasks,
    guests,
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
      qnaUrl: await qnaFact(client, card),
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
    'guest email': context.guests.length ? 'ok' : 'missing: the Card has no guest email',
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
  await patchTask(client, task, {
    notBeforeAt: window.surfacesAt,
    ...(wasBlocked ? {
      guestReminder: null,
      comment: 'Automatic: DataOps sends this reminder on its own; every field it needs is filled.',
      notesLog: [...(task.notesLog || []), note('Blocker cleared: every field the reminder needs is filled; DataOps sends it when it is due.')],
    } : {}),
  }, { triggerKind: 'guest-reminder-scheduled' });
}

async function alertBlocked(client: DynamoDBDocumentClient, task: Task, context: CardContext, section: GuestReminderSection, blockers: string[]): Promise<boolean> {
  const body = [
    `The ${section.label.toLowerCase()} for "${context.card.title}" was not sent, because DataOps is missing what it needs:`,
    '',
    ...blockers.map((blocker) => `- ${blocker}`),
    '',
    `Fill these on the Card and the next run (every 15 minutes) sends it. Card: https://ops.dtcdev.click/cards?cardId=${context.card.id}`,
    `Task: ${task.id}`,
  ].join('\n');
  const delivery = await deliverRenderedEmail(client, {
    draft: { subject: `Guest reminder blocked: ${context.card.title}`, body },
    recipientEmail: OPERATIONS_SENDER,
    cc: [OWNER_WORK_EMAIL],
    exactCc: true,
    taskId: task.id,
  });
  if (delivery.state !== 'sent') console.error(`Guest reminder alert for Task ${task.id} was not sent: ${delivery.reason || delivery.state}`);
  return delivery.state === 'sent';
}

async function block(
  client: DynamoDBDocumentClient,
  task: Task,
  context: CardContext,
  section: GuestReminderSection,
  blockers: string[],
  now: Date,
): Promise<void> {
  const print = fingerprint(blockers);
  const prior = task.guestReminder;
  const eventStart = context.card.eventTime?.startIso;
  const soon = eventStart ? Date.parse(eventStart) - now.getTime() <= GUEST_REMINDER_ALERT_MINUTES * 60_000 : true;
  const alert = soon && prior?.alertedFingerprint !== print;
  const alerted = alert ? await alertBlocked(client, task, context, section, blockers) : false;
  const changed = prior?.state !== 'blocked' || prior.notedFingerprint !== print;
  if (!changed && !alerted && !task.notBeforeAt) return;
  const comment = `BLOCKED, not sent: ${blockers.join(' | ')}`;
  const state: GuestReminderState = {
    section: section.key,
    state: 'blocked',
    messageIdHeader: reminderMessageIdHeader(task.id, section.key),
    blockers,
    blockedAt: changed ? now.toISOString() : prior?.blockedAt || now.toISOString(),
    notedFingerprint: print,
    ...(alerted ? { alertedFingerprint: print } : prior?.alertedFingerprint ? { alertedFingerprint: prior.alertedFingerprint } : {}),
  };
  await patchTask(client, task, {
    guestReminder: state,
    // Surface it now: a person or Orin fills the field, the next run sends.
    notBeforeAt: null,
    ...(changed ? { comment, notesLog: [...(task.notesLog || []), note(comment)] } : {}),
    ...(!task.assigneeId && context.card.ownerId ? { assigneeId: context.card.ownerId } : {}),
  }, { triggerKind: 'guest-reminder-blocked' });
}

async function skip(client: DynamoDBDocumentClient, task: Task, reason: string, now: Date): Promise<void> {
  await patchTask(client, task, {
    status: 'skipped',
    skipReason: reason,
    skippedAt: now.toISOString(),
    skippedBy: GUEST_REMINDER_ACTOR,
    notBeforeAt: null,
    comment: reason,
  }, { history: [makeTaskHistoryEvent('skipped', task, { actorId: GUEST_REMINDER_ACTOR, note: reason })], triggerKind: 'guest-reminder-skipped' });
}

async function complete(
  client: DynamoDBDocumentClient,
  task: Task,
  section: GuestReminderSection,
  sent: { gmailMessageId: string; threadId?: string; sentAt: string; to?: string },
): Promise<void> {
  const fresh = (await getTaskConsistent(client, task.id)) || task;
  const comment = `Sent automatically by DataOps${sent.to ? ` to ${sent.to}` : ''} (${section.label.toLowerCase()}; Gmail message ID: ${sent.gmailMessageId}${sent.threadId ? `, thread ${sent.threadId}` : ''}).`;
  await patchTask(client, fresh, {
    status: 'done',
    completedAt: sent.sentAt,
    completedBy: GUEST_REMINDER_ACTOR,
    link: gmailUrl(sent.gmailMessageId),
    externalStatus: `Gmail message ${sent.gmailMessageId}`,
    comment,
    notBeforeAt: null,
    guestReminder: {
      section: section.key,
      state: 'sent',
      messageIdHeader: reminderMessageIdHeader(task.id, section.key),
      gmailMessageId: sent.gmailMessageId,
      ...(sent.threadId ? { threadId: sent.threadId } : {}),
      sentAt: sent.sentAt,
    },
  }, { history: [makeTaskHistoryEvent('completed', fresh, { actorId: GUEST_REMINDER_ACTOR, note: comment })], triggerKind: 'guest-reminder-sent' });
}

// ── One reminder ───────────────────────────────────────────────────────

function emptyCounts(): Record<GuestReminderOutcomeState, number> {
  return { scheduled: 0, 'would-send': 0, sent: 0, blocked: 0, superseded: 0, missed: 0, 'not-applicable': 0, busy: 0, error: 0 };
}

/** The Gmail thread a section replies in: the earlier reminder's, from its recorded send or its saved Gmail link. */
function replyThread(section: GuestReminderSection, tasks: Task[]): string | undefined {
  if (!section.replyInThreadOf) return undefined;
  const earlier = tasks.find((task) => task.templateTaskRef === sectionByKey(section.replyInThreadOf!).taskRef);
  if (!earlier || earlier.status !== 'done') return undefined;
  return earlier.guestReminder?.threadId || gmailThreadIdFromLink(earlier.link);
}

/** Open prerequisites other than an earlier reminder, which the day-of send supersedes. */
function openPrerequisites(task: Task, tasks: Task[]): { siblings: Task[]; others: Task[] } {
  const byId = new Map(tasks.map((candidate) => [candidate.id, candidate]));
  const open = (task.dependsOn || []).map((id) => byId.get(id)).filter((candidate): candidate is Task => Boolean(candidate) && !['done', 'skipped'].includes(candidate!.status));
  return {
    siblings: open.filter((candidate) => GUEST_REMINDER_TASK_REFS.has(candidate.templateTaskRef || '')),
    others: open.filter((candidate) => !GUEST_REMINDER_TASK_REFS.has(candidate.templateTaskRef || '')),
  };
}

async function processReminder(
  client: DynamoDBDocumentClient,
  task: Task,
  section: GuestReminderSection,
  context: CardContext,
  template: KnowledgeEmailTemplate | null,
  templateProblem: string | null,
  options: { now: Date; dryRun: boolean },
): Promise<GuestReminderOutcome> {
  const { now, dryRun } = options;
  const { card } = context;
  const base: GuestReminderOutcome = {
    taskId: task.id, cardId: card.id, cardTitle: card.title || '', section: section.key, state: 'scheduled',
    ...(context.noGuest ? {} : { fields: fieldReport(context) }),
  };
  if (context.noGuest) {
    if (!dryRun) await skip(client, task, 'Not applicable: the event has no guest speaker, so there is no guest to remind.', now);
    return { ...base, state: 'not-applicable', message: 'The event has no guest speaker.' };
  }
  const startIso = card.eventTime?.startIso;
  if (!startIso) {
    const blockers = ['the Card has no event time; set it with `dataops cards time`'];
    if (!dryRun) await block(client, task, context, section, blockers, now);
    return { ...base, state: 'blocked', blockers };
  }
  const window = reminderWindow(section, startIso);
  const timed = { ...base, eventStart: startIso, opensAt: window.opensAt, closesAt: window.closesAt };
  const messageIdHeader = reminderMessageIdHeader(task.id, section.key);

  // A send that was claimed but never recorded: ask Gmail before anything else.
  const prior = task.guestReminder;
  if (prior?.state === 'sent' && prior.gmailMessageId) {
    if (!dryRun) await complete(client, task, section, { gmailMessageId: prior.gmailMessageId, threadId: prior.threadId, sentAt: prior.sentAt || now.toISOString() });
    return { ...timed, state: 'sent', gmailMessageId: prior.gmailMessageId, message: 'Already sent; Task completed.' };
  }
  if (prior?.state === 'sending' && !dryRun) {
    const lookup = await lookupGmailMessageById({ messageId: prior.messageIdHeader || messageIdHeader });
    if (lookup.state === 'found') {
      await complete(client, task, section, { gmailMessageId: lookup.messageId, threadId: lookup.threadId, sentAt: prior.claimedAt || now.toISOString() });
      return { ...timed, state: 'sent', gmailMessageId: lookup.messageId, message: 'Found the earlier send in Gmail; Task completed.' };
    }
    if (lookup.state === 'unknown') {
      const blockers = [`an earlier send's outcome is unknown (${lookup.reason}); check Orin's Gmail Sent for the reminder before anything is resent`];
      await block(client, task, context, section, blockers, now);
      return { ...timed, state: 'blocked', blockers };
    }
  }

  const phase = windowPhase(window, now);
  if (phase === 'closed') {
    const reason = section.key === 'week-before'
      ? `Superseded: the week-before reminder was not sent before ${window.closesAt}; the day-of reminder carries the same facts.`
      : `Missed: the event started before the day-of reminder could go out${prior?.blockers?.length ? ` (blocked: ${prior.blockers.join(' | ')})` : ''}.`;
    if (!dryRun) {
      if (section.key === 'day-of') {
        await alertBlocked(client, task, context, section, [reason]);
      }
      await skip(client, task, reason, now);
    }
    return { ...timed, state: section.key === 'week-before' ? 'superseded' : 'missed', message: reason };
  }

  // Resolve everything. Before the window, this is the preflight that raises a missing field early.
  const blockers = [...context.blockers];
  if (templateProblem) blockers.push(templateProblem);
  const programType = context.facts.programType.ok ? context.facts.programType.value : null;
  const heading = programType ? section.heading(programType) : null;
  const found = template && heading ? findTemplateSection(template.markdown, heading) : null;
  if (template && heading && !found) blockers.push(`the template ${GUEST_REMINDER_TEMPLATE_ID} has no "${heading}" section with a text block`);
  if (!programType) {
    // Without the event type there is no section to read; name every missing field instead.
    for (const [field, status] of Object.entries(fieldReport(context))) {
      if (status !== 'ok' && field !== 'guest email') blockers.push(`${field}: ${status.replace(/^missing: /, '')}`);
    }
  }
  // The subject line of the section's variant uses placeholders too.
  const subjectText = template ? (subjectLine(template.markdown, section.subjectVariant) || '') : '';
  const resolution = found ? resolvePlaceholders([...new Set([...placeholdersIn(subjectText), ...placeholdersIn(found.text)])], { ...context.facts, timing: 'today' }) : { values: {}, missing: [] };
  blockers.push(...resolution.missing);
  // RECIPIENT_NAME is server-owned: it is the guest first name(s), passed as the recipient name.
  if (programType && !context.facts.guestFirstNames.ok) blockers.push(`<RECIPIENT_NAME>: ${context.facts.guestFirstNames.problem}`);
  const recipientName = context.facts.guestFirstNames.ok ? context.facts.guestFirstNames.value : undefined;
  const deps = openPrerequisites(task, context.tasks);
  for (const other of deps.others) blockers.push(`prerequisite Task "${other.description}" (${other.id}) is still ${other.status}`);
  if (!context.guests.length) blockers.push('the Card has no guest email');

  const preflight = phase === 'not-yet' && now.getTime() >= Date.parse(window.opensAt) - PREFLIGHT_MINUTES * 60_000;
  if (blockers.length && (phase === 'open' || preflight || dryRun)) {
    if (!dryRun && (phase === 'open' || preflight)) await block(client, task, context, section, blockers, now);
    // A dry run blocked only on the template's approval still shows the exact email, for review.
    const onlyApproval = dryRun && found && blockers.length === 1 && blockers[0] === templateProblem && template;
    if (onlyApproval) {
      const preview = await renderKnowledgeTemplateSection({
        templateId: GUEST_REMINDER_TEMPLATE_ID, sectionHeading: found.heading, subjectVariant: section.subjectVariant, values: resolution.values, recipientName,
      });
      if (preview.ok) {
        const threadId = replyThread(section, context.tasks);
        return { ...timed, state: 'blocked', blockers, email: {
          to: context.guests, cc: [OWNER_WORK_EMAIL], subject: preview.draft.subject, body: preview.draft.body,
          ...(threadId ? { threadId } : {}), templateRevision: preview.template.revision,
        } };
      }
    }
    return { ...timed, state: 'blocked', blockers };
  }

  const threadId = replyThread(section, context.tasks);
  const cc = [OWNER_WORK_EMAIL];
  if (phase === 'not-yet') {
    if (!dryRun) await keepScheduled(client, task, window);
    if (!dryRun || blockers.length) return { ...timed, state: 'scheduled' };
  }

  // Render exactly what goes out.
  const rendered = await renderKnowledgeTemplateSection({
    templateId: GUEST_REMINDER_TEMPLATE_ID,
    sectionHeading: found!.heading,
    subjectVariant: section.subjectVariant,
    values: resolution.values,
    recipientName,
  });
  if (!rendered.ok) {
    const renderBlockers = [`the template section did not render: ${rendered.message}`];
    if (!dryRun) await block(client, task, context, section, renderBlockers, now);
    return { ...timed, state: 'blocked', blockers: renderBlockers };
  }
  const email: GuestReminderEmailPreview = {
    to: context.guests,
    cc,
    subject: rendered.draft.subject,
    body: rendered.draft.body,
    ...(threadId ? { threadId } : {}),
    templateRevision: rendered.template.revision,
  };
  if (dryRun) return { ...timed, state: phase === 'open' ? 'would-send' : 'scheduled', email };

  // Claim, then send: a concurrent run loses the version race and sends nothing.
  let claimed: Task;
  try {
    for (const sibling of deps.siblings) {
      await skip(client, sibling, `Superseded: the day-of reminder went out first and repeats what the week-before reminder says.`, now);
    }
    claimed = await patchTask(client, task, {
      guestReminder: { section: section.key, state: 'sending', messageIdHeader, claimedAt: now.toISOString() },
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

  const send = (thread?: string) => sendKnowledgeTemplateEmail(client, {
    templateId: GUEST_REMINDER_TEMPLATE_ID,
    sectionHeading: found!.heading,
    subjectVariant: section.subjectVariant,
    values: resolution.values,
    recipientEmail: context.guests[0],
    recipientName,
    recipients: context.guests,
    taskId: task.id,
    cc,
    exactCc: true,
    ...(thread ? { threadId: thread } : {}),
    messageId: messageIdHeader,
  });
  let result = await send(threadId);
  // The earlier thread could not be read (a manual link, say): nothing was sent, so start the thread instead.
  if (result.ok && threadId && result.delivery.state !== 'sent' && result.delivery.reason === 'thread_not_found') result = await send();
  if (!result.ok) {
    const failed = [`the template did not render: ${result.message}`];
    await block(client, claimed, context, section, failed, now);
    return { ...timed, state: 'blocked', blockers: failed };
  }
  const delivery = result.delivery;
  if (delivery.state === 'sent' && delivery.messageId) {
    await complete(client, claimed, section, { gmailMessageId: delivery.messageId, threadId: delivery.threadId, sentAt: delivery.sentAt || now.toISOString(), to: context.guests.join(', ') });
    return { ...timed, state: 'sent', gmailMessageId: delivery.messageId, email: { ...email, ...(delivery.threadId ? { threadId: delivery.threadId } : {}) } };
  }
  // Not sent. A failure Gmail may still have delivered stays `sending`, so the next run asks Gmail first.
  const reason = `${delivery.reason || delivery.state}: ${delivery.message || 'no detail'}`;
  const current = (await getTaskConsistent(client, task.id)) || claimed;
  const definitelyNotSent = !['gmail_unreachable', 'gmail_message_id_missing'].includes(String(delivery.reason)) && !/^gmail_http_5/.test(String(delivery.reason));
  if (definitelyNotSent) {
    await block(client, current, context, section, [`email delivery failed (${reason})`], now);
  }
  return { ...timed, state: 'error', message: `Delivery not confirmed (${reason})` };
}

// ── Run ────────────────────────────────────────────────────────────────

async function candidateTasks(client: DynamoDBDocumentClient, now: Date, cardId?: string): Promise<Task[]> {
  const open = (task: Task) => (task.status === 'todo' || task.status === 'waiting') && GUEST_REMINDER_TASK_REFS.has(task.templateTaskRef || '') && Boolean(task.cardId);
  if (cardId) return (await listTasksByCardConsistent(client, cardId)).filter(open);
  const today = berlinDate(now);
  const range = { startDate: addDays(today, -TASK_DATE_LOOKBACK_DAYS), endDate: addDays(today, TASK_DATE_LOOKAHEAD_DAYS) };
  const [todo, waiting] = await Promise.all([
    listTasksByStatus(client, 'todo', range),
    listTasksByStatus(client, 'waiting', range),
  ]);
  return [...todo, ...waiting].filter(open);
}

export async function runGuestReminders(client: DynamoDBDocumentClient, options: GuestReminderRunOptions = {}): Promise<GuestReminderRunResult> {
  const now = options.now || new Date();
  const dryRun = options.dryRun === true;
  const deps = options.deps || {};
  const outcomes: GuestReminderOutcome[] = [];

  let template: KnowledgeEmailTemplate | null = null;
  let templateProblem: string | null = null;
  try {
    template = await loadKnowledgeEmailTemplate(GUEST_REMINDER_TEMPLATE_ID);
    if (template.status !== 'active') {
      templateProblem = `the reminder template ${GUEST_REMINDER_TEMPLATE_ID} is "${template.status}", not "active": Alexey approves its wording by setting it active`;
    }
  } catch (error) {
    templateProblem = `the reminder template ${GUEST_REMINDER_TEMPLATE_ID} could not be loaded (${(error as Error).message})`;
  }

  const tasks = await candidateTasks(client, now, options.cardId);
  const byCard = new Map<string, Task[]>();
  for (const task of tasks) byCard.set(task.cardId!, [...(byCard.get(task.cardId!) || []), task]);

  for (const [cardId, cardTasks] of byCard) {
    const card = await getCardConsistent(client, cardId);
    if (!card || card.status !== 'active') continue;
    let context: CardContext;
    try {
      context = await loadCardContext(client, card, deps);
    } catch (error) {
      for (const task of cardTasks) {
        outcomes.push({ taskId: task.id, cardId, cardTitle: card.title || '', section: sectionForTaskRef(task.templateTaskRef)!.key, state: 'error', message: (error as Error).message });
      }
      continue;
    }
    if (!(EVENT_CARD_FORMATS as readonly string[]).includes(String(context.templateType)) ) continue;
    const ordered = GUEST_REMINDER_SECTIONS
      .map((section) => ({ section, task: cardTasks.find((task) => task.templateTaskRef === section.taskRef) }))
      .filter((entry): entry is { section: GuestReminderSection; task: Task } => Boolean(entry.task));
    for (const { section, task } of ordered) {
      try {
        // Re-read: an earlier section of this Card may have changed it (a superseded week-before reminder).
        const fresh = dryRun ? task : await getTaskConsistent(client, task.id);
        if (!fresh || !['todo', 'waiting'].includes(fresh.status)) continue;
        const contextNow = dryRun ? context : { ...context, tasks: await listTasksByCardConsistent(client, card.id) };
        outcomes.push(await processReminder(client, fresh, section, contextNow, template, templateProblem, { now, dryRun }));
      } catch (error) {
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
