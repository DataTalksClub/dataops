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

describe('Promotion: move back to review', () => {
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
    occasionKey: 'card:w1', channel: 'alexey-linkedin', title: 'Announcement', body: 'Draft copy', plannedDate: addDays(today, 12), ...fields,
  })).body.unit as PromoUnit;
  const reopen = (unit: PromoUnit, headers?: Record<string, string>, typefully: typeof openTypefully | null = null) =>
    call('POST', `/units/${unit.id}/reopen`, { version: unit.version }, headers, typefully);

  it('puts an approved unit back to draft without the approval, and adds no version', async () => {
    const created = await draft();
    const approved = (await call('POST', `/units/${created.id}/approve`, { version: created.version, note: 'ok' })).body.unit as PromoUnit;
    assert.equal(approved.status, 'approved');

    const notOwner = await reopen(approved, { 'x-user-id': 'mira' });
    assert.equal(notOwner.status, 403);
    assert.equal(notOwner.body.code, 'promotion_owner_required');
    assert.equal((await call('POST', `/units/${created.id}/reopen`, {})).status, 400, 'version is required');

    const res = await reopen(approved);
    assert.equal(res.status, 200);
    const reopened = res.body.unit as PromoUnit;
    assert.equal(reopened.status, 'draft');
    assert.equal(reopened.approval, undefined);
    assert.equal(reopened.version, approved.version + 1);
    assert.equal(reopened.body, 'Draft copy');
    assert.deepEqual(reopened.versions.map((entry) => entry.kind), ['draft'], 'the copy did not change: no version');

    const again = await reopen(reopened);
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'cannot_reopen', 'a draft is already in review');
  });

  it('puts a rejected unit back to draft without the rejection', async () => {
    const created = await draft();
    const rejected = (await call('POST', `/units/${created.id}/reject`, { version: created.version, note: 'off-topic' })).body.unit as PromoUnit;
    const reopened = (await reopen(rejected)).body.unit as PromoUnit;
    assert.equal(reopened.status, 'draft');
    assert.equal(reopened.rejection, undefined);
  });

  it('keeps a change request on record, marked withdrawn, and leaves it off the requests list', async () => {
    const created = await draft();
    const requested = (await call('POST', `/units/${created.id}/request-changes`, { version: created.version, body: 'Shorter hook' })).body.unit as PromoUnit;
    const reopened = (await reopen(requested)).body.unit as PromoUnit;
    assert.equal(reopened.status, 'draft');
    assert.equal(reopened.changeRequest?.body, 'Shorter hook');
    assert.ok(reopened.changeRequest?.withdrawnAt);
    assert.ok(reopened.changeRequest?.withdrawnBy);
    assert.equal(reopened.changeRequest?.revisedAt, undefined, 'withdrawn is not "back from Mira"');
    assert.equal(reopened.comments?.filter((comment) => comment.kind === 'change-request').length, 1);
    const requests = (await call('GET', '/requests')).body.units as PromoUnit[];
    assert.ok(!requests.some((unit) => unit.id === created.id));
  });

  it('refuses published units, and scheduled ones Typefully queued outside DataOps', async () => {
    const created = await draft({ channel: 'dtc-x' });
    const approved = (await call('POST', `/units/${created.id}/approve`, { version: created.version })).body.unit as PromoUnit;
    const scheduled = (await call('POST', `/units/${created.id}/sync`, {
      version: approved.version, status: 'scheduled', typefully: { socialSetId: '182343', draftId: '7001', scheduledAt: '2090-07-12T07:00:00Z' },
    })).body.unit as PromoUnit;
    assert.equal(scheduled.status, 'scheduled');
    const refused = await reopen(scheduled, undefined, openTypefully);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'typefully_scheduled');

    const published = (await call('POST', `/units/${created.id}/sync`, { version: scheduled.version, status: 'published' })).body.unit as PromoUnit;
    const refusedPublished = await reopen(published);
    assert.equal(refusedPublished.status, 409);
    assert.equal(refusedPublished.body.code, 'cannot_reopen');
  });

  it('unschedules a DataOps-managed Typefully draft, like a change request', async (t) => {
    const originalKey = process.env.TYPEFULLY_API_KEY;
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => {
      if (originalKey === undefined) delete process.env.TYPEFULLY_API_KEY;
      else process.env.TYPEFULLY_API_KEY = originalKey;
    });
    const requests: { method: string; url: string; payload: Record<string, unknown> }[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const payload = JSON.parse(String(init.body || '{}'));
      requests.push({ method: init.method!, url, payload });
      if (init.method === 'POST') return Response.json({ id: 8101, status: 'draft', scheduled_date: null });
      return Response.json({ id: 8101, status: payload.publish_at ? 'scheduled' : 'draft', scheduled_date: payload.publish_at ?? null });
    });

    const created = await draft({ channel: 'alexey-social', plannedDate: '2090-07-12', plannedTime: '09:00' });
    const scheduled = (await call('POST', `/units/${created.id}/approve`, { version: created.version }, undefined, openTypefully)).body.unit as PromoUnit;
    assert.equal(scheduled.status, 'scheduled');
    assert.ok(scheduled.typefully?.scheduledAt);

    const withoutTypefully = await reopen(scheduled);
    assert.equal(withoutTypefully.status, 409, 'cannot withdraw it with Typefully unavailable');
    assert.equal(withoutTypefully.body.code, 'typefully_scheduled');

    const res = await reopen(scheduled, undefined, openTypefully);
    assert.equal(res.status, 200);
    const reopened = res.body.unit as PromoUnit;
    assert.equal(reopened.status, 'draft');
    assert.equal(reopened.approval, undefined);
    assert.equal(reopened.typefully?.scheduledAt, undefined);
    assert.equal(reopened.typefully?.draftId, '8101');
    assert.deepEqual(requests.at(-1), {
      method: 'PATCH', url: 'https://api.typefully.com/v2/social-sets/188312/drafts/8101', payload: { publish_at: null },
    });
  });

  it('re-approves a reopened unit with an existing managed draft without sending empty platforms (422), and surfaces Typefully error bodies', async (t) => {
    const originalKey = process.env.TYPEFULLY_API_KEY;
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => {
      if (originalKey === undefined) delete process.env.TYPEFULLY_API_KEY;
      else process.env.TYPEFULLY_API_KEY = originalKey;
    });
    const requests: { method: string; url: string; payload: Record<string, unknown> }[] = [];
    let failNextPatch = false;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const method = init.method || 'GET';
      const payload = init.body ? JSON.parse(String(init.body)) : {};
      requests.push({ method, url, payload });
      if (method === 'GET') {
        return Response.json({
          id: 8202,
          status: 'draft',
          scheduled_date: null,
          platforms: {
            linkedin: { enabled: true, posts: [{ text: 'Draft copy' }] },
            x: { enabled: true, posts: [{ text: 'Draft copy' }] },
            threads: { enabled: true, posts: [{ text: 'Draft copy' }] },
            substack: { enabled: true, posts: [{ text: 'Draft copy' }] },
          },
        });
      }
      if (method === 'POST') return Response.json({ id: 8202, status: 'draft', scheduled_date: null });
      if (failNextPatch) {
        failNextPatch = false;
        return new Response(JSON.stringify({ detail: 'platforms must not be empty' }), { status: 422 });
      }
      if (payload.platforms && Object.keys(payload.platforms).length === 0) {
        return new Response(JSON.stringify({ detail: 'platforms must not be empty' }), { status: 422 });
      }
      return Response.json({ id: 8202, status: payload.publish_at ? 'scheduled' : 'draft', scheduled_date: payload.publish_at ?? null });
    });

    const created = await draft({ channel: 'alexey-social', plannedDate: '2090-07-12', plannedTime: '09:00' });
    const scheduled = (await call('POST', `/units/${created.id}/approve`, { version: created.version }, undefined, openTypefully)).body.unit as PromoUnit;
    const reopened = (await reopen(scheduled, undefined, openTypefully)).body.unit as PromoUnit;
    assert.equal(reopened.status, 'draft');

    // Simulate an unrelated Typefully 422: error body must be surfaced and unit stays unchanged.
    failNextPatch = true;
    const failed = await call('POST', `/units/${reopened.id}/approve`, { version: reopened.version }, undefined, openTypefully);
    assert.equal(failed.status, 502);
    assert.equal(failed.body.code, 'typefully_sync_failed');
    assert.match(failed.body.error, /platforms must not be empty/);

    // Retry re-approve: succeeds because empty platforms: {} is omitted.
    const reapproved = await call('POST', `/units/${reopened.id}/approve`, { version: reopened.version }, undefined, openTypefully);
    assert.equal(reapproved.status, 200);
    assert.equal(reapproved.body.unit.status, 'scheduled');
    const lastPatch = requests.at(-1)!;
    assert.equal(lastPatch.method, 'PATCH');
    assert.equal('platforms' in lastPatch.payload, false);
  });
});
