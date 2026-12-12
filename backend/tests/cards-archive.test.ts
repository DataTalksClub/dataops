import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import {
  archiveCard,
  CardStatusTransitionError,
  createCard,
  getCard,
  parkCard,
  unarchiveCard,
} from '../src/db/cards';
import { createTask } from '../src/db/tasks';
import { putEmptyTemplate, templateLink } from './helpers/cardTemplate';

describe('Cards manual archive', () => {
  let client: Awaited<ReturnType<typeof getClient>>;

  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await putEmptyTemplate(client);
  });

  after(stopLocal);

  it('archives an active Card with open work keeping the Tasks restorable', async () => {
    const created = await createCard(client, {
      ...templateLink(),
      title: 'Pause me',
      anchorDate: '2026-09-10',
      stage: 'announced',
    });
    const task = await createTask(client, {
      description: 'Agree on a date',
      date: '2026-09-12',
      cardId: created.id,
    });
    assert.equal(task.status, 'todo');

    const archived = await archiveCard(client, created.id, created.version + 1, 'tester');
    assert.deepEqual(
      { status: archived.status, stage: archived.stage, manual: archived.manuallyArchived },
      { status: 'archived', stage: 'done', manual: true },
    );
    assert.equal(archived.openTaskCount, 1);
    assert.equal(archived.taskCount, 1);
    assert.equal(archived.activeStageBeforeCompletion, 'announced');

    const stored = await getCard(client, created.id);
    assert.equal(stored?.status, 'archived');
    assert.equal(stored?.manuallyArchived, true);
  });

  it('unarchives back to the previous stage with Tasks untouched', async () => {
    const created = await createCard(client, {
      ...templateLink(),
      title: 'Unpause me',
      anchorDate: '2026-09-10',
      stage: 'announced',
    });
    const task = await createTask(client, {
      description: 'Agree on a date',
      date: '2026-09-12',
      cardId: created.id,
      status: 'waiting',
      waitingFor: 'guest',
      followUpAt: '2026-09-13',
    });
    const archived = await archiveCard(client, created.id, created.version + 1, 'tester');
    const restored = await unarchiveCard(client, created.id, archived.version);
    assert.deepEqual(
      { status: restored.status, stage: restored.stage },
      { status: 'active', stage: 'announced' },
    );
    assert.equal(restored.manuallyArchived, undefined);
    assert.equal(restored.openTaskCount, 1);
  });

  it('routes a parked Card through archive and back', async () => {
    const created = await createCard(client, {
      ...templateLink(),
      title: 'Park then pause',
      anchorDate: '2026-09-10',
    });
    await createTask(client, { description: 'Do it', date: '2026-09-12', cardId: created.id });
    const parked = await parkCard(client, created.id, created.version + 1);
    const archived = await archiveCard(client, created.id, parked.version, 'tester');
    assert.equal(archived.status, 'archived');
    assert.equal(archived.manuallyArchived, true);
    const restored = await unarchiveCard(client, created.id, archived.version);
    assert.equal(restored.status, 'active');
  });

  it('keeps a manually archived Card archived across Task writes', async () => {
    const created = await createCard(client, {
      ...templateLink(),
      title: 'Stay paused',
      anchorDate: '2026-09-10',
    });
    const first = await createTask(client, {
      description: 'First',
      date: '2026-09-12',
      cardId: created.id,
    });
    await createTask(client, { description: 'Second', date: '2026-09-13', cardId: created.id });
    const archived = await archiveCard(client, created.id, created.version + 2, 'tester');
    assert.equal(archived.openTaskCount, 2);

    // Completing one Task must not reactivate the paused Card.
    const { updateTask } = await import('../src/db/tasks');
    await updateTask(client, first.id, {
      currentTask: first,
      expectedVersion: first.version,
      patch: { status: 'done' },
      historyEvents: [],
    });
    const still = await getCard(client, created.id);
    assert.equal(still?.status, 'archived');
    assert.equal(still?.manuallyArchived, true);
    assert.equal(still?.openTaskCount, 1);
  });

  it('rejects archiving a done archive and unarchiving a live Card', async () => {
    const created = await createCard(client, {
      ...templateLink(),
      title: 'Live',
      anchorDate: '2026-09-10',
    });
    await assert.rejects(unarchiveCard(client, created.id, created.version), CardStatusTransitionError);
    const archived = await archiveCard(client, created.id, created.version, 'tester');
    await assert.rejects(archiveCard(client, created.id, archived.version), CardStatusTransitionError);
  });
});

describe('Cards archive routes hide open Tasks from queues', () => {
  let port: number;
  let handler: typeof import('../src/handler').handler;

  before(async () => {
    port = await startLocal();
    const localClient = await getClient(port);
    await createTables(localClient);
    await putEmptyTemplate(localClient);
    process.env.IS_LOCAL = 'true';
    const mod = await import('../src/handler');
    handler = mod.handler;
    await handler({ httpMethod: 'GET', path: '/api/health' }, {});
  });

  after(async () => {
    await stopLocal();
    delete process.env.IS_LOCAL;
  });

  async function createCardWithTask(title: string): Promise<{ cardId: string; taskId: string }> {
    const cardRes = await handler({
      httpMethod: 'POST',
      path: '/api/cards',
      body: JSON.stringify({ title, anchorDate: '2026-01-01', templateId: 'synthetic-empty-template' }),
    }, {});
    assert.strictEqual(cardRes.statusCode, 201);
    const cardId = JSON.parse(cardRes.body).card.id as string;
    const taskRes = await handler({
      httpMethod: 'POST',
      path: '/api/tasks',
      body: JSON.stringify({ description: `${title} work`, date: '2026-01-02', cardId }),
    }, {});
    assert.strictEqual(taskRes.statusCode, 201);
    const taskId = JSON.parse(taskRes.body).id as string;
    return { cardId, taskId };
  }

  async function cardVersion(cardId: string): Promise<number> {
    const res = await handler({ httpMethod: 'GET', path: `/api/cards/${cardId}` }, {});
    assert.strictEqual(res.statusCode, 200);
    return JSON.parse(res.body).card.version as number;
  }

  it('POST archive hides the Card Tasks from open queues; unarchive brings them back', async () => {
    const { cardId, taskId } = await createCardWithTask('Pause queue');
    const version = await cardVersion(cardId);

    const archived = await handler({
      httpMethod: 'POST',
      path: `/api/cards/${cardId}/archive`,
      body: JSON.stringify({ expectedVersion: version }),
    }, {});
    assert.strictEqual(archived.statusCode, 200);
    assert.strictEqual(JSON.parse(archived.body).card.status, 'archived');

    // The archived Card carries status archived, which `dataops cards list`
    // hides by default (only `--status archived` or `--all` show it).
    const list = await handler({ httpMethod: 'GET', path: '/api/cards', queryStringParameters: {} }, {});
    assert.strictEqual(list.statusCode, 200);
    const listed = (JSON.parse(list.body).cards.items as Array<{ id: string; status: string }>).find((card) => card.id === cardId);
    assert.ok(listed);
    assert.strictEqual(listed.status, 'archived');

    // Open queues hide the paused Tasks; the explicit Card read still shows them restorable.
    for (const query of [{ status: 'todo' }, { status: 'waiting' }, { startDate: '2020-01-01', endDate: '2030-01-01', status: 'todo' }]) {
      const tasks = await handler({ httpMethod: 'GET', path: '/api/tasks', queryStringParameters: query as Record<string, string> }, {});
      assert.strictEqual(tasks.statusCode, 200);
      const ids = (JSON.parse(tasks.body).tasks as Array<{ id: string }>).map((task) => task.id);
      assert.ok(!ids.includes(taskId), `archived Task leaks via ${JSON.stringify(query)}`);
    }
    const byCard = await handler({
      httpMethod: 'GET',
      path: '/api/tasks',
      queryStringParameters: { cardId },
    }, {});
    assert.strictEqual(byCard.statusCode, 200);
    const byCardTasks = JSON.parse(byCard.body).tasks as Array<{ id: string; status: string }>;
    assert.deepEqual(byCardTasks.map((task) => task.id), [taskId]);
    assert.strictEqual(byCardTasks[0].status, 'todo');

    const ready = await handler({ httpMethod: 'GET', path: '/api/tasks/ready', queryStringParameters: {} }, {});
    assert.strictEqual(ready.statusCode, 200);
    const readyIds = (JSON.parse(ready.body).tasks as Array<{ id: string }>).map((task) => task.id);
    assert.ok(!readyIds.includes(taskId));

    // Resume also restores a paused Card; the Task returns to the queues unchanged.
    const resumed = await handler({
      httpMethod: 'POST',
      path: `/api/cards/${cardId}/resume`,
      body: JSON.stringify({ expectedVersion: version + 1 }),
    }, {});
    assert.strictEqual(resumed.statusCode, 200);
    assert.strictEqual(JSON.parse(resumed.body).card.status, 'active');

    const back = await handler({
      httpMethod: 'GET',
      path: '/api/tasks',
      queryStringParameters: { status: 'todo' },
    }, {});
    assert.strictEqual(back.statusCode, 200);
    const backIds = (JSON.parse(back.body).tasks as Array<{ id: string }>).map((task) => task.id);
    assert.ok(backIds.includes(taskId));
  });

  it('POST unarchive restores the Card and rejects a done archive', async () => {
    const { cardId } = await createCardWithTask('Pause unarchive');
    const version = await cardVersion(cardId);
    const archived = await handler({
      httpMethod: 'POST',
      path: `/api/cards/${cardId}/archive`,
      body: JSON.stringify({ expectedVersion: version }),
    }, {});
    assert.strictEqual(archived.statusCode, 200);

    const unarchived = await handler({
      httpMethod: 'POST',
      path: `/api/cards/${cardId}/unarchive`,
      body: JSON.stringify({ expectedVersion: version + 1 }),
    }, {});
    assert.strictEqual(unarchived.statusCode, 200);
    const restored = JSON.parse(unarchived.body).card;
    assert.strictEqual(restored.status, 'active');
    assert.strictEqual(restored.manuallyArchived, undefined);

    const again = await handler({
      httpMethod: 'POST',
      path: `/api/cards/${cardId}/unarchive`,
      body: JSON.stringify({ expectedVersion: restored.version }),
    }, {});
    assert.strictEqual(again.statusCode, 422);
  });
});
