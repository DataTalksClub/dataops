/**
 * Newsletter send-gate escalation: Friday Tasks to Orin, the Sunday dedicated
 * message to Alexey, the Monday alarm, and same-day Relay failure escalation.
 * Delivery is stubbed; Tasks go to local DynamoDB.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { createUserWithId } from '../src/db/users';
import { getTaskConsistent } from '../src/db/tasks';
import { buildNewsletterIssue, createNewsletterIssue } from '../src/db/newsletterIssues';
import { putBlockSet } from '../src/newsletter/blocksStore';
import type { IssueBlockSet } from '../src/newsletter/blocks';
import { renderDraft } from '../src/newsletter/draftApproval';
import {
  escalateRelayFailure,
  runNewsletterSendGates,
  type GateEmail,
} from '../src/newsletter/sendGateAlerts';
import { handleNewsletterIssueRoutes } from '../src/routes/newsletterIssues';

const sent: GateEmail[] = [];
const stubSend = async (_client: unknown, email: GateEmail) => {
  sent.push(email);
  return { sent: true };
};

const draftSet = (issueId: string, overrides: Partial<IssueBlockSet> = {}): IssueBlockSet => ({
  issueId,
  subject: 'Something fresh for December',
  previewText: 'All new, all useful',
  blocks: [{ id: 'nb-1', position: 0, type: 'feature', data: { title: 'Year-end review' }, version: 1, updatedAt: '', updatedBy: '', updatedByName: null }],
  version: 3,
  createdAt: '',
  updatedAt: '',
  webViewToken: 'token',
  ...overrides,
} as IssueBlockSet);

const securedSet = (issueId: string): IssueBlockSet => {
  const base = draftSet(issueId);
  const hash = renderDraft(base, { kind: 'weekly' }).payloadHash;
  return draftSet(issueId, {
    approval: { draftVersion: 3, payloadHash: hash, approvedAt: '', approvedBy: 'u', approval: 'human' },
    testReceipt: { approvedVersion: 3, payloadHash: hash, testRequestId: 'r1', campaignKey: 'k', recipient: 'a', receivedAt: '', receivedBy: 'u' },
    delivery: { state: 'scheduled', draftVersion: 3, payloadHash: hash, campaignKey: 'k', audience: 'dtc', scheduledAt: '2026-12-14T09:00:00.000Z', requestedAt: '', requestedBy: 'u', attempt: 1, requestId: 'r', updatedAt: '' },
  });
};

describe('newsletter send-gate escalation', () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, 'orin-user', { name: 'Orin', email: 'orin@datatalks.club', role: 'admin' });
  });
  after(async () => {
    await stopLocal();
  });

  it('runs the Friday check: an urgent Orin task plus an email to Orin, once', async () => {
    await createNewsletterIssue(client, buildNewsletterIssue({
      kind: 'weekly', publicationDate: '2026-12-14', issueNumber: 307, status: 'review', slots: {},
    }, 'issue-friday'));
    await putBlockSet(client, draftSet('issue-friday'), 0);
    sent.length = 0;

    const friday = await runNewsletterSendGates(client, new Date('2026-12-11T08:00:00Z'), { sendEmail: stubSend });
    assert.deepStrictEqual(friday.gates, ['friday']);
    assert.strictEqual(friday.emailsSent, 1);
    assert.deepStrictEqual(sent.map((email) => email.to), [['orin@datatalks.club']]);
    assert.match(sent[0].subject, /Friday check/);
    const task = await getTaskConsistent(client, 'newsletter-friday-gate-issue-friday-2026-12-14');
    assert.strictEqual(task?.status, 'todo');
    assert.strictEqual(task?.assigneeId, 'orin-user');
    assert.strictEqual(task?.date, '2026-12-11');

    // A second run reuses the Task and does not email again.
    const again = await runNewsletterSendGates(client, new Date('2026-12-11T09:00:00Z'), { sendEmail: stubSend });
    assert.strictEqual(again.emailsSent, 0);
    assert.strictEqual(sent.length, 1);
  });

  it('sends ONE dedicated Sunday message to Alexey and closes the gate when secured', async () => {
    sent.length = 0;
    const sunday = await runNewsletterSendGates(client, new Date('2026-12-13T17:30:00Z'), { sendEmail: stubSend });
    assert.deepStrictEqual(sunday.gates, ['sunday']);
    assert.strictEqual(sunday.emailsSent, 1);
    assert.deepStrictEqual(sent.map((email) => email.to), [['alexey@datatalks.club']]);
    assert.deepStrictEqual(sent.map((email) => email.cc ?? []), [[]]);
    assert.match(sent[0].subject, /ACTION NEEDED/);
    assert.match(sent[0].body, /Sunday 18:00 Berlin hard gate/);
    assert.match(sent[0].body, /newsletter-issues\/issue-friday\/preview/);

    // Securing the issue closes both gate Tasks without further email.
    await putBlockSet(client, securedSet('issue-friday'), 3);
    const secured = await runNewsletterSendGates(client, new Date('2026-12-13T19:00:00Z'), { sendEmail: stubSend });
    assert.strictEqual(secured.emailsSent, 0);
    assert.strictEqual((await getTaskConsistent(client, 'newsletter-friday-gate-issue-friday-2026-12-14'))?.status, 'done');
    assert.strictEqual((await getTaskConsistent(client, 'newsletter-sunday-gate-issue-friday-2026-12-14'))?.status, 'done');
  });

  it('escalates a Relay failure the same day to Orin (Cc Alexey), once', async () => {
    sent.length = 0;
    const issues = await import('../src/db/newsletterIssues').then((module) => module.getNewsletterIssue(client, 'issue-friday'));
    assert.ok(issues);
    const first = await escalateRelayFailure(client, { issue: issues, operation: 'schedule', error: new Error('Relay test 403') }, { sendEmail: stubSend });
    assert.strictEqual(first.emailed, true);
    assert.deepStrictEqual(sent.map((email) => email.to), [['orin@datatalks.club']]);
    assert.deepStrictEqual(sent.map((email) => email.cc), [['alexey@datatalks.club']]);
    const task = await getTaskConsistent(client, first.taskId);
    assert.strictEqual(task?.status, 'todo');

    const second = await escalateRelayFailure(client, { issue: issues, operation: 'schedule', error: new Error('Relay test 403') }, { sendEmail: stubSend });
    assert.strictEqual(second.emailed, false);
    assert.strictEqual(sent.length, 1);
  });

  it('runs no gate mid-week', async () => {
    const run = await runNewsletterSendGates(client, new Date('2026-12-09T08:00:00Z'), { sendEmail: stubSend });
    assert.deepStrictEqual(run.gates, []);
    assert.match(run.summary, /No send gate due/);
  });

  it('serves the gate state with the burning list first', async () => {
    const response = await handleNewsletterIssueRoutes('/api/newsletter-issues/send-gates', 'GET', {
      httpMethod: 'GET',
      path: '/api/newsletter-issues/send-gates',
      headers: {},
      body: null,
      isBase64Encoded: false,
      queryStringParameters: { today: '2026-12-14' },
    }, client);
    assert.strictEqual(response.statusCode, 200);
    const payload = JSON.parse(response.body);
    assert.strictEqual(payload.today, '2026-12-14');
    const ids = payload.issues.map((item: { issueId: string }) => item.issueId);
    assert.ok(ids.includes('issue-friday'), `issues include the Monday issue: ${ids.join(',')}`);
    const state = payload.issues.find((item: { issueId: string }) => item.issueId === 'issue-friday');
    assert.strictEqual(typeof state.ready, 'boolean');
    assert.ok(Array.isArray(payload.burning), 'burning list is present for the daily task check');
  });
});
