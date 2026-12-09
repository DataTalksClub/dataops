/**
 * Every placeholder of a guest reminder, resolved from structured data only.
 *
 * The facts come from the event Card (guests, event time, the private Zoom
 * link of the guest's calendar invite, the Q&A room), the DTC site event
 * (type, start and end, public page) and the guest intake (name, verified
 * timezone). A placeholder with no structured source, or whose source is
 * empty, is a blocker: nothing is guessed and nothing is sent.
 */
import { HOLD_INVITE_LEAD_MINUTES } from '../calendar/holds';

export const BERLIN = 'Europe/Berlin';

/** DataTalks.Club's host on every live event. */
export const DTC_HOST = { short: 'alexeygrigorev', firstName: 'Alexey' } as const;

/** A fact the template can use, or why it is not known. */
export type Fact = { ok: true; value: string } | { ok: false; problem: string };
const known = (value: string): Fact => ({ ok: true, value });
const unknown = (problem: string): Fact => ({ ok: false, problem });

export interface ReminderFacts {
  guestFirstNames: Fact;
  programType: Fact;
  eventStart: Fact;
  eventEnd: Fact;
  eventPageUrl: Fact;
  speakerZoomUrl: Fact;
  qnaUrl: Fact;
  eventTitle: Fact;
  /** IANA zone verified on the guest form; absent leaves the local-time clause out. */
  guestTimeZone?: string;
  /** `today` or `tomorrow`, relative to when the reminder goes out. */
  timing: string;
}

function berlinParts(iso: string, zone = BERLIN): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
  }).formatToParts(new Date(iso));
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

/** `Wednesday, 16 December 2026` in Berlin. */
export function berlinDateLabel(iso: string): string {
  const p = berlinParts(iso);
  return `${p.weekday}, ${p.day} ${p.month} ${p.year}`;
}

/** `17:00 CET` (or CEST) in Berlin. */
export function berlinTimeLabel(iso: string): string {
  const p = berlinParts(iso);
  return `${p.hour}:${p.minute} ${p.timeZoneName}`;
}

export function isIanaZone(zone: string | undefined): zone is string {
  if (!zone || !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** ` (11:00 your time)`, with the local date when it differs from Berlin's; empty without a verified zone or when it is Berlin time anyway. */
export function guestLocalTimeClause(startIso: string, zone: string | undefined): string {
  if (!isIanaZone(zone)) return '';
  const berlin = berlinParts(startIso);
  const local = berlinParts(startIso, zone);
  if (local.hour === berlin.hour && local.minute === berlin.minute && local.day === berlin.day) return '';
  const date = local.day !== berlin.day ? ` on ${local.weekday}, ${local.day} ${local.month}` : '';
  return ` (${local.hour}:${local.minute}${date} your time)`;
}

const PROGRAM_TYPES: Record<string, string> = {
  podcast: 'podcast',
  webinar: 'webinar',
  workshop: 'workshop',
};

export function programTypeFact(siteType: unknown): Fact {
  const type = String(siteType || '').toLowerCase();
  return PROGRAM_TYPES[type] ? known(PROGRAM_TYPES[type]) : unknown(`the DTC event has no supported type (got "${type || 'none'}")`);
}

/** `Mikhail`, `Julien and Jordanne`, `Ann, Bob and Cy`. */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] || '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export function firstName(fullName: string): string {
  return fullName.trim().split(/\s+/)[0] || '';
}

/** The Zoom meeting number of a link, for comparing two links to the same room. */
export function zoomMeetingNumber(url: string | undefined | null): string | null {
  const match = String(url || '').match(/zoom\.us\/(?:j|w|s|my)\/(\d{9,12})/i);
  return match ? match[1] : null;
}

export function isZoomUrl(url: string | undefined | null): url is string {
  return /^https:\/\/([a-z0-9-]+\.)?zoom\.us\/\S+$/i.test(String(url || ''));
}

/** Minutes between two instants, when both parse and the end is later. */
export function durationMinutes(startIso: string, endIso: string): number | null {
  const minutes = Math.round((Date.parse(endIso) - Date.parse(startIso)) / 60_000);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

export interface PlaceholderResolution {
  values: Record<string, string>;
  /** One line per missing fact, naming the placeholder and what to fill. */
  missing: string[];
}

type Resolver = (facts: ReminderFacts) => Fact;

const fromStart = (format: (iso: string) => string): Resolver => (facts) => (facts.eventStart.ok ? known(format(facts.eventStart.value)) : facts.eventStart);
const joinTime: Resolver = (facts) => (facts.eventStart.ok
  ? known(berlinTimeLabel(new Date(Date.parse(facts.eventStart.value) - HOLD_INVITE_LEAD_MINUTES * 60_000).toISOString()))
  : facts.eventStart);
const duration: Resolver = (facts) => {
  if (!facts.eventStart.ok) return facts.eventStart;
  if (!facts.eventEnd.ok) return facts.eventEnd;
  const minutes = durationMinutes(facts.eventStart.value, facts.eventEnd.value);
  return minutes ? known(String(minutes)) : unknown('the DTC event end is not after its start');
};

/**
 * The placeholders a reminder section may use and where each one comes from.
 * A name missing here has no structured source, which blocks the send.
 */
const RESOLVERS: Record<string, Resolver> = {
  GUEST_FIRST_NAME: (facts) => facts.guestFirstNames,
  GUEST_NAME: (facts) => facts.guestFirstNames,
  PROGRAM_TYPE: (facts) => facts.programType,
  EVENT_TITLE: (facts) => facts.eventTitle,
  EVENT_TYPE: (facts) => facts.programType,
  EVENT_DATE: fromStart(berlinDateLabel),
  EVENT_TIME: fromStart(berlinTimeLabel),
  EVENT_TIME_BERLIN: fromStart(berlinTimeLabel),
  EVENT_TIME_CET: fromStart(berlinTimeLabel),
  GUEST_LOCAL_TIME_CLAUSE: (facts) => (facts.eventStart.ok ? known(guestLocalTimeClause(facts.eventStart.value, facts.guestTimeZone)) : facts.eventStart),
  JOIN_TIME: joinTime,
  JOIN_TIME_BERLIN: joinTime,
  JOIN_TIME_CET: joinTime,
  EVENT_PAGE_URL: (facts) => facts.eventPageUrl,
  EVENT_URL: (facts) => facts.eventPageUrl,
  SPEAKER_ZOOM_URL: (facts) => facts.speakerZoomUrl,
  SPEAKER_ZOOM_LINK: (facts) => facts.speakerZoomUrl,
  ZOOM_URL: (facts) => facts.speakerZoomUrl,
  ZOOM_LINK: (facts) => facts.speakerZoomUrl,
  HOST: () => known(DTC_HOST.firstName),
  HOST_NAME: () => known(DTC_HOST.firstName),
  DURATION_MINUTES: duration,
  LENGTH_MINUTES: duration,
  QNA_URL: (facts) => facts.qnaUrl,
  QUESTIONS_URL: (facts) => facts.qnaUrl,
  QUESTIONS_PAGE_URL: (facts) => facts.qnaUrl,
  TIMING: (facts) => known(facts.timing),
};

const PLACEHOLDER = /<([A-Z][A-Z0-9_]*)>|\{\{([A-Z][A-Z0-9_]*)\}\}/g;

/** The uppercase placeholders a template section uses, in order, once each. */
export function placeholdersIn(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(PLACEHOLDER)) {
    const name = match[1] || match[2];
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** Server-owned names the send path fills itself. */
const SERVER_OWNED = new Set(['SENDER_NAME', 'RECIPIENT_NAME']);

export function resolvePlaceholders(names: string[], facts: ReminderFacts): PlaceholderResolution {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of names) {
    if (SERVER_OWNED.has(name)) continue;
    const resolver = RESOLVERS[name];
    if (!resolver) {
      missing.push(`<${name}> has no structured source in DataOps; change the template or teach the guest reminder automation where it comes from`);
      continue;
    }
    const fact = resolver(facts);
    if (fact.ok) {
      values[name] = fact.value;
    } else {
      missing.push(`<${name}>: ${fact.problem}`);
    }
  }
  return { values, missing };
}
