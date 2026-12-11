import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { upsertTextTemplate } from '../src/db/textTemplates';
import { TABLE_CARDS, TABLE_INTAKE, TABLE_MARKETING, TABLE_TEMPLATES, TABLE_USERS } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handler } from '../src/handler';
import { getEmailQueueItem } from '../src/emailQueue/repository';
import { automationsOverview } from '../src/automations/view';
import {
  UNASSIGNED_TYPEFULLY_OCCASION,
  addDays,
  berlinToday,
  copyTextHash,
  effectiveScheduleMode,
  type PromoUnit,
} from '../src/promotion/model';
import { getTypefullySyncStates, getUnit, putUnit } from '../src/promotion/store';
import { managedTypefully, openTypefully, utcToBerlinDateTime } from '../src/promotion/typefully';
import { runTypefullyReconcile } from '../src/promotion/typefullySyncJob';
import { reconcileAutoDispatch } from '../src/promotion/autoDispatch';
import { handlePromotionRoutes } from '../src/routes/promotion';

const today = berlinToday();

describe('Promotion: unified scheduling and two-way Typefully sync', () => {
  let client: DynamoDBDocumentClient;
  let savedEndpoint: string | undefined;

  before(async () => {
    process.env.SKIP_AUTH = 'true';
    savedEndpoint = process.env.DYNAMODB_ENDPOINT;
    const port = await startLocal();
    process.env.DYNAMODB_ENDPOINT = `http://127.0.0.1:${port}`;
    client = await getClient(port);
    await createTables(client);

    await client.send(new PutCommand({
      TableName: TABLE_TEMPLATES,
      Item: { PK: 'TEMPLATE#tpl-webinar', SK: 'TEMPLATE#tpl-webinar', id: 'tpl-webinar', type: 'webinar', name: 'Webinar', version: 1, taskDefinitions: [] },
    }));
    await client.send(new PutCommand({
      TableName: TABLE_CARDS,
      Item: {
        PK: 'CARD#evt1', SK: 'CARD#evt1', id: 'evt1', version: 1, title: 'Unified Launch Webinar', status: 'active', stage: 'preparation',
        anchorDate: addDays(today, 25), taskCount: 0, openTaskCount: 0, templateId: 'tpl-webinar', templateVersion: 1,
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
    if (savedEndpoint === undefined) delete process.env.DYNAMODB_ENDPOINT;
    else process.env.DYNAMODB_ENDPOINT = savedEndpoint;
    await stopLocal();
  });

  async function call(
    method: string,
    suffix: string,
    body?: unknown,
    headers?: Record<string, string>,
    typefully: typeof openTypefully | null = null,
    query?: Record<string, string>,
  ) {
    const res = await handlePromotionRoutes(`/api/promotion${suffix}`, method, {
      httpMethod: method,
      path: `/api/promotion${suffix}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers,
      queryStringParameters: query || null,
    }, client, typefully);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  function makeDraft(
    id: number,
    platforms: Record<string, string[]>,
    extra: Record<string, unknown> = {},
  ) {
    return {
      id,
      status: 'scheduled',
      draft_title: '',
      scheduled_date: '2092-07-15T07:00:00Z',
      updated_at: '2092-07-01T10:00:00Z',
      share_url: `https://typefully.com/share/${id}`,
      platforms: Object.fromEntries(
        Object.entries(platforms).map(([name, posts]) => [
          name,
          { enabled: true, posts: posts.map((text) => ({ text })) },
        ]),
      ),
      ...extra,
    };
  }

  it('filters units by effective schedule mode alongside the date and channel', async () => {
    const plannedDate = addDays(today, 30);
    const fixtures = [
      { title: 'Legacy Typefully', channel: 'dtc-social' },
      { title: 'Legacy manual', channel: 'dtc-slack' },
      { title: 'Legacy external', channel: 'maven-broadcast', externalSchedule: { provider: 'maven', externalId: 'legacy-broadcast' } },
      { title: 'Explicit Typefully', channel: 'alexey-social', scheduleMode: 'typefully' },
      { title: 'Explicit manual', channel: 'dtc-social', scheduleMode: 'manual' },
      { title: 'Explicit external', channel: 'dtc-slack', scheduleMode: 'external' },
      { title: 'Explicit automatic', channel: 'email', scheduleMode: 'dataops-auto' },
    ];
    for (const fixture of fixtures) {
      const created = await call('POST', '/units', { occasionKey: 'card:evt1', plannedDate, ...fixture });
      assert.equal(created.status, 201, fixture.title);
    }

    const dateRange = { from: plannedDate, to: plannedDate };
    const expected = {
      typefully: ['Explicit Typefully', 'Legacy Typefully'],
      manual: ['Explicit manual', 'Legacy manual'],
      external: ['Explicit external', 'Legacy external'],
      'dataops-auto': ['Explicit automatic'],
    };
    for (const [scheduleMode, titles] of Object.entries(expected)) {
      const result = await call('GET', '/units', undefined, undefined, null, { ...dateRange, scheduleMode });
      assert.equal(result.status, 200);
      assert.deepEqual(result.body.units.map((unit: PromoUnit) => unit.title).sort(), titles);
    }
    const combined = await call('GET', '/units', undefined, undefined, null, { ...dateRange, scheduleMode: 'manual', channel: 'dtc-social' });
    assert.equal(combined.status, 200);
    assert.deepEqual(combined.body.units.map((unit: PromoUnit) => unit.title), ['Explicit manual']);

    const invalid = await call('GET', '/units', undefined, undefined, null, { ...dateRange, scheduleMode: 'unknown' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'invalid_query');
  });

  it('validates all 4 scheduleMode values and rejects dataops-auto on unsupported channels', async () => {
    // 1. typefully rejected on non-Typefully channel
    const badTypefully = await call('POST', '/units', {
      occasionKey: 'card:evt1', channel: 'maven-broadcast', title: 'Bad mode',
      plannedDate: addDays(today, 10), scheduleMode: 'typefully',
    });
    assert.equal(badTypefully.status, 400);
    assert.equal(badTypefully.body.code, 'invalid_schedule_mode');

    // 2. dataops-auto rejected on maven-broadcast, dtc-slack, telegram, alexey-social
    for (const channel of ['maven-broadcast', 'dtc-slack', 'telegram', 'alexey-social']) {
      const refused = await call('POST', '/units', {
        occasionKey: 'card:evt1', channel, title: `No auto on ${channel}`,
        plannedDate: addDays(today, 10), scheduleMode: 'dataops-auto',
      });
      assert.equal(refused.status, 400, channel);
      assert.equal(refused.body.code, 'unsupported_auto_channel', channel);
      assert.match(refused.body.error, /no safe DataOps automatic executor/);
    }

    // 3. external mode on Maven broadcast with verified provider metadata & zero external dispatch
    const maven = await call('POST', '/units', {
      occasionKey: 'card:evt1',
      channel: 'maven-broadcast',
      title: 'Maven cohort broadcast',
      body: 'Join the cohort on Monday.',
      target: 'AI Engineering Cohort 3',
      plannedDate: addDays(today, 10),
      plannedTime: '14:00',
      scheduleMode: 'external',
      externalSchedule: {
        provider: 'maven',
        externalId: 'mvn-bc-42',
        url: 'https://maven.com/broadcasts/mvn-bc-42',
        scheduledAt: '2092-07-15T12:00:00Z',
        verifiedAt: '2092-07-01T09:00:00Z',
        verifiedBy: 'alexey',
        note: 'Scheduled directly in Maven dashboard',
      },
    });
    assert.equal(maven.status, 201);
    assert.equal(maven.body.unit.scheduleMode, 'external');
    assert.equal(maven.body.unit.externalSchedule.provider, 'maven');
    assert.equal(maven.body.unit.externalSchedule.externalId, 'mvn-bc-42');

    // Approve Maven external unit: never dispatches externally
    const approvedMaven = await call('POST', `/units/${maven.body.unit.id}/approve`, { version: maven.body.unit.version }, undefined, openTypefully);
    assert.equal(approvedMaven.status, 200);
    assert.equal(approvedMaven.body.unit.status, 'approved');
    assert.equal(approvedMaven.body.unit.scheduleMode, 'external');

    // 4. manual mode preserves verified outcome without dispatching
    const manual = await call('POST', '/units', {
      occasionKey: 'card:evt1',
      channel: 'dtc-slack',
      title: 'Slack reminder',
      body: 'Event starts in 1 hour!',
      target: '#announcements',
      plannedDate: addDays(today, 10),
      scheduleMode: 'manual',
    });
    assert.equal(manual.status, 201);
    assert.equal(manual.body.unit.scheduleMode, 'manual');
    const syncedManual = await call('POST', `/units/${manual.body.unit.id}/sync`, {
      version: manual.body.unit.version,
      status: 'published',
      externalUrl: 'https://datatalks.slack.com/archives/C123/p999',
    });
    assert.equal(syncedManual.status, 200);
    assert.equal(syncedManual.body.unit.status, 'published');
    assert.equal(syncedManual.body.unit.externalUrl, 'https://datatalks.slack.com/archives/C123/p999');
    assert.equal(syncedManual.body.unit.scheduleMode, 'manual');

    // 5. externalSchedule validation rejects bad URL and bad timestamp
    const badExtUrl = await call('POST', '/units', {
      occasionKey: 'card:evt1', channel: 'maven-broadcast', title: 'Bad url',
      plannedDate: addDays(today, 10), scheduleMode: 'external',
      externalSchedule: { provider: 'maven', url: 'javascript:alert(1)' },
    });
    assert.equal(badExtUrl.status, 400);
    assert.equal(badExtUrl.body.code, 'invalid_url');

    const badExtTime = await call('POST', '/units', {
      occasionKey: 'card:evt1', channel: 'maven-broadcast', title: 'Bad time',
      plannedDate: addDays(today, 10), scheduleMode: 'external',
      externalSchedule: { provider: 'maven', scheduledAt: 'not-a-date' },
    });
    assert.equal(badExtTime.status, 400);
    assert.equal(badExtTime.body.code, 'invalid_external_schedule');
  });

  it('dispatches approved dataops-auto email units idempotently through emailQueue and reconciles sent receipts', async () => {
    const created = await call('POST', '/units', {
      occasionKey: 'card:evt1',
      channel: 'email',
      title: 'Webinar reminder email',
      body: 'Hello! The webinar starts soon.',
      target: 'subscriber@example.test',
      plannedDate: '2092-07-15',
      plannedTime: '11:00',
      scheduleMode: 'dataops-auto',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.unit.scheduleMode, 'dataops-auto');
    assert.equal(created.body.unit.status, 'draft');

    // Approving with explicit human reviewer enqueues into emailQueue with deterministic idempotencyKey
    const approved = await call('POST', `/units/${created.body.unit.id}/approve`, {
      version: created.body.unit.version,
      approvedBy: 'alexey',
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.unit.status, 'scheduled');
    assert.equal(approved.body.unit.autoDispatch.executor, 'email-outbox');
    assert.equal(approved.body.unit.autoDispatch.status, 'queued');
    assert.equal(approved.body.unit.autoDispatch.idempotencyKey, `promo-unit:${created.body.unit.id}`);
    // Summer CEST (UTC+2): 11:00 Berlin == 09:00 UTC
    assert.equal(approved.body.unit.autoDispatch.scheduledAt, '2092-07-15T09:00:00.000Z');

    const queueId = approved.body.unit.autoDispatch.queueId;
    const queuedItem = await getEmailQueueItem(client, queueId);
    assert.ok(queuedItem);
    assert.equal(queuedItem.status, 'scheduled');
    assert.equal(queuedItem.basis, 'custom');
    assert.equal(queuedItem.approval?.basis, 'alexey');
    assert.equal(queuedItem.approval?.reviewedBy, 'alexey');
    assert.equal(queuedItem.sendAfter, '2092-07-15T09:00:00.000Z');
    assert.equal(queuedItem.content.recipients[0].email, 'subscriber@example.test');

    // Re-running reconcileAutoDispatch is idempotent (no duplicate enqueue)
    const secondRun = await reconcileAutoDispatch(client, { now: '2092-07-01T10:05:00Z' });
    assert.equal(secondRun.queued.length, 0);

    // Simulate emailQueue drain marking the item as sent
    await client.send(new UpdateCommand({
      TableName: TABLE_INTAKE,
      Key: { PK: 'EMAILQ', SK: `ITEM#${queueId}` },
      UpdateExpression: 'SET #status = :sent, receipt = :receipt, updatedAt = :now',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':sent': 'sent',
        ':now': '2092-07-15T09:01:00Z',
        ':receipt': {
          provider: 'gmail',
          messageId: 'gmail-msg-9001',
          subject: 'Webinar reminder email',
          to: ['subscriber@example.test'],
          cc: [],
          sentAt: '2092-07-15T09:01:00Z',
        },
      },
    }));

    const afterSend = await reconcileAutoDispatch(client, { now: '2092-07-15T09:05:00Z' });
    assert.deepEqual(afterSend.sent, [created.body.unit.id]);

    const publishedUnit = await getUnit(client, created.body.unit.id);
    assert.equal(publishedUnit?.status, 'published');
    assert.equal(publishedUnit?.autoDispatch?.status, 'sent');
    assert.equal(publishedUnit?.autoDispatch?.messageId, 'gmail-msg-9001');
    assert.equal(publishedUnit?.autoDispatch?.dispatchedAt, '2092-07-15T09:01:00Z');
  });

  it('imports native-only Typefully schedules for both sets without owner approval, excludes unassigned from coverageGaps, and attaches to an occasion', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

    const remoteBySet: Record<string, Array<ReturnType<typeof makeDraft>>> = {
      // Summer CEST (UTC+2): 2092-07-15T07:30:00Z -> 2092-07-15 09:30 Berlin
      188312: [
        makeDraft(7101, { linkedin: ['Native Alexey post from Typefully'] }, {
          draft_title: 'Alexey native schedule',
          scheduled_date: '2092-07-15T07:30:00Z',
          updated_at: '2092-07-01T11:00:00Z',
        }),
      ],
      // Winter CET (UTC+1): 2092-01-15T08:15:00Z -> 2092-01-15 09:15 Berlin
      182343: [
        makeDraft(7201, { linkedin: ['Native DTC post'], x: ['Native DTC X post'] }, {
          draft_title: 'DTC native schedule',
          scheduled_date: '2092-01-15T08:15:00Z',
          updated_at: '2092-07-01T11:05:00Z',
        }),
      ],
    };

    const writeCalls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const method = (init.method || 'GET').toUpperCase();
      if (method !== 'GET') {
        writeCalls.push(`${method} ${url}`);
        return new Response(null, { status: 500 });
      }
      const listMatch = url.match(/social-sets\/(\d+)\/drafts\?status=(\w+)/);
      if (listMatch) {
        const results = (remoteBySet[listMatch[1]] || []).filter((d) => d.status === listMatch[2]);
        return Response.json({ results, count: results.length, next: null });
      }
      const getMatch = url.match(/social-sets\/(\d+)\/drafts\/(\d+)/);
      if (getMatch) {
        const found = (remoteBySet[getMatch[1]] || []).find((d) => String(d.id) === getMatch[2]);
        return found ? Response.json(found) : new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    });

    const first = await runTypefullyReconcile(client, { connect: openTypefully, now: '2092-07-01T12:00:00Z', force: true });
    assert.equal(first.skippedByLease, false);
    assert.deepEqual(first.imported.sort(), ['tf-182343-7201', 'tf-188312-7101']);
    assert.equal(writeCalls.length, 0, 'import never creates a second provider draft');

    // Verify Alexey imported unit (summer DST + fewer than 4 platforms + NOT owner approved)
    const alexeyUnit = await getUnit(client, 'tf-188312-7101');
    assert.ok(alexeyUnit);
    assert.equal(alexeyUnit.occasionKey, UNASSIGNED_TYPEFULLY_OCCASION);
    assert.equal(alexeyUnit.needsOccasion, true);
    assert.equal(alexeyUnit.channel, 'alexey-social');
    assert.deepEqual(alexeyUnit.platforms, ['linkedin']);
    assert.equal(alexeyUnit.plannedDate, '2092-07-15');
    assert.equal(alexeyUnit.plannedTime, '09:30');
    assert.equal(alexeyUnit.status, 'scheduled');
    assert.equal(alexeyUnit.approvalMark, 'none');
    assert.equal(alexeyUnit.approval, undefined);
    assert.equal(alexeyUnit.scheduleMode, 'typefully');
    assert.ok(alexeyUnit.typefully?.copyHashes?.linkedin);

    // Verify DTC imported unit (winter CET)
    const dtcUnit = await getUnit(client, 'tf-182343-7201');
    assert.ok(dtcUnit);
    assert.equal(dtcUnit.channel, 'dtc-social');
    assert.equal(dtcUnit.plannedDate, '2092-01-15');
    assert.equal(dtcUnit.plannedTime, '09:15');
    assert.equal(dtcUnit.approvalMark, 'none');

    // Repeated sync is 100% idempotent: no duplicate units, no duplicate versions
    const second = await runTypefullyReconcile(client, { connect: openTypefully, now: '2092-07-01T12:10:00Z', force: true });
    assert.equal(second.imported.length, 0);
    assert.equal(second.updated.length, 0);
    const alexeyAfterSecond = await getUnit(client, 'tf-188312-7101');
    assert.equal(alexeyAfterSecond?.version, alexeyUnit.version);
    assert.equal(alexeyAfterSecond?.versions.length, 1);

    // Plan shows unassigned occasion with zero coverageGaps
    const planRes = await call('GET', '/plan', undefined, undefined, null, { from: '2092-01-01', to: '2092-12-31' });
    assert.equal(planRes.status, 200);
    const unassignedOcc = planRes.body.occasions.find((o: { key: string }) => o.key === UNASSIGNED_TYPEFULLY_OCCASION);
    assert.ok(unassignedOcc);
    assert.equal(unassignedOcc.gaps.length, 0);
    assert.ok(planRes.body.typefullySync.unassignedCount >= 2);

    // Attach imported 1-platform alexey-social unit to card:evt1 cleanly without crashing on 4-platform rule
    const attached = await call('POST', '/units/tf-188312-7101/attach-occasion', {
      version: alexeyUnit.version,
      occasionKey: 'card:evt1',
    });
    assert.equal(attached.status, 200);
    assert.equal(attached.body.unit.occasionKey, 'card:evt1');
    assert.equal(attached.body.unit.needsOccasion, undefined);
    assert.deepEqual(attached.body.unit.platforms, ['linkedin']);
    assert.equal(attached.body.unit.typefully.draftId, '7101');
    assert.equal(attached.body.unit.status, 'scheduled');
  });

  it('handles copy conflicts, schedule conflicts, missing 404 drafts, publish receipts, and explicit resolution', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

    // Create a linked unit in sync
    const created = await call('POST', '/units', {
      occasionKey: 'card:evt1',
      channel: 'dtc-social',
      platforms: ['linkedin', 'x'],
      title: 'Conflict & receipt test',
      body: 'Original shared copy',
      plannedDate: '2092-08-10',
      plannedTime: '10:00',
    });
    const baseUnit = created.body.unit as PromoUnit;
    const initialSchedule = '2092-08-10T08:00:00Z';

    let remoteDraft: Record<string, any> | null = makeDraft(8801, {
      linkedin: ['Original shared copy'],
      x: ['Original shared copy'],
    }, {
      status: 'scheduled',
      scheduled_date: initialSchedule,
      updated_at: '2092-07-02T09:00:00Z',
    });

    const patchPayloads: any[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const method = (init.method || 'GET').toUpperCase();
      if (method === 'PATCH') {
        const payload = JSON.parse(String(init.body || '{}'));
        patchPayloads.push(payload);
        if (remoteDraft) {
          remoteDraft.scheduled_date = payload.publish_at ?? null;
          remoteDraft.status = payload.publish_at ? 'scheduled' : 'draft';
          remoteDraft.updated_at = '2092-07-02T12:00:00Z';
        }
        return Response.json(remoteDraft);
      }
      const listMatch = url.match(/social-sets\/(\d+)\/drafts\?status=(\w+)/);
      if (listMatch) {
        const results = listMatch[1] === '182343' && remoteDraft && remoteDraft.status === listMatch[2] ? [remoteDraft] : [];
        return Response.json({ results, count: results.length, next: null });
      }
      const getMatch = url.match(/social-sets\/(\d+)\/drafts\/(\d+)/);
      if (getMatch && getMatch[2] === '8801') {
        return remoteDraft ? Response.json(remoteDraft) : new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    });

    // Link via /typefully/link — draft keeps DataOps copy and stores copyHashes cleanly
    const linked = await call('POST', '/typefully/link', {
      unitId: baseUnit.id, draftId: '8801', socialSetId: '182343', version: baseUnit.version,
    }, undefined, openTypefully);
    assert.equal(linked.status, 200);
    assert.ok(linked.body.unit.typefully.copyHashes.linkedin);
    assert.equal(linked.body.unit.typefully.syncState, 'in_sync');

    // Simulate BOTH sides editing copy (DataOps directly in DB + Typefully remotely)
    const afterLink = (await getUnit(client, baseUnit.id))!;
    await putUnit(client, {
      ...afterLink,
      status: 'scheduled',
      body: 'DataOps local edit',
      plannedDate: '2092-08-11',
      plannedTime: '11:00',
      version: afterLink.version + 1,
    });
    remoteDraft!.platforms.linkedin.posts = [{ text: 'Typefully remote edit' }];
    remoteDraft!.scheduled_date = '2092-08-12T08:00:00Z';
    remoteDraft!.updated_at = '2092-07-02T10:00:00Z';

    const conflicted = await runTypefullyReconcile(client, {
      connect: openTypefully, socialSetIds: ['182343'], now: '2092-07-02T10:05:00Z', force: true,
    });
    assert.deepEqual(conflicted.conflicts, [baseUnit.id]);

    const conflictUnit = (await getUnit(client, baseUnit.id))!;
    assert.equal(conflictUnit.typefully?.syncState, 'conflict');
    assert.equal(conflictUnit.body, 'DataOps local edit', 'conflict does not overwrite DataOps copy');
    assert.ok(conflictUnit.typefully?.conflictPlatforms?.includes('linkedin'));
    assert.ok(conflictUnit.typefully?.conflictSchedule);

    // Resolve with keep-dataops -> pushes DataOps copy + schedule to Typefully
    const kept = await call('POST', `/units/${baseUnit.id}/typefully/resolve`, {
      version: conflictUnit.version, resolution: 'keep-dataops',
    }, undefined, openTypefully);
    assert.equal(kept.status, 200);
    assert.equal(kept.body.unit.typefully.syncState, 'in_sync');
    assert.equal(kept.body.unit.body, 'DataOps local edit');
    assert.equal(patchPayloads.length, 1);

    // Now test publish receipt: Typefully publishes the draft
    remoteDraft = {
      ...remoteDraft!,
      status: 'published',
      published_at: '2092-08-11T09:00:05Z',
      updated_at: '2092-08-11T09:00:05Z',
      linkedin_published_url: 'https://linkedin.com/posts/8801',
      x_published_url: 'https://x.com/dtc/status/8801',
    };
    const pubRun = await runTypefullyReconcile(client, {
      connect: openTypefully, socialSetIds: ['182343'], now: '2092-08-11T09:10:00Z', force: true,
    });
    assert.deepEqual(pubRun.published, [baseUnit.id]);
    const pubUnit = (await getUnit(client, baseUnit.id))!;
    assert.equal(pubUnit.status, 'published');
    assert.equal(pubUnit.typefully?.publishedAt, '2092-08-11T09:00:05Z');
    assert.equal(pubUnit.typefully?.publishedUrls?.linkedin, 'https://linkedin.com/posts/8801');
    assert.equal(pubUnit.typefully?.publishedUrls?.x, 'https://x.com/dtc/status/8801');
    assert.equal(pubUnit.externalUrl, 'https://linkedin.com/posts/8801');

    // Now test 404 missing draft on another unit + unlink resolution
    const missingCreated = await call('POST', '/units', {
      occasionKey: 'card:evt1', channel: 'dtc-x', title: 'Will go 404',
      body: 'Draft copy', plannedDate: '2092-08-15', plannedTime: '10:00',
    });
    const mUnit = missingCreated.body.unit as PromoUnit;
    await putUnit(client, {
      ...mUnit,
      status: 'scheduled',
      typefully: {
        socialSetId: '182343',
        draftId: '9999',
        managedDraftId: '9999',
        syncedAt: '2092-07-01T00:00:00Z',
        remoteStatus: 'scheduled',
        syncState: 'in_sync',
      },
      version: mUnit.version + 1,
    });
    const missRun = await runTypefullyReconcile(client, {
      connect: openTypefully, socialSetIds: ['182343'], now: '2092-08-11T09:20:00Z', force: true,
    });
    assert.ok(missRun.missing.includes(mUnit.id));
    const afterMiss = (await getUnit(client, mUnit.id))!;
    assert.equal(afterMiss.status, 'scheduled', '404 must NOT assume explicit cancellation');
    assert.equal(afterMiss.typefully?.remoteStatus, 'missing');
    assert.equal(afterMiss.typefully?.syncState, 'missing');

    // Unlink resolution clears typefully cleanly
    const unlinked = await call('POST', `/units/${mUnit.id}/typefully/resolve`, {
      version: afterMiss.version, resolution: 'unlink',
    }, undefined, openTypefully);
    assert.equal(unlinked.status, 200);
    assert.equal(unlinked.body.unit.typefully, undefined);
    assert.equal(unlinked.body.unit.status, 'draft');
  });

  it('retries transient 429, records visible backoff state on outage, and enforces concurrent sync lease', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

    // 1. Transient 429 retries and succeeds
    let attempts = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } });
      }
      return Response.json({ results: [], count: 0, next: null });
    });
    const remote = await openTypefully({ sleep: async () => {} });
    const list = await remote.listDrafts('188312', { status: 'scheduled' });
    assert.deepEqual(list, []);
    assert.equal(attempts, 2);

    // 2. Persistent outage sets consecutiveFailures, lastError, nextRetryAt, and skips next non-forced tick
    let outageCalls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      outageCalls += 1;
      return new Response('service unavailable', { status: 503 });
    });
    const failed = await runTypefullyReconcile(client, {
      connect: openTypefully, socialSetIds: ['188312'], now: '2092-09-01T10:00:00Z', force: true,
    });
    assert.equal(failed.errors.length, 1);
    const states = await getTypefullySyncStates(client);
    const set188 = states.find((s) => s.socialSetId === '188312')!;
    assert.ok(set188.consecutiveFailures >= 1);
    assert.ok(set188.lastError);
    assert.ok(set188.nextRetryAt && set188.nextRetryAt > '2092-09-01T10:00:00Z');

    // Status endpoint exposes failure visibly to authenticated readers
    const statusRes = await call('GET', '/typefully/status', undefined, { 'x-user-id': 'mira' });
    assert.equal(statusRes.status, 200);
    assert.ok(statusRes.body.sets.some((s: { socialSetId: string; consecutiveFailures: number }) => s.socialSetId === '188312' && s.consecutiveFailures >= 1));

    // Next non-forced tick inside backoff window skips calling Typefully
    const callsBeforeBackoff = outageCalls;
    await runTypefullyReconcile(client, {
      connect: openTypefully, socialSetIds: ['188312'], now: '2092-09-01T10:00:30Z', force: false,
    });
    assert.equal(outageCalls, callsBeforeBackoff, 'backoff prevented hammering Typefully');

    // 3. Concurrent sync lease prevents overlapping runs
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
    let startedHold!: () => void;
    const holdStarted = new Promise<void>((resolve) => { startedHold = resolve; });
    let leaseCalls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      leaseCalls += 1;
      startedHold();
      await hold;
      return Response.json({ results: [], count: 0, next: null });
    });

    const runA = runTypefullyReconcile(client, {
      connect: openTypefully, socialSetIds: ['188312'], now: '2092-09-01T12:00:00Z', force: true,
    });
    await holdStarted;
    const runB = await runTypefullyReconcile(client, {
      connect: openTypefully, socialSetIds: ['188312'], now: '2092-09-01T12:00:01Z', force: true,
    });
    releaseHold();
    const resA = await runA;
    assert.equal(resA.skippedByLease, false);
    assert.equal(runB.skippedByLease, true);
    assert.ok(leaseCalls >= 1);
  });

  it('runs promotion-reconcile end-to-end via handler.ts EventBridge event and records automation run', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const listMatch = url.match(/social-sets\/(\d+)\/drafts\?status=(\w+)/);
      if (listMatch && listMatch[1] === '188312' && listMatch[2] === 'scheduled') {
        return Response.json({
          results: [
            makeDraft(7999, { linkedin: ['Scheduled via EventBridge handler test'] }, {
              draft_title: 'Handler E2E post',
              scheduled_date: '2092-10-05T08:00:00Z',
              updated_at: '2092-10-01T08:00:00Z',
            }),
          ],
          count: 1,
          next: null,
        });
      }
      return Response.json({ results: [], count: 0, next: null });
    });

    const response = await handler({
      source: 'aws.events',
      'detail-type': 'Scheduled Event',
      detail: { dataopsAction: 'promotion-reconcile', force: true },
    });
    assert.ok('statusCode' in response);
    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.ok(body.typefully.imported.includes('tf-188312-7999'));
    assert.ok(Array.isArray(body.autoDispatch.queued));

    const overview = await automationsOverview(client, { readCheckpoint: async () => null });
    const entry = overview.automations.find((a) => a.id === 'promotion-reconcile');
    assert.ok(entry);
    assert.equal(entry.lastRun?.ok, true);
    assert.match(entry.lastRun?.summary || '', /Typefully: 1 imported/);

    // Verify DST helper directly
    assert.deepEqual(utcToBerlinDateTime('2026-01-15T08:00:00Z'), { plannedDate: '2026-01-15', plannedTime: '09:00' });
    assert.deepEqual(utcToBerlinDateTime('2026-07-15T07:00:00Z'), { plannedDate: '2026-07-15', plannedTime: '09:00' });
    assert.equal(effectiveScheduleMode({ channel: 'alexey-social' }), 'typefully');
    assert.equal(effectiveScheduleMode({ channel: 'maven-broadcast' }), 'manual');
  });

  it('reconciles legacy linked Typefully rows without managedDraftId inbound without claiming outbound control or duplicating (event 32)', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

    // Legacy linked row matching e57012b6 (set 188312, draft 12434738, missing managedDraftId)
    const legacyUnit: PromoUnit = {
      id: 'legacy-e57012b6',
      occasionKey: 'card:evt1',
      channel: 'alexey-social',
      platforms: ['linkedin', 'x', 'threads', 'substack'],
      title: 'Legacy linked personal post',
      body: 'Legacy personal post body',
      plannedDate: '2092-07-15',
      plannedTime: '09:00',
      status: 'scheduled',
      origin: { type: 'custom' },
      typefully: {
        socialSetId: '188312',
        draftId: '12434738',
        syncedAt: '2092-07-01T08:00:00Z',
        remoteStatus: 'scheduled',
      },
      versions: [{ n: 1, kind: 'draft', at: '2092-07-01T08:00:00Z', by: 'alexey', body: 'Legacy personal post body' }],
      version: 1,
      createdAt: '2092-07-01T08:00:00Z',
      updatedAt: '2092-07-01T08:00:00Z',
      createdBy: 'alexey',
      updatedBy: 'alexey',
    };
    await putUnit(client, legacyUnit);
    assert.equal(effectiveScheduleMode(legacyUnit), 'external');
    assert.equal(managedTypefully(legacyUnit), false);

    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.includes('/social-sets/188312/drafts/12434738')) {
        return Response.json(makeDraft(12434738, {
          linkedin: ['Legacy personal post body'],
          x: ['Legacy personal post body'],
          threads: ['Legacy personal post body'],
          substack: ['Legacy personal post body'],
        }, {
          status: 'published',
          published_at: '2092-07-15T07:05:00Z',
          linkedin_published_url: 'https://linkedin.com/posts/legacy-12434738',
          x_published_url: 'https://x.com/alexey/status/12434738',
          updated_at: '2092-07-15T07:05:00Z',
        }));
      }
      if (url.includes('/social-sets/188312/drafts?status=scheduled')) {
        return Response.json({ results: [], count: 0, next: null });
      }
      return Response.json({ results: [], count: 0, next: null });
    });

    const res = await runTypefullyReconcile(client, {
      socialSetIds: ['188312'],
      now: '2092-07-15T07:10:00Z',
      force: true,
    });
    assert.ok(res.published.includes('legacy-e57012b6'));
    assert.equal(res.imported.includes('tf-188312-12434738'), false);

    const updated = await getUnit(client, 'legacy-e57012b6');
    assert.ok(updated);
    assert.equal(updated.status, 'published');
    assert.equal(updated.scheduleMode, 'external');
    assert.equal(updated.typefully?.managedDraftId, undefined);
    assert.equal(managedTypefully(updated), false);
    assert.equal(updated.typefully?.publishedAt, '2092-07-15T07:05:00Z');
    assert.equal(updated.typefully?.publishedUrls?.linkedin, 'https://linkedin.com/posts/legacy-12434738');
    assert.equal(updated.typefully?.publishedUrls?.x, 'https://x.com/alexey/status/12434738');
    assert.equal(await getUnit(client, 'tf-188312-12434738'), null);
  });

  it('enforces template provenance, fresh exact-copy Standing check (<0.50), governed basis, and audience validation on dataops-auto (event 33, AC 5)', async () => {
    // Seed a maintained eligible text template record in SETTINGS#text-templates
    await upsertTextTemplate(client, {
      id: 'webinar-reminder-v2',
      patch: { title: 'Webinar reminder v2', body: 'Clean factual reminder text for the workshop.' },
      expectedVersion: 0,
      allowCreate: true,
      actorId: 'alexey',
    });

    // 1. Template auto-approved unit WITHOUT Standing slopScore is withheld
    const tplCreated = await call('POST', '/units', {
      occasionKey: 'card:evt1',
      channel: 'email',
      title: 'Governed reminder',
      body: 'Clean factual reminder text for the workshop.',
      target: 'attendee@example.test',
      plannedDate: '2092-08-10',
      plannedTime: '10:00',
      origin: { type: 'template', ref: 'webinar-reminder-v2' },
      scheduleMode: 'dataops-auto',
    });
    assert.equal(tplCreated.status, 201);
    const tplId = tplCreated.body.unit.id;
    assert.equal(tplCreated.body.unit.status, 'draft', 'no Standing score: not automatically approved');
    assert.equal(tplCreated.body.unit.approval, undefined);

    const r1 = await reconcileAutoDispatch(client, { now: '2092-08-01T10:00:00Z', unitIds: [tplId] });
    assert.equal(r1.queued.length, 0);
    const afterMissingSlop = await getUnit(client, tplId);
    assert.equal(afterMissingSlop?.status, 'draft');

    // 1b. A legacy automatic approval without a score is still withheld at dispatch
    await putUnit(client, {
      ...tplCreated.body.unit, id: 'legacy-auto-no-score', status: 'approved',
      approval: { mode: 'auto', mark: 'automatic', by: 'system', at: '2092-08-01T00:00:00Z' },
    });
    const rLegacy = await reconcileAutoDispatch(client, { now: '2092-08-01T10:00:00Z', unitIds: ['legacy-auto-no-score'] });
    assert.ok(rLegacy.failed.includes('legacy-auto-no-score'));
    assert.match((await getUnit(client, 'legacy-auto-no-score'))?.autoDispatch?.lastError || '', /Standing slop-detect/);

    // 2. Failing Standing score is still withheld
    const failSlop = await call('POST', `/units/${tplId}/slop-score`, {
      version: afterMissingSlop!.version,
      score: 0.42,
      band: 'ai-generated',
      pass: false,
    });
    assert.equal(failSlop.status, 200);
    assert.equal((await getUnit(client, tplId))?.status, 'draft');
    const r2 = await reconcileAutoDispatch(client, { now: '2092-08-01T10:05:00Z', unitIds: [tplId] });
    assert.equal(r2.queued.length, 0);

    // 2b. Score 0.50 with permissive caller threshold 1 (pass=true) MUST STILL be withheld (strictly < 0.50)
    const afterFail2 = await getUnit(client, tplId);
    const permissiveSlop = await call('POST', `/units/${tplId}/slop-score`, {
      version: afterFail2!.version,
      score: 0.50,
      threshold: 1,
      band: 'ai-edited',
      pass: true,
      textHash: copyTextHash(afterFail2!),
    });
    assert.equal(permissiveSlop.status, 200);
    assert.equal(permissiveSlop.body.unit.slopScore.pass, true);
    assert.equal(permissiveSlop.body.unit.slopScore.threshold, 1);
    const rPermissive = await reconcileAutoDispatch(client, { now: '2092-08-01T10:07:00Z', unitIds: [tplId] });
    assert.equal(rPermissive.queued.length, 0);
    const afterPermissive = await getUnit(client, tplId);
    assert.equal(afterPermissive?.status, 'draft', 'score 0.50 is not below the limit');

    // 3. Stale Standing score (textHash mismatch) is withheld
    const staleSlop = await call('POST', `/units/${tplId}/slop-score`, {
      version: afterPermissive!.version,
      score: 0.05,
      band: 'human',
      pass: true,
      textHash: '0000000000000000000000000000000000000000000000000000000000000000',
    });
    assert.equal(staleSlop.status, 200);
    const r3 = await reconcileAutoDispatch(client, { now: '2092-08-01T10:10:00Z', unitIds: [tplId] });
    assert.equal(r3.queued.length, 0);
    assert.equal((await getUnit(client, tplId))?.status, 'draft', 'a stale score does not approve');

    // 4. Fresh exact-copy passing Standing score (< 0.50) + maintained template enqueues with basis='governed' (NOT 'alexey')
    const afterStale = await getUnit(client, tplId);
    const passSlop = await call('POST', `/units/${tplId}/slop-score`, {
      version: afterStale!.version,
      score: 0.04,
      band: 'human',
      pass: true,
      textHash: copyTextHash(afterStale!),
    });
    assert.equal(passSlop.status, 200);
    assert.equal(passSlop.body.unit.status, 'approved');
    assert.equal(passSlop.body.unit.approvalMark, 'automatic');
    const r4 = await reconcileAutoDispatch(client, { now: '2092-08-01T10:15:00Z', unitIds: [tplId] });
    assert.ok(r4.queued.includes(tplId));
    const queuedTpl = await getUnit(client, tplId);
    assert.equal(queuedTpl?.status, 'scheduled');
    const outboxTpl = await getEmailQueueItem(client, queuedTpl!.autoDispatch!.queueId!);
    assert.ok(outboxTpl);
    assert.equal(outboxTpl.basis, 'governed');
    assert.equal(outboxTpl.approval?.basis, 'governed');

    // 4b. Invented template ref is withheld even with fresh exact-copy passing Standing score < 0.50
    const inventedCreated = await call('POST', '/units', {
      occasionKey: 'card:evt1',
      channel: 'email',
      title: 'Invented template reminder',
      body: 'Clean factual reminder text from an invented ref.',
      target: 'attendee@example.test',
      plannedDate: '2092-08-11',
      plannedTime: '10:00',
      origin: { type: 'template', ref: 'invented-template-ref-does-not-exist' },
      scheduleMode: 'dataops-auto',
    });
    assert.equal(inventedCreated.status, 201);
    const inventedId = inventedCreated.body.unit.id;
    const inventedSlop = await call('POST', `/units/${inventedId}/slop-score`, {
      version: inventedCreated.body.unit.version,
      score: 0.04,
      band: 'human',
      pass: true,
      textHash: copyTextHash(inventedCreated.body.unit),
    });
    assert.equal(inventedSlop.status, 200);
    assert.equal(inventedSlop.body.unit.status, 'draft', 'an invented ref is not source-backed');
    const rInvented = await reconcileAutoDispatch(client, { now: '2092-08-01T10:18:00Z', unitIds: [inventedId] });
    assert.equal(rInvented.queued.length, 0);
    assert.equal((await getUnit(client, inventedId))?.status, 'draft');

    // 5. Imported approval NEVER authorizes automatic dispatch
    const importedEmail: PromoUnit = {
      id: 'imported-email-auto',
      occasionKey: 'card:evt1',
      channel: 'email',
      title: 'Imported newsletter',
      body: 'Imported copy',
      target: 'attendee@example.test',
      plannedDate: '2092-08-12',
      plannedTime: '10:00',
      status: 'approved',
      origin: { type: 'template', ref: 'legacy-tpl' },
      approval: { mode: 'imported', by: 'import', at: '2092-08-01T00:00:00Z' },
      scheduleMode: 'dataops-auto',
      versions: [{ n: 1, kind: 'draft', at: '2092-08-01T00:00:00Z', by: 'import', body: 'Imported copy' }],
      version: 1,
      createdAt: '2092-08-01T00:00:00Z',
      updatedAt: '2092-08-01T00:00:00Z',
      createdBy: 'import',
      updatedBy: 'import',
    };
    await putUnit(client, importedEmail);
    const r5 = await reconcileAutoDispatch(client, { now: '2092-08-01T10:20:00Z', unitIds: ['imported-email-auto'] });
    assert.equal(r5.queued.length, 0);
    assert.ok(r5.failed.includes('imported-email-auto'));
    const importedAfter = await getUnit(client, 'imported-email-auto');
    assert.match(importedAfter?.autoDispatch?.lastError || '', /Imported approval/);
  });

  it('supports distinct dtc-shorts organizational destination for verified short-video receipts without dispatch (event 34)', async () => {
    const channelsRes = await call('GET', '/channels');
    assert.equal(channelsRes.status, 200);
    const ids = channelsRes.body.channels.map((c: { id: string }) => c.id);
    assert.ok(ids.includes('alexey-shorts'));
    assert.ok(ids.includes('dtc-shorts'));

    // Rejects dataops-auto and typefully on dtc-shorts
    const badAuto = await call('POST', '/units', {
      occasionKey: 'card:evt1',
      channel: 'dtc-shorts',
      title: 'DTC Short bad auto',
      plannedDate: addDays(today, 5),
      scheduleMode: 'dataops-auto',
    });
    assert.equal(badAuto.status, 400);
    assert.equal(badAuto.body.code, 'unsupported_auto_channel');

    // Accepts verified external/native receipts without video re-upload
    const created = await call('POST', '/units', {
      occasionKey: 'card:evt1',
      channel: 'dtc-shorts',
      title: 'DTC Podcast Clip #1',
      plannedDate: addDays(today, 5),
      scheduleMode: 'external',
      externalSchedule: {
        provider: 'youtube-shorts',
        externalId: 'yt-short-12345',
        url: 'https://www.youtube.com/shorts/yt-short-12345',
        publishedAt: '2026-12-10T15:00:00Z',
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.unit.channel, 'dtc-shorts');
    assert.equal(created.body.unit.scheduleMode, 'external');

    // Records TikTok, Instagram Reels, and YouTube Shorts receipts directly on dtc-shorts
    const yt = await call('POST', `/units/${created.body.unit.id}/published`, {
      version: created.body.unit.version,
      platform: 'youtube',
      url: 'https://www.youtube.com/shorts/yt-short-12345',
    });
    assert.equal(yt.status, 200);
    const tt = await call('POST', `/units/${created.body.unit.id}/published`, {
      version: yt.body.unit.version,
      platform: 'tiktok',
      url: 'https://www.tiktok.com/@datatalksclub/video/987654',
    });
    assert.equal(tt.status, 200);
    const ig = await call('POST', `/units/${created.body.unit.id}/published`, {
      version: tt.body.unit.version,
      platform: 'instagram',
      url: 'https://www.instagram.com/reel/abc123/',
    });
    assert.equal(ig.status, 200);
    assert.equal(ig.body.unit.status, 'published');
    assert.equal(ig.body.unit.publishedUrls.youtube, 'https://www.youtube.com/shorts/yt-short-12345');
    assert.equal(ig.body.unit.publishedUrls.tiktok, 'https://www.tiktok.com/@datatalksclub/video/987654');
    assert.equal(ig.body.unit.publishedUrls.instagram, 'https://www.instagram.com/reel/abc123/');
  });

  it('enforces bounded per-tick detail budget, durable repair cursor, and missing-draft cooldown across a large queue (event 35)', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

    // Seed 30 unseen linked units + 6 already-missing units within cooldown on set 182343
    for (let i = 1; i <= 30; i += 1) {
      const draftId = `900${String(i).padStart(3, '0')}`;
      await putUnit(client, {
        id: `bulk-unit-${i}`,
        occasionKey: 'card:evt1',
        channel: 'dtc-social',
        platforms: ['linkedin', 'x'],
        title: `Bulk post ${i}`,
        body: `Bulk body ${i}`,
        plannedDate: '2092-09-01',
        plannedTime: '10:00',
        status: 'scheduled',
        origin: { type: 'custom' },
        scheduleMode: 'typefully',
        typefully: {
          socialSetId: '182343',
          draftId,
          managedDraftId: draftId,
          syncedAt: '2092-08-01T00:00:00Z',
          remoteStatus: 'scheduled',
        },
        versions: [{ n: 1, kind: 'draft', at: '2092-08-01T00:00:00Z', by: 'alexey', body: `Bulk body ${i}` }],
        version: 1,
        createdAt: '2092-08-01T00:00:00Z',
        updatedAt: '2092-08-01T00:00:00Z',
        createdBy: 'alexey',
        updatedBy: 'alexey',
      });
    }
    for (let i = 1; i <= 6; i += 1) {
      const draftId = `800${String(i).padStart(3, '0')}`;
      await putUnit(client, {
        id: `missing-cooldown-${i}`,
        occasionKey: 'card:evt1',
        channel: 'dtc-social',
        platforms: ['linkedin'],
        title: `Missing post ${i}`,
        body: `Missing body ${i}`,
        plannedDate: '2092-09-01',
        status: 'scheduled',
        origin: { type: 'custom' },
        scheduleMode: 'typefully',
        typefully: {
          socialSetId: '182343',
          draftId,
          managedDraftId: draftId,
          syncedAt: '2092-08-10T09:50:00Z',
          missingCheckedAt: '2092-08-10T09:50:00Z',
          remoteStatus: 'missing',
          syncState: 'missing',
        },
        versions: [{ n: 1, kind: 'draft', at: '2092-08-01T00:00:00Z', by: 'alexey', body: `Missing body ${i}` }],
        version: 1,
        createdAt: '2092-08-01T00:00:00Z',
        updatedAt: '2092-08-01T00:00:00Z',
        createdBy: 'alexey',
        updatedBy: 'alexey',
      });
    }

    const fetchedIds: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const detailMatch = url.match(/social-sets\/182343\/drafts\/(\d+)(?:\?|$)/);
      if (detailMatch) {
        const id = detailMatch[1];
        fetchedIds.push(id);
        if (id.startsWith('800')) return new Response('Not found', { status: 404 });
        if (id === '900028') {
          return Response.json(makeDraft(900028, { linkedin: ['Bulk body 28'], x: ['Bulk body 28'] }, {
            status: 'published',
            published_at: '2092-08-10T09:00:00Z',
            linkedin_published_url: 'https://linkedin.com/posts/900028',
          }));
        }
        return Response.json(makeDraft(Number(id), { linkedin: [`Bulk body ${Number(id) - 900000}`], x: [`Bulk body ${Number(id) - 900000}`] }));
      }
      return Response.json({ results: [], count: 0, next: null });
    });

    // Tick 1: maxDetailFetches = 10 -> fetches at most 10, skips all 6 missing drafts in cooldown, persists repair cursor
    const tick1 = await runTypefullyReconcile(client, {
      socialSetIds: ['182343'],
      now: '2092-08-10T10:00:00Z',
      maxDetailFetches: 10,
      missingCooldownMs: 6 * 3600_000,
    });
    assert.ok(fetchedIds.length <= 10, `expected <= 10 fetches, got ${fetchedIds.length}`);
    assert.equal(fetchedIds.some((id) => id.startsWith('800')), false, 'missing drafts in cooldown must be skipped');
    const state1 = tick1.sets.find((s) => s.socialSetId === '182343');
    assert.ok(state1?.repairCursorDraftId, 'repairCursorDraftId should be persisted when work is deferred');
    assert.ok((state1?.lastCounts?.deferred || 0) > 0);

    // Run ticks 1..6 to walk the ring cursor and discover the published receipt on bulk-unit-28 (draft 900028)
    let discoveredPublished = tick1.published.includes('bulk-unit-28');
    for (let step = 2; step <= 6 && !discoveredPublished; step += 1) {
      const beforeCount = fetchedIds.length;
      const tick = await runTypefullyReconcile(client, {
        socialSetIds: ['182343'],
        now: `2092-08-10T10:${String(step * 10).padStart(2, '0')}:00Z`,
        maxDetailFetches: 10,
        missingCooldownMs: 6 * 3600_000,
      });
      assert.ok(fetchedIds.length - beforeCount <= 10);
      if (tick.published.includes('bulk-unit-28')) discoveredPublished = true;
    }
    assert.equal(discoveredPublished, true, 'repair cursor must eventually discover linked published receipt');

    // After cooldown expires (7 hours later), missing drafts become eligible again
    const beforeCooldownEnd = fetchedIds.length;
    await runTypefullyReconcile(client, {
      socialSetIds: ['182343'],
      now: '2092-08-10T17:00:00Z',
      maxDetailFetches: 10,
      missingCooldownMs: 6 * 3600_000,
    });
    const newlyFetched = fetchedIds.slice(beforeCooldownEnd);
    assert.ok(newlyFetched.some((id) => id.startsWith('800')), 'missing drafts should be re-checked after cooldown');
  });

  it('surfaces partial Typefully delivery with all published receipts and blocks reposting already-published platforms (event 45)', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

    const partialUnit: PromoUnit = {
      id: 'partial-8b7f8c7f',
      occasionKey: 'card:evt1',
      channel: 'alexey-social',
      platforms: ['linkedin', 'x', 'threads', 'substack'],
      title: 'Partial delivery post',
      body: 'Shared copy across four platforms',
      plannedDate: '2092-09-10',
      plannedTime: '11:00',
      status: 'scheduled',
      origin: { type: 'custom' },
      scheduleMode: 'typefully',
      typefully: {
        socialSetId: '188312',
        draftId: '11978069',
        managedDraftId: '11978069',
        syncedAt: '2092-09-10T08:00:00Z',
        remoteStatus: 'scheduled',
      },
      versions: [{ n: 1, kind: 'draft', at: '2092-09-10T08:00:00Z', by: 'alexey', body: 'Shared copy across four platforms' }],
      version: 1,
      createdAt: '2092-09-10T08:00:00Z',
      updatedAt: '2092-09-10T08:00:00Z',
      createdBy: 'alexey',
      updatedBy: 'alexey',
    };
    await putUnit(client, partialUnit);

    const partialDraft = makeDraft(11978069, {
      linkedin: ['Shared copy across four platforms'],
      x: ['Shared copy across four platforms'],
      threads: ['Shared copy across four platforms'],
      substack: ['Shared copy across four platforms'],
    }, {
      status: 'error',
      publish_state: 'finished',
      linkedin_published_url: 'https://linkedin.com/posts/11978069',
      x_published_url: 'https://x.com/alexey/status/11978069',
      substack_published_url: 'https://substack.com/note/11978069',
      threads_published_url: null,
      updated_at: '2092-09-10T09:05:00Z',
    });

    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.includes('/social-sets/188312/drafts/11978069')) {
        return Response.json(partialDraft);
      }
      return Response.json({ results: [], count: 0, next: null });
    });

    const res = await runTypefullyReconcile(client, {
      socialSetIds: ['188312'],
      now: '2092-09-10T09:10:00Z',
      force: true,
    });
    assert.ok(res.updated.includes('partial-8b7f8c7f'));

    const saved = await getUnit(client, 'partial-8b7f8c7f');
    assert.ok(saved);
    assert.equal(saved.typefully?.remoteStatus, 'error');
    assert.equal(saved.typefully?.syncState, 'partial');
    assert.equal(saved.typefully?.partialDelivery, true);
    assert.equal(saved.typefully?.publishState, 'finished');
    assert.deepEqual(saved.typefully?.failedPlatforms, ['threads']);
    assert.equal(saved.typefully?.publishedUrls?.linkedin, 'https://linkedin.com/posts/11978069');
    assert.equal(saved.typefully?.publishedUrls?.x, 'https://x.com/alexey/status/11978069');
    assert.equal(saved.typefully?.publishedUrls?.substack, 'https://substack.com/note/11978069');

    // Surfaces in /typefully/status
    const statusRes = await call('GET', '/typefully/status');
    assert.equal(statusRes.status, 200);
    assert.ok(statusRes.body.conflictUnits.some((u: PromoUnit) => u.id === 'partial-8b7f8c7f'));

    // Refuses keep-dataops / outbound push that would repost already-published platforms
    const retryRes = await call(
      'POST',
      '/units/partial-8b7f8c7f/typefully/resolve',
      { version: saved.version, resolution: 'keep-dataops' },
      undefined,
      openTypefully,
    );
    assert.equal(retryRes.status, 409);
    assert.equal(retryRes.body.code, 'typefully_partial_delivery');
    assert.match(retryRes.body.error, /threads/);
  });

  it('preserves explicitly external-native LinkedIn article authority with historical unscheduled Typefully draft across ticks (AC 4)', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

    const nativeUnit: PromoUnit = {
      id: 'ext-native-43b4d005',
      occasionKey: 'card:evt1',
      channel: 'alexey-social',
      platforms: ['linkedin'],
      format: 'article',
      title: 'Personal LinkedIn Article (native)',
      body: 'Full native LinkedIn article body scheduled directly on LinkedIn.',
      plannedDate: '2092-12-09',
      plannedTime: '11:01',
      status: 'scheduled',
      origin: { type: 'custom' },
      scheduleMode: 'external',
      externalSchedule: {
        provider: 'linkedin',
        externalId: 'li-article-43b4d005',
        url: 'https://www.linkedin.com/pulse/personal-article-43b4d005',
        scheduledAt: '2092-12-09T10:01:02Z',
        note: 'Verified native LinkedIn Article schedule; Typefully draft is historical reference only',
      },
      externalUrl: 'https://www.linkedin.com/pulse/personal-article-43b4d005',
      typefully: {
        socialSetId: '188312',
        draftId: '12486240',
        syncedAt: '2092-12-01T08:00:00Z',
        remoteStatus: 'draft',
      },
      versions: [{ n: 1, kind: 'draft', at: '2092-12-01T08:00:00Z', by: 'alexey', body: 'Full native LinkedIn article body scheduled directly on LinkedIn.' }],
      version: 1,
      createdAt: '2092-12-01T08:00:00Z',
      updatedAt: '2092-12-01T08:00:00Z',
      createdBy: 'alexey',
      updatedBy: 'alexey',
    };
    await putUnit(client, nativeUnit);

    const fetchedDetailIds: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const detailMatch = url.match(/social-sets\/188312\/drafts\/(\d+)(?:\?|$)/);
      if (detailMatch) {
        fetchedDetailIds.push(detailMatch[1]);
        if (detailMatch[1] === '12486240') {
          return Response.json(makeDraft(12486240, {
            linkedin: ['Old unscheduled historical Typefully draft text'],
          }, {
            status: 'draft',
            scheduled_date: null,
            updated_at: '2092-12-01T09:00:00Z',
          }));
        }
      }
      return Response.json({ results: [], count: 0, next: null });
    });

    // Run two consecutive inbound sync ticks
    for (const tickNow of ['2092-12-02T10:00:00Z', '2092-12-02T10:10:00Z']) {
      const tick = await runTypefullyReconcile(client, {
        socialSetIds: ['188312'],
        now: tickNow,
        force: true,
      });
      assert.equal(tick.updated.includes('ext-native-43b4d005'), false);
      assert.equal(tick.conflicts.includes('ext-native-43b4d005'), false);
      assert.equal(tick.imported.includes('tf-188312-12486240'), false);
    }

    assert.equal(fetchedDetailIds.includes('12486240'), false, 'historical reference draft on external-native unit must not be polled');

    const preserved = await getUnit(client, 'ext-native-43b4d005');
    assert.ok(preserved);
    assert.equal(preserved.version, 1, 'unit must remain untouched across ticks');
    assert.equal(preserved.status, 'scheduled');
    assert.equal(preserved.scheduleMode, 'external');
    assert.equal(preserved.plannedDate, '2092-12-09');
    assert.equal(preserved.plannedTime, '11:01');
    assert.equal(preserved.body, 'Full native LinkedIn article body scheduled directly on LinkedIn.');
    assert.equal(preserved.externalSchedule?.provider, 'linkedin');
    assert.equal(preserved.externalSchedule?.scheduledAt, '2092-12-09T10:01:02Z');
    assert.equal(preserved.externalSchedule?.url, 'https://www.linkedin.com/pulse/personal-article-43b4d005');
    assert.equal(preserved.externalUrl, 'https://www.linkedin.com/pulse/personal-article-43b4d005');
  });

  it('establishes baseline without false conflict or provider writes for Cube X-only five-part linked thread without copyHashes (AC 7)', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

    const cubeParts = [
      'Cube part 1: Semantic layer for BI and AI agents.',
      'Cube part 2: Consistent metrics across SQL, REST, and MCP.',
      'Cube part 3: Governed access policies in code.',
      'Cube part 4: Pre-aggregations keep queries fast at scale.',
      'Cube part 5: Explore Cube here https://cube.dev/',
    ];
    const currentHeadingsBody = [cubeParts[0], ...cubeParts.slice(1).map((p, i) => `X thread ${i + 2}\n${p}`)].join('\n\n');
    const canonicalHeadingsBody = cubeParts.map((p, i) => `X thread ${i + 1}\n${p}`).join('\n\n');

    const currentUnit: PromoUnit = {
      id: 'cube-x-current',
      occasionKey: 'card:evt1',
      channel: 'alexey-x',
      platforms: ['x'],
      title: 'Cube X thread (current headings)',
      body: currentHeadingsBody,
      plannedDate: '2092-11-10',
      plannedTime: '14:00',
      status: 'scheduled',
      origin: { type: 'custom' },
      scheduleMode: 'typefully',
      typefully: {
        socialSetId: '188312',
        draftId: '12990001',
        managedDraftId: '12990001',
        scheduledAt: '2092-11-10T13:00:00Z',
        syncedAt: '2092-11-01T08:00:00Z',
        remoteStatus: 'scheduled',
      },
      versions: [{ n: 1, kind: 'draft', at: '2092-11-01T08:00:00Z', by: 'alexey', body: currentHeadingsBody }],
      version: 1,
      createdAt: '2092-11-01T08:00:00Z',
      updatedAt: '2092-11-01T08:00:00Z',
      createdBy: 'alexey',
      updatedBy: 'alexey',
    };
    const canonicalUnit: PromoUnit = {
      ...currentUnit,
      id: 'cube-x-canonical',
      title: 'Cube X thread (canonical headings)',
      body: canonicalHeadingsBody,
      typefully: {
        socialSetId: '188312',
        draftId: '12990002',
        managedDraftId: '12990002',
        scheduledAt: '2092-11-10T13:00:00Z',
        syncedAt: '2092-11-01T08:00:00Z',
        remoteStatus: 'scheduled',
      },
      versions: [{ n: 1, kind: 'draft', at: '2092-11-01T08:00:00Z', by: 'alexey', body: canonicalHeadingsBody }],
    };
    await putUnit(client, currentUnit);
    await putUnit(client, canonicalUnit);

    const writeMethods: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method !== 'GET') writeMethods.push(`${method} ${url}`);
      if (url.includes('/social-sets/188312/drafts?status=scheduled')) {
        return Response.json({
          results: [
            makeDraft(12990001, { x: cubeParts }, { scheduled_date: '2092-11-10T13:00:00Z', updated_at: '2092-11-01T08:00:00Z' }),
            makeDraft(12990002, { x: cubeParts }, { scheduled_date: '2092-11-10T13:00:00Z', updated_at: '2092-11-01T08:00:00Z' }),
          ],
          count: 2,
          next: null,
        });
      }
      return Response.json({ results: [], count: 0, next: null });
    });

    const tick = await runTypefullyReconcile(client, {
      socialSetIds: ['188312'],
      now: '2092-11-02T09:00:00Z',
      force: true,
    });
    assert.deepEqual(writeMethods, [], 'baseline establishment must perform zero provider writes');
    assert.equal(tick.conflicts.includes('cube-x-current'), false);
    assert.equal(tick.conflicts.includes('cube-x-canonical'), false);
    assert.ok(tick.updated.includes('cube-x-current'));
    assert.ok(tick.updated.includes('cube-x-canonical'));

    const afterCurrent = await getUnit(client, 'cube-x-current');
    const afterCanonical = await getUnit(client, 'cube-x-canonical');
    assert.equal(afterCurrent?.typefully?.syncState, 'in_sync');
    assert.ok(afterCurrent?.typefully?.copyHashes?.x);
    assert.equal(afterCurrent?.body, currentHeadingsBody, 'exact current headings copy preserved without flattening');
    assert.equal(afterCanonical?.typefully?.syncState, 'in_sync');
    assert.ok(afterCanonical?.typefully?.copyHashes?.x);
    assert.equal(afterCanonical?.body, canonicalHeadingsBody, 'exact canonical headings copy preserved without flattening');
    assert.equal(afterCurrent?.typefully?.copyHashes?.x, afterCanonical?.typefully?.copyHashes?.x);
  });
  it('reports a missing copy baseline (not both-sides change) for differing first-link copy and leaves the draft untouched (#22)', async (t) => {
    process.env.TYPEFULLY_API_KEY = 'mock-key';
    t.after(() => { delete process.env.TYPEFULLY_API_KEY; });

    const localBody = 'Local MediaGen clip caption written in DataOps';
    const unit: PromoUnit = {
      id: 'clip-no-baseline',
      occasionKey: 'card:evt1',
      channel: 'alexey-x',
      platforms: ['x'],
      title: 'MediaGen clip without baseline',
      body: localBody,
      plannedDate: '2092-11-12',
      plannedTime: '14:00',
      status: 'scheduled',
      origin: { type: 'custom' },
      scheduleMode: 'typefully',
      typefully: {
        socialSetId: '188312',
        draftId: '12990101',
        managedDraftId: '12990101',
        scheduledAt: '2092-11-12T13:00:00Z',
        syncedAt: '2092-11-01T08:00:00Z',
        remoteStatus: 'scheduled',
      },
      versions: [{ n: 1, kind: 'draft', at: '2092-11-01T08:00:00Z', by: 'alexey', body: localBody }],
      version: 1,
      createdAt: '2092-11-01T08:00:00Z',
      updatedAt: '2092-11-01T08:00:00Z',
      createdBy: 'alexey',
      updatedBy: 'alexey',
    };
    await putUnit(client, unit);

    const writeMethods: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method !== 'GET') writeMethods.push(`${method} ${url}`);
      if (url.includes('/social-sets/188312/drafts?status=scheduled')) {
        return Response.json({
          results: [
            makeDraft(12990101, { x: ['Native Typefully caption written earlier'] }, { scheduled_date: '2092-11-12T13:00:00Z', updated_at: '2092-11-01T07:00:00Z' }),
          ],
          count: 1,
          next: null,
        });
      }
      return Response.json({ results: [], count: 0, next: null });
    });

    const tick = await runTypefullyReconcile(client, { socialSetIds: ['188312'], now: '2092-11-02T09:00:00Z', force: true });
    assert.deepEqual(writeMethods, [], 'no-baseline conflict must perform zero provider writes');
    assert.ok(tick.conflicts.includes('clip-no-baseline'));
    const after = await getUnit(client, 'clip-no-baseline');
    assert.equal(after?.typefully?.syncState, 'conflict');
    assert.match(after?.typefully?.conflictDetail || '', /Copy baseline missing/);
    assert.doesNotMatch(after?.typefully?.conflictDetail || '', /changed on both sides/);
    assert.equal(after?.body, localBody);
    assert.equal(after?.status, 'scheduled');
  });
});
