import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_CALENDAR } from '../db/tableNames';
import { getDapierAccessToken } from '../calendar/dapierBroker';
import { currentCalendarFetch } from '../calendar/holdGoogleSync';
import { isPodcastTemplateType } from '../calendar/guestInvite';
import { eventFormatOfType } from '../cards/eventFormats';

/**
 * One Zoom meeting per DataOps calendar event (Hub intake 7c2bebd5).
 *
 * Every event with Zoom integration owns its own meeting instead of the old
 * shared room. The meeting is created through the Dapier `zoom-api`
 * connection, recorded against the event key, and its join link goes on the
 * guest invite and the Card. A time change creates a fresh meeting (the link
 * changes) and removes the superseded one.
 */
export const ZOOM_API_BASE = 'https://api.zoom.us/v2';
export const DEFAULT_ZOOM_CONNECTION = 'zoom-api';

export class ZoomMeetingError extends Error {}

export interface ZoomDeps {
  fetchImpl?: typeof fetch;
  /** Dapier machine credential (tests); defaults to the team-store secret. */
  credential?: string;
}

export interface ZoomMeetingRecord {
  eventKey: string;
  meetingId: string;
  joinUrl: string;
  startIso: string;
  durationMinutes: number;
  createdAt: string;
}

export interface ZoomMeetingInput {
  eventKey: string;
  topic: string;
  startIso: string;
  durationMinutes: number;
  eventType?: string;
  /** An event that already has a live invite without its own meeting keeps that link; no new meeting is made. */
  existingUrl?: string;
}

const recordKey = (eventKey: string) => ({ PK: `ZOOMMTG#${eventKey}`, SK: `ZOOMMTG#${eventKey}` });

export async function getZoomMeeting(client: DynamoDBDocumentClient, eventKey: string): Promise<ZoomMeetingRecord | null> {
  const item = (await client.send(new GetCommand({ TableName: TABLE_CALENDAR, Key: recordKey(eventKey), ConsistentRead: true }))).Item;
  if (!item) return null;
  return {
    eventKey, meetingId: String(item.meetingId), joinUrl: String(item.joinUrl), startIso: String(item.startIso),
    durationMinutes: Number(item.durationMinutes), createdAt: String(item.createdAt),
  };
}

async function zoomRequest(deps: ZoomDeps, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const token = await getDapierAccessToken(process.env.DATAOPS_ZOOM_CONNECTION || DEFAULT_ZOOM_CONNECTION, { fetchImpl: deps.fetchImpl || currentCalendarFetch(), credential: deps.credential });
  if (!token.ok) throw new ZoomMeetingError(`Zoom is unavailable: ${token.message}`);
  const response = await (deps.fetchImpl || currentCalendarFetch())(`${ZOOM_API_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token.accessToken}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  if (!response) throw new ZoomMeetingError('The Zoom API could not be reached.');
  if (!response.ok) throw new ZoomMeetingError(`The Zoom API refused ${method} ${path.replace(/\/\d+/, '/<id>')} (HTTP ${response.status}).`);
  if (response.status === 204) return {};
  return (await response.json().catch(() => ({}))) as Record<string, unknown>;
}

export async function createZoomMeeting(
  input: Pick<ZoomMeetingInput, 'topic' | 'startIso' | 'durationMinutes' | 'eventType'>, deps: ZoomDeps = {},
): Promise<{ meetingId: string; joinUrl: string }> {
  const recordToCloud = eventFormatOfType(input.eventType) !== null || isPodcastTemplateType(input.eventType);
  const created = await zoomRequest(deps, 'POST', '/users/me/meetings', {
    topic: input.topic.slice(0, 200), type: 2,
    start_time: new Date(input.startIso).toISOString().replace(/\.\d{3}Z$/, 'Z'), timezone: 'UTC', duration: input.durationMinutes,
    settings: {
      join_before_host: true,
      waiting_room: false,
      ...(recordToCloud ? { auto_recording: 'cloud' } : {}),
    },
  });
  const joinUrl = String(created.join_url || '');
  if (!created.id || !/^https:\/\/([a-z0-9-]+\.)?zoom\.us\//.test(joinUrl)) throw new ZoomMeetingError('The Zoom API returned no meeting link.');
  return { meetingId: String(created.id), joinUrl };
}

/** Best effort: a meeting that cannot be removed is reported, never fatal to the calendar write. */
export async function deleteZoomMeeting(meetingId: string, deps: ZoomDeps = {}): Promise<boolean> {
  try { await zoomRequest(deps, 'DELETE', `/meetings/${encodeURIComponent(meetingId)}`); return true; }
  catch (error) { console.error(`Zoom meeting ${meetingId} was not deleted: ${(error as Error).message}`); return false; }
}

/**
 * The join link for an event at this slot. Idempotent: an unchanged slot
 * returns the recorded meeting; a moved slot makes a new meeting (new link)
 * and deletes the old one; an event that already has a live invite but no
 * recorded meeting keeps its existing link untouched.
 */
export async function resolveEventZoom(
  client: DynamoDBDocumentClient, input: ZoomMeetingInput, deps: ZoomDeps = {},
): Promise<{ url: string; meetingId?: string }> {
  const recorded = await getZoomMeeting(client, input.eventKey);
  if (recorded && recorded.startIso === input.startIso && recorded.durationMinutes === input.durationMinutes) {
    return { url: recorded.joinUrl, meetingId: recorded.meetingId };
  }
  if (!recorded && input.existingUrl) return { url: input.existingUrl };
  const meeting = await createZoomMeeting(input, deps);
  await client.send(new PutCommand({
    TableName: TABLE_CALENDAR,
    Item: { ...recordKey(input.eventKey), ...meeting, startIso: input.startIso, durationMinutes: input.durationMinutes, createdAt: new Date().toISOString() },
  }));
  if (recorded) await deleteZoomMeeting(recorded.meetingId, deps);
  return { url: meeting.joinUrl, meetingId: meeting.meetingId };
}

/** Release: the event is gone, so is its meeting. */
export async function releaseEventZoom(client: DynamoDBDocumentClient, eventKey: string, deps: ZoomDeps = {}): Promise<void> {
  const recorded = await getZoomMeeting(client, eventKey);
  if (!recorded) return;
  await deleteZoomMeeting(recorded.meetingId, deps);
  await client.send(new DeleteCommand({ TableName: TABLE_CALENDAR, Key: recordKey(eventKey) }));
}
