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

/** Who wrote the opt-in a Card starts with: the Template default, not an operator. */
export const LIVESTREAM_DEFAULT_ACTOR = 'template-default';

/**
 * The livestream opt-in a new Card starts with, or undefined when the Card is
 * not a DataTalks.Club broadcast.
 *
 * A Template that runs its events on Zoom is a broadcast: datatalks.club
 * prepares the stream an hour before and goes live when the host starts Zoom,
 * unless an operator turns it off. Everything else starts without an opt-in: a
 * Card with no Zoom event (a newsletter, a course, office hours) or an event
 * that does not use Zoom.
 *
 * A sponsored event is a broadcast like any other and starts the same way.
 * Its listing is published with its sponsor and not from the Card, so its
 * opt-in reaches the website through the Event page linked on the Card, once
 * that event is verified (`linkedEvent`).
 *
 * The default is written once, at creation, as an ordinary stored opt-in. An
 * explicit Off replaces it, and it is never applied to a Card that already
 * exists.
 */
export function defaultLivestream(
  template: Pick<Card['templateDefinitionSnapshot'], 'eventPolicy'>,
  now = new Date(),
): CardLivestream | undefined {
  if (!template.eventPolicy?.zoom.enabled) return undefined;
  return { mode: 'auto', privacy: 'public', updatedBy: LIVESTREAM_DEFAULT_ACTOR, updatedAt: now.toISOString() };
}

export type DesiredLivestream =
  | { ok: true; siteEventId: string; body: LivestreamBody }
  | { ok: false; code: string; message: string };

/**
 * What the website should hold for this Card, or null when there is nothing
 * to send: no opt-in was ever stored, or the Card has no website event yet.
 * The event is the Card's bound listing, or the one behind a sponsored Card's
 * verified Event page (`linkedEvent`). A closed Card or released event sends
 * mode off; the website event itself is never cancelled from here.
 */
export function desiredLivestream(card: Card, siteEventId: string | null | undefined = card.publicSite?.siteEventId): DesiredLivestream | null {
  const config = card.livestream;
  if (!config || !siteEventId) return null;
  const zoom = livestreamZoom(card);
  const mode = livestreamClosed(card) ? 'off' : config.mode;
  // No meeting of its own: the website has Dapier create one marked meeting at T-60 and reuses it after.
  return { ok: true, siteEventId, body: { mode, zoom_meeting_id: zoom.id, source_ref: `dataops:card:${card.id}`, privacy: config.privacy } };
}

export const desiredKey = (desired: Extract<DesiredLivestream, { ok: true }>) => JSON.stringify([desired.siteEventId, desired.body]);
