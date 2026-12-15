import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_ARTIFACTS } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handleLivestreamRehearsalRoutes } from '../src/routes/livestreamRehearsals';
import { sanitizeRehearsal } from '../src/livestream/rehearsals';
import { setSiteTransportForTests, SITE_LIVESTREAM_CREDENTIAL_SECRET, SiteError } from '../src/sitePublish/siteClient';

const TOKEN = 'synthetic-rehearsal-token-must-not-leak';
const REHEARSAL_ID = '11111111-1111-4111-8111-111111111111';
const FUTURE = new Date(Date.now() + 3 * 3600_1000).toISOString();
const WATCH = 'https://www.youtube.com/watch?v=abcDEF12345';
const FINISHED_AT = '2026-01-02T03:04:05.000Z';

let db: DynamoDBDocumentClient;
const site = {
  requests: [] as Array<{ method: string; path: string; auth?: string; body?: any }>,
  status: 200,
  rehearsal: null as Record<string, unknown> | null,
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const headers = init?.headers as Record<string, string>;
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  site.requests.push({ method: init?.method || 'GET', path: url.pathname, auth: headers?.Authorization, body });
  assert.equal(url.origin, 'https://datatalks.club');
  if (site.status !== 200) return reply(site.status, { error: { code: 'x' } });
  const rehearsal = {
    id: REHEARSAL_ID, idempotency_key: body?.idempotency_key ?? 'k', title: body?.title ?? 'DataOps livestream rehearsal test',
    scheduled_start: body?.scheduled_start ?? FUTURE, zoom_meeting_id: body?.zoom_meeting_id ?? null,
    privacy: 'unlisted', provider_privacy: 'unlisted', state: 'waiting', provider_ready: false, ready: false,
    zoom_livestream_configured: false, watch_url: null, studio_url: null, thumbnail_set: false,
    thumbnail: { set: false, error: null }, attempts: 0, last_error: null,
    ...(site.rehearsal ?? {}),
  };
  if (url.pathname === '/api/v1/admin/livestream-rehearsals' && (init?.method || 'GET') === 'POST') {
    return reply(200, { rehearsal, replayed: false });
  }
  if (url.pathname === `/api/v1/admin/livestream-rehearsals/${REHEARSAL_ID}` && (init?.method || 'GET') === 'GET') {
    return reply(200, { rehearsal });
  }
  if (url.pathname === `/api/v1/admin/livestream-rehearsals/${REHEARSAL_ID}/finish` && init?.method === 'POST') {
    site.rehearsal = { ...rehearsal, state: 'finished', finished_at: FINISHED_AT };
    return reply(200, { rehearsal: site.rehearsal });
  }
  return reply(404, { error: { code: 'not_found' } });
};

const call = (path: string, method: string, body?: unknown) =>
  handleLivestreamRehearsalRoutes({ path, httpMethod: method, headers: {}, body: body === undefined ? undefined : JSON.stringify(body) } as any, db);

before(async () => {
  Object.assign(process.env, { NODE_ENV: 'test', SKIP_AUTH: 'true' });
  db = await getClient(await startLocal()); await createTables(db);
});
after(async () => { setSiteTransportForTests(); await stopLocal(); });
beforeEach(() => {
  Object.assign(site, { requests: [], status: 200, rehearsal: null });
  setSiteTransportForTests({
    fetch: fakeFetch,
    credential: async (secret) => {
      assert.equal(secret, SITE_LIVESTREAM_CREDENTIAL_SECRET);
      return TOKEN;
    },
  });
});

test('Unlisted is a server-side invariant: public readbacks are refused', () => {
  assert.throws(() => sanitizeRehearsal({ rehearsal: { id: REHEARSAL_ID, privacy: 'public', state: 'waiting' } }), /Unlisted/);
  assert.throws(() => sanitizeRehearsal({ rehearsal: { id: REHEARSAL_ID, privacy: 'unlisted', provider_privacy: 'public', state: 'live' } }), /Unlisted/);
});

test('ready needs the same Unlisted broadcast with poster, Zoom and watch link', () => {
  const base = { id: REHEARSAL_ID, privacy: 'unlisted', provider_privacy: 'unlisted', state: 'prepared', provider_ready: true, zoom_livestream_configured: true, watch_url: WATCH, thumbnail_set: true, thumbnail: { set: true, error: null } };
  assert.equal(sanitizeRehearsal({ rehearsal: base }).ready, true);
  assert.equal(sanitizeRehearsal({ rehearsal: { ...base, thumbnail_set: false, thumbnail: { set: false } } }).ready, false, 'no poster, not ready');
  assert.equal(sanitizeRehearsal({ rehearsal: { ...base, provider_privacy: null } }).ready, false, 'unverified privacy, not ready');
  assert.equal(sanitizeRehearsal({ rehearsal: { ...base, watch_url: 'https://evil.example/watch?v=x' } }).watchUrl, null, 'off-host links are dropped');
});

test('create validates input, stores the reference, and reuses the key idempotently', async () => {
  assert.equal((await call('/api/livestream-rehearsals', 'POST', { scheduled_start: FUTURE, title: 'a live show' })).statusCode, 400, 'title without test is refused');
  assert.equal((await call('/api/livestream-rehearsals', 'POST', { idempotency_key: 'k1', scheduled_start: FUTURE, privacy: 'public' })).statusCode, 400, 'privacy is never accepted');
  assert.equal((await call('/api/livestream-rehearsals', 'POST', { idempotency_key: 'bad key!', scheduled_start: FUTURE })).statusCode, 400);
  assert.equal((await call('/api/livestream-rehearsals', 'POST', { idempotency_key: 'k1', scheduled_start: 'not-a-date' })).statusCode, 400);

  const first = await call('/api/livestream-rehearsals', 'POST', { idempotency_key: 'rehearsal.test.1', scheduled_start: FUTURE, title: 'DataOps rehearsal test one', zoom_meeting_id: '89788580407' });
  assert.equal(first.statusCode, 200, first.body);
  const firstBody = JSON.parse(first.body!);
  assert.equal(firstBody.rehearsal.id, REHEARSAL_ID);
  assert.equal(firstBody.rehearsal.privacy, 'unlisted');
  assert.equal(firstBody.rehearsal.zoomMeetingId, '89788580407');
  assert.equal(firstBody.rehearsal.zoomJoinUrl, 'https://zoom.us/j/89788580407');
  assert.equal(firstBody.stored.idempotencyKey, 'rehearsal.test.1');
  assert.ok(!first.body!.includes(TOKEN), 'no credential material leaks');
  const createCall = site.requests.find((request) => request.method === 'POST');
  assert.ok(createCall && !('privacy' in (createCall.body ?? {})), 'DataOps never sends privacy; the website hard-codes Unlisted');

  site.requests = [];
  const replay = await call('/api/livestream-rehearsals', 'POST', { idempotency_key: 'rehearsal.test.1', scheduled_start: FUTURE, title: 'DataOps rehearsal test one' });
  assert.equal(replay.statusCode, 200);
  assert.equal(JSON.parse(replay.body!).rehearsal.id, REHEARSAL_ID, 'same key returns the same rehearsal');
});

test('show by stable key is a read-only GET and gates the watch link on ready', async () => {
  await call('/api/livestream-rehearsals', 'POST', { idempotency_key: 'rehearsal.test.show', scheduled_start: FUTURE, title: 'DataOps rehearsal test show' });
  site.requests = [];
  site.rehearsal = { state: 'prepared', provider_ready: true, zoom_livestream_configured: true, watch_url: WATCH, thumbnail_set: true, thumbnail: { set: true, error: null } };
  const shown = await call('/api/livestream-rehearsals/rehearsal.test.show', 'GET');
  assert.equal(shown.statusCode, 200, shown.body);
  const body = JSON.parse(shown.body!);
  assert.equal(body.rehearsal.ready, true);
  assert.equal(body.rehearsal.watchReady, WATCH);
  assert.equal(body.rehearsal.scheduledStart, FUTURE);
  assert.ok(site.requests.length >= 1 && site.requests.every((request) => request.method === 'GET'), 'status polling never runs a provider write');

  site.rehearsal = { state: 'waiting', provider_ready: false, watch_url: WATCH, thumbnail_set: false, thumbnail: { set: false } };
  const pending = await call(`/api/livestream-rehearsals/${REHEARSAL_ID}`, 'GET');
  assert.equal(JSON.parse(pending.body!).rehearsal.watchReady, null, 'an unverified watch URL is never shown as ready');
});

test('finish by key or UUID preserves the same stored Unlisted replay', async () => {
  const key = 'rehearsal.test:finish_1';
  const path = '/api/livestream-rehearsals';
  const sitePath = `/api/v1/admin/livestream-rehearsals/${REHEARSAL_ID}`;
  site.rehearsal = { idempotency_key: key, watch_url: WATCH };
  const created = await call(path, 'POST', { idempotency_key: key, scheduled_start: FUTURE, title: 'DataOps rehearsal test finish' });
  assert.equal(created.statusCode, 200, created.body);
  site.requests = [];
  const finished = await call(`${path}/${encodeURIComponent(key)}/finish`, 'POST');
  assert.equal(finished.statusCode, 200, finished.body);
  const body = JSON.parse(finished.body!);
  assert.equal(body.rehearsal.id, REHEARSAL_ID);
  assert.equal(body.rehearsal.state, 'finished');
  assert.equal(body.rehearsal.watchUrl, WATCH);
  assert.equal(body.stored.rehearsalId, REHEARSAL_ID);
  assert.equal(body.stored.idempotencyKey, key);
  assert.equal(body.stored.finishedAt, FINISHED_AT);
  assert.equal(body.stored.watchUrl, WATCH);

  const readStored = () => db.send(new GetCommand({
    TableName: TABLE_ARTIFACTS,
    Key: { PK: `REHEARSAL#${key}`, SK: `REHEARSAL#${key}` },
    ConsistentRead: true,
  }));
  const beforeRetry = (await readStored()).Item;
  for (const ref of [REHEARSAL_ID, key]) {
    const retry = await call(`${path}/${ref}/finish`, 'POST');
    assert.equal(retry.statusCode, 200, retry.body);
    assert.deepEqual(JSON.parse(retry.body!), body);
  }
  assert.deepEqual((await readStored()).Item, beforeRetry);
  assert.deepEqual(site.requests.map(({ method, path }) => [method, path]), [
    ['GET', sitePath],
    ['POST', `${sitePath}/finish`],
    ['GET', sitePath],
    ['GET', sitePath],
  ]);
});

test('finish on an already completed website row leaves a stale local record untouched', async () => {
  const key = 'rehearsal.test.stale';
  const path = '/api/livestream-rehearsals';
  const created = await call(path, 'POST', { idempotency_key: key, scheduled_start: FUTURE });
  assert.equal(created.statusCode, 200, created.body);
  site.rehearsal = { idempotency_key: key, state: 'finished', finished_at: FINISHED_AT, watch_url: WATCH };
  site.requests = [];
  const result = await call(`${path}/${key}/finish`, 'POST');
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(JSON.parse(result.body!).rehearsal.finishedAt, FINISHED_AT);
  assert.equal(JSON.parse(result.body!).stored.finishedAt, null);
  assert.deepEqual(site.requests.map(({ method }) => method), ['GET']);
  const { Item } = await db.send(new GetCommand({
    TableName: TABLE_ARTIFACTS,
    Key: { PK: `REHEARSAL#${key}`, SK: `REHEARSAL#${key}` },
    ConsistentRead: true,
  }));
  assert.equal(Item?.state, 'waiting');
});

test('unknown references return the same not-found response without reaching the website', async () => {
  for (const ref of ['unknown:test.key', '22222222-2222-4222-8222-222222222222']) {
    const path = `/api/livestream-rehearsals/${encodeURIComponent(ref)}`;
    const shown = await call(path, 'GET');
    const finished = await call(`${path}/finish`, 'POST');
    assert.equal(shown.statusCode, 404);
    assert.equal(finished.statusCode, 404);
    assert.deepEqual(JSON.parse(finished.body!), { error: 'Unknown rehearsal.', code: 'not_found' });
    assert.equal(finished.body, shown.body);
  }
  assert.deepEqual(site.requests, []);
});
