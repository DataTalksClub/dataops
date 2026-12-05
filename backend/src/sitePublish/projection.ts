/**
 * What a Card shows on its public datatalks.club listing.
 *
 * Only the fields built here ever leave DataOps: the Card title, its dedicated
 * public description, the verified website speaker shorts, the event format
 * and the confirmed event time. The internal description, guest contacts, Zoom
 * links, notes and draft fields are never read.
 *
 * The public description is kept byte for byte: trimming is only used to check
 * that it is not empty, so a listing adopted with significant trailing
 * whitespace compares equal to itself.
 */
import { createHash } from 'node:crypto';
import { eventFormatOfType, type EventCardFormat } from '../cards/eventFormats';
import { eventPageUrlForCard, legacyLumaUrlForCard } from '../calendar/eventLinks';
import { publicIdFromEventUrl, type SiteEvent } from './siteClient';
import type { Card } from '../types';

export const PUBLIC_DESCRIPTION_LIMIT = 8000;
export const PUBLIC_TITLE_LIMIT = 180;
const CARD_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PublicProjection {
  title: string;
  /** Exact bytes; absent only before an adoption seeds it from the linked website event. */
  description?: string;
  type: EventCardFormat;
  /** Website speaker short keys; absent on an adopted listing whose Card selects none (the website keeps its own). */
  speakers?: string[];
  start_datetime?: string;
  end_datetime?: string;
  timezone?: string;
}
export const PROJECTION_FIELDS = ['title', 'description', 'type', 'speakers', 'start_datetime', 'end_datetime', 'timezone'] as const;
export type ProjectionField = typeof PROJECTION_FIELDS[number];

export type Eligibility =
  | { ok: true; format: EventCardFormat; mode: 'create' | 'adopt'; adoptPublicId?: number; eventPageUrl?: string; projection: PublicProjection }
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

/**
 * Whether the Card can be synced, and its public projection.
 *
 * `bound` is true once the listing exists (created or adopted): its identity
 * is recorded, so the Event page link only confirms it, and a field the Card
 * leaves empty is simply not sent.
 */
export function evaluatePublicCard(card: Card, templateType: string | undefined, bound = false): Eligibility {
  if (card.status === 'parked') return blocked('card-parked', 'The Card is parked; resume it to sync its public listing.');
  if (card.status !== 'active') return blocked('card-closed', 'The Card is done or archived; its public listing is no longer synced.');
  const format = eventFormatOfType(templateType);
  if (!format) return blocked('unsupported-format', 'Only workshop, webinar and podcast Cards publish to datatalks.club.');
  if (card.sponsored) return blocked('sponsored', 'Sponsored events are published with their sponsor on the website, not from the Card.');
  const eventPageUrl = eventPageUrlForCard(card);
  const adoptPublicId = eventPageUrl ? publicIdFromEventUrl(eventPageUrl) : null;
  if (!bound && adoptPublicId === null && legacyLumaUrlForCard(card)) {
    return blocked('legacy-luma', 'This Card is registered on Luma. DataOps does not republish or overwrite a Luma listing.');
  }
  const mode = bound || adoptPublicId === null ? 'create' : 'adopt';
  const title = (card.title || '').trim();
  if (!title || title.length > PUBLIC_TITLE_LIMIT) return blocked('title', `The Card needs a title of at most ${PUBLIC_TITLE_LIMIT} characters.`);
  const description = typeof card.publicDescription === 'string' && card.publicDescription.trim() ? card.publicDescription : undefined;
  // An adoption may seed the description from the exact linked website event; nothing else may leave it empty.
  if (!description && !(mode === 'adopt' && !bound)) return blocked('public-description', 'Write the Public description: the internal description is never published.');
  if (description && description.length > PUBLIC_DESCRIPTION_LIMIT) return blocked('public-description', `The Public description must be at most ${PUBLIC_DESCRIPTION_LIMIT} characters.`);
  const speakers = (card.publicSpeakers || []).map((speaker) => speaker.short);
  const time = confirmedTime(card);
  if (!bound) {
    if (!time) return blocked('event-time', 'Confirm the event time on the Card before it can be published.');
    if (mode === 'create') {
      if (!speakers.length) return blocked('speakers', 'Choose one to three website speakers for the public listing.');
      if (!CARD_UUID.test(card.id)) return blocked('card-id', 'Only Cards with a UUID id can create a website listing.');
    }
  }
  const projection: PublicProjection = {
    title, type: format,
    ...(description ? { description } : {}),
    ...(speakers.length ? { speakers } : {}),
    ...(time ? { start_datetime: time.start, end_datetime: time.end, timezone: time.zone } : {}),
  };
  return { ok: true, format, mode, ...(mode === 'adopt' ? { adoptPublicId: adoptPublicId!, eventPageUrl: eventPageUrl! } : {}), projection };
}

export function projectionFingerprint(projection: PublicProjection): string {
  const ordered = Object.fromEntries(Object.entries(projection).sort(([a], [b]) => a.localeCompare(b)));
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The public fields that changed since the last synced projection; unset fields are never sent. */
export function changedFields(previous: PublicProjection | undefined, next: PublicProjection): ProjectionField[] {
  return PROJECTION_FIELDS.filter((key) => next[key] !== undefined && !same(previous?.[key], next[key]));
}

export function remoteSpeakers(event: SiteEvent): string[] {
  return (Array.isArray(event.speakers) ? event.speakers : [])
    .map((entry) => (typeof entry === 'string' ? entry : String(entry?.short ?? '')))
    .filter(Boolean);
}

const sameInstant = (a: unknown, b: unknown) => {
  const left = typeof a === 'string' ? Date.parse(a) : NaN;
  const right = typeof b === 'string' ? Date.parse(b) : NaN;
  return Number.isFinite(left) && left === right;
};

/**
 * Whether the website already shows the desired value of one field. Times
 * compare as instants (`14:15+01:00` equals `13:15Z`); the timezone compares
 * separately. Speakers compare in order unless `anyOrder`.
 */
export function remoteEquals(field: ProjectionField, desired: PublicProjection, event: SiteEvent, anyOrder = false): boolean {
  const value = desired[field];
  switch (field) {
    case 'start_datetime': case 'end_datetime': return sameInstant(value, event[field]);
    case 'speakers': {
      const remote = remoteSpeakers(event);
      const wanted = (value as string[] | undefined) || [];
      return anyOrder ? same([...remote].sort(), [...wanted].sort()) : same(remote, wanted);
    }
    default: return typeof event[field] === 'string' && event[field] === value;
  }
}

export interface PreflightField { field: string; equal: boolean; card?: unknown; site?: unknown; note?: string }
export interface Preflight {
  ok: boolean;
  /** The Card has no Public description yet; binding seeds it from the website's exact text. */
  seedDescription: boolean;
  fields: PreflightField[];
}

const preview = (value: unknown) => (typeof value === 'string' && value.length > 120 ? `${value.slice(0, 117)}… (${value.length} characters)` : value);

/**
 * Read-only equality check of an existing website event against the Card,
 * before an adoption binds them. Nothing is written anywhere. Website speakers
 * stay website-owned unless the Card selects speakers explicitly.
 */
export function adoptionPreflight(eligibility: Extract<Eligibility, { ok: true }>, event: SiteEvent): Preflight {
  const { projection } = eligibility;
  const fields: PreflightField[] = [];
  const add = (field: string, equal: boolean, card: unknown, site: unknown, note?: string) => fields.push({ field, equal, card: preview(card), site: preview(site), ...(note ? { note } : {}) });
  add('status', event.status === 'upcoming', 'upcoming', event.status);
  add('public_url', event.public_url === eligibility.eventPageUrl && event.public_id === eligibility.adoptPublicId, eligibility.eventPageUrl, event.public_url);
  add('title', remoteEquals('title', projection, event), projection.title, event.title);
  add('type', remoteEquals('type', projection, event), projection.type, event.type);
  add('start_datetime', remoteEquals('start_datetime', projection, event), projection.start_datetime, event.start_datetime);
  add('end_datetime', remoteEquals('end_datetime', projection, event), projection.end_datetime, event.end_datetime);
  add('timezone', remoteEquals('timezone', projection, event), projection.timezone, event.timezone);
  if (projection.speakers) add('speakers', remoteEquals('speakers', projection, event, true), projection.speakers, remoteSpeakers(event));
  else add('speakers', true, undefined, remoteSpeakers(event), 'No website speakers are selected on the Card; the website keeps its own.');
  const siteDescription = typeof event.description === 'string' ? event.description : '';
  const seedDescription = projection.description === undefined;
  if (seedDescription) {
    const usable = Boolean(siteDescription.trim()) && siteDescription.length <= PUBLIC_DESCRIPTION_LIMIT;
    add('description', usable, undefined, siteDescription, usable ? 'The Card has no Public description; binding copies the website text exactly.' : 'The website description is empty or too long to copy.');
  } else {
    add('description', siteDescription === projection.description, projection.description, siteDescription, siteDescription === projection.description ? undefined : 'Must match the website text exactly, including whitespace.');
  }
  return { ok: fields.every((entry) => entry.equal), seedDescription, fields };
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
