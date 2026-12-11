import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { projectCalendarEntities } from '../src/calendar/entities';
import { playbookIdFor } from '../src/promotion/model';
import { buildPlan } from '../src/promotion/plan';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTemplate } from '../src/db/templates';
import { createUser } from '../src/db/users';
import { humanBearer } from './helpers/human-bearer';
import { setQnaClientForTests } from '../src/qna/service';
import type { QnaClient, QnaQuestion } from '../src/qna/client';
import { setSiteTransportForTests, type SiteEvent } from '../src/sitePublish/siteClient';
import { setTaskLinkedCard } from '../src/db/taskCardLinks';
import { listTasksByCard } from '../src/db/tasks';
import { getCardConsistent, updateCard } from '../src/db/cards';
import type { LambdaResponse } from '../src/types';

describe('Course cohort shares one Q&A room across its streams (native datatalks.club + historical legacy)', () => {
  let client: DynamoDBDocumentClient;
  let handler: typeof import('../src/handler').handler;
  let adminUserId: string;
  let adminToken: string;
  let course: any;
  let webinar: any;
  let workshop: any;
  let officeHours: any;

  const siteEvents = new Map<number, SiteEvent>();
  const rooms = new Map<string, { slug: string; state: string; admins: string[] }>();
  const questions: QnaQuestion[] = [
    { questionId: 'q1', text: 'What is the course about?', authorName: 'Maria', status: 'visible', score: 4, pinned: false, createdAt: '2026-12-01T18:00:00Z', answeredAt: null },
  ];
  let creates = 0;
  let closes = 0;
  const fake: QnaClient = {
    async createRoom(input) {
      creates += 1;
      const id = `room-${rooms.size + 1}`;
      rooms.set(id, { slug: input.slug, state: 'open', admins: [] });
      return { roomId: id, slug: input.slug, url: `https://qna.dtcdev.click/r/${input.slug}`, presentUrl: `https://qna.dtcdev.click/admin/rooms/${id}/present`, state: 'open' };
    },
    async addRoomAdmin(roomId, email) {
      const r = rooms.get(roomId);
      if (r && !r.admins.includes(email)) r.admins.push(email);
    },
    async closeRoom(roomId) {
      closes += 1;
      const r = rooms.get(roomId);
      if (r) r.state = 'closed';
      return { roomId, slug: r?.slug || roomId, url: '', presentUrl: '', state: 'closed' };
    },
    async listQuestions() {
      return questions;
    },
  };

  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    process.env.IS_LOCAL = 'true';
    handler = (await import('../src/handler')).handler;
    const user = await createUser(client, { email: 'course-qna-admin@datatalks.club', name: 'Course Qna Admin', passwordHash: 'unused', role: 'admin' });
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
    const eventTasks = [
      { refId: 'run', description: 'Run the event', offsetDays: 0 },
      { refId: 'close-qna-save-questions', description: 'Close Q&A and save all audience questions', offsetDays: 1 },
    ];
    webinar = await createTemplate(client, { name: 'Webinar', type: 'webinar', origin: 'git', sourcePath: 'workflow-templates/webinar.yaml', sourceRevision: 'sha-webinar', triggerType: 'manual', taskDefinitions: eventTasks });
    workshop = await createTemplate(client, { name: 'Workshop', type: 'workshop', origin: 'git', sourcePath: 'workflow-templates/workshop.yaml', sourceRevision: 'sha-workshop', triggerType: 'manual', taskDefinitions: eventTasks });
    officeHours = await createTemplate(client, { name: 'Office Hours', type: 'office-hours', origin: 'git', sourcePath: 'workflow-templates/office-hours.yaml', sourceRevision: 'sha-office-hours', triggerType: 'manual', taskDefinitions: eventTasks });
    course = await createTemplate(client, {
      name: 'Course', type: 'course', origin: 'git', sourcePath: 'workflow-templates/course.yaml', sourceRevision: 'sha-course', triggerType: 'manual',
      taskDefinitions: [
        { refId: 'pre-course-qa', description: 'Run the Pre-Course Live Q&A', offsetDays: -14, linkCard: { templateType: 'webinar', slot: 'Pre-Course Live Q&A' } },
        { refId: 'launch-stream', description: 'Run the launch stream', offsetDays: 0, linkCard: { templateType: 'webinar', slot: 'Course Launch' } },
        { refId: 'office-hours', description: 'Run the course office-hours stream', offsetDays: 7, linkCard: { templateType: 'webinar', slot: 'Office Hours' } },
        { refId: 'workshop', description: 'Workshop {n}', offsetDays: -21, repeat: { countField: 'workshops' }, linkCard: { templateType: 'workshop', slot: 'Workshop {n}' } },
      ],
      countFields: [{ id: 'workshops', label: 'Workshops', default: 0, min: 0, max: 5 }],
    });
  });

  after(async () => {
    setQnaClientForTests(null);
    setSiteTransportForTests();
    await stopLocal();
    delete process.env.IS_LOCAL;
  });

  beforeEach(() => {
    siteEvents.clear();
  });

  function req(method: string, path: string, body?: unknown) {
    return handler({
      httpMethod: method, path,
      headers: { authorization: `Bearer ${adminToken}`, 'x-user-id': adminUserId, host: 'ops.dtcdev.click', 'x-forwarded-proto': 'https' },
      queryStringParameters: null,
      body: body === undefined ? null : JSON.stringify(body),
    }, {}) as Promise<LambdaResponse>;
  }
  const payload = (r: LambdaResponse): any => JSON.parse(r.body);

  async function linkChildToCourseTask(courseId: string, taskRef: string, childId: string) {
    const tasks = await listTasksByCard(client, courseId);
    const task = tasks.find((t) => t.templateTaskRef === taskRef)!;
    assert.ok(task, `course task ${taskRef} exists`);
    await setTaskLinkedCard(client, task, childId);
  }

  it('shares the native datatalks.club series Q&A URL verbatim across course streams while keeping standalone workshops distinct and invoking zero external calls', async () => {
    const sharedSeriesUrl = 'https://datatalks.club/events/series/qna/e374a220-ea64-41c0-acaf-55e7b9efdd7a/';
    const beforeCreates = creates;
    const beforeCloses = closes;

    // Course Card carries Course Q&A + an internal portal Card link whose label contains "Q&A" ("Pre-Course Q&A 2 Card").
    const courseRes = await req('POST', '/api/cards', {
      templateId: course.id,
      title: 'DE Zoomcamp 2027',
      anchorDate: '2027-01-12',
      counts: { workshops: 1 },
      cardLinks: [
        { name: 'Course Q&A', url: sharedSeriesUrl },
        { name: 'Pre-Course Q&A 2 Card', url: 'https://ops.dtcdev.click/cards?cardId=8c482920-5843-4c9d-9388-0be75304c349' },
      ],
    });
    assert.strictEqual(courseRes.statusCode, 201, courseRes.body);
    const courseCard = payload(courseRes).card ?? payload(courseRes);

    // 1. Pre-course Q&A stream linked via link_card slot
    siteEvents.set(472, {
      id: '11111111-2222-4333-8444-555555555472',
      public_id: 472,
      slug: 'de-zoomcamp-2027-pre-course-live-qa-1',
      public_url: 'https://datatalks.club/events/472/de-zoomcamp-2027-pre-course-live-qa-1',
      qna_url: sharedSeriesUrl,
      qna_shared: true,
    });
    const { createCardFromInput } = await import('../src/cards/createCard');
    const preQa = await createCardFromInput(
      client,
      { id: adminUserId, isAdmin: true, testBypass: false },
      {
        templateId: webinar.id,
        title: 'DE Zoomcamp 2027: Pre-Course Live Q&A 1',
        cardLinks: [{ name: 'Event page', url: 'https://datatalks.club/events/472/de-zoomcamp-2027-pre-course-live-qa-1' }],
      },
      { provisionalAnchorDate: '2026-12-08' },
    );
    assert.strictEqual(preQa.ok, true);
    if (!preQa.ok) return;
    await linkChildToCourseTask(courseCard.id, 'pre-course-qa', preQa.card.id);
    await req('PUT', `/api/cards/${preQa.card.id}`, {
      anchorDate: '2026-12-08',
      expectedVersion: (await getCardConsistent(client, preQa.card.id))!.version,
    });

    const preDetail = payload(await req('GET', `/api/cards/${preQa.card.id}`)).card;
    assert.strictEqual(preDetail.qna, undefined);
    assert.strictEqual(preDetail.sharedQna?.url, sharedSeriesUrl);
    assert.strictEqual(preDetail.sharedQnaCourseCardId, courseCard.id);

    const preAnn = payload(await req('GET', `/api/cards/${preQa.card.id}/qna/announcement`));
    assert.strictEqual(preAnn.qnaUrl, sharedSeriesUrl);
    assert.ok(preAnn.text.includes(`Ask questions live: ${sharedSeriesUrl}`));

    // 2. Office-hours stream linked via explicit Parent cohort Card link also preserves exact shared URL
    siteEvents.set(474, {
      id: '11111111-2222-4333-8444-555555555474',
      public_id: 474,
      slug: 'de-zoomcamp-2027-office-hours',
      public_url: 'https://datatalks.club/events/474/de-zoomcamp-2027-office-hours',
      qna_url: sharedSeriesUrl,
      qna_shared: true,
    });
    const officeStream = payload(await req('POST', '/api/cards', {
      templateId: officeHours.id,
      title: 'DE Zoomcamp 2027: Office Hours',
      anchorDate: '2027-01-19',
      cardLinks: [
        { name: 'Event page', url: 'https://datatalks.club/events/474/de-zoomcamp-2027-office-hours' },
        { name: 'Parent cohort Card', url: `https://ops.dtcdev.click/cards?cardId=${courseCard.id}` },
      ],
    })).card;
    const officeDetail = payload(await req('GET', `/api/cards/${officeStream.id}`)).card;
    assert.strictEqual(officeDetail.sharedQna?.url, sharedSeriesUrl);
    assert.strictEqual(payload(await req('GET', `/api/cards/${officeStream.id}/qna/announcement`)).qnaUrl, sharedSeriesUrl);

    // If siteEvent.qna_url disagrees with parent Course Q&A, announcement fails closed (404).
    siteEvents.set(474, {
      ...siteEvents.get(474)!,
      qna_url: 'https://datatalks.club/events/474/de-zoomcamp-2027-office-hours/qna/',
      qna_shared: false,
    });
    assert.strictEqual((await req('GET', `/api/cards/${officeStream.id}/qna/announcement`)).statusCode, 404);

    // Native stream cards reject external create/close and complete close-qna-save-questions with 0 external calls.
    assert.strictEqual((await req('POST', `/api/cards/${preQa.card.id}/qna`)).statusCode, 409);
    assert.strictEqual((await req('POST', `/api/cards/${preQa.card.id}/qna/close`)).statusCode, 409);
    const preTasks = payload(await req('GET', `/api/cards/${preQa.card.id}/tasks`)).tasks;
    const preCloseTask = preTasks.find((t: any) => t.templateTaskRef === 'close-qna-save-questions');
    const preDone = await req('PUT', `/api/tasks/${preCloseTask.id}`, { status: 'done', expectedVersion: preCloseTask.version });
    assert.strictEqual(preDone.statusCode, 200, preDone.body);

    // 3. Promotional workshop linked via workshop#1 keeps its own distinct native event Q&A URL
    const workshopUrl = 'https://datatalks.club/events/490/promo-media-agent-workshop/qna/';
    siteEvents.set(490, {
      id: '11111111-2222-4333-8444-555555555490',
      public_id: 490,
      slug: 'promo-media-agent-workshop',
      public_url: 'https://datatalks.club/events/490/promo-media-agent-workshop',
      qna_url: workshopUrl,
      qna_shared: false,
    });
    const promo = payload(await req('POST', '/api/cards', {
      templateId: workshop.id,
      title: 'DE Zoomcamp Promo Workshop',
      anchorDate: '2026-12-20',
      cardLinks: [{ name: 'Event page', url: 'https://datatalks.club/events/490/promo-media-agent-workshop' }],
    })).card;
    await linkChildToCourseTask(courseCard.id, 'workshop#1', promo.id);
    const promoAnn = payload(await req('GET', `/api/cards/${promo.id}/qna/announcement`));
    assert.strictEqual(promoAnn.qnaUrl, workshopUrl, 'workshop slot keeps its own distinct native room');
    assert.notStrictEqual(promoAnn.qnaUrl, sharedSeriesUrl);

    assert.strictEqual(creates, beforeCreates, 'zero external createRoom calls');
    assert.strictEqual(closes, beforeCloses, 'zero external closeRoom calls');
  });

  it('preserves historical legacy shared Course Q&A adoption, child announcements/questions, and child-close safety without creating new rooms', async () => {
    rooms.set('room-legacy-course', { slug: 'legacy-course-2026', state: 'open', admins: ['alexey@datatalks.club'] });
    rooms.set('room-legacy-solo', { slug: 'legacy-solo-office', state: 'open', admins: ['alexey@datatalks.club'] });
    const beforeCreates = creates;

    // Historical legacy course Card carrying existing backfilled qna.dtcdev.click links (and no datatalks.club links).
    const adoptedRes = await req('POST', '/api/cards', {
      templateId: course.id,
      title: 'Historical Legacy Course 2026',
      anchorDate: '2026-11-16',
      cardLinks: [
        { name: 'Course Q&A', url: 'https://qna.dtcdev.click/r/legacy-course-2026' },
        { name: 'Course Q&A host view', url: 'https://qna.dtcdev.click/admin/rooms/room-legacy-course/present' },
      ],
    });
    assert.strictEqual(adoptedRes.statusCode, 201, adoptedRes.body);
    const courseCard = payload(adoptedRes).card ?? payload(adoptedRes);

    const ensuredCourse = payload(await req('POST', `/api/cards/${courseCard.id}/qna`));
    assert.strictEqual(ensuredCourse.qna.roomId, 'room-legacy-course', 'adopts existing legacy course room');
    assert.strictEqual(creates, beforeCreates, 'adoption never calls createRoom');

    // Link pre-course-qa, launch-stream, and office-hours children
    const { createCardFromInput } = await import('../src/cards/createCard');
    for (const [slotRef, title] of [
      ['pre-course-qa', 'Legacy Course: Pre-Course Live Q&A'],
      ['launch-stream', 'Legacy Course: Course Launch'],
      ['office-hours', 'Legacy Course: Office Hours'],
    ] as const) {
      const child = await createCardFromInput(
        client,
        { id: adminUserId, isAdmin: true, testBypass: false },
        { templateId: webinar.id, title, anchorDate: '2026-11-16' },
        {},
      );
      assert.strictEqual(child.ok, true);
      if (!child.ok) return;
      await linkChildToCourseTask(courseCard.id, slotRef, child.card.id);

      const detail = payload(await req('GET', `/api/cards/${child.card.id}`)).card;
      assert.strictEqual(detail.sharedQna?.url, 'https://qna.dtcdev.click/r/legacy-course-2026');
      assert.strictEqual(detail.sharedQnaCourseCardId, courseCard.id);

      const ann = payload(await req('GET', `/api/cards/${child.card.id}/qna/announcement`));
      assert.strictEqual(ann.qnaUrl, 'https://qna.dtcdev.click/r/legacy-course-2026');

      const qs = payload(await req('GET', `/api/cards/${child.card.id}/qna/questions`));
      assert.strictEqual(qs.roomUrl, 'https://qna.dtcdev.click/r/legacy-course-2026');

      // Child close never closes the shared parent course room.
      const closed = payload(await req('POST', `/api/cards/${child.card.id}/qna/close`));
      assert.strictEqual(closed.qna ?? null, null as unknown);
      const parentQs = payload(await req('GET', `/api/cards/${courseCard.id}/qna/questions`));
      assert.strictEqual(parentQs.source, 'live', 'parent legacy room stays open after child close');
    }

    // Standalone legacy office-hours Card reparented via Parent cohort Card link uses parent URL while keeping its own stored history.
    const soloBase = payload(await req('POST', '/api/cards', {
      templateId: officeHours.id,
      title: 'Historical Standalone Office Hours',
      anchorDate: '2026-11-20',
    })).card;
    await updateCard(client, soloBase.id, {
      expectedVersion: (await getCardConsistent(client, soloBase.id))!.version,
      patch: {
        qna: {
          roomId: 'room-legacy-solo',
          slug: 'legacy-solo-office',
          url: 'https://qna.dtcdev.click/r/legacy-solo-office',
          presentUrl: 'https://qna.dtcdev.click/admin/rooms/room-legacy-solo/present',
          createdAt: '2026-11-10T00:00:00.000Z',
        },
        cardLinks: [{ name: 'Parent cohort Card', url: `https://ops.dtcdev.click/cards?cardId=${courseCard.id}` }],
      },
    });
    const reparentedAnn = payload(await req('GET', `/api/cards/${soloBase.id}/qna/announcement`));
    assert.strictEqual(reparentedAnn.qnaUrl, 'https://qna.dtcdev.click/r/legacy-course-2026');
    assert.strictEqual((await getCardConsistent(client, soloBase.id))!.qna?.url, 'https://qna.dtcdev.click/r/legacy-solo-office');
    assert.strictEqual(creates, beforeCreates);
  });

  it('projects every course launch clone with the course playbook and shares its native room with the linked launch', async () => {
    const { createCardFromInput } = await import('../src/cards/createCard');
    const types = [
      'course-ai-dev-tools',
      'course-ml-zoomcamp',
      'course-de-zoomcamp',
      'course-llm-zoomcamp',
      'course-mlops-zoomcamp',
      'course-sma-zoomcamp',
      'course-production-ai-agents-generative-media',
    ];
    const anchorDate = '2031-02-10';
    const window = { from: anchorDate, to: anchorDate, today: anchorDate };
    const sharedSeriesUrl = 'https://datatalks.club/events/series/qna/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/';
    const playbook = await req('PUT', '/api/promotion/playbooks/course-event', {
      name: 'Course event',
      steps: [{ key: 'announce', title: 'Announce', channel: 'telegram', offsetDays: -1 }],
    });
    assert.equal(playbook.statusCode, 201, playbook.body);
    const cohorts = [];
    for (const type of types) {
      const template = await createTemplate(client, { name: type, type, taskDefinitions: course.taskDefinitions, countFields: course.countFields });
      const response = await req('POST', '/api/cards', {
        templateId: template.id,
        title: 'Synthetic cohort',
        anchorDate,
        cardLinks: [{ name: 'Course Q&A', url: sharedSeriesUrl }],
      });
      assert.equal(response.statusCode, 201, response.body);
      const card = payload(response).card;
      assert.equal(card.qna?.url, sharedSeriesUrl, type);
      assert.equal(card.templateId, template.id);
      assert.equal(playbookIdFor(type), 'course-event', type);
      cohorts.push({ card, type });
    }

    const plan = await buildPlan(client, window);
    for (const { card, type } of cohorts) {
      const occasion = plan.occasions.find((entry) => entry.cardId === card.id);
      assert.equal(occasion?.kind, 'course', type);
      assert.equal(occasion?.kindLabel, type);
      assert.equal(occasion?.playbook?.id, 'course-event', type);
    }

    const launches = [];
    for (const { card, type } of cohorts) {
      const launch = await createCardFromInput(
        client,
        { id: adminUserId, isAdmin: true, testBypass: false },
        { templateId: webinar.id, title: 'Synthetic launch stream' },
        { provisionalAnchorDate: anchorDate },
      );
      assert.ok(launch.ok);
      await linkChildToCourseTask(card.id, 'launch-stream', launch.card.id);
      const response = await req('PUT', `/api/cards/${launch.card.id}`, {
        anchorDate, expectedVersion: (await getCardConsistent(client, launch.card.id))!.version,
      });
      assert.equal(response.statusCode, 200, response.body);
      const detail = payload(await req('GET', `/api/cards/${launch.card.id}`)).card;
      assert.equal(detail.qna, undefined, type);
      assert.equal(detail.sharedQna?.url, sharedSeriesUrl, type);
      assert.equal(detail.sharedQnaCourseCardId, card.id, type);
      launches.push({ card, launch: launch.card });
    }

    const entries = await projectCalendarEntities(client, anchorDate, anchorDate);
    const linkedPlan = await buildPlan(client, window);
    for (const { card, launch } of launches) {
      const cohortEntry = entries.find((entry) => entry.entity.id === card.id);
      const launchEntry = entries.find((entry) => entry.entity.id === launch.id);
      assert.equal(cohortEntry?.kind, 'course');
      assert.ok(launchEntry);
      assert.equal(launchEntry.kind, 'webinar');
      assert.equal(cohortEntry?.displayDuplicateOf, launchEntry.id);
      assert.ok(linkedPlan.occasions.some((entry) => entry.cardId === launch.id));
      assert.ok(!linkedPlan.occasions.some((entry) => entry.cardId === card.id));
    }
  });

  it('keeps course milestones outside calendar and shared Q&A launch scope', async () => {
    const anchorDate = '2031-02-11';
    const milestones = [
      ['course-project-start', 'general-event'],
      ['course-deadline', 'course-event'],
      ['course-module-start', 'course-event'],
      ['course-retrospective', 'general-event'],
    ];
    for (const [type, playbook] of milestones) {
      const template = await createTemplate(client, { name: type, type, taskDefinitions: [] });
      const response = await req('POST', '/api/cards', { templateId: template.id, title: 'Synthetic milestone', anchorDate });
      assert.equal(response.statusCode, 201, response.body);
      const card = payload(response).card;
      assert.equal(card.qna, undefined, type);
      const qnaResponse = await req('POST', `/api/cards/${card.id}/qna`);
      assert.equal(qnaResponse.statusCode, 422, type);
      assert.equal(payload(qnaResponse).code, 'qna_not_event_card', type);
      assert.equal(playbookIdFor(type), playbook, type);
    }
    assert.deepEqual(await projectCalendarEntities(client, anchorDate, anchorDate), []);
  });
});
