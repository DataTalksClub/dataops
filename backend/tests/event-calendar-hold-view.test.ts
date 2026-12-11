import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toCalendarHoldView, type EventLifecycleResult } from '../src/events/service';

function resultWithStatus(status: string): EventLifecycleResult {
  return {
    event: {
      id: 'hold-1',
      cardId: 'card-1',
      status,
      generation: 1,
      identityGeneration: 1,
      version: 1,
      date: '2030-01-02',
      time: '12:00',
      timeZone: 'Europe/Berlin',
      startIso: '2030-01-02T11:00:00.000Z',
      endIso: '2030-01-02T12:00:00.000Z',
      durationMinutes: 60,
      expiresAt: '2030-01-09T00:00:00.000Z',
      policy: { windows: { midday: '12:00' } },
      renderValues: { title: 'Title', topic: 'Topic', documentUrl: '' },
      guestEmails: ['guest@example.invalid'],
      googleEventIds: {},
      operations: [],
    },
    sync: { state: 'synced' },
    history: [],
  } as unknown as EventLifecycleResult;
}

describe('toCalendarHoldView legacy status projection', () => {
  const cases: Array<[string, string]> = [
    ['confirmed', 'confirmed'],
    ['approved', 'confirmed'],
    ['proposed', 'tentative'],
    ['tentative', 'released'],
    ['released', 'released'],
  ];
  for (const [stored, legacy] of cases) {
    it(`projects stored ${stored} as legacy ${legacy}`, () => {
      const view = toCalendarHoldView(resultWithStatus(stored));
      assert.equal(view.status, legacy);
      assert.equal(view.lifecycleStatus, stored);
    });
  }
});
