import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { GetCommand } from '@aws-sdk/lib-dynamodb';

import { getClient } from '../src/db/client';
import { TABLE_TASKS } from '../src/db/tableNames';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createCard } from '../src/db/cards';
import { createOrganizationAtomic } from '../src/db/sponsorCrm';
import { writePortableExport } from '../src/export/portable';
import { validatePortableExport } from '../src/export/portableValidate';
import { handler } from '../src/handler';
import { addDays, berlinToday } from '../src/promotion/model';
import { UNDATED_TASK_DATE } from '../src/taskDates';
import { putEmptyTemplate, templateLink } from './helpers/cardTemplate';

const today = berlinToday();
const yesterday = addDays(today, -1);
const plan = { type: 'plan', id: 'synthetic-undated-plan' };

const invoke = async (method: string, path: string, body?: unknown) => {
  const url = new URL(path, 'http://undated-plan-tasks.test');
  const response = await handler({
    httpMethod: method,
    path: url.pathname,
    queryStringParameters: Object.fromEntries(url.searchParams),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, {});
  return { status: response.statusCode, body: response.body ? JSON.parse(response.body) : null };
};

describe('Undated plan Tasks (date: null)', () => {
  let client: Awaited<ReturnType<typeof getClient>>;
  let cardId = '';
  let companyId = '';
  let undatedId = '';
  let undatedVersion = 1;

  const createTask = (body: Record<string, unknown>) => invoke('POST', '/api/tasks', body);
  const planStep = (description: string, extra: Record<string, unknown> = {}) => createTask({
    description, date: today, subject: plan, ...extra,
  });
  const put = (id: string, body: Record<string, unknown>) => invoke('PUT', `/api/tasks/${id}`, body);
  /** Patch the undated step at its current version and follow that version. */
  const patchUndated = async (body: Record<string, unknown>) => {
    const result = await put(undatedId, { ...body, expectedVersion: undatedVersion });
    if (result.status === 200) undatedVersion = result.body.version;
    return result;
  };

  /** What the CLI's default list and the web queue read: today, overdue, waiting. */
  async function queueLaneIds(): Promise<string[]> {
    const lanes = await Promise.all([
      invoke('GET', `/api/tasks?date=${today}`),
      invoke('GET', `/api/tasks?status=todo&startDate=1970-01-01&endDate=${yesterday}`),
      invoke('GET', '/api/tasks?status=waiting'),
    ]);
    return lanes.flatMap((lane) => lane.body.tasks.map((task: { id: string }) => task.id));
  }

  async function readyIds(): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await invoke('GET', '/api/tasks/ready' + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''));
      assert.strictEqual(page.status, 200, JSON.stringify(page.body));
      ids.push(...page.body.tasks.map((task: { id: string }) => task.id));
      cursor = page.body.nextCursor;
    } while (cursor);
    return ids;
  }

  const planWork = async () => (await invoke('GET', `/api/plans/${plan.id}/work`)).body.tasks as Array<{ id: string; date: string }>;
  const planList = async () => (await invoke('GET', `/api/tasks?subjectType=plan&subjectId=${plan.id}`)).body.tasks as Array<{ id: string; date: string }>;

  before(async () => {
    client = await getClient(await startLocal());
    await createTables(client);
    await putEmptyTemplate(client);
    process.env.IS_LOCAL = 'true';
    cardId = (await createCard(client, { ...templateLink(), title: 'Synthetic Card', anchorDate: today })).id;
    companyId = (await createOrganizationAtomic(client, { displayName: 'Synthetic Sponsor Co' }, 'test')).item.id;
    const made = await invoke('POST', '/api/plans', { id: plan.id, title: 'Synthetic plan', ownerId: 'synthetic-owner' });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
  });

  after(async () => {
    await stopLocal();
    delete process.env.IS_LOCAL;
  });

  it('creates an undated plan step that stays indexed and visible on its plan', async () => {
    const created = await planStep('Unscheduled plan work', { date: null });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    assert.strictEqual(created.body.date, UNDATED_TASK_DATE);
    assert.strictEqual(created.body.status, 'todo');
    assert.strictEqual(created.body.cardId, undefined);
    undatedId = created.body.id;

    // The date stays a real index key: GSI-Status still lists the row ...
    const open = await invoke('GET', '/api/tasks?status=todo');
    assert.ok(open.body.tasks.some((task: { id: string }) => task.id === undatedId));
    // ... and the open-queue index files it after every real day, outside each ready slice.
    const item = (await client.send(new GetCommand({
      TableName: TABLE_TASKS, Key: { PK: `TASK#${undatedId}`, SK: `TASK#${undatedId}` }, ConsistentRead: true,
    }))).Item as Record<string, unknown>;
    assert.strictEqual(item.date, UNDATED_TASK_DATE);
    assert.strictEqual(item.openQueueSK, `_|T|9999-99-99|${undatedId}`);

    // Visible on its plan, after its dated steps.
    await planStep('Due today');
    const work = await planWork();
    assert.deepEqual(work.map((task) => [task.description, task.date]), [
      ['Due today', today],
      ['Unscheduled plan work', UNDATED_TASK_DATE],
    ]);
    const listed = await planList();
    assert.deepEqual(listed.map((task) => task.id), work.map((task) => task.id));
  });

  it('keeps the undated step out of today, overdue, waiting and ready', async () => {
    assert.ok(!(await queueLaneIds()).includes(undatedId));
    assert.ok(!(await readyIds()).includes(undatedId));
    // The lanes do read: the step due today is in today's lane and in ready.
    const dueToday = (await planWork()).find((task) => task.date === today)!;
    assert.ok((await queueLaneIds()).includes(dueToday.id));
    assert.ok((await readyIds()).includes(dueToday.id));
  });

  it('schedules the step into the queue of its day, and clears the date again', async () => {
    const scheduled = await patchUndated({ date: today });
    assert.strictEqual(scheduled.status, 200, JSON.stringify(scheduled.body));
    assert.strictEqual(scheduled.body.date, today);
    assert.ok((await queueLaneIds()).includes(undatedId));
    assert.ok((await readyIds()).includes(undatedId));
    assert.ok((await planWork()).some((task) => task.id === undatedId && task.date === today));

    const cleared = await patchUndated({ date: null });
    assert.strictEqual(cleared.status, 200, JSON.stringify(cleared.body));
    assert.strictEqual(cleared.body.date, UNDATED_TASK_DATE);
    assert.ok(!(await queueLaneIds()).includes(undatedId));
    assert.ok(!(await readyIds()).includes(undatedId));
    assert.ok((await planWork()).some((task) => task.id === undatedId && task.date === UNDATED_TASK_DATE));

    const overdue = await patchUndated({ date: yesterday });
    assert.strictEqual(overdue.status, 200);
    assert.ok((await queueLaneIds()).includes(undatedId));
    assert.ok((await readyIds()).includes(undatedId));

    const later = await patchUndated({ date: addDays(today, 3) });
    assert.strictEqual(later.status, 200);
    assert.ok(!(await queueLaneIds()).includes(undatedId));
    assert.ok(!(await readyIds()).includes(undatedId));
    assert.ok((await invoke('GET', `/api/tasks?date=${addDays(today, 3)}`)).body.tasks.some((task: { id: string }) => task.id === undatedId));
    assert.ok((await invoke('GET', '/api/tasks?status=todo')).body.tasks.some((task: { id: string }) => task.id === undatedId));
  });

  it('clears the date of a dated standalone plan Task', async () => {
    const dated = await planStep('Dated until cleared', { date: addDays(today, 5) });
    const cleared = await put(dated.body.id, { date: null, expectedVersion: dated.body.version });
    assert.strictEqual(cleared.status, 200, JSON.stringify(cleared.body));
    assert.strictEqual(cleared.body.date, UNDATED_TASK_DATE);
    assert.ok((await planWork()).some((task) => task.id === dated.body.id && task.date === UNDATED_TASK_DATE));
  });

  it('still needs a version and still refuses a stale one', async () => {
    assert.strictEqual((await invoke('PUT', `/api/tasks/${undatedId}`, { date: null })).status, 400);
    assert.strictEqual((await put(undatedId, { date: null, expectedVersion: 1 })).status, 409);
  });

  it('refuses an undated date for every Task that is not a standalone plan Task', async () => {
    const refusal = /Only a Task about a plan can be undated/;

    const bare = await createTask({ description: 'No subject', date: null });
    assert.strictEqual(bare.status, 400);
    assert.match(bare.body.error, refusal);

    const company = await createTask({ description: 'Company step', date: null, subject: { type: 'sponsor-company', id: companyId } });
    assert.strictEqual(company.status, 400);
    assert.match(company.body.error, refusal);

    const onCard = await createTask({ description: 'Card step', date: null, cardId });
    assert.strictEqual(onCard.status, 400);
    assert.match(onCard.body.error, refusal);

    const cardTask = await createTask({ description: 'Dated Card step', date: today, cardId });
    assert.strictEqual(cardTask.status, 201, JSON.stringify(cardTask.body));
    const clearedCardTask = await put(cardTask.body.id, { date: null, expectedVersion: 1 });
    assert.strictEqual(clearedCardTask.status, 400);
    assert.match(clearedCardTask.body.error, refusal);

    const bareTask = await createTask({ description: 'Dated bare step', date: today });
    const clearedBare = await put(bareTask.body.id, { date: null, expectedVersion: 1 });
    assert.strictEqual(clearedBare.status, 400);
    assert.match(clearedBare.body.error, refusal);
  });

  it('keeps an undated step on its plan until a date comes with the move', async () => {
    const refusal = /schedule it with a date before giving it a Card or another subject/;

    const clearedAgain = await patchUndated({ date: null });
    assert.strictEqual(clearedAgain.status, 200, JSON.stringify(clearedAgain.body));

    const ontoCard = await patchUndated({ cardId, subject: null });
    assert.strictEqual(ontoCard.status, 400);
    assert.match(ontoCard.body.error, refusal);

    const toCompany = await patchUndated({ subject: { type: 'sponsor-company', id: companyId } });
    assert.strictEqual(toCompany.status, 400);
    assert.match(toCompany.body.error, refusal);

    const dropped = await patchUndated({ subject: null });
    assert.strictEqual(dropped.status, 400);
    assert.match(dropped.body.error, refusal);

    const otherPlanId = 'synthetic-other-plan';
    const other = await invoke('POST', '/api/plans', { id: otherPlanId, title: 'Other plan', ownerId: 'synthetic-owner' });
    assert.strictEqual(other.status, 201, JSON.stringify(other.body));
    const replanned = await patchUndated({ subject: { type: 'plan', id: otherPlanId } });
    assert.strictEqual(replanned.status, 200, JSON.stringify(replanned.body));
    assert.strictEqual(replanned.body.date, UNDATED_TASK_DATE);

    const moved = await patchUndated({ cardId, subject: null, date: today });
    assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));
    assert.strictEqual(moved.body.date, today);
    assert.strictEqual(moved.body.cardId, cardId);
  });

  it('keeps the default for general Task creation', async () => {
    const missing = await createTask({ description: 'No date at all' });
    assert.strictEqual(missing.status, 400);
    assert.strictEqual(missing.body.error, 'Missing required field: date');

    const empty = await createTask({ description: 'Empty date', date: '' });
    assert.strictEqual(empty.status, 400);
    assert.strictEqual(empty.body.error, 'Missing required field: date');

    const word = await createTask({ description: 'Not a date', date: 'someday' });
    assert.strictEqual(word.status, 400);
    assert.match(word.body.error, /must be a date like/);

    const relative = await createTask({ description: 'Tomorrow', date: 'tomorrow', subject: plan });
    assert.strictEqual(relative.status, 201);
    assert.strictEqual(relative.body.date, addDays(today, 1));
  });

  it('exports the undated date, and only for a standalone plan Task', async () => {
    const exported = await planStep('Unscheduled in the export', { date: null });
    assert.strictEqual(exported.status, 201, JSON.stringify(exported.body));
    const exportDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dataops-undated-plan-export-'));
    try {
      await writePortableExport(client, exportDir, {
        generatedAt: `${today}T09:00:00.000Z`,
        sourceEnvironment: 'test',
        sourceStack: 'test-stack',
        sourceRegion: 'eu-west-1',
        appGitSha: 'test-sha',
      });
      const tasksPath = path.join(exportDir, 'tasks.jsonl');
      const lines = (await fs.readFile(tasksPath, 'utf8')).trimEnd().split('\n');
      const undated = lines.map((line) => JSON.parse(line)).find((task) => task.task_id === exported.body.id);
      assert.ok(undated, 'the export carries the undated step');
      assert.strictEqual(undated.date, UNDATED_TASK_DATE);
      assert.strictEqual(undated.card_id, undefined);
      assert.strictEqual(undated.subject.type, 'plan');

      const valid = await validatePortableExport(exportDir);
      assert.deepStrictEqual(valid.errors, []);
      assert.strictEqual(valid.valid, true);

      // The same marker on a Card Task is not a valid export.
      const brokenDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dataops-undated-plan-export-broken-'));
      try {
        await fs.cp(exportDir, brokenDir, { recursive: true });
        const brokenPath = path.join(brokenDir, 'tasks.jsonl');
        const broken = lines.map((line) => JSON.parse(line));
        const cardTask = broken.find((task) => typeof task.card_id === 'string');
        cardTask.date = UNDATED_TASK_DATE;
        const content = `${broken.map((record) => JSON.stringify(record)).join('\n')}\n`;
        await fs.writeFile(brokenPath, content, 'utf8');
        const manifestPath = path.join(brokenDir, 'manifest.json');
        const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
        manifest.checksums['tasks.jsonl'] = `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`;
        await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

        const invalid = await validatePortableExport(brokenDir);
        assert.strictEqual(invalid.valid, false);
        assert.ok(invalid.errors.some((error) => error.includes(`field date "${UNDATED_TASK_DATE}": Only a Task about a plan can be undated`)),
          JSON.stringify(invalid.errors));
      } finally {
        await fs.rm(brokenDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(exportDir, { recursive: true, force: true });
    }
  });
});
