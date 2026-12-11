import { after, describe, it } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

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

describe('task open-queue index stamp in the deployed bundle', () => {
  const directory = mkdtempSync(join(tmpdir(), 'task-open-queue-index-'));
  after(() => rmSync(directory, { recursive: true, force: true }));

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
});
