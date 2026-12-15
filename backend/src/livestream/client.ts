/**
 * The website's livestream API for one event, through the guarded site
 * client (fixed origin, no redirects, codes instead of response bodies) and
 * its own narrowly scoped token. Responses are reduced to an allow-list of
 * fields with checked URL shapes before anything stores or shows them.
 */
import { request, SiteError, SITE_LIVESTREAM_CREDENTIAL_SECRET } from '../sitePublish/siteClient';
import type { LivestreamBody } from './model';

export const WEBSITE_STATES = ['off', 'waiting', 'prepared', 'starting', 'live', 'sent', 'manual', 'failed', 'cancelled', 'finished'] as const;
export type WebsiteState = typeof WEBSITE_STATES[number];

export interface WebsiteLivestream {
  mode: string | null;
  state: WebsiteState | 'unknown';
  /** The website's own short label for the state, shown as is. */
  stateLabel: string | null;
  privacy: string | null;
  zoomMeetingId: string | null;
  /** Who set the livestream: `dataops:card:<id>` for a Card, the website's own default, or nobody (null). */
  sourceRef: string | null;
  providerReady: boolean | null;
  watchUrl: string | null;
  studioUrl: string | null;
  studioPageUrl: string | null;
  prepareAt: string | null;
  preparedAt: string | null;
  startedAt: string | null;
  liveAt: string | null;
  sentAt: string | null;
  lastError: { code: string; message: string; at: string | null } | null;
  attempts: number;
  /** Whether the event's own poster is the broadcast thumbnail, and the website's last upload problem. */
  thumbnail: { set: boolean; error: string | null };
  updatedAt: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Links are shown only on these exact https hosts: never an ingest (rtmp) address, never a Zoom host link. */
const WATCH_HOSTS = ['www.youtube.com', 'youtube.com', 'youtu.be'];
const STUDIO_HOSTS = ['studio.youtube.com'];
const STUDIO_PAGE_HOSTS = ['datatalks.club'];

const text = (value: unknown, pattern: RegExp) => typeof value === 'string' && pattern.test(value) ? value : null;
function link(value: unknown, hosts: string[]): string | null {
  if (typeof value !== 'string' || value.length > 300) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.includes(url.hostname)) return null;
  if (/key|token|secret|pwd|password|zak/i.test(url.search + url.hash)) return null;
  return url.toString();
}
const instant = (value: unknown) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : null;
/** A short, single-line message: the website's safe error text, never a provider body. */
const safeMessage = (value: unknown) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300) : '';

function thumbnailOf(value: unknown): WebsiteLivestream['thumbnail'] {
  const data = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  return { set: data.set === true, error: safeMessage(data.error).slice(0, 300) || null };
}

export function sanitizeWebsiteLivestream(value: unknown): WebsiteLivestream {
  const data = (value && typeof value === 'object' ? ((value as Record<string, unknown>).livestream ?? value) : {}) as Record<string, unknown>;
  const state = (WEBSITE_STATES as readonly string[]).includes(String(data.state)) ? data.state as WebsiteState : 'unknown';
  const error = data.last_error && typeof data.last_error === 'object' ? data.last_error as Record<string, unknown> : null;
  return {
    mode: text(data.mode, /^(off|auto|manual)$/),
    state,
    stateLabel: safeMessage(data.state_label).slice(0, 60) || null,
    privacy: text(data.privacy, /^(public|unlisted)$/),
    zoomMeetingId: text(data.zoom_meeting_id, /^\d{9,12}$/),
    sourceRef: text(data.source_ref, /^[a-z0-9:._-]{1,120}$/),
    providerReady: typeof data.provider_ready === 'boolean' ? data.provider_ready : null,
    watchUrl: link(data.watch_url, WATCH_HOSTS),
    studioUrl: link(data.studio_url, STUDIO_HOSTS),
    studioPageUrl: link(data.studio_page_url, STUDIO_PAGE_HOSTS),
    prepareAt: instant(data.prepare_at),
    preparedAt: instant(data.prepared_at),
    startedAt: instant(data.started_at),
    liveAt: instant(data.live_at),
    sentAt: instant(data.sent_at),
    lastError: error ? { code: text(error.code, /^[A-Za-z0-9_.-]{1,64}$/) || 'error', message: safeMessage(error.message), at: instant(error.at) } : null,
    attempts: Number.isInteger(data.attempts) && Number(data.attempts) >= 0 ? Number(data.attempts) : 0,
    thumbnail: thumbnailOf(data.thumbnail),
    updatedAt: instant(data.updated_at),
  };
}

/** The website not having the livestream API (404/501) is a normal state while it rolls out, not a failure. */
function notReady(error: unknown): never {
  if (error instanceof SiteError && (error.status === 404 || error.status === 501)) {
    throw new SiteError('site-not-ready', 'The website does not offer livestreams for this event yet.', true, error.status);
  }
  throw error;
}

async function call(method: 'GET' | 'PUT' | 'POST', siteEventId: string, suffix = '', body?: LivestreamBody): Promise<WebsiteLivestream> {
  if (!UUID.test(siteEventId)) throw new SiteError('site-response', 'Invalid website event id.', false);
  try {
    const data = await request(method, `/events/${siteEventId}/livestream${suffix}`, { secret: SITE_LIVESTREAM_CREDENTIAL_SECRET, ...(body ? { body } : {}) });
    return sanitizeWebsiteLivestream(data);
  } catch (error) { return notReady(error); }
}

export const getWebsiteLivestream = (siteEventId: string) => call('GET', siteEventId);
export const putWebsiteLivestream = (siteEventId: string, body: LivestreamBody) => call('PUT', siteEventId, '', body);
export const retryWebsiteLivestream = (siteEventId: string) => call('POST', siteEventId, '/retry');
