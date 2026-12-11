import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mergeEventsBlock, cleanTitle, buildEventLines, checkEventsBlock, eventLine, eventsCheckMessage, eventsWindow, FALLBACK_EVENT_LINK, type NewsletterEvent } from '../src/newsletter/eventsList';

const event = (over: Partial<NewsletterEvent>): NewsletterEvent => ({
  key: 'card:ff4daa7e', kind: 'office-hours', typeLabel: 'Office hours', title: 'Office hours', guests: [],
  date: '2026-12-09', time: '17:00', startIso: '2026-12-09T16:00:00.000Z', link: FALLBACK_EVENT_LINK, linkSource: 'fallback', registrationMissing: true, href: '/cards?cardId=ff4daa7e', ...over,
});
const win = eventsWindow('2026-12-07');

describe('newsletter events_list', () => {
  it('reads the 12-hour block lines and cleans card titles', () => {
    const e = event({ date: '2026-12-09', time: '18:30', startIso: '2026-12-09T17:30:00.000Z', title: 'Live Q&A' });
    assert.strictEqual(checkEventsBlock('Wed, December 9 · 6:30 PM CET · Office hours | Live Q&A | https://luma.com/x', [e], win).ok, true);
    assert.strictEqual(cleanTitle('Production AI Agents: Live Q&A with Mikhail Rozhkov, Wednesday 9 December'), 'Production AI Agents: Live Q&A');
  });

  it('uses the send date through two weeks later', () => {
    assert.deepStrictEqual(win, { from: '2026-12-07', to: '2026-12-27' });
  });

  it('covers the 16 Dec office hours for the 1 Dec issue (#305)', () => {
    assert.deepStrictEqual(eventsWindow('2026-12-01'), { from: '2026-12-01', to: '2026-12-20' });
  });

  it('fill keeps hand-added lines that match no DataOps event', () => {
    const hand = 'Tue, December 15 · 5:00 PM CET · Webinar | Hireable With AI #3 | https://luma.com/h';
    const merged = mergeEventsBlock(`${hand}\nWed, December 9 · 5:00 PM CET · Office hours | Office hours | https://x`, [event({})]);
    assert.deepStrictEqual(merged.kept, [hand]);
    assert.strictEqual(merged.lines.length, 2);
    assert.match(merged.lines[0], /December 9/);
    assert.strictEqual(merged.lines[1], hand);
  });

  it('formats a line: day, time CET, type, title, link, guest', () => {
    const line = eventLine(event({ kind: 'webinar', typeLabel: 'Webinar', title: 'Building data products', link: 'https://datatalks.club/events/468/database-ci-cd', linkSource: 'event-page', registrationMissing: false, guests: ['Ana', 'Bo'] }));
    assert.strictEqual(line, 'Wed, December 9 · 5:00 PM CET · Webinar | Building data products | https://datatalks.club/events/468/database-ci-cd | with Ana, Bo');
    assert.match(eventLine(event({ date: '2026-07-01', time: '18:00', startIso: '2026-07-01T16:00:00.000Z' })), /6:00 PM CEST/);
  });

  it('flags the two office hours with no Event page when the block lacks them', () => {
    const events = [event({}), event({ key: 'card:97587f07', date: '2026-12-16', startIso: '2026-12-16T16:00:00.000Z' })];
    const check = checkEventsBlock('Mon, Dec 8 · Webinar | Other | https://luma.com/o', events, win);
    assert.strictEqual(check.ok, false);
    assert.deepStrictEqual(check.missing.map((m) => m.eventKey), ['card:ff4daa7e', 'card:97587f07']);
    assert.strictEqual(check.noRegistration.length, 2);
    assert.match(eventsCheckMessage(check), /MISSING 2026-12-09 Office hours.*no Event page/);
  });

  it('matches same-title events by date and reports a different time', () => {
    const events = [event({}), event({ key: 'card:97587f07', date: '2026-12-16', startIso: '2026-12-16T16:00:00.000Z' })];
    const block = buildEventLines(events).join('\n');
    assert.strictEqual(checkEventsBlock(block, events, win).ok, true);
    const shifted = block.replace('5:00 PM', '6:00 PM');
    const check = checkEventsBlock(shifted, events, win);
    assert.strictEqual(check.different.length, 1);
    assert.strictEqual(check.different[0].eventKey, 'card:ff4daa7e');
    assert.strictEqual(check.missing.length, 0);
  });

  it('treats an absent block as everything missing, and no events as ready', () => {
    assert.strictEqual(checkEventsBlock(null, [event({})], win).hasBlock, false);
    assert.strictEqual(checkEventsBlock(null, [event({})], win).ok, false);
    assert.strictEqual(checkEventsBlock(null, [], win).ok, true);
  });

  it('leaves proposed-time events out of the block but reports them', () => {
    const proposed = event({ excluded: 'its time is only proposed, not confirmed' });
    assert.deepStrictEqual(buildEventLines([proposed]), []);
    const check = checkEventsBlock('', [proposed], win);
    assert.strictEqual(check.ok, true);
    assert.strictEqual(check.excluded.length, 1);
  });

  it('removes a course-only event already in the block without consuming the required same-title event', () => {
    const reason = 'Course channels only';
    const hidden = event({
      key: 'card:course', link: 'https://datatalks.club/events/101/qa', linkSource: 'event-page',
      registrationMissing: false, excluded: reason, weeklyExclusionReason: reason,
    });
    const visible = event({
      key: 'card:public', link: 'https://datatalks.club/events/102/qa', linkSource: 'event-page',
      registrationMissing: false,
    });
    const hiddenLine = eventLine(hidden).replace(hidden.link, `${hidden.link}?utm_source=weekly`);
    const hand = 'Tue, December 15 · 5:00 PM CET · Webinar | Hand-added event | https://example.com/hand-added';
    const events = [hidden, visible];
    const check = checkEventsBlock(hiddenLine, events, win);
    assert.deepStrictEqual(check.missing.map((finding) => finding.eventKey), [visible.key]);
    assert.deepStrictEqual(check.different.map((finding) => finding.eventKey), [hidden.key]);
    const merged = mergeEventsBlock(`${hiddenLine}\n${hand}`, events);
    assert.deepStrictEqual(merged.lines, [eventLine(visible), hand]);
    assert.strictEqual(merged.removedWeeklyExclusions, 1);
    assert.strictEqual(checkEventsBlock(merged.lines.join('\n'), events, win).ok, true);
  });
});
