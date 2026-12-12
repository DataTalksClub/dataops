/**
 * Stale-date lint (Weekly #305): content dated on or before the send day
 * blocks approval, including the subject and preview text.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { findStaleDates } from '../src/newsletter/staleDates';
import { staleDateProblems } from '../src/newsletter/draftReadiness';
import type { IssueBlock, IssueBlockSet } from '../src/newsletter/blocks';

const SEND = '2026-11-30'; // Monday, like Weekly #305.

const set = (subject: string, previewText: string, blocks: IssueBlock[] = []): IssueBlockSet => ({
  issueId: 'issue-1',
  subject,
  previewText,
  blocks,
  version: 1,
  createdAt: '',
  updatedAt: '',
  webViewToken: 'token',
});

const block = (id: string, type: string, data: Record<string, string>, position = 0): IssueBlock => ({
  id, position, type, data, version: 1, updatedAt: '', updatedBy: '', updatedByName: null,
});

describe('findStaleDates', () => {
  it('flags explicit dates on or before the send day', () => {
    assert.deepStrictEqual(findStaleDates('Join us on 30 November', SEND), [{ match: '30 November', date: '2026-11-30' }]);
    assert.deepStrictEqual(findStaleDates('Join us on November 30, 2026', SEND), [{ match: 'November 30, 2026', date: '2026-11-30' }]);
    assert.deepStrictEqual(findStaleDates('Session 2026-11-30 is live', SEND), [{ match: '2026-11-30', date: '2026-11-30' }]);
    assert.deepStrictEqual(findStaleDates('Am 30.11.2026 geht es los', SEND), [{ match: '30.11.2026', date: '2026-11-30' }]);
    assert.deepStrictEqual(findStaleDates('Am 29.11. geht es los', SEND), [{ match: '29.11.', date: '2026-11-29' }]);
  });

  it('passes future dates and recap phrasing', () => {
    assert.deepStrictEqual(findStaleDates('Join us on 7 December', SEND), []);
    assert.deepStrictEqual(findStaleDates('Join us December 7, 2026', SEND), []);
    assert.deepStrictEqual(findStaleDates('Last week we shipped three courses', SEND), []);
    assert.deepStrictEqual(findStaleDates('Yesterday on the podcast', SEND), []);
  });

  it('flags same-day urgency words like the #305 subject', () => {
    assert.deepStrictEqual(findStaleDates('Free session today', SEND), [{ match: 'today', date: SEND }]);
    assert.deepStrictEqual(findStaleDates('Join us tonight', SEND), [{ match: 'tonight', date: SEND }]);
    assert.deepStrictEqual(findStaleDates('This evening: live Q&A', SEND), [{ match: 'This evening', date: SEND }]);
  });

  it('ignores version numbers, times and invalid dates', () => {
    assert.deepStrictEqual(findStaleDates('Release v2.12 is out', SEND), []);
    assert.deepStrictEqual(findStaleDates('Ships at 10.15 in 2.12.0', SEND), []);
    assert.deepStrictEqual(findStaleDates('Doors at 10:00', SEND), []);
    assert.deepStrictEqual(findStaleDates('on 30 February, surely', SEND), []);
  });

  it('reads yearless dates against the send day', () => {
    // A January event advertised in December means next January: future, fine.
    assert.deepStrictEqual(findStaleDates('Kickoff 5 January', '2026-12-01'), []);
    // A December event advertised in January means last December: stale.
    assert.deepStrictEqual(findStaleDates('Recap of 5 December', '2026-01-12'), [{ match: '5 December', date: '2025-12-05' }]);
  });
});

describe('staleDateProblems', () => {
  it('blocks the #305 subject and preview', () => {
    const problems = staleDateProblems(set('Free session today', 'Join the session today at 18:00'), SEND);
    assert.strictEqual(problems.length, 2);
    assert.deepStrictEqual(problems.map((problem) => problem.field), ['subject', 'previewText']);
    assert.match(problems[0].message, /Stale date for a 2026-11-30 send/);
  });

  it('scans block fields but never URLs', () => {
    const problems = staleDateProblems(set('Fresh content for December', 'All new', [
      block('nb-1', 'event_spotlight', { title: 'Live workshop 30 November', cta_url: 'https://example.com/nov-30' }),
    ]), SEND);
    assert.strictEqual(problems.length, 1);
    assert.strictEqual(problems[0].blockId, 'nb-1');
    assert.strictEqual(problems[0].field, 'title');
  });

  it('reports nothing without a send day and caps the list', () => {
    assert.deepStrictEqual(staleDateProblems(set('Free session today', ''), undefined), []);
    const many = staleDateProblems(set('today today today today today', 'today today today today today'), SEND);
    assert.ok(many.length <= 8, `capped, got ${many.length}`);
  });
});
