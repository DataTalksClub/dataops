import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  dtcEventPageUrlFromText,
  dtcEventPageUrlsForCard,
  dtcEventPageUrlsForEventCard,
  eventLinkForCard,
} from '../calendar/eventLinks';
import { getCard, updateCardAdditive } from '../db/cards';
import { liveBackReferences } from '../db/taskCardLinks';
import { getTask, listTasksByCard } from '../db/tasks';
import { getTemplate } from '../db/templates';
import { getEventByPublicId, publicIdFromEventUrl, type SiteEvent } from '../sitePublish/siteClient';
import { parseRepeatInstanceRef } from '../templates/repeatedTasks';
import { isCourseLaunchType } from '../templates/typeFamily';
import type { Card, CardLink, CardQna, CardQnaQuestion } from '../types';
import { createQnaClient, type QnaClient } from './client';

/** Event formats that carry an audience Q&A room (sponsorship is only a flag). */
export const QNA_EVENT_TYPES = ['podcast', 'webinar', 'workshop', 'office-hours'] as const;

/**
 * Course `link_card` task refs that are carried out by a course-stream event
 * Card (the pre-course Q&A, the launch stream and office-hours streams).
 * Workshop slots keep their own rooms: promotional workshops stay standalone.
 */
export const COURSE_STREAM_TASK_REFS = ['pre-course-qa', 'launch-stream', 'office-hours'] as const;

/** Card link on a stream Card pointing at its parent cohort Card. */
export const PARENT_COHORT_LINK_NAME = 'Parent cohort Card';

/** Card links on a course Card holding the shared room. */
export const COURSE_QNA_LINK_NAME = 'Course Q&A';
export const COURSE_QNA_HOST_VIEW_LINK_NAME = 'Course Q&A host view';

const NATIVE_ORIGIN = 'https://datatalks.club';
const NATIVE_EVENT_QNA_PATH = /^\/events\/([1-9]\d*)\/([a-zA-Z0-9]+(?:[-_][a-zA-Z0-9]+)*)\/qna\/?$/;
const NATIVE_SERIES_QNA_PATH = /^\/events\/series\/qna\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;
export const LEGACY_EXTERNAL_QNA_URL = /^https:\/\/qna\.dtcdev\.click\/r\/([^/?#\s]+)\/?$/i;
export const LEGACY_EXTERNAL_PRESENT_URL = /^https:\/\/qna\.dtcdev\.click\/(?:admin\/)?rooms\/([^/?#\s]+)\/present\/?$/i;
export const AUDIENCE_QNA_SLOT_NAME = /^(?:audience\s+|course\s+|event\s+|series\s+)?q\s*&\s*a(?:\s+(?:room|link|url))?$/i;
export const HOST_VIEW_SLOT_NAME = /\b(?:course\s+)?q\s*&\s*a\s+host\s+view\b/i;

export type ParsedNativeQnaUrl =
  | {
      kind: 'event';
      publicId: number;
      slug: string;
      /** Exact trimmed URL string (shared-room and own-room URLs preserved verbatim). */
      url: string;
      /** Trailing-slash canonical key for conflict comparison only. */
      canonicalUrl: string;
    }
  | {
      kind: 'series';
      roomId: string;
      /** Exact trimmed URL string (series shared-room URL preserved verbatim). */
      url: string;
      /** Trailing-slash canonical key for conflict comparison only. */
      canonicalUrl: string;
    };

export class NativeQnaManagedError extends Error {
  readonly code = 'qna_native_managed';
  readonly statusCode = 409;
  constructor(message = 'Audience Q&A for datatalks.club events is managed natively on datatalks.club; external DataQnA create/close is disabled for native Cards') {
    super(message);
    this.name = 'NativeQnaManagedError';
  }
}

let client: QnaClient | null = null;
export function setQnaClientForTests(next: QnaClient | null): void {
  client = next;
}
function qna(): QnaClient {
  return client ?? (client = createQnaClient());
}

export function isQnaEventType(type: string | null | undefined): boolean {
  return (QNA_EVENT_TYPES as readonly string[]).includes(String(type || '').toLowerCase());
}

/** Cards that may hold a Q&A room: event formats plus the course cohort itself. */
export async function cardHasQnaCardType(db: DynamoDBDocumentClient, card: Card): Promise<boolean> {
  const template = await getTemplate(db, card.templateId);
  return isQnaEventType(template?.type) || isCourseLaunchType(template?.type);
}

/**
 * Parse a website native Q&A URL (either `/events/<public_id>/<slug>/qna/` or
 * `/events/series/qna/<uuid>/` on `https://datatalks.club`). Rejects any other
 * origin, scheme, credentials, port, query string, fragment or path, and
 * preserves the trimmed URL verbatim.
 */
export function parseNativeQnaUrl(raw: unknown): ParsedNativeQnaUrl | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith(`${NATIVE_ORIGIN}/`)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.origin !== NATIVE_ORIGIN
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    return null;
  }
  const seriesMatch = NATIVE_SERIES_QNA_PATH.exec(parsed.pathname);
  if (seriesMatch) {
    const roomId = seriesMatch[1].toLowerCase();
    return {
      kind: 'series',
      roomId,
      url: trimmed,
      canonicalUrl: `${NATIVE_ORIGIN}/events/series/qna/${roomId}/`,
    };
  }
  const eventMatch = NATIVE_EVENT_QNA_PATH.exec(parsed.pathname);
  if (eventMatch) {
    const publicId = Number(eventMatch[1]);
    const slug = eventMatch[2];
    return {
      kind: 'event',
      publicId,
      slug,
      url: trimmed,
      canonicalUrl: `${NATIVE_ORIGIN}/events/${publicId}/${slug}/qna/`,
    };
  }
  return null;
}

export function isNativeQnaUrl(raw: unknown): boolean {
  return parseNativeQnaUrl(raw) !== null;
}

export function isLegacyExternalQnaUrl(raw: unknown): boolean {
  return typeof raw === 'string' && LEGACY_EXTERNAL_QNA_URL.test(raw.trim());
}

export function isLegacyExternalPresentUrl(raw: unknown): boolean {
  return typeof raw === 'string' && LEGACY_EXTERNAL_PRESENT_URL.test(raw.trim());
}

function allCardLinks(card: Pick<Card, 'cardLinks' | 'references'>): CardLink[] {
  return [...(card.cardLinks || []), ...(card.references || [])];
}

export interface CardNativeQnaInspection {
  nativeLinks: Array<ParsedNativeQnaUrl & { linkName: string }>;
  invalidQnaLinks: Array<{ name: string; url: string }>;
  hostViewUrl: string;
}

/**
 * Inspect a Card's links for native `datatalks.club` Q&A links and malformed
 * audience Q&A slots. Retired `qna.dtcdev.click` links are ignored here (never
 * treated as native candidates) so pre-migration links on native Cards do not
 * leak into reminders or announcements.
 */
export function inspectCardNativeQnaLinks(card: Pick<Card, 'cardLinks' | 'references'>): CardNativeQnaInspection {
  const nativeLinks: Array<ParsedNativeQnaUrl & { linkName: string }> = [];
  const invalidQnaLinks: Array<{ name: string; url: string }> = [];
  let hostViewUrl = '';

  for (const link of allCardLinks(card)) {
    const name = String(link.name || '').trim();
    const url = String(link.url || '').trim();
    if (!url) continue;
    if (HOST_VIEW_SLOT_NAME.test(name)) {
      if (!hostViewUrl && url.startsWith(`${NATIVE_ORIGIN}/`)) {
        hostViewUrl = url;
      }
      continue;
    }
    const parsed = parseNativeQnaUrl(url);
    if (parsed) {
      nativeLinks.push({ ...parsed, linkName: name || 'Q&A' });
      continue;
    }
    if (AUDIENCE_QNA_SLOT_NAME.test(name) && !isLegacyExternalQnaUrl(url)) {
      invalidQnaLinks.push({ name: name || 'Q&A', url });
    }
  }
  return { nativeLinks, invalidQnaLinks, hostViewUrl };
}

function hasDirectNativeSignal(card: Pick<Card, 'cardLinks' | 'references'>): boolean {
  if (dtcEventPageUrlsForCard(card).length > 0) return true;
  for (const link of allCardLinks(card)) {
    const name = String(link.name || '').trim();
    const url = String(link.url || '').trim();
    if (!url) continue;
    if (parseNativeQnaUrl(url)) return true;
    if ((AUDIENCE_QNA_SLOT_NAME.test(name) || HOST_VIEW_SLOT_NAME.test(name)) && url.startsWith(`${NATIVE_ORIGIN}/`)) {
      return true;
    }
    if (AUDIENCE_QNA_SLOT_NAME.test(name) && !isLegacyExternalQnaUrl(url)) {
      return true;
    }
  }
  return false;
}

function legacyCourseQnaLinkUrls(card: Pick<Card, 'cardLinks'>): { url: string; presentUrl: string } | null {
  const url = (card.cardLinks || []).find((link) => String(link.name || '').trim() === COURSE_QNA_LINK_NAME)?.url?.trim();
  if (!url || !isLegacyExternalQnaUrl(url)) return null;
  const presentUrl = (card.cardLinks || []).find((link) => String(link.name || '').trim() === COURSE_QNA_HOST_VIEW_LINK_NAME)?.url?.trim() || '';
  return { url, presentUrl };
}

/** Adopt an already-existing legacy external (`qna.dtcdev.click`) Course Q&A room from the Card's links, without calling create. */
export function adoptableCourseQna(card: Card): CardQna | null {
  const links = legacyCourseQnaLinkUrls(card);
  if (!links) return null;
  const roomMatch = LEGACY_EXTERNAL_PRESENT_URL.exec(links.presentUrl);
  const slugMatch = LEGACY_EXTERNAL_QNA_URL.exec(links.url);
  if (!roomMatch || !slugMatch) return null;
  const roomId = roomMatch[1].trim();
  const slug = decodeURIComponent(slugMatch[1].trim());
  if (!roomId || !slug) return null;
  return { roomId, slug, url: links.url, presentUrl: links.presentUrl, createdAt: card.updatedAt || card.createdAt || new Date().toISOString() };
}

function hasPersistedLegacyRoom(card: Card): boolean {
  return Boolean((card.qna && isLegacyExternalQnaUrl(card.qna.url)) || adoptableCourseQna(card));
}

function cardIdFromParentCohortUrl(url: string): string | null {
  const trimmed = String(url || '').trim();
  if (!trimmed) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed, 'https://ops.dtcdev.click');
    for (const key of ['cardId', 'card_id', 'card']) {
      const value = parsed.searchParams.get(key)?.trim();
      if (value) return value;
    }
  } catch {
    // Fall through to the regex.
  }
  const match = /cardId=([0-9a-f-]{8,})/i.exec(trimmed);
  return match ? match[1] : null;
}

/**
 * The parent course Card when this Card is a course stream: either linked
 * from a course Card's `pre-course-qa`/`launch-stream`/`office-hours` Task (`linkedFrom`
 * confirmed against the live Task), or carrying an explicit `Parent cohort
 * Card` link to a course Card.
 */
export async function resolveParentCourseCard(db: DynamoDBDocumentClient, card: Card): Promise<Card | null> {
  for (const reference of card.linkedFrom || []) {
    const parentId = String((reference as { cardId?: unknown }).cardId || '').trim();
    const taskId = String((reference as { taskId?: unknown }).taskId || '').trim();
    if (!parentId || !taskId) continue;
    try {
      const [parent, task] = await Promise.all([getCard(db, parentId), getTask(db, taskId)]);
      if (!parent || !task) continue;
      if (task.linkedCardId !== card.id) continue;
      if (task.cardId !== parent.id) continue;
      const base = parseRepeatInstanceRef(task.templateTaskRef)?.refId ?? task.templateTaskRef;
      if (!(COURSE_STREAM_TASK_REFS as readonly string[]).includes(String(base || ''))) continue;
      const template = await getTemplate(db, parent.templateId);
      if (!isCourseLaunchType(template?.type)) continue;
      return parent;
    } catch {
      continue;
    }
  }
  const parentLink = (card.cardLinks || []).find((link) => String(link.name || '').trim() === PARENT_COHORT_LINK_NAME);
  const parentId = parentLink?.url ? cardIdFromParentCohortUrl(parentLink.url) : null;
  if (!parentId) return null;
  try {
    const parent = await getCard(db, parentId);
    if (!parent) return null;
    const template = await getTemplate(db, parent.templateId);
    if (!isCourseLaunchType(template?.type)) return null;
    return parent;
  } catch {
    return null;
  }
}

/**
 * Classify whether a Card uses native website Q&A (`native`) or is an existing
 * pre-cutover historical legacy DataQnA record (`legacy`).
 *
 * A Card is `native` whenever:
 * - it (or a linked course-slot Task, parent Course Card, or child course-slot
 *   Card) carries a `datatalks.club` Event page or native Q&A link, OR
 * - it has no pre-existing legacy `qna.dtcdev.click` room at all.
 *
 * Only pre-existing `qna.dtcdev.click` records with no `datatalks.club` Event
 * page or native Q&A links remain `legacy`.
 */
export async function classifyCardQnaMode(
  db: DynamoDBDocumentClient,
  card: Card,
): Promise<'native' | 'legacy'> {
  if (hasDirectNativeSignal(card)) return 'native';

  const backRefs = await liveBackReferences(db, card.id, card.linkedFrom).catch(() => []);
  for (const { task } of backRefs) {
    if (dtcEventPageUrlFromText(task.link) || parseNativeQnaUrl(task.link)) {
      return 'native';
    }
  }

  const parent = await resolveParentCourseCard(db, card).catch(() => null);
  if (parent && hasDirectNativeSignal(parent)) return 'native';

  const template = card.templateId ? await getTemplate(db, card.templateId).catch(() => null) : null;
  if (isCourseLaunchType(template?.type)) {
    const tasks = await listTasksByCard(db, card.id).catch(() => []);
    for (const task of tasks) {
      if (dtcEventPageUrlFromText(task.link) || parseNativeQnaUrl(task.link)) return 'native';
      if (task.linkedCardId) {
        const child = await getCard(db, task.linkedCardId).catch(() => null);
        if (child && hasDirectNativeSignal(child)) return 'native';
      }
    }
  }

  if (hasPersistedLegacyRoom(card) || (parent && hasPersistedLegacyRoom(parent))) {
    return 'legacy';
  }
  return 'native';
}

export async function isNativeQnaCard(db: DynamoDBDocumentClient, card: Card): Promise<boolean> {
  return (await classifyCardQnaMode(db, card)) === 'native';
}

export type NativeQnaResolution =
  | { ok: true; url: string; shared: boolean; presentUrl?: string }
  | { ok: false; reason: 'missing' | 'ambiguous' | 'invalid'; problem: string };

function uniqueNativeCandidates(
  candidates: Array<ParsedNativeQnaUrl & { linkName: string }>,
): Array<ParsedNativeQnaUrl & { linkName: string }> {
  const byCanonical = new Map<string, ParsedNativeQnaUrl & { linkName: string }>();
  for (const candidate of candidates) {
    if (!byCanonical.has(candidate.canonicalUrl)) {
      byCanonical.set(candidate.canonicalUrl, candidate);
    }
  }
  return [...byCanonical.values()];
}

/**
 * Resolve and validate the website native Q&A URL for a Card.
 *
 * Fails closed whenever:
 * - the Card links multiple distinct DTC site Event pages,
 * - any audience Q&A link slot on the Card or parent Course Card holds a
 *   non-native, non-legacy malformed URL,
 * - multiple distinct native Q&A URLs exist across the Card and parent Course
 *   Card,
 * - `requireSiteEvent` is set and `siteEvent` is missing,
 * - `siteEvent` is provided and its `qna_url` is missing/empty, malformed,
 *   inconsistent with `qna_shared` / `public_id`, or disagrees with an
 *   explicit native Q&A link on the Card / parent Course Card.
 *
 * Preserves `siteEvent.qna_url` (including shared series and shared cohort-host
 * event URLs) verbatim.
 */
export async function resolveNativeEventQna(
  db: DynamoDBDocumentClient,
  card: Card,
  options: {
    siteEvent?: SiteEvent | null;
    siteProblem?: string;
    requireSiteEvent?: boolean;
  } = {},
): Promise<NativeQnaResolution> {
  const eventPages = await dtcEventPageUrlsForEventCard(db, card);
  if (eventPages.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous',
      problem: `the Card links multiple DTC site Event pages (${eventPages.join(', ')}); keep only one Event page`,
    };
  }

  const own = inspectCardNativeQnaLinks(card);
  if (own.invalidQnaLinks.length > 0) {
    const bad = own.invalidQnaLinks[0];
    return {
      ok: false,
      reason: 'invalid',
      problem: `the Card "${bad.name}" link (${bad.url}) is not a valid datatalks.club Q&A URL`,
    };
  }

  const parent = await resolveParentCourseCard(db, card).catch(() => null);
  const parentInspection = parent ? inspectCardNativeQnaLinks(parent) : null;
  if (parentInspection && parentInspection.invalidQnaLinks.length > 0) {
    const bad = parentInspection.invalidQnaLinks[0];
    return {
      ok: false,
      reason: 'invalid',
      problem: `the parent course Card "${bad.name}" link (${bad.url}) is not a valid datatalks.club Q&A URL`,
    };
  }

  const explicit = uniqueNativeCandidates([
    ...own.nativeLinks,
    ...(parentInspection ? parentInspection.nativeLinks : []),
  ]);
  if (explicit.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous',
      problem: `the Card has conflicting native Q&A links (${explicit.map((item) => item.url).join(', ')}); keep one matching Q&A URL`,
    };
  }
  const presentUrl = own.hostViewUrl || parentInspection?.hostViewUrl || undefined;

  if (options.requireSiteEvent && !options.siteEvent) {
    return {
      ok: false,
      reason: 'missing',
      problem: options.siteProblem || 'the Card has no DTC site "Event page" link to read its native Q&A URL',
    };
  }

  if (options.siteEvent) {
    const siteEvent = options.siteEvent;
    const rawQnaUrl = typeof siteEvent.qna_url === 'string' ? siteEvent.qna_url.trim() : '';
    if (!rawQnaUrl) {
      return {
        ok: false,
        reason: 'missing',
        problem: `DTC event ${siteEvent.public_id} has no public Q&A URL on datatalks.club (qna_url is empty); open its Q&A room in Studio`,
      };
    }
    const parsedSite = parseNativeQnaUrl(rawQnaUrl);
    if (!parsedSite) {
      return {
        ok: false,
        reason: 'invalid',
        problem: `DTC event ${siteEvent.public_id} returned an invalid native qna_url (${rawQnaUrl})`,
      };
    }
    if (parsedSite.kind === 'event' && parsedSite.publicId !== siteEvent.public_id && siteEvent.qna_shared !== true) {
      return {
        ok: false,
        reason: 'ambiguous',
        problem: `DTC event ${siteEvent.public_id} returned a qna_url for event ${parsedSite.publicId} without qna_shared=true`,
      };
    }
    if (parsedSite.kind === 'series' && siteEvent.qna_shared === false) {
      return {
        ok: false,
        reason: 'ambiguous',
        problem: `DTC event ${siteEvent.public_id} returned a series qna_url while marking qna_shared=false`,
      };
    }
    if (explicit.length === 1 && explicit[0].canonicalUrl !== parsedSite.canonicalUrl) {
      return {
        ok: false,
        reason: 'ambiguous',
        problem: `the Card native Q&A link (${explicit[0].url}) disagrees with DTC event ${siteEvent.public_id} qna_url (${rawQnaUrl})`,
      };
    }
    return {
      ok: true,
      url: rawQnaUrl,
      shared: siteEvent.qna_shared === true || parsedSite.kind === 'series',
      ...(presentUrl ? { presentUrl } : {}),
    };
  }

  if (explicit.length === 1) {
    return {
      ok: true,
      url: explicit[0].url,
      shared: Boolean(parent) || explicit[0].kind === 'series',
      ...(presentUrl ? { presentUrl } : {}),
    };
  }

  return {
    ok: false,
    reason: 'missing',
    problem: options.siteProblem || 'the Card has no native datatalks.club Q&A URL; publish the event on datatalks.club and open its Q&A room in Studio',
  };
}

/**
 * Validate that a Native Card's local Event page and native Q&A links are
 * unambiguous and present before completing the post-event close-Q&A Task.
 * Never calls external DataQnA.
 */
export async function validateNativeCardQnaCloseout(
  db: DynamoDBDocumentClient,
  card: Card,
): Promise<string | null> {
  const eventPages = await dtcEventPageUrlsForEventCard(db, card);
  if (eventPages.length > 1) {
    return `the Card links multiple DTC site Event pages (${eventPages.join(', ')}); keep only one Event page`;
  }

  const own = inspectCardNativeQnaLinks(card);
  if (own.invalidQnaLinks.length > 0) {
    const bad = own.invalidQnaLinks[0];
    return `the Card "${bad.name}" link (${bad.url}) is not a valid datatalks.club Q&A URL`;
  }

  const parent = await resolveParentCourseCard(db, card).catch(() => null);
  const parentInspection = parent ? inspectCardNativeQnaLinks(parent) : null;
  if (parentInspection && parentInspection.invalidQnaLinks.length > 0) {
    const bad = parentInspection.invalidQnaLinks[0];
    return `the parent course Card "${bad.name}" link (${bad.url}) is not a valid datatalks.club Q&A URL`;
  }

  const explicit = uniqueNativeCandidates([
    ...own.nativeLinks,
    ...(parentInspection ? parentInspection.nativeLinks : []),
  ]);
  if (explicit.length > 1) {
    return `the Card has conflicting native Q&A links (${explicit.map((item) => item.url).join(', ')}); keep one matching Q&A URL`;
  }

  let hasLinkedTaskEventPage = false;
  if (eventPages.length === 0 && explicit.length === 0) {
    const backRefs = await liveBackReferences(db, card.id, card.linkedFrom).catch(() => []);
    hasLinkedTaskEventPage = backRefs.some(({ task }) => Boolean(dtcEventPageUrlFromText(task.link) || parseNativeQnaUrl(task.link)));
  }

  if (eventPages.length === 0 && explicit.length === 0 && !hasLinkedTaskEventPage) {
    return 'this Card has no DTC site "Event page" or native datatalks.club Q&A URL; link the Event page or skip the Task if no Q&A ran';
  }

  return null;
}

function nativeLinkAsCardQna(card: Card, url: string, presentUrl = ''): CardQna {
  return {
    roomId: 'native',
    slug: '',
    url,
    presentUrl,
    createdAt: card.updatedAt || card.createdAt || new Date().toISOString(),
  };
}

/**
 * The shared course Q&A room for Card detail display:
 * - On a Native course stream: the parent Course Card's unambiguous native
 *   `Course Q&A` link (fails closed to `null` if missing or ambiguous; never
 *   exposes a retired `qna.dtcdev.click` room).
 * - On a Historical Legacy course stream: the parent Course Card's legacy
 *   `qna.dtcdev.click` room (`parent.qna ?? adoptableCourseQna(parent)`).
 * Read-only: never creates rooms and never writes onto either Card.
 */
export async function resolveSharedCourseQna(
  db: DynamoDBDocumentClient,
  card: Card,
): Promise<{ room: CardQna; courseCardId: string } | null> {
  const parent = await resolveParentCourseCard(db, card).catch(() => null);
  if (!parent) return null;
  const mode = await classifyCardQnaMode(db, card);
  if (mode === 'legacy') {
    const room = (parent.qna && isLegacyExternalQnaUrl(parent.qna.url) ? parent.qna : null) ?? adoptableCourseQna(parent);
    if (!room) return null;
    return { room, courseCardId: parent.id };
  }
  if ((await dtcEventPageUrlsForEventCard(db, card)).length > 1) return null;
  const own = inspectCardNativeQnaLinks(card);
  const parentInspection = inspectCardNativeQnaLinks(parent);
  if (own.invalidQnaLinks.length > 0 || parentInspection.invalidQnaLinks.length > 0) return null;
  const parentNative = uniqueNativeCandidates(parentInspection.nativeLinks);
  if (parentNative.length !== 1) return null;
  const ownNative = uniqueNativeCandidates(own.nativeLinks);
  if (ownNative.length > 1 || (ownNative.length === 1 && ownNative[0].canonicalUrl !== parentNative[0].canonicalUrl)) {
    return null;
  }
  return {
    room: nativeLinkAsCardQna(parent, parentNative[0].url, own.hostViewUrl || parentInspection.hostViewUrl),
    courseCardId: parent.id,
  };
}

/**
 * Read-only Q&A view projection for `GET /api/cards/:id` and podcast document
 * `hostContext`:
 * - Historical legacy Cards keep their `card.qna` and legacy `sharedQna`.
 * - Native Cards suppress any stale unsaved `qna.dtcdev.click` `card.qna`,
 *   preserve already-saved `questionsSavedAt` historical snapshots if any, and
 *   surface unambiguous native `Q&A` / shared `Course Q&A` links saved on the
 *   Card.
 */
export async function resolveCardQnaProjection(
  db: DynamoDBDocumentClient,
  card: Card,
): Promise<{
  mode: 'native' | 'legacy';
  qna: CardQna | undefined;
  shared: { room: CardQna; courseCardId: string } | null;
}> {
  const mode = await classifyCardQnaMode(db, card);
  if (mode === 'legacy') {
    const shared = await resolveSharedCourseQna(db, card).catch(() => null);
    return { mode, qna: card.qna, shared };
  }

  const shared = await resolveSharedCourseQna(db, card).catch(() => null);
  if (card.qna?.questionsSavedAt) {
    return { mode, qna: card.qna, shared };
  }

  if ((await dtcEventPageUrlsForEventCard(db, card)).length > 1) {
    return { mode, qna: undefined, shared: null };
  }
  const own = inspectCardNativeQnaLinks(card);
  if (own.invalidQnaLinks.length > 0) {
    return { mode, qna: undefined, shared: null };
  }
  const ownNative = uniqueNativeCandidates(own.nativeLinks);
  if (ownNative.length > 1) {
    return { mode, qna: undefined, shared: null };
  }
  if (shared && ownNative.length === 1 && ownNative[0].canonicalUrl !== parseNativeQnaUrl(shared.room.url)?.canonicalUrl) {
    return { mode, qna: undefined, shared: null };
  }
  const qnaView = !shared && ownNative.length === 1
    ? nativeLinkAsCardQna(card, ownNative[0].url, own.hostViewUrl)
    : undefined;
  return { mode, qna: qnaView, shared };
}

async function ensureLegacyCourseQna(db: DynamoDBDocumentClient, courseCard: Card): Promise<Card> {
  if (courseCard.qna) return courseCard;
  const adopted = adoptableCourseQna(courseCard);
  if (!adopted) {
    throw new NativeQnaManagedError();
  }
  return updateCardAdditive(db, courseCard, (current) => ({ qna: current.qna ?? adopted }));
}

/**
 * Return or adopt an already-existing legacy DataQnA room on a historical
 * legacy Card. Native Cards are refused with `NativeQnaManagedError`, and new
 * external `qna.dtcdev.click` rooms are never created.
 */
export async function ensureCardQna(db: DynamoDBDocumentClient, card: Card): Promise<Card> {
  if (await isNativeQnaCard(db, card)) {
    throw new NativeQnaManagedError();
  }
  const template = await getTemplate(db, card.templateId);
  if (isCourseLaunchType(template?.type)) return ensureLegacyCourseQna(db, card);
  if (isQnaEventType(template?.type)) {
    const parent = await resolveParentCourseCard(db, card).catch(() => null);
    if (parent) {
      const ensured = await ensureLegacyCourseQna(db, parent);
      const room = ensured.qna;
      if (!room) return card;
      return { ...card, qna: room };
    }
  }
  if (card.qna) return card;
  throw new NativeQnaManagedError();
}

/**
 * Close an existing historical legacy `qna.dtcdev.click` room and save its
 * audience questions onto the Card. Native Cards never invoke external create
 * or close (`NativeQnaManagedError` when called directly via the legacy close
 * route).
 */
export async function closeCardQna(db: DynamoDBDocumentClient, card: Card): Promise<Card> {
  if (await isNativeQnaCard(db, card)) {
    throw new NativeQnaManagedError(
      'Audience Q&A for datatalks.club events is closed in datatalks.club Studio; external DataQnA close is disabled for native Cards',
    );
  }
  const template = await getTemplate(db, card.templateId);
  if (!isCourseLaunchType(template?.type)) {
    const parent = await resolveParentCourseCard(db, card).catch(() => null);
    if (parent) {
      // A child close never closes the shared course room. Preserve the
      // child's own legacy room history when it has one.
      if (card.qna && !card.qna.questionsSavedAt) {
        const legacy = card.qna;
        await qna().closeRoom(legacy.roomId);
        const questions = await qna().listQuestions(legacy.roomId);
        const now = new Date().toISOString();
        return updateCardAdditive(db, card, (fresh) => ({
          qna: { ...(fresh.qna ?? legacy), closedAt: now, questionsSavedAt: now, questions },
        }));
      }
      return card;
    }
  }
  const base = card.qna ? card : await ensureLegacyCourseQna(db, card);
  const current = base.qna!;
  if (current.questionsSavedAt) return base;
  await qna().closeRoom(current.roomId);
  const questions = await qna().listQuestions(current.roomId);
  const now = new Date().toISOString();
  return updateCardAdditive(db, base, (fresh) => ({
    qna: { ...(fresh.qna ?? current), closedAt: now, questionsSavedAt: now, questions },
  }));
}

export interface CardQnaQuestions {
  roomUrl: string;
  presentUrl: string;
  state: 'open' | 'closed';
  /** `live` while an existing historical legacy room is open, `saved` once the Card holds the permanent copy. */
  source: 'live' | 'saved';
  savedAt: string | null;
  questions: CardQnaQuestion[];
}

/**
 * Read audience questions for a Card:
 * - Native Cards never query external `qna.dtcdev.click` (only already-saved
 *   historical snapshots in DynamoDB, if any, are returned).
 * - Historical legacy Cards serve saved questions once closed, or live
 *   questions from their existing `qna.dtcdev.click` room while still open.
 */
export async function readCardQnaQuestions(db: DynamoDBDocumentClient, card: Card): Promise<CardQnaQuestions | null> {
  const mode = await classifyCardQnaMode(db, card);
  if (mode === 'native') {
    if (card.qna?.questionsSavedAt) {
      return {
        roomUrl: card.qna.url,
        presentUrl: card.qna.presentUrl,
        state: 'closed',
        source: 'saved',
        savedAt: card.qna.questionsSavedAt,
        questions: card.qna.questions ?? [],
      };
    }
    return null;
  }

  const parent = await resolveParentCourseCard(db, card).catch(() => null);
  const effective = parent ?? card;
  const room = effective.qna;
  if (room) {
    if (room.questionsSavedAt) {
      return { roomUrl: room.url, presentUrl: room.presentUrl, state: 'closed', source: 'saved', savedAt: room.questionsSavedAt, questions: room.questions ?? [] };
    }
    const questions = await qna().listQuestions(room.roomId);
    return { roomUrl: room.url, presentUrl: room.presentUrl, state: 'open', source: 'live', savedAt: null, questions };
  }
  const adopted = adoptableCourseQna(effective);
  if (adopted) {
    const questions = await qna().listQuestions(adopted.roomId);
    return { roomUrl: adopted.url, presentUrl: adopted.presentUrl, state: 'open', source: 'live', savedAt: null, questions };
  }
  if (parent && card.qna) {
    if (card.qna.questionsSavedAt) {
      return { roomUrl: card.qna.url, presentUrl: card.qna.presentUrl, state: 'closed', source: 'saved', savedAt: card.qna.questionsSavedAt, questions: card.qna.questions ?? [] };
    }
    const questions = await qna().listQuestions(card.qna.roomId);
    return { roomUrl: card.qna.url, presentUrl: card.qna.presentUrl, state: 'open', source: 'live', savedAt: null, questions };
  }
  return null;
}

export interface CardQnaAnnouncement {
  qnaUrl: string;
  registrationUrl: string | null;
  text: string;
}

function formatAnnouncement(card: Card, qnaUrl: string, registrationUrl: string | null): CardQnaAnnouncement {
  const datePart = card.anchorDate ? ` on ${String(card.anchorDate).slice(0, 10)}` : '';
  const lines = [`Join us for ${card.title || 'our upcoming event'}${datePart}!`];
  if (registrationUrl) lines.push('', `Register here: ${registrationUrl}`);
  lines.push(registrationUrl ? `Ask questions live: ${qnaUrl}` : `\nAsk questions live: ${qnaUrl}`);
  return { qnaUrl, registrationUrl, text: lines.join('\n') };
}

/**
 * Build the announcement snippet:
 * - Native Cards resolve the website native `qna_url` (reading `siteEvent` when
 *   an `Event page` is linked, verifying against any explicit native `Q&A` /
 *   parent `Course Q&A` links, failing closed to `null` if missing or
 *   ambiguous, and preserving shared-room URLs verbatim).
 * - Historical legacy Cards keep their existing legacy room URL and Luma link.
 */
export async function buildCardAnnouncement(
  db: DynamoDBDocumentClient,
  card: Card,
  deps: { siteEvent?: (publicId: number) => Promise<SiteEvent | null> } = {},
): Promise<CardQnaAnnouncement | null> {
  const mode = await classifyCardQnaMode(db, card);
  if (mode === 'legacy') {
    const parent = await resolveParentCourseCard(db, card).catch(() => null);
    const effective = parent ?? card;
    const qnaUrl = effective.qna?.url?.trim()
      || adoptableCourseQna(effective)?.url?.trim()
      || (parent ? card.qna?.url?.trim() : undefined);
    if (!qnaUrl) return null;
    const registrationUrl = eventLinkForCard(card)?.url || null;
    return formatAnnouncement(card, qnaUrl, registrationUrl);
  }

  const eventPages = await dtcEventPageUrlsForEventCard(db, card);
  if (eventPages.length > 1) return null;

  let siteEvent: SiteEvent | null = null;
  if (eventPages.length === 1) {
    const publicId = publicIdFromEventUrl(eventPages[0]);
    if (!publicId) return null;
    try {
      siteEvent = await (deps.siteEvent || getEventByPublicId)(publicId);
    } catch {
      return null;
    }
    if (!siteEvent) return null;
  }

  const resolved = await resolveNativeEventQna(db, card, {
    siteEvent,
    requireSiteEvent: eventPages.length === 1,
  });
  if (!resolved.ok) return null;
  const registrationUrl = siteEvent?.public_url || (eventPages.length === 1 ? eventPages[0] : null);
  return formatAnnouncement(card, resolved.url, registrationUrl);
}

export interface QnaBackfillResult { created: string[]; skipped: number; failed: Array<{ cardId: string; error: string }> }

/**
 * External DataQnA room backfill is retired: native `datatalks.club` events and
 * series provision their own Q&A natively on the website, so DataOps never
 * creates external rooms here.
 */
export async function backfillCardQna(_db: DynamoDBDocumentClient, cards: Card[]): Promise<QnaBackfillResult> {
  return { created: [], skipped: cards.length, failed: [] };
}
