/**
 * Isolated livestream rehearsal routes (no Card, no Event, no audience):
 *   POST /api/livestream-rehearsals        create-or-reuse by idempotency key
 *   GET  /api/livestream-rehearsals/:ref         status by id or key
 *   POST /api/livestream-rehearsals/:ref/finish  normal end, Unlisted replay preserved
 *
 * There is no delete: finishing (or expiry) keeps the original Unlisted
 * YouTube video and watch URL, and DataOps keeps the replay reference.
 * Creation never accepts a privacy value; the website hard-codes Unlisted
 * from the first provider request and DataOps refuses any non-Unlisted
 * readback. A watch URL is surfaced as ready only when the provider
 * confirms the same Unlisted broadcast carries the test poster.
 */
import { GetCommand, PutCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_ARTIFACTS } from '../db/tableNames';
import { json, parseJsonObjectBody } from '../http';
import { resolveInteractiveActor } from '../identity/actor';
import { SiteError } from '../sitePublish/siteClient';
import { createWebsiteRehearsal, finishWebsiteRehearsal, getWebsiteRehearsal, type RehearsalView } from '../livestream/rehearsals';
import type { LambdaEvent, LambdaResponse } from '../types';

export const REHEARSAL_KEY_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZOOM_ID = /^\d{9,12}$/;
const TEST_TOKEN = /test/i;

export interface RehearsalRecord {
  rehearsalId: string;
  idempotencyKey: string;
  scheduledStart: string;
  title: string;
  zoomMeetingId: string | null;
  state: string;
  ready: boolean;
  watchUrl: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const keyByKey = (key: string) => ({ PK: `REHEARSAL#${key}`, SK: `REHEARSAL#${key}` });
const keyById = (id: string) => ({ PK: `REHEARSAL-ID#${id}`, SK: `REHEARSAL-ID#${id}` });

async function loadByKey(db: DynamoDBDocumentClient, key: string): Promise<RehearsalRecord | null> {
  const result = await db.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: keyByKey(key), ConsistentRead: true }));
  return (result.Item ?? null) as RehearsalRecord | null;
}

async function resolveRehearsal(db: DynamoDBDocumentClient, ref: string): Promise<RehearsalRecord | null> {
  if (UUID.test(ref)) {
    const { Item: link } = await db.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: keyById(ref.toLowerCase()), ConsistentRead: true }));
    if (link?.idempotencyKey) return loadByKey(db, link.idempotencyKey);
  }
  return loadByKey(db, ref);
}

async function storeRecord(db: DynamoDBDocumentClient, view: RehearsalView, input: { idempotencyKey: string; title: string; zoomMeetingId: string | null }): Promise<RehearsalRecord> {
  const now = new Date().toISOString();
  const existing = await loadByKey(db, input.idempotencyKey);
  const record: RehearsalRecord = {
    rehearsalId: view.id,
    idempotencyKey: input.idempotencyKey,
    scheduledStart: view.scheduledStart || existing?.scheduledStart || '',
    title: input.title,
    zoomMeetingId: view.zoomMeetingId ?? input.zoomMeetingId,
    state: view.state,
    ready: view.ready,
    watchUrl: view.watchUrl,
    finishedAt: view.finishedAt ?? existing?.finishedAt ?? null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await db.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: { ...keyByKey(input.idempotencyKey), ...record } }));
  await db.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: { ...keyById(view.id), idempotencyKey: input.idempotencyKey, rehearsalId: view.id, updatedAt: now } }));
  return record;
}

async function touchRecord(db: DynamoDBDocumentClient, stored: RehearsalRecord, view: RehearsalView): Promise<void> {
  await db.send(new UpdateCommand({
    TableName: TABLE_ARTIFACTS,
    Key: keyByKey(stored.idempotencyKey),
    ConditionExpression: 'rehearsalId = :id AND #state <> :terminal',
    UpdateExpression: 'SET #state = :state, #ready = :ready, #watch = :watch, #finished = :finished, updatedAt = :at',
    ExpressionAttributeNames: { '#state': 'state', '#ready': 'ready', '#watch': 'watchUrl', '#finished': 'finishedAt' },
    ExpressionAttributeValues: { ':id': view.id, ':terminal': 'finished', ':state': view.state, ':ready': view.ready, ':watch': view.watchUrl, ':finished': view.finishedAt, ':at': new Date().toISOString() },
  })).catch(() => undefined);
}

function viewPayload(view: RehearsalView, stored: RehearsalRecord | null) {
  // The watch URL is shown, but `ready` gates whether a worker may treat it
  // as the verified Unlisted rehearsal link.
  return {
    rehearsal: {
      id: view.id,
      idempotencyKey: view.idempotencyKey || stored?.idempotencyKey || '',
      title: view.title,
      scheduledStart: view.scheduledStart,
      zoomMeetingId: view.zoomMeetingId,
      zoomJoinUrl: view.zoomJoinUrl,
      privacy: view.privacy,
      providerPrivacy: view.providerPrivacy,
      state: view.state,
      providerReady: view.providerReady,
      ready: view.ready,
      zoomLivestreamConfigured: view.zoomLivestreamConfigured,
      watchUrl: view.watchUrl,
      watchReady: view.ready ? view.watchUrl : null,
      studioUrl: view.studioUrl,
      thumbnailSet: view.thumbnailSet,
      thumbnail: view.thumbnail,
      preparedAt: view.preparedAt,
      startedAt: view.startedAt,
      liveAt: view.liveAt,
      finishedAt: view.finishedAt,
      attempts: view.attempts,
      lastError: view.lastError,
      createdAt: view.createdAt,
      updatedAt: view.updatedAt,
    },
    stored: stored ? { idempotencyKey: stored.idempotencyKey, rehearsalId: stored.rehearsalId, scheduledStart: stored.scheduledStart, watchUrl: stored.watchUrl, finishedAt: stored.finishedAt } : null,
    ...(view.replayed !== undefined ? {} : {}),
  };
}

function invalid(message: string, code = 'invalid_rehearsal') {
  return json(400, { error: message, code });
}

function siteFailure(error: unknown) {
  if (error instanceof SiteError) {
    if (error.code === 'site-not-ready' || error.code === 'credential-not-configured') return json(409, { error: error.message, code: error.code });
    if (error.code === 'credential-expired' || error.code === 'site-auth' || error.code === 'site-forbidden') return json(502, { error: error.message, code: error.code });
    const retryable = error.retryable ? 502 : 400;
    return json(retryable, { error: error.message, code: error.code });
  }
  console.error('rehearsal route failed', { error: (error as Error)?.name });
  return json(500, { error: 'DataOps could not reach the rehearsal service.', code: 'internal' });
}

function cleanTitle(raw: unknown): string | null {
  const title = String(raw ?? 'DataOps livestream rehearsal test').trim().replace(/[<>]/g, '').slice(0, 200) || 'DataOps livestream rehearsal test';
  if (!TEST_TOKEN.test(title)) return null;
  return title;
}

export async function handleLivestreamRehearsalRoutes(event: LambdaEvent, db: DynamoDBDocumentClient): Promise<LambdaResponse | null> {
  const path = event.path || '';
  const itemMatch = /^\/api\/livestream-rehearsals\/([^/]+)(\/finish)?\/?$/.exec(path);
  const collection = /^\/api\/livestream-rehearsals\/?$/.test(path);
  if (!collection && !itemMatch) return null;
  const method = event.httpMethod || 'GET';
  if (!['GET', 'POST'].includes(method)) return json(405, { error: 'Method not allowed' });
  const resolved = await resolveInteractiveActor(db, event, method === 'GET' ? 'work-read' : 'work-write');
  if (!resolved.ok) return resolved.response;

  if (collection && method === 'POST') {
    const body = parseJsonObjectBody(event.body);
    if (!body) return json(400, { error: 'Invalid JSON' });
    if (body.privacy !== undefined) return invalid('Rehearsals are always Unlisted; do not send privacy.');
    const idempotencyKey = String(body.idempotency_key ?? body.idempotencyKey ?? '').trim();
    if (!REHEARSAL_KEY_PATTERN.test(idempotencyKey)) return invalid('idempotency_key must match [A-Za-z0-9:._-]{1,128}; reuse it for a safe retry.');
    const scheduledStart = String(body.scheduled_start ?? body.scheduledStart ?? '');
    const when = Date.parse(scheduledStart);
    if (!scheduledStart || !Number.isFinite(when)) return invalid('scheduled_start must be ISO8601.');
    if (when <= Date.now()) return json(409, { error: 'scheduled_start must be in the future.', code: 'rehearsal-past' });
    const title = cleanTitle(body.title);
    if (!title) return invalid("title must contain 'test' (rehearsals are tests only).");
    const zoomRaw = body.zoom_meeting_id ?? body.zoomMeetingId;
    const zoomMeetingId = zoomRaw === undefined || zoomRaw === null || zoomRaw === '' ? null : String(zoomRaw).replace(/[\s-]/g, '');
    if (zoomMeetingId && !ZOOM_ID.test(zoomMeetingId)) return invalid('zoom_meeting_id must be a 9-12 digit Zoom meeting id.');
    try {
      const { rehearsal, replayed } = await createWebsiteRehearsal({ idempotencyKey, scheduledStart: new Date(when).toISOString(), title, zoomMeetingId });
      const stored = await storeRecord(db, rehearsal, { idempotencyKey, title, zoomMeetingId });
      return json(200, { ...viewPayload(rehearsal, stored), replayed });
    } catch (error) { return siteFailure(error); }
  }

  const finishing = Boolean(itemMatch?.[2]);
  if (!itemMatch || method !== (finishing ? 'POST' : 'GET')) {
    return json(405, { error: 'Method not allowed' });
  }

  let ref: string;
  try { ref = decodeURIComponent(itemMatch[1]); }
  catch { return invalid('Invalid rehearsal reference.'); }
  if (!REHEARSAL_KEY_PATTERN.test(ref)) return invalid('Invalid rehearsal reference.');

  try {
    const stored = await resolveRehearsal(db, ref);
    if (!stored) return json(404, { error: 'Unknown rehearsal.', code: 'not_found' });
    const rehearsal = await getWebsiteRehearsal(stored.rehearsalId);
    // The website owns the current state. A completed rehearsal can be returned
    // directly, even when the local cache predates its finish.
    if (rehearsal.state === 'finished') {
      return json(200, viewPayload(rehearsal, stored));
    }
    if (finishing) {
      const finished = await finishWebsiteRehearsal(stored.rehearsalId);
      await touchRecord(db, stored, finished);
      return json(200, viewPayload(finished, await loadByKey(db, stored.idempotencyKey)));
    }
    await touchRecord(db, stored, rehearsal);
    return json(200, viewPayload(rehearsal, stored));
  } catch (error) {
    if (error instanceof SiteError && (error.status === 404 || error.code === 'site-not-found')) {
      return json(404, { error: 'Unknown rehearsal.', code: 'not_found' });
    }
    return siteFailure(error);
  }
}
