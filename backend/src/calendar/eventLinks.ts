/**
 * The public registration link of an event Card.
 *
 * New DataTalks.Club events are published only on the DTC site
 * (`dtc events create`), and people register on the site's own Event page.
 * Use the `public_url` the command returns, on datatalks.club. Links saved
 * on prod.datatalks.club before the DNS cutover are still accepted and read
 * back as their datatalks.club URL.
 *
 * Cards published before the switch keep their Luma link: it stays valid on
 * Luma until the event happens, so those legacy Cards still resolve to it when
 * they have no Event page. No Card that lacks a Luma link can gain one, whether
 * the link arrives through a Card write or through a done Task whose required
 * link is mirrored onto the Card.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { normalizeExternalUrl } from '../artifactLinks';
import { liveBackReferences } from '../db/taskCardLinks';
import type { Card, CardLink } from '../types';
import { lumaUrlFromText } from './lumaEvents';

const DTC_SITE_ORIGIN = 'https://datatalks.club';
/** The pre-cutover host; its Event page links map to the same path on datatalks.club. */
const LEGACY_DTC_SITE_ORIGIN = 'https://prod.datatalks.club';
const DTC_EVENT_PAGE_ORIGINS = new Set([DTC_SITE_ORIGIN, LEGACY_DTC_SITE_ORIGIN]);
export const DTC_EVENT_PAGE_FORMAT = `${DTC_SITE_ORIGIN}/events/<public_id>/<slug>`;
/** The Card link slot that holds the Event page. */
export const EVENT_PAGE_LINK_NAME = 'Event page';

const EVENT_PAGE_PATH = /^\/events\/([1-9]\d*)\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/;

export type EventLinkSource = 'event-page' | 'luma';

export interface CardEventLink {
  url: string;
  /** `event-page`: the DTC site registration page; `luma`: a legacy, already published Luma event. */
  source: EventLinkSource;
}

/**
 * The native Event page URL in `raw`, always on datatalks.club.
 * The site redirects a trailing slash to the slash-less URL.
 */
export function dtcEventPageUrlFromText(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const normalized = normalizeExternalUrl(raw);
  if (!normalized) return null;
  let url: URL;
  try { url = new URL(normalized); } catch { return null; }
  if (!DTC_EVENT_PAGE_ORIGINS.has(url.origin) || url.username || url.password || url.search || url.hash) return null;
  const match = EVENT_PAGE_PATH.exec(url.pathname);
  return match ? `${DTC_SITE_ORIGIN}/events/${match[1]}/${match[2]}` : null;
}

/** Why `raw` is not a supported Event page URL, or null when it is one. */
export function eventPageUrlError(raw: unknown): string | null {
  if (dtcEventPageUrlFromText(raw)) return null;
  const hint = `Use the public_url from \`dtc events create\` / \`dtc events get\`: ${DTC_EVENT_PAGE_FORMAT}.`;
  if (lumaUrlFromText(raw)) return `An Event page is the DTC site's own registration page, not Luma. ${hint}`;
  return `Not a DTC site Event page. ${hint}`;
}

function isEventPageSlot(link: CardLink): boolean {
  return String(link.name || '').trim().toLowerCase() === EVENT_PAGE_LINK_NAME.toLowerCase();
}

function linksOf(card: Pick<Card, 'cardLinks' | 'references'>): CardLink[] {
  return [...(card.cardLinks || []), ...(card.references || [])];
}

/** Every distinct DTC site Event page URL saved on the Card (deduplicated by public_id). */
export function dtcEventPageUrlsForCard(card: Pick<Card, 'cardLinks' | 'references'>): string[] {
  const byId = new Map<string, string>();
  for (const link of linksOf(card)) {
    const url = dtcEventPageUrlFromText(link.url);
    if (!url) continue;
    const id = url.split('/')[4] || url;
    if (!byId.has(id)) byId.set(id, url);
  }
  return [...byId.values()];
}

/**
 * Every distinct DTC site Event page URL saved on the Card or on a live Task
 * that links to the Card (deduplicated by public_id).
 */
export async function dtcEventPageUrlsForEventCard(
  client: DynamoDBDocumentClient,
  card: Card,
): Promise<string[]> {
  const byId = new Map<string, string>();
  for (const url of dtcEventPageUrlsForCard(card)) {
    const id = url.split('/')[4] || url;
    if (!byId.has(id)) byId.set(id, url);
  }
  const backRefs = await liveBackReferences(client, card.id, card.linkedFrom).catch(() => []);
  for (const { task } of backRefs) {
    const url = dtcEventPageUrlFromText(task.link);
    if (!url) continue;
    const id = url.split('/')[4] || url;
    if (!byId.has(id)) byId.set(id, url);
  }
  return [...byId.values()];
}

/** The Card's saved Event page when unambiguous, else null. */
export function eventPageUrlForCard(card: Pick<Card, 'cardLinks' | 'references'>): string | null {
  const urls = dtcEventPageUrlsForCard(card);
  return urls.length === 1 ? urls[0] : null;
}

/** The first Luma link saved on the Card: a legacy, already published Luma event. */
export function legacyLumaUrlForCard(card: Pick<Card, 'cardLinks' | 'references'>): string | null {
  for (const link of linksOf(card)) {
    const url = lumaUrlFromText(link.url);
    if (url) return url;
  }
  return null;
}

/** The Event page, else the legacy Luma link already on the Card. */
export function eventLinkForCard(card: Pick<Card, 'cardLinks' | 'references'>): CardEventLink | null {
  const page = eventPageUrlForCard(card);
  if (page) return { url: page, source: 'event-page' };
  const luma = legacyLumaUrlForCard(card);
  return luma ? { url: luma, source: 'luma' } : null;
}

/** True when an event Task's link is a registration page (an Event page or a legacy Luma event). */
export function isEventRegistrationLink(raw: unknown): boolean {
  return Boolean(dtcEventPageUrlFromText(raw) || lumaUrlFromText(raw));
}

/**
 * A course can keep the registration link on its event Task while the linked
 * event Card carries the time and Google entries. The Card's own and the
 * Tasks' Event pages win over any legacy Luma link.
 */
export async function eventLinkForEventCard(client: DynamoDBDocumentClient, card: Card): Promise<CardEventLink | null> {
  const page = eventPageUrlForCard(card);
  if (page) return { url: page, source: 'event-page' };
  const tasks = (await liveBackReferences(client, card.id, card.linkedFrom)).map(({ task }) => task.link);
  for (const link of tasks) {
    const url = dtcEventPageUrlFromText(link);
    if (url) return { url, source: 'event-page' };
  }
  const own = legacyLumaUrlForCard(card);
  if (own) return { url: own, source: 'luma' };
  for (const link of tasks) {
    const url = lumaUrlFromText(link);
    if (url) return { url, source: 'luma' };
  }
  return null;
}

/**
 * Why a Card write's links are refused, or null. An Event page slot holds only
 * a supported DTC site Event page. A Luma link is kept only where the Card
 * already had one (a legacy, already published event); no Card gains a new one.
 */
export function cardEventLinksError(
  next: { cardLinks?: unknown; references?: unknown },
  existing?: Pick<Card, 'cardLinks' | 'references'>,
): string | null {
  const nextLinks = [next.cardLinks, next.references]
    .flatMap((links) => (Array.isArray(links) ? links : []))
    .filter((link): link is CardLink => Boolean(link) && typeof link === 'object' && !Array.isArray(link));
  for (const link of nextLinks) {
    if (!isEventPageSlot(link) || typeof link.url !== 'string' || !link.url.trim()) continue;
    const error = eventPageUrlError(link.url);
    if (error) return error;
  }
  const hadLuma = new Set((existing ? linksOf(existing) : []).map((link) => lumaUrlFromText(link.url)).filter(Boolean));
  for (const link of nextLinks) {
    const luma = lumaUrlFromText(link.url);
    if (luma && !hadLuma.has(luma)) {
      return `New events register on the DTC site, not Luma: set the "${EVENT_PAGE_LINK_NAME}" link to the event's ${DTC_EVENT_PAGE_FORMAT} page. Luma links stay only on Cards already published on Luma.`;
    }
  }
  return null;
}

/** A Task's required link would put an unsupported event link on its Card. */
export class EventLinkUnsupportedError extends Error {
  readonly statusCode = 400;
  readonly code = 'event_link_unsupported';
  constructor(message: string) {
    super(message);
    this.name = 'EventLinkUnsupportedError';
  }
}

/**
 * Why mirroring a done Task's required link onto its Card is refused, or null.
 * The same rules as a Card write apply; a link the Card already holds in that
 * slot is no change and always passes.
 */
export function taskCardLinkError(
  link: { name: string; url: string },
  card: Pick<Card, 'cardLinks' | 'references'>,
): string | null {
  const current = (card.cardLinks || []).find((entry) => entry.name === link.name);
  if (current && current.url === link.url) return null;
  return cardEventLinksError({ cardLinks: [link] }, card);
}
