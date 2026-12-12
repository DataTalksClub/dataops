/**
 * Newsletter send gates (Weekly #305): Friday check, Sunday 18:00 Berlin
 * hard gate, Monday alarm, and the burning-first ordering of the daily
 * DataOps task check.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import type { NewsletterIssue } from '../src/db/newsletterIssues';
import type { IssueBlockSet } from '../src/newsletter/blocks';
import { renderDraft } from '../src/newsletter/draftApproval';
import {
  berlinMoment,
  burningIssues,
  dueSendGates,
  evaluateIssueGate,
  gateCandidates,
  gateSendDay,
} from '../src/newsletter/sendGates';

const issue = (overrides: Partial<NewsletterIssue> = {}): NewsletterIssue => ({
  id: 'issue-1',
  kind: 'weekly',
  publicationDate: '2026-12-14',
  issueNumber: 307,
  status: 'planned',
  slots: {},
  ...overrides,
} as NewsletterIssue);

const draftSet = (overrides: Partial<IssueBlockSet> = {}): IssueBlockSet => ({
  issueId: 'issue-1',
  subject: 'Something fresh for December',
  previewText: 'All new, all useful',
  blocks: [{ id: 'nb-1', position: 0, type: 'feature', data: { title: 'Year-end review' }, version: 1, updatedAt: '', updatedBy: '', updatedByName: null }],
  version: 3,
  createdAt: '',
  updatedAt: '',
  webViewToken: 'token',
  ...overrides,
} as IssueBlockSet);

/** A draft whose approval and test receipt are current and whose Relay delivery holds. */
const securedSet = (): IssueBlockSet => {
  const base = draftSet();
  const hash = renderDraft(base, { kind: 'weekly' }).payloadHash;
  return draftSet({
    approval: { draftVersion: 3, payloadHash: hash, approvedAt: '', approvedBy: 'u', approval: 'human' },
    testReceipt: { approvedVersion: 3, payloadHash: hash, testRequestId: 'r1', campaignKey: 'k', recipient: 'a', receivedAt: '', receivedBy: 'u' },
    delivery: { state: 'scheduled', draftVersion: 3, payloadHash: hash, campaignKey: 'k', audience: 'dtc', scheduledAt: '2026-12-14T09:00:00.000Z', requestedAt: '', requestedBy: 'u', attempt: 1, requestId: 'r', updatedAt: '' },
  });
};

describe('send-gate timing', () => {
  it('reads Berlin weekday and hour in winter and summer time', () => {
    // Friday 2026-12-11 12:00 UTC is 13:00 Berlin (CET).
    assert.deepStrictEqual(berlinMoment(new Date('2026-12-11T12:00:00Z')), { date: '2026-12-11', weekday: 5, hour: 13 });
    // Sunday 2026-12-13 17:30 UTC is 18:30 Berlin (CET).
    assert.deepStrictEqual(berlinMoment(new Date('2026-12-13T17:30:00Z')), { date: '2026-12-13', weekday: 7, hour: 18 });
    // Sunday 2026-07-12 16:00 UTC is 18:00 Berlin (CEST).
    assert.deepStrictEqual(berlinMoment(new Date('2026-07-12T16:00:00Z')), { date: '2026-07-12', weekday: 7, hour: 18 });
  });

  it('fires Friday any time, Sunday only from 18:00 Berlin, Monday any time', () => {
    assert.deepStrictEqual(dueSendGates(new Date('2026-12-11T07:00:00Z')), ['friday']);
    assert.deepStrictEqual(dueSendGates(new Date('2026-12-13T16:59:00Z')), []);
    assert.deepStrictEqual(dueSendGates(new Date('2026-12-13T17:00:00Z')), ['sunday']);
    assert.deepStrictEqual(dueSendGates(new Date('2026-07-12T15:59:00Z')), []);
    assert.deepStrictEqual(dueSendGates(new Date('2026-07-12T16:00:00Z')), ['sunday']);
    assert.deepStrictEqual(dueSendGates(new Date('2026-12-14T06:00:00Z')), ['monday']);
    assert.deepStrictEqual(dueSendGates(new Date('2026-12-09T06:00:00Z')), []);
  });

  it('guards next Monday for Friday/Sunday and today for Monday', () => {
    assert.strictEqual(gateSendDay('2026-12-11', 'friday'), '2026-12-14');
    assert.strictEqual(gateSendDay('2026-12-13', 'sunday'), '2026-12-14');
    assert.strictEqual(gateSendDay('2026-12-14', 'monday'), '2026-12-14');
  });
});

describe('evaluateIssueGate', () => {
  it('reports a missing draft', () => {
    const state = evaluateIssueGate(issue(), null);
    assert.strictEqual(state.ready, false);
    assert.deepStrictEqual(state.missing, ['no draft']);
  });

  it('reports each missing piece of an unapproved draft', () => {
    const state = evaluateIssueGate(issue(), draftSet());
    assert.strictEqual(state.approved, false);
    assert.strictEqual(state.testReceived, false);
    assert.strictEqual(state.scheduled, false);
    assert.deepStrictEqual(state.missing, ['owner approval', 'test receipt', 'Relay schedule']);
  });

  it('is ready only when approved, tested and scheduled', () => {
    const state = evaluateIssueGate(issue(), securedSet());
    assert.strictEqual(state.ready, true);
    assert.deepStrictEqual(state.missing, []);
  });

  it('does not count a paused campaign as scheduled', () => {
    const set = securedSet();
    const paused = draftSet({ ...set, delivery: { ...set.delivery!, state: 'paused' } });
    assert.strictEqual(evaluateIssueGate(issue(), paused).scheduled, false);
  });

  it('flags stale content against the publication date', () => {
    const state = evaluateIssueGate(issue(), draftSet({ subject: 'Free session today' }));
    assert.ok(state.stale.length > 0, 'stale subject is flagged');
    assert.ok(state.missing.some((item) => item.includes('stale date')));
  });
});

describe('gate candidates and burning order', () => {
  const issues = [
    issue({ id: 'past', publicationDate: '2026-12-07', status: 'review' }),
    issue({ id: 'monday', publicationDate: '2026-12-14', status: 'review' }),
    issue({ id: 'later', publicationDate: '2026-12-21', status: 'planned' }),
    issue({ id: 'gone', publicationDate: '2026-12-14', status: 'cancelled' }),
  ];

  it('guards the Monday issue in the week ending on the send day', () => {
    assert.deepStrictEqual(gateCandidates(issues, '2026-12-14').map((item) => item.id), ['monday']);
  });

  it('lists overdue unsecured sends first, oldest first, skipping sent and scheduled', () => {
    const sets = new Map([
      ['past', draftSet()],
      ['monday', draftSet()],
      ['later', draftSet()],
      ['gone', draftSet()],
    ]);
    assert.deepStrictEqual(burningIssues(issues, sets, '2026-12-14').map((item) => item.issueId), ['past', 'monday']);
    const sent = issues.map((item) => (item.id === 'past' ? { ...item, status: 'sent' as const } : item));
    assert.deepStrictEqual(burningIssues(sent, sets, '2026-12-14').map((item) => item.issueId), ['monday']);
    sets.set('monday', securedSet());
    assert.deepStrictEqual(burningIssues(issues, sets, '2026-12-14').map((item) => item.issueId), ['past']);
  });
});
