import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventConflictError, planEventTransition, type EventCommand, type EventRecord } from '../src/events/lifecycle';
import { policy } from './helpers/eventPolicy';

const command = (transition: EventCommand['transition'], expectedVersion: number, extras: Partial<EventCommand> = {}): EventCommand => ({
  transition, expectedVersion, actor: 'test-operator', now: '2030-01-01T10:00:00Z', operationKey: `${transition}-${expectedVersion}`,
  ...extras,
});
const proposal = (type = 'podcast'): NonNullable<EventCommand['proposal']> => ({
  templateId: `template-${type}`, templateVersion: 1, policy: policy(type), title: 'Synthetic event',
  topic: 'Synthetic topic', guestNames: 'Test guest', documentUrl: 'https://example.invalid/outline', guestEmails: ['test@example.invalid'],
});
function propose(type = 'podcast') {
  return planEventTransition('hold-test', 'card-test', null, command('propose', 0, { date: '2030-02-01', window: 'midday', proposal: proposal(type), zoomUrl: 'https://zoom.us/j/123456789' }));
}
function complete(record: EventRecord): EventRecord {
  record.operations.at(-1)!.state = 'complete';
  return record;
}

test('three template types follow the same full lifecycle with template-derived timing/title/Zoom/email', () => {
  for (const type of ['podcast', 'webinar', 'workshop']) {
    let event = propose(type);
    assert.equal(event.status, 'proposed'); assert.equal(event.generation, 1);
    assert.equal(event.time, type === 'workshop' ? '12:00' : '12:30');
    assert.equal(event.operations[0].desired.summary, `(Proposal) ${type}: Synthetic event`);
    assert.equal(event.operations[0].desired.location, type === 'workshop' ? '' : 'https://zoom.us/j/123456789');
    if (type === 'workshop') {
      assert.doesNotMatch(event.operations[0].desired.description, /zoom\.us/);
    } else {
      assert.match(event.operations[0].desired.description, /https:\/\/zoom\.us\/j\/123456789/);
    }
    event = planEventTransition(event.id, event.cardId, complete(event), command('approve', event.version));
    assert.equal(event.status, 'approved'); assert.equal(event.generation, 1);
    assert.equal(event.operations.at(-1)!.desired.location, type === 'workshop' ? '' : 'https://zoom.us/j/123456789');
    assert.deepEqual(event.operations.at(-1)!.desired.emails[0].to, ['test@example.invalid']);
    assert.equal(event.operations.at(-1)!.desired.summary, `${type}: Synthetic event`);
    event.googleEventIds = { organizer: 'one', mirror: 'two' };
    event = planEventTransition(event.id, event.cardId, complete(event), command('reschedule', event.version, { date: '2030-03-01', time: '16:00', proposal: proposal(type), zoomUrl: 'https://zoom.us/j/123456789' }));
    assert.equal(event.status, 'proposed'); assert.equal(event.generation, 2);
    assert.equal(event.identityGeneration, 1); assert.equal(event.googleEventIds.organizer, 'one');
    assert.match(event.operations.at(-1)!.desired.summary, /^\(Proposal\)/);
    assert.equal(event.expiresAt, '2030-01-08T10:00:00.000Z');
    event = planEventTransition(event.id, event.cardId, complete(event), command('approve', event.version));
    assert.equal(event.status, 'approved'); assert.equal(event.generation, 2);
    event = planEventTransition(event.id, event.cardId, complete(event), command('release', event.version));
    assert.equal(event.status, 'released'); assert.equal(event.generation, 2);
    event = planEventTransition(event.id, event.cardId, complete(event), command('propose', event.version, { date: '2030-04-01', window: 'evening', proposal: proposal(type) }));
    assert.equal(event.generation, 3); assert.equal(event.identityGeneration, 3);
    assert.deepEqual(event.googleEventIds, {}); assert.equal(event.previousGoogleEventIds[0].organizer, 'one');
  }
});

test('pending effects block competing transitions; retry is stable and rejects different intent', () => {
  const event = propose();
  assert.throws(() => planEventTransition(event.id, event.cardId, event, command('approve', event.version)), /pending/);
  const retry = command('propose', 0, { date: '2030-02-01', window: 'midday', proposal: proposal(), zoomUrl: 'https://zoom.us/j/123456789', actor: 'retry-worker', now: '2030-01-02T00:00:00Z' });
  assert.deepEqual(planEventTransition(event.id, event.cardId, event, retry), event);
  retry.date = '2030-02-02';
  assert.throws(() => planEventTransition(event.id, event.cardId, event, retry), /different input/);
  event.operations[0].state = 'outcome-unknown';
  assert.throws(() => planEventTransition(event.id, event.cardId, event, command('reschedule', event.version)), /reconcile/);
});

test('CAS, ownership, released-state and time mutation guards prevent implicit approval/date drift', () => {
  const event = complete(propose());
  assert.throws(() => planEventTransition(event.id, event.cardId, event, command('approve', 0)), EventConflictError);
  assert.throws(() => planEventTransition(event.id, 'another-card', event, command('approve', 1)), /ownership/);
  assert.throws(() => planEventTransition(event.id, event.cardId, event, command('approve', 1, { date: '2030-02-02' })), /Only propose/);
  assert.throws(() => planEventTransition(event.id, event.cardId, event, command('propose', 1)), /active event/);
  const released = complete(planEventTransition(event.id, event.cardId, event, command('release', 1)));
  assert.throws(() => planEventTransition(event.id, event.cardId, released, command('reschedule', 2)), /Released/);
  assert.deepEqual(planEventTransition(event.id, event.cardId, released, command('release', 2)), released);
});

test('Calendar approval records exact audit attribution and rejects old generation/internal attendee', () => {
  const event = complete(propose());
  for (const approval of [
    { via: 'calendar-accept' as const, attendeeEmail: 'test@example.invalid', acceptedEmails: ['test@example.invalid'], generation: 0 },
    { via: 'calendar-accept' as const, attendeeEmail: 'internal@example.invalid', acceptedEmails: ['internal@example.invalid'], generation: 1 },
  ]) assert.throws(() => planEventTransition(event.id, event.cardId, event, command('approve', 1, { approval })), EventConflictError);
  const approved = planEventTransition(event.id, event.cardId, event, command('approve', 1, { approval: { via: 'calendar-accept', attendeeEmail: 'TEST@example.invalid', acceptedEmails: ['test@example.invalid'], generation: 1 } }));
  assert.equal(approved.history.at(-1)!.note, 'approved via calendar accept');
  assert.equal(approved.history.at(-1)!.attendeeEmail, 'test@example.invalid');
  assert.equal(approved.history.at(-1)!.at, '2030-01-01T10:00:00Z');
});

test('proposal validates IANA DST wall times, named windows and freezes render values', () => {
  for (const [date, time] of [['2030-03-31', '02:30'], ['2030-10-27', '02:30']]) {
    assert.throws(() => planEventTransition('hold', 'card', null, command('propose', 0, { date, time, proposal: proposal() })), /nonexistent or ambiguous/);
  }
  assert.throws(() => planEventTransition('hold', 'card', null, command('propose', 0, { date: '2030-02-01', window: 'missing', proposal: proposal() })), /Template-defined/);
  const p = proposal(); const request = command('propose', 0, { date: '2030-02-01', time: '12:30', proposal: p });
  const event = planEventTransition('hold', 'card', null, request);
  p.title = 'Changed'; p.policy.titles.approved = 'Changed';
  const approved = planEventTransition('hold', 'card', complete(event), command('approve', 1));
  assert.equal(approved.operations.at(-1)!.desired.summary, 'podcast: Synthetic event');
});


test('reschedule and reproposal do not mutate their input even when output arrays change', () => {
  for (const released of [false, true]) {
    let current = complete(propose());
    if (released) current = complete(planEventTransition(current.id, current.cardId, current, command('release', 1)));
    current.googleEventIds = { organizer: 'old-event' };
    const before = structuredClone(current);
    const next = planEventTransition(current.id, current.cardId, current, command(released ? 'propose' : 'reschedule', current.version, {
      date: '2030-03-01', time: '12:30', proposal: proposal(),
    }));
    assert.deepEqual(current, before);
    next.operations[0].state = 'pending';
    next.history[0].actor = 'changed';
    if (next.previousGoogleEventIds.length) next.previousGoogleEventIds[0].organizer = 'changed';
    assert.deepEqual(current, before);
  }
});

test('all-guest Calendar approval requires the entire eligible guest set', () => {
  const p = proposal(); p.policy.calendarAcceptance.quorum = 'all';
  p.guestEmails = ['one@example.invalid', 'two@example.invalid'];
  const current = complete(planEventTransition('hold', 'card', null, command('propose', 0, { date: '2030-02-01', time: '12:30', proposal: p })));
  const approval = { via: 'calendar-accept' as const, attendeeEmail: 'one@example.invalid', acceptedEmails: ['one@example.invalid'], generation: 1 };
  assert.throws(() => planEventTransition('hold', 'card', current, command('approve', 1, { approval })), EventConflictError);
  approval.acceptedEmails.push('two@example.invalid');
  assert.equal(planEventTransition('hold', 'card', current, command('approve', 1, { approval })).status, 'approved');
});


test('rendered expansion and dynamic email headers are validated before persistence', () => {
  const p = proposal();
  p.title = '日'.repeat(9000);
  p.policy.description = '{title}'.repeat(5);
  assert.throws(() => planEventTransition('hold', 'card', null, command('propose', 0, { date: '2030-12-03', time: '12:30', proposal: p })), /byte budget/);
  p.title = 'Topic\nInjected header'; p.policy.description = '{topic}';
  const event = complete(planEventTransition('hold', 'card', null, command('propose', 0, { date: '2030-12-03', time: '12:30', proposal: p })));
  assert.throws(() => planEventTransition('hold', 'card', event, command('approve', 1)), /single line/);
});

test('update reconciles title, topic and Zoom metadata in place with sendUpdates=none and no emails', () => {
  const p = proposal('podcast');
  p.policy.titles.proposed = '[Proposed] {title}';
  p.policy.inviteText = 'Zoom: {zoomUrl}';
  p.title = 'Finding a Computer Vision Job in Berlin: A Practical Job Search Approach';
  p.topic = 'Finding a Computer Vision Job in Berlin: A Practical Job Search Approach';
  p.guestNames = 'Stacy Sand';
  p.documentUrl = 'https://ops.dtcdev.click/sponsor-docs/doc-1?code=ABCD-EFGH';

  const proposed = complete(
    planEventTransition('hold-stacy', 'card-stacy', null, command('propose', 0, {
      date: '2026-11-23',
      time: '12:30',
      proposal: p,
      zoomUrl: 'https://zoom.us/j/94755324762',
    })),
  );
  proposed.googleEventIds = {
    'orin@datatalks.club': 'gev_org_1',
    'alexey.s.grigoriev@gmail.com': 'gev_alexey_1',
  };
  // Simulate historical propose operation that omitted Zoom location and left "Zoom: " empty
  proposed.operations[0].desired.location = '';
  proposed.operations[0].desired.description = proposed.operations[0].desired.description.replace(
    'Zoom: https://zoom.us/j/94755324762',
    'Zoom: ',
  );

  const updated = planEventTransition(
    proposed.id,
    proposed.cardId,
    proposed,
    command('update', proposed.version, {
      metadata: {
        title: 'Finding a Job in Computer Vision',
        topic: 'Finding a Job in Computer Vision',
        guestNames: 'Stacy Sand',
        documentUrl: 'https://ops.dtcdev.click/sponsor-docs/doc-1?code=ABCD-EFGH',
      },
    }),
  );

  assert.equal(updated.status, 'proposed');
  assert.equal(updated.version, proposed.version + 1);
  assert.equal(updated.generation, proposed.generation);
  assert.equal(updated.identityGeneration, proposed.identityGeneration);
  assert.equal(updated.startIso, proposed.startIso);
  assert.equal(updated.endIso, proposed.endIso);
  assert.deepEqual(updated.googleEventIds, proposed.googleEventIds);
  assert.equal(updated.renderValues.title, 'Finding a Job in Computer Vision');
  assert.equal(updated.renderValues.topic, 'Finding a Job in Computer Vision');
  assert.equal(updated.renderValues.zoomUrl, 'https://zoom.us/j/94755324762');

  const op = updated.operations.at(-1)!;
  assert.equal(op.transition, 'update');
  assert.equal(op.desired.sendUpdates, 'none');
  assert.deepEqual(op.desired.emails, []);
  assert.equal(op.desired.summary, '[Proposed] Finding a Job in Computer Vision');
  assert.equal(op.desired.location, 'https://zoom.us/j/94755324762');
  assert.match(op.desired.description, /Zoom: https:\/\/zoom\.us\/j\/94755324762/);
  assert.match(op.desired.description, /Access code: ABCD-EFGH/);

  assert.throws(
    () =>
      planEventTransition(
        updated.id,
        updated.cardId,
        complete(updated),
        command('update', updated.version, {
          date: '2026-11-24',
          metadata: {
            title: 'Finding a Job in Computer Vision',
            topic: 'Finding a Job in Computer Vision',
            guestNames: 'Stacy Sand',
            documentUrl: '',
          },
        }),
      ),
    /Only propose or reschedule/,
  );
});

test('rescheduling an approved event onto its own slot and guests is a no-op; real moves and proposals still reset', () => {
  const approved = complete(planEventTransition('hold-test', 'card-test', complete(propose()), command('approve', 1)));
  approved.googleEventIds = { organizer: 'live' };
  const same = (extras: Partial<EventCommand> = {}) => command('reschedule', approved.version, {
    operationKey: 'same-slot', date: '2030-02-01', time: '12:30', proposal: proposal(), zoomUrl: 'https://zoom.us/j/123456789', ...extras,
  });
  // Same instant via the named window and with a changed title: still nothing to move.
  for (const request of [same(), same({ time: undefined, window: 'midday' }), same({ proposal: { ...proposal(), title: 'Renamed' } })]) {
    const next = planEventTransition(approved.id, approved.cardId, approved, request);
    assert.deepEqual(next, approved, 'no generation bump, no return to proposed, no operation');
  }
  // A different time, date or guest set is a real move: back to proposed with a fresh generation.
  for (const request of [same({ time: '13:30' }), same({ date: '2030-02-02' }), same({ proposal: { ...proposal(), guestEmails: ['other@example.invalid'] } })]) {
    const moved = planEventTransition(approved.id, approved.cardId, approved, request);
    assert.equal(moved.status, 'proposed'); assert.equal(moved.generation, approved.generation + 1);
    assert.equal(moved.operations.at(-1)!.transition, 'reschedule');
    assert.equal(moved.operations.at(-1)!.state, 'pending');
  }
  // A proposal that was never accepted is not approved: rescheduling it onto the same slot re-proposes it.
  const proposed = complete(propose());
  const reproposed = planEventTransition(proposed.id, proposed.cardId, proposed, command('reschedule', 1, { date: '2030-02-01', time: '12:30', proposal: proposal() }));
  assert.equal(reproposed.status, 'proposed'); assert.equal(reproposed.generation, 2);
});
