/**
 * Stale-date lint (Weekly #305): content dated on or before the send day
 * blocks approval, including the subject and preview text.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { findStaleDates } from '../src/newsletter/staleDates';
import { staleDateProblems } from '../src/newsletter/draftReadiness';
import { draftSendTime } from '../src/newsletter/draftApproval';
import { checkEventsBlock, eventLine, eventsWindow, type NewsletterEvent } from '../src/newsletter/eventsList';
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

  it('accepts both send-day events required by the calendar check when they follow the send', () => {
    const sendDay = '2026-12-14';
    const events: NewsletterEvent[] = ['11:00', '12:30'].map((time, index) => ({
      key: `card:${index}`, kind: 'webinar', typeLabel: 'Webinar', title: `Event ${index}`,
      guests: [], date: sendDay, time, startIso: null, link: `https://example.com/${index}`,
      linkSource: 'event-page', registrationMissing: false, href: '',
    }));
    const rows = events.map(eventLine).join('\n');
    const draft = set('', '', [block('events', 'events_list', { events: rows })]);
    assert.ok(checkEventsBlock(rows, events, eventsWindow(sendDay)).ok);
    assert.deepStrictEqual(staleDateProblems(draft, sendDay), []);
    assert.equal(staleDateProblems(draft, sendDay, '11:00').length, 1);
    assert.equal(staleDateProblems(draft, sendDay, '11:30').length, 1);
    assert.equal(staleDateProblems(draft, sendDay, '12:30').length, 1);
  });

  it('still flags dates on past or untimed event rows and stale text alongside a later event', () => {
    const draft = set('', '', [block('events', 'events_list', { events: [
      'Sun, December 13 · 11:00 AM CET · Webinar | Past event',
      'Mon, December 14 · Webinar | No confirmed time',
      'Mon, December 14 · 11:00 AM CET · Webinar | Sign up by December 12',
    ].join('\n') })]);
    const problems = staleDateProblems(draft, '2026-12-14');
    assert.deepStrictEqual(problems.map(({ message }) => /"([^"]+)"/.exec(message)?.[1]), [
      'December 13', 'December 14', 'December 12',
    ]);
  });

  it('allows dated recording recaps while still scanning the surrounding copy and other blocks', () => {
    const draft = set('', '', [
      block('recording', 'recording', {
        meta: 'Recorded December 9 | Live Q&A',
        body: 'Released on 2026-12-12.\nRegister by December 13.',
      }),
      block('podcast', 'podcast_episode', {
        meta: 'Released December 4 | Podcast',
        body: 'On December 1, we talked about data engineering.',
      }, 1),
      block('promo', 'event_spotlight', { meta: 'Released December 9' }, 2),
    ]);
    assert.deepStrictEqual(staleDateProblems(draft, '2026-12-14').map(({ blockId, field }) => [blockId, field]), [
      ['recording', 'body'], ['podcast', 'body'], ['promo', 'meta'],
    ]);
  });

  it('uses the Berlin time of a scheduled delivery and the plan after cancellation', () => {
    const issue = { publicationDate: '2026-07-06', publicationTime: '10:00' };
    const delivery: NonNullable<IssueBlockSet['delivery']> = {
      state: 'scheduled', scheduledAt: '2026-07-06T22:30:00Z', draftVersion: 1,
      payloadHash: '', campaignKey: '', audience: '', requestedAt: '',
      requestedBy: '', requestId: '', updatedAt: '', attempt: 1,
    };
    const draft = { ...set('', ''), delivery };
    assert.deepStrictEqual(draftSendTime(draft, issue), { sendDay: '2026-07-07', sendTime: '00:30' });
    assert.deepStrictEqual(draftSendTime({ ...draft, delivery: { ...delivery, state: 'cancelled' } }, issue),
      { sendDay: issue.publicationDate, sendTime: issue.publicationTime });
  });

  it('reports nothing without a send day and caps the list', () => {
    assert.deepStrictEqual(staleDateProblems(set('Free session today', ''), undefined), []);
    const many = staleDateProblems(set('today today today today today', 'today today today today today'), SEND);
    assert.ok(many.length <= 8, `capped, got ${many.length}`);
  });
});
