/**
 * Isolated livestream rehearsals: DataOps calls the website-owned provider
 * automation as the already-authorized DataOps service.
 *
 * The website owns the rehearsal state machine (waiting -> prepared ->
 * starting -> live -> finished, plus failed). Creation is always Unlisted
 * and isolated: DataOps never sends a privacy value (the website hard-codes
 * `unlisted` on its first provider write), and a rehearsal never touches a
 * real event, a public listing, or an audience. Status polling is a read-only
 * GET and never runs a provider write; finishing preserves the Unlisted
 * replay (provider `delete` is never called, here or on the website).
 */
import { request, SITE_LIVESTREAM_CREDENTIAL_SECRET, SiteError } from '../sitePublish/siteClient';

export const REHEARSAL_STATES = ['waiting', 'prepared', 'starting', 'live', 'finished', 'failed'] as const;
export type RehearsalState = typeof REHEARSAL_STATES[number];

export interface RehearsalThumbnail {
  set: boolean;
  error: string | null;
}

export interface RehearsalView {
  id: string;
  idempotencyKey: string;
  title: string;
  scheduledStart: string;
  zoomMeetingId: string | null;
  zoomJoinUrl: string | null;
  /** Always `unlisted`: the website hard-codes it, DataOps verifies it. */
  privacy: 'unlisted';
  /** Provider-confirmed privacy from the website readback; null until confirmed. */
  providerPrivacy: string | null;
  state: RehearsalState | 'unknown';
  providerReady: boolean;
  /** True only for the same Unlisted broadcast with poster, Zoom and watch link. */
  ready: boolean;
  zoomLivestreamConfigured: boolean;
  /** Shown as ready only when `ready` is true; otherwise present but unverified. */
  watchUrl: string | null;
  studioUrl: string | null;
  thumbnailSet: boolean;
  thumbnail: RehearsalThumbnail;
  preparedAt: string | null;
  startedAt: string | null;
  liveAt: string | null;
  finishedAt: string | null;
  attempts: number;
  lastError: { code: string; message: string; at: string | null } | null;
  createdAt: string | null;
  updatedAt: string | null;
  replayed?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9:._-]{1,128}$/;
const ZOOM_ID = /^\d{9,12}$/;
const WATCH_HOSTS = ['www.youtube.com', 'youtube.com', 'youtu.be'];
const STUDIO_HOSTS = ['studio.youtube.com'];
const ZOOM_HOSTS = ['zoom.us'];

const text = (value: unknown, pattern: RegExp) => typeof value === 'string' && pattern.test(value) ? value : null;
const instant = (value: unknown) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : null;
const safeMessage = (value: unknown) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300) : '';
function link(value: unknown, hosts: string[]): string | null {
  if (typeof value !== 'string' || value.length > 300) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.includes(url.hostname)) return null;
  if (/key|token|secret|pwd|password|zak/i.test(url.search + url.hash)) return null;
  return url.toString();
}

/**
 * Reduce the website rehearsal payload to an allow-list. Rejects anything
 * that is not provably an Unlisted rehearsal: a non-unlisted `privacy`, or a
 * provider-confirmed privacy that is present and not unlisted, is refused
 * rather than surfaced. No token, key or provider body is ever kept.
 */
export function sanitizeRehearsal(value: unknown): RehearsalView {
  const data = (value && typeof value === 'object' ? ((value as Record<string, unknown>).rehearsal ?? value) : {}) as Record<string, unknown>;
  const id = text(data.id, UUID);
  if (!id) throw new SiteError('site-response', 'The website returned a rehearsal without a verified id.', false);
  if (String(data.privacy ?? 'unlisted') !== 'unlisted') {
    throw new SiteError('site-response', 'The website returned a rehearsal that is not Unlisted.', false);
  }
  const providerPrivacy = typeof data.provider_privacy === 'string' && data.provider_privacy ? data.provider_privacy.trim().toLowerCase() : null;
  if (providerPrivacy && providerPrivacy !== 'unlisted') {
    throw new SiteError('site-response', `The provider reports ${providerPrivacy}; rehearsals stay Unlisted.`, false);
  }
  const state = (REHEARSAL_STATES as readonly string[]).includes(String(data.state)) ? data.state as RehearsalState : 'unknown';
  const thumbnail = data.thumbnail && typeof data.thumbnail === 'object' ? data.thumbnail as Record<string, unknown> : {};
  const thumbnailSet = data.thumbnail_set === true || thumbnail.set === true;
  const zoomMeetingId = text(data.zoom_meeting_id, ZOOM_ID);
  const error = data.last_error && typeof data.last_error === 'object' ? data.last_error as Record<string, unknown> : null;
  const watchUrl = link(data.watch_url, WATCH_HOSTS);
  const providerReady = data.provider_ready === true;
  const zoomOk = data.zoom_livestream_configured === true;
  const ready = state === 'prepared'
    && providerReady
    && zoomOk
    && thumbnailSet
    && !safeMessage(thumbnail.error ?? (data as Record<string, unknown>).thumbnail_error)
    && providerPrivacy === 'unlisted'
    && Boolean(watchUrl);
  return {
    id,
    idempotencyKey: typeof data.idempotency_key === 'string' ? data.idempotency_key.slice(0, 128) : '',
    title: safeMessage(data.title).slice(0, 200) || 'rehearsal',
    scheduledStart: instant(data.scheduled_start) || '',
    zoomMeetingId,
    zoomJoinUrl: zoomMeetingId ? `https://zoom.us/j/${zoomMeetingId}` : link(data.zoom_join_url, ZOOM_HOSTS),
    privacy: 'unlisted',
    providerPrivacy,
    state,
    providerReady,
    ready,
    zoomLivestreamConfigured: zoomOk,
    watchUrl,
    studioUrl: link(data.studio_url, STUDIO_HOSTS),
    thumbnailSet,
    thumbnail: { set: thumbnailSet, error: safeMessage(thumbnail.error) || null },
    preparedAt: instant(data.prepared_at),
    startedAt: instant(data.started_at),
    liveAt: instant(data.live_at),
    finishedAt: instant(data.finished_at),
    attempts: Number.isInteger(data.attempts) && Number(data.attempts) >= 0 ? Number(data.attempts) : 0,
    lastError: error ? { code: text(error.code, /^[A-Za-z0-9_.-]{1,64}$/) || 'error', message: safeMessage(error.message), at: instant(error.at) } : null,
    createdAt: instant(data.created_at),
    updatedAt: instant(data.updated_at),
  };
}

export interface CreateRehearsalInput {
  idempotencyKey: string;
  scheduledStart: string;
  title?: string;
  zoomMeetingId?: string | null;
}

function notReady(error: unknown): never {
  if (error instanceof SiteError && (error.status === 404 || error.status === 501)) {
    throw new SiteError('site-not-ready', 'The website does not offer livestream rehearsals yet.', true, error.status);
  }
  throw error;
}

function rehearsalPath(id?: string): string {
  if (id !== undefined && !UUID.test(id)) throw new SiteError('site-response', 'Invalid rehearsal id.', false);
  return id ? `/livestream-rehearsals/${id}` : '/livestream-rehearsals';
}

/** POST create-or-reuse by idempotency key. Never sends privacy: the website hard-codes Unlisted. */
export async function createWebsiteRehearsal(input: CreateRehearsalInput): Promise<{ rehearsal: RehearsalView; replayed: boolean }> {
  if (!IDEMPOTENCY_KEY.test(input.idempotencyKey)) throw new SiteError('site-response', 'Invalid rehearsal key.', false);
  if (!instant(input.scheduledStart)) throw new SiteError('site-response', 'Invalid rehearsal start.', false);
  const body: Record<string, unknown> = { idempotency_key: input.idempotencyKey, scheduled_start: input.scheduledStart };
  if (input.title !== undefined) body.title = input.title;
  if (input.zoomMeetingId !== undefined && input.zoomMeetingId !== null) body.zoom_meeting_id = input.zoomMeetingId;
  try {
    const data = await request('POST', rehearsalPath(), { secret: SITE_LIVESTREAM_CREDENTIAL_SECRET, body });
    const rehearsal = sanitizeRehearsal(data);
    return { rehearsal, replayed: (data as Record<string, unknown>).replayed === true };
  } catch (error) { return notReady(error); }
}

/** Read-only status polling: a GET that never runs a provider write. */
export async function getWebsiteRehearsal(id: string): Promise<RehearsalView> {
  try {
    return sanitizeRehearsal(await request('GET', rehearsalPath(id), { secret: SITE_LIVESTREAM_CREDENTIAL_SECRET }));
  } catch (error) { return notReady(error); }
}

/** Normal end: the website preserves the Unlisted replay; delete is never called. */
export async function finishWebsiteRehearsal(id: string): Promise<RehearsalView> {
  try {
    return sanitizeRehearsal(await request('POST', `${rehearsalPath(id)}/finish`, { secret: SITE_LIVESTREAM_CREDENTIAL_SECRET }));
  } catch (error) { return notReady(error); }
}
