/**
 * The Card side of event livestream automation.
 *
 * The website owns the one livestream state machine per event (prepare at
 * T-60, start gate, live check, launch email). DataOps is the business source
 * of the opt-in: mode, Zoom meeting and privacy. This module turns a Card into
 * the exact body DataOps sends to the website, and nothing else: no schedule,
 * no states, no provider calls.
 */
import type { Card, CardLivestream } from '../types';

export const LIVESTREAM_MODES = ['off', 'auto', 'manual'] as const;
export const LIVESTREAM_PRIVACY = ['public', 'unlisted'] as const;
export const ZOOM_MEETING_ID = /^\d{9,12}$/;

export interface LivestreamBody {
  mode: CardLivestream['mode'];
  zoom_meeting_id: string | null;
  source_ref: string;
  privacy: CardLivestream['privacy'];
}

/** The meeting id of a Zoom join link (`/j/<id>`, `/w/<id>`, `/s/<id>`, `/wc/join/<id>`), or null. */
export function zoomMeetingIdFromUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'https:' || !/(^|\.)zoom\.(us|com)$/i.test(parsed.hostname)) return null;
  const match = /^\/(?:j|w|s|wc\/join|wc)\/(\d{9,12})(?:\/|$)/.exec(parsed.pathname);
  return match ? match[1] : null;
}

type ZoomSource = Pick<Card, 'livestream' | 'eventTime'> & { templateDefinitionSnapshot?: Pick<Card['templateDefinitionSnapshot'], 'eventPolicy'> };

/** The event's own meeting: the one its calendar event carries, else the shared room of its event policy. */
export function eventZoomMeetingId(card: ZoomSource): string | null {
  const policy = card.templateDefinitionSnapshot?.eventPolicy?.zoom;
  return zoomMeetingIdFromUrl(card.eventTime?.zoomUrl) ?? (policy?.enabled ? zoomMeetingIdFromUrl(policy.url) : null);
}

/** The Zoom meeting the website should stream: the operator override, else the event's own meeting. */
export function livestreamZoom(card: ZoomSource): { id: string | null; source: 'override' | 'event' | 'none'; eventId: string | null } {
  const eventId = eventZoomMeetingId(card);
  if (card.livestream?.zoomMeetingId) return { id: card.livestream.zoomMeetingId, source: 'override', eventId };
  return eventId ? { id: eventId, source: 'event', eventId } : { id: null, source: 'none', eventId };
}

/** A done, archived or parked-away Card, or a released (cancelled) event, never streams. */
export function livestreamClosed(card: Pick<Card, 'status' | 'stage' | 'eventTime'>): boolean {
  return (card.status !== 'active' && card.status !== 'parked') || card.stage === 'done' || card.eventTime?.status === 'released';
}

export type DesiredLivestream =
  | { ok: true; siteEventId: string; body: LivestreamBody }
  | { ok: false; code: string; message: string };

/**
 * What the website should hold for this Card, or null when there is nothing
 * to send: no opt-in was ever stored, or the Card has no website event yet.
 * A closed Card or released event sends mode off; the website event itself
 * is never cancelled from here.
 */
export function desiredLivestream(card: Card): DesiredLivestream | null {
  const config = card.livestream;
  const siteEventId = card.publicSite?.siteEventId;
  if (!config || !siteEventId) return null;
  const zoom = livestreamZoom(card);
  const mode = livestreamClosed(card) ? 'off' : config.mode;
  if (mode === 'auto' && !zoom.id) {
    return { ok: false, code: 'zoom-meeting-missing', message: 'Automation needs a Zoom meeting: give the event a Zoom link or enter the meeting id.' };
  }
  return { ok: true, siteEventId, body: { mode, zoom_meeting_id: zoom.id, source_ref: `dataops:card:${card.id}`, privacy: config.privacy } };
}

export const desiredKey = (desired: Extract<DesiredLivestream, { ok: true }>) => JSON.stringify([desired.siteEventId, desired.body]);
