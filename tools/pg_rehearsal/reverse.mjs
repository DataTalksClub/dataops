#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import {
  CreateTableCommand, DeleteTableCommand, DescribeTableCommand, DynamoDBClient,
  GetItemCommand, PutItemCommand, ScanCommand, TransactWriteItemsCommand,
} from '@aws-sdk/client-dynamodb';

const requirePg = createRequire(new URL('./canary-pg-deps/package.json', import.meta.url));
const { Client } = requirePg('pg');
const runId = randomUUID();
const table = `reverse-${runId}`;
const S = (value) => ({ S: value });
const N = (value) => ({ N: String(value) });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const snapshot = (entries) => new Map(entries.filter(([, value]) => value !== null));

function postgres() {
  for (const name of ['PGHOST', 'PGPORT', 'PGUSER', 'PGDATABASE', 'PGPASSWORD']) {
    assert(Object.hasOwn(process.env, name), `Set ${name} for the isolated PostgreSQL rehearsal`);
  }
  return new Client({
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    application_name: 'reverse-ledger-rehearsal',
  });
}

function receiver() {
  const endpoint = new URL(process.env.REVERSE_DYNAMO_ENDPOINT ?? 'http://127.0.0.1:8000');
  assert(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1' &&
    endpoint.port && endpoint.href === `http://127.0.0.1:${endpoint.port}/`,
  'REVERSE_DYNAMO_ENDPOINT must be a loopback HTTP endpoint with an explicit port');
  return new DynamoDBClient({
    endpoint: endpoint.origin,
    region: 'us-east-1',
    credentials: { accessKeyId: 'reversefixture', secretAccessKey: 'reversefixture' },
    maxAttempts: 1,
  });
}

async function transaction(db, occurrence, fn) {
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('t4_reverse.occurrence_id', $1, true)", [occurrence]);
    await fn(db);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

function fixture(source, kind, suffix, fields) {
  const id = `reverse-${runId}-${suffix}`;
  const key = `${kind}#${id}`;
  return { source, pk: key, sk: key, item: { PK: S(key), SK: S(key), id: S(id), ...fields } };
}

async function insert(db, row) {
  await db.query('INSERT INTO t4_reverse.items VALUES ($1, $2, $3, $4)',
    [row.source, row.pk, row.sk, row.item]);
}

async function update(db, row, patch) {
  const result = await db.query(
    'UPDATE t4_reverse.items SET item = item || $4 WHERE (source, pk, sk) = ($1, $2, $3)',
    [row.source, row.pk, row.sk, patch]);
  assert.equal(result.rowCount, 1);
}

async function remove(db, row) {
  const result = await db.query('DELETE FROM t4_reverse.items WHERE (source, pk, sk) = ($1, $2, $3)',
    [row.source, row.pk, row.sk]);
  assert.equal(result.rowCount, 1);
}

function itemKey({ source, pk, sk }) {
  return JSON.stringify([source, pk, sk]);
}

async function pgSnapshot(db) {
  const { rows } = await db.query('SELECT source, pk, sk, item FROM t4_reverse.items WHERE pk LIKE ANY($1)',
    [['TASK', 'CARD', 'AUDIT_EVENT'].map((kind) => `${kind}#reverse-${runId}-%`)]);
  return snapshot(rows.map((row) => [itemKey(row), row.item]));
}

async function fenceRun(db) {
  let watermark;
  await transaction(db, '', async () => {
    // At READ COMMITTED, a fresh snapshot after locking sees writers that
    // committed while the fence waited.
    await db.query('SELECT 1 FROM t4_reverse.reverse_runs WHERE run_id = $1 FOR UPDATE', [runId]);
    const fenced = await db.query(`
      UPDATE t4_reverse.reverse_runs SET fenced_at_sequence = (
        SELECT coalesce(max(sequence), 0) FROM t4_reverse.reverse_changes WHERE run_id = $1
      )
      WHERE run_id = $1 AND fenced_at_sequence IS NULL
      RETURNING fenced_at_sequence`, [runId]);
    assert.equal(fenced.rowCount, 1);
    watermark = fenced.rows[0].fenced_at_sequence;
  });
  return watermark;
}

async function waitForFence(writer, fencePid) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const { rows } = await writer.query(
      'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting', [fencePid]);
    if (rows[0].waiting) return;
    await sleep(20);
  }
  throw new Error('fence did not wait for the in-flight source transaction');
}

async function captureAndFence(db, writer) {
  const ids = Array.from({ length: 5 }, () => randomUUID());
  const card = fixture('cards', 'CARD', 'card', {
    status: S('active'), version: N(1), taskCount: N(1), openTaskCount: N(1),
  });
  const task = fixture('tasks', 'TASK', 'task', {
    status: S('todo'), version: N(1), cardId: card.item.id,
  });
  function audit(occurrence, action) {
    return fixture('audit-events', 'AUDIT_EVENT', occurrence, {
      occurrenceId: S(occurrence), action: S(action), cardId: card.item.id, taskId: task.item.id,
      actorId: S('reverse-rehearsal'), createdAt: S('2026-01-01T00:00:00Z'),
    });
  }

  await db.query('INSERT INTO t4_reverse.reverse_runs (run_id) VALUES ($1)', [runId]);
  const baseline = await pgSnapshot(db);
  assert.equal(baseline.size, 0);
  await transaction(db, ids[0], async () => {
    await insert(db, card);
    await insert(db, task);
    await insert(db, audit(ids[0], 'created'));
  });
  const beforeAbort = await pgSnapshot(db);
  const forcedAbort = new Error('forced synthetic source rollback');
  await assert.rejects(transaction(db, ids[4], async () => {
    await update(db, card, { version: N(99) });
    await remove(db, task);
    await insert(db, audit(ids[4], 'aborted'));
    throw forcedAbort;
  }), (error) => error === forcedAbort);
  assert.deepEqual(await pgSnapshot(db), beforeAbort);
  const aborted = await db.query(
    'SELECT 1 FROM t4_reverse.reverse_occurrences WHERE run_id = $1 AND occurrence_id = $2', [runId, ids[4]]);
  assert.equal(aborted.rowCount, 0);
  await assert.rejects(transaction(db, ids[0], () => update(db, task, { version: N(99) })),
    { message: 'reverse rehearsal occurrence ID reused in another transaction' });
  await transaction(db, ids[1], async () => {
    await update(db, task, { status: S('done') });
    await update(db, task, { version: N(2) });
    await update(db, card, { version: N(2), openTaskCount: N(0) });
    await insert(db, audit(ids[1], 'completed'));
  });
  const completed = await pgSnapshot(db);
  await transaction(db, ids[2], async () => {
    await remove(db, task);
    await remove(db, card);
    await insert(db, audit(ids[2], 'deleted'));
  });
  const deleted = await pgSnapshot(db);

  // Start the fence while the last occurrence is open, then commit it.
  const { rows: [{ pid }] } = await db.query('SELECT pg_backend_pid() AS pid');
  let fence;
  await transaction(writer, ids[3], async () => {
    await insert(writer, card);
    await insert(writer, task);
    await insert(writer, audit(ids[3], 'recreated'));
    fence = fenceRun(db).then((watermark) => ({ watermark }), (error) => ({ error }));
    await waitForFence(writer, pid);
  });
  const { watermark, error } = await fence;
  if (error) throw error;
  await assert.rejects(transaction(db, randomUUID(), () => remove(db, card)),
    { code: '55000', message: 'reverse rehearsal writes fenced' });

  const { rows } = await db.query(`
    SELECT sequence, occurrence_id, source, pk, sk, before_item, after_item
    FROM t4_reverse.reverse_changes WHERE run_id = $1 ORDER BY sequence`, [runId]);
  assert.equal(rows.at(-1)?.sequence, watermark);
  assert.equal(rows.length, 13);
  const occurrences = groupChanges(rows);
  assert.deepEqual(occurrences.map(({ id }) => id), ids.slice(0, 4));
  const final = await pgSnapshot(db);
  assert.equal(final.size, 6);
  return {
    watermark, rowCount: rows.length, occurrences, conflictKey: itemKey(card),
    expectedStates: [baseline, beforeAbort, completed, deleted, final],
  };
}

function groupChanges(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.occurrence_id)) groups.set(row.occurrence_id, new Map());
    const changes = groups.get(row.occurrence_id);
    const key = itemKey(row);
    const previous = changes.get(key);
    if (previous) {
      assert.deepEqual(previous.after, row.before_item, 'within-occurrence row images must be contiguous');
      previous.after = row.after_item;
    } else {
      changes.set(key, { before: row.before_item, after: row.after_item });
    }
  }
  return [...groups].map(([id, changes]) => ({ id, changes }));
}

const record = (key, image) => ({ key: S(key), image: { M: image } });

function write(key, before, after) {
  const condition = before === null ? {
    ConditionExpression: 'attribute_not_exists(#key)',
    ExpressionAttributeNames: { '#key': 'key' },
  } : {
    ConditionExpression: '#image = :before',
    ExpressionAttributeNames: { '#image': 'image' },
    ExpressionAttributeValues: { ':before': { M: before } },
  };
  if (after !== null) return { Put: { TableName: table, Item: record(key, after), ...condition } };
  return { Delete: { TableName: table, Key: { key: S(key) }, ...condition } };
}

function localReplay(client) {
  const send = (command) => client.send(command, { abortSignal: AbortSignal.timeout(10_000) });
  return {
    async create() {
      await send(new CreateTableCommand({
        TableName: table, BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [{ AttributeName: 'key', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'key', KeyType: 'HASH' }],
      }));
    },
    async ready() {
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const { Table } = await send(new DescribeTableCommand({ TableName: table }));
        if (Table.TableStatus === 'ACTIVE') return;
        await sleep(100);
      }
      throw new Error('local DynamoDB table did not become active');
    },
    async cleanup() {
      await send(new DeleteTableCommand({ TableName: table }));
    },
    async snapshot() {
      const entries = [];
      let start;
      do {
        const page = await send(new ScanCommand({ TableName: table, ConsistentRead: true, ExclusiveStartKey: start }));
        entries.push(...page.Items.map((item) => [item.key.S, item.image.M]));
        start = page.LastEvaluatedKey;
      } while (start);
      return snapshot(entries);
    },
    async inject(key, image) {
      await send(new PutItemCommand({ TableName: table, Item: record(key, image) }));
    },
    async apply({ id, changes }, reverse = false) {
      const receiptKey = `receipt:${id}`;
      const receipt = { occurrenceId: S(id), runId: S(runId) };
      const { Item } = await send(new GetItemCommand({
        TableName: table, Key: { key: S(receiptKey) }, ConsistentRead: true,
      }));
      if (Item) assert.deepEqual(Item, record(receiptKey, receipt));
      if (Boolean(Item) !== reverse) return 'skipped';
      const operations = [...changes].map(([key, { before, after }]) =>
        reverse ? write(key, after, before) : write(key, before, after));
      operations.push(reverse ? write(receiptKey, receipt, null) : write(receiptKey, null, receipt));
      await send(new TransactWriteItemsCommand({ TransactItems: operations }));
      return 'applied';
    },
  };
}

async function rehearseReplay(local, { expectedStates, occurrences, conflictKey }) {
  async function replay(batch, direction, expectedResult) {
    for (const occurrence of batch) {
      assert.equal(await local.apply(occurrence, direction === 'reverse'), expectedResult);
    }
  }

  const receipts = occurrences.map(({ id }) => [`receipt:${id}`, { occurrenceId: S(id), runId: S(runId) }]);
  function expectedReceiver(count) {
    return new Map([...expectedStates[count], ...receipts.slice(0, count)]);
  }

  assert.deepEqual(await local.snapshot(), expectedReceiver(0));
  const [first, ...rest] = occurrences;
  await replay([first], 'forward', 'applied');
  const firstState = await local.snapshot();
  assert.deepEqual(firstState, expectedReceiver(1));
  const original = firstState.get(conflictKey);
  const drift = { ...original, status: S('conflicting-fixture-write') };
  await local.inject(conflictKey, drift);
  const conflicted = await local.snapshot();
  assert.deepEqual(conflicted, new Map(firstState).set(conflictKey, drift));
  await assert.rejects(replay(rest, 'forward', 'applied'), (error) =>
    error.name === 'TransactionCanceledException' &&
    error.CancellationReasons?.filter(({ Code }) => Code === 'ConditionalCheckFailed').length === 1);
  assert.deepEqual(await local.snapshot(), conflicted, 'replay must stop without partial or later writes');
  await local.inject(conflictKey, original);

  await replay([first], 'forward', 'skipped');
  for (const [index, occurrence] of rest.entries()) {
    await replay([occurrence], 'forward', 'applied');
    assert.deepEqual(await local.snapshot(), expectedReceiver(index + 2));
  }
  await replay(occurrences, 'forward', 'skipped');
  assert.deepEqual(await local.snapshot(), expectedReceiver(occurrences.length));

  const rollbackOrder = [...occurrences].reverse();
  for (const [index, occurrence] of rollbackOrder.entries()) {
    await replay([occurrence], 'reverse', 'applied');
    assert.deepEqual(await local.snapshot(), expectedReceiver(occurrences.length - index - 1));
  }
  await replay(rollbackOrder, 'reverse', 'skipped');
  assert.deepEqual(await local.snapshot(), expectedReceiver(0));
}

const db = postgres();
const writer = postgres();
const dynamo = receiver();
const local = localReplay(dynamo);
let created = false;
try {
  await db.connect();
  await writer.connect();
  assert.equal((await db.query('SHOW default_transaction_isolation')).rows[0].default_transaction_isolation,
    'read committed', 'the fence drill requires READ COMMITTED');
  await local.create();
  created = true;
  await local.ready();
  await db.query(await readFile(new URL('./reverse.sql', import.meta.url), 'utf8'));
  const drill = await captureAndFence(db, writer);
  await rehearseReplay(local, drill);
  console.log(JSON.stringify({
    runId, watermark: drill.watermark, changes: drill.rowCount, occurrences: drill.occurrences.length,
    receiverItemsAtParity: drill.expectedStates.at(-1).size, sourceAbort: 'pass', fence: 'pass', parity: 'pass',
    replayIdempotency: 'pass', conflictStop: 'pass', receiverRollback: 'pass',
  }));
} finally {
  try {
    if (created) await local.cleanup();
  } finally {
    dynamo.destroy();
    await Promise.all([db.end(), writer.end()]);
  }
}
