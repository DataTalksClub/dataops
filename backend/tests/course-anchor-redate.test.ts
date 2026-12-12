import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';

import { getClient } from '../src/db/client';
import { startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTables, deleteTables } from '../scripts/local-dynamodb';
import { createTemplate } from '../src/db/templates';

/**
 * CLI gap: reschedule course tasks after a Card anchor shift.
 *
 * Shifting a course Card's anchorDate leaves its Template Tasks on the old
 * dates. The supported recovery is `cards redate-tasks` (preview, then
 * --apply) plus `tasks update --date --expected-version` for exact open-Task
 * redates. This covers that whole flow through the real routes: anchor shift,
 * preview, apply, and exact versioned date writes on an open todo Task and on
 * an open waiting Task, with completed and skipped work and waiting metadata
 * intact, and without sending anything.
 */
describe('course Card anchor shift reschedules open Template Tasks', () => {
  let port: number;
  let handler: typeof import('../src/handler').handler;

  before(async () => {
    port = await startLocal();
    await createTables(await getClient(port));
    process.env.IS_LOCAL = 'true';

    const mod = await import('../src/handler');
    handler = mod.handler;

    const warmUp = await handler({ httpMethod: 'GET', path: '/api/health' }, {});
    assert.strictEqual(warmUp.statusCode, 200);
  });

  after(async () => {
    await stopLocal();
    delete process.env.IS_LOCAL;
  });

  const invoke = async (method: string, path: string, body?: unknown) => {
    const res = await handler(
      { httpMethod: method, path, headers: {}, body: body === undefined ? null : JSON.stringify(body) },
      {},
    );
    return { statusCode: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  };

  it('shifts the anchor, previews, applies, and redates open tasks with readback', async () => {
    const db = await getClient(port);
    const template = await createTemplate(db, {
      name: 'Course module test',
      type: 'course-module-start',
      origin: 'git',
      taskDefinitions: [
        { refId: 'announce-module', description: 'Announce the module', offsetDays: 0 },
        { refId: 'open-homework', description: 'Open the homework', offsetDays: 0 },
        { refId: 'support-module', description: 'Support the module', offsetDays: 2 },
        { refId: 'verify-closure', description: 'Verify closure', offsetDays: 7 },
      ],
    });

    const created = await invoke('POST', '/api/cards', {
      templateId: template.id,
      title: 'Course module 2',
      anchorDate: '2026-12-07',
    });
    assert.strictEqual(created.statusCode, 201, JSON.stringify(created.body));
    const cardId = created.body.card.id as string;

    const tasksOf = async () => {
      const listed = await invoke('GET', `/api/cards/${cardId}/tasks`);
      assert.strictEqual(listed.statusCode, 200);
      return listed.body.tasks as Array<Record<string, unknown>>;
    };
    const byRef = (tasks: Array<Record<string, unknown>>) =>
      new Map(tasks.filter((task) => task.templateTaskRef).map((task) => [task.templateTaskRef as string, task]));

    // One done, one skipped, one waiting, one open todo.
    let tasks = await tasksOf();
    let refs = byRef(tasks);
    const doneRes = await invoke('PUT', `/api/tasks/${refs.get('announce-module')!.id}`, {
      status: 'done',
      expectedVersion: refs.get('announce-module')!.version,
    });
    assert.strictEqual(doneRes.statusCode, 200, JSON.stringify(doneRes.body));
    const completedAt = doneRes.body.completedAt as string;
    assert.ok(completedAt);

    tasks = await tasksOf();
    refs = byRef(tasks);
    const waitingRes = await invoke('POST', `/api/tasks/${refs.get('support-module')!.id}/actions/mark-waiting`, {
      expectedVersion: refs.get('support-module')!.version,
      waitingFor: 'Student questions',
      followUpAt: '2026-12-10',
      channel: 'slack',
      note: 'Waiting on student questions before support content',
    });
    assert.strictEqual(waitingRes.statusCode, 200, JSON.stringify(waitingRes.body));

    tasks = await tasksOf();
    refs = byRef(tasks);
    const skippedRes = await invoke('POST', `/api/tasks/${refs.get('verify-closure')!.id}/actions/skip`, {
      expectedVersion: refs.get('verify-closure')!.version,
      reason: 'Closure verified out of band',
    });
    assert.strictEqual(skippedRes.statusCode, 200, JSON.stringify(skippedRes.body));

    // Shift the Card anchor.
    const shown = await invoke('GET', `/api/cards/${cardId}`);
    assert.strictEqual(shown.statusCode, 200);
    const shifted = await invoke('PUT', `/api/cards/${cardId}`, {
      anchorDate: '2026-12-11',
      expectedVersion: shown.body.card.version,
    });
    assert.strictEqual(shifted.statusCode, 200, JSON.stringify(shifted.body));
    assert.strictEqual(shifted.body.card.anchorDate, '2026-12-11');

    // Preview only: nothing is written.
    const preview = await invoke('GET', `/api/cards/${cardId}/redate-tasks`);
    assert.strictEqual(preview.statusCode, 200, JSON.stringify(preview.body));
    assert.strictEqual(preview.body.dryRun, true);
    assert.strictEqual(preview.body.updatedCount, 0);
    assert.deepStrictEqual(
      preview.body.changes.map((change: Record<string, unknown>) => change.templateTaskRef).sort(),
      ['open-homework', 'support-module'],
    );
    const previewByRef = new Map(
      preview.body.changes.map((change: Record<string, unknown>) => [change.templateTaskRef, change]),
    );
    assert.deepStrictEqual([previewByRef.get('open-homework')!.from, previewByRef.get('open-homework')!.to], ['2026-12-07', '2026-12-11']);
    assert.deepStrictEqual([previewByRef.get('support-module')!.from, previewByRef.get('support-module')!.to], ['2026-12-09', '2026-12-13']);

    tasks = await tasksOf();
    refs = byRef(tasks);
    assert.strictEqual(refs.get('open-homework')!.date, '2026-12-07', 'preview writes nothing');

    // Apply: open todo and waiting Tasks move; done and skipped keep their dates.
    const applied = await invoke('POST', `/api/cards/${cardId}/redate-tasks`, { dryRun: false });
    assert.strictEqual(applied.statusCode, 200, JSON.stringify(applied.body));
    assert.strictEqual(applied.body.dryRun, false);
    assert.strictEqual(applied.body.updatedCount, 2);

    tasks = await tasksOf();
    refs = byRef(tasks);
    assert.strictEqual(refs.get('open-homework')!.date, '2026-12-11');
    assert.strictEqual(refs.get('support-module')!.date, '2026-12-13');
    assert.strictEqual(refs.get('announce-module')!.date, '2026-12-07', 'done work keeps its date');
    assert.strictEqual(refs.get('verify-closure')!.date, '2026-12-14', 'skipped work keeps its date');
    assert.strictEqual(refs.get('announce-module')!.completedAt, completedAt, 'done work keeps its completion');
    assert.strictEqual(refs.get('verify-closure')!.skipReason, 'Closure verified out of band');
    const waiting = refs.get('support-module')!;
    assert.strictEqual(waiting.status, 'waiting');
    assert.strictEqual(waiting.waitingFor, 'Student questions', 'waiting metadata stays intact');
    assert.strictEqual(waiting.followUpAt, '2026-12-10', 'waiting metadata stays intact');
    assert.strictEqual(waiting.followUpChannel, 'slack', 'waiting metadata stays intact');

    // Exact authorized redates of open Tasks through the supported fallback.
    const openTask = refs.get('open-homework')!;
    const openRedate = await invoke('PUT', `/api/tasks/${openTask.id}`, {
      date: '2026-12-12',
      expectedVersion: openTask.version,
    });
    assert.strictEqual(openRedate.statusCode, 200, JSON.stringify(openRedate.body));
    assert.strictEqual(openRedate.body.date, '2026-12-12');
    assert.strictEqual(openRedate.body.version, (openTask.version as number) + 1);

    const waitingTask = (await tasksOf()).find((task) => task.templateTaskRef === 'support-module')!;
    const waitingRedate = await invoke('PUT', `/api/tasks/${waitingTask.id}`, {
      date: '2026-12-14',
      expectedVersion: waitingTask.version,
    });
    assert.strictEqual(waitingRedate.statusCode, 200, JSON.stringify(waitingRedate.body));
    assert.strictEqual(waitingRedate.body.status, 'waiting');
    assert.strictEqual(waitingRedate.body.date, '2026-12-14');
    assert.strictEqual(waitingRedate.body.waitingFor, 'Student questions', 'waiting metadata stays intact');
    assert.strictEqual(waitingRedate.body.followUpAt, '2026-12-10', 'waiting metadata stays intact');
    assert.strictEqual(waitingRedate.body.followUpChannel, 'slack', 'waiting metadata stays intact');

    // Readback of the whole Card: everything is where the writes left it.
    const readBack = await tasksOf();
    const readRefs = byRef(readBack);
    assert.strictEqual(readRefs.get('open-homework')!.date, '2026-12-12');
    assert.strictEqual(readRefs.get('support-module')!.date, '2026-12-14');
    assert.strictEqual(readRefs.get('announce-module')!.status, 'done');
    assert.strictEqual(readRefs.get('verify-closure')!.status, 'skipped');

    // No calendar hold, no invites, no sends: this is date administration only.
    const cardRead = await invoke('GET', `/api/cards/${cardId}`);
    assert.strictEqual(cardRead.body.card.eventTime ?? null, null);
    assert.deepStrictEqual(cardRead.body.card.calendarInvites ?? [], []);

    // Exact-version discipline still holds: a stale write conflicts.
    const stale = await invoke('PUT', `/api/tasks/${openTask.id}`, {
      date: '2026-12-13',
      expectedVersion: openTask.version,
    });
    assert.strictEqual(stale.statusCode, 409);
  });

  it('entering waiting still requires the full who/when/why triple', async () => {
    const db = await getClient(port);
    const template = await createTemplate(db, {
      name: 'Triple guard',
      type: 'course-module-start',
      origin: 'git',
      taskDefinitions: [{ refId: 'solo', description: 'Solo task', offsetDays: 0 }],
    });
    const created = await invoke('POST', '/api/cards', {
      templateId: template.id,
      title: 'Triple guard card',
      anchorDate: '2026-12-07',
    });
    assert.strictEqual(created.statusCode, 201);
    const tasksRes = await invoke('GET', `/api/cards/${created.body.card.id}/tasks`);
    const solo = tasksRes.body.tasks[0];

    const missing = await invoke('PUT', `/api/tasks/${solo.id}`, {
      status: 'waiting',
      waitingFor: 'Someone',
      followUpAt: '2026-12-15',
      expectedVersion: solo.version,
    });
    assert.strictEqual(missing.statusCode, 400);
    assert.strictEqual(missing.body.error, 'Waiting tasks require waitingFor, followUpAt, and comment');
  });
});
