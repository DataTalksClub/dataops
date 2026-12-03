import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_CARDS, TABLE_MARKETING, TABLE_TEMPLATES, TABLE_USERS } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { addDays, berlinToday, type PromoUnit, type PromoUnitVersion } from '../src/promotion/model';

const today = berlinToday();

describe('Promotion unit versions', () => {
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

  async function call(method: string, suffix: string, body?: unknown, headers?: Record<string, string>) {
    const res = await handlePromotionRoutes(`/api/promotion${suffix}`, method, {
      httpMethod: method,
      path: `/api/promotion${suffix}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers,
    }, client, null);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  const kinds = (unit: PromoUnit) => unit.versions.map((entry: PromoUnitVersion) => `${entry.n}:${entry.kind}`);

  it("labels the requester's own edit during an open change request as an edit, not Mira's rewrite", async () => {
    const created = (await call('POST', '/units', {
      occasionKey: 'card:w1', channel: 'alexey-linkedin', title: 'Own edit', body: 'Draft copy', plannedDate: addDays(today, 11),
    })).body.unit as PromoUnit;
    const requested = (await call('POST', `/units/${created.id}/request-changes`, { version: created.version, body: 'Fix the hook' })).body.unit;
    const own = (await call('PATCH', `/units/${created.id}`, { version: requested.version, body: 'I fixed it myself' })).body.unit;
    assert.deepEqual(kinds(own), ['1:draft', '2:edit']);
    assert.equal(own.versions[1].note, undefined);
  });

  it('records draft, rewrite, edit and restore versions, and restores through the copy rules', async () => {
    const created = (await call('POST', '/units', {
      occasionKey: 'card:w1', channel: 'alexey-linkedin', title: 'Announcement', body: 'First copy', plannedDate: addDays(today, 10),
    })).body.unit as PromoUnit;
    assert.deepEqual(kinds(created), ['1:draft']);
    assert.equal(created.versions[0].body, 'First copy');

    const requested = (await call('POST', `/units/${created.id}/request-changes`, { version: created.version, body: 'Shorter hook' })).body.unit;
    assert.deepEqual(kinds(requested), ['1:draft'], 'a request does not change the copy');

    const revised = (await call('PATCH', `/units/${created.id}`, { version: requested.version, body: 'Second copy' }, { 'x-user-id': 'mira' })).body.unit;
    assert.equal(revised.status, 'draft');
    assert.deepEqual(kinds(revised), ['1:draft', '2:rewrite']);
    assert.equal(revised.versions[1].note, 'Shorter hook');
    assert.equal(revised.versions[1].by, 'mira');

    const retimed = (await call('PATCH', `/units/${created.id}`, { version: revised.version, plannedTime: '09:00' })).body.unit;
    assert.deepEqual(kinds(retimed), ['1:draft', '2:rewrite'], 'a change that keeps the body adds no version');

    const approved = (await call('POST', `/units/${created.id}/approve`, { version: retimed.version })).body.unit;
    const edited = (await call('PATCH', `/units/${created.id}`, { version: approved.version, body: 'Third copy' })).body.unit;
    assert.deepEqual(kinds(edited), ['1:draft', '2:rewrite', '3:edit']);
    assert.equal(edited.status, 'draft', 'a changed body withdraws approval');

    assert.equal((await call('POST', `/units/${created.id}/restore`, { n: 9 })).body.code, 'unknown_version');
    assert.equal((await call('POST', `/units/${created.id}/restore`, { n: 3 })).body.code, 'already_current');
    assert.equal((await call('POST', `/units/${created.id}/restore`, { n: 1, version: 1 })).body.code, 'version_conflict');

    const restored = await call('POST', `/units/${created.id}/restore`, { n: 1 });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.unit.body, 'First copy');
    assert.deepEqual(kinds(restored.body.unit), ['1:draft', '2:rewrite', '3:edit', '4:restore']);
    assert.equal(restored.body.unit.versions[3].from, 1);
    const fetched = (await call('GET', `/units/${created.id}`)).body.unit;
    assert.deepEqual(fetched.versions, restored.body.unit.versions);
  });

  it('serves a unit stored before history as one version, and keeps a revised request as two', async () => {
    const base = {
      PK: 'PROMO', occasionKey: 'card:w1', channel: 'alexey-x', title: 'Old', plannedDate: addDays(today, 5), origin: { type: 'custom' },
      version: 3, createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-02T10:00:00.000Z', createdBy: 'mira', updatedBy: 'mira',
    };
    await client.send(new PutCommand({ TableName: TABLE_MARKETING, Item: { ...base, SK: 'UNIT#old-1', id: 'old-1', body: 'Only copy', status: 'draft' } }));
    await client.send(new PutCommand({
      TableName: TABLE_MARKETING,
      Item: {
        ...base, SK: 'UNIT#old-2', id: 'old-2', body: 'New copy', status: 'draft',
        changeRequest: { by: 'alexey', at: '2026-11-01T12:00:00.000Z', body: 'Fix it', previous: { title: 'Old', body: 'Old copy' }, revisedAt: '2026-11-02T10:00:00.000Z', revisedBy: 'mira' },
      },
    }));
    const one = (await call('GET', '/units/old-1')).body.unit;
    assert.deepEqual(one.versions, [{ n: 1, kind: 'draft', at: base.createdAt, by: 'mira', body: 'Only copy' }]);
    const two = (await call('GET', '/units/old-2')).body.unit;
    assert.deepEqual(kinds(two), ['1:draft', '2:rewrite']);
    assert.equal(two.versions[0].body, 'Old copy');
    assert.equal(two.versions[1].note, 'Fix it');

    const edited = (await call('PATCH', '/units/old-1', { version: 3, body: 'Edited copy' })).body.unit;
    assert.deepEqual(kinds(edited), ['1:draft', '2:edit'], 'the first write stores the reconstructed history');
  });
});
