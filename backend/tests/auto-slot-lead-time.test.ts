import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_RECORDING_MIN_LEAD_DAYS,
  addDays,
  autoSlotEarliestDate,
  nextRecordingSlots,
} from '../src/podcast/recordingSlots';
import { GUEST_AUTO_SLOT_MIN_LEAD_DAYS } from '../src/events/guestIntakeSlots';
import {
  getSponsorDocTemplate,
  hydrateGuestEventSlotOptions,
  hydratePodcastGuestSlotOptions,
} from '../src/sponsorDocs/templates';

describe('auto slot 7-day promo lead time', () => {
  it('lead constants are 7 days', () => {
    assert.equal(AUTO_RECORDING_MIN_LEAD_DAYS, 7);
    assert.equal(GUEST_AUTO_SLOT_MIN_LEAD_DAYS, 7);
  });

  it('autoSlotEarliestDate rejects same-day and 6-days-ahead, accepts 7-days-ahead', () => {
    const today = '2026-11-24';
    const earliest = autoSlotEarliestDate(today);
    assert.equal(earliest, '2026-12-01');
    assert.ok(today < earliest, 'same-day is too soon');
    assert.ok(addDays(today, 6) < earliest, '6-days-ahead is too soon');
    assert.ok(!(addDays(today, 7) < earliest), '7-days-ahead is accepted');
  });

  it('nextRecordingSlots from the 7-day floor never offers a sooner slot', () => {
    // 2026-11-24 is a Tuesday; the 7-day floor lands on Mon 2026-12-01.
    const today = '2026-11-24';
    const fromDate = autoSlotEarliestDate(today);
    const result = nextRecordingSlots({ fromDate, episodes: [], holds: [], count: 4 });
    assert.ok(result.slots.length > 0);
    for (const slot of result.slots) {
      assert.ok(slot.date >= fromDate, `slot ${slot.date} is before the 7-day floor ${fromDate}`);
    }
    assert.equal(result.slots[0].date, '2026-12-01');
    assert.equal(result.slots[0].window, 'midday');
  });

  describe('guest form hydration', () => {
    before(() => {
      // Pin "today" to Tue 2026-11-24 08:00 UTC (= 09:00 Berlin).
      mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-24T08:00:00.000Z') });
    });
    after(() => {
      mock.timers.reset();
    });

    it('rejects same-day and 6-days-ahead alternatives, accepts 7-days-ahead', () => {
      const free = [
        { date: '2026-11-24', window: 'midday', localTime: '12:30', startIso: '2026-11-24T11:30:00.000Z', endIso: '2026-11-24T12:30:00.000Z', label: 'same-day' },
        { date: '2026-11-30', window: 'midday', localTime: '12:30', startIso: '2026-11-30T11:30:00.000Z', endIso: '2026-11-30T12:30:00.000Z', label: '6-days' },
        { date: '2026-12-01', window: 'midday', localTime: '12:30', startIso: '2026-12-01T11:30:00.000Z', endIso: '2026-12-01T12:30:00.000Z', label: '7-days' },
      ];
      for (const type of ['podcast', 'webinar', 'workshop'] as const) {
        const form = hydrateGuestEventSlotOptions(getSponsorDocTemplate(type), free, { label: 'Proposed' });
        const values = form.sections.flatMap((s) => s.fields).find((f) => f.key === 'slotChoice')!.options!.map((o) => o.value);
        assert.ok(!values.includes('slot:2026-11-24:midday'), `${type}: same-day offered`);
        assert.ok(!values.includes('slot:2026-11-30:midday'), `${type}: 6-days-ahead offered`);
        assert.ok(values.includes('slot:2026-12-01:midday'), `${type}: 7-days-ahead missing`);
      }
    });

    it('keeps an explicit sooner proposed time while filtering alternatives', () => {
      const free = [
        { date: '2026-11-24', window: 'midday', localTime: '12:30', startIso: '2026-11-24T11:30:00.000Z', endIso: '2026-11-24T12:30:00.000Z', label: 'same-day' },
      ];
      const form = hydrateGuestEventSlotOptions(getSponsorDocTemplate('webinar'), free, {
        label: 'Tue 24 Nov · 12:30–13:30 Berlin',
        startIso: '2026-11-24T11:30:00.000Z',
        endIso: '2026-11-24T12:30:00.000Z',
      });
      const options = form.sections.flatMap((s) => s.fields).find((f) => f.key === 'slotChoice')!.options!;
      assert.equal(options[0].value, 'confirm_proposed');
      assert.equal(options[0].startIso, '2026-11-24T11:30:00.000Z');
      assert.ok(!options.some((o) => o.value.startsWith('slot:')), 'sooner alternative must not be offered');
    });

    it('podcast hydrate applies the same 7-day floor on Mon/Tue slots', () => {
      const free = [
        { date: '2026-11-24', window: 'midday', localTime: '12:30' },
        { date: '2026-11-30', window: 'midday', localTime: '12:30' },
        { date: '2026-12-01', window: 'midday', localTime: '12:30' },
      ];
      const form = hydratePodcastGuestSlotOptions(getSponsorDocTemplate('podcast'), free, 'Proposed');
      const values = form.sections.flatMap((s) => s.fields).find((f) => f.key === 'slotChoice')!.options!.map((o) => o.value);
      assert.ok(!values.includes('slot:2026-11-24:midday'));
      assert.ok(!values.includes('slot:2026-11-30:midday'));
      assert.ok(values.includes('slot:2026-12-01:midday'));
    });
  });
});
