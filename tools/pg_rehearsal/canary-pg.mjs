import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

const table = 'dataops_canary.items';
const prefix = 'pg-canary-';
const sources = new Set(['artifacts', 'audit-events', 'cards', 'files', 'tasks', 'templates', 'users']);
const scanPrefixes = new Map([['users', 'USER#'], ['calendar', 'CALHOLD#'], ['templates', 'TEMPLATE#']]);
const lock = ['canary', 'RUN', 'RUN'];
const encode = (item) => marshall(item, { removeUndefinedValues: true });

class UnsupportedOperation extends Error {}

function unsupported(feature) {
  throw new UnsupportedOperation(`Unsupported PostgreSQL canary operation: ${feature}`);
}

function only(input, ...allowed) {
  for (const [field, value] of Object.entries(input)) {
    if (value !== undefined && !allowed.includes(field)) unsupported(field);
  }
}

function sourceFor(tableName) {
  const source = tableName?.startsWith(prefix) && tableName.slice(prefix.length);
  if (!sources.has(source) && !scanPrefixes.has(source)) unsupported(`table ${tableName}`);
  return source;
}

function keyFor(source, key) {
  if (typeof key?.PK !== 'string' || typeof key.SK !== 'string') unsupported('non-string key');
  return [source, key.PK, key.SK];
}

function exactKey(source, key) {
  const parsed = keyFor(source, key);
  only(key, 'PK', 'SK');
  return parsed;
}

function conditionalFailure() {
  const error = new Error('Canary write condition did not hold');
  error.name = 'ConditionalCheckFailedException';
  throw error;
}

function checkVersion(input, current) {
  if (input.ConditionExpression !== 'attribute_exists(PK) AND #version = :expectedVersion'
      || input.ExpressionAttributeNames?.['#version'] !== 'version'
      || !Number.isInteger(input.ExpressionAttributeValues?.[':expectedVersion'])) {
    unsupported('write condition');
  }
  if (current?.version !== input.ExpressionAttributeValues[':expectedVersion']) conditionalFailure();
}

function applyUpdate(input, current) {
  const clauses = /^SET (.+?)(?: REMOVE (#[\w]+(?:, #[\w]+)*))?$/.exec(input.UpdateExpression);
  if (!clauses) unsupported('update expression');

  const names = input.ExpressionAttributeNames;
  const values = input.ExpressionAttributeValues;
  const next = { ...current };
  const field = (token) => {
    const name = names[token];
    if (!name || ['PK', 'SK', '__proto__', 'constructor', 'prototype'].includes(name)) unsupported('update field');
    return name;
  };
  for (const assignment of clauses[1].split(/, (?![^()]*\))/)) {
    const simple = /^(#\w+) = (:\w+)$/.exec(assignment);
    if (simple && Object.hasOwn(values, simple[2])) {
      next[field(simple[1])] = values[simple[2]];
    } else if (assignment === '#taskHistory = list_append(#taskHistory, :historyEvents)'
        && names['#taskHistory'] === 'taskHistory' && Array.isArray(current.taskHistory)
        && Array.isArray(values[':historyEvents'])) {
      next.taskHistory = [...current.taskHistory, ...values[':historyEvents']];
    } else {
      unsupported('SET clause');
    }
  }
  for (const token of clauses[2]?.split(', ') || []) delete next[field(token)];
  return next;
}

async function transaction(pool, fn) {
  const db = await pool.connect();
  let discard;
  try {
    await db.query('BEGIN');
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch (rollbackError) {
      discard = rollbackError;
      throw new AggregateError([error, rollbackError], 'Canary transaction and rollback failed');
    }
    throw error;
  } finally {
    db.release(discard);
  }
}

async function readItem(db, key, lockRow = false) {
  const { rows } = await db.query(
    `SELECT item FROM ${table} WHERE source = $1 AND pk = $2 AND sk = $3${lockRow ? ' FOR UPDATE' : ''}`, key,
  );
  return rows.length ? unmarshall(rows[0].item) : undefined;
}

export async function connectCanaryPostgres(env) {
  const { PGHOST: host, PGPORT, PGUSER: user, PGDATABASE: database, PGPASSWORD: password } = env;
  const port = Number(PGPORT);
  assert(host && /^\d+$/.test(PGPORT) && port > 0 && port <= 65535 && user && database && password,
    'PG mode requires explicit PGHOST PGPORT PGUSER PGDATABASE PGPASSWORD');
  const require = createRequire(new URL('./canary-pg-deps/package.json', import.meta.url));
  const { Pool } = require('pg');
  const pool = new Pool({ host, port, user, database, password, ssl: false, max: 1, connectionTimeoutMillis: 10_000 });
  const owner = randomUUID();
  const inserted = new Map();
  const unsupportedCalls = new Set();
  const originalSend = DynamoDBDocumentClient.prototype.send;

  try {
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query(
        `INSERT INTO ${table} (source, pk, sk, item) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [...lock, encode({ PK: lock[1], SK: lock[2], owner })],
      );
      assert.equal(rowCount, 1, 'Canary table is already reserved');
      const { rows } = await db.query(`SELECT count(*)::int AS count FROM ${table}`);
      assert.equal(rows[0].count, 1, 'Canary requires an empty dataops_canary.items');
    });
  } catch (error) {
    await pool.end();
    throw error;
  }

  async function write(db, kind, input) {
    const source = sourceFor(input.TableName);
    if (!sources.has(source)) unsupported('write table');
    const { Key, Item, ConditionExpression } = input;
    const key = kind === 'Put' ? keyFor(source, Item) : exactKey(source, Key);
    const id = JSON.stringify(key);
    if (kind === 'Put') {
      only(input, 'TableName', 'Item', 'ConditionExpression', 'ExpressionAttributeNames', 'ExpressionAttributeValues');
      if (ConditionExpression === undefined || ConditionExpression === 'attribute_not_exists(PK)') {
        only(input, 'TableName', 'Item', 'ConditionExpression');
        const result = await db.query(
          `INSERT INTO ${table} (source, pk, sk, item) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
          [...key, encode(Item)],
        );
        if (!result.rowCount) conditionalFailure();
        // Keep the key even if a later statement rolls back the insert.
        inserted.set(id, key);
        return {};
      }
    } else if (kind === 'Update') {
      only(input, 'TableName', 'Key', 'ConditionExpression', 'ExpressionAttributeNames', 'ExpressionAttributeValues',
        'UpdateExpression', 'ReturnValues');
      if (input.ReturnValues !== undefined && input.ReturnValues !== 'ALL_NEW') unsupported('update return values');
    } else if (kind === 'Delete') {
      only(input, 'TableName', 'Key', 'ConditionExpression', 'ExpressionAttributeNames', 'ExpressionAttributeValues');
    } else {
      unsupported(kind);
    }

    const current = await readItem(db, key, true);
    checkVersion(input, current);
    assert(inserted.has(id), 'Canary write would modify a row it did not insert');
    if (kind === 'Delete') {
      await db.query(`DELETE FROM ${table} WHERE source = $1 AND pk = $2 AND sk = $3`, key);
      return {};
    }
    const next = kind === 'Put' ? Item : applyUpdate(input, current);
    const encoded = encode(next);
    await db.query(`UPDATE ${table} SET item = $4 WHERE source = $1 AND pk = $2 AND sk = $3`, [...key, encoded]);
    return input.ReturnValues === 'ALL_NEW' ? { Attributes: unmarshall(encoded) } : {};
  }

  const supportedWrites = new Set(['Put', 'Update', 'Delete']);
  async function send(command, ...args) {
    if (args.some((arg) => arg !== undefined)) unsupported('send options');
    const input = command.input;
    const kind = command.constructor.name.replace(/Command$/, '');
    if (supportedWrites.has(kind)) return transaction(pool, (db) => write(db, kind, input));
    if (kind === 'TransactWrite') {
      only(input, 'TransactItems');
      assert(input.TransactItems?.length > 0, 'Empty canary transaction');
      try {
        return await transaction(pool, async (db) => {
          for (const entry of input.TransactItems) {
            const ops = Object.entries(entry);
            if (ops.length !== 1 || !supportedWrites.has(ops[0][0])) unsupported('transaction operation');
            await write(db, ...ops[0]);
          }
          return {};
        });
      } catch (error) {
        if (error.name === 'ConditionalCheckFailedException') error.name = 'TransactionCanceledException';
        throw error;
      }
    }
    if (kind === 'BatchGet') {
      only(input, 'RequestItems');
      const entries = Object.entries(input.RequestItems);
      if (entries.length !== 1) unsupported('multi-table BatchGet');
      const [name, request] = entries[0];
      if (sourceFor(name) !== 'tasks') unsupported('BatchGet table');
      only(request, 'Keys', 'ConsistentRead');
      const results = await Promise.all(request.Keys.map((key) => readItem(pool, exactKey('tasks', key))));
      return { Responses: { [name]: results.filter(Boolean) } };
    }

    const source = sourceFor(input.TableName);
    if (kind === 'Get') {
      only(input, 'TableName', 'Key', 'ConsistentRead', 'ProjectionExpression', 'ExpressionAttributeNames');
      const item = await readItem(pool, exactKey(source, input.Key));
      if (input.ProjectionExpression === undefined && input.ExpressionAttributeNames === undefined) return { Item: item };
      if (source !== 'cards' || input.ProjectionExpression !== '#version, taskCount'
          || input.ExpressionAttributeNames?.['#version'] !== 'version') unsupported('projection');
      return { Item: item && { version: item.version, taskCount: item.taskCount } };
    }

    if (kind === 'Scan' && scanPrefixes.has(source)) {
      only(input, 'TableName', 'FilterExpression', 'ExpressionAttributeValues', 'ConsistentRead');
      const keyPrefix = scanPrefixes.get(source);
      if (input.FilterExpression !== 'begins_with(PK, :prefix)' || input.ExpressionAttributeValues?.[':prefix'] !== keyPrefix) {
        unsupported('Scan filter');
      }
      const { rows } = await pool.query(
        `SELECT item FROM ${table} WHERE source = $1 AND starts_with(pk, $2) ORDER BY pk, sk`, [source, keyPrefix],
      );
      return { Items: rows.map(({ item }) => unmarshall(item)) };
    }

    if (kind === 'Query' && source === 'tasks') {
      only(input, 'TableName', 'IndexName', 'KeyConditionExpression', 'ExpressionAttributeValues');
      const cardId = input.ExpressionAttributeValues?.[':bid'];
      if (input.IndexName !== 'GSI-Card' || input.KeyConditionExpression !== 'cardId = :bid' || typeof cardId !== 'string') {
        unsupported('Query condition');
      }
      const { rows } = await pool.query(
        `SELECT item FROM ${table} WHERE source = 'tasks' AND item #>> '{cardId,S}' = $1 ORDER BY item #>> '{date,S}', pk, sk`, [cardId],
      );
      return { Items: rows.map(({ item }) => unmarshall(item)) };
    }

    if (kind === 'Query' && source === 'artifacts') {
      only(input, 'TableName', 'KeyConditionExpression', 'ExpressionAttributeValues');
      const pk = input.ExpressionAttributeValues?.[':pk'];
      if (input.KeyConditionExpression !== 'PK = :pk' || typeof pk !== 'string' || !pk.startsWith('CARD_SPONSOR_DOCS#')) {
        unsupported('artifact Query condition');
      }
      const { rows } = await pool.query(
        `SELECT item FROM ${table} WHERE source = 'artifacts' AND pk = $1 ORDER BY sk`, [pk],
      );
      return { Items: rows.map(({ item }) => unmarshall(item)) };
    }

    return unsupported(`${kind} on ${source}`);
  }

  DynamoDBDocumentClient.prototype.send = async (...args) => {
    try {
      return await send(...args);
    } catch (error) {
      if (error instanceof UnsupportedOperation) unsupportedCalls.add(error.message);
      throw error;
    }
  };

  return {
    async readback(phase, { id, cardId, task, room }) {
      const { rows: [state] } = await pool.query(
        `SELECT
          (SELECT item FROM ${table} WHERE source = 'tasks' AND pk = $1 AND sk = $1) AS task,
          (SELECT item FROM ${table} WHERE source = 'cards' AND pk = $2 AND sk = $2) AS card,
          ARRAY(SELECT item #>> '{action,S}' FROM ${table}
                WHERE source = 'audit-events' AND item #>> '{triggerTaskId,S}' = $3
                ORDER BY item #>> '{action,S}') AS actions`,
        [`TASK#${id}`, `CARD#${cardId}`, id],
      );
      const card = unmarshall(state.card);
      const deleted = phase === 'deleted';
      const done = phase === 'completed';
      assert.deepEqual([card.taskCount, card.openTaskCount, card.status],
        [deleted ? 0 : 1, done || deleted ? 0 : 1, done ? 'archived' : 'active']);
      assert.deepEqual(state.actions, deleted ? ['card-completed', 'card-reactivated'] : done ? ['card-completed'] : []);
      if (deleted) {
        assert.equal(state.task, null);
      } else {
        const stored = unmarshall(state.task);
        for (const field of ['id', 'description', 'cardId', 'assigneeId', 'version', 'status', 'completedAt', 'completedBy']) {
          assert.equal(stored[field], task[field], `SQL Task ${field} differs from HTTP response`);
        }
        if (done) assert(stored.taskHistory.some(({ action }) => action === 'completed'));
      }
      const taskState = deleted ? 'absent' : `status=${task.status} version=${task.version} assignee=${task.assigneeId}`;
      console.log(`PASS SQL room ${room} ${phase} task=${id} ${taskState} card=${card.status} counts=${card.taskCount}/${card.openTaskCount} audit=${state.actions.join(',') || 'none'}`);
    },
    async close() {
      DynamoDBDocumentClient.prototype.send = originalSend;
      try {
        const removed = await transaction(pool, async (db) => {
          const reservation = await readItem(db, lock, true);
          assert.equal(reservation?.owner, owner, 'Canary no longer owns its reservation');
          let count = 0;
          for (const key of [...inserted.values(), lock]) {
            const { rowCount } = await db.query(`DELETE FROM ${table} WHERE source = $1 AND pk = $2 AND sk = $3`, key);
            count += rowCount;
          }
          const { rows } = await db.query(`SELECT count(*)::int AS count FROM ${table}`);
          return { count, remaining: rows[0].count };
        });
        assert.equal(removed.remaining, 0, 'Unexpected rows remain in dataops_canary.items');
        console.log(`PASS SQL teardown removed=${removed.count} remaining=0 in ${table}`);
        // Some handlers catch storage errors. Even a caught unsupported
        // command invalidates the run.
        assert.equal(unsupportedCalls.size, 0, [...unsupportedCalls].join('\n'));
      } finally {
        await pool.end();
      }
    },
  };
}
