import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { upsertTextTemplate } from '../src/db/textTemplates';
import { getClient } from '../src/db/client';
import { TABLE_CARDS, TABLE_MARKETING, TABLE_TEMPLATES } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { addDays, berlinToday, type PromoUnit } from '../src/promotion/model';

const today = berlinToday();

describe('Promotion approval marks (human / automatic / none)', () => {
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

  it('stores human, automatic, and none marks with approvedBy, approvedAt, and approvalRef, and filters /units', async () => {
    const humanRes = await call('POST', '/units', {
      occasionKey: 'card:w1', channel: 'alexey-linkedin', title: 'Human post', body: 'Human copy',
      plannedDate: addDays(today, 12), approval: 'human', approvalRef: 't168u',
    });
    assert.equal(humanRes.status, 201);
    const human = humanRes.body.unit as PromoUnit;
    assert.equal(human.status, 'approved');
    assert.equal(human.approval?.mode, 'manual');
    assert.equal(human.approval?.mark, 'human');
    assert.equal(human.approval?.ref, 't168u');
    assert.equal(human.approvalMark, 'human');
    assert.ok(human.approvedBy);
    assert.ok(human.approvedAt);
    assert.equal(human.approvalRef, 't168u');

    await upsertTextTemplate(client, {
      id: 'tpl-text', patch: { title: 'Auto template', body: 'Template copy' }, expectedVersion: 0, allowCreate: true, actorId: 'alexey',
    });
    const autoRes = await call('POST', '/units', {
      occasionKey: 'card:w1', channel: 'telegram', title: 'Auto template', body: 'Template copy',
      plannedDate: addDays(today, 13), origin: { type: 'template', ref: 'text-template:tpl-text' },
    });
    assert.equal(autoRes.status, 201);
    assert.equal(autoRes.body.unit.status, 'draft', 'no Standing score yet, so no automatic approval');
    assert.equal(autoRes.body.unit.approvalMark, 'none');
    const scoredRes = await call('POST', `/units/${autoRes.body.unit.id}/slop-score`, {
      version: autoRes.body.unit.version, score: 0.1,
    });
    const autoUnit = scoredRes.body.unit as PromoUnit;
    assert.equal(autoUnit.status, 'approved');
    assert.equal(autoUnit.approval?.mode, 'auto');
    assert.equal(autoUnit.approvalMark, 'automatic');

    const noneRes = await call('POST', '/units', {
      occasionKey: 'card:w1', channel: 'dtc-x', title: 'Draft post', body: 'Draft copy',
      plannedDate: addDays(today, 14),
    });
    assert.equal(noneRes.status, 201);
    const noneUnit = noneRes.body.unit as PromoUnit;
    assert.equal(noneUnit.status, 'draft');
    assert.equal(noneUnit.approval, undefined);
    assert.equal(noneUnit.approvalMark, 'none');
    assert.equal(noneUnit.approvedBy, undefined);
    assert.equal(noneUnit.approvedAt, undefined);
    assert.equal(noneUnit.approvalRef, undefined);

    // Legacy manual unit without explicit mark reads as none (no mass backfill).
    await client.send(new PutCommand({
      TableName: TABLE_MARKETING,
      Item: {
        PK: 'PROMO', SK: 'UNIT#legacy1', id: 'legacy1', occasionKey: 'card:w1', channel: 'dtc-linkedin',
        title: 'Legacy', body: 'Old copy', plannedDate: addDays(today, 15), status: 'approved',
        origin: { type: 'custom' }, approval: { mode: 'manual', by: 'orin', at: '2026-12-05T10:00:00.000Z' },
        versions: [{ n: 1, kind: 'draft', at: '2026-12-05T10:00:00.000Z', by: 'orin', body: 'Old copy' }],
        version: 1, createdAt: '2026-12-05T10:00:00.000Z', updatedAt: '2026-12-05T10:00:00.000Z',
        createdBy: 'orin', updatedBy: 'orin',
      },
    }));

    const listHuman = await call('GET', '/units', undefined, { approval: 'human' });
    assert.deepEqual(listHuman.body.units.map((u: PromoUnit) => u.id), [human.id]);

    const listAuto = await call('GET', '/units', undefined, { approval: 'automatic' });
    assert.deepEqual(listAuto.body.units.map((u: PromoUnit) => u.id), [autoUnit.id]);

    const listNone = await call('GET', '/units', undefined, { approval: 'none' });
    assert.deepEqual(listNone.body.units.map((u: PromoUnit) => u.id).sort(), [noneUnit.id, 'legacy1'].sort());
  });

  it('clears approval mark on copy change and restores it on re-approval; update sets automatic with mode=auto', async () => {
    const created = (await call('POST', '/units', {
      occasionKey: 'card:w1', channel: 'alexey-linkedin', title: 'Post', body: 'V1 copy',
      plannedDate: addDays(today, 12), approval: 'human', approvalRef: 't168u',
    })).body.unit as PromoUnit;
    assert.equal(created.approvalMark, 'human');
    assert.equal(created.approvalRef, 't168u');

    const edited = (await call('PATCH', `/units/${created.id}`, {
      version: created.version, body: 'V2 copy',
    })).body.unit as PromoUnit;
    assert.equal(edited.status, 'draft');
    assert.equal(edited.approval, undefined);
    assert.equal(edited.approvalMark, 'none');
    assert.equal(edited.approvedBy, undefined);
    assert.equal(edited.approvedAt, undefined);
    assert.equal(edited.approvalRef, undefined);

    const reapproved = (await call('POST', `/units/${edited.id}/approve`, {
      version: edited.version, approval: 'human', approvalRef: 't170u',
    })).body.unit as PromoUnit;
    assert.equal(reapproved.status, 'approved');
    assert.equal(reapproved.approvalMark, 'human');
    assert.equal(reapproved.approval?.mode, 'manual');
    assert.equal(reapproved.approvalRef, 't170u');

    const refusedAuto = await call('PATCH', `/units/${reapproved.id}`, {
      version: reapproved.version, approval: 'automatic', approvalRef: 't3447u',
    });
    assert.equal(refusedAuto.status, 409);
    assert.equal(refusedAuto.body.code, 'automatic_approval_blocked');
    const switchedAuto = reapproved;

    const cleared = (await call('PATCH', `/units/${switchedAuto.id}`, {
      version: switchedAuto.version, approval: 'none',
    })).body.unit as PromoUnit;
    assert.equal(cleared.status, 'draft');
    assert.equal(cleared.approvalMark, 'none');
    assert.equal(cleared.approvalRef, undefined);

    const byPrefix = await call('GET', `/units/${created.id.slice(0, 8)}`);
    assert.equal(byPrefix.status, 200);
    assert.equal(byPrefix.body.unit.id, created.id);
  });
});
