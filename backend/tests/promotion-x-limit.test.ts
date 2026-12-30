import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getClient } from '../src/db/client';
import { addDays, berlinToday, type PromoUnit } from '../src/promotion/model';
import { getUnit, putUnit } from '../src/promotion/store';
import { openTypefully } from '../src/promotion/typefully';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';

test('DataOps rejects 281-character DTC singles on create and approval, and schedules valid threads and 280-character singles', async (t) => {
  const client = await getClient(await startLocal());
  t.after(stopLocal);
  await createTables(client);
  process.env.TYPEFULLY_API_KEY = 'test-key';
  t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

  const writes: Array<{ method: string; body: { publish_at?: string; platforms?: { x: { posts: Array<{ text: string }> } } } }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    writes.push({ method: String(init.method), body });
    const id = init.method === 'PATCH' ? Number(url.split('/').at(-1)) : 700 + writes.length;
    return Response.json({ id, status: body.publish_at ? 'scheduled' : 'draft', scheduled_date: body.publish_at });
  });

  async function request(method: string, suffix: string, payload: object) {
    const path = `/api/promotion${suffix}`;
    const res = await handlePromotionRoutes(path, method, {
      httpMethod: method, path, body: JSON.stringify(payload),
    }, client, openTypefully);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  const post = (suffix: string, payload: object) => request('POST', suffix, payload);
  const plannedDate = addDays(berlinToday(), 5);
  const occasionKey = 'standalone:x-limit-test';
  assert.equal((await request('PUT', `/occasions/${occasionKey}`, { title: 'X limit test', date: plannedDate })).status, 201);
  const input = { occasionKey, plannedDate, plannedTime: '15:00', title: 'Test X copy', channel: 'dtc-social' };
  const first = 'a'.repeat(140);
  const second = 'b'.repeat(140);
  const single = `${first} ${second}`;
  const atLimit = single.slice(0, 280);
  const thread = `LinkedIn\n${single}\n\nX thread 1\n${first}\n\nX thread 2\n${second}`;

  function assertRefused(res: Awaited<ReturnType<typeof post>>) {
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'x_post_too_long');
    assert.match(res.body.error, /280-character limit.*281 characters/);
  }

  assertRefused(await post('/units', { ...input, body: single }));
  const boundary = await post('/units', { ...input, body: atLimit });
  assert.equal(boundary.status, 201);
  const threaded = await post('/units', { ...input, body: thread });
  assert.equal(threaded.status, 201);

  const legacy: PromoUnit = { ...boundary.body.unit, body: single };
  await putUnit(client, { ...legacy, id: 'legacy-over-limit' });
  assertRefused(await post('/units/legacy-over-limit/approve', { version: legacy.version }));
  assert.equal((await getUnit(client, 'legacy-over-limit'))?.status, 'draft');
  assert.deepEqual(writes, []);

  for (const { body: { unit } } of [boundary, threaded]) {
    const scheduled = await post(`/units/${unit.id}/approve`, { version: unit.version });
    assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
    assert.equal(scheduled.body.unit.status, 'scheduled');
  }
  assert.deepEqual(writes.map(({ method }) => method), ['POST', 'PATCH', 'POST', 'PATCH']);
  assert.deepEqual(writes[1].body.platforms?.x.posts.map(({ text }) => text), [atLimit]);
  assert.deepEqual(writes[3].body.platforms?.x.posts.map(({ text }) => text), [first, second]);
});
