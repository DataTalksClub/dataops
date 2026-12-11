import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BatchGetCommand,
  DeleteCommand,
  GetCommand,
  QueryCommand,
  ScanCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

import { getClient } from '../src/db/client';
import { TABLE_TASKS } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createCard } from '../src/db/cards';
import { createTask } from '../src/db/tasks';
import { EMPTY_TEMPLATE_ID, putEmptyTemplate, templateLink } from './helpers/cardTemplate';
import { handleReadyTasksRoute, READY_DOWNSTREAM_ROW_BUDGET } from '../src/routes/tasksReady';
import { dueSegment, isTaskDeferred, taskAttentionDay } from '../src/taskReadiness';
import { addDays, berlinToday } from '../src/relativeDates';
import type { Task } from '../src/types';

/** Every DynamoDB command the route sent, with what the table read to answer it. */
interface Sent {
  kind: 'Query' | 'Get' | 'BatchGet' | 'Scan' | 'other';
  input: Record<string, unknown>;
  rows: number;
}

function spyOn(real: DynamoDBDocumentClient): { client: DynamoDBDocumentClient; sent: Sent[] } {
  const sent: Sent[] = [];
  const spy = {
    send: async (command: object): Promise<unknown> => {
      const result = await real.send(command as never);
      const counted = result as { Count?: number; ScannedCount?: number };
      sent.push({
        kind: command instanceof QueryCommand ? 'Query'
          : command instanceof GetCommand ? 'Get'
            : command instanceof BatchGetCommand ? 'BatchGet'
              : command instanceof ScanCommand ? 'Scan'
                : 'other',
        input: (command as { input: Record<string, unknown> }).input,
        rows: counted.ScannedCount ?? counted.Count ?? (counted.Count === undefined ? 1 : 0),
      });
      return result;
    },
  };
  return { client: spy as unknown as DynamoDBDocumentClient, sent };
}

/** What the route read from the Tasks table, by access path. */
function taskReads(sent: Sent[]) {
  const onTasks = sent.filter((entry) => entry.input.TableName === TABLE_TASKS);
  const index = (name: string) => onTasks.filter((entry) => entry.kind === 'Query' && entry.input.IndexName === name);
  return {
    lanes: index('GSI-Status'),
    cards: index('GSI-Card'),
    gets: onTasks.filter((entry) => entry.kind === 'Get'),
    scans: onTasks.filter((entry) => entry.kind === 'Scan'),
    other: onTasks.filter((entry) => entry.kind === 'other' || entry.kind === 'BatchGet'),
  };
}

interface ReadyRow extends Task {
  mine: boolean;
  downstream?: number;
  assignee?: { id: string; name: string | null };
  subject?: { type: string; id: string; label?: string; href?: string };
}

describe('API — GET /api/tasks/ready', () => {
  let port: number;
  const today = berlinToday();
  const yesterday = addDays(today, -1);
  const tomorrow = addDays(today, 1);
  const db = () => getClient(port);

  const newCard = async (title: string) => createCard(await db(), { ...templateLink(), title, anchorDate: today });
  const newTask = async (data: Record<string, unknown>) => createTask(await db(), { date: today, ...data });

  async function ready(query: Record<string, string> = {}, actor = 'orin') {
    const { client, sent } = spyOn(await db());
    const response = await handleReadyTasksRoute({
      httpMethod: 'GET',
      path: '/api/tasks/ready',
      queryStringParameters: query,
      headers: { 'x-user-id': actor },
    }, client);
    assert.strictEqual(response.statusCode, 200, response.body);
    return { body: JSON.parse(response.body) as { tasks: ReadyRow[]; counts: { mine: number; others: number }; downstream: string; nextCursor?: string }, reads: taskReads(sent) };
  }

  before(async () => {
    port = await startLocal();
    await createTables(await db());
    await putEmptyTemplate(await db());
    process.env.IS_LOCAL = 'true';
    assert.ok(EMPTY_TEMPLATE_ID);
  });

  after(async () => {
    await stopLocal();
    delete process.env.IS_LOCAL;
  });

  it('returns only what is due and executable, the caller\'s own Tasks first', async () => {
    const card = await newCard('Ready mix');
    const onCard = (data: Record<string, unknown>) => newTask({ cardId: card.id, ...data });
    const doneStep = await onCard({ description: 'done step', status: 'done', date: addDays(today, -5) });
    const skippedStep = await onCard({ description: 'skipped step', status: 'skipped', date: addDays(today, -5) });
    const root = await onCard({ description: 'root', date: yesterday, assigneeId: 'valeria' });

    const mineOverdue = await newTask({ description: 'mine overdue', date: addDays(today, -3), assigneeId: 'orin' });
    const mineToday = await newTask({ description: 'mine today', date: today, assigneeId: 'orin' });
    const followDue = await newTask({
      description: 'follow-up due', date: addDays(today, -9), status: 'waiting', assigneeId: 'orin',
      waitingFor: 'Speaker', followUpAt: yesterday,
    });
    const afterDone = await onCard({ description: 'after done', date: yesterday, dependsOn: [doneStep.id] });
    const afterSkipped = await onCard({ description: 'after skipped', date: today, dependsOn: [skippedStep.id] });
    const unassigned = await newTask({ description: 'unassigned', date: yesterday });

    // Left out: blocked, not due yet, snoozed, timed for later, following up later, dangling.
    const gone = await onCard({ description: 'deleted prerequisite', date: addDays(today, -5) });
    await onCard({ description: 'after root', date: yesterday, dependsOn: [root.id] });
    await onCard({ description: 'after a deleted task', date: yesterday, dependsOn: [gone.id] });
    (await db()).send(new DeleteCommand({ TableName: TABLE_TASKS, Key: { PK: `TASK#${gone.id}`, SK: `TASK#${gone.id}` } }));
    await onCard({ description: 'future', date: tomorrow });
    await onCard({ description: 'snoozed', date: yesterday, snoozedUntil: tomorrow, snoozeReason: 'later' });
    await onCard({ description: 'timed', date: yesterday, notBeforeAt: new Date(Date.now() + 3_600_000).toISOString() });
    await newTask({
      description: 'follow-up later', date: addDays(today, -9), status: 'waiting',
      waitingFor: 'Sponsor', followUpAt: tomorrow,
    });

    const expected = [mineOverdue, followDue, mineToday, root, afterDone, afterSkipped, unassigned].map((task) => task.id);
    const { body } = await ready();
    const ids = body.tasks.map((task) => task.id);

    assert.deepStrictEqual([...ids].sort(), [...expected].sort());
    // Everything is the same actor's Tasks first, whatever each one's urgency.
    const mines = body.tasks.map((task) => task.mine);
    assert.deepStrictEqual(mines, [...mines].sort((left, right) => Number(right) - Number(left)));
    assert.deepStrictEqual(body.tasks.filter((task) => task.mine).map((task) => task.id), [mineOverdue.id, followDue.id, mineToday.id]);
    assert.deepStrictEqual(
      body.tasks.filter((task) => !task.mine).map((task) => dueSegment(task, today)),
      ['overdue', 'overdue', 'overdue', 'today'],
    );
    assert.deepStrictEqual(body.counts, { mine: 3, others: 4 });
    assert.strictEqual(body.downstream, 'complete');

    // A ready row carries what executing it needs, not the audit trails.
    const withPrerequisite = body.tasks.find((task) => task.id === afterDone.id) as ReadyRow;
    assert.deepStrictEqual(withPrerequisite.prerequisites?.map((entry) => entry.status), ['done']);
    assert.strictEqual(withPrerequisite.blocked, false);
    assert.strictEqual(body.tasks.find((task) => task.id === root.id)?.assignee?.id, 'valeria');
    for (const task of body.tasks) {
      for (const field of ['taskHistory', 'notesLog', 'historyActors', 'templateDefinitionSnapshot']) {
        assert.ok(!(field in task), `${field} stays on GET /api/tasks/:id`);
      }
    }
  });

  it('reads two bounded status ranges and never scans', async () => {
    const { reads } = await ready();
    assert.strictEqual(reads.scans.length, 0, 'the Tasks table is never scanned');
    assert.strictEqual(reads.other.length, 0, 'no other access path touches the Tasks table');
    assert.strictEqual(reads.lanes.length, 2, 'one read for the to-dos, one for the waiting Tasks');
    assert.ok(reads.lanes.every((lane) => lane.input.IndexName === 'GSI-Status'));
    const lane = (status: string) => reads.lanes.find(
      (entry) => (entry.input.ExpressionAttributeValues as Record<string, string>)[':status'] === status,
    )!;
    assert.strictEqual(lane('todo').input.KeyConditionExpression, '#s = :status AND #d <= :day');
    // To-dos stop at today: the backlog scheduled for later days is never read.
    assert.strictEqual((lane('todo').input.ExpressionAttributeValues as Record<string, string>)[':day'], today);
    assert.strictEqual(lane('waiting').input.KeyConditionExpression, '#s = :status');
  });

  it('costs nothing for the blocked backlog behind what is due', async () => {
    const baseline = await ready();
    const chainCard = await newCard('Future chain');
    let previous: Task | null = null;
    for (let step = 0; step < 30; step += 1) {
      previous = await newTask({
        description: `chain ${step}`, cardId: chainCard.id, date: addDays(today, 10 + step),
        ...(previous ? { dependsOn: [previous.id] } : {}),
      });
    }
    const withBacklog = await ready();
    assert.strictEqual(withBacklog.body.tasks.some((task) => task.description?.startsWith('chain ')), false);
    assert.strictEqual(withBacklog.reads.lanes.length, 2);
    assert.strictEqual(withBacklog.reads.gets.length, baseline.reads.gets.length, '30 blocked future Tasks cost no prerequisite read');
    assert.strictEqual(withBacklog.reads.cards.length, baseline.reads.cards.length, 'and no Card read');

    // A due Task that is still blocked pays for its own prerequisite, once,
    // and is then left out.
    await newTask({ description: 'due but blocked', cardId: chainCard.id, date: yesterday, dependsOn: [previous!.id] });
    const withDueBlocked = await ready();
    assert.strictEqual(withDueBlocked.body.tasks.some((task) => task.description === 'due but blocked'), false);
    assert.strictEqual(withDueBlocked.reads.gets.length, withBacklog.reads.gets.length + 1);
    assert.ok(
      withDueBlocked.reads.gets.some((get) => (get.input.Key as { PK: string }).PK === `TASK#${previous!.id}`),
      'the one new read is the blocked Task\'s own prerequisite',
    );
  });

  it('counts what directly depends on a ready Task without reading the dependents\' details', async () => {
    const card = await newCard('Downstream');
    const gateway = await newTask({ description: 'gateway', cardId: card.id, date: yesterday });
    await newTask({ description: 'later step', cardId: card.id, date: addDays(today, 6), dependsOn: [gateway.id] });
    await newTask({ description: 'waiting step', cardId: card.id, date: addDays(today, 20), status: 'waiting', waitingFor: 'Reply', followUpAt: yesterday, dependsOn: [gateway.id] });
    await newTask({ description: 'second later step', cardId: card.id, date: addDays(today, 30), dependsOn: [gateway.id] });

    const { body, reads } = await ready();
    const row = body.tasks.find((task) => task.id === gateway.id) as ReadyRow;
    assert.strictEqual(row.downstream, 3);
    assert.strictEqual(body.downstream, 'complete');
    const ofThisCard = reads.cards.filter((query) => (query.input.ExpressionAttributeValues as Record<string, string>)[':cardId'] === card.id);
    assert.strictEqual(ofThisCard.length, 1, 'one read per Card on the page');
    assert.strictEqual(ofThisCard[0].input.ProjectionExpression, '#id, #status, dependsOn');
    assert.ok(Number(ofThisCard[0].input.Limit) <= READY_DOWNSTREAM_ROW_BUDGET);
    // Only the count came back: no dependent is in the list.
    assert.strictEqual(body.tasks.some((task) => task.description?.includes('step')), false);
  });

  it('stops counting downstream at its row budget instead of reading a large Card', async () => {
    const small = await newCard('Small card');
    const smallGateway = await newTask({ description: 'small gateway', cardId: small.id, date: addDays(today, -2) });
    await newTask({ description: 'small dependent', cardId: small.id, date: tomorrow, dependsOn: [smallGateway.id] });

    const large = await newCard('Large card');
    const largeGateway = await newTask({ description: 'large gateway', cardId: large.id, date: today });
    for (let step = 0; step < READY_DOWNSTREAM_ROW_BUDGET; step += 1) {
      await newTask({ description: `large ${step}`, cardId: large.id, date: tomorrow, dependsOn: step === 0 ? [largeGateway.id] : [] });
    }

    const { body, reads } = await ready();
    // The small Card comes first in queue order and is counted in full.
    assert.strictEqual((body.tasks.find((task) => task.id === smallGateway.id) as ReadyRow).downstream, 1);
    // The large Card does not fit what is left of the budget: no floor, no read beyond it.
    assert.ok(!('downstream' in (body.tasks.find((task) => task.id === largeGateway.id) as ReadyRow)));
    assert.strictEqual(body.downstream, 'partial');
    const rows = reads.cards.reduce((sum, query) => sum + query.rows, 0);
    assert.ok(rows <= READY_DOWNSTREAM_ROW_BUDGET, `read ${rows} rows`);
  });

  it('pages through the ready list without reading the ranges again', async () => {
    const first = await ready({ limit: '3' });
    assert.strictEqual(first.body.tasks.length, 3);
    assert.ok(first.body.nextCursor, 'more ready Tasks follow');
    const second = await ready({ limit: '3', cursor: first.body.nextCursor! });
    assert.strictEqual(second.reads.lanes.length, 0, 'a later page reuses what the first page read');
    assert.strictEqual(second.reads.gets.length, 0);
    assert.strictEqual(
      second.body.tasks.some((task) => first.body.tasks.some((seen) => seen.id === task.id)),
      false,
      'no Task twice',
    );
    assert.deepStrictEqual(second.body.counts, first.body.counts, 'the counts describe the whole list');
  });

  it('narrows the ready list by owner, capabilities and browser requirement', async () => {
    await newTask({ description: 'needs luma', date: yesterday, requires: ['luma'], assigneeId: 'orin' });
    const needsGmail = await newTask({ description: 'needs gmail', date: yesterday, requires: ['gmail'], assigneeId: 'orin' });
    await newTask({ description: 'needs a browser', date: yesterday, browserRequirement: 'required' });
    const headless = await newTask({ description: 'headless', date: yesterday, browserRequirement: 'headless', assigneeId: 'valeria' });

    const mine = await ready({ owner: 'me' });
    assert.ok(mine.body.tasks.every((task) => task.mine));
    assert.deepStrictEqual(mine.body.counts, { mine: mine.body.tasks.length, others: 0 });

    const canDo = await ready({ canDo: 'gmail' });
    assert.strictEqual(canDo.body.tasks.some((task) => task.description === 'needs luma'), false);
    assert.ok(canDo.body.tasks.some((task) => task.id === needsGmail.id));

    const withoutGmail = await ready({ excludeRequires: 'gmail' });
    assert.strictEqual(withoutGmail.body.tasks.some((task) => task.id === needsGmail.id), false);

    const browser = await ready({ browser: 'headless' });
    assert.deepStrictEqual(browser.body.tasks.map((task) => task.id), [headless.id]);

    const valeria = await ready({ owner: 'valeria' }, 'orin');
    assert.ok(valeria.body.tasks.length > 0 && valeria.body.tasks.every((task) => task.assigneeId === 'valeria' && !task.mine));
  });

  it('refuses a cursor that belongs to another filter, and bad input', async () => {
    const page = await ready({ limit: '3' });
    const crossed = await handleReadyTasksRoute({
      httpMethod: 'GET',
      path: '/api/tasks/ready',
      queryStringParameters: { limit: '3', cursor: `${page.body.nextCursor}x` },
      headers: { 'x-user-id': 'orin' },
    }, await db());
    assert.strictEqual(crossed.statusCode, 400);
    const rebound = await handleReadyTasksRoute({
      httpMethod: 'GET',
      path: '/api/tasks/ready',
      queryStringParameters: { limit: '3', owner: 'me', cursor: page.body.nextCursor },
      headers: { 'x-user-id': 'orin' },
    }, await db());
    assert.strictEqual(JSON.parse(rebound.body).code, 'invalid_pagination_input');
    for (const query of [{ browser: 'sometimes' }, { canDo: 'not an id!' }, { limit: '0' }]) {
      const refused = await handleReadyTasksRoute({
        httpMethod: 'GET', path: '/api/tasks/ready', queryStringParameters: query, headers: { 'x-user-id': 'orin' },
      }, await db());
      assert.strictEqual(refused.statusCode, 400, JSON.stringify(query));
    }
  });

  it('agrees with the web queue about what is deferred and when it needs action', async () => {
    const candidates = [
      process.cwd(),
      typeof __dirname === 'string' ? resolve(__dirname, '..', '..') : '',
    ];
    const root = candidates.find((base) => existsSync(join(base, 'frontend/src/core/task-attention.js')));
    assert.ok(root, 'the frontend attention helper is part of the checkout');
    const attention = await import(pathToFileURL(join(root, 'frontend/src/core/task-attention.js')).href) as {
      isTaskActionable: (task: object, today: string, now?: Date) => boolean;
      taskAttentionDate: (task: object) => string;
    };
    const now = new Date();
    const lateEvening = new Date(`${today}T23:30:00.000Z`); // already tomorrow in Berlin
    const tasks: Task[] = [
      { id: 'plain', version: 1, description: '', date: today, status: 'todo' },
      { id: 'snoozed', version: 1, description: '', date: yesterday, status: 'todo', snoozedUntil: tomorrow },
      { id: 'snooze over', version: 1, description: '', date: yesterday, status: 'todo', snoozedUntil: today },
      { id: 'timed later', version: 1, description: '', date: yesterday, status: 'todo', notBeforeAt: new Date(now.getTime() + 60_000).toISOString() },
      { id: 'timed now', version: 1, description: '', date: yesterday, status: 'todo', notBeforeAt: new Date(now.getTime() - 60_000).toISOString() },
      { id: 'waiting later', version: 1, description: '', date: yesterday, status: 'waiting', waitingFor: 'x', followUpAt: tomorrow },
      { id: 'waiting due', version: 1, description: '', date: tomorrow, status: 'waiting', waitingFor: 'x', followUpAt: yesterday },
      { id: 'follow-up late evening', version: 1, description: '', date: yesterday, status: 'waiting', waitingFor: 'x', followUpAt: lateEvening.toISOString() },
      { id: 'follow-up earlier today', version: 1, description: '', date: yesterday, status: 'waiting', waitingFor: 'x', followUpAt: new Date(lateEvening.getTime() - 2 * 3_600_000).toISOString() },
      { id: 'answered', version: 1, description: '', date: yesterday, status: 'todo', waitingFor: 'x', followUpAt: yesterday },
      { id: 'no follow-up date', version: 1, description: '', date: tomorrow, status: 'waiting' },
      { id: 'done', version: 1, description: '', date: yesterday, status: 'done' },
    ];
    for (const task of tasks) {
      assert.strictEqual(taskAttentionDay(task), attention.taskAttentionDate(task), task.id);
      if (task.status === 'todo' || task.status === 'waiting') {
        assert.strictEqual(isTaskDeferred(task, today, now.getTime()), !attention.isTaskActionable(task, today, now), task.id);
      }
    }
  });
});
