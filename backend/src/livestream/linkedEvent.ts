/**
 * The website event a sponsored Card streams, found through the Event page
 * saved on the Card.
 *
 * A sponsored event's listing is published with its sponsor on the website
 * and never from the Card (`sitePublish/projection.ts`), so the Card has no
 * bound listing (`publicSite`) and the ordinary sync has no event to send the
 * opt-in to. This module finds the website event behind the Card's Event page
 * and proves it is the same event before anything is sent there. The livestream
 * opt-in is the only thing that ever reaches that event: no listing field, no
 * `publicSite` marker, no site-publish row.
 *
 * Every check refuses rather than guesses. A Card that has not linked its
 * Event page yet only waits; anything ambiguous or differing is blocked.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { eventFormatOfType, type EventCardFormat } from '../cards/eventFormats';
import { dtcEventPageUrlsForCard, legacyLumaUrlForCard } from '../calendar/eventLinks';
import { getTemplate } from '../db/templates';
import { adoptionPreflight, type Eligibility } from '../sitePublish/projection';
import { getEventByPublicId, publicIdFromEventUrl, SiteError, type SiteEvent } from '../sitePublish/siteClient';
import type { Card } from '../types';
import { getWebsiteLivestream, type WebsiteLivestream } from './client';
import { zoomMeetingIdFromUrl } from './model';

export type LinkedEvent =
  | { ok: true; siteEventId: string; eventPageUrl: string; publicId: number }
  | { ok: false; code: string; message: string };

/** What the Card asks of its linked website event, known before the website is read. */
export type LinkedPlan =
  | { kind: 'source'; source: StreamSource; /** Changes whenever an input of the website check changes. */ identityKey: string }
  | { kind: 'refused'; code: string; message: string }
  /** No Event page on the Card yet: nothing to ask, nothing wrong. */
  | { kind: 'waiting'; message: string };

/** Whether the Card's opt-in goes to the website event behind its linked Event page. */
export function usesLinkedEvent(card: Pick<Card, 'sponsored' | 'publicSite'>): boolean {
  return card.sponsored === true && !card.publicSite?.siteEventId;
}

type EventPage =
  | { linked: true; url: string }
  | { linked: false; waiting: boolean; code: string; message: string };

const LINK_HINT = 'Link the event\'s datatalks.club Event page on the Card: dataops cards link <card-id> "Event page" https://datatalks.club/events/<public_id>/<slug>';

/** The Card's saved Event page when exactly one can be told apart. */
export function linkedEventPage(card: Pick<Card, 'cardLinks' | 'references'>): EventPage {
  const pages = dtcEventPageUrlsForCard(card);
  if (pages.length === 1) return { linked: true, url: pages[0] };
  if (pages.length > 1) {
    return { linked: false, waiting: false, code: 'ambiguous-event-page', message: `The Card links ${pages.length} datatalks.club Event pages, so its event cannot be told apart; keep only the one this event streams (${pages.join(', ')}).` };
  }
  if (legacyLumaUrlForCard(card)) {
    return { linked: false, waiting: false, code: 'non-dtc-event-page', message: `This Card registers on Luma. A DataTalks.Club stream needs the event's datatalks.club Event page. ${LINK_HINT}` };
  }
  return { linked: false, waiting: true, code: 'event-page-missing', message: `Sent once the Card links its datatalks.club Event page. ${LINK_HINT}` };
}

/** What makes the website event the same event as the Card. The listing text and the speakers stay the sponsor's. */
const IDENTITY_FIELDS = new Set(['status', 'public_url', 'title', 'type', 'start_datetime', 'end_datetime', 'timezone']);

type StreamCard = Pick<Card, 'cardLinks' | 'references' | 'title' | 'eventTime' | 'livestream'>;

/** What the Card itself must have before its linked website event is read: its Event page and the dedicated meeting it streams. */
export type StreamSource = { format: EventCardFormat; eventPageUrl: string; publicId: number; meeting: string };

/**
 * What the Card brings to its stream, or why it cannot stream. Checked
 * without the website: a confirmed time on the event's own dedicated Zoom
 * meeting, reached through exactly one saved Event page.
 */
export function cardStream(card: StreamCard, format: EventCardFormat): StreamSource | Extract<LinkedEvent, { ok: false }> {
  const page = linkedEventPage(card);
  if (!page.linked) return { ok: false, code: page.code, message: page.message };
  const time = card.eventTime;
  if (!time?.startIso || !time.endIso || time.status === 'proposed' || time.status === 'released') {
    return { ok: false, code: 'event-time', message: 'Confirm the event time on the Card before it can stream.' };
  }
  const meeting = zoomMeetingIdFromUrl(time.zoomUrl);
  if (!meeting) return { ok: false, code: 'zoom-not-dedicated', message: 'The event has no Zoom meeting of its own. Set its time with a dedicated Zoom meeting (dataops cards time).' };
  // A sponsored stream runs the event's own meeting; an override could be one DataOps does not manage.
  if (card.livestream?.zoomMeetingId && card.livestream.zoomMeetingId !== meeting) {
    return { ok: false, code: 'zoom-override', message: 'A sponsored event streams the Zoom meeting of its own event. Clear the override: dataops cards livestream <card-id> --zoom-meeting event.' };
  }
  return { format, eventPageUrl: page.url, publicId: publicIdFromEventUrl(page.url)!, meeting };
}

/**
 * Prove the website event is the Card's event, or say why it is not: the
 * listing adoption's equality check on what identifies the event (upcoming,
 * the linked Event page itself, the same title, format and times), and a Zoom
 * link the event carries must be the meeting the Card streams.
 */
export function verifyLinkedEvent(source: StreamSource, card: StreamCard, event: SiteEvent | null): LinkedEvent {
  if (!event) return { ok: false, code: 'event-missing', message: `datatalks.club has no event with public id ${source.publicId}. Check the Event page link on the Card.` };
  const time = card.eventTime!;
  const eligibility: Extract<Eligibility, { ok: true }> = {
    ok: true, format: source.format, mode: 'adopt', adoptPublicId: source.publicId, eventPageUrl: source.eventPageUrl,
    projection: { title: (card.title || '').trim(), type: source.format, start_datetime: time.startIso, end_datetime: time.endIso, timezone: time.timeZone || 'Europe/Berlin' },
  };
  const differing = adoptionPreflight(eligibility, event).fields
    .filter((field) => IDENTITY_FIELDS.has(field.field) && !field.equal).map((field) => field.field);
  // A Zoom link that names no meeting cannot be checked either.
  const joinUrl = typeof event.zoom_join_url === 'string' ? event.zoom_join_url.trim() : '';
  if (joinUrl && zoomMeetingIdFromUrl(joinUrl) !== source.meeting) differing.push('zoom');
  if (differing.length) {
    return { ok: false, code: 'identity-mismatch', message: `The linked website event differs from the Card (${differing.join(', ')}). Make them match, then Retry. Nothing was changed on the website.` };
  }
  return { ok: true, siteEventId: event.id, eventPageUrl: source.eventPageUrl, publicId: source.publicId };
}

/** Everything the Card puts into the check of its linked website event; a refusal recorded for it holds until this changes or Retry is pressed. */
const identityKeyOf = (card: StreamCard, source: StreamSource) => JSON.stringify([
  source.eventPageUrl, card.title, card.eventTime!.startIso, card.eventTime!.endIso, card.eventTime!.timeZone, card.eventTime!.status, source.meeting,
]);

/** What the Card brings to its stream. Reads no website: only the Template and the Card itself. */
export async function planLinkedEvent(db: DynamoDBDocumentClient, card: StreamCard & Pick<Card, 'templateId'>): Promise<LinkedPlan> {
  const template = await getTemplate(db, card.templateId);
  const format = eventFormatOfType(template?.type);
  if (!format) return { kind: 'refused', code: 'unsupported-format', message: 'Only workshop, webinar and podcast Cards stream on datatalks.club.' };
  const own = cardStream(card, format);
  if (!('publicId' in own)) return own.code === 'event-page-missing' ? { kind: 'waiting', message: own.message } : { kind: 'refused', code: own.code, message: own.message };
  return { kind: 'source', source: own, identityKey: identityKeyOf(card, own) };
}

/** Read the linked website event (one GET) and prove it is the Card's event. A website failure surfaces as `SiteError`. */
export async function readLinkedEvent(plan: Extract<LinkedPlan, { kind: 'source' }>, card: StreamCard): Promise<LinkedEvent> {
  return verifyLinkedEvent(plan.source, card, await getEventByPublicId(plan.source.publicId));
}

/** The verified website event behind a sponsored Card's linked Event page, or null while it has none that can be used. */
export async function linkedSiteEventId(db: DynamoDBDocumentClient, card: StreamCard & Pick<Card, 'templateId'>): Promise<string | null> {
  const plan = await planLinkedEvent(db, card);
  if (plan.kind !== 'source') return null;
  const link = await readLinkedEvent(plan, card);
  return link.ok ? link.siteEventId : null;
}

/** The website's livestream row, or null where the website does not offer it yet (404/501). */
export async function readStreamOwner(siteEventId: string): Promise<WebsiteLivestream | null> {
  try { return await getWebsiteLivestream(siteEventId); }
  catch (error) {
    if (error instanceof SiteError && error.code === 'site-not-ready') return null;
    throw error;
  }
}

/** The Card that already manages the website event's livestream, when it is another one: DataOps never overwrites it. */
export function streamOwnedBy(cardId: string, view: WebsiteLivestream): string | null {
  const owner = /^dataops:card:(.+)$/.exec(view.sourceRef || '');
  return owner && owner[1] !== cardId ? owner[1] : null;
}
