import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { getClient } from '../src/db/client';
import { getFile } from '../src/db/files';
import { getTaskConsistent, listTasksByStatus, updateTask } from '../src/db/tasks';
import { createUserWithId } from '../src/db/users';
import { setDefaultAssignee } from '../src/db/workspaceSettings';
import { handler } from '../src/handler';
import { drainEmailQueue } from '../src/emailQueue/drain';
import { emailQueueView } from '../src/routes/emailQueue';
import { OUTBOX_BACKLOG_ACTOR, OUTBOX_BACKLOG_TASK_ID } from '../src/emailQueue/backlogTask';
import { emailQueueItemId } from '../src/emailQueue/repository';
import { addDays } from '../src/relativeDates';
import {
  berlinDay,
  dayDistance,
  pacingView,
  planSchedule,
  sendMoment,
} from '../src/emailQueue/model';
import { setSponsorDocEmailDepsForTests } from '../src/sponsorDocs/emailDelivery';
import { setKnowledgeEmailTemplateLoaderForTests } from '../src/sponsorDocs/knowledgeEmailTemplate';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';

/** The operations account that runs the outbox: an admin, like every account the email queue is open to. */
const ORIN = '10000000-0000-0000-0000-000000000001';
const ALEXEY = '10000000-0000-0000-0000-000000000002';
/** An admin who is not the owner: may run the outbox, may not release custom mail. */
const OTHER_ADMIN = '10000000-0000-0000-0000-000000000003';
/** A non-admin account: the email queue is closed to it. */
const OPERATOR = '10000000-0000-0000-0000-000000000004';
const ORIN_FROM = 'orin@datatalks.club';
const COLD_FROM = 'alexey@datatalksclub.com';
const COLD_CONNECTION = 'datatalksclub-com';

function invoke(method: string, path: string, body?: unknown, actorId: string = ORIN) {
  const url = new URL(path, 'http://email-queue.test');
  return handler({
    httpMethod: method,
    path: url.pathname,
    headers: { 'x-user-id': actorId, 'content-type': 'application/json' },
    queryStringParameters: Object.fromEntries(url.searchParams),
    body: body === undefined ? null : JSON.stringify(body),
  }, {});
}

async function call(method: string, path: string, body?: unknown, actorId: string = ORIN) {
  const response = await invoke(method, path, body, actorId);
  return { status: response.statusCode, ...(JSON.parse(response.body) as Record<string, any>) };
}

/** The CRM is an admin-only area: CRM fixtures and readbacks run as the admin. */
function crm(method: string, path: string, body?: unknown) {
  return call(method, path, body, ALEXEY);
}

/** Now, but never before today's Berlin send hour, so "due today" is stable around the clock. */
function dueNow() {
  return new Date(Math.max(Date.now(), Date.parse(sendMoment(berlinDay()))));
}

type StubMode = 'ok' | 'drop' | 'drop-accepted' | 'reject' | 'no-id';

/** The Dapier token broker and the Gmail API, as the sender sees them. Nothing leaves the process. */
function gmailStub() {
  // `lookup: 'auto'` answers a Message-ID search from what Gmail was really handed.
  const state = {
    mode: 'ok' as StubMode, lookup: 'unknown' as 'unknown' | 'not_found' | 'auto', sent: [] as string[], sends: 0,
    coldAccount: null as string | null, connections: [] as string[], lookupConnections: [] as string[],
  };
  const fetchImpl: typeof fetch = async (url, init) => {
    const target = String(url);
    if (target.endsWith('/api/agent/token')) {
      const { connection_id: connection } = JSON.parse(String(init?.body));
      state.connections.push(connection);
      const account = connection === COLD_CONNECTION ? state.coldAccount : connection === 'google-calendar-orin' ? ORIN_FROM : null;
      return account
        ? Response.json({ access_token: connection, provider_account_id: account })
        : new Response('{}', { status: 404 });
    }
    if (target.includes('/messages/send')) {
      state.sends += 1;
      if (state.mode === 'drop') throw new Error('socket hang up');
      if (state.mode === 'reject') return new Response(JSON.stringify({ error: { message: 'Quota exceeded' } }), { status: 403 });
      const raw = JSON.parse(String(init?.body)).raw as string;
      state.sent.push(Buffer.from(raw, 'base64url').toString('utf8'));
      // Accepted by Gmail, but the answer never came back.
      if (state.mode === 'drop-accepted') throw new Error('socket hang up');
      if (state.mode === 'no-id') return new Response('{}', { status: 200 });
      return new Response(JSON.stringify({ id: `gmail-${state.sent.length}`, threadId: `thread-${state.sent.length}` }), { status: 200 });
    }
    // The thread a reply continues: one inbound message, as Gmail's metadata format shows it.
    if (target.includes('/threads/')) {
      return new Response(JSON.stringify({ id: '18c0attachment0001', messages: [{ id: 'inbound-1', payload: { headers: [
        { name: 'Message-ID', value: '<inbound-1@example.invalid>' }, { name: 'Subject', value: 'Invoice and W-8BEN' },
      ] } }] }), { status: 200 });
    }
    if (target.includes('/messages?')) {
      state.lookupConnections.push(new Headers(init?.headers).get('Authorization') || '');
      if (state.lookup === 'unknown') return new Response('{}', { status: 500 });
      const needle = `Message-ID: ${new URL(target).searchParams.get('q')?.replace(/^rfc822msgid:/, '')}`;
      const index = state.sent.findIndex((mime) => mime.includes(needle));
      return new Response(JSON.stringify({ messages: index >= 0 ? [{ id: `gmail-${index + 1}`, threadId: `thread-${index + 1}` }] : [] }), { status: 200 });
    }
    throw new Error(`Unexpected request in the email outbox test: ${target}`);
  };
  setSponsorDocEmailDepsForTests({ brokerUrl: 'https://dapier.test', credential: 'test-token', connectionId: 'google-calendar-orin', fetchImpl });
  return state;
}

const fence = '```';
const TEMPLATE_ID = 'template.email.outbox-test-introduction';
const markdown = [
  '# Sponsor introduction',
  '',
  '## Template 1: Introduction',
  '',
  `${fence}text`,
  'Subject: Sponsoring <COURSE>',
  '',
  'Hi <RECIPIENT_NAME>,',
  '',
  'We are running <COURSE> on <COURSE_DATE>.',
  '',
  'Read more at [the course page](https://datatalks.club/course).',
  `${fence}`,
].join('\n');

describe('email outbox', () => {
  let client: Awaited<ReturnType<typeof getClient>>;
  let gmail = gmailStub();

  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, ORIN, { name: 'Orin Test', email: 'orin@datatalks.club', role: 'admin' });
    await createUserWithId(client, OPERATOR, { name: 'Operator Test', email: 'outbox-operator@example.test', role: 'operator' });
    await createUserWithId(client, ALEXEY, { name: 'Alexey Test', email: 'alexey@datatalks.club', role: 'admin' });
    await createUserWithId(client, OTHER_ADMIN, { name: 'Other Admin', email: 'other@datatalks.club', role: 'admin' });
    await setDefaultAssignee(client, { defaultAssigneeId: ORIN, expectedVersion: 0 });
    let templateStatus = 'active';
    setKnowledgeEmailTemplateLoaderForTests(async (id) => ({ id, revision: `rev-${id}`, markdown, status: templateStatus }));
    (globalThis as any).__setTemplateStatus = (status: string) => { templateStatus = status; };
    gmail = gmailStub();
  });

  after(() => {
    setSponsorDocEmailDepsForTests({});
    setKnowledgeEmailTemplateLoaderForTests(null);
    return stopLocal();
  });

  /** A fresh Berlin day, far enough ahead that no earlier test has used its cap. */
  let sendDayOffset = 20;
  function sendDay() {
    const day = addDays(berlinDay(new Date()), sendDayOffset);
    sendDayOffset += 1;
    return new Date(Date.parse(sendMoment(day)) + 5 * 60_000);
  }

  const governedBody = (key: string, extra: Record<string, unknown> = {}) => ({
    idempotencyKey: key,
    basis: 'governed',
    template: {
      id: TEMPLATE_ID,
      sectionHeading: 'Template 1: Introduction',
      values: { COURSE: 'DE Zoomcamp 2027', COURSE_DATE: 'March 2027' },
    },
    content: { recipients: [{ email: `sponsor-${key}@example.invalid`, name: 'Sam Sponsor' }] },
    ...extra,
  });
  const customBody = (key: string, extra: Record<string, unknown> = {}) => ({
    idempotencyKey: key,
    basis: 'custom',
    content: { recipients: [{ email: `lead-${key}@example.invalid`, name: 'Lee Lead' }], subject: `Hello ${key}`, text: 'A one-off note.\n\nSecond paragraph.' },
    ...extra,
  });

  /** Review as Alexey, then approve with the token that review returned. */
  async function approveAsAlexey(id: string, revision: number, actorId = ALEXEY) {
    const review = await call('GET', `/api/email-queue/items/${id}/review`, {}, actorId);
    assert.equal(review.status, 200, JSON.stringify(review));
    return call('POST', `/api/email-queue/items/${id}/approve`, { revision, reviewToken: review.reviewToken }, actorId);
  }

  async function asyncCrm() {
    const org = await crm('POST', '/api/sponsor-crm/organizations', {
      displayName: `Outbox Co ${randomUUID().slice(0, 8)}`, domain: `outbox-${randomUUID().slice(0, 8)}.example.invalid`, sourceKey: `outbox-org-${randomUUID()}`,
    });
    const contact = await crm('POST', '/api/sponsor-crm/contacts', {
      organizationId: org.id, name: 'Sam Sponsor', emails: [`sam-${org.id.slice(0, 8)}@example.invalid`], sourceKey: `outbox-contact-${randomUUID()}`,
    });
    return { org, contact, email: `sam-${org.id.slice(0, 8)}@example.invalid` };
  }

  it('paces the backlog on Berlin calendar days, across DST and midnight', () => {
    // 25 approved items, 10 a day: today, tomorrow, then the last five the day after.
    const now = new Date('2026-12-04T12:00:00Z');
    const today = berlinDay(now);
    const queue = Array.from({ length: 25 }, (_, index) => ({
      id: `eq-${index}`, from: ORIN_FROM, paced: true, approvedAt: new Date(now.getTime() + index).toISOString(),
    }));
    const caps = { [ORIN_FROM]: { dailyLimit: 10, usage: {} } };
    const plan = planSchedule(queue, { now, caps });
    const days = queue.map((entry) => plan.get(entry.id)!.sendDate);
    assert.deepEqual([...new Set(days)], [today, addDays(today, 1), addDays(today, 2)]);
    assert.equal(days.filter((day) => day === today).length, 10);
    assert.equal(plan.get('eq-0')!.position, 1);
    assert.equal(plan.get('eq-24')!.rollovers, 2, 'the last item was pushed past two full days');
    assert.equal(plan.get('eq-3')!.rollovers, 0);

    const view = pacingView(plan, { now, caps });
    assert.equal(view.firstSendDate, today);
    assert.deepEqual(view.subsequentSendDates, [addDays(today, 1), addDays(today, 2)]);
    assert.equal(view.timezone, 'Europe/Berlin');
    assert.equal(view.days[0].remaining, 10);

    // Already-claimed sends count against their own day only.
    const usedCaps = { [ORIN_FROM]: { dailyLimit: 10, usage: { [today]: 10 } } };
    const full = planSchedule(queue.slice(0, 2), { now, caps: usedCaps });
    assert.equal(full.get('eq-0')!.sendDate, addDays(today, 1));
    assert.equal(full.get('eq-0')!.rollovers, 1);
    assert.equal(pacingView(full, { now, caps: usedCaps }).days[0].remaining, 0);

    // A lower bound in the future pushes an item to that Berlin day.
    const later = planSchedule([{ ...queue[0], id: 'eq-later', sendAfter: '2026-12-24T10:00:00Z' }], { now, caps });
    assert.equal(later.get('eq-later')!.sendDate, '2026-12-24');

    // Berlin days are civil days, not 24-hour slots: 2027-03-28 is 23 hours long.
    assert.equal(sendMoment('2027-03-26'), '2027-03-26T08:00:00.000Z', '09:00 CET');
    assert.equal(sendMoment('2027-03-28'), '2027-03-28T07:00:00.000Z', '09:00 CEST on the 23-hour day');
    assert.equal(sendMoment('2027-10-29'), '2027-10-29T07:00:00.000Z', 'still 09:00 CEST');
    assert.equal(sendMoment('2027-10-31'), '2027-10-31T08:00:00.000Z', '09:00 CET after the 25-hour night');
    assert.equal(dayDistance('2027-03-27', '2027-03-29'), 2, 'calendar days, whatever their length');

    // Rollover: half past midnight in Berlin is already the next local day.
    assert.equal(berlinDay(new Date('2026-12-04T22:20:00Z')), '2026-12-04', '23:20 in Berlin');
    assert.equal(berlinDay(new Date('2026-12-04T23:20:00Z')), '2026-12-05', '00:20 in Berlin is already the next day');
  });

  it('binds a server-rendered active governed template exactly and approves it automatically', async () => {
    const created = await call('POST', '/api/email-queue/items', governedBody('governed-1'));
    assert.equal(created.status, 201, JSON.stringify(created));
    const item = created.item;
    assert.equal(item.status, 'scheduled');
    assert.equal(item.basis, 'governed');
    assert.equal(item.approval.basis, 'governed');
    assert.equal(item.subject, 'Sponsoring DE Zoomcamp 2027');
    assert.ok(item.text.includes('Hi Sam Sponsor,'));
    assert.ok(item.text.includes('https://datatalks.club/course'), 'markdown links become plain URLs');
    assert.ok(item.html.includes('<a href="https://datatalks.club/course">https://datatalks.club/course</a>.'), 'the link is linked, its full stop is not');
    assert.ok(!item.html.includes('[the course page]'));
    assert.equal(item.template.id, TEMPLATE_ID);
    assert.equal(item.template.revision, `rev-${TEMPLATE_ID}`);
    assert.equal(item.from, 'orin@datatalks.club');
    assert.match(item.contentHash, /^[a-f0-9]{64}$/);
    assert.equal(item.sendDate, berlinDay(dueNow()));

    // A retried create with the same key lands on the stored item; different content is a conflict.
    const again = await call('POST', '/api/email-queue/items', governedBody('governed-1'));
    assert.equal(again.status, 200);
    assert.equal(again.item.id, item.id);
    assert.equal(again.duplicate, true);
    const conflicting = await call('POST', '/api/email-queue/items', governedBody('governed-1', {
      template: { id: TEMPLATE_ID, sectionHeading: 'Template 1: Introduction', values: { COURSE: 'Other course', COURSE_DATE: 'April 2027' } },
    }));
    assert.equal(conflicting.status, 409);
    assert.equal(conflicting.error.code, 'duplicate_idempotency_key');

    // Only safe, explicit placeholders: server-owned names and unresolved placeholders are refused.
    const serverOwned = await call('POST', '/api/email-queue/items', governedBody('governed-bad-1', {
      template: { id: TEMPLATE_ID, sectionHeading: 'Template 1: Introduction', values: { COURSE: 'X', COURSE_DATE: 'Y', SENDER_NAME: 'Someone' } },
    }));
    assert.equal(serverOwned.status, 422);
    const missing = await call('POST', '/api/email-queue/items', governedBody('governed-bad-2', {
      template: { id: TEMPLATE_ID, sectionHeading: 'Template 1: Introduction', values: { COURSE: 'X' } },
    }));
    assert.equal(missing.status, 422);
    const overridden = await call('POST', '/api/email-queue/items', governedBody('governed-bad-3', { content: { recipients: [{ email: 'x@example.invalid' }], subject: 'My own subject' } }));
    assert.equal(overridden.status, 400);
  });

  it('queues nothing on behalf of a template that is not active: a person reviews it', async () => {
    (globalThis as any).__setTemplateStatus('proposed');
    try {
      const created = await call('POST', '/api/email-queue/items', governedBody('governed-inactive'));
      assert.equal(created.status, 201, JSON.stringify(created));
      assert.equal(created.item.status, 'pending-approval');
      assert.equal(created.item.approval, null);
    } finally {
      (globalThis as any).__setTemplateStatus('active');
    }
  });

  it('limits operator delegation to one exact erasure revision and still checks review and delivery', async () => {
    const created = await call('POST', '/api/email-queue/items', customBody('privacy-erasure-fixture', { kind: 'transactional' }));
    assert.equal(created.status, 201);
    const { id, revision, contentHash } = created.item;
    const url = `/api/email-queue/items/${id}`;
    const review = await call('GET', `${url}/review`, {}, ORIN);
    const approve = async (actor = ORIN, reviewToken = review.reviewToken) =>
      (await call('POST', `${url}/approve`, { revision, reviewToken }, actor)).error.code;
    const previous = process.env.DATAOPS_ERASURE_APPROVAL;
    try {
      const grant = [ORIN, id, revision, contentHash];
      for (const index of [0, 1, 2, 3]) {
        process.env.DATAOPS_ERASURE_APPROVAL = grant.map((field, i) => i === index ? 'other' : field).join(':');
        assert.equal(await approve(), 'approver_forbidden');
      }
      process.env.DATAOPS_ERASURE_APPROVAL = grant.join(':');
      assert.equal(await approve(OTHER_ADMIN), 'approver_forbidden');
      assert.equal(await approve(ORIN, 'wrong'), 'review_required');
      assert.equal(await approve(), 'invalid_erasure_delivery');
    } finally {
      if (previous === undefined) delete process.env.DATAOPS_ERASURE_APPROVAL;
      else process.env.DATAOPS_ERASURE_APPROVAL = previous;
    }
  });

  it('holds custom mail for the owner, bound to the revision that was presented', async () => {
    const created = await call('POST', '/api/email-queue/items', customBody('custom-1'));
    assert.equal(created.status, 201, JSON.stringify(created));
    assert.equal(created.item.status, 'pending-approval');
    const id = created.item.id;

    // Not by token: the presented revision is what an approval names.
    assert.equal((await call('POST', `/api/email-queue/items/${id}/approve`, { revision: 1 }, ALEXEY)).error.code, 'review_required');
    assert.equal((await call('POST', `/api/email-queue/items/${id}/approve`, { revision: 2 }, ALEXEY)).status, 409);

    // Another admin may review, but only the owner's account releases custom mail.
    const otherReview = await call('GET', `/api/email-queue/items/${id}/review`, {}, OTHER_ADMIN);
    assert.equal(otherReview.status, 200);
    assert.equal(otherReview.content.subject, 'Hello custom-1');
    const forbidden = await call('POST', `/api/email-queue/items/${id}/approve`, { revision: 1, reviewToken: otherReview.reviewToken }, OTHER_ADMIN);
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.error.code, 'approver_forbidden');
    const orinReview = await call('GET', `/api/email-queue/items/${id}/review`, {}, ORIN);
    assert.equal(orinReview.status, 200, 'the operations account may review');
    assert.equal((await call('POST', `/api/email-queue/items/${id}/approve`, { revision: 1, reviewToken: orinReview.reviewToken }, ORIN)).error.code, 'approver_forbidden');
    // A non-admin account works the ad-hoc queue and is refused the email queue outright.
    assert.equal((await call('GET', '/api/queue', undefined, OPERATOR)).status, 200, 'ordinary operators keep reading the queue');
    const operatorReview = await call('GET', `/api/email-queue/items/${id}/review`, {}, OPERATOR);
    assert.equal(operatorReview.status, 403);
    assert.equal(operatorReview.code, 'admin_only_area');
    assert.equal(operatorReview.reviewToken, undefined);
    assert.equal((await call('POST', `/api/email-queue/items/${id}/approve`, { revision: 1, reviewToken: orinReview.reviewToken }, OPERATOR)).code, 'admin_only_area');

    // A token presented to somebody else does not carry over.
    const alexeyReview = await call('GET', `/api/email-queue/items/${id}/review`, {}, ALEXEY);
    assert.equal((await call('POST', `/api/email-queue/items/${id}/approve`, { revision: 1, reviewToken: otherReview.reviewToken }, ALEXEY)).status, 409, 'a token presented to somebody else is no presentation');
    assert.equal(alexeyReview.content.text, 'A one-off note.\n\nSecond paragraph.');

    const approved = await call('POST', `/api/email-queue/items/${id}/approve`, { revision: 1, reviewToken: alexeyReview.reviewToken }, ALEXEY);
    assert.equal(approved.status, 200, JSON.stringify(approved));
    assert.equal(approved.item.status, 'scheduled');
    assert.deepEqual(approved.item.approval, { basis: 'alexey', reviewedBy: ALEXEY, reviewedAt: approved.item.approval.reviewedAt, revision: 1 });
    // Already scheduled: a second approval is refused, not applied twice.
    assert.equal((await call('POST', `/api/email-queue/items/${id}/approve`, { revision: 1, reviewToken: alexeyReview.reviewToken }, ALEXEY)).error.code, 'not_approvable');
  });

  it('starts a new revision on every edit and makes the approval start over', async () => {
    const created = await call('POST', '/api/email-queue/items', governedBody('governed-edit'));
    const id = created.item.id;
    assert.equal(created.item.status, 'scheduled');

    // A scheduled item is held before it can change; metadata alone keeps the approval.
    assert.equal((await call('PUT', `/api/email-queue/items/${id}`, { revision: 1, patch: { subject: 'Edited' } })).status, 409);
    const held = await call('POST', `/api/email-queue/items/${id}/hold`, { revision: 1, reason: 'waiting for the media kit' }, ALEXEY);
    assert.equal(held.status, 200, JSON.stringify(held.error));
    assert.equal(held.item.status, 'held');
    assert.equal(held.item.hold.reason, 'waiting for the media kit');
    const tagged = await call('PUT', `/api/email-queue/items/${id}`, { revision: 1, patch: { tags: ['sponsorship', 'course'] } });
    assert.equal(tagged.item.revision, 1);
    assert.deepEqual(tagged.item.tags, ['sponsorship', 'course']);

    const edited = await call('PUT', `/api/email-queue/items/${id}`, { revision: 1, patch: { text: 'Edited copy that the template never produced.' } });
    assert.equal(edited.status, 200, JSON.stringify(edited));
    assert.equal(edited.item.revision, 2);
    assert.equal(edited.item.status, 'pending-approval', 'the edit is not covered by the old approval');
    assert.equal(edited.item.approval, null);
    assert.equal(edited.item.basis, 'custom', 'edited copy is no longer the template\'s exact rendering');
    assert.equal(edited.item.template.id, TEMPLATE_ID, 'the binding to its template survives, so it can be re-rendered');
    assert.equal(edited.item.text, 'Edited copy that the template never produced.');

    // A stale revision never overwrites the edit.
    assert.equal((await call('PUT', `/api/email-queue/items/${id}`, { revision: 1, patch: { subject: 'Stale' } })).error.code, 'revision_conflict');
    const shown = await call('GET', `/api/email-queue/items/${id}`);
    assert.deepEqual(shown.revisions.map((row: any) => row.revision), [1, 2]);

    // Re-rendering from the active template restores a governed, self-approved revision.
    const rerendered = await call('POST', `/api/email-queue/items/${id}/rerender`, { revision: 2 });
    assert.equal(rerendered.status, 200, JSON.stringify(rerendered));
    assert.equal(rerendered.item.revision, 3);
    assert.equal(rerendered.item.status, 'scheduled');
    assert.equal(rerendered.item.basis, 'governed');
    assert.equal(rerendered.item.subject, 'Sponsoring DE ZoomCamp 2027'.replace('Camp', 'camp'));
  });

  it('imports existing drafts for review and never approves them by itself', async () => {
    const imported = await call('POST', '/api/email-queue/import', {
      drafts: [
        { idempotencyKey: 'import-1', importSource: 'gmail:draft/abc', subject: 'Draft one', text: 'Saved in the mailbox', recipients: [{ email: 'draft-1@example.invalid' }], cc: ['alexey@datatalks.club'] },
        { idempotencyKey: 'import-2', importSource: 'gmail:draft/def', content: { subject: 'Draft two', text: '<p>Also saved</p>', html: '<p>Also saved</p>', recipients: [{ email: 'draft-2@example.invalid' }] }, basis: 'governed' },
      ],
    });
    assert.equal(imported.status, 201, JSON.stringify(imported));
    assert.equal(imported.created, 2);
    for (const item of imported.items) {
      assert.equal(item.status, 'pending-approval');
      assert.equal(item.basis, 'custom');
      assert.equal(item.approval, null);
      assert.ok(item.importSource.startsWith('gmail:draft/'));
    }
    assert.deepEqual(imported.items[0].cc, ['alexey@datatalks.club']);
    assert.equal(imported.items[1].html, '<p>Also saved</p>', 'a reviewed custom draft keeps its exact HTML');

    // One bad draft stores none of the batch.
    const rejected = await call('POST', '/api/email-queue/import', { drafts: [
      { idempotencyKey: 'import-3', subject: 'Fine', text: 'Fine', recipients: [{ email: 'ok@example.invalid' }] },
      { idempotencyKey: 'import-4', subject: 'Script', text: 'x', html: '<script>alert(1)</script>', recipients: [{ email: 'ok@example.invalid' }] },
    ] });
    assert.equal(rejected.status, 400);
    const list = await call('GET', '/api/email-queue?status=all&q=import');
    assert.ok(!list.items.some((item: any) => ['import-3', 'import-4'].includes(item.idempotencyKey)));

    // Re-importing the same drafts changes nothing.
    const replay = await call('POST', '/api/email-queue/import', { drafts: [{ idempotencyKey: 'import-1', importSource: 'gmail:draft/abc', subject: 'Draft one', text: 'Saved in the mailbox', recipients: [{ email: 'draft-1@example.invalid' }], cc: ['alexey@datatalks.club'] }] });
    assert.equal(replay.duplicates, 1);
    assert.equal(replay.created, 0);
  });

  it('sends at most the daily outreach cap, shows the Berlin delivery dates and keeps one Orin Task', async () => {
    // Send what the earlier tests approved, so this test starts from the day's real remaining capacity.
    gmail.mode = 'ok';
    await drainEmailQueue(client, { now: dueNow() });
    const now = dueNow();
    const today = berlinDay(now);
    const before = (await call('GET', '/api/email-queue')).pacing.days.find((day: any) => day.date === today).remaining;
    // Fill whatever is left of today, then two more that roll to tomorrow.
    for (let index = 0; index < before + 2; index += 1) {
      const created = await call('POST', '/api/email-queue/items', governedBody(`cap-${index}`));
      assert.equal(created.status, 201, JSON.stringify(created));
    }
    const first = await drainEmailQueue(client, { now });
    assert.equal(first.sent, before, JSON.stringify(first));
    assert.equal(first.capReached, true);
    assert.equal(first.remainingToday, 0);

    const list = await call('GET', '/api/email-queue');
    assert.equal(list.pacing.today, today);
    assert.equal(list.pacing.dailyLimit, 10);
    assert.equal(list.pacing.firstSendDate, addDays(today, 1));
    assert.deepEqual(list.pacing.subsequentSendDates, []);
    assert.equal(list.pacing.days[0].used, 10);
    assert.equal(list.pacing.days[0].remaining, 0);
    assert.equal(list.counts.scheduled, 2);
    const waiting = list.items.filter((item: any) => item.status === 'scheduled');
    assert.equal(waiting.length, 2);
    for (const item of waiting) {
      assert.equal(item.sendDate, addDays(today, 1));
      assert.equal(item.dailyRemaining, 10);
      assert.equal(item.rollovers, 1, 'pushed past the day it was approved on');
    }

    // One Task, owned by Orin, dated to the next Berlin send day.
    const task = await call('GET', `/api/tasks/${OUTBOX_BACKLOG_TASK_ID}`);
    assert.equal(task.status, 'todo');
    assert.equal(task.assigneeId, ORIN);
    assert.equal(task.date, addDays(today, 1));
    assert.match(task.description, /2 approved emails/);

    // Tomorrow after the send hour: the rest goes out and the Task closes as drained.
    const tomorrow = new Date(Date.parse(sendMoment(addDays(today, 1))) + 5 * 60_000);
    const second = await drainEmailQueue(client, { now: tomorrow });
    assert.equal(second.sent, 2, JSON.stringify(second));
    assert.equal(second.capReached, false);
    assert.equal((await call('GET', `/api/tasks/${OUTBOX_BACKLOG_TASK_ID}`)).status, 'done');
    const after = await call('GET', '/api/email-queue');
    assert.equal(after.backlogTask.status, 'done');
    assert.equal(after.pacing.firstSendDate, null, 'nothing is waiting');

    // What left is exactly what was approved: subject, text and html, to one recipient.
    const mime = gmail.sent[gmail.sent.length - 1];
    assert.match(mime, /^To: sponsor-cap-\d+@example\.invalid\r$/m);
    assert.match(mime, /^Subject: Sponsoring DE Zoomcamp 2027\r$/m);
    assert.match(mime, /^Message-ID: <outbox-eq-[a-f0-9]{24}-r1-a1@datatalks\.club>\r$/m);
    assert.ok(!mime.includes('Cc:'), 'no copy unless it was approved');
    const receipt = await call('GET', `/api/email-queue/items/${waiting[0].id}/receipt`);
    assert.equal(receipt.receipt.provider, 'gmail');
    assert.match(receipt.receipt.messageId, /^gmail-\d+$/);
  });

  it('keeps the cap under concurrent drains', async () => {
    const day = addDays(berlinDay(new Date()), 2);
    const now = new Date(Date.parse(sendMoment(day)) + 5 * 60_000);
    for (let index = 0; index < 12; index += 1) assert.equal((await call('POST', '/api/email-queue/items', governedBody(`race-${index}`))).status, 201);
    gmail.mode = 'ok';
    const runs = await Promise.all([drainEmailQueue(client, { now }), drainEmailQueue(client, { now }), drainEmailQueue(client, { now })]);
    const sent = runs.reduce((sum, run) => sum + run.sent, 0);
    assert.equal(sent, 10, JSON.stringify(runs));
    assert.ok(runs.some((run) => run.capReached));
    const view = await call('GET', '/api/email-queue');
    assert.equal(view.pacing.days.find((entry: any) => entry.date === day).used, 10, 'three drains together took exactly ten slots');
    const left = view.items.filter((item: any) => item.status === 'scheduled');
    assert.equal(left.length, 2);
    assert.equal(view.counts.scheduled, 2);
    // Clear the rest so later tests start from an empty queue.
    for (const item of left) assert.equal((await call('POST', `/api/email-queue/items/${item.id}/reject`, { revision: item.revision }, ALEXEY)).status, 200);
    assert.equal((await call('GET', '/api/email-queue')).counts.scheduled, 0);
  });

  it('brings the backlog Task in line when another drain writes it first', async () => {
    const day = addDays(berlinDay(new Date()), 3);
    const now = new Date(Date.parse(sendMoment(day)) + 5 * 60_000);
    assert.equal((await call('POST', '/api/email-queue/items', governedBody('raced-1'))).status, 201);
    gmail.mode = 'ok';
    let raced = false;
    const taskKey = `TASK#${OUTBOX_BACKLOG_TASK_ID}`;
    const racing = {
      send: async (command: { input?: any }) => {
        const input = command.input || {};
        const touchesTask = (input.Key?.PK === taskKey && input.ConditionExpression)
          || (input.TransactItems || []).some((item: any) => item.Update?.Key?.PK === taskKey);
        if (touchesTask && !raced) {
          raced = true;
          // Another drain wrote the Task between this drain's read and its write.
          const fresh = await getTaskConsistent(client, OUTBOX_BACKLOG_TASK_ID);
          await updateTask(client, OUTBOX_BACKLOG_TASK_ID, {
            currentTask: fresh!, expectedVersion: fresh!.version, actorId: OUTBOX_BACKLOG_ACTOR, triggerKind: 'email-outbox-backlog',
            patch: { comment: 'Another drain wrote the Task first.' },
          });
        }
        return client.send(command as never);
      },
    } as unknown as DynamoDBDocumentClient;
    const run = await drainEmailQueue(racing, { now });
    assert.equal(raced, true, 'the drain wrote the backlog Task');
    assert.equal(run.sent, 1, JSON.stringify(run));
    assert.deepEqual(
      [(await call('GET', `/api/tasks/${OUTBOX_BACKLOG_TASK_ID}`)).status, (await call('GET', '/api/email-queue')).backlogTask.status],
      ['done', 'done'],
    );
  });

  it('does not pace ordinary transactional mail', async () => {
    for (let index = 0; index < 12; index += 1) {
      assert.equal((await call('POST', '/api/email-queue/items', governedBody(`transactional-${index}`, { kind: 'transactional' }))).status, 201);
    }
    gmail.mode = 'ok';
    const run = await drainEmailQueue(client, { now: dueNow() });
    assert.equal(run.sent, 12, JSON.stringify(run));
    assert.equal(run.capReached, false);
  });

  it('reconciles an unknown provider result before any retry', async () => {
    const now = sendDay();
    // A dropped connection: the item is unknown, and nothing is retried.
    assert.equal((await call('POST', '/api/email-queue/items', governedBody('unknown-1'))).status, 201);
    gmail.mode = 'drop';
    const dropped = await drainEmailQueue(client, { now });
    assert.equal(dropped.unknown, 1, JSON.stringify(dropped));
    let item = (await call('GET', '/api/email-queue?status=unknown')).items[0];
    assert.equal(item.status, 'unknown');
    assert.equal(item.attempts, 1);
    gmail.mode = 'ok';
    gmail.lookup = 'unknown';
    const sends = gmail.sends;
    assert.equal((await drainEmailQueue(client, { now })).sent, 0);
    assert.equal(gmail.sends, sends, 'no second request while Gmail cannot say');
    assert.equal((await call('GET', '/api/email-queue/items/' + item.id)).item.status, 'unknown');

    // Gmail holds nothing for that Message-ID: the email is sent again, once.
    gmail.lookup = 'auto';
    const later = new Date(now.getTime() + 6 * 60_000);
    assert.equal((await drainEmailQueue(client, { now: later })).sent, 1);
    item = (await call('GET', '/api/email-queue/items/' + item.id)).item;
    assert.equal(item.status, 'sent');
    assert.equal(item.attempts, 2);
    assert.match(item.receipt.messageId, /^gmail-\d+$/);

    // Accepted by Gmail but never answered: the reconciliation finds it and nothing is sent twice.
    assert.equal((await call('POST', '/api/email-queue/items', governedBody('unknown-2'))).status, 201);
    gmail.mode = 'drop-accepted';
    assert.equal((await drainEmailQueue(client, { now: later })).unknown, 1);
    gmail.mode = 'ok';
    const accepted = gmail.sends;
    const settled = await drainEmailQueue(client, { now: new Date(later.getTime() + 6 * 60_000) });
    assert.equal(settled.sent, 1, JSON.stringify(settled));
    assert.equal(gmail.sends, accepted, 'found by its Message-ID, not sent again');
    const found = (await call('GET', '/api/email-queue?status=sent&q=unknown-2')).items[0];
    assert.equal(found.status, 'sent');
    assert.equal(found.receipt.messageId, `gmail-${gmail.sent.length}`);
  });

  it('retries a definite rejection with backoff, and stops after the last attempt', async () => {
    assert.equal((await call('POST', '/api/email-queue/items', governedBody('reject-1'))).status, 201);
    gmail.mode = 'reject';
    let clock = sendDay();
    const first = await drainEmailQueue(client, { now: clock });
    assert.equal(first.failed, 1, JSON.stringify(first));
    let item = (await call('GET', '/api/email-queue?status=all&q=sponsor-reject-1')).items[0];
    assert.equal(item.status, 'scheduled');
    assert.equal(item.attempts, 1);
    assert.ok(item.nextAttemptAt, 'the retry waits for its backoff');
    assert.equal((await drainEmailQueue(client, { now: clock })).sent, 0, 'not before the backoff has passed');
    // One attempt a day, after the send hour: the longest backoff is twelve hours.
    for (let attempt = 2; attempt <= 5; attempt += 1) {
      clock = new Date(clock.getTime() + 24 * 60 * 60_000);
      await drainEmailQueue(client, { now: clock });
    }
    item = (await call('GET', '/api/email-queue?status=all&q=sponsor-reject-1')).items[0];
    assert.equal(item.status, 'failed', JSON.stringify(item));
    assert.equal(item.attempts, 5);
    assert.equal(item.failure.fatal, true);
    gmail.mode = 'ok';
    const requeued = await call('POST', `/api/email-queue/items/${item.id}/retry`, { revision: item.revision });
    assert.equal(requeued.status, 200, JSON.stringify(requeued));
    assert.equal(requeued.item.status, 'scheduled');
    assert.equal((await drainEmailQueue(client, { now: new Date(clock.getTime() + 60_000) })).sent, 1);
  });

  it('writes nothing to the CRM until Gmail confirms, then records the message and follow-up exactly once', async () => {
    const { org, email } = await asyncCrm();
    const created = await call('POST', '/api/email-queue/items', customBody('crm-1', {
      organizationId: org.id, classification: 'sponsorship-outreach',
      content: { recipients: [{ email, name: 'Sam Sponsor' }], subject: 'DE Zoomcamp 2027 sponsorship', text: 'Sharing the sponsorship options.' },
    }));
    assert.equal(created.status, 201, JSON.stringify(created));
    assert.equal((await crm('GET', `/api/sponsor-crm/organizations/${org.id}`)).lastOutboundAt, undefined);
    assert.equal((await approveAsAlexey(created.item.id, 1)).status, 200);
    // Queue and approval touched no CRM record.
    assert.equal((await crm('GET', `/api/sponsor-crm/organizations/${org.id}`)).lastOutboundAt, undefined);
    assert.equal((await crm('GET', `/api/sponsor-crm/organizations/${org.id}/messages`)).items.length, 0);

    gmail.mode = 'ok';
    const now = sendDay();
    const run = await drainEmailQueue(client, { now });
    assert.equal(run.sent, 1, JSON.stringify(run));
    const item = (await call('GET', `/api/email-queue/items/${created.item.id}`)).item;
    assert.equal(item.status, 'sent');
    assert.ok(item.crmSyncedAt, JSON.stringify(item));
    const messages = (await crm('GET', `/api/sponsor-crm/organizations/${org.id}/messages`)).items;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].direction, 'outbound');
    assert.equal(messages[0].personEmail, email);
    assert.equal(messages[0].threadId, item.receipt.threadId, 'the CRM message is on the Gmail thread that was sent');
    assert.ok((await crm('GET', `/api/sponsor-crm/organizations/${org.id}`)).lastOutboundAt);
    const followUps = () => listTasksByStatus(client, 'todo').then((tasks) => tasks.filter((task) => task.source === 'sponsor-outreach-followup' && task.subject?.id === org.id));
    assert.equal((await followUps()).length, 1, 'one follow-up Task for the thread');
    // The canonical mechanism dates and assigns the follow-up: the person who sent it follows up.
    assert.equal((await followUps())[0].assigneeId, ALEXEY);

    // Later passes add no message and no Task.
    await drainEmailQueue(client, { now: new Date(now.getTime() + 60_000) });
    await drainEmailQueue(client, { now: new Date(now.getTime() + 120_000) });
    assert.equal((await crm('GET', `/api/sponsor-crm/organizations/${org.id}/messages`)).items.length, 1);
    assert.equal((await followUps()).length, 1);
  });

  it('stops an approved email when the recipient asked to stop or is on do-not-contact', async () => {
    const { org, email } = await asyncCrm();
    const created = await call('POST', '/api/email-queue/items', customBody('stop-1', {
      organizationId: org.id,
      content: { recipients: [{ email }], subject: 'Following up', text: 'Checking in.', threadId: 'thread-stop-1' },
    }));
    assert.equal((await approveAsAlexey(created.item.id, 1)).status, 200);
    // The reply arrives after approval.
    assert.equal((await crm('POST', '/api/sponsor-crm/messages', {
      personEmail: email, direction: 'inbound', threadId: 'thread-stop-1', messageId: 'msg-stop-1', subject: 'Re: Following up',
      snippet: 'Please stop emailing me, thanks.', sentAt: new Date().toISOString(),
    })).status, 201);
    const sends = gmail.sends;
    gmail.mode = 'ok';
    const now = sendDay();
    const run = await drainEmailQueue(client, { now });
    assert.equal(run.sent, 0, JSON.stringify(run));
    assert.equal(run.blocked, 1);
    assert.equal(gmail.sends, sends);
    const stopped = (await call('GET', `/api/email-queue/items/${created.item.id}`)).item;
    assert.equal(stopped.status, 'blocked');
    assert.equal(stopped.failure.reason, 'stop_reply');

    // Do-not-contact on the organization.
    const { org: dncOrg, email: dncEmail } = await asyncCrm();
    const dnc = await call('POST', '/api/email-queue/items', governedBody('dnc-1', { organizationId: dncOrg.id, content: { recipients: [{ email: dncEmail }] } }));
    assert.equal(dnc.status, 201, JSON.stringify(dnc));
    const marked = await crm('PUT', `/api/sponsor-crm/organizations/${dncOrg.id}`, { doNotContact: true, version: (await crm('GET', `/api/sponsor-crm/organizations/${dncOrg.id}`)).version });
    assert.equal(marked.status, 200, JSON.stringify(marked));
    assert.equal((await call('POST', '/api/email-queue/items', customBody('blocked-1', { content: { recipients: [{ email: 'grace@datatalks.club' }], subject: 'x', text: 'x' } }))).status, 400, 'a blocked address is refused at queue time');
    const dncRun = await drainEmailQueue(client, { now: new Date(now.getTime() + 60_000) });
    assert.equal(dncRun.blocked, 1, JSON.stringify(dncRun));
    assert.equal((await call('GET', `/api/email-queue/items/${dnc.item.id}`)).item.failure.reason, 'do_not_contact');

    // Blocked mail keeps the backlog Task on today, as work Orin must look at.
    const task = await call('GET', `/api/tasks/${OUTBOX_BACKLOG_TASK_ID}`);
    assert.equal(task.status, 'todo');
    assert.equal(task.date, berlinDay(now));
    assert.match(task.description, /blocked/);
  });

  it('respects the view filters and the envelope, and keeps the daily limit an admin setting', async () => {
    const content = { recipients: [{ email: 'a@example.invalid' }, { email: 'b@example.invalid', name: 'Bee' }], cc: ['c@example.invalid'], bcc: ['d@example.invalid'], replyTo: 'orin@datatalks.club', subject: 'Envelope', text: 'Copies included.' };
    const links = { campaignId: 'campaign-course-2027', tags: ['Course', 'sponsorship'], links: [{ label: 'Campaign', href: 'https://ops.dtcdev.click/sales-campaigns/x' }] };
    const relative = await call('POST', '/api/email-queue/items', customBody('envelope-1', { ...links, links: [{ label: 'Campaign', href: '/sales-campaigns/x' }], content }));
    assert.equal(relative.status, 400, 'links must be absolute http(s) URLs');
    const ok = await call('POST', '/api/email-queue/items', customBody('envelope-1', { ...links, content }));
    assert.equal(ok.status, 201, JSON.stringify(ok));
    assert.deepEqual(ok.item.recipients, [{ email: 'a@example.invalid' }, { email: 'b@example.invalid', name: 'Bee' }]);
    assert.deepEqual(ok.item.cc, ['c@example.invalid']);
    assert.deepEqual(ok.item.bcc, ['d@example.invalid']);
    assert.deepEqual(ok.item.tags, ['course', 'sponsorship']);
    assert.equal((await call('POST', '/api/email-queue/items', customBody('envelope-2', { content: { recipients: [{ email: 'a@example.invalid' }], cc: ['a@example.invalid'], subject: 'x', text: 'x' } }))).status, 400, 'an address appears on one header only');

    const byCampaign = await call('GET', '/api/email-queue?campaignId=campaign-course-2027');
    assert.equal(byCampaign.items.length, 1);
    assert.equal(byCampaign.items[0].id, ok.item.id);
    const byTag = await call('GET', '/api/email-queue?tag=course');
    assert.ok(byTag.items.every((item: any) => item.tags.includes('course')));
    const review = await call('GET', '/api/email-queue?status=review');
    assert.ok(review.items.every((item: any) => ['pending-approval', 'changes-requested'].includes(item.status)));
    assert.equal(review.counts.all, (await call('GET', '/api/email-queue?status=all')).items.length);

    // Sending carries the approved envelope exactly: both recipients, cc, bcc.
    assert.equal((await approveAsAlexey(ok.item.id, 1)).status, 200);
    gmail.mode = 'ok';
    assert.ok((await drainEmailQueue(client, { now: sendDay() })).sent >= 1);
    const mime = gmail.sent[gmail.sent.length - 1];
    assert.match(mime, /^To: a@example\.invalid, b@example\.invalid\r$/m);
    assert.match(mime, /^Cc: c@example\.invalid\r$/m);
    assert.match(mime, /^Bcc: d@example\.invalid\r$/m);
    assert.match(mime, /^Subject: Envelope\r$/m);

    assert.equal((await call('PUT', '/api/email-queue/settings', { dailyLimit: 0, version: 0 }, OPERATOR)).code, 'admin_only_area');
    assert.equal((await call('PUT', '/api/email-queue/settings', { dailyLimit: 0, version: 0 }, ALEXEY)).status, 400);
    const raised = await call('PUT', '/api/email-queue/settings', { dailyLimit: 25, version: 0 }, ALEXEY);
    assert.equal(raised.status, 200, JSON.stringify(raised));
    assert.equal(raised.dailyLimit, 25);
    assert.equal((await call('PUT', '/api/email-queue/settings', { dailyLimit: 30, version: 0 }, ALEXEY)).error.code, 'version_conflict');
    assert.equal((await call('GET', '/api/email-queue/forecast')).dailyLimit, 25);
    await call('PUT', '/api/email-queue/settings', { dailyLimit: 10, version: 1 }, ALEXEY);
  });

  it('rejects and returns items without ever sending them', async () => {
    const first = await call('POST', '/api/email-queue/items', customBody('lifecycle-1'));
    const second = await call('POST', '/api/email-queue/items', customBody('lifecycle-2'));
    const rejected = await call('POST', `/api/email-queue/items/${first.item.id}/reject`, { revision: 1, note: 'Wrong recipient' }, ALEXEY);
    assert.equal(rejected.status, 200, JSON.stringify(rejected));
    assert.equal(rejected.item.status, 'rejected');
    assert.equal(rejected.item.rejection.note, 'Wrong recipient');
    const changes = await call('POST', `/api/email-queue/items/${second.item.id}/request-changes`, { revision: 1, note: 'Add the date' }, ALEXEY);
    assert.equal(changes.status, 200, JSON.stringify(changes));
    assert.equal(changes.item.status, 'changes-requested');
    assert.equal((await call('POST', `/api/email-queue/items/${second.item.id}/request-changes`, { revision: 1 }, ALEXEY)).status, 400);
    const sends = gmail.sends;
    const run = await drainEmailQueue(client, { now: sendDay() });
    assert.equal(run.sent, 0, JSON.stringify(run));
    assert.equal(gmail.sends, sends);
    assert.equal((await call('GET', `/api/email-queue/items/${first.item.id}/receipt`)).status, 404);
    const dry = await call('POST', '/api/email-queue/drain', { dryRun: true }, ALEXEY);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.claimed, 0);
    assert.equal(gmail.sends, sends);
  });

  describe('private attachments', () => {
    const uploadDir = path.join(__dirname, '..', `test-uploads-email-queue-${process.pid}`);
    before(() => { process.env.UPLOAD_DIR = uploadDir; });
    after(() => {
      fs.rmSync(uploadDir, { recursive: true, force: true });
      delete process.env.UPLOAD_DIR;
    });

    /** A dummy file, stored privately as a Task file or as a library document. Never a real document. */
    async function dummyDocument(filename: string, label: string, area: 'task' | 'library', storedType = 'application/pdf') {
      const content = Buffer.from(`%PDF-1.4\n% outbox attachment fixture: ${label}\n%%EOF\n`);
      const owner = area === 'library' ? 'library' : (await call('POST', '/api/tasks', { description: `Attachment fixture ${label}`, date: berlinDay() })).id;
      const boundary = `----OutboxAttachment${randomUUID()}`;
      const body = [
        `--${boundary}`, 'Content-Disposition: form-data; name="taskId"', '', String(owner),
        `--${boundary}`, `Content-Disposition: form-data; name="file"; filename="${filename}"`, `Content-Type: ${storedType}`, '',
        content.toString('binary'), `--${boundary}--`, '',
      ].join('\r\n');
      const response = await handler({
        httpMethod: 'POST', path: '/api/files', queryStringParameters: {},
        // The library is an admin-only area: an admin files the library fixture.
        headers: { 'x-user-id': area === 'library' ? ALEXEY : ORIN, 'content-type': `multipart/form-data; boundary=${boundary}` }, body, isBase64Encoded: false,
      } as unknown as Parameters<typeof handler>[0], {});
      assert.equal(response.statusCode, 201, response.body);
      const { file } = JSON.parse(response.body) as { file: { id: string } };
      return { fileId: file.id, content, sha256: createHash('sha256').update(content).digest('hex') };
    }

    /** A reply with both body formats on a Gmail thread: the shape of "answer Sumalatha with the invoice and the form". */
    const replyBody = (key: string, attachments: unknown[]) => ({
      idempotencyKey: key, kind: 'transactional', basis: 'custom',
      content: {
        recipients: [{ email: 'outbox-attachment@example.invalid', name: 'Lee Lead' }],
        subject: 'Re: Invoice and W-8BEN',
        text: 'Hello Lee,\n\nThe invoice and the signed form are attached.\nPayment is due in 30 days.\n\nBest',
        html: '<p>Hello Lee,</p><p>The invoice and the signed form are attached.<br>Payment is due in 30 days.</p><p>Best</p>',
        threadId: '18c0attachment0001',
        attachments,
      },
    });
    const reference = (dummy: { fileId: string; content: Buffer; sha256: string }, name = '') => ({
      fileId: dummy.fileId, name: name || undefined, contentType: 'application/pdf', sizeBytes: dummy.content.length, sha256: dummy.sha256,
    });

    it('prepares a pending-approval reply with two private attachment references and sends nothing', async () => {
      const invoice = await dummyDocument('INVOICE-DUMMY.pdf', 'invoice', 'library');
      const form = await dummyDocument('W-8BEN-DUMMY.pdf', 'w-8ben', 'task');
      const request = replyBody('attach-1', [{ fileId: invoice.fileId }, { fileId: form.fileId, name: 'W-8BEN-SIGNED-DUMMY.pdf' }]);
      const expected = [reference(invoice, 'INVOICE-DUMMY.pdf'), reference(form, 'W-8BEN-SIGNED-DUMMY.pdf')];

      const created = await call('POST', '/api/email-queue/items', request);
      assert.equal(created.status, 201, JSON.stringify(created));
      const item = created.item;
      assert.equal(item.status, 'pending-approval');
      assert.equal(item.approval, null);
      assert.equal(item.basis, 'custom');
      assert.deepEqual(item.attachments, expected, 'the item holds the resolved references: name, type, size and the hash the send checks');
      assert.equal(item.text, request.content.text);
      assert.equal(item.html, request.content.html);
      assert.equal(item.threadId, '18c0attachment0001');

      // Readback: the item, the queue and the owner's review show the same two files, and nothing has left.
      const shown = await call('GET', `/api/email-queue/items/${item.id}`);
      assert.deepEqual(shown.item.attachments, expected);
      assert.equal(shown.item.receipt, null);
      assert.equal(shown.item.attempts, 0);
      assert.equal(shown.item.history.length, 1);
      const review = await call('GET', `/api/email-queue/items/${item.id}/review`, {}, ALEXEY);
      assert.equal(review.status, 200, JSON.stringify(review));
      assert.deepEqual(review.content.attachments, expected);
      assert.equal(review.content.threadId, '18c0attachment0001');
      assert.equal(review.content.html, request.content.html);
      const listed = await call('GET', '/api/email-queue?status=review&q=outbox-attachment');
      assert.deepEqual(listed.items.map((entry: any) => entry.attachments), [expected]);

      const sends = gmail.sends;
      const run = await drainEmailQueue(client, { now: dueNow() });
      assert.equal(run.sent, 0, JSON.stringify(run));
      assert.equal(run.claimed, 0);
      assert.deepEqual(run.wouldSend, []);
      assert.equal(gmail.sends, sends, 'nothing was handed to Gmail');
      assert.equal((await call('GET', `/api/email-queue/items/${item.id}`)).item.status, 'pending-approval');
      assert.equal((await call('GET', `/api/email-queue/items/${item.id}/receipt`)).status, 404, 'no receipt: nothing was sent');

      // The same request again is the same item; the same key with other attachments is a conflict.
      const again = await call('POST', '/api/email-queue/items', request);
      assert.equal(again.duplicate, true);
      assert.deepEqual(again.item.attachments, expected);
      const other = await call('POST', '/api/email-queue/items', replyBody('attach-1', [{ fileId: invoice.fileId }]));
      assert.equal(other.status, 409);
      assert.equal(other.error.code, 'duplicate_idempotency_key');
    });

    it('lets only the owner release it, and the sender then carries exactly the reviewed files', async () => {
      const invoice = await dummyDocument('INVOICE-DUMMY-2.pdf', 'invoice 2', 'library');
      const form = await dummyDocument('W-8BEN-DUMMY-2.pdf', 'w-8ben 2', 'task');
      const created = await call('POST', '/api/email-queue/items', replyBody('attach-send', [{ fileId: invoice.fileId }, { fileId: form.fileId }]));
      const id = created.item.id;
      assert.equal(created.item.status, 'pending-approval');

      // The approval rules of every custom email, unchanged by the attachments.
      assert.equal((await call('POST', `/api/email-queue/items/${id}/approve`, { revision: 1, reviewToken: 'none' }, ALEXEY)).error.code, 'review_required');
      for (const actorId of [ORIN, OTHER_ADMIN]) {
        const review = await call('GET', `/api/email-queue/items/${id}/review`, {}, actorId);
        const refused = await call('POST', `/api/email-queue/items/${id}/approve`, { revision: 1, reviewToken: review.reviewToken }, actorId);
        assert.equal(refused.status, 403, JSON.stringify(refused));
        assert.equal(refused.error.code, 'approver_forbidden');
      }
      assert.equal((await approveAsAlexey(id, 1)).item.status, 'scheduled');

      // Through the stubbed broker, thread and Gmail API above: nothing leaves the process.
      const acceptedBefore = gmail.sent.length;
      const run = await drainEmailQueue(client, { now: dueNow() });
      assert.equal(run.sent, 1, JSON.stringify(run));
      const mime = gmail.sent[gmail.sent.length - 1];
      assert.match(mime, /^Content-Type: multipart\/mixed; boundary="dataops-mixed-/m);
      assert.match(mime, /^In-Reply-To: <inbound-1@example\.invalid>\r$/m, 'it answers the message the thread ended with');
      assert.match(mime, /^References: <inbound-1@example\.invalid>\r$/m);
      assert.match(mime, /^Subject: Re: Invoice and W-8BEN\r$/m);
      assert.match(mime, /text\/plain; charset="UTF-8"[\s\S]*text\/html; charset="UTF-8"/, 'both body formats are in the message');
      for (const [name, dummy] of [['INVOICE-DUMMY-2.pdf', invoice], ['W-8BEN-DUMMY-2.pdf', form]] as const) {
        assert.match(mime, new RegExp(`^Content-Disposition: attachment; filename="${name.replaceAll('.', '\\.')}"\r$`, 'm'));
        assert.ok(mime.includes(dummy.content.toString('base64')), `${name} rides along exactly as reviewed`);
      }
      const receipt = await call('GET', `/api/email-queue/items/${id}/receipt`);
      assert.equal(receipt.receipt.provider, 'gmail');
      assert.equal(receipt.receipt.threadId, `thread-${acceptedBefore + 1}`, 'the stub names each accepted message by its number');
      const stored = await call('GET', `/api/email-queue/items/${id}`);
      assert.deepEqual(stored.item.attachments, created.item.attachments, 'the sent item keeps the references it was approved with');
    });

    it('does not let a template approve attachments: a governed email that carries them waits for the owner', async () => {
      const invoice = await dummyDocument('INVOICE-DUMMY-3.pdf', 'invoice 3', 'library');
      const created = await call('POST', '/api/email-queue/items', governedBody('governed-attach', {
        content: { recipients: [{ email: 'governed-attach@example.invalid', name: 'Sam Sponsor' }], attachments: [{ fileId: invoice.fileId }] },
      }));
      assert.equal(created.status, 201, JSON.stringify(created));
      assert.equal(created.item.basis, 'governed');
      assert.equal(created.item.template.id, TEMPLATE_ID);
      assert.equal(created.item.status, 'pending-approval');
      assert.equal(created.item.approval, null);
      assert.deepEqual(created.item.attachments, [reference(invoice, 'INVOICE-DUMMY-3.pdf')]);
    });

    it('sends a CLI-uploaded PDF as a PDF: storage kept only the generic type, the filename says which it is', async () => {
      const invoice = await dummyDocument('INVOICE-DUMMY-6.pdf', 'invoice 6', 'library', 'application/octet-stream');
      const created = await call('POST', '/api/email-queue/items', replyBody('attach-type', [{ fileId: invoice.fileId }]));
      assert.equal(created.status, 201, JSON.stringify(created));
      assert.equal(created.item.attachments[0].contentType, 'application/pdf');
    });

    it('refuses an attachment that is not a stored file, and one that changed after the review', async () => {
      const unknown = await call('POST', '/api/email-queue/items', replyBody('attach-missing', [{ fileId: randomUUID() }]));
      assert.equal(unknown.status, 422, JSON.stringify(unknown));
      assert.equal(unknown.error.code, 'attachment_not_found');
      assert.equal((await call('GET', `/api/email-queue/items/${emailQueueItemId('attach-missing')}`)).status, 404, 'nothing was stored for the refused request');

      // The reviewed bytes must still be there when the email leaves: a changed file blocks the send.
      const invoice = await dummyDocument('INVOICE-DUMMY-4.pdf', 'invoice 4', 'task');
      const created = await call('POST', '/api/email-queue/items', replyBody('attach-changed', [{ fileId: invoice.fileId }]));
      assert.equal((await approveAsAlexey(created.item.id, 1)).item.status, 'scheduled');
      const record = await getFile(client, invoice.fileId);
      fs.writeFileSync(path.join(uploadDir, record!.storagePath), 'replaced after the review');
      const sends = gmail.sends;
      const run = await drainEmailQueue(client, { now: dueNow() });
      assert.equal(run.sent, 0, JSON.stringify(run));
      assert.equal(run.blocked, 1);
      assert.equal(gmail.sends, sends);
      const blocked = await call('GET', `/api/email-queue/items/${created.item.id}`);
      assert.equal(blocked.item.status, 'blocked');
      assert.equal(blocked.item.failure.reason, 'attachment_changed');
      assert.equal(blocked.item.receipt, null);
    });

    it('resolves attachments on edit and on import, each time for a new review', async () => {
      const invoice = await dummyDocument('INVOICE-DUMMY-5.pdf', 'invoice 5', 'library');
      const form = await dummyDocument('W-8BEN-DUMMY-5.pdf', 'w-8ben 5', 'library');
      const created = await call('POST', '/api/email-queue/items', customBody('attach-edit'));
      const id = created.item.id;
      const edited = await call('PUT', `/api/email-queue/items/${id}`, { revision: 1, patch: { attachments: [{ fileId: invoice.fileId }, { fileId: form.fileId }] } });
      assert.equal(edited.status, 200, JSON.stringify(edited));
      assert.equal(edited.item.revision, 2);
      assert.equal(edited.item.status, 'pending-approval');
      assert.deepEqual(edited.item.attachments, [reference(invoice, 'INVOICE-DUMMY-5.pdf'), reference(form, 'W-8BEN-DUMMY-5.pdf')]);
      const review = await call('GET', `/api/email-queue/items/${id}/review`, {}, ALEXEY);
      assert.deepEqual(review.content.attachments, edited.item.attachments);
      const missing = await call('PUT', `/api/email-queue/items/${id}`, { revision: 2, patch: { attachments: [{ fileId: randomUUID() }] } });
      assert.equal(missing.status, 422);
      assert.equal(missing.error.code, 'attachment_not_found');
      const cleared = await call('PUT', `/api/email-queue/items/${id}`, { revision: 2, patch: { attachments: null } });
      assert.equal(cleared.status, 200, JSON.stringify(cleared.error));
      assert.deepEqual(cleared.item.attachments, []);

      const imported = await call('POST', '/api/email-queue/import', { drafts: [{
        idempotencyKey: 'import-attach', subject: 'Invoice', text: 'Attached', recipients: [{ email: 'outbox-attachment@example.invalid' }],
        attachments: [{ fileId: invoice.fileId, name: 'INVOICE.pdf' }],
      }] });
      assert.equal(imported.status, 201, JSON.stringify(imported));
      assert.equal(imported.items[0].status, 'pending-approval');
      assert.deepEqual(imported.items[0].attachments.map((entry: any) => [entry.name, entry.fileId]), [['INVOICE.pdf', invoice.fileId]]);
    });
  });

  async function queueFrom(key: string, from: string, kind = 'outreach') {
    const body = customBody(key);
    return call('POST', '/api/email-queue/items', { ...body, kind, content: { ...body.content, from } });
  }

  async function approveFrom(key: string, from: string, kind = 'outreach') {
    const { status, item } = await queueFrom(key, from, kind);
    assert.equal(status, 201);
    assert.equal((await approveAsAlexey(item.id, item.revision)).status, 200);
    return item.id as string;
  }

  it('creates and shows a registered sender before its Dapier connection exists, and rejects other addresses', async () => {
    gmail = gmailStub();
    const cold = await queueFrom('cold-create', ' Alexey@DataTalksClub.com ');
    assert.equal(cold.status, 201);
    assert.equal(cold.item.from, COLD_FROM);
    assert.equal(cold.item.status, 'pending-approval');
    const shown = await call('GET', `/api/email-queue/items/${cold.item.id}`);
    assert.equal(shown.item.from, COLD_FROM);
    assert.equal(shown.revisions[0].contentHash, cold.item.contentHash);
    for (const sender of ['unknown@example.invalid', 'malformed']) {
      const { status, error } = await queueFrom('unregistered-create', sender);
      assert.equal(status, 400);
      assert.deepEqual(error, { code: 'invalid_request', message: 'from must be a registered email outbox sender' });
    }
    assert.deepEqual(gmail.connections, []);
    assert.equal((await approveAsAlexey(cold.item.id, cold.item.revision)).status, 200);
    const orin = await approveFrom('orin-alongside-cold', ORIN_FROM);

    await drainEmailQueue(client, { now: sendDay() });
    assert.ok(gmail.connections.includes(COLD_CONNECTION));
    assert.ok(gmail.connections.includes('google-calendar-orin'));
    const failed = (await call('GET', `/api/email-queue/items/${cold.item.id}`)).item;
    assert.equal(failed.failure.reason, 'dapier_token_http_404');
    assert.match(failed.failure.message, /"datatalksclub-com" does not exist/);
    assert.equal((await call('GET', `/api/email-queue/items/${orin}`)).item.status, 'sent');
    assert.ok(gmail.sent.some((mime) => mime.includes(`From: Orin <${ORIN_FROM}>\r\n`)));
    assert.ok(gmail.sent.every((mime) => !mime.includes(`From: ${COLD_FROM}`)));
    assert.equal((await call('POST', `/api/email-queue/items/${cold.item.id}/hold`, { revision: cold.item.revision })).status, 200);
  });

  it('drains and reconciles the cold sender only through its verified mailbox', async () => {
    gmail = gmailStub();
    gmail.coldAccount = ORIN_FROM;
    const id = await approveFrom('cold-reconcile', COLD_FROM);
    const path = `/api/email-queue/items/${id}`;
    const now = sendDay();
    await drainEmailQueue(client, { now });
    assert.equal((await call('GET', path)).item.failure.reason, 'wrong_sender_identity');
    assert.equal(gmail.sends, 0);

    gmail.coldAccount = COLD_FROM;
    gmail.mode = 'drop-accepted';
    const attempted = new Date(now.getTime() + 6 * 60_000);
    await drainEmailQueue(client, { now: attempted });
    assert.equal((await call('GET', path)).item.status, 'unknown');
    assert.equal(gmail.sent.length, 1);
    assert.ok(gmail.sent[0].includes(`From: ${COLD_FROM}\r\n`));

    gmail.lookup = 'auto';
    gmail.coldAccount = ORIN_FROM;
    await drainEmailQueue(client, { now: new Date(attempted.getTime() + 6 * 60_000) });
    assert.equal((await call('GET', path)).item.status, 'unknown');
    assert.deepEqual(gmail.lookupConnections, []);
    gmail.coldAccount = COLD_FROM;
    await drainEmailQueue(client, { now: new Date(attempted.getTime() + 12 * 60_000) });
    assert.deepEqual(gmail.lookupConnections, [`Bearer ${COLD_CONNECTION}`]);
    assert.deepEqual(gmail.connections, Array(4).fill(COLD_CONNECTION));
    const { item } = await call('GET', path);
    assert.equal(item.status, 'sent');
    assert.equal(item.receipt.messageId, 'gmail-1');
    assert.equal(gmail.sends, 1);
  });

  it('forecasts and claims two cold slots independently of Orin, including transactional cold mail', async () => {
    gmail = gmailStub();
    gmail.coldAccount = COLD_FROM;
    const coldIds = [
      await approveFrom('cold-cap-1', COLD_FROM),
      await approveFrom('cold-cap-2', COLD_FROM),
      await approveFrom('cold-cap-3', COLD_FROM, 'transactional'),
    ];
    const orin = await approveFrom('orin-cap-independent', ORIN_FROM);
    const now = sendDay();
    const today = berlinDay(now);
    const tomorrow = addDays(today, 1);
    const forecast = await emailQueueView(client, now);
    const due = forecast.items.filter((item) => coldIds.includes(item.id));
    assert.deepEqual(due.map((item) => item.sendDate).sort(), [today, today, tomorrow]);
    assert.equal(forecast.items.find((item) => item.id === orin)?.sendDate, today);
    assert.equal(forecast.pacing.bySender[COLD_FROM].dailyLimit, 2);
    assert.equal(forecast.pacing.bySender[ORIN_FROM].dailyLimit, 10);

    await Promise.all([drainEmailQueue(client, { now }), drainEmailQueue(client, { now })]);
    const after = await emailQueueView(client, now);
    assert.equal(after.pacing.bySender[COLD_FROM].days[0].used, 2);
    assert.equal(after.pacing.bySender[ORIN_FROM].days[0].used, 1);
    assert.equal(after.items.filter((item) => coldIds.includes(item.id) && item.status === 'sent').length, 2);
    assert.equal(after.items.find((item) => item.id === orin)?.status, 'sent');
    assert.equal(gmail.sent.filter((mime) => mime.includes(`From: ${COLD_FROM}`)).length, 2);
    const rolled = after.items.find((item) => coldIds.includes(item.id) && item.status === 'scheduled');
    assert.equal(rolled?.sendDate, tomorrow);
    assert.equal(rolled?.dailyRemaining, 2);
  });

  it('updates independent caps through versioned settings and preserves them in Orin-only updates', async () => {
    const settings = await call('GET', '/api/email-queue/settings');
    assert.equal(settings.senderDailyLimits[COLD_FROM], 2);
    const update = { dailyLimit: 10, version: settings.version };
    const invalid = await call('PUT', '/api/email-queue/settings', { ...update, senderDailyLimits: { [ORIN_FROM]: 2 } });
    assert.equal(invalid.error.code, 'invalid_request');
    const saved = await call('PUT', '/api/email-queue/settings', { ...update, senderDailyLimits: { [COLD_FROM]: 1 } });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.senderDailyLimits, { [COLD_FROM]: 1 });
    const unchanged = await call('PUT', '/api/email-queue/settings', { dailyLimit: 9, version: saved.version });
    assert.equal(unchanged.status, 200);
    const forecast = await call('GET', '/api/email-queue/forecast');
    assert.equal(forecast.bySender[ORIN_FROM].dailyLimit, 9);
    assert.equal(forecast.bySender[COLD_FROM].dailyLimit, 1);
  });
});

describe('outbox MIME envelope', () => {
  it('emits Reply-To and never an empty html part for derived html', async () => {
    const { buildRawMimeEmail } = await import('../src/sponsorDocs/emailDelivery');
    const raw = Buffer.from(buildRawMimeEmail({
      from: 'orin@example.com', to: 'a@example.com', subject: 'S', body: 'Hello', replyTo: 'reply@example.com',
    }), 'base64url').toString('utf8');
    assert.match(raw, /^Reply-To: reply@example\.com$/m);
    assert.doesNotMatch(raw, /text\/html[^]*?base64\r\n\r\n--/);
  });
});
