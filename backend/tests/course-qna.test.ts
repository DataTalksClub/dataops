import { describe, it, before, after } from 'node:test';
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
import { setTaskLinkedCard } from '../src/db/taskCardLinks';
import { listTasksByCard } from '../src/db/tasks';
import { getCardConsistent } from '../src/db/cards';
import type { LambdaResponse } from '../src/types';

describe('Course cohort shares one Q&A room across its streams', () => {
  let client: DynamoDBDocumentClient;
  let handler: typeof import('../src/handler').handler;
  let adminUserId: string;
  let adminToken: string;
  let course: any;
  let webinar: any;
  let workshop: any;
  const rooms = new Map<string, { slug: string; state: string; key: string; admins: string[] }>();
  const questions: QnaQuestion[] = [
    { questionId: 'q1', text: 'What is the course about?', authorName: 'Maria', status: 'visible', score: 4, pinned: false, createdAt: '2026-12-01T18:00:00Z', answeredAt: null },
  ];
  let creates = 0;
  const fake: QnaClient = {
    async createRoom(input) {
      creates += 1;
      for (const [id, r] of rooms) if (r.key === input.idempotencyKey) return { roomId: id, slug: r.slug, url: `https://qna.dtcdev.click/r/${r.slug}`, presentUrl: `https://qna.dtcdev.click/admin/rooms/${id}/present`, state: 'open' };
      const id = `room-${rooms.size + 1}`;
      rooms.set(id, { slug: input.slug, state: 'open', key: input.idempotencyKey, admins: [] });
      return { roomId: id, slug: input.slug, url: `https://qna.dtcdev.click/r/${input.slug}`, presentUrl: `https://qna.dtcdev.click/admin/rooms/${id}/present`, state: 'open' };
    },
    async addRoomAdmin(roomId, email) {
      const r = rooms.get(roomId)!;
      if (!r.admins.includes(email)) r.admins.push(email);
    },
    async closeRoom(roomId) {
      const r = rooms.get(roomId)!;
      r.state = 'closed';
      return { roomId, slug: r.slug, url: '', presentUrl: '', state: 'closed' };
    },
    async listQuestions() { return questions; },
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
    const eventTasks = [
      { refId: 'run', description: 'Run the event', offsetDays: 0 },
      { refId: 'close-qna-save-questions', description: 'Close Q&A and save all audience questions', offsetDays: 1 },
    ];
    webinar = await createTemplate(client, { name: 'Webinar', type: 'webinar', origin: 'git', sourcePath: 'workflow-templates/webinar.yaml', sourceRevision: 'sha-webinar', triggerType: 'manual', taskDefinitions: eventTasks });
    workshop = await createTemplate(client, { name: 'Workshop', type: 'workshop', origin: 'git', sourcePath: 'workflow-templates/workflow.yaml', sourceRevision: 'sha-workshop', triggerType: 'manual', taskDefinitions: eventTasks });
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
    await stopLocal();
    delete process.env.IS_LOCAL;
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

  it('creates one room on the course Card and adopts the backfilled Course Q&A link', async () => {
    const before = creates;
    const res = await req('POST', '/api/cards', { templateId: course.id, title: 'Gen Media 2026', anchorDate: '2026-11-16' });
    assert.strictEqual(res.statusCode, 201, res.body);
    const card = payload(res).card ?? payload(res);
    assert.ok(card.qna?.url?.startsWith('https://qna.dtcdev.click/r/'), `course room created: ${JSON.stringify(card.qna)}`);
    assert.strictEqual(creates, before + 1);
    const parentRoom = card.qna;

    // Adopt the same shared room on a second course Card that already carries the backfilled links.
    const beforeAdopt = creates;
    const adopted = await req('POST', '/api/cards', {
      templateId: course.id, title: 'DE 2027', anchorDate: '2027-01-18',
      cardLinks: [
        { name: 'Course Q&A', url: parentRoom.url },
        { name: 'Course Q&A host view', url: parentRoom.presentUrl },
      ],
    });
    assert.strictEqual(adopted.statusCode, 201, adopted.body);
    const adoptedCard = payload(adopted).card ?? payload(adopted);
    assert.strictEqual(adoptedCard.qna.roomId, parentRoom.roomId, 'adopts the existing room instead of creating a duplicate');
    assert.strictEqual(creates, beforeAdopt, 'adoption never calls createRoom');
  });

  it('reuses the parent room for pre-course-qa and launch-stream children, with no per-child room', async () => {
    const courseRes = payload(await req('POST', '/api/cards', { templateId: course.id, title: 'Stream Course', anchorDate: '2026-11-16' }));
    const courseCard = courseRes.card ?? courseRes;
    const parentUrl = courseCard.qna.url;
    const before = creates;

    // Undated child linked first (creation/linking order), then dated: still no child room.
    const { createCardFromInput } = await import('../src/cards/createCard');
    const undated = await createCardFromInput(
      client,
      { id: adminUserId, isAdmin: true, testBypass: false },
      { templateId: webinar.id, title: 'Stream Course: Pre-Course Live Q&A' },
      { provisionalAnchorDate: '2026-11-02' },
    );
    assert.strictEqual(undated.ok, true);
    if (!undated.ok) return;
    assert.strictEqual(undated.card.qna, undefined, 'undated slot child has no room');
    await linkChildToCourseTask(courseCard.id, 'pre-course-qa', undated.card.id);

    const datedRes = await req('PUT', `/api/cards/${undated.card.id}`, { anchorDate: '2026-11-02', expectedVersion: (await getCardConsistent(client, undated.card.id))!.version });
    assert.strictEqual(datedRes.statusCode, 200, datedRes.body);
    const dated = payload(datedRes).card ?? payload(datedRes);
    assert.strictEqual(dated.qna, undefined, 'dating a linked stream child creates no per-child room');
    assert.strictEqual(creates, before, 'no new room for the stream child');

    const ann = payload(await req('GET', `/api/cards/${undated.card.id}/qna/announcement`));
    assert.strictEqual(ann.qnaUrl, parentUrl, 'stream announcement uses the parent course URL');
    assert.match(ann.text, /Pre-Course Live Q&A/);
    assert.match(ann.text, new RegExp(parentUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'announcement content carries the parent URL');
    const qs = payload(await req('GET', `/api/cards/${undated.card.id}/qna/questions`));
    assert.strictEqual(qs.roomUrl, parentUrl, 'stream questions read the parent room');

    // Launch-stream child via its link_card slot reuses the same parent room for content.
    const launch = await createCardFromInput(
      client,
      { id: adminUserId, isAdmin: true, testBypass: false },
      { templateId: webinar.id, title: 'Stream Course: Course Launch' },
      { provisionalAnchorDate: '2026-11-16' },
    );
    assert.strictEqual(launch.ok, true);
    if (!launch.ok) return;
    await linkChildToCourseTask(courseCard.id, 'launch-stream', launch.card.id);
    const launchDated = payload(await req('PUT', `/api/cards/${launch.card.id}`, { anchorDate: '2026-11-16', expectedVersion: (await getCardConsistent(client, launch.card.id))!.version }));
    assert.strictEqual((launchDated.card ?? launchDated).qna, undefined, 'launch child creates no per-child room');
    assert.strictEqual(creates, before, 'no new room for the launch child');
    const launchAnn = payload(await req('GET', `/api/cards/${launch.card.id}/qna/announcement`));
    assert.strictEqual(launchAnn.qnaUrl, parentUrl, 'launch announcement uses the parent course URL');
    assert.match(launchAnn.text, /Course Launch/);
    const launchDetail = payload(await req('GET', `/api/cards/${launch.card.id}`));
    assert.strictEqual((launchDetail.card ?? launchDetail).sharedQna?.url, parentUrl, 'launch detail exposes the shared parent room');

    // Explicit ensure on the child returns the parent room without writing it onto the child.
    const ensured = payload(await req('POST', `/api/cards/${undated.card.id}/qna`));
    assert.strictEqual(ensured.qna.roomId, courseCard.qna.roomId);
    assert.strictEqual((await getCardConsistent(client, undated.card.id))!.qna, undefined, 'child Card keeps no own room');

    // Child close never closes the shared course room.
    const closed = payload(await req('POST', `/api/cards/${undated.card.id}/qna/close`));
    assert.strictEqual(closed.qna ?? null, null as unknown);
    const parentQs = payload(await req('GET', `/api/cards/${courseCard.id}/qna/questions`));
    assert.strictEqual(parentQs.source, 'live', 'parent room stays open after a child close');
  });

  it('reuses the parent room for an office-hours link_card slot, with no per-child room', async () => {
    const courseRes = payload(await req('POST', '/api/cards', { templateId: course.id, title: 'Office Slot Course', anchorDate: '2026-11-16' }));
    const courseCard = courseRes.card ?? courseRes;
    const parentUrl = courseCard.qna.url;
    const before = creates;

    const { createCardFromInput } = await import('../src/cards/createCard');
    const child = await createCardFromInput(
      client,
      { id: adminUserId, isAdmin: true, testBypass: false },
      { templateId: webinar.id, title: 'Office Slot Course: Office Hours' },
      { provisionalAnchorDate: '2026-11-23' },
    );
    assert.strictEqual(child.ok, true);
    if (!child.ok) return;
    await linkChildToCourseTask(courseCard.id, 'office-hours', child.card.id);

    const dated = payload(await req('PUT', `/api/cards/${child.card.id}`, { anchorDate: '2026-11-23', expectedVersion: (await getCardConsistent(client, child.card.id))!.version }));
    assert.strictEqual((dated.card ?? dated).qna, undefined, 'office-hours slot child creates no per-child room');
    assert.strictEqual(creates, before, 'no new room for the office-hours slot child');

    const ann = payload(await req('GET', `/api/cards/${child.card.id}/qna/announcement`));
    assert.strictEqual(ann.qnaUrl, parentUrl, 'office-hours slot announcement uses the parent course URL');
    assert.match(ann.text, new RegExp(parentUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'office-hours content carries the parent URL');
    const qs = payload(await req('GET', `/api/cards/${child.card.id}/qna/questions`));
    assert.strictEqual(qs.roomUrl, parentUrl, 'office-hours slot questions read the parent room');
    const detail = payload(await req('GET', `/api/cards/${child.card.id}`));
    assert.strictEqual((detail.card ?? detail).sharedQna?.url, parentUrl, 'office-hours slot detail exposes the shared parent room');
    assert.strictEqual((detail.card ?? detail).sharedQnaCourseCardId, courseCard.id);

    const closed = payload(await req('POST', `/api/cards/${child.card.id}/qna/close`));
    assert.strictEqual(closed.qna ?? null, null as unknown);
    const parentQs = payload(await req('GET', `/api/cards/${courseCard.id}/qna/questions`));
    assert.strictEqual(parentQs.source, 'live', 'parent room stays open after an office-hours slot child close');
  });

  it('scopes office-hours streams via the explicit Parent cohort Card link and preserves legacy history', async () => {
    const courseRes = payload(await req('POST', '/api/cards', { templateId: course.id, title: 'Office Course', anchorDate: '2026-11-16' }));
    const courseCard = courseRes.card ?? courseRes;

    // Standalone webinar first: own room and own announcement.
    const solo = payload(await req('POST', '/api/cards', { templateId: webinar.id, title: 'Standalone Webinar', anchorDate: '2026-12-09' }));
    const soloCard = solo.card ?? solo;
    assert.ok(soloCard.qna?.url);
    assert.notStrictEqual(soloCard.qna.url, courseCard.qna.url);
    const soloAnn = payload(await req('GET', `/api/cards/${soloCard.id}/qna/announcement`));
    assert.strictEqual(soloAnn.qnaUrl, soloCard.qna.url, 'standalone keeps its own room');

    // The same Card becomes a course office-hours stream once the Parent link is added.
    const withLegacy = soloCard;
    const patched = payload(await req('PUT', `/api/cards/${soloCard.id}`, {
      expectedVersion: (await getCardConsistent(client, soloCard.id))!.version,
      cardLinks: [...(soloCard.cardLinks || []), { name: 'Parent cohort Card', url: `https://ops.dtcdev.click/cards?cardId=${courseCard.id}` }],
    }));
    const linked = patched.card ?? patched;
    assert.ok((linked.cardLinks || []).some((l: any) => l.name === 'Parent cohort Card'));

    const ann = payload(await req('GET', `/api/cards/${soloCard.id}/qna/announcement`));
    assert.strictEqual(ann.qnaUrl, courseCard.qna.url, 'Parent-linked stream uses the parent URL for content');
    // Legacy room is preserved on the Card even though content uses the parent.
    assert.strictEqual((await getCardConsistent(client, soloCard.id))!.qna?.url, withLegacy.qna.url, 'legacy per-child room history is preserved');
  });

  it('keeps standalone workshops, including promotional ones, on their own rooms', async () => {
    const courseRes = payload(await req('POST', '/api/cards', { templateId: course.id, title: 'Promo Course', anchorDate: '2026-11-16', counts: { workshops: 1 } }));
    const courseCard = courseRes.card ?? courseRes;

    const promo = payload(await req('POST', '/api/cards', { templateId: workshop.id, title: 'Promo Course: Build a Media Agent', anchorDate: '2026-11-03' }));
    const promoCard = promo.card ?? promo;
    assert.ok(promoCard.qna?.url);
    await linkChildToCourseTask(courseCard.id, 'workshop#1', promoCard.id);

    const ann = payload(await req('GET', `/api/cards/${promoCard.id}/qna/announcement`));
    assert.strictEqual(ann.qnaUrl, promoCard.qna.url, 'workshop slot keeps its own room');
    assert.notStrictEqual(ann.qnaUrl, courseCard.qna.url);
  });

  it('gives office-hours Cards their own room standalone and the parent room as a course stream', async () => {
    const officeHours = await createTemplate(client, {
      name: 'Office Hours', type: 'office-hours', origin: 'git', sourcePath: 'workflow-templates/office-hours.yaml',
      sourceRevision: 'sha-office-hours', triggerType: 'manual',
      taskDefinitions: [
        { refId: 'run', description: 'Run the event', offsetDays: 0 },
        { refId: 'close-qna-save-questions', description: 'Close Q&A and save all audience questions', offsetDays: 1 },
      ],
    });
    const courseRes = payload(await req('POST', '/api/cards', { templateId: course.id, title: 'Office Stream Course', anchorDate: '2026-11-16' }));
    const courseCard = courseRes.card ?? courseRes;

    // Standalone office-hours: own room.
    const solo = payload(await req('POST', '/api/cards', { templateId: officeHours.id, title: 'Standalone Office Hours', anchorDate: '2026-12-10' }));
    const soloCard = solo.card ?? solo;
    assert.ok(soloCard.qna?.url, 'standalone office-hours has its own room');
    assert.notStrictEqual(soloCard.qna.url, courseCard.qna.url);

    // Same Card becomes a course office-hours stream via the Parent cohort link.
    await req('PUT', `/api/cards/${soloCard.id}`, {
      expectedVersion: (await getCardConsistent(client, soloCard.id))!.version,
      cardLinks: [...(soloCard.cardLinks || []), { name: 'Parent cohort Card', url: `https://ops.dtcdev.click/cards?cardId=${courseCard.id}` }],
    });
    const ann = payload(await req('GET', `/api/cards/${soloCard.id}/qna/announcement`));
    assert.strictEqual(ann.qnaUrl, courseCard.qna.url, 'Parent-linked office-hours stream uses the parent URL');
    assert.strictEqual((await getCardConsistent(client, soloCard.id))!.qna?.url, soloCard.qna.url, 'legacy office-hours room history is preserved');

    // Explicit ensure on the stream returns the parent room without writing it on.
    const ensured = payload(await req('POST', `/api/cards/${soloCard.id}/qna`));
    assert.strictEqual(ensured.qna.roomId, courseCard.qna.roomId);
    assert.strictEqual((await getCardConsistent(client, soloCard.id))!.qna?.url, soloCard.qna.url);
  });

  it('exposes the shared parent room on GET /api/cards/:id for stream Cards', async () => {
    const courseRes = payload(await req('POST', '/api/cards', { templateId: course.id, title: 'Detail Course', anchorDate: '2026-11-16' }));
    const courseCard = courseRes.card ?? courseRes;
    const { createCardFromInput } = await import('../src/cards/createCard');
    const created = await createCardFromInput(
      client,
      { id: adminUserId, isAdmin: true, testBypass: false },
      { templateId: webinar.id, title: 'Detail Course: Pre-Course Live Q&A', anchorDate: '2026-11-02' },
      {},
    );
    assert.strictEqual(created.ok, true);
    if (!created.ok) return;
    await linkChildToCourseTask(courseCard.id, 'pre-course-qa', created.card.id);
    const detail = payload(await req('GET', `/api/cards/${created.card.id}`));
    const detailCard = detail.card ?? detail;
    assert.strictEqual(detailCard.sharedQna?.url, courseCard.qna.url, 'card detail exposes the shared parent room');
    assert.strictEqual(detailCard.sharedQnaCourseCardId, courseCard.id);
  });

  it('projects every course launch clone with the course playbook and shares its room with the linked launch', async () => {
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
    const playbook = await req('PUT', '/api/promotion/playbooks/course-event', {
      name: 'Course event',
      steps: [{ key: 'announce', title: 'Announce', channel: 'telegram', offsetDays: -1 }],
    });
    assert.equal(playbook.statusCode, 201, playbook.body);
    const cohorts = [];
    for (const type of types) {
      const template = await createTemplate(client, { name: type, type, taskDefinitions: course.taskDefinitions, countFields: course.countFields });
      const response = await req('POST', '/api/cards', { templateId: template.id, title: 'Synthetic cohort', anchorDate });
      assert.equal(response.statusCode, 201, response.body);
      const card = payload(response).card;
      assert.ok(card.qna?.roomId, type);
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
      assert.equal(detail.sharedQna?.roomId, card.qna.roomId, type);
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
