import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_CARDS, TABLE_TEMPLATES, TABLE_USERS } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { openTypefully } from '../src/promotion/typefully';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { addDays, berlinToday, type PromoUnit } from '../src/promotion/model';

const today = berlinToday();

describe('Promotion: Alexey\'s social posts keep all four platforms', () => {
  let client: DynamoDBDocumentClient;

  before(async () => {
    process.env.SKIP_AUTH = 'true';
    client = await getClient(await startLocal());
    await createTables(client);
    await client.send(new PutCommand({
      TableName: TABLE_TEMPLATES,
      Item: { PK: 'TEMPLATE#tpl-webinar', SK: 'TEMPLATE#tpl-webinar', id: 'tpl-webinar', type: 'webinar', name: 'Webinar', version: 1, taskDefinitions: [] },
    }));
    await client.send(new PutCommand({
      TableName: TABLE_CARDS,
      Item: {
        PK: 'CARD#w1', SK: 'CARD#w1', id: 'w1', version: 1, title: 'Card w1', status: 'active', stage: 'preparation',
        anchorDate: addDays(today, 20), taskCount: 0, openTaskCount: 0, templateId: 'tpl-webinar', templateVersion: 1,
        templateDefinitionSnapshot: { taskRefs: [] }, selectedOptionalGroups: [],
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }));
    await client.send(new PutCommand({
      TableName: TABLE_USERS,
      Item: { PK: 'USER#mira', SK: 'USER#mira', id: 'mira', email: 'mira@example.com', role: 'operator', disabled: false },
    }));
  });

  after(async () => {
    await stopLocal();
  });

  async function call(
    method: string,
    suffix: string,
    body?: unknown,
    headers?: Record<string, string>,
    typefully: typeof openTypefully | null = null,
  ) {
    const res = await handlePromotionRoutes(`/api/promotion${suffix}`, method, {
      httpMethod: method,
      path: `/api/promotion${suffix}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers,
    }, client, typefully);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  const draft = async (fields: Record<string, unknown> = {}) => (await call('POST', '/units', {
    occasionKey: 'card:w1', channel: 'alexey-social', title: 'Announcement', body: 'Draft copy', plannedDate: addDays(today, 12), ...fields,
  }));

  it('refuses an alexey-social unit with fewer than four platforms, and defaults to all four', async () => {
    const refused = await draft({ platforms: ['linkedin', 'x'] });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, 'invalid_platforms');
    assert.match(refused.body.error, /threads, substack/);
    const created = await draft();
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.unit.platforms, ['linkedin', 'x', 'threads', 'substack']);
    const patched = await call('PATCH', `/units/${created.body.unit.id}`, { version: created.body.unit.version, platforms: ['linkedin', 'x'] });
    assert.equal(patched.status, 400);
    assert.equal(patched.body.code, 'invalid_platforms');
  });

  async function managedDraft(t: { mock: { method: (...args: any[]) => any }; after: (fn: () => void) => void }, remoteStatus: string) {
    const originalKey = process.env.TYPEFULLY_API_KEY;
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => {
      if (originalKey === undefined) delete process.env.TYPEFULLY_API_KEY;
      else process.env.TYPEFULLY_API_KEY = originalKey;
    });
    const requests: { method: string; url: string; payload: Record<string, any> }[] = [];
    const held = Object.fromEntries(['linkedin', 'x', 'threads', 'substack'].map((name) => [name, { enabled: true, posts: [{ text: 'Draft copy' }] }]));
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const payload = JSON.parse(String(init.body || '{}'));
      requests.push({ method: init.method!, url, payload });
      if (init.method === 'POST') return Response.json({ id: 8201, status: 'draft', scheduled_date: null });
      if (init.method === 'GET') return Response.json({ id: 8201, status: remoteStatus, scheduled_date: null, platforms: held });
      return Response.json({ id: 8201, status: payload.publish_at ? 'scheduled' : 'draft', scheduled_date: payload.publish_at ?? null });
    });
    const created = (await draft({ plannedDate: '2090-07-12', plannedTime: '09:00' })).body.unit as PromoUnit;
    const scheduled = (await call('POST', `/units/${created.id}/approve`, { version: created.version }, undefined, openTypefully)).body.unit as PromoUnit;
    const reopened = (await call('POST', `/units/${created.id}/reopen`, { version: scheduled.version }, undefined, openTypefully)).body.unit as PromoUnit;
    requests.length = 0;
    return { reopened, requests };
  }

  it('patches the unpublished draft when the platforms of a managed unit change, without scheduling it', async (t) => {
    const { reopened, requests } = await managedDraft(t, 'draft');
    const res = await call('PATCH', `/units/${reopened.id}`, {
      version: reopened.version, platforms: ['linkedin', 'x', 'threads', 'substack', 'bluesky'],
    }, undefined, openTypefully);
    assert.equal(res.status, 200);
    const patch = requests.find(({ method }) => method === 'PATCH');
    assert.ok(patch, 'the draft was patched');
    assert.equal(patch.payload.publish_at, null);
    assert.deepEqual(patch.payload.platforms.bluesky, { enabled: true, posts: [{ text: 'Draft copy' }] });
    assert.ok(!requests.some(({ method }) => method === 'DELETE' || method === 'POST'));
    assert.equal(res.body.unit.status, 'draft');
  });

  it('never writes to a draft Typefully has already published', async (t) => {
    const { reopened, requests } = await managedDraft(t, 'published');
    const res = await call('PATCH', `/units/${reopened.id}`, {
      version: reopened.version, platforms: ['linkedin', 'x', 'threads', 'substack', 'bluesky'],
    }, undefined, openTypefully);
    assert.equal(res.status, 200);
    assert.deepEqual(requests.map(({ method }) => method), ['GET']);
  });

  it('does not mint an approval for edited copy: the managed draft gets the words but stays unscheduled', async (t) => {
    const originalKey = process.env.TYPEFULLY_API_KEY;
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => {
      if (originalKey === undefined) delete process.env.TYPEFULLY_API_KEY;
      else process.env.TYPEFULLY_API_KEY = originalKey;
    });
    const requests: { method: string; payload: Record<string, any> }[] = [];
    const held = Object.fromEntries(['linkedin', 'x', 'threads', 'substack'].map((name) => [name, { enabled: true, posts: [{ text: 'Draft copy' }] }]));
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const payload = JSON.parse(String(init.body || '{}'));
      requests.push({ method: init.method!, payload });
      if (init.method === 'POST') return Response.json({ id: 8202, status: 'draft', scheduled_date: null });
      if (init.method === 'GET') return Response.json({ id: 8202, status: 'draft', scheduled_date: null, platforms: held });
      return Response.json({ id: 8202, status: payload.publish_at ? 'scheduled' : 'draft', scheduled_date: payload.publish_at ?? null });
    });
    const created = (await draft({ plannedDate: '2090-07-13', plannedTime: '09:00' })).body.unit as PromoUnit;
    const approved = (await call('POST', `/units/${created.id}/approve`, { version: created.version, approval: 'human', approvedBy: 'alexey' }, undefined, openTypefully)).body.unit as PromoUnit;
    assert.equal(approved.approvalMark, 'human');
    requests.length = 0;

    const edited = await call('PATCH', `/units/${approved.id}`, {
      version: approved.version, body: 'Corrected copy', blockedBy: 'waiting for the speaker',
    }, undefined, openTypefully);
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.unit.status, 'draft');
    assert.equal(edited.body.unit.approval, undefined);
    assert.equal(edited.body.unit.approvalMark, 'none');
    assert.equal(edited.body.unit.typefully.draftId, '8202');
    const writes = requests.filter(({ method }) => method === 'PATCH');
    assert.ok(writes.length, 'the corrected copy reached the draft');
    assert.ok(writes.every(({ payload }) => !payload.publish_at), 'nothing was scheduled');
    assert.equal(writes[0].payload.platforms.linkedin.posts[0].text, 'Corrected copy');
    const reread = (await call('GET', `/units/${approved.id}`)).body.unit as PromoUnit;
    assert.equal(reread.approvalMark, 'none');
  });
});
