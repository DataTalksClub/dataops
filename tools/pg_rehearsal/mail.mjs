import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import pg from './canary-pg-deps/node_modules/pg/lib/index.js';
import { inTransaction, installMailTables, mailStore } from './mail-pg.mjs';
import { loadMailRuntime } from './mail-runtime.mjs';

const recipient = 'mail-rehearsal@example.invalid';
const broker = 'https://broker.example.invalid';
const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
const path = '/api/email-queue/items';
const minute = 60_000;
const later = (date, milliseconds) => new Date(date.getTime() + milliseconds);

function captureTransport(pool, run, runtime) {
  const worker = new AsyncLocalStorage();
  let mode = 'accepted';
  let lookupAvailable = true;
  let beforeSubmit;
  let unexpected;
  const gate = async (db, lock = false) => (await db.query(
    `SELECT paused, epoch FROM t4_mail.mail_runs WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [run],
  )).rows[0];
  const permitted = ({ paused, epoch }) => !paused && epoch === worker.getStore();
  const failUnexpected = (cause) => {
    unexpected ||= cause;
    throw cause;
  };

  runtime.setSponsorDocEmailDepsForTests({
    brokerUrl: broker,
    credential: 'synthetic-mail-fixture',
    fetchImpl: async (target, options) => {
      try {
        if (target === `${broker}/api/agent/token` && options.method === 'POST') {
          assert.equal(JSON.parse(options.body).connection_id, runtime.DEFAULT_ORIN_GMAIL_CONNECTION_ID);
          return Response.json({ access_token: 'synthetic-token', provider_account_id: runtime.OPERATIONS_SENDER });
        }
        if (target === `${gmail}/messages/send` && options.method === 'POST') {
          const raw = Buffer.from(JSON.parse(options.body).raw, 'base64url').toString('utf8');
          const headers = raw.split('\r\n\r\n', 1)[0];
          assert.equal(/^To: (.+)$/mi.exec(headers)?.[1], recipient);
          assert.doesNotMatch(headers, /^(Cc|Bcc):/mi);
          const messageId = /^Message-ID: (.+)$/mi.exec(headers)?.[1];
          assert.match(messageId, /^<outbox-eq-[0-9a-f]{24}-r1-a\d+@[^>]+>$/);
          if (beforeSubmit) {
            const hook = beforeSubmit;
            beforeSubmit = undefined;
            await hook();
          }
          const submission = await inTransaction(pool, async (db) => {
            const outcome = permitted(await gate(db, true)) ? mode : 'fenced';
            const id = randomUUID();
            await db.query(
              'INSERT INTO t4_mail.mail_submissions VALUES ($1, $2, $3, $4)', [run, messageId, id, outcome],
            );
            return { id, outcome };
          });
          switch (submission.outcome) {
            case 'accepted': return Response.json({ id: submission.id, threadId: 'synthetic-thread' });
            case 'accepted-lost':
            case 'lost': return Response.json({}, { status: 503 });
            default: return Response.json({ error: { message: 'Synthetic rejection' } }, { status: 403 });
          }
        }
        if (target.startsWith(`${gmail}/messages?`) && options.method === 'GET') {
          const query = new URL(target).searchParams.get('q');
          assert.match(query, /^rfc822msgid:<outbox-eq-/);
          const messageId = query.slice('rfc822msgid:'.length);
          return await inTransaction(pool, async (db) => {
            const available = permitted(await gate(db, true)) && lookupAvailable;
            const { rows } = await db.query(
              `SELECT provider_id FROM t4_mail.mail_submissions
                WHERE run_id = $1 AND message_id = $2 AND outcome IN ('accepted', 'accepted-lost')`,
              [run, messageId],
            );
            const id = rows[0]?.provider_id;
            const outcome = !available ? 'unavailable' : id ? 'found' : 'absent';
            await db.query(
              'INSERT INTO t4_mail.mail_lookups (run_id, message_id, outcome) VALUES ($1, $2, $3)',
              [run, messageId, outcome],
            );
            return available
              ? Response.json({ messages: id ? [{ id, threadId: 'synthetic-thread' }] : [] })
              : Response.json({}, { status: 503 });
          });
        }
        throw new Error('Unexpected request in the synthetic mail transport');
      } catch (error) {
        return failUnexpected(error);
      }
    },
  });
  return {
    setMode(value) { mode = value; },
    setLookupAvailable(value) { lookupAvailable = value; },
    interceptSubmit(hook) { beforeSubmit = hook; },
    async setPaused(paused) {
      const { rows } = await pool.query(
        'UPDATE t4_mail.mail_runs SET paused = $2, epoch = epoch + 1 WHERE id = $1 RETURNING epoch', [run, paused],
      );
      return rows[0].epoch;
    },
    async drain(client, now, epoch) {
      return worker.run(epoch, async () => {
        if (!permitted(await gate(pool))) return null;
        const result = await runtime.drainEmailQueue(client, { now });
        if (unexpected) throw unexpected;
        return result;
      });
    },
    async submissions(id) {
      const { rows } = await pool.query(
        `SELECT message_id, provider_id, outcome FROM t4_mail.mail_submissions
          WHERE run_id = $1 AND starts_with(message_id, $2) ORDER BY message_id`, [run, `<outbox-${id}-`],
      );
      return rows;
    },
    async lookups(id) {
      const { rows } = await pool.query(
        `SELECT message_id, outcome FROM t4_mail.mail_lookups
          WHERE run_id = $1 AND starts_with(message_id, $2) ORDER BY id`, [run, `<outbox-${id}-`],
      );
      return rows;
    },
  };
}

async function drill(pool, run, runtime, tableName) {
  const source = `mail-rehearsal:${run}`;
  let client = mailStore(pool, source, tableName);
  const transport = captureTransport(pool, run, runtime);
  const get = (id) => runtime.getEmailQueueItem(client, id);
  const future = (days) => new Date(runtime.sendMoment(runtime.addDays(runtime.berlinDay(new Date()), days)));
  const sectionHeading = 'Template 1: Mail rehearsal';
  runtime.setKnowledgeEmailTemplateLoaderForTests(async (id) => ({
    id, revision: 'synthetic-v1', status: 'active',
    markdown: ['# Synthetic mail template', '', `## ${sectionHeading}`, '', '```text',
      'Subject: Rehearsal <SCENARIO>', '', 'Synthetic fixture only.', '```'].join('\n'),
  }));
  async function enqueue(occurrence, scenario = occurrence) {
    const body = {
      idempotencyKey: `mail-rehearsal:${run}:${occurrence}`,
      kind: 'outreach',
      basis: 'governed',
      recipients: [{ email: recipient }],
      template: { id: 'template.email.mail-rehearsal', sectionHeading, values: { SCENARIO: scenario } },
    };
    const response = await runtime.handleEmailQueueRoutes(path, 'POST', { body: JSON.stringify(body) }, client);
    return { status: response.statusCode, ...JSON.parse(response.body) };
  }

  async function create(occurrence) {
    const result = await enqueue(occurrence);
    assert.equal(result.status, 201, JSON.stringify(result.error));
    assert.equal(result.item.status, 'scheduled');
    return result.item.id;
  }

  async function expectReceipt(id, outcomes) {
    const submissions = await transport.submissions(id);
    assert.deepEqual(submissions.map((row) => row.outcome), outcomes);
    const accepted = submissions.filter((row) => ['accepted', 'accepted-lost'].includes(row.outcome));
    assert.equal(accepted.length, 1);
    const item = await get(id);
    assert.equal(item.status, 'sent');
    assert.equal(item.attempt, undefined);
    assert.equal(item.receipt.provider, 'gmail');
    assert.equal(item.receipt.messageId, accepted[0].provider_id);
    assert.equal(item.receipt.threadId, 'synthetic-thread');
    assert.deepEqual(item.receipt.to, [recipient]);
    assert.ok(Number.isFinite(Date.parse(item.receipt.sentAt)));
    return item;
  }

  async function expectSameDayCap(now) {
    const day = runtime.berlinDay(now);
    assert.equal((await runtime.readCapUsage(client, runtime.OPERATIONS_SENDER, day))[day], 1);
  }

  const primary = await create('stable-occurrence');
  const first = await get(primary);
  const duplicate = await enqueue('stable-occurrence');
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.item.id, primary);
  const conflict = await enqueue('stable-occurrence', 'changed-content');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.error.code, 'duplicate_idempotency_key');

  let now = future(1);
  assert.equal(await transport.drain(client, now, 0), null);
  assert.deepEqual(await get(primary), first);
  assert.deepEqual(await transport.submissions(primary), []);

  let epoch = await transport.setPaused(false);
  transport.interceptSubmit(async () => {
    assert.equal((await get(primary)).status, 'sending');
    await transport.setPaused(true);
    epoch = await transport.setPaused(false);
  });
  assert.equal((await transport.drain(client, now, epoch)).failed, 1);
  const retry = await get(primary);
  assert.equal(retry.status, 'scheduled');
  assert.equal(retry.attempts, 1);
  assert.deepEqual((await transport.submissions(primary)).map((row) => row.outcome), ['fenced']);
  assert.equal(await transport.drain(client, new Date(retry.nextAttemptAt), epoch - 2), null);
  assert.equal((await transport.drain(client, later(new Date(retry.nextAttemptAt), -1), epoch)).claimed, 0);
  assert.equal((await transport.drain(client, new Date(retry.nextAttemptAt), epoch)).sent, 1);
  const receipt = await expectReceipt(primary, ['fenced', 'accepted']);
  assert.equal(receipt.attempts, 2);
  assert.ok(receipt.history.some(({ action }) => action === 'send-deferred'));
  await expectSameDayCap(now);

  // Fresh connection and adapter instances re-read durable occurrence and receipt state.
  const replayPool = new pg.Pool({ connectionTimeoutMillis: 10_000 });
  try {
    client = mailStore(replayPool, source, tableName);
    const replay = await enqueue('stable-occurrence');
    assert.equal(replay.status, 200);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.item.id, primary);
    assert.equal((await transport.drain(client, later(now, 60 * minute), epoch)).claimed, 0);
    assert.deepEqual(await get(primary), receipt);
    assert.equal((await runtime.listEmailQueueRevisions(client, primary)).length, 1);
    assert.equal(await runtime.claimSendSlot(client, {
      item: first, day: runtime.berlinDay(now), limit: 50, worker: 'stale-fixture', now,
    }), 'changed');
    await assert.rejects(runtime.updateEmailQueueItem(client, primary, {
      expectedVersion: first.version, expectedStatus: 'scheduled', patch: { status: 'failed' }, history: [],
    }), { code: 'version_conflict' });
    await expectSameDayCap(now);
    await expectReceipt(primary, ['fenced', 'accepted']);
  } finally {
    client = mailStore(pool, source, tableName);
    await replayPool.end();
  }
  console.log('PASS pause, epoch fence at transport, stale queue writes, retry deadline, receipt and durable occurrence replay');

  const ambiguous = await create('accepted-with-lost-response');
  now = future(3);
  transport.setMode('accepted-lost');
  assert.equal((await transport.drain(client, now, epoch)).unknown, 1);
  const unknown = await get(ambiguous);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.receipt, undefined);
  const attempt = unknown.attempt.messageId;
  assert.equal((await transport.submissions(ambiguous))[0].message_id, attempt);
  transport.setLookupAvailable(false);
  assert.equal((await transport.drain(client, later(new Date(unknown.nextAttemptAt), -1), epoch)).claimed, 0);
  assert.deepEqual(await transport.lookups(ambiguous), []);
  await transport.drain(client, new Date(unknown.nextAttemptAt), epoch);
  const deferred = await get(ambiguous);
  assert.equal(deferred.status, 'unknown');
  assert.equal(deferred.attempts, 1);
  assert.equal(deferred.attempt.messageId, attempt);
  assert.deepEqual(await transport.lookups(ambiguous), [{ message_id: attempt, outcome: 'unavailable' }]);
  transport.setLookupAvailable(true);
  assert.equal((await transport.drain(client, new Date(deferred.nextAttemptAt), epoch)).sent, 1);
  assert.equal((await expectReceipt(ambiguous, ['accepted-lost'])).attempts, 1);
  assert.deepEqual(await transport.lookups(ambiguous), [
    { message_id: attempt, outcome: 'unavailable' }, { message_id: attempt, outcome: 'found' },
  ]);

  const absent = await create('lost-before-accept');
  now = future(5);
  transport.setMode('lost');
  assert.equal((await transport.drain(client, now, epoch)).unknown, 1);
  const lost = await get(absent);
  assert.equal(lost.status, 'unknown');
  transport.setMode('accepted');
  assert.equal((await transport.drain(client, new Date(lost.nextAttemptAt), epoch)).sent, 1);
  assert.deepEqual(await transport.lookups(absent), [{ message_id: lost.attempt.messageId, outcome: 'absent' }]);
  assert.equal((await expectReceipt(absent, ['lost', 'accepted'])).attempts, 2);
  await expectSameDayCap(now);
  console.log('PASS ambiguous acceptance, unavailable lookup, reconciliation by Message-ID, and retry after confirmed absence');

  const expired = await create('worker-lost-after-claim');
  now = future(7);
  const pending = await get(expired);
  const claim = { item: pending, day: runtime.berlinDay(now), limit: 50, worker: 'abandoned-fixture', now };
  const racing = mailStore(pool, source, tableName);
  const contenders = await Promise.all([runtime.claimSendSlot(client, claim), runtime.claimSendSlot(racing, claim)]);
  assert.deepEqual(contenders.sort(), ['changed', 'claimed']);
  const abandoned = await get(expired);
  assert.equal(abandoned.status, 'sending');
  assert.equal(abandoned.attempt.messageId, runtime.outboxMessageId(pending));
  assert.equal((await transport.drain(client, later(now, runtime.SEND_LEASE_MS - 1), epoch)).claimed, 0);
  assert.deepEqual(await transport.lookups(expired), []);
  assert.equal((await transport.drain(client, later(now, runtime.SEND_LEASE_MS), epoch)).sent, 1);
  assert.deepEqual(await transport.lookups(expired), [{ message_id: abandoned.attempt.messageId, outcome: 'absent' }]);
  const recovered = await expectReceipt(expired, ['accepted']);
  assert.ok(recovered.history.some(({ action }) => action === 'lease-expired'));
  await expectSameDayCap(now);

  const rejected = await create('rejected-until-exhausted');
  now = future(9);
  transport.setMode('rejected');
  for (let attempt = 1; attempt <= runtime.MAX_SEND_ATTEMPTS; attempt += 1) {
    assert.equal((await transport.drain(client, now, epoch)).failed, 1);
    const item = await get(rejected);
    assert.equal(item.attempts, attempt);
    assert.equal(item.receipt, undefined);
    if (attempt < runtime.MAX_SEND_ATTEMPTS) {
      assert.equal(item.status, 'scheduled');
      assert.ok(Date.parse(item.nextAttemptAt) > now.getTime());
      now = new Date(item.nextAttemptAt);
    } else {
      assert.equal(item.status, 'failed');
      assert.equal(item.failure.fatal, true);
      assert.equal(item.nextAttemptAt, undefined);
    }
  }
  assert.equal((await transport.drain(client, later(now, 24 * 60 * minute), epoch)).claimed, 0);
  assert.deepEqual(await transport.lookups(rejected), []);
  assert.deepEqual((await transport.submissions(rejected)).map(({ outcome }) => outcome),
    Array(runtime.MAX_SEND_ATTEMPTS).fill('rejected'));
  await expectSameDayCap(now);
  console.log('PASS concurrent claim fence, expired lease recovery and terminal failure after retry exhaustion');
}

for (const key of ['PGHOST', 'PGPORT', 'PGUSER', 'PGDATABASE', 'PGPASSWORD']) {
  assert.ok(process.env[key], `Set ${key} for the isolated PostgreSQL rehearsal`);
}
const tableName = 't4-synthetic-mail-intake';
process.env.DATAOPS_INTAKE_TABLE = tableName;
const pool = new pg.Pool({ connectionTimeoutMillis: 10_000 });
try {
  assert.ok(Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num) >= 160000,
    'The mail rehearsal requires PostgreSQL 16 or newer');
  await installMailTables(pool);
  const run = randomUUID();
  await pool.query('INSERT INTO t4_mail.mail_runs (id) VALUES ($1)', [run]);
  console.log(`Mail rehearsal run ${run}`);
  let completed = false;
  let unexpectedNetwork = false;
  globalThis.fetch = () => {
    unexpectedNetwork = true;
    throw new Error('Network fetch is disabled in the mail rehearsal');
  };
  try {
    const runtime = await loadMailRuntime();
    await drill(pool, run, runtime, tableName);
    assert.equal(unexpectedNetwork, false);
    completed = true;
  } finally {
    await pool.query(
      'UPDATE t4_mail.mail_runs SET paused = true, epoch = epoch + 1, completed = $2 WHERE id = $1',
      [run, completed],
    );
  }
  console.log(`PASS mail rehearsal ${run}`);
} finally {
  await pool.end();
}
