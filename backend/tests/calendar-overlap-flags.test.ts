import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyOwnerOverlap, findOverlapFlags, isWeekendDate } from '../src/calendar/overlapFlags';

const SLOT = { startIso: '2026-11-26T11:30:00+01:00', endIso: '2026-11-26T12:30:00+01:00' };

test('DTC buffer blocks and bare lunch are soft; everything else hard', () => {
  for (const soft of ['DTC event block', 'DataTalks.Club event', 'DTC event', 'DTC buffer', 'Lunch', 'lunch break', 'обед']) {
    assert.equal(classifyOwnerOverlap({ summary: soft, startIso: SLOT.startIso, endIso: SLOT.endIso }), null, soft);
  }
  assert.equal(classifyOwnerOverlap({ summary: 'No', startIso: SLOT.startIso, endIso: SLOT.endIso }), 'owner-no');
  assert.equal(classifyOwnerOverlap({ summary: 'Vacation in Spain', startIso: SLOT.startIso, endIso: SLOT.endIso }), 'owner-vacation');
  assert.equal(classifyOwnerOverlap({ summary: 'AI Conference Berlin', startIso: SLOT.startIso, endIso: SLOT.endIso }), 'owner-conference');
  assert.equal(classifyOwnerOverlap({ summary: 'Flight to Helsinki', startIso: SLOT.startIso, endIso: SLOT.endIso }), 'owner-travel');
  assert.equal(classifyOwnerOverlap({ summary: '', startIso: SLOT.startIso, endIso: SLOT.endIso }), 'owner-untitled');
  assert.equal(classifyOwnerOverlap({ summary: '  ', startIso: SLOT.startIso, endIso: SLOT.endIso }), 'owner-untitled');
  assert.equal(
    classifyOwnerOverlap({ summary: 'Personal day', isAllDay: true, startDate: '2026-11-26', endDate: '2026-11-26' }),
    'owner-all-day',
  );
  assert.equal(classifyOwnerOverlap({ summary: 'Lunch with Guest', startIso: SLOT.startIso, endIso: SLOT.endIso }), 'owner-meeting');
  assert.equal(classifyOwnerOverlap({ summary: 'Team sync', startIso: SLOT.startIso, endIso: SLOT.endIso }), 'owner-meeting');
});

test('transparent timed events are soft except No', () => {
  assert.equal(
    classifyOwnerOverlap({ summary: 'Hold the date', transparency: 'transparent', startIso: SLOT.startIso, endIso: SLOT.endIso }),
    null,
  );
  assert.equal(
    classifyOwnerOverlap({ summary: 'No', transparency: 'transparent', startIso: SLOT.startIso, endIso: SLOT.endIso }),
    'owner-no',
  );
  assert.equal(
    classifyOwnerOverlap({ summary: 'Summit', transparency: 'transparent', isAllDay: true, startDate: '2026-12-03', endDate: '2026-12-03' }),
    'owner-conference',
  );
});

test('weekends are flagged', () => {
  assert.equal(isWeekendDate('2026-11-28'), true);
  assert.equal(isWeekendDate('2026-11-29'), true);
  assert.equal(isWeekendDate('2026-11-26'), false);
  const flags = findOverlapFlags({
    startIso: '2026-11-28T11:30:00+01:00', endIso: '2026-11-28T12:30:00+01:00',
  });
  assert.ok(flags.some((flag) => flag.source === 'weekend' && flag.kind === 'weekend'));
});

test('findOverlapFlags combines owner, hold and card overlaps; adjacent slots do not flag', () => {
  const flags = findOverlapFlags({
    ...SLOT,
    ownerEvents: [
      { summary: 'DTC event block', startIso: SLOT.startIso, endIso: SLOT.endIso },
      { summary: 'No', startIso: SLOT.startIso, endIso: SLOT.endIso },
      { summary: 'Later meeting', startIso: '2026-11-26T14:00:00+01:00', endIso: '2026-11-26T15:00:00+01:00' },
    ],
    holds: [
      { id: 'hold_self', status: 'tentative', startIso: SLOT.startIso, endIso: SLOT.endIso, title: 'Self' },
      { id: 'hold_other', status: 'confirmed', startIso: SLOT.startIso, endIso: SLOT.endIso, title: 'Other hold' },
      { id: 'hold_released', status: 'released', startIso: SLOT.startIso, endIso: SLOT.endIso, title: 'Old' },
      { id: 'hold_adjacent', status: 'tentative', startIso: SLOT.endIso, endIso: '2026-11-26T13:30:00+01:00', title: 'Next' },
    ],
    cards: [
      { id: 'card_archived', status: 'archived', eventTime: { startIso: SLOT.startIso, endIso: SLOT.endIso }, title: 'Archived' },
      { id: 'card_live', eventTime: { startIso: SLOT.startIso, endIso: SLOT.endIso }, title: 'Live event' },
    ],
    excludeHoldId: 'hold_self',
  });
  const kinds = flags.map((flag) => flag.kind);
  assert.ok(kinds.includes('owner-no'), 'hard owner conflict flagged');
  assert.ok(!flags.some((flag) => flag.label.includes('DTC event block')), 'soft buffer not flagged');
  assert.ok(!flags.some((flag) => flag.label.includes('Later meeting')), 'non-overlapping meeting not flagged');
  assert.ok(flags.some((flag) => flag.source === 'dataops-hold' && flag.refId === 'hold_other'), 'other hold flagged');
  assert.ok(!flags.some((flag) => flag.refId === 'hold_released'), 'released hold not flagged');
  assert.ok(!flags.some((flag) => flag.refId === 'hold_adjacent'), 'adjacent hold not flagged');
  assert.ok(flags.some((flag) => flag.source === 'dataops-card' && flag.refId === 'card_live'), 'live card flagged');
  assert.ok(!flags.some((flag) => flag.refId === 'card_archived'), 'archived card not flagged');
});

test('a hold overlapping its own linked card is the same event, not a suspicious overlap', () => {
  const flags = findOverlapFlags({
    ...SLOT,
    holds: [{ id: 'hold_1', cardId: 'card_1', status: 'tentative', startIso: SLOT.startIso, endIso: SLOT.endIso }],
    cards: [{ id: 'card_1', eventTime: { startIso: SLOT.startIso, endIso: SLOT.endIso }, title: 'Same event' }],
    excludeHoldId: 'hold_1',
  });
  assert.equal(flags.filter((flag) => flag.source === 'dataops-card').length, 0);
});
