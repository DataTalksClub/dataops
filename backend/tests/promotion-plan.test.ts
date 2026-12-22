import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_CARDS, TABLE_MARKETING, TABLE_TEMPLATES, TABLE_USERS } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { migratePromotionImages } from '../src/promotion/store';
import { openTypefully, type TypefullyDraftRecord } from '../src/promotion/typefully';
import { savePublicImage } from '../src/publicImages';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { addDays, berlinToday, coverageGaps, type PromoUnit } from '../src/promotion/model';

const today = berlinToday();

describe('Promotion plan', () => {
  let client: DynamoDBDocumentClient;

  async function putCard(id: string, templateId: string, anchorDate: string, status = 'active') {
    await client.send(new PutCommand({
      TableName: TABLE_CARDS,
      Item: {
        PK: `CARD#${id}`, SK: `CARD#${id}`, id, version: 1, title: `Card ${id}`, status, stage: 'preparation',
        anchorDate, taskCount: 0, openTaskCount: 0, templateId, templateVersion: 1,
        ...(templateId === 'tpl-podcast' ? { eventTime: { status: 'confirmed', startIso: `${anchorDate}T10:00:00Z` } } : {}),
        templateDefinitionSnapshot: { taskRefs: [] }, selectedOptionalGroups: [],
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }));
  }

  before(async () => {
    process.env.SKIP_AUTH = 'true';
    client = await getClient(await startLocal());
    await createTables(client);
    for (const [id, type, name] of [
      ['tpl-webinar', 'webinar', 'Webinar'], ['tpl-ll', 'maven-ll', 'Maven Lightning Lesson'],
      ['tpl-cohort', 'maven-cohort', 'Maven Buildcamp Cohort'], ['tpl-podcast', 'podcast', 'Podcast'],
    ]) {
      await client.send(new PutCommand({
        TableName: TABLE_TEMPLATES,
        Item: { PK: `TEMPLATE#${id}`, SK: `TEMPLATE#${id}`, id, type, name, version: 1, taskDefinitions: [] },
      }));
    }
    await putCard('ll-soon', 'tpl-ll', addDays(today, 2));
    await putCard('webinar-late', 'tpl-webinar', addDays(today, 20));
    await putCard('webinar-ok', 'tpl-webinar', addDays(today, 30));
    await putCard('webinar-internal', 'tpl-webinar', addDays(today, 6));
    await putCard('cohort', 'tpl-cohort', addDays(today, 40));
    await putCard('podcast', 'tpl-podcast', addDays(today, 20));
    await putCard('webinar-parked', 'tpl-webinar', addDays(today, 8), 'parked');
    await client.send(new PutCommand({
      TableName: TABLE_USERS,
      Item: { PK: 'USER#mira', SK: 'USER#mira', id: 'mira', email: 'mira@example.com', role: 'operator', disabled: false },
    }));
  });

  after(async () => {
    await stopLocal();
  });

  async function call(method: string, suffix: string, body?: unknown, query?: Record<string, string>, headers?: Record<string, string>, typefully: typeof openTypefully | null = null) {
    const res = await handlePromotionRoutes(`/api/promotion${suffix}`, method, {
      httpMethod: method,
      path: `/api/promotion${suffix}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      queryStringParameters: query,
      headers,
    }, client, typefully);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  // Template and copy-bank origins are only approved automatically after a Standing pass
  // (see promotion-auto-approval.test.ts); these fixtures just need an approved unit.
  // The queue lists an approved unit only with copy and an approval that holds
  // (see promotion-queue-eligibility.test.ts), so they carry a body and name a reviewer.
  const unit = ({ gated, ...fields }: Record<string, unknown>) => call('POST', '/units', {
    occasionKey: 'card:webinar-ok', channel: 'alexey-x', title: 'Announcement', plannedDate: addDays(today, 20),
    ...(!gated && fields.origin && (fields.origin as { type: string }).type !== 'custom' && fields.approval === undefined
      ? { approval: 'human', approvedBy: 'alexey' } : {}),
    ...fields,
  });


  it('lists every upcoming event Card as an occasion and flags one with no posts', async () => {
    const { status, body } = await call('GET', '/plan');
    assert.equal(status, 200);
    const keys = body.occasions.map((occasion: { key: string }) => occasion.key);
    assert.ok(keys.includes('card:ll-soon'), 'Lightning Lesson from the calendar projection');
    assert.ok(keys.includes('card:cohort'), 'maven-cohort is promoted though the calendar does not show it');
    assert.ok(!keys.includes('card:webinar-parked'), 'parked Cards are not occasions');
    const ll = body.occasions.find((occasion: { key: string }) => occasion.key === 'card:ll-soon');
    assert.deepEqual(ll.gaps.map((gap: { code: string }) => gap.code), ['no-posts']);
    assert.equal(ll.gaps[0].severity, 'danger');
    assert.ok(body.gaps.some((gap: { occasionKey: string }) => gap.occasionKey === 'card:ll-soon'));
  });

  it('flags a plan that starts less than 10 days before the event, and clears it at 10', async () => {
    const created = await call('POST', '/units', {
      occasionKey: 'card:webinar-late', channel: 'dtc-x', title: 'Reminder', plannedDate: addDays(today, 16),
      origin: { type: 'template', ref: 'playbook:general#reminder' },
    });
    assert.equal(created.status, 201);
    let plan = (await call('GET', '/plan')).body;
    let occasion = plan.occasions.find((item: { key: string }) => item.key === 'card:webinar-late');
    assert.deepEqual(occasion.gaps.map((gap: { code: string }) => gap.code), ['late-start']);
    await call('POST', '/units', {
      occasionKey: 'card:webinar-late', channel: 'dtc-linkedin', title: 'Announcement', plannedDate: addDays(today, 10),
      origin: { type: 'template', ref: 'playbook:general#announcement' },
    });
    plan = (await call('GET', '/plan')).body;
    occasion = plan.occasions.find((item: { key: string }) => item.key === 'card:webinar-late');
    assert.deepEqual(occasion.gaps, []);
  });

  it('marks an occasion as not needing promotion only with a reason', async () => {
    assert.equal((await call('PUT', '/occasions/card%3Awebinar-internal', { promotion: 'not-needed' })).status, 400);
    const res = await call('PUT', '/occasions/card%3Awebinar-internal', { promotion: 'not-needed', notNeededReason: 'Internal session' });
    assert.equal(res.status, 201);
    const plan = (await call('GET', '/plan')).body;
    const occasion = plan.occasions.find((item: { key: string }) => item.key === 'card:webinar-internal');
    assert.equal(occasion.promotion, 'not-needed');
    assert.deepEqual(occasion.gaps, []);
    assert.equal((await call('PUT', '/occasions/card%3Awebinar-internal', { title: 'x' })).status, 400, 'Card title is not editable here');
  });

  it('queues approved template and copy-bank units; custom units wait for an owner', async () => {
    const template = await unit({ body: 'Announcement copy', origin: { type: 'copy-bank', ref: 'bots-management:context/courses/x/copy-bank/social/phrases.md#H1' } });
    assert.equal(template.body.unit.status, 'approved');
    const unscored = await unit({ gated: true, origin: { type: 'copy-bank', ref: 'bots-management:context/courses/x/copy-bank/social/phrases.md#H1' } });
    assert.equal(unscored.body.unit.status, 'draft', 'template/copy-bank origin alone no longer approves');
    assert.equal(unscored.body.unit.approval, undefined);
    assert.equal((await unit({ origin: { type: 'template' } })).status, 400, 'a template origin needs a ref');

    const custom = (await unit({ title: 'Custom angle', body: 'Hello' })).body.unit as PromoUnit;
    assert.equal(custom.status, 'draft');
    const queue = (await call('GET', '/queue')).body.units.map((item: PromoUnit) => item.id);
    assert.ok(queue.includes(template.body.unit.id));
    assert.ok(!queue.includes(custom.id), 'a draft is not queued');

    const refused = await call('POST', `/units/${custom.id}/sync`, { status: 'scheduled', typefully: { draftId: 'tf-1' } });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'not_approved');

    const notOwner = await call('POST', `/units/${custom.id}/approve`, { version: custom.version }, undefined, { 'x-user-id': 'mira' });
    assert.equal(notOwner.status, 403);
    assert.equal(notOwner.body.code, 'promotion_owner_required');

    const approved = await call('POST', `/units/${custom.id}/approve`, { version: custom.version, note: 'ok' });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.unit.status, 'approved');
    assert.equal(approved.body.unit.approval.mode, 'manual');

    // Changing the approved copy withdraws the approval; re-timing does not.
    const retimed = await call('PATCH', `/units/${custom.id}`, { version: approved.body.unit.version, plannedDate: addDays(today, 19) });
    assert.equal(retimed.body.unit.status, 'approved');
    const edited = await call('PATCH', `/units/${custom.id}`, { version: retimed.body.unit.version, body: 'Hello again' });
    assert.equal(edited.body.unit.status, 'draft');
    assert.equal(edited.body.unit.approval, undefined);
    assert.equal((await call('PATCH', `/units/${custom.id}`, { version: edited.body.unit.version, status: 'approved' })).status, 400);

    const reapproved = await call('POST', `/units/${custom.id}/approve`, { version: edited.body.unit.version });
    const scheduled = await call('POST', `/units/${custom.id}/sync`, {
      status: 'scheduled', typefully: { draftId: 'tf-1', scheduledAt: `${addDays(today, 19)}T09:00:00Z` },
    });
    assert.equal(scheduled.status, 200);
    assert.equal(scheduled.body.unit.status, 'scheduled');
    assert.equal(scheduled.body.unit.version, reapproved.body.unit.version + 1);
    assert.ok(!(await call('GET', '/queue')).body.units.some((item: PromoUnit) => item.id === custom.id), 'scheduled leaves the queue');

    // Bulk sync by Typefully draft id records publication.
    const bulk = await call('POST', '/sync', { records: [{ typefully: { draftId: 'tf-1', postId: 'p-1', url: 'https://x.com/p/1' }, status: 'published' }] });
    assert.equal(bulk.status, 200);
    const published = (await call('GET', `/units/${custom.id}`)).body.unit;
    assert.equal(published.status, 'published');
    assert.equal(published.typefully.postId, 'p-1');
    assert.equal(published.publishedWithoutApproval, undefined);
  });

  it('keeps working notes and blockers apart from the approved copy, and lists units by filter', async () => {
    const created = (await unit({
      body: 'Announcement copy', origin: { type: 'template', ref: 'playbook:x#notes' }, notes: 'Needs the Luma link', blockedBy: 'Orin: Luma link',
    })).body.unit as PromoUnit;
    assert.equal(created.status, 'approved');
    assert.equal(created.blockedBy, 'Orin: Luma link');
    assert.ok(!(await call('GET', '/queue')).body.units.some((item: PromoUnit) => item.id === created.id));
    const unblocked = await call('PATCH', `/units/${created.id}`, { version: created.version, blockedBy: null, notes: 'Link added' });
    assert.equal(unblocked.body.unit.status, 'approved', 'notes are not copy: the approval stays');
    assert.equal(unblocked.body.unit.blockedBy, undefined);
    assert.ok((await call('GET', '/queue')).body.units.some((item: PromoUnit) => item.id === created.id));
    const listed = await call('GET', '/units', undefined, { occasion: 'card:webinar-ok', status: 'approved' });
    assert.ok(listed.body.units.some((item: PromoUnit) => item.id === created.id));
    assert.ok(listed.body.units.every((item: PromoUnit) => item.occasionKey === 'card:webinar-ok' && item.status === 'approved'));
  });

  it('a blocker never hides Approve: clearing it keeps the draft, approving clears it and queues the unit', async () => {
    const held = 'Superseded by the combined AISHL post';
    const blocked = (await unit({
      channel: 'telegram', target: 'DTC announcements', title: 'Held back', body: 'Real copy', plannedDate: addDays(today, 2), blockedBy: held,
    })).body.unit as PromoUnit;
    const gapsFor = async (id: string) => {
      const plan = (await call('GET', '/plan')).body;
      return plan.gaps.filter((gap: { unitIds?: string[] }) => gap.unitIds?.includes(id)).map((gap: { code: string }) => gap.code);
    };
    const queued = async (id: string) => (await call('GET', '/queue')).body.units.some((item: PromoUnit) => item.id === id);
    assert.deepEqual(await gapsFor(blocked.id), [], 'a blocked draft does not count as awaiting approval');
    assert.ok(!(await queued(blocked.id)));

    // Clear: the way out of a blocker that is no longer true. Nothing is approved.
    const cleared = (await call('PATCH', `/units/${blocked.id}`, { version: blocked.version, blockedBy: null })).body.unit as PromoUnit;
    assert.equal(cleared.status, 'draft');
    assert.equal(cleared.blockedBy, undefined);
    assert.deepEqual(await gapsFor(blocked.id), ['awaiting-approval']);
    assert.ok(!(await queued(blocked.id)));

    // Approve straight through a stale blocker: the approval clears it, so
    // the unit is queued rather than parked approved-but-blocked. The owner is
    // named: the queue lists a human approval only with a reviewer behind it.
    const stale = (await unit({ channel: 'telegram', title: 'Stale blocker', body: 'Real copy', blockedBy: held })).body.unit as PromoUnit;
    const approved = (await call('POST', `/units/${stale.id}/approve`, { version: stale.version }, undefined, { 'x-user-id': 'alexey' })).body.unit as PromoUnit;
    assert.equal(approved.status, 'approved');
    assert.equal(approved.approval.mode, 'manual');
    assert.equal(approved.blockedBy, undefined);
    assert.equal(approved.version, stale.version + 1);
    assert.ok(await queued(stale.id));
    assert.equal((await call('POST', `/units/${stale.id}/approve`, { version: approved.version })).status, 409);
  });

  it('approving a blocked draft clears the blocker and schedules its Typefully draft (mocked)', async (t) => {
    const originalKey = process.env.TYPEFULLY_API_KEY;
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => {
      if (originalKey === undefined) delete process.env.TYPEFULLY_API_KEY;
      else process.env.TYPEFULLY_API_KEY = originalKey;
    });
    const requests: { method: string; url: string; payload: Record<string, any> }[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const payload = JSON.parse(String(init.body || '{}'));
      requests.push({ method: init.method!, url, payload });
      if (init.method === 'POST') return Response.json({ id: 914, status: 'draft', scheduled_date: null });
      return Response.json({ id: 914, status: payload.publish_at ? 'scheduled' : 'draft', scheduled_date: payload.publish_at });
    });
    const created = (await unit({
      title: 'Blocked but ready', body: 'Mock copy', channel: 'alexey-x', blockedBy: 'Superseded by the combined AISHL post',
      plannedDate: '2090-07-12', plannedTime: '09:00',
    })).body.unit as PromoUnit;

    const approved = await call('POST', `/units/${created.id}/approve`, { version: created.version }, undefined, undefined, openTypefully);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.unit.status, 'scheduled');
    assert.equal(approved.body.unit.blockedBy, undefined);
    assert.equal(approved.body.unit.typefully.draftId, '914');
    assert.equal(approved.body.unit.typefully.scheduledAt, '2090-07-12T07:00:00.000Z');
    assert.deepEqual(requests.map(({ method }) => method), ['POST', 'PATCH']);
    assert.equal(requests[1].url, 'https://api.typefully.com/v2/social-sets/188312/drafts/914');
    assert.equal(requests[1].payload.publish_at, '2090-07-12T07:00:00.000Z');
  });

  it('migrates the single attachment and its Typefully receipt together', async () => {
    const created = (await unit({ channel: 'dtc-social', title: 'Image migration fixture' })).body.unit as PromoUnit;
    const Key = { PK: 'PROMO', SK: `UNIT#${created.id}` };
    const image = {
      publicImageId: '4bf5adc7-8add-4bdf-b308-c4b7df71d6ae.png',
      contentType: 'image/png', size: 700, sha256: '0'.repeat(64), attachedBy: 'test', attachedAt: '2026-01-01T00:00:00Z',
    };
    const imageMedia = { id: '3576a976-89d1-466d-8a6e-2d50d18a566a', sha256: image.sha256 };
    const typefully = { draftId: '9001', socialSetId: '182343', syncedAt: '2026-01-01T00:00:00Z' };
    await client.send(new PutCommand({
      TableName: TABLE_MARKETING,
      Item: { ...Key, ...created, image, typefully: { ...typefully, imageMedia } },
    }));
    assert.deepEqual((await call('GET', `/units/${created.id}`)).body.unit.images, [image]);
    assert.deepEqual(await migratePromotionImages(client), { migrated: 1 });
    const row = (await client.send(new GetCommand({ TableName: TABLE_MARKETING, Key, ConsistentRead: true }))).Item;
    assert.equal(row?.image, undefined);
    assert.deepEqual(row?.images, [image]);
    assert.deepEqual(row?.typefully, { ...typefully, imageMedia: [imageMedia] });
    assert.equal(row?.version, created.version + 1);
    assert.deepEqual(await migratePromotionImages(client), { migrated: 0 });
    assert.equal((await call('DELETE', `/units/${created.id}`, undefined, { version: String(row?.version) })).status, 200);
  });

  it('pins an existing image for review and retries the same Typefully draft before scheduling', async (t) => {
    const uploadDir = await mkdtemp(join(tmpdir(), 'promotion-image-'));
    const previousDir = process.env.UPLOAD_DIR;
    const previousKey = process.env.TYPEFULLY_API_KEY;
    process.env.UPLOAD_DIR = uploadDir;
    process.env.TYPEFULLY_API_KEY = 'synthetic-key';
    t.after(async () => {
      if (previousDir === undefined) delete process.env.UPLOAD_DIR;
      else process.env.UPLOAD_DIR = previousDir;
      if (previousKey === undefined) delete process.env.TYPEFULLY_API_KEY;
      else process.env.TYPEFULLY_API_KEY = previousKey;
      await rm(uploadDir, { recursive: true, force: true });
    });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64');
    const asset = await savePublicImage(png);
    const imageMediaId = 'c03266c0-4164-4e1d-9ec0-64233ed29424';
    const otherMediaId = '4080b649-caa9-4939-a2e4-e7d4486cf05a';
    const requests: string[] = [];
    let remote: TypefullyDraftRecord = { id: 915, status: 'draft' };
    let ignoreMedia = true;
    let dropAfterScheduling = false;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      requests.push(`${init.method} ${new URL(url).pathname}`);
      if (init.method === 'PUT') {
        assert.deepEqual(Buffer.from(init.body as Uint8Array), png);
        assert.equal(init.headers, undefined);
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/media/upload')) {
        assert.equal(JSON.parse(String(init.body)).file_name, asset.id);
        return Response.json({ media_id: imageMediaId, upload_url: 'https://synthetic-bucket.s3.amazonaws.com/upload?X-Amz-Signature=synthetic' });
      }
      if (url.endsWith(`/media/${imageMediaId}`)) return Response.json({ media_id: imageMediaId, status: 'ready' });
      if (init.method === 'GET') return Response.json(remote);
      const { draft_title, platforms, publish_at } = JSON.parse(String(init.body));
      if (draft_title) remote.draft_title = draft_title;
      if (platforms) {
        if (platforms.x) {
          assert.deepEqual(platforms.x.posts[0].media_ids, ignoreMedia ? [imageMediaId] : [otherMediaId, imageMediaId]);
          if (!ignoreMedia) assert.equal(platforms.x.posts[0].hide_link_preview, true);
        }
        if (platforms.linkedin) assert.deepEqual(platforms.linkedin.posts[0].media_ids, [imageMediaId]);
        remote.platforms = { ...remote.platforms, ...platforms };
        if (ignoreMedia) delete remote.platforms?.x.posts?.[0]?.media_ids;
      }
      if (publish_at) {
        assert.deepEqual(remote.platforms?.x.posts?.[0]?.media_ids, [otherMediaId, imageMediaId], 'other media survives and the image is present before scheduling');
        assert.deepEqual(remote.platforms?.linkedin.posts?.[0]?.media_ids, [imageMediaId]);
        if (dropAfterScheduling) remote.platforms!.x.posts![0].media_ids = [otherMediaId];
      }
      remote.status = publish_at ? 'scheduled' : 'draft';
      remote.scheduled_date = publish_at || null;
      return Response.json(remote);
    });

    const created = (await unit({ channel: 'dtc-social', title: 'Reviewed sponsor', body: 'Exact draft copy', plannedDate: '2090-07-12', plannedTime: '09:00' })).body.unit as PromoUnit;
    const base = `/units/${created.id}`;
    assert.equal((await call('PUT', `${base}/image`, { publicImageId: 'https://elsewhere.invalid/image.png' })).status, 400);
    const attached = await call('PUT', `${base}/image`, { publicImageId: asset.id, version: created.version });
    assert.equal(attached.status, 200);
    const readback = (await call('GET', base)).body.unit as PromoUnit;
    assert.equal(readback.status, 'draft');
    assert.equal(readback.approval, undefined);
    assert.equal(readback.title, created.title);
    assert.equal(readback.body, created.body);
    assert.equal(readback.channel, created.channel);
    assert.equal(readback.taskId, created.taskId);
    assert.equal(readback.images?.[0]?.sha256, createHash('sha256').update(png).digest('hex'));
    assert.equal((await call('PUT', `${base}/image`, { publicImageId: asset.id })).body.unit.version, readback.version);
    assert.equal((await call('POST', `${base}/approve`, { version: readback.version }, undefined, { 'x-user-id': 'mira' }, openTypefully)).status, 403);
    assert.deepEqual(requests, [], 'attaching and unapproved actions never contact Typefully');

    const failed = await call('POST', `${base}/approve`, { version: readback.version }, undefined, undefined, openTypefully);
    assert.equal(failed.status, 502);
    assert.equal(failed.body.code, 'typefully_image_unconfirmed');
    const unscheduled = (await call('GET', base)).body.unit as PromoUnit;
    assert.equal(unscheduled.status, 'draft');
    assert.equal(unscheduled.approval, undefined);
    assert.equal(unscheduled.typefully?.draftId, '915');
    assert.equal(remote.status, 'draft');

    ignoreMedia = false;
    const remoteLead = remote.platforms?.x.posts?.[0];
    assert.ok(remoteLead);
    remoteLead.media_ids = [otherMediaId];
    remoteLead.hide_link_preview = true;
    dropAfterScheduling = true;
    const rolledBack = await call('POST', `${base}/approve`, { version: unscheduled.version }, undefined, undefined, openTypefully);
    assert.equal(rolledBack.status, 502);
    assert.equal(rolledBack.body.code, 'typefully_image_unconfirmed');
    assert.equal(remote.status, 'draft');
    assert.equal(remote.scheduled_date, null);
    assert.equal((await call('GET', base)).body.unit.approval, undefined);

    dropAfterScheduling = false;
    const approved = await call('POST', `${base}/approve`, { version: unscheduled.version }, undefined, undefined, openTypefully);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.unit.status, 'scheduled');
    assert.equal(approved.body.unit.typefully.imageMedia[0].id, imageMediaId);
    assert.equal(approved.body.unit.typefully.imageMedia[0].sha256, readback.images?.[0]?.sha256);
    assert.equal(remote.platforms?.x.posts?.[0].text, 'Exact draft copy');
    assert.equal(requests.filter((request) => request === 'POST /v2/social-sets/182343/drafts').length, 1);
    assert.equal(requests.filter((request) => request === 'PUT /upload').length, 1);
  });

  it('edits images by ID and delivers the final attachment order to Typefully', async (t) => {
    const uploadDir = await mkdtemp(join(tmpdir(), 'promotion-images-'));
    const previousDir = process.env.UPLOAD_DIR;
    const previousKey = process.env.TYPEFULLY_API_KEY;
    process.env.UPLOAD_DIR = uploadDir;
    process.env.TYPEFULLY_API_KEY = 'synthetic-key';
    t.after(async () => {
      if (previousDir === undefined) delete process.env.UPLOAD_DIR;
      else process.env.UPLOAD_DIR = previousDir;
      if (previousKey === undefined) delete process.env.TYPEFULLY_API_KEY;
      else process.env.TYPEFULLY_API_KEY = previousKey;
      await rm(uploadDir, { recursive: true, force: true });
    });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64');
    const [first, second, third, replacement] = await Promise.all(Array.from({ length: 4 }, () => savePublicImage(png)));
    const firstMediaId = 'c03266c0-4164-4e1d-9ec0-64233ed29424';
    const replacementMediaId = '4080b649-caa9-4939-a2e4-e7d4486cf05a';
    const expected = [firstMediaId, replacementMediaId];
    const uploads = new Map([[first.id, firstMediaId], [replacement.id, replacementMediaId]]);
    let remote: TypefullyDraftRecord = { id: 916, status: 'draft' };
    let repaired = false;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (init.method === 'PUT') return new Response(null, { status: 204 });
      if (url.endsWith('/media/upload')) {
        const imageId = JSON.parse(String(init.body)).file_name;
        assert.ok(uploads.has(imageId));
        return Response.json({ media_id: uploads.get(imageId), upload_url: 'https://synthetic-bucket.s3.amazonaws.com/upload' });
      }
      if (url.includes('/media/')) {
        const id = url.split('/').at(-1);
        return Response.json({ media_id: id, status: 'ready' });
      }
      if (init.method === 'GET') return Response.json(remote);
      const { draft_title, platforms, publish_at } = JSON.parse(String(init.body));
      assert.ok(!publish_at, 'a date without a time leaves the draft unscheduled');
      if (draft_title) remote.draft_title = draft_title;
      assert.deepEqual(platforms.x.posts[0].media_ids, expected);
      remote.platforms = { ...remote.platforms, ...platforms };
      if (init.method === 'POST') {
        assert.deepEqual(platforms.linkedin.posts[0].media_ids, expected);
        // Membership alone is insufficient to confirm Typefully kept the order.
        remote.platforms!.x.posts![0].media_ids = [...expected].reverse();
      } else {
        repaired = true;
      }
      return Response.json(remote);
    });

    const created = (await unit({ channel: 'dtc-social', title: 'Reviewed two images', body: 'Exact draft copy' })).body.unit as PromoUnit;
    const base = `/units/${created.id}`;
    const imageIds = (value: PromoUnit) => value.images?.map(({ publicImageId }) => publicImageId);
    for (const asset of [first, second, third]) {
      assert.equal((await call('PUT', `${base}/image`, { publicImageId: asset.id })).status, 200);
    }
    const attached = (await call('GET', base)).body.unit as PromoUnit;
    assert.deepEqual(imageIds(attached), [first.id, second.id, third.id]);
    assert.equal((await call('PUT', `${base}/image/${second.id}`, { publicImageId: first.id })).status, 409);
    const replaced = await call('PUT', `${base}/image/${second.id}`, { publicImageId: replacement.id, version: attached.version });
    assert.equal(replaced.status, 200);
    assert.deepEqual(imageIds(replaced.body.unit), [first.id, replacement.id, third.id]);
    assert.equal((await call('DELETE', `${base}/image/${third.id}`, undefined, { version: String(attached.version) })).status, 409);
    const removed = await call('DELETE', `${base}/image/${third.id}`, undefined, { version: String(replaced.body.unit.version) });
    assert.equal(removed.status, 200);
    assert.deepEqual(imageIds(removed.body.unit), [first.id, replacement.id]);
    const approved = await call('POST', `${base}/approve`, { version: removed.body.unit.version }, undefined, undefined, openTypefully);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.unit.status, 'approved');
    assert.deepEqual(approved.body.unit.typefully.imageMedia.map(({ id }: { id: string }) => id), expected);
    assert.deepEqual(remote.platforms?.x.posts?.[0]?.media_ids, expected);
    assert.deepEqual(remote.platforms?.linkedin.posts?.[0]?.media_ids, expected);
    assert.ok(repaired);
  });

  it('links one unit to several occasions without duplicating queue entries or plan totals', async () => {
    const before = (await call('GET', '/plan')).body;
    assert.equal((await unit({ covers: ['card:missing'] })).status, 404);
    const linked = await unit({
      body: 'Announcement copy', covers: ['card:webinar-ok', 'card:cohort', 'card:cohort'],
      origin: { type: 'template', ref: 'multi-occasion' },
    });
    assert.equal(linked.status, 201);
    const { id, version, covers } = linked.body.unit;
    assert.deepEqual(covers, ['card:cohort']);
    const plan = (await call('GET', '/plan')).body;
    assert.equal(plan.totals.units, before.totals.units + 1);
    assert.equal(plan.totals.approved, before.totals.approved + 1);
    const cohort = plan.occasions.find((item: { key: string }) => item.key === 'card:cohort');
    assert.deepEqual(cohort.gaps, []);
    assert.deepEqual(cohort.units.map((item: PromoUnit) => item.id), [id]);
    assert.equal((await call('GET', '/units', undefined, { occasion: 'card:cohort' })).body.units[0].id, id);
    assert.equal((await call('GET', '/queue')).body.units.filter((item: PromoUnit) => item.id === id).length, 1);
    const cleared = await call('PATCH', `/units/${id}`, { version, covers: [] });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.unit.covers, undefined);
  });

  it('defaults unplanned podcasts out of coverage and honors an explicit opt-in', async () => {
    const podcast = async () => (await call('GET', '/plan')).body.occasions.find((item: { key: string }) => item.key === 'card:podcast');
    assert.equal((await podcast()).promotion, 'not-needed');
    assert.deepEqual((await podcast()).gaps, []);
    assert.equal((await call('PUT', '/occasions/card%3Apodcast', { notes: 'Recorded separately' })).status, 201);
    assert.equal((await podcast()).promotion, 'not-needed');
    assert.equal((await call('PUT', '/occasions/card%3Apodcast', { promotion: 'required' })).status, 200);
    assert.deepEqual((await podcast()).gaps.map((gap: { code: string }) => gap.code), ['no-posts']);
  });

  it('records a publication that skipped approval, flagged', async () => {
    const custom = (await unit({ title: 'Posted directly' })).body.unit as PromoUnit;
    const res = await call('POST', `/units/${custom.id}/sync`, { status: 'published', externalUrl: 'https://t.me/x/1' });
    assert.equal(res.body.unit.status, 'published');
    assert.equal(res.body.unit.publishedWithoutApproval, true);
  });

  it('rejects a unit and alerts while Typefully still holds its schedule', async () => {
    const template = (await unit({ origin: { type: 'template', ref: 'playbook:x#y' } })).body.unit as PromoUnit;
    const scheduled = (await call('POST', `/units/${template.id}/sync`, { status: 'scheduled', typefully: { draftId: 'tf-2', scheduledAt: '2030-01-01T00:00:00Z' } })).body.unit;
    const rejected = await call('POST', `/units/${template.id}/reject`, { version: scheduled.version, note: 'Wrong angle' });
    assert.equal(rejected.body.unit.status, 'rejected');
    const plan = (await call('GET', '/plan')).body;
    assert.ok(plan.gaps.some((gap: { code: string; unitIds?: string[] }) => gap.code === 'withdrawn-but-scheduled' && gap.unitIds?.includes(template.id)));
  });

  it('copies units to another occasion keeping their offset and resetting approval', async () => {
    const source = (await call('POST', '/units', {
      occasionKey: 'card:webinar-ok', channel: 'telegram', title: 'Copy me', plannedDate: addDays(today, 30 - 10), body: 'Text',
    })).body.unit as PromoUnit;
    await call('POST', `/units/${source.id}/approve`, { version: source.version });
    const res = await call('POST', '/units/copy', { unitIds: [source.id], toOccasion: 'card:cohort' });
    assert.equal(res.status, 201);
    const [copy] = res.body.created;
    assert.equal(copy.occasionKey, 'card:cohort');
    assert.equal(copy.plannedDate, addDays(today, 40 - 10), 'ten days before the target, as before the source');
    assert.equal(copy.status, 'draft', 'custom copy needs approval again');
    assert.equal(copy.copiedFrom, source.id);
    assert.equal(copy.typefully, undefined);
  });

  it('applies a playbook once per step, as template units awaiting their Standing score', async () => {
    const put = await call('PUT', '/playbooks/general-event', {
      name: 'General event',
      steps: [
        { key: 'announcement', offsetDays: -10, channel: 'alexey-linkedin', title: 'Main announcement' },
        { key: 'reminder', offsetDays: -2, channel: 'telegram', title: 'Reminder', copyRef: 'bots-management:telegram.md#reminder' },
      ],
    });
    assert.equal(put.status, 201);
    const first = await call('POST', '/occasions/card%3All-soon/apply-playbook', { playbookId: 'general-event' });
    assert.equal(first.status, 201);
    assert.equal(first.body.created.length, 2);
    assert.ok(first.body.created.every((item: PromoUnit) => item.status === 'draft' && !item.approval), 'planned units wait for a Standing score');
    assert.equal(first.body.created[0].plannedDate, addDays(today, 2 - 10));
    assert.equal(first.body.created[1].origin.type, 'copy-bank');
    const second = await call('POST', '/occasions/card%3All-soon/apply-playbook', { playbookId: 'general-event' });
    assert.equal(second.body.created.length, 0);
    assert.deepEqual(second.body.skipped, ['announcement', 'reminder']);
  });

  it('imports an inventory with standalone occasions, honest about past approvals', async () => {
    const inventory = {
      occasions: [{ ref: 'launch-1', title: 'Course launch', date: addDays(today, 15), kind: 'launch' }],
      units: [
        { occasionRef: 'launch-1', channel: 'alexey-x', title: 'Launch post', plannedDate: addDays(today, -1), status: 'published', typefully: { draftId: 'tf-imp-1', postId: 'p-9' } },
        { occasionRef: 'launch-1', channel: 'maven-broadcast', title: 'Broadcast', plannedDate: addDays(today, 3), typefully: { scheduledAt: '2026-12-10T09:00:00Z' } },
        { occasionKey: 'card:cohort', channel: 'alexey-social', title: 'Roundup', plannedDate: addDays(today, 30), status: 'scheduled',
          scheduledAt: '2026-12-10T10:00:00Z', covers: ['card:webinar-ok'], typefully: { draftId: 'tf-imp-2', socialSetId: '188312' } },
      ],
    };
    const bad = await call('POST', '/import', { ...inventory, units: [...inventory.units, { occasionKey: 'card:nope', channel: 'x', title: 'a', plannedDate: today }] });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.problems.length, 1);
    const dry = await call('POST', '/import', { ...inventory, dryRun: true });
    assert.equal(dry.status, 200);
    assert.equal(dry.body.units, 3);
    assert.equal(dry.body.preview.occasions[0].action, 'create');
    assert.deepEqual(dry.body.preview.units.map((row: { status: string }) => row.status), ['published', 'draft', 'scheduled']);
    assert.equal(dry.body.preview.units[2].typefully.scheduledAt, '2026-12-10T10:00:00Z');
    assert.ok(!(await call('GET', '/units')).body.units.some((item: PromoUnit) => item.typefully?.draftId === 'tf-imp-2'));
    const done = await call('POST', '/import', inventory);
    assert.equal(done.status, 201);
    const key = done.body.occasionKeys['launch-1'];
    assert.match(key, /^standalone:/);
    const plan = (await call('GET', '/plan')).body;
    const launch = plan.occasions.find((item: { key: string }) => item.key === key);
    assert.equal(launch.title, 'Course launch');
    assert.equal(launch.counts.published, 1);
    assert.equal(launch.counts.draft, 1);
    const published = launch.units.find((item: PromoUnit) => item.status === 'published');
    assert.equal(published.approval.mode, 'imported');
    assert.equal(published.typefully.postId, 'p-9');
    assert.equal(launch.units.find((item: PromoUnit) => item.status === 'draft').typefully.scheduledAt, '2026-12-10T09:00:00Z');
    const scheduled = (await call('GET', '/units', undefined, { occasion: 'card:webinar-ok', status: 'scheduled' })).body.units[0];
    assert.equal(scheduled.version, 1);
    assert.equal(scheduled.typefully.draftId, 'tf-imp-2');
    assert.equal(scheduled.typefully.socialSetId, '188312');
    assert.equal(scheduled.typefully.scheduledAt, '2026-12-10T10:00:00Z');
    const again = await call('POST', '/import', inventory);
    assert.equal(again.status, 400, 'the same Typefully draft is not imported twice');
  });

  it('ignores past occasions and rejected units when computing gaps', () => {
    assert.deepEqual(coverageGaps({ date: addDays(today, -1), promotion: 'required' }, [], today), []);
    const rejected = { status: 'rejected', plannedDate: addDays(today, -5) } as PromoUnit;
    assert.deepEqual(coverageGaps({ date: addDays(today, 5), promotion: 'required' }, [rejected], today).map((gap) => gap.code), ['no-posts']);
  });

  it('accepts a same-day weekly newsletter plan and keeps other coverage checks', () => {
    const occasion = { date: today, promotion: 'required' as const, leadDays: 0 };
    const scheduled = { status: 'scheduled', plannedDate: today } as PromoUnit;
    assert.deepEqual(coverageGaps(occasion, [scheduled], today), []);
    assert.deepEqual(coverageGaps(occasion, [], today).map((gap) => gap.code), ['no-posts']);
    assert.deepEqual(coverageGaps(occasion, [{ ...scheduled, plannedDate: addDays(today, 1) }], today).map((gap) => gap.code), ['late-start']);
    assert.deepEqual(coverageGaps(occasion, [{ ...scheduled, status: 'draft' }], today).map((gap) => gap.code), ['awaiting-approval']);
  });

  it('excludes blocked drafts from the awaiting-approval gap', () => {
    const occasion = { date: addDays(today, 12), promotion: 'required' as const };
    const draft = { id: 'u-ready', status: 'draft', plannedDate: addDays(today, 2), body: 'Real copy' } as PromoUnit;
    const blocked = { id: 'u-blocked', ...draft, blockedBy: 'no text yet: Mira drafting' } as PromoUnit;
    assert.deepEqual(coverageGaps(occasion, [draft], today).map((gap) => gap.code), ['awaiting-approval']);
    assert.deepEqual(coverageGaps(occasion, [blocked], today).map((gap) => gap.code), []);
    assert.deepEqual(coverageGaps(occasion, [draft, blocked], today)[0].unitIds, ['u-ready']);
  });

  it('stores and lists comments on promo units without altering approval status', async () => {
    const created = await call('POST', '/units', {
      occasionKey: 'card:webinar-ok',
      channel: 'alexey-x',
      title: 'Post with comments',
      body: 'Original post copy',
      plannedDate: addDays(today, 5),
      origin: { type: 'custom' },
    });
    assert.equal(created.status, 201);
    const unit = created.body.unit as PromoUnit;

    const empty = await call('POST', `/units/${unit.id}/comments`, { body: '   ' });
    assert.equal(empty.status, 400);

    const commented = await call('POST', `/units/${unit.id}/comments`, {
      version: unit.version,
      body: 'Make the hook shorter for X',
    });
    assert.equal(commented.status, 201);
    assert.equal(commented.body.unit.status, 'draft');
    assert.equal(commented.body.unit.version, unit.version + 1);
    assert.equal(commented.body.unit.comments.length, 1);
    assert.equal(commented.body.comment.body, 'Make the hook shorter for X');

    const unitComments = await call('GET', `/units/${unit.id}/comments`);
    assert.equal(unitComments.status, 200);
    assert.equal(unitComments.body.comments.length, 1);

    const allComments = await call('GET', '/comments', undefined, { occasion: 'card:webinar-ok' });
    assert.equal(allComments.status, 200);
    const onUnit = allComments.body.comments.filter((item: { unitId: string }) => item.unitId === unit.id);
    assert.equal(onUnit.length, 1);
    assert.equal(onUnit[0].comment.body, 'Make the hook shorter for X');
    assert.ok(
      allComments.body.comments.some((item: { comment: { kind?: string; body: string } }) => item.comment.kind === 'rejection' && item.comment.body === 'Wrong angle'),
      'an earlier rejection note is on its thread',
    );
  });

  describe('change requests', () => {
    const custom = async (title: string, plannedDate = addDays(today, 25)) =>
      (await unit({ title, body: `${title} copy`, plannedDate })).body.unit as PromoUnit;
    const request = (target: PromoUnit, body: unknown, headers?: Record<string, string>) =>
      call('POST', `/units/${target.id}/request-changes`, { version: target.version, body }, undefined, headers);
    const requestIds = async () => (await call('GET', '/requests')).body.units.map((item: PromoUnit) => item.id);

    it('moves a draft to changes-requested, records the request and the copy it was made against', async () => {
      const draft = await custom('Hook');
      const notOwner = await request(draft, 'Shorter', { 'x-user-id': 'mira' });
      assert.equal(notOwner.status, 403);
      assert.equal(notOwner.body.code, 'promotion_owner_required');
      assert.equal((await request(draft, '   ')).status, 400);
      assert.equal((await call('POST', `/units/${draft.id}/request-changes`, { body: 'x' })).status, 400, 'version is required');

      const res = await request(draft, 'Cut the hook to nine words');
      assert.equal(res.status, 200);
      const requested = res.body.unit as PromoUnit;
      assert.equal(requested.status, 'changes-requested');
      assert.equal(requested.version, draft.version + 1);
      assert.equal(requested.changeRequest?.body, 'Cut the hook to nine words');
      assert.ok(requested.changeRequest?.at);
      assert.deepEqual(requested.changeRequest?.previous, { title: 'Hook', body: 'Hook copy' });
      assert.equal(requested.changeRequest?.revisedAt, undefined);
      const [comment] = requested.comments || [];
      assert.equal(comment.kind, 'change-request');
      assert.equal(comment.body, 'Cut the hook to nine words');
      assert.ok((await requestIds()).includes(draft.id));
      assert.equal((await request(requested, 'Again')).status, 409, 'not from changes-requested itself');
    });

    it('refuses to schedule a changes-requested unit and keeps it out of the queue', async () => {
      const requested = (await request(await custom('Gate'), 'Fix the date')).body.unit as PromoUnit;
      const refused = await call('POST', `/units/${requested.id}/sync`, { status: 'scheduled', typefully: { draftId: 'tf-cr-1' } });
      assert.equal(refused.status, 409);
      assert.equal(refused.body.code, 'not_approved');
      assert.ok(!(await call('GET', '/queue')).body.units.some((item: PromoUnit) => item.id === requested.id));
    });

    it('a revision of the copy goes back to draft stamped as revised; re-timing does not', async () => {
      const requested = (await request(await custom('Revise me'), 'New angle')).body.unit as PromoUnit;
      const retimed = (await call('PATCH', `/units/${requested.id}`, { version: requested.version, plannedTime: '10:00', notes: 'n' })).body.unit as PromoUnit;
      assert.equal(retimed.status, 'changes-requested');
      assert.equal(retimed.changeRequest?.revisedAt, undefined);
      const revised = await call('PATCH', `/units/${requested.id}`, { version: retimed.version, body: 'A new angle' }, undefined, { 'x-user-id': 'mira' });
      assert.equal(revised.status, 200);
      assert.equal(revised.body.unit.status, 'draft');
      assert.ok(revised.body.unit.changeRequest.revisedAt);
      assert.equal(revised.body.unit.changeRequest.revisedBy, 'mira');
      assert.equal(revised.body.unit.changeRequest.body, 'New angle');
      assert.deepEqual(revised.body.unit.changeRequest.previous, { title: 'Revise me', body: 'Revise me copy' });
      assert.ok(!(await requestIds()).includes(requested.id), 'a revised unit leaves the to-do list');

      // A new request on the revision replaces the old one, against the current copy.
      const again = await request(revised.body.unit, 'Still too long');
      assert.equal(again.status, 200);
      assert.equal(again.body.unit.changeRequest.body, 'Still too long');
      assert.equal(again.body.unit.changeRequest.revisedAt, undefined);
      assert.deepEqual(again.body.unit.changeRequest.previous, { title: 'Revise me', body: 'A new angle' });
      assert.equal(again.body.unit.comments.filter((item: { kind?: string }) => item.kind === 'change-request').length, 2);
    });

    it('approve is allowed straight from changes-requested and clears the request; so does reject', async () => {
      const requested = (await request(await custom('Approve me'), 'Tweak')).body.unit as PromoUnit;
      const approved = await call('POST', `/units/${requested.id}/approve`, { version: requested.version });
      assert.equal(approved.status, 200);
      assert.equal(approved.body.unit.status, 'approved');
      assert.equal(approved.body.unit.changeRequest, undefined);
      assert.equal(approved.body.unit.comments.length, 1, 'the thread keeps the request');

      const other = (await request(await custom('Reject me'), 'Tweak')).body.unit as PromoUnit;
      const rejected = await call('POST', `/units/${other.id}/reject`, { version: other.version });
      assert.equal(rejected.body.unit.status, 'rejected');
      assert.equal(rejected.body.unit.changeRequest, undefined);
      assert.equal((await request(rejected.body.unit, 'Revive')).status, 409, 'not from rejected');
    });

    it('withdraws approval from approved and scheduled units and flags a live schedule', async () => {
      const draft = await custom('Approved first');
      const approved = (await call('POST', `/units/${draft.id}/approve`, { version: draft.version })).body.unit as PromoUnit;
      const fromApproved = (await request(approved, 'Change the CTA')).body.unit as PromoUnit;
      assert.equal(fromApproved.status, 'changes-requested');
      assert.equal(fromApproved.approval, undefined);

      const template = (await unit({ origin: { type: 'template', ref: 'playbook:x#cr' } })).body.unit as PromoUnit;
      const scheduled = (await call('POST', `/units/${template.id}/sync`, {
        status: 'scheduled', typefully: { draftId: 'tf-cr-2', scheduledAt: '2030-01-01T00:00:00Z' },
      })).body.unit as PromoUnit;
      const fromScheduled = (await request(scheduled, 'Wrong link')).body.unit as PromoUnit;
      assert.equal(fromScheduled.status, 'changes-requested');
      assert.equal(fromScheduled.approval, undefined);
      assert.deepEqual(fromScheduled.changeRequest?.previous, { title: 'Announcement' });
      const plan = (await call('GET', '/plan')).body;
      assert.ok(plan.gaps.some((gap: { code: string; unitIds?: string[] }) => gap.code === 'withdrawn-but-scheduled' && gap.unitIds?.includes(template.id)));
      assert.ok(plan.totals['changes-requested'] >= 1);
      const unscheduled = await call('POST', `/units/${template.id}/sync`, { version: fromScheduled.version, typefully: { scheduledAt: '' } });
      assert.equal(unscheduled.body.unit.status, 'changes-requested');
      assert.equal(unscheduled.body.unit.typefully.scheduledAt, undefined);
      assert.ok(!(await call('GET', '/plan')).body.gaps.some((gap: { unitIds?: string[] }) => gap.unitIds?.includes(template.id)), 'clearing the schedule clears the gap');

      const published = (await call('POST', `/units/${draft.id}/sync`, { status: 'published', externalUrl: 'https://x.com/p/cr' })).body.unit as PromoUnit;
      assert.equal(published.publishedWithoutApproval, true);
      assert.equal((await request(published, 'Too late')).status, 409, 'not from published');
    });

    it('lists open requests oldest first', async () => {
      const first = (await request(await custom('First request'), 'One')).body.unit as PromoUnit;
      const second = (await request(await custom('Second request'), 'Two')).body.unit as PromoUnit;
      const res = await call('GET', '/requests');
      assert.equal(res.status, 200);
      const units = res.body.units as PromoUnit[];
      assert.ok(units.every((item) => item.status === 'changes-requested'));
      const ats = units.map((item) => item.changeRequest!.at);
      assert.deepEqual(ats, [...ats].sort());
      assert.ok(units.findIndex((item) => item.id === first.id) < units.findIndex((item) => item.id === second.id));
    });
  });

  it('gaps a changes-requested unit that Typefully still holds, like a rejected one', () => {
    const occasion = { date: addDays(today, 30), promotion: 'required' as const };
    const held = { id: 'u-held', status: 'changes-requested', plannedDate: addDays(today, 10), typefully: { scheduledAt: '2030-01-01T00:00:00Z', syncedAt: today } } as PromoUnit;
    assert.deepEqual(coverageGaps(occasion, [held], today).map((gap) => gap.code), ['withdrawn-but-scheduled']);
    assert.deepEqual(coverageGaps(occasion, [{ ...held, status: 'approved' }], today), []);
  });

  describe('slop score', () => {
    it('records a slop score with flagged phrases, detects stale edits, and clears stale when reverted', async () => {
      const created = await unit({ title: 'Slop draft', body: 'This is a human-written announcement.', origin: { type: 'custom' } });
      assert.equal(created.status, 201);
      const draft = created.body.unit as PromoUnit;
      assert.equal(draft.slopScore, undefined);

      const scored = await call('POST', `/units/${draft.id}/slop-score`, {
        version: draft.version,
        score: 0.2456,
        meanScore: 0.21,
        band: 'ai-edited',
        threshold: 0.18,
        pass: false,
        hardTells: { 'em-dash': 2 },
        softTells: { vocab: 1 },
        flaggedPhrases: ['em-dash ×2', 'vocab ×1'],
      });
      assert.equal(scored.status, 200);
      assert.equal(scored.body.unit.status, 'draft');
      assert.equal(scored.body.unit.slopScore.score, 0.2456);
      assert.equal(scored.body.unit.slopScore.threshold, 0.18);
      assert.equal(scored.body.unit.slopScore.pass, false);
      assert.equal(scored.body.unit.slopScore.band, 'ai-edited');
      assert.deepEqual(scored.body.unit.slopScore.flaggedPhrases, ['em-dash ×2', 'vocab ×1']);
      assert.equal(scored.body.unit.slopScore.stale, false);
      assert.ok(scored.body.unit.slopScore.scoredAt);
      assert.ok(scored.body.unit.slopScore.textHash);

      // Non-copy patch keeps score fresh.
      const reTimed = await call('PATCH', `/units/${draft.id}`, {
        version: scored.body.unit.version,
        notes: 'Internal note only',
      });
      assert.equal(reTimed.status, 200);
      assert.equal(reTimed.body.unit.slopScore.stale, false);

      // Copy edit marks the stored score stale.
      const edited = await call('PATCH', `/units/${draft.id}`, {
        version: reTimed.body.unit.version,
        body: 'Edited copy after scoring.',
      });
      assert.equal(edited.status, 200);
      assert.equal(edited.body.unit.slopScore.stale, true);
      assert.equal(edited.body.unit.slopScore.score, 0.2456);

      // Reverting to the exact scored copy clears stale.
      const reverted = await call('PATCH', `/units/${draft.id}`, {
        version: edited.body.unit.version,
        body: 'This is a human-written announcement.',
      });
      assert.equal(reverted.status, 200);
      assert.equal(reverted.body.unit.slopScore.stale, false);

      // Re-scoring after edit clears stale and updates score.
      const editedAgain = await call('PATCH', `/units/${draft.id}`, {
        version: reverted.body.unit.version,
        body: 'Fresh rewrite.',
      });
      assert.equal(editedAgain.body.unit.slopScore.stale, true);
      const rescored = await call('POST', `/units/${draft.id}/slop-score`, {
        version: editedAgain.body.unit.version,
        score: 0.06,
        band: 'human',
        pass: true,
      });
      assert.equal(rescored.status, 200);
      assert.equal(rescored.body.unit.slopScore.score, 0.06);
      assert.equal(rescored.body.unit.slopScore.pass, true);
      assert.equal(rescored.body.unit.slopScore.stale, false);
      assert.equal(rescored.body.unit.slopScore.flaggedPhrases, undefined);
    });

    it('rejects out-of-range scores and version conflicts', async () => {
      const created = await unit({ title: 'Bad score', body: 'Hello', origin: { type: 'custom' } });
      const draft = created.body.unit as PromoUnit;
      const badScore = await call('POST', `/units/${draft.id}/slop-score`, { version: draft.version, score: 1.5 });
      assert.equal(badScore.status, 400);
      const conflict = await call('POST', `/units/${draft.id}/slop-score`, { version: draft.version + 9, score: 0.1 });
      assert.equal(conflict.status, 409);
    });
  });

  it('creates an inert Typefully draft, schedules it once, and updates approved copy in place', async (t) => {
    const originalKey = process.env.TYPEFULLY_API_KEY;
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => {
      if (originalKey === undefined) delete process.env.TYPEFULLY_API_KEY;
      else process.env.TYPEFULLY_API_KEY = originalKey;
    });
    const requests: { method: string; url: string; payload: Record<string, any> }[] = [];
    let releaseCreate: () => void = () => {};
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    let started: () => void = () => {};
    const createStarted = new Promise<void>((resolve) => { started = resolve; });
    let failSchedule = true;
    // The draft as Typefully holds it: what DataOps sent, read back before each update.
    const stored: Record<string, any> = {};
    let storedSchedule: string | null = null;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const payload = JSON.parse(String(init.body || '{}'));
      if (init.method === 'GET') {
        return Response.json({ id: 912, status: storedSchedule ? 'scheduled' : 'draft', scheduled_date: storedSchedule, platforms: stored });
      }
      requests.push({ method: init.method!, url, payload });
      Object.assign(stored, payload.platforms || {});
      if (init.method === 'PATCH' && !failSchedule) storedSchedule = payload.publish_at ?? null;
      if (init.method === 'POST') {
        started();
        await createGate;
        return Response.json({ id: 912, status: 'draft', scheduled_date: null });
      }
      if (failSchedule) {
        failSchedule = false;
        return new Response(null, { status: 503 });
      }
      return Response.json({
        id: 912, status: payload.publish_at ? 'scheduled' : 'draft', scheduled_date: payload.publish_at,
      });
    });

    const approvedCall = (id: string, version: number) =>
      call('POST', `/units/${id}/approve`, { version }, undefined, undefined, openTypefully);
    const created = (await unit({
      title: 'Synthetic Typefully example', body: 'Mock copy', channel: 'alexey-social',
      plannedDate: '2090-07-12', plannedTime: '09:00',
    })).body.unit;
    const first = approvedCall(created.id, created.version);
    try {
      await createStarted;
      assert.equal((await approvedCall(created.id, created.version)).status, 409);
    } finally {
      releaseCreate();
    }
    assert.equal((await first).status, 502);
    const afterFailure = (await call('GET', `/units/${created.id}`)).body.unit;
    assert.equal(afterFailure.status, 'draft');
    assert.equal(afterFailure.typefully.draftId, '912');

    const scheduled = (await approvedCall(created.id, afterFailure.version)).body.unit;
    assert.equal(scheduled.status, 'scheduled');
    assert.equal(scheduled.typefully.scheduledAt, '2090-07-12T07:00:00.000Z');
    assert.equal(scheduled.typefully.socialSetId, '188312');
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 1);
    assert.deepEqual(requests[0], {
      method: 'POST', url: 'https://api.typefully.com/v2/social-sets/188312/drafts',
      payload: {
        draft_title: 'Synthetic Typefully example',
        platforms: Object.fromEntries(['linkedin', 'x', 'threads', 'substack'].map((name) => [name, { enabled: true, posts: [{ text: 'Mock copy' }] }])),
      },
    });
    assert.equal(requests[2].url, 'https://api.typefully.com/v2/social-sets/188312/drafts/912');

    const edit = (headers?: Record<string, string>) => call(
      'PATCH', `/units/${created.id}`, { version: scheduled.version, body: 'Updated mock copy', approval: 'human' }, undefined, headers, openTypefully,
    );
    assert.equal((await edit({ 'x-user-id': 'mira' })).status, 403);
    const edited = (await edit()).body.unit;
    assert.equal(edited.status, 'scheduled');
    assert.equal(edited.typefully.draftId, '912');
    assert.equal(requests.at(-1)?.payload.platforms.threads.posts[0].text, 'Updated mock copy');

    // Moving a managed unit's date/time moves its Typefully draft without resending copy
    const moved = await call('PATCH', `/units/${created.id}`,
      { version: edited.version, plannedDate: '2090-07-15', plannedTime: '11:30' }, undefined, undefined, openTypefully);
    assert.equal(moved.status, 200);
    assert.equal(moved.body.unit.status, 'scheduled');
    assert.equal(moved.body.unit.plannedDate, '2090-07-15');
    assert.equal(moved.body.unit.plannedTime, '11:30');
    assert.equal(moved.body.unit.typefully.scheduledAt, '2090-07-15T09:30:00.000Z');
    assert.deepEqual(requests.at(-1), {
      method: 'PATCH',
      url: 'https://api.typefully.com/v2/social-sets/188312/drafts/912',
      payload: { publish_at: '2090-07-15T09:30:00.000Z' },
    });

    // Clearing plannedTime unschedules the managed Typefully draft
    const clearedTime = await call('PATCH', `/units/${created.id}`,
      { version: moved.body.unit.version, plannedTime: '' }, undefined, undefined, openTypefully);
    assert.equal(clearedTime.status, 200);
    assert.equal(clearedTime.body.unit.status, 'approved');
    assert.equal(clearedTime.body.unit.typefully.scheduledAt, undefined);
    assert.deepEqual(requests.at(-1)?.payload, { publish_at: null });

    const withdrawn = await call('POST', `/units/${created.id}/request-changes`,
      { version: clearedTime.body.unit.version, body: 'Please revise' }, undefined, undefined, openTypefully);
    assert.equal(withdrawn.body.unit.status, 'changes-requested');
    assert.equal(withdrawn.body.unit.typefully.scheduledAt, undefined);
    assert.deepEqual(requests.at(-1)?.payload, { publish_at: null });

    const manual = (await unit({ channel: 'dtc-social', body: 'Externally managed copy',
      origin: { type: 'template', ref: 'playbook:x#external-fixture' }, plannedTime: '09:00' })).body.unit;
    const linked = (await call('POST', `/units/${manual.id}/sync`, {
      version: manual.version, status: 'scheduled', typefully: { socialSetId: '182343', draftId: '913', scheduledAt: '2090-07-12T07:00:00Z' },
    })).body.unit;
    const before = requests.length;
    const manualEdit = await call('PATCH', `/units/${manual.id}`,
      { version: linked.version, body: 'Portal-only edit' }, undefined, undefined, openTypefully);
    assert.equal(manualEdit.body.unit.typefully.draftId, '913');
    assert.equal(requests.length, before);

    // Moving an externally linked unit's date/time never calls Typefully
    const manualMove = await call('PATCH', `/units/${manual.id}`,
      { version: manualEdit.body.unit.version, plannedDate: '2090-07-20', plannedTime: '14:00' }, undefined, undefined, openTypefully);
    assert.equal(manualMove.status, 200);
    assert.equal(manualMove.body.unit.plannedDate, '2090-07-20');
    assert.equal(requests.length, before);
  });

  it('retro-links existing Typefully drafts via dry-run report and apply without touching Typefully or unit copy/dates', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'test-typefully-token';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

    const handLinked = (await unit({
      title: 'Hand-linked scheduled post', channel: 'alexey-social', body: 'Copy A',
      origin: { type: 'template', ref: 'playbook:x#rl-1' }, plannedDate: '2090-08-01', plannedTime: '10:00',
    })).body.unit;
    await call('POST', `/units/${handLinked.id}/sync`, {
      version: handLinked.version, status: 'scheduled', typefully: { draftId: '2001', scheduledAt: '2090-08-01T08:00:00Z' },
    });

    const unlinkedByCopy = (await unit({
      title: 'Unlinked post matched by copy', channel: 'dtc-x', body: 'Unique DTC X copy for retro-link',
      origin: { type: 'template', ref: 'playbook:x#rl-2' }, plannedDate: '2090-08-02', plannedTime: '11:00',
    })).body.unit;

    const dup1 = (await unit({
      title: 'Duplicate copy A', channel: 'alexey-x', body: 'Repeated copy',
      origin: { type: 'template', ref: 'playbook:x#rl-3' }, plannedDate: '2090-08-03',
    })).body.unit;
    const dup2 = (await unit({
      title: 'Duplicate copy B', channel: 'alexey-x', body: 'Repeated copy',
      origin: { type: 'template', ref: 'playbook:x#rl-4' }, plannedDate: '2090-08-04',
    })).body.unit;
    assert.ok(dup1.id && dup2.id);

    const writeCalls: Array<{ method: string; url: string }> = [];
    const handLinkedPlatforms = { x: { enabled: true, posts: [{ text: 'DRAFT COPY (Typefully)' }] } };
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const method = init.method || 'GET';
      if (method !== 'GET') {
        writeCalls.push({ method, url });
        const payload = JSON.parse(String(init.body || '{}'));
        return Response.json({ id: Number(url.split('/').pop()), status: payload.publish_at ? 'scheduled' : 'draft', scheduled_date: payload.publish_at });
      }
      if (url.includes('/social-sets/188312/drafts?status=draft')) {
        return Response.json({
          results: [
            { id: 2002, status: 'draft', draft_title: 'Ambiguous draft', scheduled_date: null, platforms: { x: { enabled: true, posts: [{ text: 'Repeated copy' }] } } },
            { id: 2003, status: 'draft', draft_title: 'Orphan Typefully draft', scheduled_date: null, platforms: { x: { enabled: true, posts: [{ text: 'No unit has this text' }] } } },
          ],
          count: 2, next: null,
        });
      }
      if (url.includes('/social-sets/188312/drafts?status=scheduled')) {
        return Response.json({
          results: [{ id: 2001, status: 'scheduled', draft_title: 'Hand-linked scheduled post', scheduled_date: '2090-08-01T08:00:00Z', platforms: handLinkedPlatforms }],
          count: 1, next: null,
        });
      }
      if (url.includes('/social-sets/182343/drafts?status=draft')) {
        return Response.json({ results: [], count: 0, next: null });
      }
      if (url.includes('/social-sets/182343/drafts?status=scheduled')) {
        return Response.json({
          results: [{
            id: 3001, status: 'scheduled', draft_title: 'Unlinked post matched by copy', scheduled_date: '2090-08-02T09:00:00Z',
            platforms: { x: { enabled: true, posts: [{ text: 'Unique DTC X copy for retro-link' }] } },
          }],
          count: 1, next: null,
        });
      }
      if (url.includes('/social-sets/188312/drafts/2001')) {
        return Response.json({ id: 2001, status: 'scheduled', scheduled_date: '2090-08-01T08:00:00Z', platforms: handLinkedPlatforms });
      }
      return new Response(null, { status: 404 });
    });

    // 1. Dry-run produces match report without modifying anything
    const dry = await call('POST', '/typefully/retro-link', { dryRun: true }, undefined, undefined, openTypefully);
    assert.equal(dry.status, 200);
    assert.equal(dry.body.dryRun, true);
    assert.equal(dry.body.counts.matched, 2);
    assert.equal(dry.body.counts.alreadyManaged, 0);
    assert.equal(dry.body.counts.ambiguous, 1);
    assert.equal(dry.body.counts.applied, 0);
    assert.equal(dry.body.ambiguous[0].draftId, '2002');
    assert.ok(dry.body.unmatched.some((u: { draftId: string }) => u.draftId === '2003'));
    assert.equal(writeCalls.length, 0);
    assert.equal((await call('GET', `/units/${handLinked.id}`)).body.unit.typefully.managedDraftId, undefined);

    // 2. Apply sets only management fields (managedDraftId, socialSetId, draftId, syncedAt) and never calls Typefully write endpoints
    const applied = await call('POST', '/typefully/retro-link', { dryRun: false }, undefined, undefined, openTypefully);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.dryRun, false);
    assert.equal(applied.body.counts.matched, 2);
    assert.equal(applied.body.counts.applied, 2);
    assert.equal(writeCalls.length, 0);

    const afterHandLinked = (await call('GET', `/units/${handLinked.id}`)).body.unit;
    assert.equal(afterHandLinked.typefully.draftId, '2001');
    assert.equal(afterHandLinked.typefully.managedDraftId, '2001');
    assert.equal(afterHandLinked.typefully.socialSetId, '188312');
    assert.equal(afterHandLinked.plannedDate, '2090-08-01');
    assert.equal(afterHandLinked.plannedTime, '10:00');
    assert.equal(afterHandLinked.body, 'Copy A');
    assert.deepEqual(afterHandLinked.platforms, ['linkedin', 'x', 'threads', 'substack']);

    const afterUnlinked = (await call('GET', `/units/${unlinkedByCopy.id}`)).body.unit;
    assert.equal(afterUnlinked.typefully.draftId, '3001');
    assert.equal(afterUnlinked.typefully.managedDraftId, '3001');
    assert.equal(afterUnlinked.typefully.socialSetId, '182343');

    // 3. Re-running dry-run now reports them as alreadyManaged
    const secondDry = await call('POST', '/typefully/retro-link', { dryRun: true }, undefined, undefined, openTypefully);
    assert.equal(secondDry.body.counts.matched, 0);
    assert.equal(secondDry.body.counts.alreadyManaged, 2);

    // 4. Moving a retro-linked unit's date now moves its Typefully draft
    const movedRetro = await call('PATCH', `/units/${afterHandLinked.id}`,
      { version: afterHandLinked.version, plannedDate: '2090-08-05', plannedTime: '12:00' }, undefined, undefined, openTypefully);
    assert.equal(movedRetro.status, 200);
    assert.equal(movedRetro.body.unit.typefully.scheduledAt, '2090-08-05T10:00:00.000Z');
    assert.equal(writeCalls.length, 1);
    assert.deepEqual(writeCalls[0], { method: 'PATCH', url: 'https://api.typefully.com/v2/social-sets/188312/drafts/2001' });
  });

  it('moves a scheduled Typefully draft on date/time change even while the managed unit is still draft in DataOps', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'test-typefully-token';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });
    const platforms = {
      linkedin: { enabled: true, posts: [{ text: 'Draft unit copy for scheduled Typefully draft' }] },
      x: { enabled: true, posts: [{ text: 'Draft unit copy for scheduled Typefully draft' }] },
      threads: { enabled: true, posts: [{ text: 'Draft unit copy for scheduled Typefully draft' }] },
      substack: { enabled: true, posts: [{ text: 'Draft unit copy for scheduled Typefully draft' }] },
    };
    const draftUnit = (await unit({
      title: 'Draft unit with scheduled Typefully draft',
      channel: 'alexey-social',
      body: 'Draft unit copy for scheduled Typefully draft',
      plannedDate: '2090-09-01',
      plannedTime: '10:00',
    })).body.unit as PromoUnit;
    assert.equal(draftUnit.status, 'draft');

    const unscheduledDraft = (await unit({
      title: 'Draft unit with unscheduled Typefully draft',
      channel: 'dtc-x',
      body: 'Unscheduled draft copy for retro-link',
      plannedDate: '2090-09-02',
      plannedTime: '10:00',
    })).body.unit as PromoUnit;
    assert.equal(unscheduledDraft.status, 'draft');

    const writeCalls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const method = init.method || 'GET';
      if (method !== 'GET') {
        const body = JSON.parse(String(init.body || '{}'));
        writeCalls.push({ method, url, body });
        return Response.json({ id: Number(url.split('/').pop()), status: body.publish_at ? 'scheduled' : 'draft', scheduled_date: body.publish_at });
      }
      if (url.includes('/social-sets/188312/drafts?status=scheduled')) {
        return Response.json({
          results: [{ id: 4101, status: 'scheduled', draft_title: 'Draft scheduled', scheduled_date: '2090-09-01T08:00:00Z', platforms }],
          count: 1, next: null,
        });
      }
      if (url.includes('/social-sets/182343/drafts?status=draft')) {
        return Response.json({
          results: [{ id: 4102, status: 'draft', draft_title: 'Draft unscheduled', scheduled_date: null, platforms: { x: { enabled: true, posts: [{ text: 'Unscheduled draft copy for retro-link' }] } } }],
          count: 1, next: null,
        });
      }
      if (url.includes('/social-sets/') && url.includes('/drafts?status=')) {
        return Response.json({ results: [], count: 0, next: null });
      }
      if (url.includes('/social-sets/188312/drafts/4101')) {
        return Response.json({ id: 4101, status: 'scheduled', scheduled_date: '2090-09-01T08:00:00Z', platforms });
      }
      if (url.includes('/social-sets/182343/drafts/4102')) {
        return Response.json({ id: 4102, status: 'draft', scheduled_date: null, platforms: { x: { enabled: true, posts: [{ text: 'Unscheduled draft copy for retro-link' }] } } });
      }
      return new Response(null, { status: 404 });
    });

    const applied = await call('POST', '/typefully/retro-link', { dryRun: false }, undefined, undefined, openTypefully);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.counts.applied, 2);
    assert.equal(writeCalls.length, 0);

    const managedDraft = (await call('GET', `/units/${draftUnit.id}`)).body.unit as PromoUnit;
    assert.equal(managedDraft.status, 'draft');
    assert.equal(managedDraft.typefully?.managedDraftId, '4101');

    // Non-owner cannot move a scheduled Typefully draft even when DataOps status is draft
    const notOwner = await call('PATCH', `/units/${managedDraft.id}`,
      { version: managedDraft.version, plannedDate: '2090-09-05', plannedTime: '14:00' }, undefined, { 'x-user-id': 'mira' }, openTypefully);
    assert.equal(notOwner.status, 403);
    assert.equal(notOwner.body.code, 'promotion_owner_required');
    assert.equal(writeCalls.length, 0);

    // Owner moving plannedDate/plannedTime moves the scheduled Typefully draft while keeping DataOps status as draft
    const moved = await call('PATCH', `/units/${managedDraft.id}`,
      { version: managedDraft.version, plannedDate: '2090-09-05', plannedTime: '14:00' }, undefined, undefined, openTypefully);
    assert.equal(moved.status, 200);
    assert.equal(moved.body.unit.status, 'draft');
    assert.equal(moved.body.unit.plannedDate, '2090-09-05');
    assert.equal(moved.body.unit.plannedTime, '14:00');
    assert.equal(moved.body.unit.typefully.scheduledAt, '2090-09-05T12:00:00.000Z');
    assert.equal(writeCalls.length, 1);
    assert.deepEqual(writeCalls[0], {
      method: 'PATCH',
      url: 'https://api.typefully.com/v2/social-sets/188312/drafts/4101',
      body: { publish_at: '2090-09-05T12:00:00.000Z' },
    });

    // Moving an unscheduled Typefully draft on a draft-status unit does NOT schedule it in Typefully
    const managedUnscheduled = (await call('GET', `/units/${unscheduledDraft.id}`)).body.unit as PromoUnit;
    const movedUnscheduled = await call('PATCH', `/units/${managedUnscheduled.id}`,
      { version: managedUnscheduled.version, plannedDate: '2090-09-06', plannedTime: '15:00' }, undefined, undefined, openTypefully);
    assert.equal(movedUnscheduled.status, 200);
    assert.equal(movedUnscheduled.body.unit.status, 'draft');
    assert.equal(writeCalls.length, 1);
  });
  it('syncs Typefully: links confident matches on its own, asks about the rest one at a time, and remembers ignored drafts', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'test-typefully-token';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });
    const make = async (fields: Record<string, unknown>) => (await unit({ origin: { type: 'template', ref: `playbook:sync#${Math.random()}` }, ...fields })).body.unit as PromoUnit;

    const clearCopy = 'Our free LLM Zoomcamp starts on Monday. Six weeks of RAG, agents and evaluation, all online at https://datatalks.club/llm';
    const clear = await make({ title: 'Sync clear match', channel: 'dtc-social', body: `LinkedIn\n${clearCopy}\n\nX\nLLM Zoomcamp starts Monday`, plannedDate: '2091-01-05', plannedTime: '09:00' });
    const twinCopy = 'Product Shipping with AI, cohort 1 opens next week. Reply if you want the syllabus.';
    const twinA = await make({ title: 'Post: Product Shipping with AI, Cohort 1', channel: 'alexey-linkedin', body: twinCopy, plannedDate: '2091-01-06' });
    const twinB = await make({ title: 'Post: Product Shipping with AI, Cohort 1', channel: 'alexey-linkedin', body: twinCopy, plannedDate: '2091-01-09' });
    const fuzzy = await make({ title: 'Evals in CI workshop reminder', channel: 'alexey-x', body: 'Join us for the Evals in CI workshop tomorrow with pipelines and real regression tests', plannedDate: '2091-01-10' });
    const lateCopy = 'The office hours recording is up, with every question from the chat answered in order.';
    const late = await make({ title: 'Office hours recording', channel: 'alexey-x', body: lateCopy, plannedDate: '2091-01-12' });

    const draft = (id: number, platforms: Record<string, string[]>, extra: Record<string, unknown> = {}) => ({
      id, status: 'draft', draft_title: '', scheduled_date: null,
      platforms: Object.fromEntries(Object.entries(platforms).map(([name, posts]) => [name, { enabled: true, posts: posts.map((text) => ({ text })) }])),
      ...extra,
    });
    const drafts: Record<string, Array<Record<string, unknown>>> = {
      // Punctuation and spacing differ; the words are the same.
      182343: [draft(4001, { linkedin: [clearCopy.replace('. ', '!  ').toUpperCase()] }, { status: 'scheduled', scheduled_date: '2091-01-05T08:00:00Z' })],
      188312: [
        draft(4002, { linkedin: [twinCopy] }),
        draft(4003, { x: ['Tomorrow: the evals in CI workshop, live, with real regression tests'] }, { draft_title: 'Evals in CI workshop' }),
        draft(4004, { x: ['Nothing related here at all, a zebra and a quokka'] }),
        // Same copy, but scheduled ten days away from the plan: ask, do not link.
        draft(4005, { x: [lateCopy] }, { status: 'scheduled', scheduled_date: '2091-01-22T10:00:00Z' }),
      ],
    };
    const writes: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const method = init.method || 'GET';
      if (method !== 'GET') {
        writes.push(`${method} ${url}`);
        return new Response(null, { status: 500 });
      }
      const list = url.match(/social-sets\/(\d+)\/drafts\?status=(\w+)/);
      if (list) {
        const results = (drafts[list[1]] || []).filter((item) => item.status === list[2]).map(({ platforms: _p, ...rest }) => rest);
        return Response.json({ results, count: results.length, next: null });
      }
      const one = url.match(/social-sets\/(\d+)\/drafts\/(\d+)/);
      const found = one && (drafts[one[1]] || []).find((item) => String(item.id) === one[2]);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    });
    type Draft = { draftId: string; state: string; unitId: string | null; alternatives: Array<{ unitId: string }>; posts: Record<string, string[]> };
    const byId = (body: { drafts: Draft[] }, id: string) => body.drafts.find((item) => item.draftId === id)!;

    assert.equal((await call('GET', '/typefully/sync', undefined, undefined, { 'x-user-id': 'mira' }, openTypefully)).status, 403);

    // GET shows what a sync would do without linking anything.
    const preview = await call('GET', '/typefully/sync', undefined, undefined, undefined, openTypefully);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.applied, false);
    assert.deepEqual({ state: byId(preview.body, '4001').state, unitId: byId(preview.body, '4001').unitId }, { state: 'auto', unitId: clear.id });
    assert.equal((await call('GET', `/units/${clear.id}`)).body.unit.typefully, undefined);

    const synced = await call('POST', '/typefully/sync', {}, undefined, undefined, openTypefully);
    assert.equal(synced.status, 200);
    assert.equal(synced.body.counts.autoLinked, 1);
    // Twins: same copy on two posts, so it asks, with the other twin as the alternative.
    const twin = byId(synced.body, '4002');
    assert.equal(twin.state, 'review');
    assert.deepEqual([twin.unitId, twin.alternatives[0].unitId].sort(), [twinA.id, twinB.id].sort());
    assert.deepEqual(twin.posts, { linkedin: [twinCopy] });
    // Reworded copy: a guess, not a link.
    assert.deepEqual({ state: byId(synced.body, '4003').state, unitId: byId(synced.body, '4003').unitId }, { state: 'review', unitId: fuzzy.id });
    assert.deepEqual({ state: byId(synced.body, '4005').state, unitId: byId(synced.body, '4005').unitId }, { state: 'review', unitId: late.id });
    assert.equal(byId(synced.body, '4004').state, 'review');
    const views = new Map(synced.body.units.map((item: { unitId: string }) => [item.unitId, item]));
    assert.equal((views.get(clear.id) as { linkable: boolean }).linkable, false);
    assert.equal((views.get(fuzzy.id) as { body: string; linkable: boolean }).linkable, true);
    assert.equal((views.get(fuzzy.id) as { socialSetId: string }).socialSetId, '188312');

    const afterClear = (await call('GET', `/units/${clear.id}`)).body.unit;
    assert.deepEqual(
      { draftId: afterClear.typefully.draftId, managedDraftId: afterClear.typefully.managedDraftId, socialSetId: afterClear.typefully.socialSetId },
      { draftId: '4001', managedDraftId: '4001', socialSetId: '182343' },
    );
    // An approved post whose DataOps copy/platforms differ from the linked draft is flagged as a conflict rather than silently overwritten.
    assert.deepEqual(afterClear.platforms, ['linkedin', 'x']);
    assert.equal(afterClear.body, clear.body);
    assert.equal(afterClear.typefully.syncState, 'conflict');
    assert.ok(afterClear.typefully.copyHashes.linkedin);
    assert.equal(afterClear.plannedDate, clear.plannedDate);
    // Explicitly taking Typefully's version resolves the conflict and records a 'typefully' version.
    const resolvedClear = await call('POST', `/units/${clear.id}/typefully/resolve`, { version: afterClear.version, resolution: 'take-typefully' }, undefined, undefined, openTypefully);
    assert.equal(resolvedClear.status, 200);
    assert.deepEqual(resolvedClear.body.unit.platforms, ['linkedin']);
    assert.equal(resolvedClear.body.unit.body, clearCopy.replace('. ', '!  ').toUpperCase());
    assert.equal(resolvedClear.body.unit.versions.at(-1).kind, 'typefully');
    assert.equal(resolvedClear.body.unit.typefully.syncState, 'in_sync');
    assert.equal(resolvedClear.body.unit.status, 'scheduled');
    // Unlinked scheduled draft 4005 was imported into standalone:typefully-unassigned so no scheduled Typefully post is invisible.
    assert.ok(synced.body.imported.includes('tf-188312-4005'));

    // Link one by hand; a second claim on the draft is refused.
    const picked = await call('POST', '/typefully/link', { unitId: twinA.id, draftId: '4002', socialSetId: '188312' }, undefined, undefined, openTypefully);
    assert.equal(picked.status, 200);
    assert.equal(picked.body.unit.typefully.managedDraftId, '4002');
    assert.equal(picked.body.unit.body, twinCopy);
    assert.deepEqual(picked.body.unit.platforms, ['linkedin']);
    assert.equal((await call('POST', '/typefully/link', { unitId: twinA.id, draftId: '4002' }, undefined, undefined, openTypefully)).body.alreadyLinked, true);
    const taken = await call('POST', '/typefully/link', { unitId: twinB.id, draftId: '4002' }, undefined, undefined, openTypefully);
    assert.equal(taken.body.code, 'draft_already_linked');
    assert.equal((await call('POST', '/typefully/link', { unitId: twinB.id, draftId: '4001', socialSetId: '182343' }, undefined, undefined, openTypefully)).body.code, 'social_set_mismatch');
    assert.equal((await call('POST', '/typefully/link', { unitId: twinB.id, draftId: '9999' }, undefined, undefined, openTypefully)).body.code, 'draft_not_found');

    // Not in DataOps: remembered, so the sync stops asking; undo asks again.
    assert.equal((await call('PUT', '/typefully/ignored/188312/4004', undefined, undefined, { 'x-user-id': 'mira' }, openTypefully)).status, 403);
    assert.deepEqual((await call('PUT', '/typefully/ignored/188312/4004', undefined, undefined, undefined, openTypefully)).body, { socialSetId: '188312', draftId: '4004', ignored: true });
    assert.equal((await call('PUT', '/typefully/ignored/999/4004', undefined, undefined, undefined, openTypefully)).body.code, 'invalid_social_set');
    // A second copy of an already-linked post is a leftover: no guess, flagged as a duplicate.
    drafts[182343].push(draft(4006, { linkedin: [clearCopy] }));
    const rerun = await call('POST', '/typefully/sync', {}, undefined, undefined, openTypefully);
    assert.deepEqual(
      { state: byId(rerun.body, '4006').state, unitId: byId(rerun.body, '4006').unitId, duplicateOf: (byId(rerun.body, '4006') as Draft & { duplicateOf?: string }).duplicateOf },
      { state: 'review', unitId: null, duplicateOf: clear.id },
    );
    assert.equal(byId(rerun.body, '4001').state, 'linked');
    assert.equal(byId(rerun.body, '4002').state, 'linked');
    assert.equal(byId(rerun.body, '4004').state, 'ignored');
    assert.equal(byId(rerun.body, '4005').state, 'linked');
    assert.deepEqual({ ...rerun.body.counts, missing: 0 }, {
      autoLinked: 0, alreadyLinked: 3, toReview: 2, ignored: 1, missing: 0, editedInTypefully: 0, conflicts: 0, refreshed: 0,
    });
    // Every draft left for review says why.
    const reasons = Object.fromEntries(rerun.body.drafts.filter((item: Draft) => item.state === 'review')
      .map((item: Draft & { reason: string }) => [item.draftId, item.reason]));
    assert.deepEqual(reasons, { 4003: 'low_score', 4006: 'duplicate_of_linked' });
    assert.ok(rerun.body.reasons.date_far);

    // Edited in Typefully: the dry run says so, the sync brings the new text in.
    (drafts[182343][0].platforms as any).linkedin.posts = [{ text: 'Edited in Typefully' }];
    const drifted = await call('GET', '/typefully/sync', undefined, undefined, undefined, openTypefully);
    assert.deepEqual((byId(drifted.body, '4001') as Draft & { drift: unknown }).drift, { state: 'typefully_edited', platforms: ['linkedin'] });
    const refreshed = await call('POST', '/typefully/sync', {}, undefined, undefined, openTypefully);
    assert.deepEqual(refreshed.body.refreshed, [clear.id]);
    assert.equal((await call('GET', `/units/${clear.id}`)).body.unit.body, 'Edited in Typefully');
    assert.equal((byId((await call('GET', '/typefully/sync', undefined, undefined, undefined, openTypefully)).body, '4001') as any).drift.state, 'in_sync');
    await call('DELETE', '/typefully/ignored/188312/4004', undefined, undefined, undefined, openTypefully);
    assert.equal(byId((await call('GET', '/typefully/sync', undefined, undefined, undefined, openTypefully)).body, '4004').state, 'review');
    assert.deepEqual(writes, [], 'sync, link and ignore never write to Typefully');
  });
});
