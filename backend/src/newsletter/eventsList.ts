/**
 * The Upcoming Events block (`events_list`) from DataOps' own calendar.
 *
 * One source of truth for two jobs: `dataops newsletter events fill` writes the
 * block from the public events (webinars, workshops, office hours and podcast
 * live streams) between the issue's send date and two weeks later, and the
 * readiness check that guards approve, test-send and schedule compares the
 * block with the very same list and names what is missing or has another time.
 *
 * A line is `day · time CET · type | title | link | with guest`. The link is the
 * event's DTC site Event page (where people register), the Luma page of a
 * legacy Card already published on Luma, or else a fallback (the podcast's
 * YouTube/website page, else the public events page). A missing registration
 * link never excludes an otherwise eligible event.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { projectCalendarEntities } from '../calendar/entities';
import { dtcEventPageUrlFromText, eventLinkForEventCard, type CardEventLink } from '../calendar/eventLinks';
import { listAllCards } from '../db/cards';
import { listPeople } from '../db/people';
import { listPodcastEpisodes, type PodcastEpisode } from '../db/podcastEpisodes';
import { addDays } from '../podcast/recordingSlots';
import type { Card } from '../types';

export const EVENTS_WINDOW_DAYS = 14;
export const FALLBACK_EVENT_LINK = 'https://datatalks.club/events.html';
const ZONE = 'Europe/Berlin';

const TYPE_LABEL: Record<string, string> = {
  webinar: 'Webinar',
  workshop: 'Workshop',
  'office-hours': 'Office hours',
  'podcast-recording': 'Podcast live stream',
};

export interface NewsletterEvent {
  /** `card:<id>` or `podcast-recording:<id>`. */
  key: string;
  kind: string;
  typeLabel: string;
  title: string;
  guests: string[];
  /** Berlin calendar date, YYYY-MM-DD. */
  date: string;
  /** Berlin wall time HH:MM, or null while the event has no confirmed time. */
  time: string | null;
  startIso: string | null;
  link: string;
  /** Where `link` comes from: the Event page, a legacy Luma event, or the fallback. */
  linkSource: 'event-page' | 'luma' | 'fallback';
  /** True when the Card has neither an Event page nor a legacy Luma link. */
  registrationMissing: boolean;
  /** Why a dated event is left out of the block. */
  excluded?: string;
  weeklyExclusionReason?: string;
  href: string;
}

const parts = (ms: number, options: Intl.DateTimeFormatOptions) =>
  Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hourCycle: 'h23', ...options }).formatToParts(ms).map((p) => [p.type, p.value]));

export function berlinDateOf(iso: string): string {
  const p = parts(Date.parse(iso), { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}-${p.month}-${p.day}`;
}

export function berlinTimeOf(iso: string): string {
  const p = parts(Date.parse(iso), { hour: '2-digit', minute: '2-digit' });
  return `${p.hour}:${p.minute}`;
}

/** CET in winter, CEST in summer: the label for the Berlin wall time. */
function zoneLabel(iso: string): string {
  const ms = Date.parse(iso);
  const p = parts(ms, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const asUtc = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`);
  return asUtc - Math.floor(ms / 60000) * 60000 === 7200000 ? 'CEST' : 'CET';
}

const DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'long', day: 'numeric' });

/** `Tue, December 9` for a YYYY-MM-DD date. */
export function dayLabel(date: string): string {
  return DAY.format(new Date(`${date}T12:00:00Z`));
}

/** `6:30 PM` for HH:MM. */
export function clock12(time: string): string {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** The card's title without the date/guest suffix its Card title carries (", Wednesday 9 December", " with X"). */
export function cleanTitle(title: string): string {
  return title
    .replace(/,?\s+(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day\s+\d{1,2}\s+[A-Za-z]+\s*$/, '')
    .replace(/\s+with\s+[^:|]+$/i, '')
    .trim() || title;
}

/** The line the block expects for `event`. */
export function eventLine(event: NewsletterEvent): string {
  const when = [dayLabel(event.date)];
  if (event.time) when.push(`${clock12(event.time)} ${event.startIso ? zoneLabel(event.startIso) : 'CET'}`);
  when.push(event.typeLabel);
  const fields = [when.join(' · '), event.title.replace(/\|/g, '/'), event.link];
  if (event.guests.length) fields.push(`with ${event.guests.join(', ').replace(/\|/g, '/')}`);
  return fields.join(' | ');
}

function podcastLink(episode: PodcastEpisode): string {
  return episode.links?.youtube || episode.links?.website || FALLBACK_EVENT_LINK;
}

/** Public events from `from` to `to` (inclusive): the calendar's event Cards and podcast recordings. */
export async function loadNewsletterEvents(client: DynamoDBDocumentClient, from: string, to: string, honorWeeklyExclusions = true): Promise<NewsletterEvent[]> {
  const [entries, cards, episodes, people] = await Promise.all([
    projectCalendarEntities(client, from, to),
    listAllCards(client),
    listPodcastEpisodes(client),
    listPeople(client),
  ]);
  const personName = new Map(people.map((person) => [person.id, person.name]));
  const cardById = new Map<string, Card>(cards.map((card) => [card.id, card]));
  const episodeById = new Map(episodes.map((episode) => [episode.id, episode]));
  const events: NewsletterEvent[] = [];
  for (const entry of entries) {
    if (!TYPE_LABEL[entry.kind] || entry.displayDuplicateOf) continue;
    let kind = entry.kind;
    let title = entry.title;
    let guests: string[] = [];
    let registration: CardEventLink | null = null;
    let fallback = FALLBACK_EVENT_LINK;
    let card: Card | undefined;
    if (entry.entity.type === 'card') {
      card = cardById.get(entry.entity.id);
      if (!card || card.status !== 'active') continue;
      title = card.title || title;
      guests = (card.people || []).map((person) => personName.get(person) || person);
      registration = await eventLinkForEventCard(client, card);
      if (entry.kind === 'webinar' && /office hours/i.test(`${card.title || ''} ${card.description || ''}`)) {
        kind = 'office-hours';
      }
    } else {
      const episode = episodeById.get(entry.entity.id);
      if (!episode || entry.kind !== 'podcast-recording') continue;
      title = episode.title || title;
      guests = episode.guests.map((guest) => guest.name).filter(Boolean);
      card = episode.cardId ? cardById.get(episode.cardId) : undefined;
      registration = card ? await eventLinkForEventCard(client, card) : null;
      fallback = podcastLink(episode);
    }
    const date = entry.startsAt ? berlinDateOf(entry.startsAt) : entry.date;
    const weeklyExclusionReason = honorWeeklyExclusions ? card?.weeklyNewsletterExclusionReason : undefined;
    const excluded = weeklyExclusionReason || (entry.timeStatus === 'proposed' ? 'its time is only proposed, not confirmed' : undefined);
    events.push({
      key: entry.id,
      kind,
      typeLabel: TYPE_LABEL[kind],
      title: cleanTitle(title),
      guests,
      date,
      time: entry.startsAt ? berlinTimeOf(entry.startsAt) : null,
      link: registration?.url || fallback,
      linkSource: registration?.source || 'fallback',
      registrationMissing: !registration,
      href: entry.href,
      startIso: entry.startsAt || null,
      excluded,
      weeklyExclusionReason,
    });
  }
  return events
    .filter((event) => event.date >= from && event.date <= to)
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.time).localeCompare(String(b.time)) || a.key.localeCompare(b.key));
}

/**
 * Send date through the end of the week two weeks on: the Sunday of the send
 * week plus 14 days (14 to 20 days out), so an event on the Wednesday after
 * next is covered whichever weekday the issue goes out.
 */
export function eventsWindow(sendDate: string) {
  const weekday = new Date(`${sendDate}T12:00:00Z`).getUTCDay();
  const toSunday = (7 - weekday) % 7;
  return { from: sendDate, to: addDays(sendDate, toSunday + EVENTS_WINDOW_DAYS) };
}

/** Events that belong in the block, as lines. */
export function buildEventLines(events: NewsletterEvent[]): string[] {
  return events.filter((event) => !event.excluded).map((event) => eventLine(event));
}

/**
 * The block after a fill: every DataOps event as its line, plus the block's own
 * lines that match no DataOps event (hand-added webinars and the like), which
 * are kept rather than dropped. All sorted by day and time.
 */
export function mergeEventsBlock(before: string, events: NewsletterEvent[]): { lines: string[]; kept: string[]; removedWeeklyExclusions: number } {
  const existing = before.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map(parseBlockLine);
  const included = events.filter((event) => !event.excluded);
  const used = weeklyExcludedLineIndices(existing, events);
  const removedWeeklyExclusions = used.size;
  for (const event of included) {
    const pick = findBlockLine(existing, used, event);
    if (pick) used.add(pick.index);
  }
  const kept = existing.filter((_, index) => !used.has(index));
  const rank = (line: BlockLine) => `${String(line.month ?? 99).padStart(2, '0')}-${String(line.day ?? 99).padStart(2, '0')} ${line.time || '99:99'}`;
  const rows = [
    ...included.map((event) => ({ key: `${event.date.slice(5)} ${event.time || '99:99'}`, line: eventLine(event) })),
    ...kept.map((line) => ({ key: rank(line), line: line.raw })),
  ];
  rows.sort((a, b) => a.key.localeCompare(b.key));
  return {
    lines: rows.map((row) => row.line),
    kept: kept.map((line) => line.raw),
    removedWeeklyExclusions,
  };
}

// ------------------------------------------------------------------ the check

const norm = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

interface BlockLine { raw: string; when: string; title: string; url: string; month: number | null; day: number | null; time: string | null }

function parseBlockLine(raw: string): BlockLine {
  const fields = raw.split('|').map((field) => field.trim());
  const when = fields[0] || '';
  const date = /\b([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})\b/.exec(when.replace(/^[A-Za-z]{3,9},?\s+/, ''));
  const time = /\b(\d{1,2}):(\d{2})\s*([AaPp][Mm])?/.exec(when);
  const month = date ? MONTHS.indexOf(date[1].toLowerCase()) : -1;
  return {
    raw,
    when,
    title: fields[1] || '',
    url: fields[2] || '',
    month: month >= 0 ? month + 1 : null,
    day: date && month >= 0 ? Number(date[2]) : null,
    time: time ? `${String(time[3] ? (Number(time[1]) % 12) + (/p/i.test(time[3]) ? 12 : 0) : Number(time[1])).padStart(2, '0')}:${time[2]}` : null,
  };
}

function findBlockLine(lines: BlockLine[], used: Set<number>, event: NewsletterEvent): { line: BlockLine; index: number } | undefined {
  const [, month, day] = event.date.split('-').map(Number);
  const sameTitle = (line: BlockLine) => {
    const a = norm(line.title);
    const b = norm(event.title);
    return Boolean(a) && Boolean(b) && (a === b || a.includes(b) || b.includes(a));
  };
  const candidates = lines.map((line, index) => ({ line, index })).filter(({ line, index }) => !used.has(index)
    && ((!event.registrationMissing && line.url === event.link) || sameTitle(line)));
  return candidates.find(({ line }) => line.month === month && line.day === day) || candidates[0];
}

function matchesWeeklyExclusion(line: BlockLine, event: NewsletterEvent): boolean {
  if (!event.registrationMissing) return (dtcEventPageUrlFromText(line.url) || line.url) === event.link;
  const [, month, day] = event.date.split('-').map(Number);
  return line.month === month && line.day === day && norm(line.title) === norm(event.title);
}

function weeklyExcludedLineIndices(lines: BlockLine[], events: NewsletterEvent[]): Set<number> {
  const excluded = events.filter((event) => event.weeklyExclusionReason);
  return new Set(lines.flatMap((line, index) => excluded.some((event) => matchesWeeklyExclusion(line, event)) ? [index] : []));
}

export interface EventsFinding {
  eventKey: string;
  date: string;
  title: string;
  typeLabel: string;
  expectedLine: string;
  /** What is wrong; for a different time, what the block says and what DataOps has. */
  problem: string;
  registrationMissing: boolean;
  href: string;
}

export interface EventsCheck {
  from: string;
  to: string;
  ok: boolean;
  expected: number;
  hasBlock: boolean;
  missing: EventsFinding[];
  different: EventsFinding[];
  /** Events with no Event page (nor a legacy Luma link); listed, never skipped, and the fallback link applies. */
  noRegistration: EventsFinding[];
  /** Dated events left out of the comparison, with the reason. */
  excluded: EventsFinding[];
}

/** Compare the `events` text of the block with DataOps' events. */
export function checkEventsBlock(eventsText: string | null, events: NewsletterEvent[], window: { from: string; to: string }): EventsCheck {
  const lines = (eventsText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map(parseBlockLine);
  const used = weeklyExcludedLineIndices(lines, events);
  const finding = (event: NewsletterEvent, problem: string): EventsFinding => ({
    eventKey: event.key,
    date: event.date,
    title: event.title,
    typeLabel: event.typeLabel,
    expectedLine: eventLine(event),
    problem,
    registrationMissing: event.registrationMissing,
    href: event.href,
  });
  const missing: EventsFinding[] = [];
  const different: EventsFinding[] = [];
  const noRegistration: EventsFinding[] = [];
  const excluded: EventsFinding[] = [];
  const included = events.filter((event) => {
    if (event.excluded) excluded.push(finding(event, event.excluded));
    if (event.weeklyExclusionReason && lines.some((line) => matchesWeeklyExclusion(line, event))) {
      different.push(finding(event, `the block includes an event excluded from Weekly: ${event.weeklyExclusionReason}`));
    }
    return !event.excluded;
  });
  for (const event of included) {
    const [, month, day] = event.date.split('-').map(Number);
    const pick = findBlockLine(lines, used, event);
    if (event.registrationMissing) noRegistration.push(finding(event, `no Event page on the Card; ${event.link === FALLBACK_EVENT_LINK ? 'the public events page' : 'its own page'} is used as the link`));
    if (!pick) {
      missing.push(finding(event, 'not in the events_list block'));
      continue;
    }
    used.add(pick.index);
    const { line } = pick;
    const wrongDay = line.month !== null && line.day !== null && (line.month !== month || line.day !== day);
    const wrongTime = event.time !== null && line.time !== event.time;
    if (wrongDay || wrongTime) {
      different.push(finding(event, `the block says "${line.when}" but DataOps has "${eventLine(event).split(' | ')[0]}"`));
    }
  }
  return { ...window, ok: !missing.length && !different.length, expected: included.length, hasBlock: eventsText !== null, missing, different, noRegistration, excluded };
}

/** The loud message for a failed check (what approve/test-send/schedule refuse with). */
export function eventsCheckMessage(check: EventsCheck): string {
  const out = [`!!! UPCOMING EVENTS BLOCK IS NOT READY (${check.from} to ${check.to}) !!!`];
  if (!check.hasBlock) out.push('The issue has no events_list block.');
  for (const item of check.missing) out.push(`MISSING ${item.date} ${item.typeLabel}: ${item.title}${item.registrationMissing ? ' (no Event page)' : ''} -> ${item.expectedLine}`);
  for (const item of check.different) out.push(`DIFFERENT ${item.date} ${item.typeLabel}: ${item.title}: ${item.problem}`);
  out.push('Fix: dataops newsletter events fill <issue> (--dry-run first), or pass --allow-missing-events to proceed anyway.');
  return out.join('\n');
}
