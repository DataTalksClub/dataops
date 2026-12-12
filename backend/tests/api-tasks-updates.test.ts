import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';

import { getClient } from '../src/db/client';
import { TABLE_TASKS } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createTask } from '../src/db/tasks';
import { handleTaskRoutes } from '../src/routes/tasks';
import { addDays, berlinToday } from '../src/relativeDates';

describe('API — GET /api/tasks/updates', () => {
  let port: number;
  const db = () => getClient(port);
  const today = berlinToday();

  async function updates(query: Record<string, string> = {}, actor = 'orin') {
    const res = await handleTaskRoutes('/api/tasks/updates', 'GET', {
      httpMethod: 'GET',
      path: '/api/tasks/updates',
      queryStringParameters: query,
      headers: { 'x-user-id': actor },
    }, await db());
    assert.ok(res, 'expected a route response');
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  /** Pin updatedAt to a fixed instant for deterministic since-boundaries. */
  const stamp = async (id: string, updatedAt: string) =>
    (await db()).send(new UpdateCommand({
      TableName: TABLE_TASKS,
      Key: { PK: `TASK#${id}`, SK: `TASK#${id}` },
      UpdateExpression: 'SET updatedAt = :u',
      ExpressionAttributeValues: { ':u': updatedAt },
    }));

  before(async () => {
    port = await startLocal();
    await createTables(await db());
    process.env.IS_LOCAL = 'true';
  });

  after(async () => {
    await stopLocal();
    delete process.env.IS_LOCAL;
  });

  it('requires since as a valid ISO instant', async () => {
    assert.strictEqual((await updates({})).status, 400);
    assert.strictEqual((await updates({ since: 'tomorrow' })).status, 400);
    assert.match((await updates({})).body.error, /since/);
  });

  it('returns tasks changed strictly after since, oldest first, with nextSince chaining', async () => {
    const first = await createTask(await db(), { description: 'first change', date: today, assigneeId: 'orin' });
    const second = await createTask(await db(), { description: 'second change', date: today, assigneeId: 'orin' });
    const third = await createTask(await db(), { description: 'third change', date: today, assigneeId: 'orin' });
    const t1 = '2026-12-12T10:00:00.000Z';
    const t2 = '2026-12-12T12:00:00.000Z';
    const t3 = '2026-12-12T14:00:00.000Z';
    await stamp(first.id, t1);
    await stamp(second.id, t2);
    await stamp(third.id, t3);

    const page = await updates({ since: t1 });
    assert.strictEqual(page.status, 200);
    assert.deepEqual(page.body.tasks.map((task: { id: string }) => task.id), [second.id, third.id]);
    assert.strictEqual(page.body.nextSince, t3);
    assert.ok(page.body.checkedAt);
    assert.ok(!page.body.truncated);

    const chained = await updates({ since: page.body.nextSince });
    assert.strictEqual(chained.status, 200);
    assert.deepEqual(chained.body.tasks, []);
    assert.strictEqual(chained.body.nextSince, t3);
  });

  it('narrows by owner, status and due date for same-day triage', async () => {
    const dueToday = await createTask(await db(), { description: 'orin due today', date: today, assigneeId: 'orin' });
    const dueLater = await createTask(await db(), { description: 'orin due later', date: addDays(today, 3), assigneeId: 'orin' });
    const teammate = await createTask(await db(), { description: 'teammate due today', date: today, assigneeId: 'other-owner' });
    const done = await createTask(await db(), { description: 'orin done', date: today, status: 'done', assigneeId: 'orin' });
    const base = Date.parse('2026-12-12T16:00:00.000Z');
    await stamp(dueToday.id, new Date(base).toISOString());
    await stamp(dueLater.id, new Date(base + 1).toISOString());
    await stamp(teammate.id, new Date(base + 2).toISOString());
    await stamp(done.id, new Date(base + 3).toISOString());

    const orinOnly = await updates({ since: '2026-12-12T15:00:00.000Z', owner: 'orin' });
    assert.deepEqual(orinOnly.body.tasks.map((task: { id: string }) => task.id).sort(), [done.id, dueLater.id, dueToday.id].sort());

    const due = await updates({ since: '2026-12-12T15:00:00.000Z', owner: 'orin', dueOnOrBefore: today });
    assert.deepEqual(due.body.tasks.map((task: { id: string }) => task.id).sort(), [done.id, dueToday.id].sort());

    const open = await updates({ since: '2026-12-12T15:00:00.000Z', owner: 'orin', status: 'todo', dueOnOrBefore: today });
    assert.deepEqual(open.body.tasks.map((task: { id: string }) => task.id), [dueToday.id]);

    const teammateOnly = await updates({ since: '2026-12-12T15:00:00.000Z', owner: 'other-owner' });
    assert.deepEqual(teammateOnly.body.tasks.map((task: { id: string }) => task.id), [teammate.id]);

    assert.strictEqual((await updates({ since: '2026-12-12T15:00:00.000Z', status: 'bogus' })).status, 400);
    assert.strictEqual((await updates({ since: '2026-12-12T15:00:00.000Z', dueOnOrBefore: 'soon' })).status, 400);
    const limited = await updates({ since: '2026-12-12T15:00:00.000Z', limit: '2' });
    assert.strictEqual(limited.body.tasks.length, 2);
    assert.strictEqual(limited.body.truncated, true);
  });
});
