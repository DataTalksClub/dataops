import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_CARDS, TABLE_MARKETING, TABLE_TEMPLATES, TABLE_USERS } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handlePromotionRoutes } from '../src/routes/promotion';
import type { PromoFeedback } from '../src/promotion/feedback';
import { addDays, berlinToday } from '../src/promotion/model';

const today = berlinToday();
const mira = { 'x-user-id': 'mira' };

describe('Promotion feedback backfill (one-off)', () => {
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

  it('backfills the feedback older units hold, once', async () => {
    const at = (minute: number) => `2026-11-20T10:${String(minute).padStart(2, '0')}:00.000Z`;
    await client.send(new PutCommand({
      TableName: TABLE_MARKETING,
      Item: {
        PK: 'PROMO', SK: 'UNIT#legacy', id: 'legacy', occasionKey: 'card:f1', channel: 'dtc-linkedin', title: 'Old post',
        body: 'Owner copy', plannedDate: '2026-11-25', status: 'approved', origin: { type: 'custom' },
        approval: { mode: 'manual', by: 'alexey', at: at(9), note: 'ok' },
        changeRequest: { by: 'alexey', at: at(2), body: 'Shorter', previous: { title: 'Old post', body: 'First copy' }, withdrawnAt: at(5), withdrawnBy: 'alexey' },
        comments: [
          { id: 'c1', by: 'mira', at: at(1), body: 'First pass' },
          { id: 'c2', by: 'alexey', at: at(2), body: 'Shorter', kind: 'change-request' },
        ],
        versions: [
          { n: 1, kind: 'draft', at: at(0), by: 'mira', body: 'First copy' },
          { n: 2, kind: 'rewrite', at: at(3), by: 'mira', body: 'Short copy', note: 'Shorter' },
          { n: 3, kind: 'edit', at: at(4), by: 'mira', body: 'Mira tweak' },
          { n: 4, kind: 'edit', at: at(8), by: 'alexey', body: 'Owner copy' },
        ],
        version: 9, createdAt: at(0), updatedAt: at(9), createdBy: 'mira', updatedBy: 'alexey',
      },
    }));
    const dry = await call('POST', '/feedback/backfill', {});
    assert.equal(dry.status, 200);
    assert.deepEqual(dry.body.counts, { comment: 1, 'change-request': 1, approval: 1, reopen: 1, rewrite: 1, edit: 1 });
    assert.equal(dry.body.written, 0);
    assert.equal((await call('POST', '/feedback/backfill', { dryRun: false }, mira)).status, 403);

    const run = await call('POST', '/feedback/backfill', { dryRun: false });
    assert.equal(run.body.written, 6);
    assert.equal((await call('POST', '/feedback/backfill', { dryRun: false })).body.written, 0, 'a second run writes nothing');

    const entries = (await feedback(`since=2026-11-20&until=2026-11-20`)).entries;
    assert.deepEqual(entries.map((entry) => entry.kind), ['comment', 'change-request', 'rewrite', 'reopen', 'edit', 'approval']);
    const request = entries[1];
    assert.equal(request.source, 'backfill');
    assert.deepEqual(request.copy, { n: 1, title: 'Old post', body: 'First copy' });
    assert.equal(request.account, 'dtc');
    const edit = entries[4];
    assert.deepEqual([edit.before?.body, edit.copy.body], ['Mira tweak', 'Owner copy']);
    assert.equal(entries[5].approvedAs, 'after-owner-edit');
  });
});
