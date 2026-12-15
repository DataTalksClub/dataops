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

/** Only an independent personal copy, with no outside attendee, can carry a host action. */
export function privateHostDescription(
  description: string, zoomUrl: string | undefined, url: string | undefined, calendar: string,
  attendees: Array<{email?: string}>,
): string | undefined {
  if (!url || !zoomUrl || calendar.toLowerCase() !== DEFAULT_HOLD_GOOGLE_CALENDARS[0]) return undefined;
  const recipients = attendees.map(attendee => attendee.email?.toLowerCase());
  if (recipients.length !== 1 || recipients[0] !== calendar.toLowerCase()) return undefined;
  const finish = `End Stream: ${url}`;
  const lines = description.split('\n');
  const zoomLine = lines.findIndex(line => line.includes(zoomUrl));
  if (zoomLine === -1) return [description, `Zoom link: ${zoomUrl}`, finish].filter(Boolean).join('\n\n');
  lines.splice(zoomLine + 1, 0, '', finish);
  return lines.join('\n');
}
