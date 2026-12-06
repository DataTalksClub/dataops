import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_CARDS, TABLE_TEMPLATES } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { addDays, berlinToday, type PromoUnit } from '../src/promotion/model';

const today = berlinToday();

describe('Promotion copy-bank corrections', () => {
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
        PK: 'CARD#c1', SK: 'CARD#c1', id: 'c1', version: 1, title: 'Card c1', status: 'active', stage: 'preparation',
        anchorDate: addDays(today, 20), taskCount: 0, openTaskCount: 0, templateId: 'tpl-webinar', templateVersion: 1,
        templateDefinitionSnapshot: { taskRefs: [] }, selectedOptionalGroups: [],
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }));
  });

  after(async () => {
    await stopLocal();
  });

  async function call(method: string, suffix: string, body?: unknown, query?: Record<string, string>) {
    const res = await handlePromotionRoutes(`/api/promotion${suffix}`, method, {
      httpMethod: method,
      path: `/api/promotion${suffix}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      queryStringParameters: query,
    }, client, null);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  it('adds, lists, updates, and deletes per-post corrections without disturbing approval or copy versions', async () => {
    const created = await call('POST', '/units', {
      occasionKey: 'card:c1',
      channel: 'alexey-social',
      title: 'MDE live sessions',
      body: 'Final approved copy without clock times.',
      plannedDate: addDays(today, 12),
      approval: 'human',
      approvalRef: 't177u',
    });
    assert.equal(created.status, 201);
    const unit = created.body.unit as PromoUnit;
    assert.equal(unit.status, 'approved');
    assert.equal(unit.versions.length, 1);

    const added = await call('POST', `/units/${unit.id.slice(0, 8)}/corrections`, {
      rejectedCopy: 'Draft with 17:00 CET clock times on every bullet.',
      comment: 'Do not include clock times in event lists.',
      approvedCopy: 'Final approved copy without clock times.',
      version: unit.version,
    });
    assert.equal(added.status, 201);
    const correction = added.body.correction;
    const afterAdd = added.body.unit as PromoUnit;
    assert.equal(afterAdd.status, 'approved');
    assert.equal(afterAdd.approvalMark, 'human');
    assert.equal(afterAdd.versions.length, 1);
    assert.equal(afterAdd.corrections?.length, 1);
    assert.equal(correction.rejectedCopy, 'Draft with 17:00 CET clock times on every bullet.');
    assert.equal(correction.comment, 'Do not include clock times in event lists.');
    assert.equal(correction.approvedCopy, 'Final approved copy without clock times.');

    const listUnit = await call('GET', `/units/${unit.id}/corrections`);
    assert.equal(listUnit.status, 200);
    assert.equal(listUnit.body.corrections.length, 1);

    const listAll = await call('GET', '/corrections', undefined, { channel: 'alexey-social', approval: 'human' });
    assert.equal(listAll.status, 200);
    assert.equal(listAll.body.corrections.length, 1);
    assert.equal(listAll.body.corrections[0].unitId, unit.id);
    assert.equal(listAll.body.corrections[0].correction.id, correction.id);

    const edited = await call('PATCH', `/units/${unit.id}/corrections/${correction.id.slice(0, 8)}`, {
      comment: 'No clock times in event lists; keep dates simple.',
      version: afterAdd.version,
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.correction.comment, 'No clock times in event lists; keep dates simple.');
    assert.equal(edited.body.unit.status, 'approved');

    const bad = await call('POST', `/units/${unit.id}/corrections`, {
      rejectedCopy: 'Only rejected text',
      comment: '   ',
    });
    assert.equal(bad.status, 400);

    const removed = await call('DELETE', `/units/${unit.id}/corrections/${correction.id}`, undefined, {
      version: String(edited.body.unit.version),
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.deleted, correction.id);
    assert.equal(removed.body.unit.corrections, undefined);
    assert.equal(removed.body.unit.status, 'approved');
  });
});
