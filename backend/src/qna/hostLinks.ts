import { dtcEventPageUrlFromText, eventPageUrlForCard } from '../calendar/eventLinks';
import type { Card } from '../types';
import {
  AUDIENCE_QNA_SLOT_NAME,
  HOST_VIEW_SLOT_NAME,
  isLegacyExternalPresentUrl,
  isLegacyExternalQnaUrl,
  parseNativeQnaUrl,
} from './service';

/** The Q&A addresses the host opens from the calendar. */
export interface HostQnaLinks {
  /** The audience room. */
  url: string;
  /** The saved host view: the event's Q&A page in Studio, or the present room on qna.dtcdev.click. */
  hostViewUrl?: string;
  /** Presentation mode: the questions on screen. */
  presentUrl?: string;
}

type QnaCard = Pick<Card, 'cardLinks' | 'references'> & Partial<Pick<Card, 'qna' | 'publicSite'>>;

const withoutTrailingSlash = (url: string) => url.replace(/\/+$/, '');

/** A link value that can go on a calendar line whole: HTTPS, with no space or line break in it. */
function cleanHttpsUrl(raw: unknown): string | undefined {
  const url = typeof raw === 'string' ? raw.trim() : '';
  return /^https:\/\//i.test(url) && !/\s/.test(url) ? url : undefined;
}

/** The website's own host view, or the present room of a retired qna.dtcdev.click room on a Card that is not native. */
function isHostViewUrl(url: string, native: boolean): boolean {
  return url.startsWith('https://datatalks.club/') || (!native && isLegacyExternalPresentUrl(url));
}

/**
 * The Q&A links saved on a Card.
 *
 * The room is its `Q&A` / `Course Q&A` link: on datatalks.club the event's
 * own room or its cohort's shared room, on a Card from before the cutover the
 * retired `qna.dtcdev.click` room. Presentation mode is derived, never stored:
 * `/events/<id>/<slug>/qna/present/` of the event's own room or of its Event
 * page, a route that resolves the room the same way the audience page does.
 */
export function cardHostQnaLinks(card: QnaCard): HostQnaLinks | undefined {
  const named = (pattern: RegExp) => [...(card.cardLinks || []), ...(card.references || [])]
    .filter(link => pattern.test(String(link.name || '').trim()))
    .map(link => cleanHttpsUrl(link.url))
    .filter((url): url is string => Boolean(url));

  // A Card with a datatalks.club Event page or Q&A link is native: the retired
  // qna.dtcdev.click room it may still carry is stale there.
  const native = Boolean(eventPageOf(card))
    || [...(card.cardLinks || []), ...(card.references || [])].some(link => String(link.url || '').trim().startsWith('https://datatalks.club/'));
  const savedRoom = !native && card.qna && isLegacyExternalQnaUrl(card.qna.url) ? card.qna : undefined;
  const url = named(AUDIENCE_QNA_SLOT_NAME).find(candidate => parseNativeQnaUrl(candidate) || (!native && isLegacyExternalQnaUrl(candidate)))
    ?? cleanHttpsUrl(savedRoom?.url);
  if (!url) return undefined;

  const hostViews = named(HOST_VIEW_SLOT_NAME).filter(candidate => isHostViewUrl(candidate, native));
  const eventPage = eventPageOf(card);
  const presentUrl = parseNativeQnaUrl(url)?.kind === 'event'
    ? `${withoutTrailingSlash(url)}/present/`
    : eventPage
      ? `${eventPage}/qna/present/`
      : hostViews.find(candidate => isLegacyExternalPresentUrl(candidate)) ?? cleanHttpsUrl(savedRoom?.presentUrl);
  const hostViewUrl = hostViews[0] && hostViews[0] !== presentUrl ? hostViews[0] : undefined;
  return { url, ...(hostViewUrl ? { hostViewUrl } : {}), ...(presentUrl ? { presentUrl } : {}) };
}

/** The Card's Event page: its link, else the public URL of its website listing. */
function eventPageOf(card: QnaCard): string | null {
  return eventPageUrlForCard(card) ?? dtcEventPageUrlFromText(card.publicSite?.publicUrl);
}

/** What on a Card the Q&A lines of its calendar copy are built from. */
export function hostQnaSource(card: QnaCard): string {
  const isQnaSlot = (link: { name?: string }) =>
    AUDIENCE_QNA_SLOT_NAME.test(String(link.name || '').trim()) || HOST_VIEW_SLOT_NAME.test(String(link.name || '').trim());
  return JSON.stringify([
    [...(card.cardLinks || []), ...(card.references || [])].filter(isQnaSlot).map(link => [link.name, link.url]),
    eventPageOf(card),
  ]);
}

/**
 * The Card's Q&A links; a Card with an Event page and no Q&A link of its own
 * takes the room the website reports for that event.
 */
/** The part of a website event the Q&A links are read from. */
export interface SiteQnaEvent {
  qna_url?: string | null;
  qna_shared?: boolean;
}

export async function resolveHostQnaLinks(
  card: QnaCard,
  deps: { siteEvent?: (publicId: number) => Promise<SiteQnaEvent | null> } = {},
): Promise<HostQnaLinks | undefined> {
  const own = cardHostQnaLinks(card);
  if (own || !deps.siteEvent) return own;
  const eventPage = eventPageUrlForCard(card) ?? dtcEventPageUrlFromText(card.publicSite?.publicUrl);
  const publicId = Number(eventPage?.split('/')[4]);
  if (!eventPage || !publicId) return undefined;
  let siteEvent: SiteQnaEvent | null;
  try { siteEvent = await deps.siteEvent(publicId); } catch { return undefined; }
  const url = cleanHttpsUrl(siteEvent?.qna_url);
  const room = url ? parseNativeQnaUrl(url) : null;
  if (!url || !room) return undefined;
  // The website answers with a cohort host's room only for an event that shares it.
  if (room.kind === 'event' && room.publicId !== publicId && siteEvent!.qna_shared !== true) return undefined;
  return cardHostQnaLinks({ ...card, cardLinks: [...(card.cardLinks || []), { name: 'Q&A', url }] });
}
