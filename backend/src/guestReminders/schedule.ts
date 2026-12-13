/**
 * When each guest reminder goes out, measured from the event start.
 *
 * The reminder Tasks of an event Card (`remind-guest-7d`, `remind-guest-1d`)
 * are automation-owned. The job adds an occurrence-scoped Task for the
 * day-before Zoom email and sends each reminder once in its window. The Task date
 * is only where the Task sits in a person's queue; the send time comes from the
 * Card's event start, so a moved event moves its reminders with it.
 */
import { createHash } from 'node:crypto';
import type { GuestReminderSectionKey } from '../types';

export const GUEST_REMINDER_TEMPLATE_ID = 'template.programs.shared-event-operations.remind-guest-about-event';
export const GUEST_REMINDER_ACTOR = 'system:guest-reminders';

export interface GuestReminderSection {
  key: GuestReminderSectionKey;
  /** The Template Task that enables this reminder. */
  taskRef: string;
  /** This reminder has its own occurrence Task, derived from this other reminder. */
  sourceSection?: GuestReminderSectionKey;
  /** The section heading in the knowledge template for an event of this type (podcast, webinar, workshop). */
  heading: (programType: string) => string;
  /** The template's subject variant for this section. */
  subjectVariant: string;
  label: string;
  /** Minutes before the event start the reminder becomes due. */
  opensMinutesBefore: number;
  /**
   * Minutes before the event start after which the reminder is no longer
   * sent. The two Zoom reminder windows never overlap.
   */
  closesMinutesBefore: number;
  /** The section replies in the event thread the earlier reminder started, when there is one. */
  replyInThreadOf?: GuestReminderSectionKey;
}

const HOUR = 60;
const DAY = 24 * HOUR;
const DAY_OF_LEAD_MINUTES = 3 * HOUR;
const zoomTemplate = {
  heading: (programType: string) => `Day before: ${programType}`,
  subjectVariant: 'Day before',
};

export const GUEST_REMINDER_SECTIONS: readonly GuestReminderSection[] = Object.freeze([
  {
    key: 'week-before',
    taskRef: 'remind-guest-7d',
    heading: () => 'Week before',
    subjectVariant: 'Week before',
    label: 'Week-before guest reminder',
    opensMinutesBefore: 7 * DAY,
    closesMinutesBefore: DAY,
  },
  {
    ...zoomTemplate,
    key: 'day-before',
    taskRef: 'remind-guest-1d',
    sourceSection: 'day-of',
    label: 'Day-before guest reminder',
    opensMinutesBefore: DAY,
    closesMinutesBefore: DAY_OF_LEAD_MINUTES,
    replyInThreadOf: 'week-before',
  },
  {
    ...zoomTemplate,
    key: 'day-of',
    taskRef: 'remind-guest-1d',
    label: 'Day-of guest reminder',
    opensMinutesBefore: DAY_OF_LEAD_MINUTES,
    closesMinutesBefore: 10,
    replyInThreadOf: 'day-before',
  },
]);

export const GUEST_REMINDER_TASK_REFS: ReadonlySet<string> = new Set(GUEST_REMINDER_SECTIONS.map((section) => section.taskRef));

/** Non-template blockers on an event closer than this also page the dev alert channel. */
export const GUEST_REMINDER_ALERT_MINUTES = 2 * DAY;

/** A reminder Task stays out of the queue until this long after it was due, so nobody sends it by hand first. */
export const GUEST_REMINDER_QUEUE_GRACE_MINUTES = 60;

export function sectionForTaskRef(taskRef: string | undefined): GuestReminderSection | null {
  return GUEST_REMINDER_SECTIONS.find((section) => !section.sourceSection && section.taskRef === taskRef) || null;
}

export function sectionByKey(key: GuestReminderSectionKey): GuestReminderSection {
  return GUEST_REMINDER_SECTIONS.find((section) => section.key === key)!;
}

export interface ReminderWindow {
  opensAt: string;
  closesAt: string;
  /** When the Task may surface in a person's queue if the automation has not closed it. */
  surfacesAt: string;
}

export function reminderWindow(section: GuestReminderSection, eventStartIso: string): ReminderWindow {
  const start = Date.parse(eventStartIso);
  const iso = (minutesBefore: number) => new Date(start - minutesBefore * 60_000).toISOString();
  return {
    opensAt: iso(section.opensMinutesBefore),
    closesAt: iso(section.closesMinutesBefore),
    surfacesAt: iso(section.opensMinutesBefore - GUEST_REMINDER_QUEUE_GRACE_MINUTES),
  };
}

export type WindowPhase = 'not-yet' | 'open' | 'closed';

export function windowPhase(window: ReminderWindow, now: Date): WindowPhase {
  const at = now.getTime();
  if (at < Date.parse(window.opensAt)) return 'not-yet';
  if (at >= Date.parse(window.closesAt)) return 'closed';
  return 'open';
}

/** The RFC 5322 Message-ID of a reminder: fixed per Task, so a retry can ask Gmail whether it already went out. */
export function reminderMessageIdHeader(taskId: string, section: GuestReminderSectionKey): string {
  return `<guest-reminder.${section}.${taskId}@ops.datatalks.club>`;
}

const OCCURRENCE_REMINDER_SOURCE = /^guest-reminder:([^:]+):(\S+)$/;

function canonicalOccurrenceIso(occurrenceStartIso: string): string {
  const ms = Date.parse(occurrenceStartIso);
  if (!Number.isFinite(ms)) throw new Error(`Invalid occurrence start ISO: ${occurrenceStartIso}`);
  return new Date(ms).toISOString();
}

/** Immutable `Task.source` tag identifying an automation-created reminder Task for one rescheduled occurrence. */
export function occurrenceReminderSource(section: GuestReminderSectionKey, occurrenceStartIso: string): string {
  return `guest-reminder:${section}:${canonicalOccurrenceIso(occurrenceStartIso)}`;
}

export function parseOccurrenceReminderSource(
  source: string | undefined,
): { section: GuestReminderSectionKey; occurrenceStart: string } | null {
  const match = OCCURRENCE_REMINDER_SOURCE.exec(String(source || '').trim());
  if (!match) return null;
  const section = GUEST_REMINDER_SECTIONS.find((candidate) => candidate.key === match[1]);
  if (!section) return null;
  const ms = Date.parse(match[2]);
  if (!Number.isFinite(ms)) return null;
  return {
    section: section.key,
    occurrenceStart: new Date(ms).toISOString(),
  };
}

/** Deterministic UUID for one Card's occurrence-scoped guest reminder Task. */
export function occurrenceReminderTaskId(
  cardId: string,
  section: GuestReminderSectionKey,
  occurrenceStartIso: string,
  attempt = 0,
): string {
  const start = canonicalOccurrenceIso(occurrenceStartIso);
  const suffix = attempt > 0 ? `:${attempt}` : '';
  const bytes = createHash('sha256')
    .update(`dataops-guest-reminder:${cardId}:${section}:${start}${suffix}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Resolve which guest reminder section a Task serves, whether Template-instantiated or occurrence-scoped. */
export function sectionForTask(task: {
  source?: string;
  guestReminder?: { section?: GuestReminderSectionKey } | null;
  templateTaskRef?: string;
}): GuestReminderSection | null {
  const parsed = parseOccurrenceReminderSource(task.source);
  if (parsed) return sectionByKey(parsed.section);
  return GUEST_REMINDER_SECTIONS.find((section) => section.key === task.guestReminder?.section)
    || sectionForTaskRef(task.templateTaskRef);
}
