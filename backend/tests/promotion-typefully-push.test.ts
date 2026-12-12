import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { addDays, berlinToday, type PromoUnit } from '../src/promotion/model';
import { getUnit, putUnit } from '../src/promotion/store';
import type { openTypefully } from '../src/promotion/typefully';

const today = berlinToday();

function approved(id: string, plannedDate: string): PromoUnit {
  const at = '2026-12-01T10:00:00Z';
  return {
    id, occasionKey: 'standalone:push', channel: 'alexey-social', platforms: ['linkedin', 'x', 'threads', 'substack'],
    title: `Post ${id}`, body: 'Reviewed copy', plannedDate, plannedTime: '16:00', status: 'approved', scheduleMode: 'typefully',
    origin: { type: 'custom' },
    approval: { mode: 'manual', mark: 'human', by: 'alexey', at },
    approvalMark: 'human', approvedBy: 'alexey', approvedAt: at,
    versions: [{ n: 1, kind: 'draft', at, by: 'alexey', body: 'Reviewed copy' }],
    version: 1, createdAt: at, updatedAt: at, createdBy: 'alexey', updatedBy: 'alexey',
  } as PromoUnit;
}

describe('promotion typefully-push', () => {
  let client: DynamoDBDocumentClient;
  const created: string[] = [];
  const connect = (async () => ({
    create: async (_unit: PromoUnit, setId: string) => {
      const draftId = String(900 + created.length);
      created.push(draftId);
      return { socialSetId: setId, draftId, managedDraftId: draftId };
    },
    update: async (link: Record<string, unknown>, at: string | null) => ({ ...link, scheduledAt: at, remoteStatus: at ? 'scheduled' : 'draft' }),
    getDraft: async () => null,
  })) as unknown as typeof openTypefully;

  before(async () => {
    process.env.SKIP_AUTH = 'true';
    client = await getClient(await startLocal());
    await createTables(client);
    await putUnit(client, approved('push-future', addDays(today, 5)));
    await putUnit(client, approved('push-past', addDays(today, -5)));
  });
  after(async () => { await stopLocal(); });

  const call = async (body: unknown) => {
    const res = await handlePromotionRoutes('/api/promotion/typefully/push', 'POST', {
      httpMethod: 'POST', path: '/api/promotion/typefully/push', body: JSON.stringify(body),
    }, client, connect);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };

  it('dry run reports without creating drafts', async () => {
    const res = await call({ dryRun: true });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.pushed.map((u: PromoUnit & { unitId: string }) => u.unitId), ['push-future']);
    assert.deepEqual(res.body.stuck.map((u: { unitId: string }) => u.unitId), ['push-past']);
    assert.equal(created.length, 0);
  });

  it('creates and schedules the managed draft, and reports the past-dated unit as stuck', async () => {
    const res = await call({});
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.pushed.length, 1, JSON.stringify(res.body));
    assert.match(res.body.stuck[0].reason, /past/);
    const saved = await getUnit(client, 'push-future');
    assert.equal(saved?.status, 'scheduled');
    assert.equal(saved?.typefully?.draftId, created[0]);
    assert.ok(saved?.typefully?.scheduledAt);
    assert.equal((await getUnit(client, 'push-past'))?.typefully?.draftId, undefined);
    // Idempotent: a second run creates nothing.
    const again = await call({});
    assert.equal(again.body.pushed.length, 0);
    assert.equal(created.length, 1);
  });
});
