import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';

import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_TASKS } from '../src/db/tableNames';
import {
  countOpenQueueIndexRows,
  populateTaskOpenQueueKeys,
} from '../src/db/taskOpenQueueIndex';

/**
 * Prove in an esbuild CJS bundle (matching the deployed Lambda artifact) that
 * `stampTaskWrite` stamps open `TASK#` writes, omits closed `TASK#` writes, and
 * leaves `RECURRING#` rows untouched even after esbuild renames SDK command
 * classes.
 */
const PROBE = `
import { BatchWriteCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { stampTaskWrite } from './src/db/taskOpenQueueIndex';
import { TABLE_TASKS } from './src/db/tableNames';

const table = TABLE_TASKS;
const commands = {
  putTodo: new PutCommand({
    TableName: table,
    Item: { PK: 'TASK#t1', SK: 'TASK#t1', id: 't1', status: 'todo', date: '2026-12-10', assigneeId: 'orin' },
  }),
  putDone: new PutCommand({
    TableName: table,
    Item: { PK: 'TASK#t2', SK: 'TASK#t2', id: 't2', status: 'done', date: '2026-12-10', assigneeId: 'orin', openQueuePK: 'OPEN', openQueueSK: 'stale' },
  }),
  putRecurring: new PutCommand({
    TableName: table,
    Item: { PK: 'RECURRING#r1', SK: 'RECURRING#r1', id: 'r1', status: 'todo', date: '2026-12-10' },
  }),
  transactWaiting: new TransactWriteCommand({
    TransactItems: [{
      Put: {
        TableName: table,
        Item: { PK: 'TASK#t3', SK: 'TASK#t3', id: 't3', status: 'waiting', date: '2026-10-01', followUpAt: '2026-12-11', waitingFor: 'Sponsor', assigneeId: 'orin' },
      },
    }],
  }),
  batchUnassigned: new BatchWriteCommand({
    RequestItems: {
      [table]: [{
        PutRequest: {
          Item: { PK: 'TASK#t4', SK: 'TASK#t4', id: 't4', status: 'todo', date: '2026-12-11' },
        },
      }],
    },
  }),
};

const counts = Object.fromEntries(
  Object.entries(commands).map(([key, command]) => [key, stampTaskWrite(command)]),
);

console.log(JSON.stringify({
  names: Object.fromEntries(Object.entries(commands).map(([key, command]) => [key, command.constructor.name])),
  counts,
  todo: { pk: commands.putTodo.input.Item.openQueuePK, sk: commands.putTodo.input.Item.openQueueSK },
  doneHasKeys: 'openQueuePK' in commands.putDone.input.Item || 'openQueueSK' in commands.putDone.input.Item,
  recurringHasKeys: 'openQueuePK' in commands.putRecurring.input.Item || 'openQueueSK' in commands.putRecurring.input.Item,
  waiting: {
    pk: commands.transactWaiting.input.TransactItems[0].Put.Item.openQueuePK,
    sk: commands.transactWaiting.input.TransactItems[0].Put.Item.openQueueSK,
  },
  unassigned: {
    pk: commands.batchUnassigned.input.RequestItems[table][0].PutRequest.Item.openQueuePK,
    sk: commands.batchUnassigned.input.RequestItems[table][0].PutRequest.Item.openQueueSK,
  },
}));
`;

describe('task open-queue index stamp and bounded GSI-Status backfill', () => {
  const directory = mkdtempSync(join(tmpdir(), 'task-open-queue-index-'));
  let port = 0;
  let rawClient: DynamoDBDocumentClient;

  before(async () => {
    port = await startLocal();
    const client = await getClient(port);
    await createTables(client);
    rawClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      region: 'eu-west-1',
      endpoint: `http://localhost:${port}`,
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }));
  });

  after(async () => {
    rmSync(directory, { recursive: true, force: true });
    await stopLocal();
  });

  it('stamps open TASK# writes and omits closed/non-task rows after bundler class renaming', async () => {
    const bundle = join(directory, 'probe.cjs');
    await build({
      stdin: { contents: PROBE, resolveDir: resolve(__dirname, '..'), loader: 'ts' },
      bundle: true,
      format: 'cjs',
      platform: 'node',
      target: 'node24',
      outfile: bundle,
      logLevel: 'silent',
    });
    const run = spawnSync(process.execPath, [bundle], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);

    const result = JSON.parse(run.stdout);
    assert.deepEqual(
      result.counts,
      { putTodo: 1, putDone: 0, putRecurring: 0, transactWaiting: 1, batchUnassigned: 1 },
      `command classes in the bundle: ${JSON.stringify(result.names)}`,
    );
    assert.deepEqual(result.todo, { pk: 'OPEN', sk: 'u:orin|T|2026-12-10|t1' });
    assert.equal(result.doneHasKeys, false);
    assert.equal(result.recurringHasKeys, false);
    assert.deepEqual(result.waiting, { pk: 'OPEN', sk: 'u:orin|F|2026-12-11|t3' });
    assert.deepEqual(result.unassigned, { pk: 'OPEN', sk: '_|T|2026-12-11|t4' });
  });

  it('populates pre-existing open Tasks via bounded resumable GSI-Status pages without scanning or mutating business fields', async () => {
    // Seed raw pre-existing records without openQueuePK/openQueueSK (bypassing stampTaskWrite).
    const originalUpdatedAt = '2026-11-15T08:00:00.000Z';
    const originalHistory = [{ id: 'h-orig', taskId: 'legacy-todo-1', action: 'created', createdAt: originalUpdatedAt }];
    await rawClient.send(new PutCommand({
      TableName: TABLE_TASKS,
      Item: {
        PK: 'TASK#legacy-todo-1',
        SK: 'TASK#legacy-todo-1',
        id: 'legacy-todo-1',
        version: 7,
        status: 'todo',
        date: '2026-11-20',
        assigneeId: 'orin',
        description: 'Legacy Orin todo without index keys',
        createdAt: originalUpdatedAt,
        updatedAt: originalUpdatedAt,
        taskHistory: originalHistory,
      },
    }));
    await rawClient.send(new PutCommand({
      TableName: TABLE_TASKS,
      Item: {
        PK: 'TASK#legacy-todo-2',
        SK: 'TASK#legacy-todo-2',
        id: 'legacy-todo-2',
        version: 3,
        status: 'todo',
        date: '2026-12-01',
        assigneeId: 'valeria',
        description: 'Legacy teammate todo',
        createdAt: originalUpdatedAt,
        updatedAt: originalUpdatedAt,
        taskHistory: [],
      },
    }));
    await rawClient.send(new PutCommand({
      TableName: TABLE_TASKS,
      Item: {
        PK: 'TASK#legacy-wait-1',
        SK: 'TASK#legacy-wait-1',
        id: 'legacy-wait-1',
        version: 12,
        status: 'waiting',
        date: '2026-10-10',
        waitingFor: 'Sponsor',
        followUpAt: '2026-12-05',
        assigneeId: 'orin',
        description: 'Legacy Orin waiting task',
        createdAt: originalUpdatedAt,
        updatedAt: originalUpdatedAt,
        taskHistory: originalHistory,
      },
    }));
    await rawClient.send(new PutCommand({
      TableName: TABLE_TASKS,
      Item: {
        PK: 'TASK#legacy-done-1',
        SK: 'TASK#legacy-done-1',
        id: 'legacy-done-1',
        version: 4,
        status: 'done',
        date: '2026-11-01',
        assigneeId: 'orin',
        description: 'Closed task stays unindexed',
        createdAt: originalUpdatedAt,
        updatedAt: originalUpdatedAt,
        taskHistory: [],
      },
    }));

    assert.equal(await countOpenQueueIndexRows(rawClient), 0, 'pre-existing unindexed rows are absent from GSI-OpenQueue');

    const commandsSent: object[] = [];
    const spyClient = {
      send: async (cmd: object) => {
        commandsSent.push(cmd);
        return rawClient.send(cmd as never);
      },
    } as unknown as DynamoDBDocumentClient;

    // Dry-run across bounded single-row pages first: writes nothing, never scans.
    let cursor: string | undefined;
    let dryPlanned = 0;
    do {
      const page = await populateTaskOpenQueueKeys(spyClient, { apply: false, pageLimit: 1, maxPages: 1, cursor });
      dryPlanned += page.planned;
      assert.equal(page.applied, 0);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(dryPlanned, 3);
    assert.equal(await countOpenQueueIndexRows(rawClient), 0);

    // Apply in bounded single-row pages across both status partitions.
    cursor = undefined;
    let totalApplied = 0;
    let steps = 0;
    do {
      const page = await populateTaskOpenQueueKeys(spyClient, { apply: true, pageLimit: 1, maxPages: 1, cursor });
      totalApplied += page.applied;
      steps += 1;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(totalApplied, 3);
    assert.ok(steps >= 3, 'paged resumably across todo and waiting partitions');
    assert.equal(commandsSent.some((cmd) => cmd instanceof ScanCommand), false, 'never scans TABLE_TASKS');

    // Completeness verification pass: 0 missing, 0 stale, 3 indexed.
    const verify = await populateTaskOpenQueueKeys(spyClient, { apply: false, pageLimit: 50, maxPages: 4 });
    assert.equal(verify.done, true);
    assert.equal(verify.scannedOpenTasks, 3);
    assert.equal(verify.alreadyIndexed, 3);
    assert.equal(verify.planned, 0);
    assert.equal(verify.missing, 0);
    assert.equal(verify.stale, 0);
    assert.equal(await countOpenQueueIndexRows(rawClient), 3);

    // Zero business mutation on untouched legacy Orin tasks.
    const untouchedTodo = (await rawClient.send(new GetCommand({
      TableName: TABLE_TASKS,
      Key: { PK: 'TASK#legacy-todo-1', SK: 'TASK#legacy-todo-1' },
    }))).Item!;
    assert.equal(untouchedTodo.version, 7, 'version unchanged');
    assert.equal(untouchedTodo.updatedAt, originalUpdatedAt, 'updatedAt unchanged');
    assert.deepEqual(untouchedTodo.taskHistory, originalHistory, 'taskHistory unchanged');
    assert.equal(untouchedTodo.openQueuePK, 'OPEN');
    assert.equal(untouchedTodo.openQueueSK, 'u:orin|T|2026-11-20|legacy-todo-1');

    const untouchedDone = (await rawClient.send(new GetCommand({
      TableName: TABLE_TASKS,
      Key: { PK: 'TASK#legacy-done-1', SK: 'TASK#legacy-done-1' },
    }))).Item!;
    assert.equal(untouchedDone.openQueuePK, undefined, 'closed Task stays out of sparse GSI-OpenQueue');

    await assert.rejects(
      populateTaskOpenQueueKeys(rawClient, { cursor: '!!!bad-cursor!!!' }),
      (err: any) => err?.statusCode === 400,
    );
  });
});
