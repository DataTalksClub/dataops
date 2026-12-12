import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { handler } from '../src/handler';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTables, deleteTables } from '../scripts/local-dynamodb';
import { createCard, listAllCards } from '../src/db/cards';
import { EMPTY_TEMPLATE_ID, putEmptyTemplate, templateLink } from './helpers/cardTemplate';
import { createTemplate } from '../src/db/templates';
import { createTask } from '../src/db/tasks';
import { createUserWithId } from '../src/db/users';
import { getWorkspaceSettings, setDefaultAssignee } from '../src/db/workspaceSettings';
import type { LambdaResponse } from '../src/types';

function invoke(method: string, path: string, body?: unknown): Promise<LambdaResponse> {
  const event = {
    httpMethod: method,
    path,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null,
  };
  return handler(event, {});
}

function utcDateString(offsetDays = 0): string {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

describe('API — Cards', () => {
  let client: DynamoDBDocumentClient;

  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await putEmptyTemplate(client);
  });

  after(async () => {
    await stopLocal();
  });

  // ---- Existing routes still work ----

  describe('Existing routes still work', () => {
    it('GET / returns 200 with HTML', async () => {
      const res = await invoke('GET', '/');
      assert.strictEqual(res.statusCode, 200);
      assert.ok(res.headers!['Content-Type'].includes('text/html'));
    });

    it('GET /api/health returns 200 with ok status', async () => {
      const res = await invoke('GET', '/api/health');
      assert.strictEqual(res.statusCode, 200);
      const body = JSON.parse(res.body);
      assert.deepStrictEqual(body, { status: 'ok' });
    });
  });

  // ---- POST /api/cards ----

  // ---- Cohort END-date anchor ----

  describe('POST /api/cards with END-anchored template tasks', () => {
    it('dates END-anchored tasks from endDate and persists it on the card', async () => {
      const template = await createTemplate(client, {
        name: 'Cohort API template',
        taskDefinitions: [
          { refId: 'kickoff', description: 'Kick off', offsetDays: 0 },
          { refId: 'certificates', description: 'Issue certificates', offsetDays: 7, anchor: 'end' },
        ],
      });
      const res = await invoke('POST', '/api/cards', {
        title: 'Cohort',
        anchorDate: '2026-09-01',
        endDate: '2026-10-13',
        templateId: template.id,
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.card.endDate, '2026-10-13');
      const byRef = new Map(body.tasks.map((task: { templateTaskRef: string }) => [task.templateTaskRef, task]) as Map<string, { date: string }>);
      assert.strictEqual(byRef.get('kickoff')!.date, '2026-09-01');
      assert.strictEqual(byRef.get('certificates')!.date, '2026-10-20');
    });

    it('rejects a missing endDate when the template anchors tasks to END', async () => {
      const template = await createTemplate(client, {
        name: 'Cohort API template without end',
        taskDefinitions: [
          { refId: 'certificates', description: 'Issue certificates', offsetDays: 7, anchor: 'end' },
        ],
      });
      const res = await invoke('POST', '/api/cards', {
        title: 'Cohort',
        anchorDate: '2026-09-01',
        templateId: template.id,
      });

      assert.strictEqual(res.statusCode, 400);
      assert.match(JSON.parse(res.body).error, /endDate is required/);
    });

    it('rejects a malformed endDate', async () => {
      const res = await invoke('POST', '/api/cards', {
        title: 'Cohort',
        anchorDate: '2026-09-01',
        endDate: '13-10-2026',
        templateId: EMPTY_TEMPLATE_ID,
      });

      assert.strictEqual(res.statusCode, 400);
      assert.match(JSON.parse(res.body).error, /endDate/);
    });

    it('updates the card end date', async () => {
      const created = await invoke('POST', '/api/cards', {
        title: 'Cohort to reschedule',
        anchorDate: '2026-09-01',
        templateId: EMPTY_TEMPLATE_ID,
      });
      const card = JSON.parse(created.body).card;
      const res = await invoke('PUT', `/api/cards/${card.id}`, {
        expectedVersion: card.version,
        endDate: '2026-10-20',
      });

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(JSON.parse(res.body).card.endDate, '2026-10-20');

      const bad = await invoke('PUT', `/api/cards/${card.id}`, {
        expectedVersion: card.version + 1,
        endDate: 'tomorrow',
      });
      assert.strictEqual(bad.statusCode, 400);
    });
  });

  describe('POST /api/cards', () => {
    it('creates a card with valid title and anchorDate', async () => {
      const res = await invoke('POST', '/api/cards', {
        title: 'ML Zoomcamp 2026',
        anchorDate: '2026-06-01',
        templateId: EMPTY_TEMPLATE_ID,
      });

      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(res.headers!['Content-Type'], 'application/json');

      const body = JSON.parse(res.body);
      assert.ok(body.card);
      assert.ok(body.card.id);
      assert.strictEqual(body.card.title, 'ML Zoomcamp 2026');
      assert.strictEqual(body.card.anchorDate, '2026-06-01');
      assert.strictEqual(body.card.stage, 'preparation');
      assert.strictEqual(body.card.status, 'active');
      assert.ok(body.card.createdAt);
      assert.ok(body.card.updatedAt);
      assert.strictEqual(body.card.templateId, EMPTY_TEMPLATE_ID);
      assert.strictEqual(body.card.templateVersion, 1);
      assert.deepStrictEqual(body.card.templateDefinitionSnapshot.taskRefs, []);
      assert.deepStrictEqual(body.tasks, []);
    });

    it('creates a card with optional description', async () => {
      const res = await invoke('POST', '/api/cards', {
        title: 'Newsletter',
        anchorDate: '2026-03-01',
        templateId: EMPTY_TEMPLATE_ID,
        description: 'Weekly newsletter',
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.card.description, 'Weekly newsletter');
    });

    it('creates a card with all new fields', async () => {
      const res = await invoke('POST', '/api/cards', {
        title: 'Newsletter Mar 2026',
        anchorDate: '2026-03-15',
        templateId: EMPTY_TEMPLATE_ID,
        tags: ['newsletter'],
        references: [{ name: 'Style guide', url: 'https://docs.google.com/style' }],
        cardLinks: [{ name: 'Luma', url: '' }],
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);
      assert.deepStrictEqual(body.card.tags, ['newsletter']);
      assert.deepStrictEqual(body.card.references, [{ name: 'Style guide', url: 'https://docs.google.com/style' }]);
      assert.deepStrictEqual(body.card.cardLinks, [{ name: 'Luma', url: '' }]);
      assert.strictEqual(body.card.stage, 'preparation');
      assert.strictEqual(body.card.status, 'active');
    });

    it('creates a canonical empty Card from only required input fields', async () => {
      const res = await invoke('POST', '/api/cards', {
        title: 'Simple Card',
        anchorDate: '2026-04-01',
        templateId: EMPTY_TEMPLATE_ID,
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.card.stage, 'preparation');
      assert.strictEqual(body.card.status, 'active');
      assert.deepStrictEqual(body.card.tags, []);
      assert.deepStrictEqual(body.card.references, []);
      assert.deepStrictEqual(body.card.cardLinks, []);
    });

    it('refuses a Card without a Template and writes nothing', async () => {
      const res = await invoke('POST', '/api/cards', { title: 'Template-less', anchorDate: '2026-04-02' });
      assert.strictEqual(res.statusCode, 400);
      assert.deepStrictEqual(JSON.parse(res.body), { error: 'Missing required field: templateId', code: 'template-required' });
      assert.equal((await listAllCards(client)).some(({ title }) => title === 'Template-less'), false);
    });

    it('creates a card with a template and instantiates tasks', async () => {
      const template = await createTemplate(client, {
        name: 'Event Template',
        sourceRevision: 'synthetic-revision-1',
        tags: ['event'],
        taskDefinitions: [
          { refId: 'prep', description: 'Prepare materials', offsetDays: -7 },
          { refId: 'event', description: 'Run event', offsetDays: 0 },
          { refId: 'followup', description: 'Follow up', offsetDays: 3 },
        ],
      });

      const res = await invoke('POST', '/api/cards', {
        title: 'Community Meetup',
        anchorDate: '2026-04-15',
        templateId: template.id,
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);

      assert.ok(body.card);
      assert.strictEqual(body.card.templateId, template.id);
      assert.strictEqual(body.card.version, 1);
      assert.strictEqual(body.card.taskCount, 3);
      assert.strictEqual(body.card.openTaskCount, 3);
      assert.strictEqual(body.card.templateVersion, template.version);
      assert.strictEqual(body.card.templateSourceRevision, 'synthetic-revision-1');
      assert.deepStrictEqual(body.card.templateDefinitionSnapshot.tags, ['event']);

      assert.ok(body.tasks);
      assert.strictEqual(body.tasks.length, 3);

      const dates = body.tasks.map((t: any) => t.date).sort();
      assert.deepStrictEqual(dates, ['2026-04-08', '2026-04-15', '2026-04-18']);

      for (const [order, task] of body.tasks.entries()) {
        assert.strictEqual(task.cardId, body.card.id);
        assert.strictEqual(task.source, 'template');
        assert.strictEqual(task.version, 1);
        assert.strictEqual(task.templateVersion, template.version);
        assert.strictEqual(task.templateSourceRevision, 'synthetic-revision-1');
        assert.strictEqual(task.templateTaskOrder, order);
        assert.strictEqual(task.templateDefinitionSnapshot.description, task.description);
        assert.strictEqual(task.templateDefinitionSnapshot.date, task.date);
      }
    });

    it('returns an actionable 409 with no writes when the Template version races creation', async () => {
      const template = await createTemplate(client, {
        name: 'Racing Template',
        taskDefinitions: [{ refId: 'one', description: 'One', offsetDays: 0 }],
      });
      process.env.TEMPLATE_CARD_CREATE_TEST_TEMPLATE_RACE = 'true';
      try {
        const response = await invoke('POST', '/api/cards', {
          title: 'Must not exist after race',
          anchorDate: '2026-09-10',
          templateId: template.id,
        });
        assert.strictEqual(response.statusCode, 409);
        assert.deepStrictEqual(JSON.parse(response.body), {
          code: 'template_version_conflict',
          error: 'Template changed while the Card was being created. Review the latest Template and retry.',
        });
      } finally {
        delete process.env.TEMPLATE_CARD_CREATE_TEST_TEMPLATE_RACE;
      }
      assert.equal((await listAllCards(client)).some(({ title }) => title === 'Must not exist after race'), false);
    });

    it('returns 404 when templateId does not exist', async () => {
      const res = await invoke('POST', '/api/cards', {
        title: 'Test',
        anchorDate: '2026-01-01',
        templateId: 'nonexistent-id',
      });

      assert.strictEqual(res.statusCode, 404);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.error, 'Template not found');
    });

    it('returns 400 when title is missing and the Template has no card_title', async () => {
      const res = await invoke('POST', '/api/cards', {
        templateId: EMPTY_TEMPLATE_ID,
        anchorDate: '2026-06-01',
      });

      assert.strictEqual(res.statusCode, 400);
      const body = JSON.parse(res.body);
      assert.ok(body.error.toLowerCase().includes('title'));
    });

    it('returns 400 when title is empty string', async () => {
      const res = await invoke('POST', '/api/cards', {
        templateId: EMPTY_TEMPLATE_ID,
        title: '  ',
        anchorDate: '2026-06-01',
      });

      assert.strictEqual(res.statusCode, 400);
      const body = JSON.parse(res.body);
      assert.ok(body.error.toLowerCase().includes('title'));
    });

    it('names the Card from the Template card_title when the title is omitted', async () => {
      const template = await createTemplate(client, {
        name: 'Synthetic weekly newsletter',
        type: 'newsletter',
        cardTitle: '{date} · #{issue} · {sponsors} · {variant}',
        taskDefinitions: [{ refId: 'send', description: 'Send issue', offsetDays: 0 }],
      });
      const res = await invoke('POST', '/api/cards', {
        templateId: template.id,
        anchorDate: '2026-10-19',
        issueNumber: '299',
        sponsor: 'Synthetic Alpha',
        secondarySponsors: ['Synthetic Beta'],
      });
      assert.strictEqual(res.statusCode, 201, res.body);
      assert.strictEqual(JSON.parse(res.body).card.title, '19 Oct · #299 · Synthetic Alpha + Synthetic Beta');

      const bare = await invoke('POST', '/api/cards', { templateId: template.id, anchorDate: '2026-10-26', title: '' });
      assert.strictEqual(bare.statusCode, 201, bare.body);
      assert.strictEqual(JSON.parse(bare.body).card.title, '26 Oct');

      const named = await invoke('POST', '/api/cards', { templateId: template.id, anchorDate: '2026-10-26', title: 'Typed title' });
      assert.strictEqual(JSON.parse(named.body).card.title, 'Typed title');
    });

    it('returns 400 when anchorDate is missing', async () => {
      const res = await invoke('POST', '/api/cards', {
        title: 'Test',
        templateId: EMPTY_TEMPLATE_ID,
      });

      assert.strictEqual(res.statusCode, 400);
      const body = JSON.parse(res.body);
      assert.ok(body.error.toLowerCase().includes('anchordate'));
    });

    it('returns 400 for malformed JSON body', async () => {
      const res = await invoke('POST', '/api/cards', 'not valid json{{');

      assert.strictEqual(res.statusCode, 400);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.error, 'Invalid JSON');
    });
  });

  // ---- GET /api/cards ----

  describe('GET /api/cards', () => {
    it('returns 200 with an array of cards', async () => {
      const res = await invoke('GET', '/api/cards');

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.headers!['Content-Type'], 'application/json');

      const body = JSON.parse(res.body);
      assert.ok(Array.isArray(body.cards.items));
      assert.ok(body.cards.items.length > 0);
    });
  });

  // ---- GET /api/cards/:id ----

  describe('GET /api/cards/:id', () => {
    it('returns 200 with the card for a valid id', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'My Card',
        anchorDate: '2026-01-01',
      });

      const res = await invoke('GET', `/api/cards/${created.id}`);
      assert.strictEqual(res.statusCode, 200);

      const body = JSON.parse(res.body);
      assert.ok(body.card);
      assert.strictEqual(body.card.id, created.id);
      assert.strictEqual(body.card.title, 'My Card');
    });

    it('returns 404 for a non-existent card', async () => {
      const res = await invoke('GET', '/api/cards/does-not-exist');

      assert.strictEqual(res.statusCode, 404);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.error, 'Card not found');
    });

    it('returns card with all new fields via GET', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'Full Card',
        anchorDate: '2026-07-01',
        tags: ['podcast'],
        references: [{ name: 'Overview', url: 'https://example.com/overview' }],
        cardLinks: [{ name: 'YouTube', url: 'https://youtube.com/123' }],
        stage: 'announced',
        status: 'active',
      });

      const res = await invoke('GET', `/api/cards/${created.id}`);
      assert.strictEqual(res.statusCode, 200);

      const body = JSON.parse(res.body);
      assert.deepStrictEqual(body.card.tags, ['podcast']);
      assert.deepStrictEqual(body.card.references, [{ name: 'Overview', url: 'https://example.com/overview' }]);
      assert.deepStrictEqual(body.card.cardLinks, [{ name: 'YouTube', url: 'https://youtube.com/123' }]);
      assert.strictEqual(body.card.stage, 'announced');
      assert.strictEqual(body.card.status, 'active');
    });

    it('existing card without new fields still works', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'Old style card',
        anchorDate: '2026-01-01',
      });

      const res = await invoke('GET', `/api/cards/${created.id}`);
      assert.strictEqual(res.statusCode, 200);

      const body = JSON.parse(res.body);
      assert.ok(body.card);
      assert.strictEqual(body.card.title, 'Old style card');
    });
  });

  // ---- PUT /api/cards/:id ----

  describe('PUT /api/cards/:id', () => {
    it('updates a card and returns 200', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'Old Title',
        anchorDate: '2026-01-01',
      });

      await new Promise((r) => setTimeout(r, 10));

      const res = await invoke('PUT', `/api/cards/${created.id}`, {
        expectedVersion: created.version,
        title: 'New Title',
      });

      assert.strictEqual(res.statusCode, 200);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.card.title, 'New Title');
      assert.ok(body.card.updatedAt > created.updatedAt);
    });

    it('updates stage to announced', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'Stage test',
        anchorDate: '2026-01-01',
        stage: 'preparation',
      });

      const res = await invoke('PUT', `/api/cards/${created.id}`, {
        expectedVersion: created.version,
        stage: 'announced',
      });

      assert.strictEqual(res.statusCode, 200);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.card.stage, 'announced');
    });

    it('rejects invalid stage value', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'Invalid stage test',
        anchorDate: '2026-01-01',
      });

      const res = await invoke('PUT', `/api/cards/${created.id}`, {
        expectedVersion: created.version,
        stage: 'invalid-stage',
      });

      assert.strictEqual(res.statusCode, 400);
      const body = JSON.parse(res.body);
      assert.ok(body.error.includes('Invalid stage'));
    });

    it('rejects invalid status value', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'Invalid status test',
        anchorDate: '2026-01-01',
      });

      const res = await invoke('PUT', `/api/cards/${created.id}`, {
        expectedVersion: created.version,
        status: 'invalid-status',
      });

      assert.strictEqual(res.statusCode, 400);
      const body = JSON.parse(res.body);
      assert.ok(body.error.includes('system-owned'));
    });

    it('updates references and cardLinks', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'Links update test',
        anchorDate: '2026-01-01',
      });

      const res = await invoke('PUT', `/api/cards/${created.id}`, {
        expectedVersion: created.version,
        references: [{ name: 'Process doc', url: 'https://docs.google.com/proc' }],
        cardLinks: [{ name: 'YouTube', url: 'https://youtube.com/watch?v=123' }],
      });

      assert.strictEqual(res.statusCode, 200);
      const body = JSON.parse(res.body);
      assert.deepStrictEqual(body.card.references, [{ name: 'Process doc', url: 'https://docs.google.com/proc' }]);
      assert.deepStrictEqual(body.card.cardLinks, [{ name: 'YouTube', url: 'https://youtube.com/watch?v=123' }]);
    });

    it('updates tags', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'Tags update',
        anchorDate: '2026-01-01',
      });

      const res = await invoke('PUT', `/api/cards/${created.id}`, {
        expectedVersion: created.version,
        tags: ['newsletter', 'weekly'],
      });

      assert.strictEqual(res.statusCode, 200);
      const body = JSON.parse(res.body);
      assert.deepStrictEqual(body.card.tags, ['newsletter', 'weekly']);
    });

    it('returns 404 when updating a non-existent card', async () => {
      const res = await invoke('PUT', '/api/cards/does-not-exist', {
        expectedVersion: 1,
        title: 'New',
      });

      assert.strictEqual(res.statusCode, 404);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.error, 'Card not found');
    });

    it('returns the strongly current canonical Card for a stale direct write', async () => {
      const created = await createCard(client, { ...templateLink(), title: 'Conflict', anchorDate: '2026-01-01' });
      const winner = await invoke('PUT', `/api/cards/${created.id}`, {
        expectedVersion: created.version,
        title: 'Winner',
      });
      assert.strictEqual(winner.statusCode, 200);

      const loser = await invoke('PUT', `/api/cards/${created.id}`, {
        expectedVersion: created.version,
        title: 'Loser',
      });
      assert.strictEqual(loser.statusCode, 409);
      const body = JSON.parse(loser.body);
      assert.deepStrictEqual(
        {
          code: body.code,
          expectedVersion: body.expectedVersion,
          currentVersion: body.currentVersion,
          title: body.currentCard.title,
        },
        {
          code: 'card_version_conflict',
          expectedVersion: 1,
          currentVersion: 2,
          title: 'Winner',
        },
      );
    });

    it('returns 400 when body is empty', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'Test',
        anchorDate: '2026-01-01',
      });

      const res = await invoke('PUT', `/api/cards/${created.id}`, {});

      assert.strictEqual(res.statusCode, 400);
    });

    it('returns 400 for malformed JSON', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'Test',
        anchorDate: '2026-01-01',
      });

      const res = await invoke('PUT', `/api/cards/${created.id}`, 'bad json');
      assert.strictEqual(res.statusCode, 400);
    });
  });

  describe('manual lifecycle route guards', () => {
    it('rejects a wrong-method manual archive call with 405', async () => {
      const created = await createCard(client, { ...templateLink(), title: 'Lifecycle', anchorDate: '2026-01-01' });
      assert.strictEqual((await invoke('PUT', `/api/cards/${created.id}/archive`)).statusCode, 405);
    });

    it('archives and unarchives through POST with an expectedVersion', async () => {
      const created = await createCard(client, { ...templateLink(), title: 'Pause cycle', anchorDate: '2026-01-01' });
      const archived = await invoke('POST', `/api/cards/${created.id}/archive`, { expectedVersion: created.version });
      assert.strictEqual(archived.statusCode, 200, archived.body);
      const archivedCard = JSON.parse(archived.body).card;
      assert.strictEqual(archivedCard.status, 'archived');
      const unarchived = await invoke('POST', `/api/cards/${created.id}/unarchive`, { expectedVersion: archivedCard.version });
      assert.strictEqual(unarchived.statusCode, 200, unarchived.body);
      assert.strictEqual(JSON.parse(unarchived.body).card.status, 'active');
    });

    it('refuses a Card deletion without expectedVersion and keeps the Card', async () => {
      const created = await createCard(client, { ...templateLink(), title: 'Retained', anchorDate: '2026-01-01' });
      assert.strictEqual((await invoke('DELETE', `/api/cards/${created.id}`)).statusCode, 400);
      assert.strictEqual((await invoke('GET', `/api/cards/${created.id}`)).statusCode, 200);
    });

    it('does not let a direct stage edit reactivate a completed Card', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: 'Completed stage is lifecycle-owned',
        anchorDate: '2026-01-01',
      });
      await createTask(client, {
        description: 'Finished work',
        date: '2026-01-01',
        status: 'done',
        cardId: created.id,
      });
      const current = JSON.parse((await invoke('GET', `/api/cards/${created.id}`)).body).card;
      assert.strictEqual(current.status, 'archived');
      const res = await invoke('PUT', `/api/cards/${created.id}`, {
        expectedVersion: current.version,
        stage: 'preparation',
      });
      assert.strictEqual(res.statusCode, 400, res.body);
      assert.match(JSON.parse(res.body).error, /stage is system-owned/);
      const unchanged = JSON.parse((await invoke('GET', `/api/cards/${created.id}`)).body).card;
      assert.strictEqual(unchanged.stage, 'done');
      assert.strictEqual(unchanged.version, current.version);
    });
  });

  // ---- GET /api/cards/:id/tasks ----

  describe('GET /api/cards/:id/tasks', () => {
    it('returns tasks for a card', async () => {
      const card = await createCard(client, {
        ...templateLink(),
        title: 'Task List Card',
        anchorDate: '2026-01-01',
      });

      await createTask(client, {
        description: 'Task 1',
        cardId: card.id,
        date: '2026-01-01',
        status: 'todo',
      });
      await createTask(client, {
        description: 'Task 2',
        cardId: card.id,
        date: '2026-01-02',
        status: 'todo',
      });

      const res = await invoke('GET', `/api/cards/${card.id}/tasks`);
      assert.strictEqual(res.statusCode, 200);

      const body = JSON.parse(res.body);
      assert.ok(Array.isArray(body.tasks));
      assert.strictEqual(body.tasks.length, 2);
      for (const task of body.tasks) {
        assert.strictEqual(task.cardId, card.id);
      }
    });

    it('returns empty tasks array for card with no tasks', async () => {
      const card = await createCard(client, {
        ...templateLink(),
        title: 'No Tasks Card',
        anchorDate: '2026-01-01',
      });

      const res = await invoke('GET', `/api/cards/${card.id}/tasks`);
      assert.strictEqual(res.statusCode, 200);

      const body = JSON.parse(res.body);
      assert.ok(Array.isArray(body.tasks));
      assert.strictEqual(body.tasks.length, 0);
    });

    it('returns 404 for tasks of a non-existent card', async () => {
      const res = await invoke('GET', '/api/cards/does-not-exist/tasks');
      assert.strictEqual(res.statusCode, 404);
    });
  });

  // ---- Old /api/projects returns 404 ----

  describe('Old /api/projects returns 404', () => {
    it('GET /api/projects returns 404', async () => {
      const res = await invoke('GET', '/api/projects');
      assert.strictEqual(res.statusCode, 404);
    });
  });

  // ---- Method not allowed ----

  describe('Method not allowed', () => {
    it('returns 405 for PATCH /api/cards', async () => {
      const res = await invoke('PATCH', '/api/cards');
      assert.strictEqual(res.statusCode, 405);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.error, 'Method not allowed');
    });

    it('returns 405 for POST /api/cards/:id', async () => {
      const card = await createCard(client, {
        ...templateLink(),
        title: 'Test',
        anchorDate: '2026-01-01',
      });
      const res = await invoke('POST', `/api/cards/${card.id}`);
      assert.strictEqual(res.statusCode, 405);
    });

    it('returns 405 for PATCH /api/cards/:id', async () => {
      const card = await createCard(client, {
        ...templateLink(),
        title: 'Test',
        anchorDate: '2026-01-01',
      });
      const res = await invoke('PATCH', `/api/cards/${card.id}`);
      assert.strictEqual(res.statusCode, 405);
    });

    it('returns 405 for POST /api/cards/:id/tasks', async () => {
      const card = await createCard(client, {
        ...templateLink(),
        title: 'Test',
        anchorDate: '2026-01-01',
      });
      const res = await invoke('POST', `/api/cards/${card.id}/tasks`);
      assert.strictEqual(res.statusCode, 405);
    });
  });

  // ---- Content-Type header ----

  describe('Content-Type header', () => {
    it('all API responses include Content-Type: application/json', async () => {
      const res200 = await invoke('GET', '/api/cards');
      assert.strictEqual(res200.headers!['Content-Type'], 'application/json');

      const res404 = await invoke('GET', '/api/cards/nonexistent');
      assert.strictEqual(res404.headers!['Content-Type'], 'application/json');

      const res201 = await invoke('POST', '/api/cards', {
        title: 'CT Test',
        anchorDate: '2026-01-01',
      });
      assert.strictEqual(res201.headers!['Content-Type'], 'application/json');

      const res405 = await invoke('PATCH', '/api/cards');
      assert.strictEqual(res405.headers!['Content-Type'], 'application/json');
    });
  });

  // ---- Issue #20: Template instantiation with new fields ----

  describe('Template instantiation with new fields (issue #20)', () => {
    it('card inherits tags, references, and cardLinks from template', async () => {
      const template = await createTemplate(client, {
        name: 'Full Template',
        type: 'event',
        tags: ['newsletter', 'weekly'],
        references: [{ name: 'Style guide', url: 'https://docs.google.com/style' }],
        cardLinkDefinitions: [{ name: 'Luma' }, { name: 'YouTube' }],
        taskDefinitions: [
          { refId: 'prep', description: 'Prepare', offsetDays: -7 },
        ],
      });

      const res = await invoke('POST', '/api/cards', {
        title: 'Inherited Card',
        anchorDate: '2026-06-15',
        templateId: template.id,
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);

      assert.deepStrictEqual(body.card.tags, ['newsletter', 'weekly']);
      assert.deepStrictEqual(body.card.references, [{ name: 'Style guide', url: 'https://docs.google.com/style' }]);
      assert.deepStrictEqual(body.card.cardLinks, [{ name: 'Luma', url: '' }, { name: 'YouTube', url: '' }]);
    });

    it('caller-provided values override template values', async () => {
      const template = await createTemplate(client, {
        name: 'Override Template',
        type: 'event',
        tags: ['newsletter'],
        taskDefinitions: [
          { refId: 'prep', description: 'Prepare', offsetDays: 0 },
        ],
      });

      const res = await invoke('POST', '/api/cards', {
        title: 'Override Card',
        anchorDate: '2026-06-15',
        templateId: template.id,
        tags: ['custom'],
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);

      assert.deepStrictEqual(body.card.tags, ['custom']);
    });

    it('tasks have instructionsUrl set correctly (not in comment)', async () => {
      const template = await createTemplate(client, {
        name: 'Instructions Template',
        type: 'test',
        taskDefinitions: [
          {
            refId: 'inst',
            description: 'Task with instructions',
            offsetDays: 0,
            instructionsUrl: 'https://docs.google.com/instructions',
          },
        ],
      });

      const res = await invoke('POST', '/api/cards', {
        title: 'Instructions Card',
        anchorDate: '2026-06-15',
        templateId: template.id,
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.tasks[0].instructionsUrl, 'https://docs.google.com/instructions');
      assert.strictEqual(body.tasks[0].comment, undefined);
    });

    it('tasks inherit assigneeId with fallback to the workspace default assignee', async () => {
      await createUserWithId(client, 'user-default', { name: 'Default Person', email: 'default@example.test', role: 'operator' });
      const settings = await getWorkspaceSettings(client);
      await setDefaultAssignee(client, { defaultAssigneeId: 'user-default', expectedVersion: settings.version });
      const template = await createTemplate(client, {
        name: 'Assignee Template',
        type: 'test',
        taskDefinitions: [
          { refId: 'specific', description: 'Specific assignee', offsetDays: 0, assigneeId: 'user-valeriia' },
          { refId: 'default', description: 'Default assignee', offsetDays: 1 },
        ],
      });

      const res = await invoke('POST', '/api/cards', {
        title: 'Assignee Card',
        anchorDate: '2026-06-15',
        templateId: template.id,
      });
      await setDefaultAssignee(client, { defaultAssigneeId: null, expectedVersion: settings.version + 1 });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);

      const specific = body.tasks.find((t: any) => t.templateTaskRef === 'specific');
      const defaultTask = body.tasks.find((t: any) => t.templateTaskRef === 'default');

      assert.strictEqual(specific.assigneeId, 'user-valeriia');
      assert.strictEqual(defaultTask.assigneeId, 'user-default');
    });

    it('tasks inherit requiredLinkName from task definition', async () => {
      const template = await createTemplate(client, {
        name: 'RequiredLink Template',
        type: 'test',
        taskDefinitions: [
          { refId: 'with-link', description: 'Needs Luma', offsetDays: 0, requiredLinkName: 'Luma' },
        ],
      });

      const res = await invoke('POST', '/api/cards', {
        title: 'RequiredLink Card',
        anchorDate: '2026-06-15',
        templateId: template.id,
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.tasks[0].requiredLinkName, 'Luma');
    });

    it('tasks inherit tags from template', async () => {
      const template = await createTemplate(client, {
        name: 'Tags Template',
        type: 'test',
        tags: ['podcast', 'content'],
        taskDefinitions: [
          { refId: 'task1', description: 'Task 1', offsetDays: 0 },
          { refId: 'task2', description: 'Task 2', offsetDays: 1 },
        ],
      });

      const res = await invoke('POST', '/api/cards', {
        title: 'Tags Card',
        anchorDate: '2026-06-15',
        templateId: template.id,
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);
      for (const task of body.tasks) {
        assert.deepStrictEqual(task.tags, ['podcast', 'content']);
      }
    });

    it('creates a representative workflow card with task proof and relationship refs', async () => {
      const template = await createTemplate(client, {
        name: 'Representative Workflow Template',
        type: 'workflow',
        tags: ['ops', 'model'],
        phases: [
          { id: 'intake', name: 'Intake', stage: 'preparation' },
          { id: 'delivery', name: 'Delivery', stage: 'announced' },
        ],
        sourceDocIds: ['workflow.definition.example'],
        references: [{ name: 'Workflow guide', url: 'https://example.com/workflow-guide' }],
        cardLinkDefinitions: [{ name: 'External tracker' }],
        taskDefinitions: [
          {
            refId: 'prepare',
            description: 'Prepare workflow packet',
            offsetDays: -3,
            instructionDocId: 'sop.workflow.prepare-packet',
            instructionStepId: '1',
            phase: 'intake',
            requires: ['github', 'google-drive'],
            validation: { expectedEvidence: 'Tracker URL' },
            requiredLinkName: 'Tracker URL',
            proofRequirement: { type: 'url', label: 'Tracker URL' },
            artifactRefs: [{ artifactId: 'artifact-planned', type: 'document' }],
            auditEventRefs: [{ auditEventId: 'audit-planned', action: 'planned' }],
          },
        ],
      });

      const res = await invoke('POST', '/api/cards', {
        title: 'Representative Workflow Card',
        anchorDate: '2026-07-20',
        templateId: template.id,
        artifactRefs: [{ artifactId: 'card-artifact-planned', type: 'package' }],
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);

      assert.ok(body.card.id);
      assert.strictEqual(body.card.templateId, template.id);
      assert.strictEqual(body.card.anchorDate, '2026-07-20');
      assert.strictEqual(body.card.stage, 'preparation');
      assert.strictEqual(body.card.status, 'active');
      assert.deepStrictEqual(body.card.references, [{ name: 'Workflow guide', url: 'https://example.com/workflow-guide' }]);
      assert.deepStrictEqual(body.card.cardLinks, [{ name: 'External tracker', url: '' }]);
      assert.deepStrictEqual(body.card.tags, ['ops', 'model']);
      assert.deepStrictEqual(body.card.artifactRefs, [{ artifactId: 'card-artifact-planned', type: 'package' }]);

      assert.strictEqual(body.tasks.length, 1);
      assert.strictEqual(body.tasks[0].cardId, body.card.id);
      assert.strictEqual(body.tasks[0].templateId, template.id);
      assert.strictEqual(body.tasks[0].templateTaskRef, 'prepare');
      assert.strictEqual(body.tasks[0].date, '2026-07-17');
      assert.strictEqual(body.tasks[0].instructionDocId, 'sop.workflow.prepare-packet');
      assert.strictEqual(body.tasks[0].phase, 'intake');
      assert.deepStrictEqual(body.tasks[0].requires, ['github', 'google-drive']);
      assert.deepStrictEqual(body.tasks[0].proofRequirement, { type: 'url', label: 'Tracker URL' });
      assert.strictEqual(body.tasks[0].requiredLinkName, 'Tracker URL');
      assert.deepStrictEqual(body.tasks[0].artifactRefs, [{ artifactId: 'artifact-planned', type: 'document' }]);
      assert.deepStrictEqual(body.tasks[0].auditEventRefs, [{ auditEventId: 'audit-planned', action: 'planned' }]);
    });

    it('milestone task completion triggers stage transition', async () => {
      const template = await createTemplate(client, {
        name: 'Stage Transition Template',
        type: 'test',
        taskDefinitions: [
          { refId: 'milestone', description: 'Stream', offsetDays: 0, isMilestone: true, stageOnComplete: 'after-event' },
          { refId: 'regular', description: 'Regular task', offsetDays: 1 },
        ],
      });

      const createRes = await invoke('POST', '/api/cards', {
        title: 'Stage Transition Card',
        anchorDate: '2026-06-15',
        templateId: template.id,
      });

      assert.strictEqual(createRes.statusCode, 201);
      const createBody = JSON.parse(createRes.body);
      const cardId = createBody.card.id;

      // Verify card starts at "preparation"
      assert.strictEqual(createBody.card.stage, 'preparation');

      // Find the milestone task
      const milestoneTask = createBody.tasks.find((t: any) => t.templateTaskRef === 'milestone');
      assert.ok(milestoneTask);

      // Mark milestone task as done
      const updateRes = await invoke('PUT', `/api/tasks/${milestoneTask.id}`, {
        status: 'done',
        expectedVersion: milestoneTask.version,
      });
      assert.strictEqual(updateRes.statusCode, 200);

      // Verify card stage changed to "after-event"
      const cardRes = await invoke('GET', `/api/cards/${cardId}`);
      assert.strictEqual(cardRes.statusCode, 200);
      const cardBody = JSON.parse(cardRes.body);
      assert.strictEqual(cardBody.card.stage, 'after-event');
    });

    it('non-milestone task completion does not trigger stage transition', async () => {
      const template = await createTemplate(client, {
        name: 'No Stage Transition Template',
        type: 'test',
        taskDefinitions: [
          { refId: 'milestone', description: 'Stream', offsetDays: 0, isMilestone: true, stageOnComplete: 'after-event' },
          { refId: 'regular', description: 'Regular task', offsetDays: 1 },
        ],
      });

      const createRes = await invoke('POST', '/api/cards', {
        title: 'No Stage Transition Card',
        anchorDate: '2026-06-15',
        templateId: template.id,
      });

      assert.strictEqual(createRes.statusCode, 201);
      const createBody = JSON.parse(createRes.body);
      const cardId = createBody.card.id;

      // Find the regular task (no stageOnComplete)
      const regularTask = createBody.tasks.find((t: any) => t.templateTaskRef === 'regular');
      assert.ok(regularTask);

      // Mark regular task as done
      const updateRes = await invoke('PUT', `/api/tasks/${regularTask.id}`, {
        status: 'done',
        expectedVersion: regularTask.version,
      });
      assert.strictEqual(updateRes.statusCode, 200);

      // Verify card stage is still "preparation"
      const cardRes = await invoke('GET', `/api/cards/${cardId}`);
      assert.strictEqual(cardRes.statusCode, 200);
      const cardBody = JSON.parse(cardRes.body);
      assert.strictEqual(cardBody.card.stage, 'preparation');
    });

    it('task dates are correctly calculated from anchor date and offset days', async () => {
      const template = await createTemplate(client, {
        name: 'Date Calc Template',
        type: 'test',
        taskDefinitions: [
          { refId: 'd-14', description: 'Two weeks before', offsetDays: -14 },
          { refId: 'd-7', description: 'One week before', offsetDays: -7 },
          { refId: 'd0', description: 'Anchor day', offsetDays: 0, isMilestone: true },
          { refId: 'd3', description: 'Three days after', offsetDays: 3 },
          { refId: 'd7', description: 'One week after', offsetDays: 7 },
        ],
      });

      const res = await invoke('POST', '/api/cards', {
        title: 'Date Calc Card',
        anchorDate: '2026-06-15',
        templateId: template.id,
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);

      const dates = body.tasks.map((t: any) => t.date).sort();
      assert.deepStrictEqual(dates, ['2026-06-01', '2026-06-08', '2026-06-15', '2026-06-18', '2026-06-22']);
    });

    it('preserves pre-creation task dates when a Card is anchored today', async () => {
      const today = utcDateString();
      const template = await createTemplate(client, {
        name: 'Current Anchor Date Template',
        type: 'test',
        taskDefinitions: [
          { refId: 'before', description: 'Before workflow creation', offsetDays: -2 },
          { refId: 'anchor', description: 'Anchor day', offsetDays: 0 },
          { refId: 'after', description: 'After anchor', offsetDays: 2 },
        ],
      });

      const res = await invoke('POST', '/api/cards', {
        title: 'Current Anchor Date Card',
        anchorDate: today,
        templateId: template.id,
      });

      assert.strictEqual(res.statusCode, 201);
      const body = JSON.parse(res.body);
      const tasksByRef = new Map(body.tasks.map((task: any) => [task.templateTaskRef, task]));

      assert.strictEqual(body.card.createdAt.slice(0, 10), today);
      assert.strictEqual((tasksByRef.get('before') as any).date, utcDateString(-2));
      assert.ok((tasksByRef.get('before') as any).date < body.card.createdAt.slice(0, 10));
      assert.strictEqual((tasksByRef.get('anchor') as any).date, today);
      assert.strictEqual((tasksByRef.get('after') as any).date, utcDateString(2));
    });
  });

  describe('POST /api/cards/:id/park and /resume', () => {
    it('parks an active card and resumes it to the board', async () => {
      const created = await createCard(client, { ...templateLink(), title: 'Route park', anchorDate: utcDateString() });
      const parked = await invoke('POST', `/api/cards/${created.id}/park`, { expectedVersion: 1 });
      assert.strictEqual(parked.statusCode, 200);
      assert.strictEqual(JSON.parse(parked.body).card.status, 'parked');

      const resumed = await invoke('POST', `/api/cards/${created.id}/resume`, { expectedVersion: 2 });
      assert.strictEqual(resumed.statusCode, 200);
      assert.strictEqual(JSON.parse(resumed.body).card.status, 'active');
    });

    it('rejects parking a parked card and resuming an active card with 422', async () => {
      const created = await createCard(client, { ...templateLink(), title: 'Route double', anchorDate: utcDateString() });
      const resumeActive = await invoke('POST', `/api/cards/${created.id}/resume`, { expectedVersion: 1 });
      assert.strictEqual(resumeActive.statusCode, 422);
      assert.strictEqual(JSON.parse(resumeActive.body).code, 'card-status-transition');

      assert.strictEqual((await invoke('POST', `/api/cards/${created.id}/park`, { expectedVersion: 1 })).statusCode, 200);
      const parkParked = await invoke('POST', `/api/cards/${created.id}/park`, { expectedVersion: 2 });
      assert.strictEqual(parkParked.statusCode, 422);
    });

    it('returns 409 on stale versions and 404 for missing cards', async () => {
      const created = await createCard(client, { ...templateLink(), title: 'Route stale', anchorDate: utcDateString() });
      const stale = await invoke('POST', `/api/cards/${created.id}/park`, { expectedVersion: 99 });
      assert.strictEqual(stale.statusCode, 409);
      const missing = await invoke('POST', '/api/cards/card-missing/park', { expectedVersion: 1 });
      assert.strictEqual(missing.statusCode, 404);
    });

    it('rejects non-POST methods and invalid bodies', async () => {
      const created = await createCard(client, { ...templateLink(), title: 'Route invalid', anchorDate: utcDateString() });
      assert.strictEqual((await invoke('GET', `/api/cards/${created.id}/park`)).statusCode, 405);
      const noVersion = await invoke('POST', `/api/cards/${created.id}/park`, {});
      assert.strictEqual(noVersion.statusCode, 400);
    });
  });

  describe('PUT /api/cards/:id structured fields', () => {
    it('stores people, sponsor, secondarySponsors, and issueNumber', async () => {
      const created = await createCard(client, { ...templateLink(), title: 'People card', anchorDate: utcDateString() });
      const res = await invoke('PUT', `/api/cards/${created.id}`, {
        expectedVersion: 1,
        people: ['Tony Zeljkovic', 'Juan Manuel Perafan'],
        sponsor: 'Astronomer',
        secondarySponsors: ['Snowplow'],
        issueNumber: '298',
      });
      assert.strictEqual(res.statusCode, 200);
      const card = JSON.parse(res.body).card;
      assert.deepStrictEqual(card.people, ['Tony Zeljkovic', 'Juan Manuel Perafan']);
      assert.strictEqual(card.sponsor, 'Astronomer');
      assert.deepStrictEqual(card.secondarySponsors, ['Snowplow']);
      assert.strictEqual(card.issueNumber, '298');
    });

    it('clears sponsor with null and rejects malformed values', async () => {
      const created = await createCard(client, { ...templateLink(), title: 'Sponsor card', anchorDate: utcDateString(), sponsor: 'Acme' });
      const cleared = await invoke('PUT', `/api/cards/${created.id}`, { expectedVersion: 1, sponsor: null });
      assert.strictEqual(cleared.statusCode, 200);
      assert.strictEqual(JSON.parse(cleared.body).card.sponsor, undefined);

      for (const body of [
        { expectedVersion: 2, people: 'Tony' },
        { expectedVersion: 2, people: [''] },
        { expectedVersion: 2, sponsor: '' },
        { expectedVersion: 2, sponsor: 42 },
        { expectedVersion: 2, secondarySponsors: [null] },
        { expectedVersion: 2, issueNumber: {} },
      ]) {
        const res = await invoke('PUT', `/api/cards/${created.id}`, body);
        assert.strictEqual(res.statusCode, 400);
      }
    });
  });

  describe('POST /api/cards structured fields and title derivation', () => {
    it('accepts people, sponsor, and issueNumber at creation', async () => {
      const res = await invoke('POST', '/api/cards', {
        title: 'New event',
        anchorDate: utcDateString(),
        templateId: EMPTY_TEMPLATE_ID,
        people: ['Irina Krotova'],
        sponsor: 'Snowplow',
        issueNumber: '42',
      });
      assert.strictEqual(res.statusCode, 201);
      const card = JSON.parse(res.body).card;
      assert.deepStrictEqual(card.people, ['Irina Krotova']);
      assert.strictEqual(card.sponsor, 'Snowplow');
      assert.strictEqual(card.issueNumber, '42');
    });

    it('auto-extracts structured fields when created with legacy formatted title', async () => {
      const res = await invoke('POST', '/api/cards', {
        title: '[Newsletter] Weekly email #298(12OCT 2026) -Astronomer',
        anchorDate: '2026-10-12',
        templateId: EMPTY_TEMPLATE_ID,
      });
      assert.strictEqual(res.statusCode, 201);
      const card = JSON.parse(res.body).card;
      assert.strictEqual(card.title, 'Weekly email');
      assert.strictEqual(card.issueNumber, '298');
      assert.strictEqual(card.sponsor, 'Astronomer');
      assert.strictEqual(card.templateId, EMPTY_TEMPLATE_ID, 'the title tag never picks the Template');
    });
  });

  describe('GET /api/cards read-time derivation for existing cards', () => {
    it('derives clean title, issue number, sponsor, and date on read for legacy cards', async () => {
      const created = await createCard(client, {
        ...templateLink(),
        title: '[Newsletter] Weekly email #298(12OCT 2026) -Astronomer',
        anchorDate: '2026-08-01',
      });

      const single = await invoke('GET', `/api/cards/${created.id}`);
      assert.strictEqual(single.statusCode, 200);
      const singleCard = JSON.parse(single.body).card;
      assert.strictEqual(singleCard.title, 'Weekly email');
      assert.strictEqual(singleCard.issueNumber, '298');
      assert.strictEqual(singleCard.sponsor, 'Astronomer');

      const list = await invoke('GET', '/api/cards');
      assert.strictEqual(list.statusCode, 200);
      const items = JSON.parse(list.body).cards.items;
      const matched = items.find((item: any) => item.id === created.id);
      assert.ok(matched);
      assert.strictEqual(matched.title, 'Weekly email');
      assert.strictEqual(matched.issueNumber, '298');
      assert.strictEqual(matched.sponsor, 'Astronomer');
      });
    });

  describe('POST /api/cards optional task groups', () => {
    it('rejects group selection without a Template and direct stored-selection writes', async () => {
      const noTemplate = await invoke('POST', '/api/cards', {
        title: 'No Template groups', anchorDate: utcDateString(), optionalGroups: [],
      });
      assert.strictEqual(noTemplate.statusCode, 400);
      assert.strictEqual(JSON.parse(noTemplate.body).code, 'template-required');
      const spoofed = await invoke('POST', '/api/cards', {
        title: 'Spoofed groups', anchorDate: utcDateString(), templateId: EMPTY_TEMPLATE_ID, selectedOptionalGroups: ['secondary'],
      });
      assert.strictEqual(spoofed.statusCode, 400);
      assert.match(JSON.parse(spoofed.body).error, /selectedOptionalGroups is system-owned/);
    });

    it('instantiates only selected groups and rejects unknown groups', async () => {
      const template = await createTemplate(client, {
        name: 'Grouped API template',
        taskDefinitions: [
          { refId: 'core', description: 'Core', offsetDays: 0 },
          { refId: 'extra', description: 'Extra', offsetDays: 1, optionalGroup: 'secondary' },
        ],
      });
      const selected = await invoke('POST', '/api/cards', {
        title: 'Grouped card',
        anchorDate: utcDateString(),
        templateId: template.id,
        optionalGroups: ['secondary'],
      });
      assert.strictEqual(selected.statusCode, 201);
      const selectedBody = JSON.parse(selected.body);
      assert.strictEqual(selectedBody.tasks.length, 2);
      assert.deepStrictEqual(selectedBody.card.selectedOptionalGroups, ['secondary']);

      const deselected = await invoke('POST', '/api/cards', {
        title: 'Ungrouped card',
        anchorDate: utcDateString(),
        templateId: template.id,
        optionalGroups: [],
      });
      assert.strictEqual(deselected.statusCode, 201);
      assert.strictEqual(JSON.parse(deselected.body).tasks.length, 1);

      const defaultSelection = await invoke('POST', '/api/cards', {
        title: 'Default group card',
        anchorDate: utcDateString(),
        templateId: template.id,
      });
      assert.strictEqual(defaultSelection.statusCode, 201);
      const defaultBody = JSON.parse(defaultSelection.body);
      assert.strictEqual(defaultBody.tasks.length, 1);
      assert.deepStrictEqual(defaultBody.card.selectedOptionalGroups, []);

      const unknown = await invoke('POST', '/api/cards', {
        title: 'Unknown group card',
        anchorDate: utcDateString(),
        templateId: template.id,
        optionalGroups: ['nope'],
      });
      assert.strictEqual(unknown.statusCode, 400);
      assert.strictEqual(JSON.parse(unknown.body).code, 'unknown-optional-group');

      const emptyGroup = await invoke('POST', '/api/cards', {
        title: 'Empty group card',
        anchorDate: utcDateString(),
        templateId: template.id,
        optionalGroups: [''],
      });
      assert.strictEqual(emptyGroup.statusCode, 400);
      assert.strictEqual(JSON.parse(emptyGroup.body).code, 'unknown-optional-group');

      const malformed = await invoke('POST', '/api/cards', {
        title: 'Malformed group card',
        anchorDate: utcDateString(),
        templateId: template.id,
        optionalGroups: 'secondary',
      });
      assert.strictEqual(malformed.statusCode, 400);
    });
  });
});
