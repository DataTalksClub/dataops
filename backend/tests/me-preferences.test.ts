import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { handler } from '../src/handler';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createUserWithId, getUser } from '../src/db/users';
import type { LambdaResponse } from '../src/types';

const ALEXEY = '00000000-0000-0000-0000-00000000pref';
const OTHER = '00000000-0000-0000-0000-0000000other';

function invoke(method: string, body?: unknown, userId = ALEXEY): Promise<LambdaResponse> {
  return handler({
    httpMethod: method,
    path: '/api/me/preferences',
    body: body === undefined ? null : JSON.stringify(body),
    headers: { 'x-user-id': userId },
  }, {});
}

describe('API: /api/me/preferences', () => {
  let client: DynamoDBDocumentClient;

  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, ALEXEY, { name: 'Alexey', email: 'alexey@example.com', role: 'admin' });
    await createUserWithId(client, OTHER, { name: 'Other', email: 'other@example.com', role: 'operator' });
  });

  after(async () => {
    await stopLocal();
  });

  it('returns the defaults before anything is saved', async () => {
    const res = await invoke('GET');
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(res.body), { preferences: { 'contentQueue.showCollapsed': true, 'contentQueue.view': 'needs-you' } });
  });

  it('saves a preference on the person\'s own user record', async () => {
    const res = await invoke('PATCH', { 'contentQueue.showCollapsed': false });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(res.body), { preferences: { 'contentQueue.showCollapsed': false, 'contentQueue.view': 'needs-you' } });
    assert.deepStrictEqual((await getUser(client, ALEXEY))?.preferences, { 'contentQueue.showCollapsed': false });
    const again = await invoke('GET');
    assert.strictEqual(JSON.parse(again.body).preferences['contentQueue.showCollapsed'], false);
    // Someone else's default is untouched.
    const other = await invoke('GET', undefined, OTHER);
    assert.strictEqual(JSON.parse(other.body).preferences['contentQueue.showCollapsed'], true);
  });

  it('saves a choice from its list', async () => {
    const res = await invoke('PATCH', { 'contentQueue.view': 'all' });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(JSON.parse(res.body).preferences['contentQueue.view'], 'all');
    const outside = await invoke('PATCH', { 'contentQueue.view': 'mine' });
    assert.strictEqual(outside.statusCode, 400);
    assert.match(JSON.parse(outside.body).error, /must be one of needs-you, all/);
  });

  it('refuses unknown keys and wrong types', async () => {
    const unknown = await invoke('PATCH', { 'contentQueue.theme': 'dark' });
    assert.strictEqual(unknown.statusCode, 400);
    assert.match(JSON.parse(unknown.body).error, /not a known preference/);
    const wrong = await invoke('PATCH', { 'contentQueue.showCollapsed': 'no' });
    assert.strictEqual(wrong.statusCode, 400);
    assert.match(JSON.parse(wrong.body).error, /must be a boolean/);
    const empty = await invoke('PATCH', {});
    assert.strictEqual(empty.statusCode, 400);
  });

  it('allows only GET and PATCH', async () => {
    const res = await invoke('DELETE');
    assert.strictEqual(res.statusCode, 405);
  });
});
