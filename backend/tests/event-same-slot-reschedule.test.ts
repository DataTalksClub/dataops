import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GetCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTemplate } from '../src/db/templates';
import { createCard, getCardConsistent } from '../src/db/cards';
import { getTaskConsistent } from '../src/db/tasks';
import { saveCalendarOverlaySettings } from '../src/db/calendar';
import { setCalendarHoldGoogleDepsForTests } from '../src/db/calendarHolds';
import { TABLE_CALENDAR } from '../src/db/tableNames';
import { commitEventTransition, getEventHistory, getEventRecord } from '../src/events/store';
import { planEventTransition, type EventRecord } from '../src/events/lifecycle';
import {
  approveEvent, EventConflictError, reconcileEventOperation, pollEventCalendarAcceptances, proposeEvent, rescheduleEvent, resolveCardEventPolicy,
  retryEventOperation, SAME_SLOT_RESCHEDULE_REASON, setEventEmailSenderForTests, updateEvent,
} from '../src/events/service';
import { withdrawSameSlotReschedule } from '../src/events/withdrawReschedule';
import { configureTaskChecklistStore, ensureEventRescheduleTask, eventRescheduleTaskId } from '../src/taskChecklist';
import { HOLD_ORGANIZER, type HoldGoogleDeps } from '../src/calendar/holdGoogleSync';
import { createTaskChecklistFixture } from './helpers/task-checklist-fixture';
import { holdGoogleProvider } from './helpers/hold-google';
import { policy } from './helpers/eventPolicy';
import { templateLink } from './helpers/cardTemplate';

// Synthetic only: dev addresses, local DynamoDB, fake Google, counting email sender.
const GUEST = 'dev+same-slot-guest@dtcdev.click';
const SECOND = 'dev+same-slot-second@dtcdev.click';

let client: DynamoDBDocumentClient;
let google: ReturnType<typeof holdGoogleProvider>;
let templateId: string;
let checklist: ReturnType<typeof createTaskChecklistFixture>;
let emailsSent = 0;
let n = 0;

const deps = (): HoldGoogleDeps => ({ credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });
/** Google calls that change anything: imports, inserts, patches and deletes. Reads are allowed. */
const googleWrites = () => google.calls.filter(call => call.method !== 'GET' && call.url.pathname !== '/api/agent/token').length;
const organizer = (record: EventRecord) => google.events.get(HOLD_ORGANIZER)!.get(record.googleEventIds[HOLD_ORGANIZER])!;
const opRow = async (eventId: string, key: string) =>
  (await client.send(new GetCommand({ TableName: TABLE_CALENDAR, Key: { PK: `CALEVENTLOG#${eventId}`, SK: `OP#${key}` }, ConsistentRead: true }))).Item!;

/** An approved, renamed podcast event at 2026-12-15 18:00 Berlin with two guests, the first accepted — as on the live record. */
async function approvedEvent() {
  n++;
  const card = await createCard(client, {
    ...templateLink({ id: templateId, version: 1 } as any),
    title: 'Podcast conversation with Julien Khaleghy', anchorDate: '2026-12-15', people: ['Synthetic Guest'],
    guestEmails: [GUEST, SECOND], cardLinks: [{ name: 'Podcast document', url: `https://dataops.example/podcast-docs/doc${n}` }],
  });
  await proposeEvent(client, card.id, { date: '2026-12-15', time: '18:00', guestEmails: [GUEST, SECOND], deps: deps(), actor: 'test-operator' });
  await approveEvent(client, card.id, { deps: deps(), actor: 'test-operator' });
  const updated = await updateEvent(client, card.id, { title: 'Giving AI Agents Reliable Access to the Web', deps: deps(), actor: 'test-operator' });
  const live = organizer(updated.event);
  live.attendees = live.attendees.map((a: any) => ({ ...a, responseStatus: a.email === GUEST ? 'accepted' : 'needsAction' }));
  return { card, event: updated.event };
}

/**
 * Reproduce the pre-fix bug exactly: a same-slot reschedule committed as a new
 * proposed generation with a pending "[Proposed]" invitation, a failed (deferred)
 * reconcile that wrote nothing to Google, and the auto-created checklist Task.
 */
async function stuckSameSlotReschedule() {
  const { card, event } = await approvedEvent();
  const current = (await getEventRecord(client, event.id))!;
  const fresh = (await getCardConsistent(client, card.id))!;
  const { templateId: tid, templateVersion, policy: p } = await resolveCardEventPolicy(client, fresh);
  p.titles.proposed = '[Proposed] ' + p.titles.proposed;
  const operationKey = `reschedule-${event.id}-v${current.version}-deadbeef`;
  // The old planner ignored the approved slot; planning from a "proposed" view reproduces its output.
  const next = planEventTransition(event.id, card.id, { ...current, status: 'proposed' }, {
    transition: 'reschedule', operationKey, expectedVersion: current.version, actor: 'test-operator', now: new Date().toISOString(),
    guestInvite: { eventType: 'podcast', guestTitle: 'Synthetic Guest at DataTalks.Club Podcast' },
    date: '2026-12-15', time: '18:00',
    proposal: { templateId: tid, templateVersion, policy: p, title: current.renderValues.title, topic: current.renderValues.topic,
      guestNames: current.renderValues.guestNames, documentUrl: current.renderValues.documentUrl, guestEmails: current.guestEmails },
    zoomUrl: current.renderValues.zoomUrl,
  });
  await commitEventTransition(client, fresh, current.version, next);
  await client.send(new UpdateCommand({
    TableName: TABLE_CALENDAR, Key: { PK: `CALEVENTLOG#${event.id}`, SK: `OP#${operationKey}` },
    UpdateExpression: 'SET partialGoogleEventIds = :ids, lastSyncReason = :r', ExpressionAttributeValues: { ':ids': current.googleEventIds, ':r': 'Deferred' },
  }));
  const task = await ensureEventRescheduleTask(client, { sourceKey: `${event.id}:${operationKey}`, title: next.renderValues.title, date: next.date, actorId: 'test-operator' });
  const stuck = (await getEventRecord(client, event.id))!;
  assert.equal(stuck.status, 'proposed'); assert.equal(stuck.operations.at(-1)!.state, 'pending');
  assert.match(stuck.operations.at(-1)!.desired.summary, /^\[Proposed\]/);
  assert.equal(stuck.operations.at(-1)!.desired.sendUpdates, 'all');
  assert.doesNotMatch(organizer(stuck).summary, /^\[Proposed\]/, 'Google still shows the approved invitation');
  return { card, stuck, operationKey, taskId: task.id };
}

const withdrawInput = (stuck: EventRecord, operationKey: string, extra: Record<string, unknown> = {}) => ({
  operationKey, expectedVersion: stuck.version, expectedGeneration: stuck.generation, expectedIdentityGeneration: stuck.identityGeneration,
  reason: 'Same-slot reschedule moved nothing; restore the approved invitation.', actor: 'test-operator', deps: deps(), ...extra,
});

describe('same-slot reschedule (Hub intake f69518c0)', () => {
  before(async () => {
    installOwnerAvailabilityFixture();
    checklist = createTaskChecklistFixture();
    configureTaskChecklistStore(checklist.store);
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await saveCalendarOverlaySettings(client, { connectionId: 'orin-calendar' }, 'test-operator');
    templateId = (await createTemplate(client, { name: 'Podcast', type: 'podcast', eventPolicy: policy('podcast'), taskDefinitions: [] })).id;
    setEventEmailSenderForTests(async () => { emailsSent++; return { messageId: `synthetic-${emailsSent}` }; });
  });
  beforeEach(() => {
    google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ ...deps() });
  });
  after(async () => {
    setEventEmailSenderForTests(null);
    setCalendarHoldGoogleDepsForTests({});
    configureTaskChecklistStore(null);
    checklist.cleanup();
    await stopLocal();
  });

  it('a reschedule onto the approved slot changes nothing: no generation, no proposed state, no Google, email or checklist Task', async () => {
    const { card, event } = await approvedEvent();
    const before = (await getEventRecord(client, event.id))!;
    const writes = googleWrites(); const sent = emailsSent;
    const result = await rescheduleEvent(client, card.id, { date: '2026-12-15', time: '18:00', operationKey: 'same-slot-request', deps: deps(), actor: 'test-operator' });
    const after = (await getEventRecord(client, event.id))!;
    assert.equal(after.status, 'approved'); assert.equal(after.generation, before.generation); assert.equal(after.version, before.version);
    assert.equal(after.operations.at(-1)!.key, before.operations.at(-1)!.key);
    assert.equal(result.sync.reason, SAME_SLOT_RESCHEDULE_REASON);
    assert.equal(result.rescheduleTaskId, undefined);
    assert.equal(await getTaskConsistent(client, eventRescheduleTaskId(`${event.id}:same-slot-request`)), null);
    assert.equal(googleWrites(), writes); assert.equal(emailsSent, sent);
    assert.equal((await getCardConsistent(client, card.id))!.eventTime!.status, 'approved');
  });

  it('a real move still resets approval, creates the checklist and needs a fresh RSVP', async () => {
    const { card, event } = await approvedEvent();
    const moved = await rescheduleEvent(client, card.id, { date: '2026-12-16', time: '18:00', operationKey: 'real-move', deps: deps(), actor: 'test-operator' });
    assert.equal(moved.event.status, 'proposed'); assert.equal(moved.event.generation, event.generation + 1);
    assert.ok(moved.rescheduleTaskId);
    // The guest's old acceptance does not carry over: the poll leaves the moved proposal unconfirmed.
    const poll = await pollEventCalendarAcceptances(client, { targetId: card.id, deps: deps() });
    assert.notEqual(poll.outcomes[0].action, 'approved');
    assert.equal((await getEventRecord(client, event.id))!.status, 'proposed');
  });

  it('withdraws a stuck same-slot reschedule: dry run first, then DynamoDB-only restore, Task skipped, never replayable', async () => {
    const { card, stuck, operationKey, taskId } = await stuckSameSlotReschedule();
    const writes = googleWrites(); const sent = emailsSent;

    const dry = await withdrawSameSlotReschedule(client, card.id, withdrawInput(stuck, operationKey, { dryRun: true }));
    assert.deepEqual(dry.checks.filter(c => !c.ok), [], JSON.stringify(dry.checks));
    assert.equal(dry.written, false);
    assert.equal((await getEventRecord(client, stuck.id))!.version, stuck.version, 'dry run wrote nothing');

    const done = await withdrawSameSlotReschedule(client, card.id, withdrawInput(stuck, operationKey));
    assert.equal(done.written, true); assert.equal(done.restoredGeneration, stuck.generation - 1);
    assert.deepEqual(done.rescheduleTask, { id: taskId, before: 'todo', after: 'skipped' });
    assert.equal(done.google.guestResponses[GUEST], 'accepted');

    const restored = (await getEventRecord(client, stuck.id))!;
    assert.equal(restored.status, 'approved'); assert.equal(restored.generation, stuck.generation - 1);
    assert.equal(restored.version, stuck.version + 1); assert.equal(restored.identityGeneration, stuck.identityGeneration);
    assert.equal(restored.startIso, stuck.startIso); assert.deepEqual(restored.googleEventIds, stuck.googleEventIds);
    const latest = restored.operations.at(-1)!;
    assert.equal(latest.state, 'complete'); assert.equal(latest.desired.sendUpdates, 'none'); assert.deepEqual(latest.desired.emails, []);
    assert.equal((await opRow(stuck.id, operationKey)).operation.state, 'withdrawn');
    const history = await getEventHistory(client, stuck.id);
    assert.match(history.at(-1)!.note!, /Withdrew same-slot reschedule .* no Google Calendar or email writes/);
    const time = (await getCardConsistent(client, card.id))!.eventTime!;
    assert.equal(time.status, 'approved'); assert.equal(time.generation, restored.generation); assert.equal(time.sync, 'synced');
    assert.equal((await getTaskConsistent(client, taskId))!.status, 'skipped');

    // Nothing guest-visible happened, and the withdrawn invitation can never be sent.
    assert.equal(googleWrites(), writes, 'no Google Calendar write'); assert.equal(emailsSent, sent, 'no email');
    assert.equal(organizer(restored).summary, latest.desired.summary);
    await assert.rejects(retryEventOperation(client, card.id, { operationKey, deps: deps(), actor: 'test-operator' }), /does not exist/);
    await assert.rejects(reconcileEventOperation(client, stuck.id, operationKey, deps(), 'test-operator'), /withdrawn without being applied/);
    assert.equal(googleWrites(), writes);
    // Idempotent rerun; the poller leaves the approved event alone.
    const again = await withdrawSameSlotReschedule(client, card.id, withdrawInput(stuck, operationKey));
    assert.equal(again.alreadyWithdrawn, true); assert.equal(again.written, false);
    assert.equal((await pollEventCalendarAcceptances(client, { targetId: card.id, deps: deps() })).outcomes[0].action, 'noop');
    // Later real moves work normally from the restored approval.
    const moved = await rescheduleEvent(client, card.id, { date: '2026-12-16', time: '18:00', deps: deps(), actor: 'test-operator' });
    assert.equal(moved.event.status, 'proposed'); assert.equal(moved.event.generation, stuck.generation);
  });

  it('refuses, writing nothing, when the invite reached Google, a guest declined, an email receipt exists or the record moved', async () => {
    const cases: Array<[string, (s: Awaited<ReturnType<typeof stuckSameSlotReschedule>>) => Promise<Record<string, unknown> | void>, RegExp]> = [
      ['proposed title reached Google', async ({ stuck }) => { organizer(stuck).summary = stuck.operations.at(-1)!.desired.summary; }, /google-readback/],
      ['guest declined', async ({ stuck }) => {
        const live = organizer(stuck); live.attendees = live.attendees.map((a: any) => a.email === GUEST ? { ...a, responseStatus: 'declined' } : a);
      }, /guest-responses/],
      ['email receipt', async ({ stuck, operationKey }) => {
        await client.send(new UpdateCommand({ TableName: TABLE_CALENDAR, Key: { PK: `CALEVENTLOG#${stuck.id}`, SK: `OP#${operationKey}` },
          UpdateExpression: 'SET emailReceipts = :r', ExpressionAttributeValues: { ':r': { 0: { state: 'sent', at: 'x' } } } }));
      }, /pending-operation/],
      ['stale version', async () => ({ expectedVersion: 1 }), /event-identity/],
    ];
    for (const [name, mutate, failed] of cases) {
      const stuckCase = await stuckSameSlotReschedule();
      const extra = (await mutate(stuckCase)) || {};
      const writes = googleWrites(); const sent = emailsSent;
      await assert.rejects(withdrawSameSlotReschedule(client, stuckCase.card.id, withdrawInput(stuckCase.stuck, stuckCase.operationKey, extra)),
        (error: unknown) => error instanceof EventConflictError && failed.test(error.message), name);
      const after = (await getEventRecord(client, stuckCase.stuck.id))!;
      assert.equal(after.status, 'proposed', name); assert.equal(after.version, stuckCase.stuck.version, name);
      assert.equal((await opRow(stuckCase.stuck.id, stuckCase.operationKey)).operation.state, 'pending', name);
      assert.equal((await getTaskConsistent(client, stuckCase.taskId))!.status, 'todo', name);
      assert.equal(googleWrites(), writes, name); assert.equal(emailsSent, sent, name);
    }
  });
});
