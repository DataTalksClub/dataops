import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';

import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createTask, getTask } from '../src/db/tasks';
import { berlinToday, addDays } from '../src/relativeDates';
import { deriveFollowUp } from '../src/sponsorFinance/followUp';
import { ensurePaymentFollowUpTask, paymentTasksByDeal } from '../src/sponsorFinance/overdueTasks';
import { chaseDates } from '../src/sponsorFinance/chase';
import { isPaymentFollowUpDue, isPaymentFollowUpTask, paymentDeferral, paymentDeferralError, PAYMENT_NO_SEND_MAX_DAYS } from '../src/paymentTaskGuard';
import { isTaskDue } from '../src/taskReadiness';
import type { Task } from '../src/types';

const today = berlinToday();
const yesterday = addDays(today, -1);

describe('payment follow-up guard (pure)', () => {
  const finance = { source: 'sponsor-finance', tags: ['payment-follow-up'], subject: { type: 'sponsor-deal', id: 'd1' }, description: 'x' } as unknown as Task;
  it('recognises finance tasks and sponsor-deal tasks about payment', () => {
    assert.ok(isPaymentFollowUpTask(finance));
    assert.ok(isPaymentFollowUpTask({ subject: { type: 'sponsor-deal', id: 'd' }, description: 'Chase invoice 202608/40' } as Task));
    assert.ok(!isPaymentFollowUpTask({ subject: { type: 'sponsor-deal', id: 'd' }, description: 'Send logo' } as Task));
    assert.ok(!isPaymentFollowUpTask({ description: 'Pay invoice' } as Task));
  });
  it('is due on its follow-up date once waiting, otherwise on its date', () => {
    assert.ok(isPaymentFollowUpDue({ status: 'todo', date: yesterday } as Task, today));
    assert.ok(!isPaymentFollowUpDue({ status: 'waiting', date: yesterday, followUpAt: addDays(today, 3) } as Task, today));
    assert.ok(isPaymentFollowUpDue({ status: 'waiting', date: yesterday, followUpAt: today } as Task, today));
  });
  it('rejects deferring a due payment task without evidence, accepts email ref or card', () => {
    const due = { ...finance, status: 'todo', date: yesterday } as Task;
    assert.match(String(paymentDeferralError(due, {}, today)), /emailRef/);
    assert.match(String(paymentDeferralError(due, { emailRef: '  ' }, today)), /emailRef/);
    assert.strictEqual(paymentDeferralError(due, { emailRef: 'msg-1' }, today), null);
    assert.strictEqual(paymentDeferralError(due, { raisedCardId: 'card-1' }, today), null);
    assert.strictEqual(paymentDeferralError({ ...due, date: addDays(today, 2) }, {}, today), null);
    assert.strictEqual(paymentDeferralError({ ...due, source: 'x', tags: [], description: 'Send logo' } as Task, {}, today), null);
  });
});

describe('no-send verification waits (pure, synthetic historical dates)', () => {
  // Synthetic replay of the Astronomer case: invoice due 2026-11-15, Task due
  // 2026-11-20, under two weeks overdue, so verify + note + re-check on the
  // 14-day mark (2026-11-29) without any chase email.
  const astronomer = {
    id: 'synthetic-astronomer', status: 'todo', date: '2026-11-20', source: 'sponsor-finance', tags: ['payment-follow-up'],
    subject: { type: 'sponsor-deal', id: 'synthetic-deal' }, description: 'Payment follow-up: synthetic invoice',
  } as unknown as Task;
  const asOf = '2026-11-20';
  const verify = { noSendKind: 'verification', noSendReason: 'Under 14 days overdue: verified no receipt in bank feed; re-check on the 14-day mark' };

  it('still rejects the plain snooze the CLI sent on 20 Nov', () => {
    assert.match(String(paymentDeferralError(astronomer, { reason: 'later' }, asOf, '2026-11-29')), /emailRef.*noSendKind/);
  });
  it('accepts a verification wait to 29 Nov and returns the audited justification', () => {
    const result = paymentDeferral(astronomer, verify, asOf, '2026-11-29');
    assert.deepStrictEqual(result, { ok: true, noSend: { kind: 'verification', reason: verify.noSendReason } });
  });
  it('accepts a not-a-chase reason (internal decision pending)', () => {
    const result = paymentDeferral(astronomer, { noSendKind: 'not-a-chase', noSendReason: 'Waiting on Alexey decision about vendor onboarding' }, asOf, '2026-11-24');
    assert.ok(result.ok && result.noSend?.kind === 'not-a-chase');
  });
  it('rejects malformed no-send requests', () => {
    const reject = (body: Record<string, unknown>, next: string, pattern: RegExp) => {
      const result = paymentDeferral(astronomer, body, asOf, next);
      assert.ok(!result.ok, JSON.stringify(body));
      assert.strictEqual(result.status, 400);
      assert.match(result.error, pattern);
    };
    reject({ noSendKind: 'chased', noSendReason: verify.noSendReason }, '2026-11-29', /noSendKind must be one of/);
    reject({ noSendReason: verify.noSendReason }, '2026-11-29', /noSendKind must be one of/);
    reject({ noSendKind: 'verification' }, '2026-11-29', /noSendReason/);
    reject({ noSendKind: 'verification', noSendReason: 'short' }, '2026-11-29', /at least/);
    reject({ ...verify, emailRef: 'msg-1' }, '2026-11-29', /cannot also cite/);
    reject({ ...verify, raisedCardId: 'card-1' }, '2026-11-29', /cannot also cite/);
    reject(verify, '', /real next check date/);
    reject(verify, asOf, /real next check date/);
    reject(verify, '2026-11-19', /real next check date/);
    reject(verify, addDays(asOf, PAYMENT_NO_SEND_MAX_DAYS + 1), /within 14 days/);
    assert.ok(paymentDeferral(astronomer, verify, asOf, addDays(asOf, PAYMENT_NO_SEND_MAX_DAYS)).ok);
  });
  it('never lets follow-up-sent (an actual send) take the no-send path', () => {
    const result = paymentDeferral(astronomer, verify, asOf, '2026-11-27', { allowNoSend: false });
    assert.ok(!result.ok && /follow-up-sent records an email/.test(result.error));
  });
  it('rejects no-send fields on a Task that is not a payment follow-up', () => {
    const other = { ...astronomer, source: 'manual', tags: [], subject: undefined, description: 'Send logo' } as unknown as Task;
    assert.ok(!paymentDeferral(other, verify, asOf, '2026-11-29').ok);
    assert.ok(paymentDeferral(other, {}, asOf, '2026-11-29').ok);
  });
  it('keeps the ordinary chase wait requiring send evidence', () => {
    assert.strictEqual(paymentDeferral(astronomer, { emailRef: 'msg-1' }, asOf, '2026-11-27').ok, true);
    const plain = paymentDeferral(astronomer, { note: 'Chased by phone' }, asOf, '2026-11-27');
    assert.ok(!plain.ok && plain.status === 422);
  });
});

describe('followUp code after the sponsor was chased', () => {
  const issued = { invoiceState: 'issued' as const, paymentState: 'unpaid' as const, dueOn: '2026-09-20' };
  it('is payment-follow-up, not send-invoice, once a chase is recorded without sentOn', () => {
    assert.deepStrictEqual(deriveFollowUp(issued, '2026-10-14'), { code: 'send-invoice', party: 'us' });
    assert.deepStrictEqual(
      deriveFollowUp({ ...issued, chasedOn: '2026-09-28' }, '2026-10-14'),
      { code: 'payment-follow-up', party: 'us', since: '2026-09-20', daysOverdue: 24 },
    );
  });
});

describe('overdue payment tasks and chase evidence (local DynamoDB)', () => {
  let client: Awaited<ReturnType<typeof getClient>>;
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
  });
  after(async () => { await stopLocal(); });

  const invoice = { dealId: 'deal-a', organizationName: 'Acme', invoiceNumber: '202608/40', dueOn: '2026-09-01', daysOverdue: 60 };

  it('creates one task, is idempotent, then reopens a done one', async () => {
    assert.strictEqual(await ensurePaymentFollowUpTask(client, [], invoice, today), 'created');
    const first = (await paymentTasksByDeal(client)).get('deal-a') || [];
    assert.strictEqual(first.length, 1);
    assert.strictEqual(first[0].status, 'todo');
    assert.strictEqual(first[0].date, today);
    assert.strictEqual(await ensurePaymentFollowUpTask(client, first, invoice, today), 'existing');
    // A concurrent run that did not see the row loses the conditional write.
    assert.strictEqual(await ensurePaymentFollowUpTask(client, [], invoice, today), 'existing');
    assert.strictEqual(((await paymentTasksByDeal(client)).get('deal-a') || []).length, 1);

    const done = { ...first[0], status: 'done', completedAt: '2026-10-01T00:00:00Z' } as Task;
    assert.strictEqual(await ensurePaymentFollowUpTask(client, [done], invoice, today), 'reopened');
    const reopened = await getTask(client, first[0].id);
    assert.strictEqual(reopened?.status, 'todo');
    assert.strictEqual(reopened?.taskHistory.at(-1)?.action, 'reopened');
  });

  it('dates the first recorded follow-up on a deal task', async () => {
    await createTask(client, {
      description: 'Chase', date: yesterday, status: 'waiting', waitingFor: 'Acme', followUpAt: today,
      subject: { type: 'sponsor-deal', id: 'deal-b' },
    }, { actorId: 'tester' });
    const dates = await chaseDates(client);
    assert.strictEqual(dates.get('deal-b'), new Date().toISOString().slice(0, 10));
    assert.strictEqual((await chaseDates(client, 'deal-b')).size, 1);
    assert.ok(!dates.has('deal-a'));
  });

  describe('Task actions', () => {
    let handler: typeof import('../src/handler').handler;
    before(async () => {
      process.env.IS_LOCAL = 'true';
      handler = (await import('../src/handler')).handler;
    });
    const act = async (id: string, action: string, body: Record<string, unknown>) => handler({
      httpMethod: 'POST', path: `/api/tasks/${id}/actions/${action}`, body: JSON.stringify(body),
    }, {});
    const paymentTask = (extra: Record<string, unknown> = {}) => createTask(client, {
      description: 'Payment follow-up', date: yesterday, status: 'waiting', waitingFor: 'Sponsor', followUpAt: yesterday,
      source: 'sponsor-finance', tags: ['payment-follow-up'], subject: { type: 'sponsor-deal', id: 'deal-c' }, ...extra,
    }, { actorId: 'tester' });

    it('followed-up defaults the next follow-up to +7 days and needs an email ref or card when due', async () => {
      const task = await paymentTask();
      const base = { channel: 'email', note: 'Chased', expectedVersion: task.version };
      const rejected = await act(task.id, 'follow-up-sent', base);
      assert.strictEqual(rejected.statusCode, 422);
      assert.match(JSON.parse(rejected.body).error, /emailRef/);
      const accepted = await act(task.id, 'follow-up-sent', { ...base, emailRef: 'msg-42' });
      assert.strictEqual(accepted.statusCode, 200);
      const body = JSON.parse(accepted.body);
      assert.strictEqual(body.followUpAt, addDays(berlinToday(), 7));
      assert.match(body.taskHistory.at(-1).note, /msg-42/);
    });

    it('rejects snoozing a due payment follow-up silently; a raised card allows it', async () => {
      const task = await paymentTask({ status: 'todo', waitingFor: undefined, followUpAt: undefined });
      const request = { snoozedUntil: '+7d', reason: 'Still unpaid', expectedVersion: task.version };
      assert.strictEqual((await act(task.id, 'snooze', request)).statusCode, 422);
      assert.strictEqual((await act(task.id, 'mark-waiting', {
        waitingFor: 'Sponsor', followUpAt: '+7d', channel: 'email', note: 'n', expectedVersion: task.version,
      })).statusCode, 422);
      const ok = await act(task.id, 'snooze', { ...request, raisedCardId: 'card-1' });
      assert.strictEqual(ok.statusCode, 200);
    });

    it('a due payment follow-up waits and snoozes on a verification note only, audited and not a chase', async () => {
      const dealId = 'deal-verify';
      const task = await paymentTask({ status: 'todo', waitingFor: undefined, followUpAt: undefined, subject: { type: 'sponsor-deal', id: dealId } });
      const today = berlinToday();
      const reason = 'Verify receiving account (Revolut + Finom) before any chase; no email sent';

      // Malformed and ordinary chase waits leave the Task untouched.
      const noDate = await act(task.id, 'snooze', { snoozedUntil: today, reason: 'r', noSendKind: 'verification', noSendReason: reason, expectedVersion: task.version });
      assert.strictEqual(noDate.statusCode, 400);
      const tooFar = await act(task.id, 'snooze', { snoozedUntil: '+15d', reason: 'r', noSendKind: 'verification', noSendReason: reason, expectedVersion: task.version });
      assert.strictEqual(tooFar.statusCode, 400);
      const mixed = await act(task.id, 'snooze', { snoozedUntil: '+3d', reason: 'r', emailRef: 'msg-1', noSendKind: 'verification', noSendReason: reason, expectedVersion: task.version });
      assert.strictEqual(mixed.statusCode, 400);
      const plain = await act(task.id, 'mark-waiting', { waitingFor: 'Sponsor', followUpAt: '+3d', channel: 'other', note: 'checking', expectedVersion: task.version });
      assert.strictEqual(plain.statusCode, 422);
      assert.strictEqual((await getTask(client, task.id))?.version, task.version);

      const snoozed = await act(task.id, 'snooze', { snoozedUntil: '+3d', reason: 'Bank check pending', noSendKind: 'verification', noSendReason: reason, expectedVersion: task.version });
      assert.strictEqual(snoozed.statusCode, 200, snoozed.body);
      const afterSnooze = await getTask(client, task.id);
      assert.strictEqual(afterSnooze?.snoozedUntil, addDays(today, 3));
      assert.strictEqual(afterSnooze?.status, 'todo');
      const snoozeEvent = afterSnooze!.taskHistory.at(-1)!;
      assert.strictEqual(snoozeEvent.action, 'snoozed');
      assert.strictEqual(snoozeEvent.noSendKind, 'verification');
      assert.strictEqual(snoozeEvent.noSendReason, reason);
      assert.match(String(snoozeEvent.note), /no email sent - verification/);
      // Scheduler: hidden until the check date, due again on it.
      assert.strictEqual(isTaskDue(afterSnooze!, today, Date.now()), false);
      assert.strictEqual(isTaskDue(afterSnooze!, addDays(today, 3), Date.parse(`${addDays(today, 3)}T12:00:00Z`)), true);

      // Wait form: atomic status + follow-up date + audited event in one write.
      await act(task.id, 'unsnooze', { expectedVersion: afterSnooze!.version });
      const current = (await getTask(client, task.id))!;
      const waited = await act(task.id, 'mark-waiting', {
        waitingFor: 'Receiving-account verification', followUpAt: '+3d', channel: 'other', note: 'Checked AP approval; bank feed incomplete',
        noSendKind: 'verification', noSendReason: reason, expectedVersion: current.version,
      });
      assert.strictEqual(waited.statusCode, 200, waited.body);
      const afterWait = (await getTask(client, task.id))!;
      assert.strictEqual(afterWait.status, 'waiting');
      assert.strictEqual(afterWait.followUpAt, addDays(today, 3));
      assert.strictEqual(afterWait.version, current.version + 1);
      const waitEvent = afterWait.taskHistory.at(-1)!;
      assert.strictEqual(waitEvent.action, 'waiting-started');
      assert.strictEqual(waitEvent.noSendKind, 'verification');
      assert.strictEqual(isTaskDue(afterWait, today, Date.now()), false);
      assert.strictEqual(isTaskDue(afterWait, addDays(today, 3), Date.parse(`${addDays(today, 3)}T12:00:00Z`)), true);

      // A stale version cannot apply a second no-send wait.
      const stale = await act(task.id, 'mark-waiting', {
        waitingFor: 'x', followUpAt: '+2d', channel: 'other', note: 'n', noSendKind: 'verification', noSendReason: reason, expectedVersion: current.version,
      });
      assert.strictEqual(stale.statusCode, 409);

      // follow-up-sent is an actual send: no-send is refused there.
      const sentWithout = await act(task.id, 'follow-up-sent', { channel: 'email', note: 'n', noSendKind: 'verification', noSendReason: reason, expectedVersion: afterWait.version });
      assert.strictEqual(sentWithout.statusCode, 400);

      // No-send waits are not chases.
      assert.strictEqual((await chaseDates(client, dealId)).has(dealId), false);
    });

    it('leaves non-payment tasks and not-yet-due payment tasks alone', async () => {
      const other = await createTask(client, { description: 'Send logo', date: yesterday, status: 'todo' }, { actorId: 'tester' });
      assert.strictEqual((await act(other.id, 'snooze', { snoozedUntil: '+7d', reason: 'later', expectedVersion: other.version })).statusCode, 200);
      const future = await paymentTask({ status: 'todo', waitingFor: undefined, followUpAt: undefined, date: addDays(berlinToday(), 3) });
      assert.strictEqual((await act(future.id, 'snooze', { snoozedUntil: '+7d', reason: 'not due', expectedVersion: future.version })).statusCode, 200);
    });
  });
});
