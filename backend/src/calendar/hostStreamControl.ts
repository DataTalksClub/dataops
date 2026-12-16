import { cardHostQnaLinks, type HostQnaLinks } from '../qna/hostLinks';
import type { Card } from '../types';
import { livestreamClosed, zoomMeetingIdFromUrl } from '../livestream/model';
import { DEFAULT_HOLD_GOOGLE_CALENDARS } from './dapierBroker';

const CARD_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const HOST_STREAM_CONTROL_PATH = /datatalks\.club\/host\/streams\//i;

export function hostStreamControlUrl(
  card: Pick<Card, 'id' | 'livestream' | 'status' | 'stage' | 'eventTime'> | null | undefined,
  zoomUrl: string,
): string | undefined {
  if (
    !card || card.livestream?.mode !== 'auto' || livestreamClosed(card) ||
    !CARD_UUID.test(card.id) || !zoomMeetingIdFromUrl(zoomUrl)
  ) return undefined;
  return `https://datatalks.club/host/streams/${card.id.toLowerCase()}/`;
}

/**
 * Host-only links of a personal calendar copy. They never reach the guest
 * invitation or a public entry.
 */
export interface HostCopyLinks {
  /** The invite's Zoom link; the host lines sit right after its line. */
  zoomUrl?: string;
  /** End Stream control of an auto livestream. */
  streamUrl?: string;
  /** The audience Q&A room and its presentation mode. */
  qna?: HostQnaLinks;
}

/** The calendar whose copy carries host links: Alexey's personal calendar. */
export const HOST_COPY_CALENDAR: string = DEFAULT_HOLD_GOOGLE_CALENDARS[0];

type HostCopyCard = Pick<Card, 'id' | 'livestream' | 'status' | 'stage'>
  & Partial<Pick<Card, 'eventTime' | 'cardLinks' | 'references'>>;

/** Every host link this Card's copy carries at this Zoom link. */
export function hostCopyLinks(card: HostCopyCard | null | undefined, zoomUrl: string | undefined): HostCopyLinks {
  return {
    zoomUrl,
    streamUrl: zoomUrl ? hostStreamControlUrl(card, zoomUrl) : undefined,
    ...(card ? { qna: cardHostQnaLinks(card) } : {}),
  };
}

/** One host-only line of a calendar description. */
export const HOST_LINE = /^(?:End Stream|Q&A|Q&A host view|Q&A presentation): /;

/** The host lines in their calendar order. */
export function hostCopyLines(links: HostCopyLinks): string[] {
  return [
    links.streamUrl && links.zoomUrl ? `End Stream: ${links.streamUrl}` : '',
    links.qna ? `Q&A: ${links.qna.url}` : '',
    links.qna?.hostViewUrl ? `Q&A host view: ${links.qna.hostViewUrl}` : '',
    links.qna?.presentUrl ? `Q&A presentation: ${links.qna.presentUrl}` : '',
  ].filter(Boolean);
}

/** The description without its host lines: what the guest invitation and the readback API show. */
export function withoutHostCopyLines(description: string): string {
  return description.split('\n')
    .filter(line => !HOST_LINE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

/** Only an independent personal copy, with no outside attendee, can carry host links. */
export function privateHostDescription(
  description: string, calendar: string, attendees: Array<{ email?: string }>, links: HostCopyLinks = {},
): string | undefined {
  if (calendar.toLowerCase() !== HOST_COPY_CALENDAR) return undefined;
  const recipients = attendees.map(attendee => attendee.email?.toLowerCase());
  if (recipients.length !== 1 || recipients[0] !== HOST_COPY_CALENDAR) return undefined;
  const host = hostCopyLines(links);
  if (!host.length) return undefined;
  const zoomUrl = links.zoomUrl;
  const lines = description.split('\n');
  const zoomLine = zoomUrl ? lines.findIndex(line => line.includes(zoomUrl)) : -1;
  if (zoomLine === -1) {
    // No Zoom line to follow: the host lines close the description as one block.
    return [[description, zoomUrl ? `Zoom link: ${zoomUrl}` : ''].filter(Boolean).join('\n\n'), host.join('\n')].filter(Boolean).join('\n\n');
  }
  lines.splice(zoomLine + 1, 0, '', ...host);
  return lines.join('\n');
}
