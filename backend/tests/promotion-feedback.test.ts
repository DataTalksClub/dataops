import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_CARDS, TABLE_MARKETING, TABLE_TEMPLATES, TABLE_USERS } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { requestQuotes, type PromoFeedback } from '../src/promotion/feedback';
import { addDays, berlinToday, type PromoUnit } from '../src/promotion/model';

const today = berlinToday();
const mira = { 'x-user-id': 'mira' };

describe('requestQuotes', () => {
  it('reads the inline comments the desk writes into a change request', () => {
    const body = '> Join us live\n> on Thursday\nToo flat, lead with the guest\n\n> 17:00 CET\n\nShorter overall, please.';
    assert.deepEqual(requestQuotes(body), [
      { text: 'Join us live\non Thursday', comment: 'Too flat, lead with the guest' },
      { text: '17:00 CET' },
    ]);
    assert.deepEqual(requestQuotes('Just make it shorter.'), []);
  });
});

describe('Promotion feedback log', () => {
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
        PK: 'CARD#f1', SK: 'CARD#f1', id: 'f1', version: 1, title: 'LLM evals webinar', status: 'active', stage: 'preparation',
        anchorDate: addDays(today, 20), taskCount: 0, openTaskCount: 0, templateId: 'tpl-webinar', templateVersion: 1,
        templateDefinitionSnapshot: { taskRefs: [] }, selectedOptionalGroups: [],
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }));
    for (const [id, email, role] of [['mira', 'mira@example.com', 'operator'], ['alexey', 'alexey@datatalks.club', 'admin']]) {
      await client.send(new PutCommand({ TableName: TABLE_USERS, Item: { PK: `USER#${id}`, SK: `USER#${id}`, id, email, role, disabled: false } }));
    }
  });

  after(async () => {
    await stopLocal();
  });

  async function call(method: string, suffix: string, body?: unknown, headers?: Record<string, string>) {
    const [path, search] = suffix.split('?');
    const res = await handlePromotionRoutes(`/api/promotion${path}`, method, {
      httpMethod: method,
      path: `/api/promotion${path}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers,
      queryStringParameters: search ? Object.fromEntries(new URLSearchParams(search)) : undefined,
    }, client, null);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  const feedback = async (query = '') => {
    const res = await call('GET', `/feedback${query ? `?${query}` : ''}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body as { entries: PromoFeedback[]; nextCursor: string | null };
  };

  it('logs every review event with the copy it was about, and keeps it after the unit is deleted', async () => {
    let unit = (await call('POST', '/units', {
      occasionKey: 'card:f1', channel: 'alexey-social', title: 'Announcement', body: 'Draft by Mira', plannedDate: addDays(today, 12), format: 'post',
    }, mira)).body.unit as PromoUnit;
    const step = async (method: string, suffix: string, body: Record<string, unknown>, headers?: Record<string, string>) => {
      const res = await call(method, suffix, { version: unit.version, ...body }, headers);
      assert.ok(res.status < 300, JSON.stringify(res.body));
      unit = res.body.unit;
      return unit;
    };

    await step('POST', `/units/${unit.id}/comments`, { body: 'Is the date final?' }, mira);
    await step('POST', `/units/${unit.id}/request-changes`, { body: '> Draft by Mira\nToo generic\n\nAdd the guest name.' });
    await step('PATCH', `/units/${unit.id}`, { body: 'Rewrite by Mira' }, mira);
    await step('PATCH', `/units/${unit.id}`, { plannedTime: '10:00' }, mira);
    await step('PATCH', `/units/${unit.id}`, { body: 'Edited by the owner' });
    await step('POST', `/units/${unit.id}/approve`, { note: 'Good now' });
    await step('POST', `/units/${unit.id}/reopen`, {});
    await step('POST', `/units/${unit.id}/reject`, { note: 'Not for this campaign' });
    assert.equal(unit.comments?.at(-1)?.kind, 'rejection');
    await step('POST', `/units/${unit.id}/reopen`, {});
    assert.equal(unit.rejection, undefined);
    assert.equal(unit.comments?.at(-1)?.body, 'Not for this campaign', 'the rejection note stays on the thread');
    await step('POST', `/units/${unit.id}/restore`, { n: 1 });
    await step('POST', `/units/${unit.id}/approve`, {});
    assert.equal((await call('DELETE', `/units/${unit.id}?version=${unit.version}`)).status, 200);

    const { entries } = await feedback();
    const mine = entries.filter((entry) => entry.unitId === unit.id);
    assert.deepEqual(mine.map((entry) => entry.kind), [
      'comment', 'change-request', 'rewrite', 'edit', 'approval', 'reopen', 'rejection', 'reopen', 'restore', 'approval',
    ], 'a non-owner change that is not a rewrite (re-timing) is not feedback');

    const [comment, request, rewrite, edit, approval, , rejection, , restore, plain] = mine;
    assert.equal(comment.by, 'mira');
    assert.deepEqual(comment.copy, { n: 1, title: 'Announcement', body: 'Draft by Mira' });
    assert.equal(comment.channel, 'alexey-social');
    assert.equal(comment.account, 'alexey');
    assert.equal(comment.socialSetId, '188312');
    assert.equal(comment.format, 'post');
    assert.equal(comment.campaign, 'LLM evals webinar');
    assert.equal(comment.draftBy, 'mira');
    assert.deepEqual(comment.origin, { type: 'custom' });
    assert.deepEqual(request.quotes, [{ text: 'Draft by Mira', comment: 'Too generic' }]);
    assert.equal(request.statusBefore, 'draft');
    assert.equal(request.statusAfter, 'changes-requested');
    assert.equal(request.commentId, unit.comments?.find((item) => item.kind === 'change-request')?.id);
    assert.equal(rewrite.note, request.note);
    assert.deepEqual([rewrite.before?.body, rewrite.copy.body], ['Draft by Mira', 'Rewrite by Mira']);
    assert.deepEqual([edit.before?.body, edit.copy.body, edit.copy.n], ['Rewrite by Mira', 'Edited by the owner', 3]);
    assert.equal(approval.approvedAs, 'after-owner-edit');
    assert.equal(approval.note, 'Good now');
    assert.equal(approval.statusAfter, 'approved');
    assert.equal(rejection.note, 'Not for this campaign');
    assert.deepEqual([restore.restoredFrom, restore.copy.body, restore.before?.body], [1, 'Draft by Mira', 'Edited by the owner']);
    assert.equal(plain.approvedAs, 'after-owner-edit', 'the owner restored the copy, then approved it');

    assert.deepEqual((await feedback('kind=rejection,reopen')).entries.map((entry) => entry.kind), ['reopen', 'rejection', 'reopen']);
    assert.equal((await feedback('channel=dtc-x')).entries.length, 0);
    assert.equal((await feedback('by=mira')).entries.length, 2);
    assert.equal((await feedback(`until=${addDays(comment.at.slice(0, 10), -1)}`)).entries.length, 0);
    assert.equal((await feedback(`since=${comment.at}&until=${comment.at}`)).entries.length, 1);

    const first = await feedback('limit=4');
    assert.equal(first.entries.length, 4);
    assert.ok(first.nextCursor);
    const second = await feedback(`limit=4&cursor=${encodeURIComponent(first.nextCursor!)}`);
    const third = await feedback(`limit=4&cursor=${encodeURIComponent(second.nextCursor!)}`);
    assert.equal(third.nextCursor, null);
    assert.deepEqual([...first.entries, ...second.entries, ...third.entries].map((entry) => entry.id), mine.map((entry) => entry.id));

    assert.equal((await call('GET', '/feedback?kind=praise')).status, 400);
    assert.equal((await call('GET', '/feedback?since=yesterday')).status, 400);
  });
});
