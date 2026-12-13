import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureIo, fakePortal, isolateConfig } from './helpers.mjs';

isolateConfig();
const { guestReminders } = await import('../src/commands/automations.mjs');

const RESULT = {
  dryRun: true,
  at: '2026-12-09T16:05:00.000Z',
  counts: { blocked: 1, 'would-send': 1 },
  outcomes: [
    {
      taskId: 'task-week', cardId: 'card-1', cardTitle: 'Live Q&A', section: 'week-before', state: 'would-send',
      eventStart: '2026-12-16T16:00:00.000Z', opensAt: '2026-12-09T16:00:00.000Z', closesAt: '2026-12-15T16:00:00.000Z',
      recipients: { speakers: [{ short: 'janedoe', name: 'Jane Doe', email: 'guest@example.test', source: 'Card "Guest email" link' }], otherAttendees: ['pr@example.test'] },
      guestRsvps: [{ email: 'guest@example.test', status: 'tentative' }],
      email: { to: ['guest@example.test'], cc: ['alexey@datatalks.club'], subject: 'See you', body: 'Hi Jane,\n\nThanks', templateRevision: 'r1' },
    },
    {
      taskId: 'task-day', cardId: 'card-1', cardTitle: 'Live Q&A', section: 'day-of', state: 'blocked',
      blockers: ['<SPEAKER_ZOOM_URL>: the guest calendar invite has no Zoom link'],
    },
  ],
};

test('automations guest-reminders is a dry run unless --send', async () => {
  const calls = fakePortal({ 'POST /api/automations/guest-reminders/run': RESULT });
  const captured = captureIo();
  await guestReminders({ card: 'card-1', at: '2026-12-09T16:05:00Z' }, { print: (line) => captured.log(line) });
  assert.deepEqual(calls[0].body, { dryRun: true, cardId: 'card-1', at: '2026-12-09T16:05:00Z' });
  const text = captured.text();
  assert.match(text, /DRY RUN \(nothing sent or written\)/);
  assert.match(text, /WOULD-SEND {2}week-before {2}Live Q&A/);
  assert.match(text, /To: guest@example\.test {2}Cc: alexey@datatalks\.club {2}\(new thread\)/);
  assert.match(text, /\| Hi Jane,/);
  assert.match(text, /SPEAKER Jane Doe <guest@example\.test> \(Card "Guest email" link\)/);
  assert.match(text, /RSVP guest@example\.test: tentative/);
  assert.match(text, /Also on the invite, not reminded: pr@example\.test/);
  assert.match(text, /BLOCKER: <SPEAKER_ZOOM_URL>: the guest calendar invite has no Zoom link/);
  assert.match(text, /1 blocked, 1 would-send/);
});

test('automations guest-reminders --send runs live and refuses --at', async () => {
  const calls = fakePortal({ 'POST /api/automations/guest-reminders/run': { ...RESULT, dryRun: false, outcomes: [] } });
  await guestReminders({ send: true }, { print: () => {} });
  assert.deepEqual(calls[0].body, { dryRun: false });
  await assert.rejects(() => guestReminders({ send: true, at: '2026-12-09T16:05:00Z' }, { print: () => {} }), /--at is only for a dry run/);
});
