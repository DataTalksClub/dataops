import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';

import { getClient } from '../src/db/client';
import { TABLE_BOOKKEEPING, TABLE_CARDS, TABLE_SPONSOR_CRM, TABLE_TASKS } from '../src/db/tableNames';
import { OPEN_QUEUE_INDEX, populateTaskOpenQueueKeys } from '../src/db/taskOpenQueueIndex';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createCard } from '../src/db/cards';
import { createTask, updateTask } from '../src/db/tasks';
import { EMPTY_TEMPLATE_ID, putEmptyTemplate, templateLink } from './helpers/cardTemplate';
import {
  DEFAULT_READY_LIMIT,
  handleReadyTasksRoute,
  READY_CANDIDATE_READ_BUDGET,
  READY_DOWNSTREAM_ROW_BUDGET,
  READY_OWNER_COHORT_SIZE,
  READY_PREREQUISITE_READ_BUDGET,
  READY_QUERY_BUDGET,
} from '../src/routes/tasksReady';
import { dueSegment, isTaskDeferred, taskAttentionDay } from '../src/taskReadiness';
import { addDays, berlinToday } from '../src/relativeDates';
import type { Task } from '../src/types';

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

/** What the route read from DynamoDB, by access path. */
function taskReads(sent: Sent[]) {
  const onTasks = sent.filter((entry) => entry.input.TableName === TABLE_TASKS);
  const index = (name: string) => onTasks.filter((entry) => entry.kind === 'Query' && entry.input.IndexName === name);
  const prereqTables = new Set([TABLE_TASKS, TABLE_SPONSOR_CRM, TABLE_BOOKKEEPING]);
  return {
    openQueue: index(OPEN_QUEUE_INDEX),
    statusLanes: index('GSI-Status'),
    cards: index('GSI-Card'),
    cardGets: sent.filter((entry) => entry.input.TableName === TABLE_CARDS && entry.kind === 'Get'),
    gets: onTasks.filter((entry) => entry.kind === 'Get'),
    allPrereqGets: sent.filter((entry) => entry.kind === 'Get' && prereqTables.has(String(entry.input.TableName))),
    scans: sent.filter((entry) => entry.kind === 'Scan'),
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
  let rawClient: DynamoDBDocumentClient;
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
    let guard = 0;
    do {
      guard += 1;
      assert.ok(guard <= 50, 'readyAll pagination guard exceeded');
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
    rawClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      region: 'eu-west-1',
      endpoint: `http://localhost:${port}`,
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }));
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

    // Noise: every way an open Task can look due while still not being executable.
    const gone = await onCard({ description: 'deleted prerequisite', date: addDays(today, -5) });
    await onCard({ description: 'after root', date: yesterday, dependsOn: [root.id] });
    await onCard({ description: 'after a deleted task', date: yesterday, dependsOn: [gone.id] });
    await (await db()).send(new DeleteCommand({ TableName: TABLE_TASKS, Key: { PK: `TASK#${gone.id}`, SK: `TASK#${gone.id}` } }));
    await onCard({ description: 'future', date: tomorrow });
    await onCard({ description: 'snoozed', date: yesterday, snoozedUntil: tomorrow, snoozeReason: 'later' });
    await onCard({ description: 'timed', date: yesterday, notBeforeAt: new Date(Date.now() + 3_600_000).toISOString() });
    await newTask({
      description: 'waiting on a later day', date: addDays(today, -9), status: 'waiting',
      waitingFor: 'Sponsor', followUpAt: tomorrow,
    });

    const expected = [mineOverdue, followDue, mineToday, root, afterDone, afterSkipped, unassigned].map((task) => task.id);
    const { body, reads } = await ready();
    const ids = body.tasks.map((task) => task.id);

    assert.strictEqual(reads.scans.length, 0, 'no table is ever scanned');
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

    for (let i = 0; i < 40; i += 1) {
      await newTask({
        description: `parked future wait ${i}`, date: addDays(today, -20), status: 'waiting',
        waitingFor: 'Guest', followUpAt: addDays(today, 14), assigneeId: 'focused-owner',
      });
    }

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
    // Hiding archived Cards' Tasks needs one status Get per distinct Card
    // on the page (here all 12 share myCard); downstream counting stays off.
    assert.strictEqual(boundedPage.reads.cardGets.length, 1, 'downstream=false allows only archived-status Card Gets');
    assert.ok(
      boundedPage.reads.cardGets.every((entry) => {
        const key = entry.input.Key as { PK?: string } | undefined;
        return key?.PK === `CARD#${myCard.id}`;
      }),
      'archived-status Gets touch only Cards on the emitted page',
    );

    const rowsScanned = boundedPage.reads.openQueue.reduce((sum, q) => sum + q.rows, 0);
    assert.ok(rowsScanned <= 20, `expected bounded scan <= 20 rows for limit=12, got ${rowsScanned}`);
    assert.ok(boundedPage.reads.gets.length <= 12, `expected prerequisite Gets <= 12 (limit), got ${boundedPage.reads.gets.length}`);
    assert.strictEqual(boundedPage.reads.openQueue.length, 1, 'overdue segment filled limit so waiting/today segments were not even queried');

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

  it('migrates pre-existing old Orin Tasks with missing openQueue keys via GSI-Status without any business edit', async () => {
    const legacyId = 'legacy-orin-untouched-task';
    const legacyUpdatedAt = '2026-11-01T10:15:30.000Z';
    const legacyHistory = [{ id: 'hist-1', taskId: legacyId, action: 'created', createdAt: legacyUpdatedAt }];

    // Seed directly into TABLE_TASKS via rawClient (bypassing stampTaskWrite),
    // reproducing an old open Task written before GSI-OpenQueue existed.
    await rawClient.send(new PutCommand({
      TableName: TABLE_TASKS,
      Item: {
        PK: `TASK#${legacyId}`,
        SK: `TASK#${legacyId}`,
        id: legacyId,
        version: 19,
        status: 'todo',
        date: addDays(today, -14),
        assigneeId: 'legacy-orin',
        description: 'Untouched pre-rollout Orin task',
        createdAt: legacyUpdatedAt,
        updatedAt: legacyUpdatedAt,
        taskHistory: legacyHistory,
      },
    }));

    const beforeMigration = await ready({ owner: 'me' }, 'legacy-orin');
    assert.strictEqual(
      beforeMigration.body.tasks.some((t) => t.id === legacyId),
      false,
      'sparse GSI-OpenQueue cannot see a pre-existing row missing openQueuePK/openQueueSK',
    );

    // Run bounded, resumable, version-guarded key-only population over GSI-Status.
    let migCursor: string | undefined;
    do {
      const report = await populateTaskOpenQueueKeys(rawClient, {
        apply: true,
        pageLimit: 25,
        maxPages: 2,
        cursor: migCursor,
      });
      migCursor = report.nextCursor ?? undefined;
    } while (migCursor);

    const afterMigration = await ready({ owner: 'me' }, 'legacy-orin');
    assert.deepStrictEqual(afterMigration.body.tasks.map((t) => t.id), [legacyId]);

    const storedAfter = (await rawClient.send(new GetCommand({
      TableName: TABLE_TASKS,
      Key: { PK: `TASK#${legacyId}`, SK: `TASK#${legacyId}` },
    }))).Item!;
    assert.strictEqual(storedAfter.version, 19, 'version untouched (zero business edit)');
    assert.strictEqual(storedAfter.updatedAt, legacyUpdatedAt, 'updatedAt untouched');
    assert.deepStrictEqual(storedAfter.taskHistory, legacyHistory, 'taskHistory untouched');
  });

  it('enforces per-request candidate and prerequisite-read budgets across large blocked/unavailable prefixes with honest Orin-first continuation', async () => {
    const budgetActor = 'budget-orin';
    const budgetPeer = 'budget-peer';
    const card = await newCard('Adversarial blocked and unavailable prefix');

    // First verify output limit is NOT treated as an input read budget:
    // 15 blocked tasks + 15 capability-unavailable tasks before 1 eligible task
    // must still resolve and return that 1 eligible task in a single limit=1 request!
    for (let i = 0; i < 15; i += 1) {
      const blocker = await newTask({
        id: `small-prefix-blocker-${String(i).padStart(3, '0')}`,
        description: `small blocker ${i}`,
        cardId: card.id,
        date: addDays(today, -25),
        assigneeId: budgetPeer,
      });
      await newTask({
        id: `a-small-blocked-${String(i).padStart(3, '0')}`,
        description: `small blocked ${i}`,
        cardId: card.id,
        date: addDays(today, -20),
        assigneeId: 'small-prefix-actor',
        requires: ['gmail'],
        dependsOn: [blocker.id],
      });
      await newTask({
        id: `b-small-unavail-${String(i).padStart(3, '0')}`,
        description: `small unavailable ${i}`,
        cardId: card.id,
        date: addDays(today, -19),
        assigneeId: 'small-prefix-actor',
        requires: ['luma'],
      });
    }
    const afterSmallPrefix = await newTask({
      id: 'c-small-eligible',
      description: 'eligible after 30 blocked/unavailable candidates',
      date: addDays(today, -18),
      assigneeId: 'small-prefix-actor',
      requires: ['gmail'],
    });
    const oneShotLimitOne = await ready({ owner: 'me', canDo: 'gmail', limit: '1', downstream: 'false' }, 'small-prefix-actor');
    assert.deepStrictEqual(
      oneShotLimitOne.body.tasks.map((t) => t.id),
      [afterSmallPrefix.id],
      'limit=1 uses the backend input read budget rather than stopping after 1 candidate',
    );
    assert.strictEqual(oneShotLimitOne.body.hasMore, false);

    // Now build a LARGE prefix exceeding BOTH READY_PREREQUISITE_READ_BUDGET (64)
    // and READY_CANDIDATE_READ_BUDGET (128):
    // - 90 due Orin tasks each blocked on its own distinct open prerequisite
    // - 150 due Orin tasks lacking caller capability (`requires: ['luma']` vs `canDo: 'gmail'`)
    // - 1 eligible due Orin task (`z-orin-eligible`)
    // - 140 due teammate tasks lacking caller capability + 1 eligible teammate task (`z-peer-eligible`)
    for (let i = 0; i < 90; i += 1) {
      const openPrereq = await newTask({
        id: `adv-prereq-${String(i).padStart(3, '0')}`,
        description: `open prereq ${i}`,
        cardId: card.id,
        date: tomorrow, // future so openPrereq itself is not in the due slice
        assigneeId: budgetPeer,
      });
      await newTask({
        id: `a-adv-blocked-${String(i).padStart(3, '0')}`,
        description: `blocked due ${i}`,
        cardId: card.id,
        date: addDays(today, -15),
        assigneeId: budgetActor,
        requires: ['gmail'],
        dependsOn: [openPrereq.id],
      });
    }
    for (let i = 0; i < 150; i += 1) {
      await newTask({
        id: `b-adv-unavail-${String(i).padStart(3, '0')}`,
        description: `unavailable due ${i}`,
        date: addDays(today, -14),
        assigneeId: budgetActor,
        requires: ['luma'],
      });
    }
    const orinEligible = await newTask({
      id: 'z-orin-eligible',
      description: 'Orin eligible after 240 blocked/unavailable tasks',
      date: addDays(today, -2),
      assigneeId: budgetActor,
      requires: ['gmail'],
    });
    for (let i = 0; i < 140; i += 1) {
      await newTask({
        id: `a-peer-unavail-${String(i).padStart(3, '0')}`,
        description: `peer unavailable ${i}`,
        date: addDays(today, -10),
        assigneeId: budgetPeer,
        requires: ['luma'],
      });
    }
    const peerEligible = await newTask({
      id: 'z-peer-eligible',
      description: 'Teammate eligible after Orin and peer unavailable prefix',
      date: addDays(today, -1),
      assigneeId: budgetPeer,
      requires: ['gmail'],
    });

    // Even when requesting limit=200 (max collection limit), a single request must
    // NEVER exceed READY_CANDIDATE_READ_BUDGET or READY_PREREQUISITE_READ_BUDGET!
    const largeLimitFirst = await ready(
      { owner: 'me', canDo: 'gmail', limit: '200', downstream: 'false' },
      budgetActor,
    );
    assert.strictEqual(largeLimitFirst.body.tasks.length, 0, 'first bounded window contains only blocked prefix');
    assert.strictEqual(largeLimitFirst.body.hasMore, true, 'honest continuation when zero rows emitted');
    assert.ok(largeLimitFirst.body.nextCursor, 'cursor preserved past examined blocked prefix');
    assert.ok(
      largeLimitFirst.reads.openQueue.reduce((sum, q) => sum + q.rows, 0) <= READY_CANDIDATE_READ_BUDGET,
      'candidate reads strictly bounded even for limit=200',
    );
    assert.strictEqual(
      largeLimitFirst.reads.allPrereqGets.length,
      READY_PREREQUISITE_READ_BUDGET,
      'prerequisite Gets capped strictly at READY_PREREQUISITE_READ_BUDGET',
    );

    // Now walk the full default owner-first listing (Orin + teammates, limit=1)
    // across continuation cursors, asserting the per-request budgets on EVERY page
    // and verifying Orin-first order (`z-orin-eligible` then `z-peer-eligible`)!
    const collectedIds: string[] = [];
    const collectedMineFlags: boolean[] = [];
    let cursor: string | undefined;
    let requests = 0;
    let zeroRowPages = 0;
    do {
      requests += 1;
      assert.ok(requests <= 20, `expected bounded page count, hit ${requests}`);
      const page = await ready(
        {
          owner: 'team', // restrict to team test directory? Wait: use default owner-first with requires=gmail!
        },
        budgetActor,
      );
      void page;
      break;
    } while (false);

    // Use a unique required capability tag ('youtube') or dedicated owner/default scope:
    // Note other tests added ready tasks for 'valeria'/'unassigned' without `requires`,
    // which match `canDo=gmail` (`within: ['gmail']`), whereas `requires: 'gmail'` (`anyOf: ['gmail']`)
    // isolates tasks requiring gmail ( plus `filter-orin`'s 1 gmail task from a later test if run after,
    // which runs AFTER this `it()`!).
    cursor = undefined;
    requests = 0;
    zeroRowPages = 0;
    do {
      requests += 1;
      assert.ok(requests <= 20, `expected bounded continuation, hit ${requests}`);
      const page = await ready(
        {
          canDo: 'gmail',
          requires: 'gmail',
          limit: '1',
          downstream: 'false',
          ...(cursor ? { cursor } : {}),
        },
        budgetActor,
      );
      const candidateRows = page.reads.openQueue.reduce((sum, q) => sum + q.rows, 0);
      const prereqGets = page.reads.allPrereqGets.length;
      assert.ok(
        candidateRows <= READY_CANDIDATE_READ_BUDGET,
        `page ${requests} scanned ${candidateRows} candidate rows > budget ${READY_CANDIDATE_READ_BUDGET}`,
      );
      assert.ok(
        prereqGets <= READY_PREREQUISITE_READ_BUDGET,
        `page ${requests} performed ${prereqGets} prerequisite Gets > budget ${READY_PREREQUISITE_READ_BUDGET}`,
      );
      if (page.body.tasks.length === 0) {
        zeroRowPages += 1;
        if (page.body.hasMore) assert.ok(page.body.nextCursor, 'zero-row budget page must carry nextCursor');
      }
      for (const task of page.body.tasks) {
        assert.strictEqual(collectedIds.includes(task.id), false, `duplicate task ${task.id}`);
        collectedIds.push(task.id);
        collectedMineFlags.push(task.mine);
      }
      cursor = page.body.nextCursor;
      assert.strictEqual(page.body.hasMore, Boolean(cursor));
    } while (cursor);

    assert.ok(zeroRowPages >= 2, `expected multiple zero-row bounded prefix pages, got ${zeroRowPages}`);
    // budgetActor's task MUST come first (`mine: true`), followed by teammates' (`mine: false`)!
    assert.strictEqual(collectedIds[0], orinEligible.id, 'Orin eligible task comes first after Orin prefix');
    assert.strictEqual(collectedMineFlags[0], true);
    assert.ok(collectedIds.includes(peerEligible.id), 'teammate eligible task is reached after teammate prefix');
    assert.ok(
      collectedIds.indexOf(orinEligible.id) < collectedIds.indexOf(peerEligible.id),
      'Orin-first ordering holds across multi-page budget continuations',
    );
  });

  it('preserves Phase-1 owner-discovery cursor progress when distinct open owners exceed READY_CANDIDATE_READ_BUDGET', async () => {
    const actor = 'many-owners-orin';
    const totalExtraOwners = READY_CANDIDATE_READ_BUDGET + 36; // 164 > 128 budget
    const card = await newCard('Many open owners continuation');

    const sharedOpenBlocker = await newTask({
      id: 'many-owners-open-blocker',
      description: 'open blocker for due blocked cohort owners',
      cardId: card.id,
      date: tomorrow,
      assigneeId: 'many-owners-peer-000',
      requires: ['slack'],
    });

    const callerReady = await newTask({
      id: 'many-owners-caller-ready',
      description: 'Orin ready before 164 open owners',
      date: yesterday,
      assigneeId: actor,
      requires: ['slack'],
    });

    const expectedTeammateIds: string[] = [];
    // Seed 164 distinct open owner tokens (> READY_CANDIDATE_READ_BUDGET = 128):
    // - most have future-only open tasks, capability-mismatched due tasks, or due blocked tasks;
    // - owners at indices 5, 73, 129, and 163 have ready tasks requiring 'slack'.
    const readyOwnerIndices = new Set([5, 73, READY_CANDIDATE_READ_BUDGET + 1, totalExtraOwners - 1]);
    for (let i = 0; i < totalExtraOwners; i += 1) {
      const ownerId = `zz-many-owner-${String(i).padStart(3, '0')}`;
      if (readyOwnerIndices.has(i)) {
        const readyTask = await newTask({
          id: `many-owners-ready-${String(i).padStart(3, '0')}`,
          description: `ready task for ${ownerId}`,
          date: i % 2 === 0 ? today : yesterday,
          assigneeId: ownerId,
          requires: ['slack'],
        });
        expectedTeammateIds.push(readyTask.id);
      } else if (i % 3 === 0) {
        // Future-only open task: present in GSI-OpenQueue, provably outside due slices.
        await newTask({
          id: `many-owners-future-${String(i).padStart(3, '0')}`,
          description: `future task for ${ownerId}`,
          date: addDays(today, 5),
          assigneeId: ownerId,
          requires: ['slack'],
        });
      } else if (i % 3 === 1) {
        // Due capability-unavailable task.
        await newTask({
          id: `many-owners-unavail-${String(i).padStart(3, '0')}`,
          description: `unavailable task for ${ownerId}`,
          date: yesterday,
          assigneeId: ownerId,
          requires: ['youtube'],
        });
      } else {
        // Due blocked task.
        await newTask({
          id: `many-owners-blocked-${String(i).padStart(3, '0')}`,
          description: `blocked task for ${ownerId}`,
          cardId: card.id,
          date: yesterday,
          assigneeId: ownerId,
          requires: ['slack'],
          dependsOn: [sharedOpenBlocker.id],
        });
      }
    }

    assert.ok(READY_OWNER_COHORT_SIZE < READY_CANDIDATE_READ_BUDGET);

    const seenCursors = new Set<string>();
    const collected: ReadyRow[] = [];
    let cursor: string | undefined;
    let pages = 0;
    let prevCohortStart = '';
    let resumedAfterRootPages = 0;

    do {
      pages += 1;
      assert.ok(pages <= 25, `expected bounded continuation without cursor replay, hit ${pages} pages`);
      const res = await ready(
        {
          canDo: 'slack',
          requires: 'slack',
          limit: '2',
          downstream: 'false',
          ...(cursor ? { cursor } : {}),
        },
        actor,
      );

      const candidateRows = res.reads.openQueue.reduce((sum, q) => sum + q.rows, 0);
      assert.ok(
        candidateRows <= READY_CANDIDATE_READ_BUDGET,
        `page ${pages} scanned ${candidateRows} candidate rows > ${READY_CANDIDATE_READ_BUDGET}`,
      );
      assert.ok(
        res.reads.allPrereqGets.length <= READY_PREREQUISITE_READ_BUDGET,
        `page ${pages} made ${res.reads.allPrereqGets.length} prereq Gets > ${READY_PREREQUISITE_READ_BUDGET}`,
      );
      assert.ok(
        res.reads.openQueue.length <= READY_QUERY_BUDGET,
        `page ${pages} issued ${res.reads.openQueue.length} GSI-OpenQueue queries > ${READY_QUERY_BUDGET}`,
      );

      const firstDiscoveryQuery = res.reads.openQueue.find(
        (q) => q.input.ProjectionExpression === 'openQueueSK' && q.input.Limit === 1,
      );
      if (firstDiscoveryQuery) {
        const vals = (firstDiscoveryQuery.input.ExpressionAttributeValues || {}) as Record<string, string>;
        const cohortStart = vals[':after'] || '';
        assert.ok(
          cohortStart >= prevCohortStart,
          `page ${pages} regressed owner discovery from ${JSON.stringify(prevCohortStart)} to ${JSON.stringify(cohortStart)}`,
        );
        prevCohortStart = cohortStart;
        if (cohortStart > '') resumedAfterRootPages += 1;
      }

      for (const task of res.body.tasks) {
        assert.strictEqual(collected.some((t) => t.id === task.id), false, `duplicate task ${task.id}`);
        collected.push(task);
      }

      if (res.body.nextCursor) {
        assert.strictEqual(
          seenCursors.has(res.body.nextCursor),
          false,
          `cursor replayed on page ${pages}`,
        );
        seenCursors.add(res.body.nextCursor);
      }
      cursor = res.body.nextCursor;
      assert.strictEqual(res.body.hasMore, Boolean(cursor));
    } while (cursor);

    assert.ok(
      resumedAfterRootPages >= 3,
      `expected multiple continuations resuming past root cohort, got ${resumedAfterRootPages}`,
    );
    assert.strictEqual(collected[0]?.id, callerReady.id, 'Orin ready task comes first');
    assert.strictEqual(collected[0]?.mine, true);
    assert.ok(collected.slice(1).every((t) => !t.mine), 'all subsequent tasks belong to teammates');
    assert.deepStrictEqual(
      collected.slice(1).map((t) => t.id).sort(),
      [...expectedTeammateIds].sort(),
      'every ready teammate task across >128 distinct open owners is returned without omission',
    );

    // Also verify when caller has zero open tasks of their own (so page 1 enters
    // Phase 1 directly at after=''): continuation still progresses cleanly across
    // all >128 open owners and finds every ready teammate task including callerReady.
    const emptyCallerRows = await readyAll(
      { canDo: 'slack', requires: 'slack', downstream: 'false' },
      'empty-caller-orin',
    );
    assert.ok(emptyCallerRows.every((t) => !t.mine));
    assert.deepStrictEqual(
      emptyCallerRows.map((t) => t.id).sort(),
      [callerReady.id, ...expectedTeammateIds].sort(),
      'empty caller drains Phase 1 across >128 open owners without cursor stall',
    );
  });

  it('keeps GSI-OpenQueue current across Task status, owner, date and follow-up updates', async () => {
    const task = await newTask({ description: 'mutable lifecycle', date: tomorrow, assigneeId: 'other-owner' });
    assert.strictEqual((await ready({ owner: 'me' }, 'lifecycle-user')).body.tasks.length, 0);

    const assigned = await updateTask(await db(), task.id, {
      expectedVersion: task.version,
      patch: { assigneeId: 'lifecycle-user', date: today },
    });
    assert.deepStrictEqual((await ready({ owner: 'me' }, 'lifecycle-user')).body.tasks.map((t) => t.id), [task.id]);

    const parked = await updateTask(await db(), task.id, {
      expectedVersion: assigned.version,
      patch: { status: 'waiting', waitingFor: 'Client', followUpAt: tomorrow, comment: 'asked' },
    });
    const whileParked = await ready({ owner: 'me' }, 'lifecycle-user');
    assert.deepStrictEqual(whileParked.body.tasks, []);
    assert.strictEqual(whileParked.reads.openQueue.reduce((sum, q) => sum + q.rows, 0), 0, 'future wait is outside due slice');

    const dueWait = await updateTask(await db(), task.id, {
      expectedVersion: parked.version,
      patch: { followUpAt: yesterday },
    });
    assert.deepStrictEqual((await ready({ owner: 'me' }, 'lifecycle-user')).body.tasks.map((t) => t.id), [task.id]);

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
    for (const query of [
      { browser: 'sometimes' },
      { canDo: 'not an id!' },
      { limit: '0' },
      { downstream: 'maybe' },
      { status: 'done' },
      { status: 'skipped' },
      { status: 'invalid' },
    ]) {
      const refused = await handleReadyTasksRoute({
        httpMethod: 'GET', path: '/api/tasks/ready', queryStringParameters: query, headers: { 'x-user-id': 'orin' },
      }, await db());
      assert.strictEqual(refused.statusCode, 400, JSON.stringify(query));
    }
  });

  it('honors indexed status=todo (skipping parked waiting slices before limit without mutating them) and retains status=waiting across long nonactionable waits', async () => {
    const actor = 'status-lane-orin';
    const peer = 'status-lane-peer';

    const overdueTodos: Task[] = [];
    for (let i = 0; i < 2; i += 1) {
      overdueTodos.push(await newTask({
        id: `sl-overdue-todo-${i}`,
        description: `overdue todo ${i}`,
        date: yesterday,
        assigneeId: actor,
        requires: ['gmail'],
      }));
    }

    // 145 nonactionable due waiting rows (exceeding READY_CANDIDATE_READ_BUDGET = 128)
    // sitting in seg 1 (`F`) + 10 undated nonactionable waiting rows in seg 3 (`U`),
    // plus 4 actionable due follow-up checks in seg 1 (`F`).
    let sampleWaiting: Task | null = null;
    for (let i = 0; i < 145; i += 1) {
      const parked = await newTask({
        id: `a-sl-wait-nonactionable-${String(i).padStart(3, '0')}`,
        description: `waiting on counterpart ${i}`,
        date: addDays(today, -15),
        status: 'waiting',
        waitingFor: 'Alexey',
        followUpAt: yesterday,
        comment: 'Waiting on explicit owner decision',
        assigneeId: actor,
        requires: ['luma'], // nonactionable for `canDo=gmail`, yet due in seg 1 when canDo is unrestricted
      });
      if (i === 0) sampleWaiting = parked;
    }
    for (let i = 0; i < 10; i += 1) {
      await newTask({
        id: `a-sl-wait-undated-${String(i).padStart(2, '0')}`,
        description: `undated wait ${i}`,
        date: addDays(today, -12),
        status: 'waiting',
        waitingFor: 'Counterpart',
        comment: 'Undated wait',
        assigneeId: actor,
        requires: ['luma'],
      });
    }
    const actionableFollowUps: Task[] = [];
    for (let i = 0; i < 4; i += 1) {
      actionableFollowUps.push(await newTask({
        id: `z-sl-wait-actionable-${i}`,
        description: `due follow-up check ${i}`,
        date: addDays(today, -10),
        status: 'waiting',
        waitingFor: 'Sponsor',
        followUpAt: yesterday,
        comment: 'Check inbox for reply',
        assigneeId: actor,
        requires: ['gmail'],
      }));
    }

    const todayTodos: Task[] = [];
    for (let i = 0; i < 7; i += 1) {
      todayTodos.push(await newTask({
        id: `sl-today-todo-${i}`,
        description: `today todo ${i}`,
        date: today,
        assigneeId: actor,
        requires: ['gmail'],
      }));
    }

    const peerTodo = await newTask({
      id: 'sl-peer-todo',
      description: 'teammate ready todo',
      date: yesterday,
      assigneeId: peer,
      requires: ['gmail'],
    });
    await newTask({
      id: 'sl-peer-waiting',
      description: 'teammate waiting row',
      date: addDays(today, -8),
      status: 'waiting',
      waitingFor: 'Guest',
      followUpAt: yesterday,
      comment: 'Waiting on guest',
      assigneeId: peer,
      requires: ['gmail'],
    });

    // 1) `status=todo` (even WITHOUT `canDo`, so all 159 due waiting rows would
    // otherwise dominate the first 20 pages of limit=8!) must query ONLY `|T|`
    // slices, read ZERO waiting rows, fill page 1 with overdue + today todos,
    // page cleanly to the end, and never reopen, mutate or count waiting rows.
    const todoPaged: ReadyRow[] = [];
    let todoCursor: string | undefined;
    let todoPages = 0;
    let firstTodoCursor = '';
    do {
      todoPages += 1;
      assert.ok(todoPages <= 5);
      const page = await ready(
        {
          owner: 'me',
          status: 'todo',
          limit: '4',
          downstream: 'false',
          ...(todoCursor ? { cursor: todoCursor } : {}),
        },
        actor,
      );
      if (todoPages === 1) {
        assert.deepStrictEqual(
          page.body.tasks.map((t) => t.id),
          [overdueTodos[0].id, overdueTodos[1].id, todayTodos[0].id, todayTodos[1].id],
          'page 1 skips all 159 due waiting rows before the page limit and bridges overdue + today todos',
        );
        assert.deepStrictEqual(page.body.counts, { returned: 4, mine: 4, others: 0 });
        firstTodoCursor = page.body.nextCursor || '';
        assert.ok(firstTodoCursor);
      }
      assert.ok(
        page.reads.openQueue.every((q) => {
          const vals = q.input.ExpressionAttributeValues as Record<string, string>;
          return vals[':start']?.includes('|T|') && vals[':end']?.includes('|T|');
        }),
        'status=todo queries strictly |T| index slices (never |F| or |U|)',
      );
      const scanned = page.reads.openQueue.flatMap((q) => q.items);
      assert.ok(scanned.every((item) => item.status === 'todo'), 'zero waiting rows read from GSI-OpenQueue');
      todoPaged.push(...page.body.tasks);
      todoCursor = page.body.nextCursor;
    } while (todoCursor);

    assert.strictEqual(todoPages, 3);
    assert.deepStrictEqual(
      todoPaged.map((t) => t.id),
      [...overdueTodos.map((t) => t.id), ...todayTodos.map((t) => t.id)],
    );

    // Cursor from `status=todo` cannot be replayed against `status=waiting` or unfiltered ready.
    const crossStatus = await handleReadyTasksRoute({
      httpMethod: 'GET',
      path: '/api/tasks/ready',
      queryStringParameters: { owner: 'me', status: 'waiting', limit: '4', cursor: firstTodoCursor },
      headers: { 'x-user-id': actor },
    }, await db());
    assert.strictEqual(crossStatus.statusCode, 400);

    // Verify waiting records were not reopened or mutated.
    const untouchedWaiting = (await rawClient.send(new GetCommand({
      TableName: TABLE_TASKS,
      Key: { PK: `TASK#${sampleWaiting!.id}`, SK: `TASK#${sampleWaiting!.id}` },
    }))).Item!;
    assert.strictEqual(untouchedWaiting.status, 'waiting');
    assert.strictEqual(untouchedWaiting.version, sampleWaiting!.version);

    // 2) `status=waiting` retains the explicit indexed path for due follow-up checks,
    // and pages cleanly across the >128 nonactionable waiting prefix (`requires: luma`
    // vs `canDo: gmail`) without exceeding candidate budgets or reading `|T|` slices.
    const waitingCollected: ReadyRow[] = [];
    let waitCursor: string | undefined;
    let waitPages = 0;
    let sawZeroRowWaitWindow = false;
    do {
      waitPages += 1;
      assert.ok(waitPages <= 8);
      const page = await ready(
        {
          owner: 'me',
          status: 'waiting',
          canDo: 'gmail',
          limit: '3',
          downstream: 'false',
          ...(waitCursor ? { cursor: waitCursor } : {}),
        },
        actor,
      );
      const candidateRows = page.reads.openQueue.reduce((sum, q) => sum + q.rows, 0);
      assert.ok(candidateRows <= READY_CANDIDATE_READ_BUDGET);
      assert.ok(
        page.reads.openQueue.every((q) => {
          const vals = q.input.ExpressionAttributeValues as Record<string, string>;
          return (vals[':start']?.includes('|F|') || vals[':start']?.includes('|U|'));
        }),
        'status=waiting queries strictly |F| and |U| slices (never |T|)',
      );
      if (page.body.tasks.length === 0) {
        sawZeroRowWaitWindow = true;
        assert.strictEqual(page.body.hasMore, true);
      }
      waitingCollected.push(...page.body.tasks);
      waitCursor = page.body.nextCursor;
    } while (waitCursor);

    assert.strictEqual(sawZeroRowWaitWindow, true, 'long nonactionable waiting prefix emits honest zero-row continuation cursor');
    assert.deepStrictEqual(
      waitingCollected.map((t) => t.id),
      actionableFollowUps.map((t) => t.id),
      'all actionable due follow-up checks are reached after long nonactionable waiting prefix',
    );

    // 3) Unfiltered owner=me with canDo=gmail also continues past the 145+10
    // nonactionable waits to reach today's todos in exact segment order.
    const combinedAll = await readyAll(
      { owner: 'me', canDo: 'gmail', limit: '5', downstream: 'false' },
      actor,
    );
    assert.deepStrictEqual(
      combinedAll.map((t) => t.id),
      [
        ...overdueTodos.map((t) => t.id),
        ...actionableFollowUps.map((t) => t.id),
        ...todayTodos.map((t) => t.id),
      ],
    );

    // 4) Default owner-first `status=todo` puts Orin's todos first and teammates' todos second, excluding teammate waiting rows.
    const ownerFirstTodos = await readyAll(
      { status: 'todo', canDo: 'gmail', requires: 'gmail', downstream: 'false' },
      actor,
    );
    assert.ok(ownerFirstTodos.every((t) => t.status === 'todo'));
    assert.strictEqual(ownerFirstTodos[0]?.mine, true);
    assert.ok(ownerFirstTodos.some((t) => t.id === peerTodo.id && !t.mine));
    assert.strictEqual(ownerFirstTodos.some((t) => t.id === 'sl-peer-waiting'), false);
  });

  it('agrees with the web queue about what is deferred and when it needs action', async () => {
    const attentionUrl = pathToFileURL(
      path.resolve(__dirname, '../../frontend/src/core/task-attention.js'),
    ).href;
    const web = await import(attentionUrl) as {
      isTaskDeferred: (task: object, today: string, nowMs: number) => boolean;
      taskAttentionDate: (task: object) => string;
    };
    const now = new Date();
    const lateEvening = new Date(`${today}T23:30:00.000Z`);
    const tasks: Task[] = [
      { id: 'plain', version: 1, description: '', date: today, status: 'todo' },
      { id: 'snoozed', version: 1, description: '', date: yesterday, status: 'todo', snoozedUntil: tomorrow },
      { id: 'snooze-due', version: 1, description: '', date: yesterday, status: 'todo', snoozedUntil: today },
      { id: 'wait-later', version: 1, description: '', date: yesterday, status: 'waiting', followUpAt: tomorrow },
      { id: 'wait-due', version: 1, description: '', date: yesterday, status: 'waiting', followUpAt: today },
      { id: 'wait-stamp', version: 1, description: '', date: yesterday, status: 'waiting', followUpAt: lateEvening.toISOString() },
      { id: 'wait-open', version: 1, description: '', date: yesterday, status: 'waiting' },
      { id: 'timed-later', version: 1, description: '', date: today, status: 'todo', notBeforeAt: new Date(now.getTime() + 60_000).toISOString() },
      { id: 'timed-now', version: 1, description: '', date: today, status: 'todo', notBeforeAt: new Date(now.getTime() - 60_000).toISOString() },
    ];
    for (const task of tasks) {
      assert.strictEqual(
        isTaskDeferred(task, today, now.getTime()),
        web.isTaskDeferred(task, today, now.getTime()),
        task.id,
      );
      assert.strictEqual(taskAttentionDay(task), web.taskAttentionDate(task), task.id);
    }
  });
});
