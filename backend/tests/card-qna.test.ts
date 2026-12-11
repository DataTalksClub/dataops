import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getCardConsistent, updateCard } from '../src/db/cards';
import { createTemplate } from '../src/db/templates';
import { createUser } from '../src/db/users';
import { humanBearer } from './helpers/human-bearer';
import { parseNativeQnaUrl, setQnaClientForTests } from '../src/qna/service';
import { createQnaClient, type QnaClient, type QnaQuestion } from '../src/qna/client';
import { setSiteTransportForTests, type SiteEvent } from '../src/sitePublish/siteClient';
import type { LambdaResponse, Template } from '../src/types';

describe('Event card audience Q&A (native datatalks.club + historical legacy preservation)', () => {
  let client: DynamoDBDocumentClient;
  let handler: typeof import('../src/handler').handler;
  let adminUserId: string;
  let adminToken: string;
  let podcast: Template;
  let webinar: Template;
  let workshop: Template;
  let newsletter: Template;
  let closeStep: Template;

  const siteEvents = new Map<number, SiteEvent>();
  const rooms = new Map<string, { slug: string; state: string; admins: string[] }>();
  const questions: QnaQuestion[] = [
    { questionId: 'q1', text: 'What is dbt?', authorName: 'Maria', status: 'visible', score: 4, pinned: false, createdAt: '2026-12-01T18:00:00Z', answeredAt: null },
    { questionId: 'q2', text: 'Why Lambda?', authorName: null, status: 'answered', score: 1, pinned: false, createdAt: '2026-12-01T18:05:00Z', answeredAt: '2026-12-01T18:30:00Z' },
  ];
  let failClose = false;
  let callCounts = { createRoom: 0, addRoomAdmin: 0, closeRoom: 0, listQuestions: 0 };

  const fake: QnaClient = {
    async createRoom(input) {
      callCounts.createRoom += 1;
      const id = `room-${rooms.size + 1}`;
      rooms.set(id, { slug: input.slug, state: 'open', admins: [] });
      return { roomId: id, slug: input.slug, url: `https://qna.dtcdev.click/r/${input.slug}`, presentUrl: `https://qna.dtcdev.click/admin/rooms/${id}/present`, state: 'open' };
    },
    async addRoomAdmin(roomId, email) {
      callCounts.addRoomAdmin += 1;
      const r = rooms.get(roomId);
      if (r && !r.admins.includes(email)) r.admins.push(email);
    },
    async closeRoom(roomId) {
      callCounts.closeRoom += 1;
      if (failClose) throw new Error('Q&A service down');
      const r = rooms.get(roomId);
      if (r) r.state = 'closed';
      return { roomId, slug: r?.slug || roomId, url: '', presentUrl: '', state: 'closed' };
    },
    async listQuestions() {
      callCounts.listQuestions += 1;
      return questions;
    },
  };

  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    process.env.IS_LOCAL = 'true';
    handler = (await import('../src/handler')).handler;
    const user = await createUser(client, { email: 'qna-admin@datatalks.club', name: 'Qna Admin', passwordHash: 'unused', role: 'admin' });
    adminUserId = user.id;
    adminToken = await humanBearer(client, adminUserId);
    setQnaClientForTests(fake);
    setSiteTransportForTests({
      credential: async () => 'site-test-token',
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/v1/admin/events') {
          const publicId = Number(url.searchParams.get('public_id'));
          const found = siteEvents.get(publicId);
          return new Response(JSON.stringify({ items: found ? [found] : [] }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch,
    });
    const tasks = [{ refId: 'run', description: 'Run the event', offsetDays: 0 }];
    const make = (name: string, type: string, taskDefinitions: any[] = tasks) =>
      createTemplate(client, { name, type, origin: 'git', sourcePath: `workflow-templates/${type}.yaml`, sourceRevision: `sha-${type}`, triggerType: 'manual', taskDefinitions });
    podcast = await make('Podcast', 'podcast');
    webinar = await make('Webinar', 'webinar');
    workshop = await make('Workshop', 'workshop');
    newsletter = await make('Newsletter', 'newsletter');
    closeStep = await make('Webinar close', 'webinar', [{ refId: 'close-qna-save-questions', description: 'Close Q&A and save all audience questions', offsetDays: 1 }]);
  });

  after(async () => {
    setQnaClientForTests(null);
    setSiteTransportForTests();
    await stopLocal();
    delete process.env.IS_LOCAL;
  });

  beforeEach(() => {
    siteEvents.clear();
    failClose = false;
    callCounts = { createRoom: 0, addRoomAdmin: 0, closeRoom: 0, listQuestions: 0 };
  });

  function req(method: string, path: string, body?: unknown) {
    return handler({
      httpMethod: method,
      path,
      headers: { authorization: `Bearer ${adminToken}`, 'x-user-id': adminUserId, host: 'ops.dtcdev.click', 'x-forwarded-proto': 'https' },
      queryStringParameters: null,
      body: body === undefined ? null : JSON.stringify(body),
    }, {}) as Promise<LambdaResponse>;
  }
  const payload = (r: LambdaResponse): any => JSON.parse(r.body);
  const newCard = (templateId: string, title: string, extra: Record<string, unknown> = {}) =>
    req('POST', '/api/cards', { templateId, title, anchorDate: '2026-12-01', ...extra });

  it('parses valid native event and series Q&A URLs verbatim and rejects legacy, HTTP, query, fragment or malformed URLs', () => {
    const eventParsed = parseNativeQnaUrl('https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web/qna/');
    assert.deepStrictEqual(eventParsed, {
      kind: 'event',
      publicId: 469,
      slug: 'giving-ai-agents-reliable-access-to-the-web',
      url: 'https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web/qna/',
      canonicalUrl: 'https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web/qna/',
    });
    const seriesParsed = parseNativeQnaUrl('https://datatalks.club/events/series/qna/e374a220-ea64-41c0-acaf-55e7b9efdd7a/');
    assert.deepStrictEqual(seriesParsed, {
      kind: 'series',
      roomId: 'e374a220-ea64-41c0-acaf-55e7b9efdd7a',
      url: 'https://datatalks.club/events/series/qna/e374a220-ea64-41c0-acaf-55e7b9efdd7a/',
      canonicalUrl: 'https://datatalks.club/events/series/qna/e374a220-ea64-41c0-acaf-55e7b9efdd7a/',
    });
    for (const invalid of [
      '',
      'https://qna.dtcdev.click/r/web-scraping',
      'http://datatalks.club/events/469/slug/qna/',
      'https://datatalks.club/events/469/slug',
      'https://datatalks.club/events/469/slug/qna/?x=1',
      'https://datatalks.club/events/469/slug/qna/#top',
      'https://datatalks.club/events/series/qna/not-a-uuid/',
      'https://example.com/events/469/slug/qna/',
    ]) {
      assert.strictEqual(parseNativeQnaUrl(invalid), null, `expected null for ${invalid}`);
    }
  });

  it('never provisions external qna.dtcdev.click rooms on Card create, dating, backfill, ensure or close for native Cards', async () => {
    for (const [tpl, title] of [
      [podcast, 'Podcast One'],
      [webinar, 'Webinar One'],
      [workshop, 'Workshop One'],
      [newsletter, 'Newsletter One'],
    ] as const) {
      const res = await newCard(tpl.id, title);
      assert.strictEqual(res.statusCode, 201);
      const card = payload(res).card ?? payload(res);
      assert.strictEqual(card.qna, undefined);
    }

    const { createCardFromInput } = await import('../src/cards/createCard');
    const undated = await createCardFromInput(
      client,
      { id: adminUserId, isAdmin: true, testBypass: false },
      { templateId: podcast.id, title: 'Undated Native Podcast' },
      { provisionalAnchorDate: '2026-12-20' },
    );
    assert.strictEqual(undated.ok, true);
    if (!undated.ok) return;
    const datedRes = await req('PUT', `/api/cards/${undated.card.id}`, {
      anchorDate: '2026-12-20',
      expectedVersion: undated.card.version,
    });
    assert.strictEqual(datedRes.statusCode, 200, datedRes.body);
    assert.strictEqual((payload(datedRes).card ?? payload(datedRes)).qna, undefined);

    const backfill = payload(await req('POST', '/api/cards/qna/backfill'));
    assert.deepStrictEqual(backfill.created, []);
    assert.deepStrictEqual(backfill.failed, []);

    // Native Card — even one carrying a stale pre-cutover qna.dtcdev.click room alongside its Event page — cannot invoke external create/close/questions.
    const nativeCreated = payload(await newCard(podcast.id, 'Native Podcast With Stale Room', {
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web' },
        { name: 'Q&A', url: 'https://qna.dtcdev.click/r/stale-link' },
      ],
    }));
    const nativeCard = nativeCreated.card ?? nativeCreated;
    await updateCard(client, nativeCard.id, {
      expectedVersion: (await getCardConsistent(client, nativeCard.id))!.version,
      patch: {
        qna: {
          roomId: 'stale-room-1',
          slug: 'stale-room-1',
          url: 'https://qna.dtcdev.click/r/stale-room-1',
          presentUrl: 'https://qna.dtcdev.click/admin/rooms/stale-room-1/present',
          createdAt: '2026-11-21T00:00:00.000Z',
        },
      },
    });

    const detail = payload(await req('GET', `/api/cards/${nativeCard.id}`));
    assert.strictEqual((detail.card ?? detail).qna, undefined, 'stale unsaved qna.dtcdev.click room is suppressed on native Card detail');

    const ensureRes = await req('POST', `/api/cards/${nativeCard.id}/qna`);
    assert.strictEqual(ensureRes.statusCode, 409);
    assert.strictEqual(payload(ensureRes).code, 'qna_native_managed');

    const closeRes = await req('POST', `/api/cards/${nativeCard.id}/qna/close`);
    assert.strictEqual(closeRes.statusCode, 409);
    assert.strictEqual(payload(closeRes).code, 'qna_native_managed');

    const questionsRes = await req('GET', `/api/cards/${nativeCard.id}/qna/questions`);
    assert.strictEqual(questionsRes.statusCode, 404);

    assert.deepStrictEqual(callCounts, { createRoom: 0, addRoomAdmin: 0, closeRoom: 0, listQuestions: 0 });
  });

  it('resolves distinct and shared native Q&A URLs verbatim in announcements, fails closed on missing/ambiguous URLs, and validates native close-qna-save-questions without external calls', async () => {
    // 1. Distinct native event
    const distinctUrl = 'https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web/qna/';
    siteEvents.set(469, {
      id: '11111111-1111-4111-8111-111111111469',
      public_id: 469,
      slug: 'giving-ai-agents-reliable-access-to-the-web',
      public_url: 'https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web',
      qna_url: distinctUrl,
      qna_shared: false,
    });
    const distinctRes = payload(await newCard(closeStep.id, 'Giving AI Agents Reliable Access to the Web', {
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web' },
        { name: 'Q&A', url: 'https://qna.dtcdev.click/r/stale-podcast-room' },
      ],
    }));
    const distinctCard = distinctRes.card ?? distinctRes;
    const distinctAnn = await req('GET', `/api/cards/${distinctCard.id}/qna/announcement`);
    assert.strictEqual(distinctAnn.statusCode, 200, distinctAnn.body);
    assert.strictEqual(payload(distinctAnn).qnaUrl, distinctUrl);
    assert.strictEqual(payload(distinctAnn).registrationUrl, 'https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web');
    assert.ok(payload(distinctAnn).text.includes(`Ask questions live: ${distinctUrl}`));

    // Completing close-qna-save-questions on a valid native Card succeeds with 0 external calls — even after website qna_url becomes "" post-event (0-question closed room).
    siteEvents.set(469, { ...siteEvents.get(469)!, qna_url: '', qna_shared: false });
    const missingAnn = await req('GET', `/api/cards/${distinctCard.id}/qna/announcement`);
    assert.strictEqual(missingAnn.statusCode, 404, 'announcement fails closed when siteEvent.qna_url is empty');

    const distinctTasks = payload(await req('GET', `/api/cards/${distinctCard.id}/tasks`));
    const distinctCloseTask = (distinctTasks.tasks ?? distinctTasks).find((t: any) => t.templateTaskRef === 'close-qna-save-questions');
    const closedNative = await req('PUT', `/api/tasks/${distinctCloseTask.id}`, {
      status: 'done',
      expectedVersion: distinctCloseTask.version,
    });
    assert.strictEqual(closedNative.statusCode, 200, closedNative.body);

    // 2. Shared series native event and shared cohort-host native event preserve exact shared-room URL
    const sharedSeriesUrl = 'https://datatalks.club/events/series/qna/e374a220-ea64-41c0-acaf-55e7b9efdd7a/';
    siteEvents.set(472, {
      id: '11111111-1111-4111-8111-111111111472',
      public_id: 472,
      slug: 'de-zoomcamp-pre-course-qa-1',
      public_url: 'https://datatalks.club/events/472/de-zoomcamp-pre-course-qa-1',
      qna_url: sharedSeriesUrl,
      qna_shared: true,
    });
    const sharedCardRes = payload(await newCard(closeStep.id, 'DE Zoomcamp Pre-Course Q&A 1', {
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/472/de-zoomcamp-pre-course-qa-1' },
        { name: 'Q&A', url: sharedSeriesUrl },
      ],
    }));
    const sharedCard = sharedCardRes.card ?? sharedCardRes;
    const sharedDetail = payload(await req('GET', `/api/cards/${sharedCard.id}`));
    assert.strictEqual((sharedDetail.card ?? sharedDetail).qna?.url, sharedSeriesUrl);
    const sharedAnn = await req('GET', `/api/cards/${sharedCard.id}/qna/announcement`);
    assert.strictEqual(sharedAnn.statusCode, 200, sharedAnn.body);
    assert.strictEqual(payload(sharedAnn).qnaUrl, sharedSeriesUrl);

    const sharedHostUrl = 'https://datatalks.club/events/473/de-zoomcamp-host/qna/';
    siteEvents.set(474, {
      id: '11111111-1111-4111-8111-111111111474',
      public_id: 474,
      slug: 'de-zoomcamp-office-hours',
      public_url: 'https://datatalks.club/events/474/de-zoomcamp-office-hours',
      qna_url: sharedHostUrl,
      qna_shared: true,
    });
    const hostSharedCard = (payload(await newCard(closeStep.id, 'DE Zoomcamp Office Hours', {
      cardLinks: [{ name: 'Event page', url: 'https://datatalks.club/events/474/de-zoomcamp-office-hours' }],
    })).card);
    const hostSharedAnn = await req('GET', `/api/cards/${hostSharedCard.id}/qna/announcement`);
    assert.strictEqual(hostSharedAnn.statusCode, 200);
    assert.strictEqual(payload(hostSharedAnn).qnaUrl, sharedHostUrl);

    // 3. Fail-closed checks on announcement & close-qna-save-questions when missing or ambiguous
    const unlinkedCard = (payload(await newCard(closeStep.id, 'Unlinked Native Webinar')).card);
    assert.strictEqual((await req('GET', `/api/cards/${unlinkedCard.id}/qna/announcement`)).statusCode, 404);
    const unlinkedTask = (payload(await req('GET', `/api/cards/${unlinkedCard.id}/tasks`)).tasks)[0];
    const unlinkedClose = await req('PUT', `/api/tasks/${unlinkedTask.id}`, { status: 'done', expectedVersion: unlinkedTask.version });
    assert.strictEqual(unlinkedClose.statusCode, 400);
    assert.match(payload(unlinkedClose).error, /no DTC site "Event page" or native datatalks\.club Q&A URL/);

    const ambiguousCard = (payload(await newCard(closeStep.id, 'Ambiguous Native Webinar', {
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/472/de-zoomcamp-pre-course-qa-1' },
        { name: 'Q&A', url: 'https://datatalks.club/events/472/de-zoomcamp-pre-course-qa-1/qna/' },
        { name: 'Course Q&A', url: sharedSeriesUrl },
      ],
    })).card);
    assert.strictEqual((await req('GET', `/api/cards/${ambiguousCard.id}/qna/announcement`)).statusCode, 404);
    assert.strictEqual((payload(await req('GET', `/api/cards/${ambiguousCard.id}`)).card).qna, undefined);
    const ambiguousTask = (payload(await req('GET', `/api/cards/${ambiguousCard.id}/tasks`)).tasks)[0];
    const ambiguousClose = await req('PUT', `/api/tasks/${ambiguousTask.id}`, { status: 'done', expectedVersion: ambiguousTask.version });
    assert.strictEqual(ambiguousClose.statusCode, 400);
    assert.match(payload(ambiguousClose).error, /conflicting native Q&A links/);

    assert.deepStrictEqual(callCounts, { createRoom: 0, addRoomAdmin: 0, closeRoom: 0, listQuestions: 0 });
  });

  it('keeps existing historical legacy qna.dtcdev.click records readable, announcing, and closeable without creating new rooms', async () => {
    rooms.set('room-legacy-1', { slug: 'legacy-webinar-nov', state: 'open', admins: ['alexey@datatalks.club'] });
    const created = payload(await newCard(closeStep.id, 'Historical Legacy Luma Webinar'));
    const base = created.card ?? created;
    await updateCard(client, base.id, {
      expectedVersion: (await getCardConsistent(client, base.id))!.version,
      patch: {
        cardLinks: [{ name: 'Luma', url: 'https://lu.ma/legacy-nov-event' }],
        qna: {
          roomId: 'room-legacy-1',
          slug: 'legacy-webinar-nov',
          url: 'https://qna.dtcdev.click/r/legacy-webinar-nov',
          presentUrl: 'https://qna.dtcdev.click/admin/rooms/room-legacy-1/present',
          createdAt: '2026-11-15T10:00:00.000Z',
        },
      },
    });

    const read = payload(await req('GET', `/api/cards/${base.id}`)).card;
    assert.strictEqual(read.qna.url, 'https://qna.dtcdev.click/r/legacy-webinar-nov');

    const ensured = await req('POST', `/api/cards/${base.id}/qna`);
    assert.strictEqual(ensured.statusCode, 200);
    assert.strictEqual(payload(ensured).qna.roomId, 'room-legacy-1');
    assert.strictEqual(callCounts.createRoom, 0, 'legacy ensure returns existing room and never creates');

    const ann = payload(await req('GET', `/api/cards/${base.id}/qna/announcement`));
    assert.strictEqual(ann.qnaUrl, 'https://qna.dtcdev.click/r/legacy-webinar-nov');
    assert.strictEqual(ann.registrationUrl, 'https://lu.ma/legacy-nov-event');

    const live = payload(await req('GET', `/api/cards/${base.id}/qna/questions`));
    assert.strictEqual(live.source, 'live');
    assert.strictEqual(live.state, 'open');
    assert.strictEqual(live.questions.length, 2);

    const tasks = payload(await req('GET', `/api/cards/${base.id}/tasks`)).tasks;
    const task = tasks.find((t: any) => t.templateTaskRef === 'close-qna-save-questions');

    failClose = true;
    const failed = await req('PUT', `/api/tasks/${task.id}`, { status: 'done', expectedVersion: task.version });
    assert.strictEqual(failed.statusCode, 502);
    failClose = false;

    const done = await req('PUT', `/api/tasks/${task.id}`, { status: 'done', expectedVersion: task.version });
    assert.strictEqual(done.statusCode, 200, done.body);

    const stored = payload(await req('GET', `/api/cards/${base.id}`)).card.qna;
    assert.ok(stored.closedAt && stored.questionsSavedAt);
    assert.strictEqual(stored.questions.length, 2);

    const saved = payload(await req('GET', `/api/cards/${base.id}/qna/questions`));
    assert.strictEqual(saved.source, 'saved');
    assert.strictEqual(saved.state, 'closed');
    assert.strictEqual(saved.questions[0].text, 'What is dbt?');
    assert.strictEqual(callCounts.createRoom, 0);
  });

  it('the real client speaks the DataQnA API without leaking the key', async () => {
    const seen: Array<{ url: string; init: any }> = [];
    const http = createQnaClient(async (url: any, init: any) => {
      seen.push({ url: String(url), init });
      const body = String(url).includes('/questions')
        ? { items: [{ question_id: 'a', text: 't', author_name: 'M', anonymous: true, status: 'visible', score: 2, pinned: false, created_at: 'x' }], next_cursor: null }
        : { room_id: 'r1', slug: 's', url: 'https://qna.dtcdev.click/r/s', present_url: 'p', state: 'open' };
      return new Response(JSON.stringify(body), { status: 200 });
    }, async () => 'dq_secret');
    const room = await http.createRoom({ title: 'T', slug: 's', description: 'd', idempotencyKey: 'k' });
    assert.strictEqual(room.url, 'https://qna.dtcdev.click/r/s');
    await http.addRoomAdmin('r1', 'alexey@datatalks.club');
    const qs = await http.listQuestions('r1');
    assert.strictEqual(qs[0].authorName, null);
    assert.strictEqual(seen[0].init.headers.authorization, 'Bearer dq_secret');
    assert.ok(seen[0].url.startsWith('https://qna.dtcdev.click/api/v1/rooms'));
    assert.strictEqual(seen[1].url, 'https://qna.dtcdev.click/api/v1/rooms/r1/admins');
    assert.strictEqual(seen[1].init.body, JSON.stringify({ email: 'alexey@datatalks.club' }));
  });
});
