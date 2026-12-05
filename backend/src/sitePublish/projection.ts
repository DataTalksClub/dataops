/**
 * What a Card shows on its public datatalks.club listing.
 *
 * Only the fields built here ever leave DataOps: the Card title, its dedicated
 * public description, the verified website speaker shorts, the event format
 * and the confirmed event time. The internal description, guest contacts, Zoom
 * links, notes and draft fields are never read.
 */
import { createHash } from 'node:crypto';
import { eventFormatOfType, type EventCardFormat } from '../cards/eventFormats';
import { eventPageUrlForCard, legacyLumaUrlForCard } from '../calendar/eventLinks';
import { publicIdFromEventUrl } from './siteClient';
import type { Card } from '../types';

export const PUBLIC_DESCRIPTION_LIMIT = 8000;
export const PUBLIC_TITLE_LIMIT = 180;

export interface PublicProjection {
  title: string;
  description: string;
  type: EventCardFormat;
  /** Website speaker short keys; absent on an adopted listing whose Card sets none. */
  speakers?: string[];
  start_datetime?: string;
  end_datetime?: string;
  timezone?: string;
}

export type Eligibility =
  | { ok: true; format: EventCardFormat; mode: 'create' | 'adopt'; adoptPublicId?: number; projection: PublicProjection }
  | { ok: false; code: string; message: string };

const blocked = (code: string, message: string): Eligibility => ({ ok: false, code, message });

/** The numeric public id of the Card's saved native Event page, or null. */
export function linkedPublicId(card: Pick<Card, 'cardLinks' | 'references'>): number | null {
  const url = eventPageUrlForCard(card);
  return url ? publicIdFromEventUrl(url) : null;
}

/** The Card's time, only when it is confirmed (not a proposed or released hold). */
function confirmedTime(card: Card): { start: string; end: string; zone: string } | null {
  const time = card.eventTime;
  if (!time?.startIso || !time.endIso || time.status === 'proposed' || time.status === 'released') return null;
  return { start: time.startIso, end: time.endIso, zone: time.timeZone || 'Europe/Berlin' };
}

export function evaluatePublicCard(card: Card, templateType: string | undefined): Eligibility {
  if (card.status === 'parked') return blocked('card-parked', 'The Card is parked; resume it to sync its public listing.');
  if (card.status !== 'active') return blocked('card-closed', 'The Card is done or archived; its public listing is no longer synced.');
  const format = eventFormatOfType(templateType);
  if (!format) return blocked('unsupported-format', 'Only workshop, webinar and podcast Cards publish to datatalks.club.');
  if (card.sponsored) return blocked('sponsored', 'Sponsored events are published with their sponsor on the website, not from the Card.');
  const adoptPublicId = linkedPublicId(card);
  if (adoptPublicId === null && legacyLumaUrlForCard(card)) {
    return blocked('legacy-luma', 'This Card is registered on Luma. DataOps does not republish or overwrite a Luma listing.');
  }
  const title = (card.title || '').trim();
  if (!title || title.length > PUBLIC_TITLE_LIMIT) return blocked('title', `The Card needs a title of at most ${PUBLIC_TITLE_LIMIT} characters.`);
  const description = (card.publicDescription || '').trim();
  if (!description) return blocked('public-description', 'Write the Public description: the internal description is never published.');
  if (description.length > PUBLIC_DESCRIPTION_LIMIT) return blocked('public-description', `The Public description must be at most ${PUBLIC_DESCRIPTION_LIMIT} characters.`);
  const speakers = (card.publicSpeakers || []).map((speaker) => speaker.short);
  const time = confirmedTime(card);
  const mode = adoptPublicId === null ? 'create' : 'adopt';
  if (mode === 'create') {
    if (!speakers.length) return blocked('speakers', 'Choose one to three website speakers for the public listing.');
    if (!time) return blocked('event-time', 'Confirm the event time on the Card before it can be published.');
  }
  const projection: PublicProjection = {
    title, description, type: format,
    ...(speakers.length ? { speakers } : {}),
    ...(time ? { start_datetime: time.start, end_datetime: time.end, timezone: time.zone } : {}),
  };
  return { ok: true, format, mode, ...(adoptPublicId !== null ? { adoptPublicId } : {}), projection };
}

export function projectionFingerprint(projection: PublicProjection): string {
  const ordered = Object.fromEntries(Object.entries(projection).sort(([a], [b]) => a.localeCompare(b)));
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

/**
 * The PATCH body for the public fields that changed since the last synced
 * projection. Unchanged fields, above all the start, end and timezone, are
 * omitted so the website sends no extra calendar update or notification, and
 * the picture is never part of an update.
 */
export function changedFields(previous: PublicProjection | undefined, next: PublicProjection): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const key of ['title', 'description', 'type', 'speakers', 'start_datetime', 'end_datetime', 'timezone'] as const) {
    if (next[key] !== undefined && !same(previous?.[key], next[key])) body[key] = next[key];
  }
  return body;
}

/** Why a Card write's public fields are refused, or null. `people` is the Card's People list after the write. */
export function publicFieldsError(body: { publicDescription?: unknown; publicSpeakers?: unknown }, people: readonly string[] | undefined): string | null {
  const description = body.publicDescription;
  if (description !== undefined && description !== null
    && (typeof description !== 'string' || description.length > PUBLIC_DESCRIPTION_LIMIT)) {
    return `publicDescription must be text of at most ${PUBLIC_DESCRIPTION_LIMIT} characters`;
  }
  const speakers = body.publicSpeakers;
  if (speakers === undefined || speakers === null) return null;
  if (!Array.isArray(speakers) || speakers.length > 3) return 'publicSpeakers must list at most three website speakers';
  const shorts = new Set<string>();
  for (const entry of speakers) {
    const speaker = entry as { short?: unknown; personId?: unknown } | null;
    if (!speaker || typeof speaker.short !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(speaker.short)
      || typeof speaker.personId !== 'string' || !(people || []).includes(speaker.personId)) {
      return 'Each public speaker needs a website short key and a People entry linked to this Card';
    }
    if (shorts.has(speaker.short)) return 'Each website speaker can be listed once';
    shorts.add(speaker.short);
  }
  return null;
}
