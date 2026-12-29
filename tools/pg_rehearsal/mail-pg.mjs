import assert from 'node:assert/strict';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

const table = 't4_mail.items';

export async function inTransaction(pool, work) {
  const db = await pool.connect();
  let discard;
  try {
    await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch (rollbackError) {
      discard = rollbackError;
      throw new AggregateError([error, rollbackError], 'Mail rehearsal rollback failed');
    }
    throw error;
  } finally {
    db.release(discard);
  }
}

// Translate only expressions emitted by the exercised repository entry points.
function conditionHolds(input, row) {
  const names = input.ExpressionAttributeNames || {};
  const values = input.ExpressionAttributeValues || {};
  const expression = input.ConditionExpression;
  if (expression === 'attribute_not_exists(PK)') return !row;
  if (expression === 'attribute_not_exists(#used) OR #used < :limit') {
    return row?.[names['#used']] === undefined || row[names['#used']] < values[':limit'];
  }
  return expression.split(' AND ').every((clause) => {
    if (clause === 'attribute_exists(PK)') return !!row;
    const match = /^(#\w+) = (:\w+)$/.exec(clause);
    assert.ok(match && names[match[1]] && Object.hasOwn(values, match[2]), `Unsupported condition: ${clause}`);
    return !!row && row[names[match[1]]] === values[match[2]];
  });
}

function updateRow(input, row) {
  const names = input.ExpressionAttributeNames;
  const values = input.ExpressionAttributeValues;
  const field = (token) => names[token] || token;
  const match = /^SET (.+?)(?: REMOVE (.+))?$/.exec(input.UpdateExpression);
  assert.ok(match, 'Expected SET in mail update');
  const next = { ...input.Key, ...row };
  for (const assignment of match[1].split(/, (?![^()]*\))/)) {
    const [target, rhs] = assignment.split(' = ');
    if (rhs === 'list_append(#history, :history)') {
      next[field(target)] = [...row[field('#history')], ...values[':history']];
    } else if (rhs === '#version + :one') {
      next[field(target)] = row[field('#version')] + values[':one'];
    } else if (rhs === 'if_not_exists(#used, :zero) + :one') {
      next[field(target)] = (row?.[field('#used')] ?? values[':zero']) + values[':one'];
    } else {
      assert.ok(Object.hasOwn(values, rhs), `Unsupported assignment: ${assignment}`);
      next[field(target)] = values[rhs];
    }
  }
  for (const token of match[2]?.split(', ') || []) delete next[field(token)];
  return next;
}

export function mailStore(pool, source, tableName) {
  function check(input, key) {
    assert.equal(input.TableName, tableName);
    assert.equal(key.PK, 'EMAILQ');
    assert.match(key.SK, /^(ITEM#eq-|REV#eq-|DAY#|SENDER-DAY#|SETTINGS$)/);
    return [source, key.PK, key.SK];
  }

  async function get(db, input, key = input.Key) {
    const { rows } = await db.query(
      `SELECT item FROM ${table} WHERE source = $1 AND pk = $2 AND sk = $3`,
      check(input, key),
    );
    return rows.length ? unmarshall(rows[0].item) : undefined;
  }

  async function query(input) {
    assert.equal(input.TableName, tableName);
    assert.equal(input.ExclusiveStartKey, undefined);
    const values = input.ExpressionAttributeValues;
    assert.equal(values[':pk'], 'EMAILQ');
    const select = `SELECT item FROM ${table} WHERE source = $1 AND pk = $2`;
    const params = [source, values[':pk']];
    let result;
    switch (input.KeyConditionExpression) {
      case 'PK = :pk AND begins_with(SK, :prefix)':
        result = await pool.query(`${select} AND starts_with(sk, $3) ORDER BY sk`, [...params, values[':prefix']]);
        break;
      case 'PK = :pk AND SK BETWEEN :from AND :through':
        result = await pool.query(`${select} AND sk BETWEEN $3 AND $4 ORDER BY sk`, [
          ...params, values[':from'], values[':through'],
        ]);
        break;
      default:
        throw new Error(`Unsupported mail query: ${input.KeyConditionExpression}`);
    }
    return { Items: result.rows.map(({ item }) => unmarshall(item)) };
  }

  async function transact(input) {
    return inTransaction(pool, async (db) => {
      // Serialize repository writes for this run, including first insert of
      // an absent cap row. Reads and provider capture use separate sessions.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [source]);
      for (const [index, operation] of input.TransactItems.entries()) {
        const write = operation.Put || operation.Update;
        assert.ok(write, 'Expected mail Put or Update');
        const key = write.Item || write.Key;
        const row = await get(db, write, key);
        if (!conditionHolds(write, row)) {
          throw Object.assign(new Error('Mail write condition failed'), {
            name: 'TransactionCanceledException',
            CancellationReasons: input.TransactItems.map((_, i) => ({ Code: i === index ? 'ConditionalCheckFailed' : 'None' })),
          });
        }
        const item = marshall(write.Item || updateRow(write, row), { removeUndefinedValues: true });
        await db.query(
          `INSERT INTO ${table} (source, pk, sk, item) VALUES ($1, $2, $3, $4)
           ON CONFLICT (source, pk, sk) DO UPDATE SET item = EXCLUDED.item`,
          [...check(write, key), item],
        );
      }
      return {};
    });
  }

  return {
    send(command) {
      const { input } = command;
      switch (command.constructor.name) {
        case 'GetCommand': return get(pool, input).then((Item) => ({ Item }));
        case 'QueryCommand': return query(input);
        case 'TransactWriteCommand': return transact(input);
        default: throw new Error(`Unsupported mail command: ${command.constructor.name}`);
      }
    },
  };
}

export async function installMailTables(pool) {
  await inTransaction(pool, async (db) => {
    await db.query('SELECT 1 FROM t4_mail.items LIMIT 0');
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('t4_mail rehearsal DDL', 0))");
    await db.query(`
      CREATE TABLE IF NOT EXISTS t4_mail.mail_runs (
        id uuid PRIMARY KEY,
        paused boolean NOT NULL DEFAULT true,
        epoch integer NOT NULL DEFAULT 0,
        completed boolean NOT NULL DEFAULT false
      );
      CREATE TABLE IF NOT EXISTS t4_mail.mail_submissions (
        run_id uuid NOT NULL REFERENCES t4_mail.mail_runs(id),
        message_id text NOT NULL,
        provider_id uuid NOT NULL,
        outcome text NOT NULL CHECK (outcome IN ('accepted', 'accepted-lost', 'rejected', 'lost', 'fenced')),
        PRIMARY KEY (run_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS t4_mail.mail_lookups (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        run_id uuid NOT NULL REFERENCES t4_mail.mail_runs(id),
        message_id text NOT NULL,
        outcome text NOT NULL CHECK (outcome IN ('found', 'absent', 'unavailable'))
      );
    `);
  });
}
