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
import { TABLE_CARDS, TABLE_TASKS } from '../src/db/tableNames';
import { OPEN_QUEUE_INDEX } from '../src/db/taskOpenQueueIndex';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createCard } from '../src/db/cards';
import { createTask, updateTask } from '../src/db/tasks';
import { EMPTY_TEMPLATE_ID, putEmptyTemplate, templateLink } from './helpers/cardTemplate';
import {
  DEFAULT_READY_LIMIT,
  handleReadyTasksRoute,
  READY_DOWNSTREAM_ROW_BUDGET,
} from '../src/routes/tasksReady';
import { dueSegment, isTaskDeferred, taskAttentionDay } from '../src/taskReadiness';
import { addDays, berlinToday } from '../src/relativeDates';
import type { Task } from '../src/types';

/** Every DynamoDB command the route sent, with what the table read to answer it. */
interface Sent {
  kind: 'Query' | 'Get' | 'BatchGet' | 'Scan' | 'other';
  input: Record<string, unknown>;
  rows: number;
  items: Array<Record<string, unknown>>;
}

function spyOn(real: DynamoDBDocumentClient): { client: DynamoDBDocumentClient; sent: Sent[] } {
  const sent: Sent[] = [];
  const spy = {
    send: async (command: object): Promise<unknown> => {
      const result = await real.send(command as never);
      const counted = result as {
        Count?: number;
        ScannedCount?: number;
        Items?: Array<Record<string, unknown>>;
        Item?: Record<string, unknown>;
      };
      sent.push({
        kind: command instanceof QueryCommand ? 'Query'
          : command instanceof GetCommand ? 'Get'
            : command instanceof BatchGetCommand ? 'BatchGet'
              : command instanceof ScanCommand ? 'Scan'
                : 'other',
        input: (command as { input: Record<string, unknown> }).input,
        rows: counted.ScannedCount ?? counted.Count ?? (counted.Count === undefined ? (counted.Item ? 1 : 0) : 0),
        items: counted.Items || (counted.Item ? [counted.Item] : []),
      });
      return result;
    },
  };
  return { client: spy as unknown as DynamoDBDocumentClient, sent };
}

/** What the route read from the Tasks and Cards tables, by access path. */
function taskReads(sent: Sent[]) {
  const onTasks = sent.filter((entry) => entry.input.TableName === TABLE_TASKS);
  const index = (name: string) => onTasks.filter((entry) => entry.kind === 'Query' && entry.input.IndexName === name);
  return {
    openQueue: index(OPEN_QUEUE_INDEX),
    statusLanes: index('GSI-Status'),
    cards: index('GSI-Card'),
    cardGets: sent.filter((entry) => entry.input.TableName === TABLE_CARDS && entry.kind === 'Get'),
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

interface ReadyBody {
  tasks: ReadyRow[];
  hasMore: boolean;
  counts: { returned: number; mine: number; others: number };
  downstream: 'complete' | 'partial' | 'skipped';
  nextCursor?: string;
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
    return { body: JSON.parse(response.body) as ReadyBody, reads: taskReads(sent) };
  }

  async function readyAll(query: Record<string, string> = {}, actor = 'orin'): Promise<ReadyRow[]> {
    const all: ReadyRow[] = [];
    let cursor: string | undefined;
    do {
      const page = await ready({ ...query, ...(cursor ? { cursor } : {}) }, actor);
      all.push(...page.body.tasks);
      cursor = page.body.nextCursor;
    } while (cursor);
    return all;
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
    await (await db()).send(new DeleteCommand({ TableName: TABLE_TASKS, Key: { PK: `TASK#${gone.id}`, SK: `TASK#${gone.id}` } }));
    await onCard({ description: 'future', date: tomorrow });
    await onCard({ description: 'snoozed', date: yesterday, snoozedUntil: tomorrow, snoozeReason: 'later' });
    await onCard({ description: 'timed', date: yesterday, notBeforeAt: new Date(Date.now() + 3_600_000).toISOString() });
    await newTask({
      description: 'follow-up later', date: addDays(today, -9), status: 'waiting',
      waitingFor: 'Sponsor', followUpAt: tomorrow,
    });

    const expected = [mineOverdue, followDue, mineToday, root, afterDone, afterSkipped, unassigned].map((task) => task.id);
    const { body, reads } = await ready();
    const ids = body.tasks.map((task) => task.id);

    assert.strictEqual(reads.scans.length, 0, 'the Tasks table is never scanned');
    assert.strictEqual(reads.statusLanes.length, 0, 'GSI-Status is never read globally');
    assert.ok(reads.openQueue.length > 0, 'candidates come from GSI-OpenQueue');

    assert.deepStrictEqual([...ids].sort(), [...expected].sort());
    const mines = body.tasks.map((task) => task.mine);
    assert.deepStrictEqual(mines, [...mines].sort((left, right) => Number(right) - Number(left)));
    assert.deepStrictEqual(body.tasks.filter((task) => task.mine).map((task) => task.id), [mineOverdue.id, followDue.id, mineToday.id]);
    assert.deepStrictEqual(
      body.tasks.filter((task) => !task.mine).map((task) => dueSegment(task, today)),
      ['overdue', 'overdue', 'overdue', 'today'],
    );
    assert.strictEqual(body.hasMore, false);
    assert.deepStrictEqual(body.counts, { returned: 7, mine: 3, others: 4 });
    assert.strictEqual(body.downstream, 'complete');

    const withPrerequisite = body.tasks.find((task) => task.id === afterDone.id) as ReadyRow;
    assert.deepStrictEqual(withPrerequisite.prerequisites?.map((entry) => entry.status), ['done']);
    assert.strictEqual(withPrerequisite.blocked, false);
    assert.strictEqual(body.tasks.find((task) => task.id === root.id)?.assignee?.id, 'valeria');
    for (const task of body.tasks) {
      for (const field of ['taskHistory', 'notesLog', 'historyActors', 'templateDefinitionSnapshot', 'openQueuePK', 'openQueueSK']) {
        assert.ok(!(field in task), `${field} stays off the ready row`);
      }
    }
  });

  it('costs nothing for the blocked backlog behind what is due', async () => {
    const baseline = await ready({ owner: 'me' }, 'orin');
    const chainCard = await newCard('Future chain');
    let previous: Task | null = null;
    for (let step = 0; step < 30; step += 1) {
      previous = await newTask({
        description: `chain ${step}`, cardId: chainCard.id, date: addDays(today, 10 + step), assigneeId: 'orin',
        ...(previous ? { dependsOn: [previous.id] } : {}),
      });
    }
    const withBacklog = await ready({ owner: 'me' }, 'orin');
    assert.strictEqual(withBacklog.body.tasks.some((task) => task.description?.startsWith('chain ')), false);
    assert.strictEqual(
      withBacklog.reads.openQueue.reduce((sum, q) => sum + q.rows, 0),
      baseline.reads.openQueue.reduce((sum, q) => sum + q.rows, 0),
      '30 future Tasks add 0 index rows read',
    );
    assert.strictEqual(withBacklog.reads.gets.length, baseline.reads.gets.length, '30 blocked future Tasks cost no prerequisite read');
  });

  it('owner=me with limit=12 never reads other owners, never exhausts future waits, and stops at limit', async () => {
    const noiseCard = await newCard('Teammate and future-wait noise');
    const otherPrereq = await newTask({
      description: 'other done prereq', cardId: noiseCard.id, status: 'done', date: addDays(today, -10), assigneeId: 'other-owner',
    });

    // 35 due overdue todos and 35 due waiting follow-ups belonging to another owner.
    for (let i = 0; i < 35; i += 1) {
      await newTask({
        description: `other todo ${i}`, cardId: noiseCard.id, date: addDays(today, -6),
        assigneeId: 'other-owner', dependsOn: [otherPrereq.id],
      });
      await newTask({
        description: `other waiting ${i}`, date: addDays(today, -12), status: 'waiting',
        waitingFor: 'Vendor', followUpAt: yesterday, assigneeId: 'other-owner',
      });
    }

    // 40 parked waiting Tasks for focused-owner with old `date` but future `followUpAt`.
    for (let i = 0; i < 40; i += 1) {
      await newTask({
        description: `parked future wait ${i}`, date: addDays(today, -20), status: 'waiting',
        waitingFor: 'Guest', followUpAt: addDays(today, 14), assigneeId: 'focused-owner',
      });
    }

    // Case A: focused-owner has only 2 due ready Tasks (< limit=12). It must not read
    // any of other-owner's 70 due Tasks or any of focused-owner's 40 future waits.
    const ownTodo = await newTask({ description: 'focused due todo', date: yesterday, assigneeId: 'focused-owner' });
    const ownWait = await newTask({
      description: 'focused due wait', date: addDays(today, -15), status: 'waiting',
      waitingFor: 'Sponsor', followUpAt: today, assigneeId: 'focused-owner',
    });

    const sparseMine = await ready({ owner: 'me', limit: '12' }, 'focused-owner');
    assert.deepStrictEqual(sparseMine.body.tasks.map((t) => t.id), [ownTodo.id, ownWait.id]);
    assert.strictEqual(sparseMine.body.hasMore, false);
    const sparseScannedItems = sparseMine.reads.openQueue.flatMap((q) => q.items);
    assert.strictEqual(sparseScannedItems.length, 2, 'only the 2 due rows of focused-owner were read from GSI-OpenQueue');
    assert.ok(sparseScannedItems.every((item) => item.assigneeId === 'focused-owner'), 'zero rows of other owners read');
    assert.strictEqual(sparseMine.reads.gets.length, 0, 'zero prerequisite reads for other owners');
    assert.ok(
      sparseMine.reads.openQueue.every((q) => {
        const vals = q.input.ExpressionAttributeValues as Record<string, string>;
        return vals[':start']?.startsWith('u:focused-owner|') && vals[':end']?.startsWith('u:focused-owner|');
      }),
      'every index query is bounded strictly to focused-owner',
    );

    // Case B: focused-owner now has 40 overdue ready Tasks (each with its own resolved prerequisite),
    // plus 10 due waiting Tasks. Requesting limit=12 must stop before global materialization!
    const myCard = await newCard('Focused backlog');
    for (let i = 0; i < 40; i += 1) {
      const done = await newTask({
        description: `focused prereq ${i}`, cardId: myCard.id, status: 'done',
        date: addDays(today, -10), assigneeId: 'focused-owner',
      });
      await newTask({
        description: `focused batch ${i}`, cardId: myCard.id, date: addDays(today, -4),
        assigneeId: 'focused-owner', dependsOn: [done.id],
      });
    }

    const boundedPage = await ready({ owner: 'me', limit: '12', downstream: 'false' }, 'focused-owner');
    assert.strictEqual(boundedPage.body.tasks.length, 12);
    assert.strictEqual(boundedPage.body.hasMore, true);
    assert.ok(boundedPage.body.nextCursor);
    assert.strictEqual(boundedPage.body.downstream, 'skipped');
    assert.strictEqual(boundedPage.reads.cards.length, 0, 'downstream=false skips GSI-Card completely');
    assert.strictEqual(boundedPage.reads.cardGets.length, 0, 'downstream=false skips Card aggregate Gets');

    const rowsScanned = boundedPage.reads.openQueue.reduce((sum, q) => sum + q.rows, 0);
    assert.ok(rowsScanned <= 20, `expected bounded scan <= 20 rows for limit=12, got ${rowsScanned}`);
    assert.ok(boundedPage.reads.gets.length <= 13, `expected prerequisite Gets <= 13 (limit+1), got ${boundedPage.reads.gets.length}`);
    assert.strictEqual(boundedPage.reads.openQueue.length, 1, 'overdue segment filled limit+1 so waiting/today segments were not even queried');

    // Default owner-first page (no `owner` param, default limit=25) also stops inside
    // focused-owner without touching teammates when focused-owner fills the first page.
    const defaultFirstPage = await ready({ downstream: 'false' }, 'focused-owner');
    assert.strictEqual(defaultFirstPage.body.tasks.length, DEFAULT_READY_LIMIT);
    assert.strictEqual(defaultFirstPage.body.hasMore, true);
    assert.ok(defaultFirstPage.body.tasks.every((t) => t.mine));
    assert.ok(
      defaultFirstPage.reads.openQueue.every((q) => {
        const vals = q.input.ExpressionAttributeValues as Record<string, string>;
        return vals[':start']?.startsWith('u:focused-owner|');
      }),
      'teammate partitions and owner discovery are never touched when caller fills the first page',
    );
  });

  it('keeps GSI-OpenQueue current across Task status, owner, date and follow-up updates', async () => {
    const task = await newTask({ description: 'mutable lifecycle', date: tomorrow, assigneeId: 'other-owner' });
    assert.strictEqual((await ready({ owner: 'me' }, 'lifecycle-user')).body.tasks.length, 0);

    // Reassign and pull due date to today -> appears in lifecycle-user's ready list.
    const assigned = await updateTask(await db(), task.id, {
      expectedVersion: task.version,
      patch: { assigneeId: 'lifecycle-user', date: today },
    });
    assert.deepStrictEqual((await ready({ owner: 'me' }, 'lifecycle-user')).body.tasks.map((t) => t.id), [task.id]);

    // Move to waiting with a future follow-up -> leaves ready list and costs 0 reads on due slice.
    const parked = await updateTask(await db(), task.id, {
      expectedVersion: assigned.version,
      patch: { status: 'waiting', waitingFor: 'Client', followUpAt: tomorrow, comment: 'asked' },
    });
    const whileParked = await ready({ owner: 'me' }, 'lifecycle-user');
    assert.deepStrictEqual(whileParked.body.tasks, []);
    assert.strictEqual(whileParked.reads.openQueue.reduce((sum, q) => sum + q.rows, 0), 0, 'future wait is outside due slice');

    // Bring follow-up due -> reappears as due follow-up.
    const dueWait = await updateTask(await db(), task.id, {
      expectedVersion: parked.version,
      patch: { followUpAt: yesterday },
    });
    assert.deepStrictEqual((await ready({ owner: 'me' }, 'lifecycle-user')).body.tasks.map((t) => t.id), [task.id]);

    // Complete -> removed from sparse GSI-OpenQueue completely.
    await updateTask(await db(), task.id, {
      expectedVersion: dueWait.version,
      patch: { status: 'done', completedAt: new Date().toISOString(), completedBy: 'lifecycle-user' },
    });
    const afterDone = await ready({ owner: 'me' }, 'lifecycle-user');
    assert.deepStrictEqual(afterDone.body.tasks, []);
    assert.strictEqual(afterDone.reads.openQueue.reduce((sum, q) => sum + q.rows, 0), 0);
  });

  it('counts what directly depends on a ready Task without reading dependents\' details, and skips single-open-task Cards', async () => {
    const soloCard = await newCard('Solo open task');
    const solo = await newTask({ description: 'solo', cardId: soloCard.id, date: yesterday, assigneeId: 'downstream-user' });
    await newTask({ description: 'already done sibling', cardId: soloCard.id, status: 'done', date: addDays(today, -4), assigneeId: 'downstream-user' });

    const card = await newCard('Downstream');
    const gateway = await newTask({ description: 'gateway', cardId: card.id, date: yesterday, assigneeId: 'downstream-user' });
    await newTask({ description: 'later step', cardId: card.id, date: addDays(today, 6), dependsOn: [gateway.id], assigneeId: 'downstream-user' });
    await newTask({ description: 'waiting step', cardId: card.id, date: addDays(today, 20), status: 'waiting', waitingFor: 'Reply', followUpAt: tomorrow, dependsOn: [gateway.id], assigneeId: 'downstream-user' });
    await newTask({ description: 'second later step', cardId: card.id, date: addDays(today, 30), dependsOn: [gateway.id], assigneeId: 'downstream-user' });

    const { body, reads } = await ready({ owner: 'me' }, 'downstream-user');
    const soloRow = body.tasks.find((task) => task.id === solo.id) as ReadyRow;
    assert.strictEqual(soloRow.downstream, undefined, 'solo open task has no open dependents');
    assert.strictEqual(
      reads.cards.filter((q) => (q.input.ExpressionAttributeValues as Record<string, string>)[':cardId'] === soloCard.id).length,
      0,
      'openTaskCount <= 1 skips querying GSI-Card completely',
    );

    const row = body.tasks.find((task) => task.id === gateway.id) as ReadyRow;
    assert.strictEqual(row.downstream, 3);
    assert.strictEqual(body.downstream, 'complete');
    const ofThisCard = reads.cards.filter((query) => (query.input.ExpressionAttributeValues as Record<string, string>)[':cardId'] === card.id);
    assert.strictEqual(ofThisCard.length, 1, 'one read per multi-open-task Card on the page');
    assert.strictEqual(ofThisCard[0].input.ProjectionExpression, '#id, #status, dependsOn');
    assert.ok(Number(ofThisCard[0].input.Limit) <= READY_DOWNSTREAM_ROW_BUDGET);
    assert.strictEqual(body.tasks.some((task) => task.description?.includes('step')), false);
  });

  it('skips oversized Cards without wasting GSI-Card reads while still counting smaller Cards after them', async () => {
    const large = await newCard('Large card first');
    const largeGateway = await newTask({ description: 'large gateway', cardId: large.id, date: addDays(today, -3), assigneeId: 'budget-user' });
    for (let step = 0; step < READY_DOWNSTREAM_ROW_BUDGET; step += 1) {
      await newTask({
        description: `large ${step}`, cardId: large.id, date: tomorrow,
        assigneeId: 'budget-user', dependsOn: step === 0 ? [largeGateway.id] : [],
      });
    }

    const smallAfter = await newCard('Small card after large');
    const smallGateway = await newTask({ description: 'small gateway', cardId: smallAfter.id, date: today, assigneeId: 'budget-user' });
    await newTask({ description: 'small dependent', cardId: smallAfter.id, date: tomorrow, assigneeId: 'budget-user', dependsOn: [smallGateway.id] });

    const { body, reads } = await ready({ owner: 'me' }, 'budget-user');
    assert.ok(!('downstream' in (body.tasks.find((task) => task.id === largeGateway.id) as ReadyRow)));
    assert.strictEqual((body.tasks.find((task) => task.id === smallGateway.id) as ReadyRow).downstream, 1, 'smaller Card after oversized Card still gets its exact +N');
    assert.strictEqual(body.downstream, 'partial');
    assert.strictEqual(
      reads.cards.filter((q) => (q.input.ExpressionAttributeValues as Record<string, string>)[':cardId'] === large.id).length,
      0,
      'oversized Card taskCount > budget is skipped before spending any GSI-Card read',
    );
    const rows = reads.cards.reduce((sum, query) => sum + query.rows, 0);
    assert.ok(rows <= READY_DOWNSTREAM_ROW_BUDGET, `read ${rows} rows`);
  });

  it('pages statelessly through the ready list without duplicates or omissions', async () => {
    const full = await readyAll({ owner: 'me', limit: '50' }, 'focused-owner');
    assert.ok(full.length > 7);

    const paged: ReadyRow[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = await ready({ owner: 'me', limit: '7', downstream: 'false', ...(cursor ? { cursor } : {}) }, 'focused-owner');
      pages += 1;
      for (const task of res.body.tasks) {
        assert.strictEqual(paged.some((seen) => seen.id === task.id), false, `duplicate Task ${task.id}`);
        paged.push(task);
      }
      cursor = res.body.nextCursor;
    } while (cursor);

    assert.ok(pages >= 5);
    assert.deepStrictEqual(paged.map((t) => t.id), full.map((t) => t.id));
  });

  it('narrows the ready list by owner, capabilities and browser requirement', async () => {
    await newTask({ description: 'needs luma', date: yesterday, requires: ['luma'], assigneeId: 'filter-orin' });
    const needsGmail = await newTask({ description: 'needs gmail', date: yesterday, requires: ['gmail'], assigneeId: 'filter-orin' });
    await newTask({ description: 'needs a browser', date: yesterday, browserRequirement: 'required', assigneeId: 'filter-orin' });
    const headless = await newTask({ description: 'headless', date: yesterday, browserRequirement: 'headless', assigneeId: 'filter-peer' });

    const mine = await ready({ owner: 'me' }, 'filter-orin');
    assert.ok(mine.body.tasks.length === 3 && mine.body.tasks.every((task) => task.mine));
    assert.deepStrictEqual(mine.body.counts, { returned: 3, mine: 3, others: 0 });

    const canDo = await ready({ owner: 'me', canDo: 'gmail' }, 'filter-orin');
    assert.strictEqual(canDo.body.tasks.some((task) => task.description === 'needs luma'), false);
    assert.ok(canDo.body.tasks.some((task) => task.id === needsGmail.id));

    const withoutGmail = await ready({ owner: 'me', excludeRequires: 'gmail' }, 'filter-orin');
    assert.strictEqual(withoutGmail.body.tasks.some((task) => task.id === needsGmail.id), false);

    const browser = await ready({ owner: 'filter-peer', browser: 'headless' }, 'filter-orin');
    assert.deepStrictEqual(browser.body.tasks.map((task) => task.id), [headless.id]);
    assert.ok(browser.body.tasks.every((task) => !task.mine));
  });

  it('refuses a cursor that belongs to another filter, and bad input', async () => {
    const page = await ready({ owner: 'me', limit: '3' }, 'focused-owner');
    assert.ok(page.body.nextCursor);
    const crossed = await handleReadyTasksRoute({
      httpMethod: 'GET',
      path: '/api/tasks/ready',
      queryStringParameters: { owner: 'me', limit: '3', cursor: `${page.body.nextCursor}x` },
      headers: { 'x-user-id': 'focused-owner' },
    }, await db());
    assert.strictEqual(crossed.statusCode, 400);
    const rebound = await handleReadyTasksRoute({
      httpMethod: 'GET',
      path: '/api/tasks/ready',
      queryStringParameters: { limit: '3', cursor: page.body.nextCursor },
      headers: { 'x-user-id': 'focused-owner' },
    }, await db());
    assert.strictEqual(JSON.parse(rebound.body).code, 'invalid_pagination_input');
    for (const query of [{ browser: 'sometimes' }, { canDo: 'not an id!' }, { limit: '0' }, { downstream: 'maybe' }]) {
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
    const lateEvening = new Date(`${today}T23:30:00.000Z`);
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
