/**
 * A parked duplicate Card once got its whole Template Task set re-materialised
 * (54 open todo Tasks plus the guest-intake Task, one shared createdAt): every
 * recovery and Template-update path recreates those Tasks as a set and none of
 * them checked the Card status. These tests pin the invariant: parked and
 * archived Cards never gain new open Template or guest-intake Tasks from any
 * path, while manual Tasks stay allowed and already-skipped Tasks stay skipped.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { handler } from '../src/handler';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { archiveCard, createCard, getCardConsistent, parkCard } from '../src/db/cards';
import { ShelvedCardTaskError } from '../src/db/taskCardLifecycle';
import { createTask, listTasksByCard, updateTask } from '../src/db/tasks';
import { applyCardTemplateUpdate, CardTemplateUpdateConflictError } from '../src/db/cardTemplateUpdates';
import { buildCardTemplateUpdatePlan } from '../src/templates/cardTemplateUpdates';
import { createTemplate, instantiateTemplate, updateTemplate } from '../src/db/templates';
import { templateLink } from './helpers/cardTemplate';
import type { Card, LambdaResponse, Task, Template } from '../src/types';

const ANCHOR = '2026-04-15';

async function putTemplate(client: DynamoDBDocumentClient): Promise<Template> {
  return createTemplate(client, {
    name: 'Synthetic Shelved',
    type: `synthetic-shelved-${crypto.randomUUID()}`,
    sourceRevision: 'source-revision-1',
    taskDefinitions: [
      { refId: 'alpha', description: 'Alpha synthetic', offsetDays: -1 },
      { refId: 'beta', description: 'Beta synthetic', offsetDays: 0 },
    ],
  });
}

async function putCard(client: DynamoDBDocumentClient, template: Template, title: string): Promise<Card> {
  return createCard(client, {
    ...templateLink(template),
    title,
    anchorDate: ANCHOR,
    stage: 'preparation',
  });
}

async function freshCard(client: DynamoDBDocumentClient, id: string): Promise<Card> {
  const card = await getCardConsistent(client, id);
  assert.ok(card);
  return card;
}

describe('Shelved Cards never re-materialise Template Tasks', () => {
  let client: DynamoDBDocumentClient;

  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
  });

  after(stopLocal);

  it('instantiateTemplate recovers missing Tasks on an active Card', async () => {
    const template = await putTemplate(client);
    const card = await putCard(client, template, 'Active recovery');
    const recovered = await instantiateTemplate(client, template.id, card.id, ANCHOR);
    assert.equal(recovered.length, 2);
    assert.deepEqual(recovered.map((task) => task.status), ['todo', 'todo']);
  });

  it('instantiateTemplate refuses a parked Card and writes nothing', async () => {
    const template = await putTemplate(client);
    const card = await putCard(client, template, 'Parked duplicate');
    await instantiateTemplate(client, template.id, card.id, ANCHOR);
    const parked = await parkCard(client, card.id, (await freshCard(client, card.id)).version);
    assert.equal(parked.status, 'parked');

    await assert.rejects(
      instantiateTemplate(client, template.id, card.id, ANCHOR),
      ShelvedCardTaskError,
    );
    assert.equal((await listTasksByCard(client, card.id)).length, 2);
  });

  it('instantiateTemplate refuses a manually archived Card and writes nothing', async () => {
    const template = await putTemplate(client);
    const card = await putCard(client, template, 'Paused card');
    await instantiateTemplate(client, template.id, card.id, ANCHOR);
    const stored = await freshCard(client, card.id);
    const archived = await archiveCard(client, card.id, stored.version, 'tester');
    assert.equal(archived.manuallyArchived, true);

    await assert.rejects(
      instantiateTemplate(client, template.id, card.id, ANCHOR),
      ShelvedCardTaskError,
    );
    assert.equal((await listTasksByCard(client, card.id)).length, 2);
  });

  it('open Template and guest-intake Tasks cannot be created on a parked Card', async () => {
    const template = await putTemplate(client);
    const card = await putCard(client, template, 'Parked create guard');
    const parked = await parkCard(client, card.id, (await freshCard(client, card.id)).version);
    assert.equal(parked.status, 'parked');

    for (const source of ['template', 'guest-event-intake']) {
      await assert.rejects(
        createTask(client, {
          description: `Shelved ${source}`,
          date: ANCHOR,
          cardId: card.id,
          source,
          templateId: template.id,
        }),
        ShelvedCardTaskError,
        `source ${source} must be refused on a parked Card`,
      );
    }
    assert.equal((await listTasksByCard(client, card.id)).length, 0);

    // Manual Tasks stay allowed so a parked Card keeps working as a note holder.
    const manual = await createTask(client, {
      description: 'Parked note',
      date: ANCHOR,
      cardId: card.id,
    });
    assert.equal(manual.status, 'todo');
  });

  it('open Template Tasks cannot be created on a done-archived Card', async () => {
    const template = await putTemplate(client);
    const card = await putCard(client, template, 'Finished card');
    const only = await createTask(client, {
      description: 'Last work',
      date: ANCHOR,
      cardId: card.id,
    });
    const done = await updateTask(client, only.id, {
      currentTask: only,
      expectedVersion: only.version,
      patch: { status: 'done' },
      historyEvents: [],
    });
    assert.equal(done.status, 'done');
    const archived = await freshCard(client, card.id);
    assert.equal(archived.status, 'archived');
    assert.equal(archived.manuallyArchived, undefined);

    await assert.rejects(
      createTask(client, {
        description: 'Resurrected template work',
        date: ANCHOR,
        cardId: card.id,
        source: 'template',
        templateId: template.id,
      }),
      ShelvedCardTaskError,
    );
    const still = await freshCard(client, card.id);
    assert.equal(still.status, 'archived');
    assert.equal((await listTasksByCard(client, card.id)).length, 1);
  });

  it('applyCardTemplateUpdate refuses a shelved Card and keeps skipped Tasks skipped', async () => {
    const initial = await putTemplate(client);
    const card = await putCard(client, initial, 'Parked update guard');
    await instantiateTemplate(client, initial.id, card.id, ANCHOR);
    const template = (await updateTemplate(client, initial.id, {
      sourceRevision: 'source-revision-2',
      taskDefinitions: [
        { refId: 'alpha', description: 'Alpha synthetic', offsetDays: -1 },
        { refId: 'beta', description: 'Beta synthetic', offsetDays: 0 },
        { refId: 'gamma', description: 'Gamma synthetic', offsetDays: 1 },
      ],
    }))!;
    assert.equal(template.version, 2);

    // Mirror the incident: the operator skips the shelved duplicate's Tasks,
    // then something retries the Template update. Skipping the last open Task
    // finishes parked work, so the Card completes into the done Archive; the
    // update must stay refused there too.
    await parkCard(client, card.id, (await freshCard(client, card.id)).version);
    for (const task of await listTasksByCard(client, card.id)) {
      await updateTask(client, task.id, {
        currentTask: task,
        expectedVersion: task.version,
        patch: { status: 'skipped', skipReason: 'duplicate parked card' },
        historyEvents: [],
      });
    }

    const shelved = await freshCard(client, card.id);
    assert.equal(shelved.status, 'archived');
    const existing = await listTasksByCard(client, card.id);
    const plan = buildCardTemplateUpdatePlan(shelved, existing, template);
    assert.ok(plan.taskUpdates.some((update) => update.action === 'add'), 'fixture must have a pending add');
    await assert.rejects(
      applyCardTemplateUpdate(client, shelved, existing, template, plan.preview.previewToken, 'tester'),
      CardTemplateUpdateConflictError,
    );
    assert.deepEqual(
      (await listTasksByCard(client, card.id)).map((task: Task) => task.status),
      ['skipped', 'skipped'],
      'no Template Task is added or restored',
    );
    assert.equal((await freshCard(client, card.id)).version, shelved.version);
  });
});

describe('API — shelved Cards refuse Template work with 409', () => {
  before(async () => {
    const port = await startLocal();
    const localClient = await getClient(port);
    await createTables(localClient);
  });

  after(stopLocal);

  function invoke(method: string, path: string, body?: unknown): Promise<LambdaResponse> {
    return handler({
      httpMethod: method,
      path,
      headers: { 'x-user-id': 'operator-shelved-test' },
      body: body === undefined ? null : JSON.stringify(body),
    }, {});
  }

  it('template-update apply and template-source task creation fail closed on a parked Card', async () => {
    const client = await getClient();
    const template = await createTemplate(client, {
      name: 'Synthetic Shelved API',
      type: `synthetic-shelved-api-${crypto.randomUUID()}`,
      sourceRevision: 'source-revision-1',
      taskDefinitions: [
        { refId: 'alpha', description: 'Alpha synthetic', offsetDays: -1 },
        { refId: 'beta', description: 'Beta synthetic', offsetDays: 0 },
      ],
    });
    const created = JSON.parse((await invoke('POST', '/api/cards', {
      title: 'Shelved API card',
      anchorDate: ANCHOR,
      templateId: template.id,
    })).body);
    const cardId = created.card.id as string;
    assert.equal(created.tasks.length, 2);

    await updateTemplate(client, template.id, {
      sourceRevision: 'source-revision-2',
      taskDefinitions: [
        { refId: 'alpha', description: 'Alpha synthetic', offsetDays: -1 },
        { refId: 'beta', description: 'Beta synthetic', offsetDays: 0 },
        { refId: 'gamma', description: 'Gamma synthetic', offsetDays: 1 },
      ],
    });

    const version = JSON.parse((await invoke('GET', `/api/cards/${cardId}`)).body).card.version as number;
    const parked = await invoke('POST', `/api/cards/${cardId}/park`, { expectedVersion: version });
    assert.equal(parked.statusCode, 200, parked.body);

    const preview = JSON.parse(
      (await invoke('GET', `/api/cards/${cardId}/template-update`)).body,
    ).preview;
    assert.ok(preview.previewToken);
    const apply = await invoke('POST', `/api/cards/${cardId}/template-update`, {
      previewToken: preview.previewToken,
    });
    assert.equal(apply.statusCode, 409, apply.body);
    assert.equal(JSON.parse(apply.body).code, 'template-update-conflict');

    const forbidden = await invoke('POST', '/api/tasks', {
      description: 'Shelved template work',
      date: ANCHOR,
      cardId,
      source: 'template',
      templateId: template.id,
    });
    assert.equal(forbidden.statusCode, 409, forbidden.body);
    assert.equal(JSON.parse(forbidden.body).code, 'card_shelved');

    const byCard = JSON.parse(
      (await handler({
        httpMethod: 'GET',
        path: '/api/tasks',
        headers: { 'x-user-id': 'operator-shelved-test' },
        queryStringParameters: { cardId },
      }, {})).body,
    ).tasks as Task[];
    assert.equal(byCard.length, 2);
    assert.ok(byCard.every((task) => task.status === 'todo'));
  });
});
