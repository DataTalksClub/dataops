/**
 * The sponsor test copy (docs/newsletter-email.md "Sponsor test copy"): the
 * owner sends the approved, frozen newsletter to the slot's booked sponsor
 * from Orin's mailbox with a copy for Alexey. It never reaches Relay and never
 * changes the draft's approval, test receipt, last test, delivery or version.
 * Every sponsor, address and thread here is synthetic; Gmail, Dapier and
 * Relay are fakes.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getNewsletterIssue, updateNewsletterIssue } from '../src/db/newsletterIssues';
import { createContactAtomic, createOrganizationAtomic } from '../src/db/sponsorCrm';
import { createSponsorDoc } from '../src/db/sponsorDocs';
import { createTemplate } from '../src/db/templates';
import { createUser } from '../src/db/users';
import { setRelayDepsForTests } from '../src/newsletter/relayTransport';
import { setSponsorProofMessageReaderForTests } from '../src/newsletter/sponsorProof';
import { GmailMessageRouteError } from '../src/sponsorDocs/gmailMessageRoute';
import { setSponsorDocEmailDepsForTests } from '../src/sponsorDocs/emailDelivery';
import { humanBearer } from './helpers/human-bearer';
import { FakeRelay, SECRETS } from './helpers/fake-relay';
import { decodeMimeBody } from './helpers/raw-mime';

const DOC_BASE = 'https://ops.dtcdev.click/sponsor-docs/';
const SPONSOR_MAILBOX = 'contact@sponsor.example';
const ROUTE = { to: SPONSOR_MAILBOX, cc: ['valeriia@datatalks.club'], sender: 'orin@datatalks.club', threadRef: 'thread-sponsor' };
const CONTENT = {
  title: 'Build pipelines with Synthetic Cloud',
  intro: 'Synthetic Cloud runs your data pipelines.',
  bullets: '- Managed orchestration\n- Streaming\n- Lineage',
  closing: 'Try it free for a month.',
  ctaText: 'Start free',
  ctaUrl: 'https://sponsor.example/start?utm_source=datatalksclub-newsletter',
  graphicsUrl: 'https://sponsor.example/banner.png',
  subjectLine: 'Synthetic Cloud for data teams',
  previewText: 'Pipelines without the ops',
};

const COORDINATOR = 'coordinator@sponsor.example';
type Inbound = { threadId: string; from: string; to: string[]; cc?: string[] };

type GmailMode = 'ok' | 'unreachable' | 'http500' | 'http400';

describe('Newsletter sponsor test copy: approved email to the booked sponsor, Cc Alexey, from Orin', () => {
  let client: DynamoDBDocumentClient;
  let handler: typeof import('../src/handler').handler;
  const users: Record<string, { id: string; token: string }> = {};
  let relay: FakeRelay;
  let restoreRelay: () => void;
  let gmailSends: Array<{ raw: string; threadId?: string }> = [];
  let gmailMode: GmailMode = 'ok';
  let seq = 0;
  const inbound = new Map<string, Inbound>();

  before(async () => {
    client = await getClient(await startLocal());
    await createTables(client);
    process.env.IS_LOCAL = 'true';
    handler = (await import('../src/handler')).handler;
    for (const [name, email] of [['owner', 'alexey@datatalks.club'], ['agent', 'other@datatalks.club']] as const) {
      const user = await createUser(client, { email, name, passwordHash: 'x', role: 'admin' });
      users[name] = { id: user.id, token: await humanBearer(client, user.id) };
    }
    const slotTask = (refId: string, group: string) => ({ refId, description: refId, offsetDays: 1, optionalGroup: group });
    await createTemplate(client, {
      name: 'Newsletter', type: 'newsletter', cardTitle: '{date} · #{issue} · {sponsors}',
      taskDefinitions: [
        { refId: 'write-issue', description: 'Write the issue', offsetDays: -3 },
        slotTask('email-sponsor', 'primary-slot'), slotTask('send-performance-to-sponsor', 'primary-slot'),
        slotTask('secondary-email-sponsor', 'secondary-slot'),
      ],
    });
    setSponsorProofMessageReaderForTests(async (messageId) => {
      const found = inbound.get(messageId);
      if (!found) throw new GmailMessageRouteError(`Gmail message ${messageId} could not be read from orin@datatalks.club (HTTP 404).`);
      return { threadId: found.threadId, from: found.from, to: found.to, cc: found.cc || [] };
    });
    setSponsorDocEmailDepsForTests({
      brokerUrl: 'https://dapier.example.test',
      credential: 'dp_test',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
        if (url === 'https://dapier.example.test/api/agent/token') return json({ access_token: 'ya29.test', provider_account_id: 'orin@datatalks.club' });
        if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/threads/')) {
          return json({ messages: [{ payload: { headers: [
            { name: 'Subject', value: 'Sponsorship document' },
            { name: 'Message-ID', value: '<first@mail.example>' },
            { name: 'Cc', value: 'valeriia@datatalks.club' },
          ] } }] });
        }
        if (url === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') {
          if (gmailMode === 'unreachable') throw new TypeError('fetch failed');
          gmailSends.push(JSON.parse(String(init?.body)));
          if (gmailMode === 'http500') return json({ error: { message: 'backend error' } }, 500);
          if (gmailMode === 'http400') return json({ error: { message: 'invalid to header' } }, 400);
          return json({ id: `msg-sponsor-${gmailSends.length}`, threadId: `thread-new-${gmailSends.length}` });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch,
    });
  });

  after(async () => {
    setSponsorProofMessageReaderForTests();
    setSponsorDocEmailDepsForTests({});
    restoreRelay?.();
    await stopLocal();
    delete process.env.IS_LOCAL;
  });

  beforeEach(() => {
    restoreRelay?.();
    relay = new FakeRelay();
    gmailSends = [];
    gmailMode = 'ok';
    restoreRelay = setRelayDepsForTests({
      fetchImpl: relay.fetch as typeof fetch,
      readSecret: async (name) => SECRETS[name],
      now: () => Date.now(),
    });
  });

  async function req(method: string, path: string, body?: unknown, options: { as?: string; query?: Record<string, string> } = {}) {
    const user = users[options.as || 'owner'];
    const res = await handler({
      httpMethod: method,
      path,
      headers: { authorization: `Bearer ${user.token}`, 'x-user-id': user.id, host: 'ops.dtcdev.click', 'x-forwarded-proto': 'https' },
      queryStringParameters: options.query || null,
      body: body === undefined ? null : JSON.stringify(body),
    }, {});
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  }

  /** A weekly issue with a Card, its primary slot booked for a sponsor with a linked doc, an approved draft. */
  async function approvedIssue(slot: Record<string, unknown> = { route: ROUTE }) {
    seq += 1;
    const created = await req('POST', '/api/newsletter-issues', {
      kind: 'weekly', publicationDate: new Date(Date.now() + (10 + seq) * 86_400_000).toISOString().slice(0, 10), issueNumber: 700 + seq,
      slots: { primary: { sponsor: 'Synthetic Cloud' }, secondary: {} },
    });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const { doc } = await createSponsorDoc(client, {
      cardId: created.body.cardId, template: 'newsletter-main', title: 'Synthetic Cloud', sponsorName: 'Synthetic Cloud', createdBy: 'test', content: CONTENT,
    });
    const issue = (await getNewsletterIssue(client, created.body.id))!;
    await updateNewsletterIssue(client, issue, {
      slots: { ...issue.slots, primary: { ...issue.slots.primary, sponsor: 'Synthetic Cloud', documentUrl: `${DOC_BASE}${doc.id}`, ...slot } },
    });
    const base = `/api/newsletter-issues/${issue.id}/draft`;
    let draft = (await req('POST', base)).body.draft;
    draft = (await req('PUT', base, { version: draft.version, subject: 'Pipelines | DataTalks.Club Weekly', previewText: 'This week in data' })).body.draft;
    const intro = draft.blocks.find((b: any) => b.type === 'intro');
    draft = (await req('PUT', `${base}/blocks/${intro.id}`, { version: intro.version, data: { ...intro.data, summary: 'This week: pipelines.' } })).body.draft;
    const approved = await req('POST', `${base}/approve`, { version: draft.version, payloadHash: draft.payloadHash, allowMissingEvents: true });
    assert.strictEqual(approved.status, 200, JSON.stringify(approved.body));
    return { id: issue.id, base, approved: approved.body.draft };
  }

  const send = (issue: { base: string; approved: any }, requestId: string, overrides: Record<string, unknown> = {}, as = 'owner') => req('POST', `${issue.base}/sponsor-test`, {
    slot: 'primary', sponsor: 'Synthetic Cloud', recipient: SPONSOR_MAILBOX, version: issue.approved.approval.draftVersion, payloadHash: issue.approved.approval.payloadHash, requestId, ...overrides,
  }, { as });

  /** What a sponsor test must never change. */
  const untouched = (draft: any) => ({ version: draft.version, approval: draft.approval, testReceipt: draft.testReceipt, lastTest: draft.lastTest, delivery: draft.delivery, locked: draft.locked });

  it('sends the exact approved email to the booked sponsor only, Cc Alexey, as a new email, once per request id', async () => {
    const issue = await approvedIssue();
    const before = (await req('GET', issue.base)).body.draft;

    const preview = await req('GET', `${issue.base}/sponsor-test`, undefined, { query: { slot: 'primary' } });
    assert.strictEqual(preview.status, 200, JSON.stringify(preview.body));
    assert.deepStrictEqual(
      { ...preview.body.sponsorTest },
      { slot: 'primary', sponsor: 'Synthetic Cloud', ready: true, recipient: SPONSOR_MAILBOX, cc: ['alexey@datatalks.club'], sender: 'orin@datatalks.club', approvedVersion: issue.approved.approval.draftVersion, payloadHash: issue.approved.approval.payloadHash },
    );
    assert.deepStrictEqual(preview.body.sponsorTests, []);
    assert.strictEqual(gmailSends.length, 0, 'the read-only view sends nothing');

    const sent = await send(issue, 'sponsor-test-0001', { emails: ['someone@else.example'], cc: ['x@else.example'] });
    assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
    assert.strictEqual(sent.body.sponsorTest.state, 'sent');
    assert.strictEqual(sent.body.sponsorTest.gmailMessageId, 'msg-sponsor-1');
    assert.strictEqual(gmailSends.length, 1);
    assert.strictEqual(gmailSends[0].threadId, undefined, 'a new email: a [TEST] subject cannot join the booking thread');
    const raw = Buffer.from(gmailSends[0].raw, 'base64url').toString('utf8');
    assert.match(raw, /^From: Orin <orin@datatalks\.club>$/m);
    assert.match(raw, /^To: contact@sponsor\.example\r?$/m, 'only the recorded route address, whatever the request named');
    assert.match(raw, /^Cc: alexey@datatalks\.club\r?$/m, 'only Alexey is copied: not the thread Cc, not the request');
    assert.doesNotMatch(raw, /^Bcc:/m);
    assert.doesNotMatch(raw, /else\.example|valeriia/);
    assert.match(raw, /^Subject: \[TEST\] Pipelines \| DataTalks\.Club Weekly\r?$/m);
    assert.doesNotMatch(raw, /^(In-Reply-To|References):/m);

    // The body is the frozen approved payload, only the per-recipient account links disabled.
    const render = (await req('GET', `${issue.base}/render`)).body.render;
    assert.strictEqual(render.payloadHash, issue.approved.approval.payloadHash);
    const html = decodeMimeBody(raw, 'text/html');
    const text = decodeMimeBody(raw, 'text/plain');
    assert.ok(render.html.includes('list-manage.com/unsubscribe'), 'the approved HTML has the account links');
    assert.strictEqual(html, render.html.replace(/href="https:\/\/[^"]*list-manage\.com\/(?:profile|unsubscribe)\?[^"]*\[UNIQID\][^"]*"/g, 'href="#"'));
    assert.ok(html.includes('Build pipelines with Synthetic Cloud'));
    assert.ok(!text.includes('[UNIQID]') && text.includes('You can update your preferences or unsubscribe'));
    assert.strictEqual(text.replace('You can update your preferences or unsubscribe', ''), render.text.replace(/You can update your preferences \(.*?\) or\s*unsubscribe \(.*?\)/s, ''));

    const replay = await send(issue, 'sponsor-test-0001');
    assert.strictEqual(replay.status, 200);
    assert.strictEqual(replay.body.replayed, true);
    assert.strictEqual(replay.body.sponsorTest.gmailMessageId, 'msg-sponsor-1');
    assert.strictEqual(gmailSends.length, 1, 'a replayed request id never sends again');

    assert.deepStrictEqual(relay.calls, [], 'a sponsor test never calls Relay');
    const afterDraft = (await req('GET', issue.base)).body.draft;
    assert.deepStrictEqual(untouched(afterDraft), untouched(before), 'approval, receipt, last test, delivery and version are untouched');

    const listed = await req('GET', `${issue.base}/sponsor-test`, undefined, { query: { slot: 'primary' } });
    assert.deepStrictEqual(listed.body.sponsorTests.map((r: any) => [r.requestId, r.state, r.recipient, r.cc, r.payloadHash]), [
      ['sponsor-test-0001', 'sent', SPONSOR_MAILBOX, ['alexey@datatalks.club'], issue.approved.approval.payloadHash],
    ]);
    assert.match(listed.body.sponsorTests[0].sentHtmlSha256, /^[0-9a-f]{64}$/);
    const revisions = (await req('GET', `${issue.base}/revisions`)).body.revisions;
    assert.ok(revisions.some((r: any) => r.origin === 'sponsor-test' && /to contact@sponsor\.example, cc alexey@datatalks\.club: sent \(Gmail message msg-sponsor-1\)/.test(r.detail)));
  });

  it('refuses a stale version or hash, a changed recipient and a non-owner before anything is sent', async () => {
    const issue = await approvedIssue();
    const staleHash = await send(issue, 'sponsor-gate-001', { payloadHash: 'b'.repeat(64) });
    assert.strictEqual(staleHash.status, 409);
    assert.strictEqual(staleHash.body.code, 'draft_changed');
    const staleVersion = await send(issue, 'sponsor-gate-002', { version: issue.approved.approval.draftVersion - 1 });
    assert.strictEqual(staleVersion.body.code, 'draft_changed');
    const otherRecipient = await send(issue, 'sponsor-gate-003', { recipient: 'someone@else.example' });
    assert.strictEqual(otherRecipient.status, 409);
    assert.strictEqual(otherRecipient.body.code, 'sponsor_recipient_changed');
    assert.strictEqual(otherRecipient.body.recipient, SPONSOR_MAILBOX);
    assert.strictEqual((await send(issue, 'sponsor-gate-004', {}, 'agent')).status, 403);
    assert.strictEqual((await send(issue, 'short')).body.code, 'request_id_missing');
    assert.strictEqual((await send(issue, 'sponsor-gate-005', { slot: 'tertiary' })).body.code, 'slot_invalid');

    // An edit after approval: the old approval is gone, so nothing is sent.
    const draft = (await req('GET', issue.base)).body.draft;
    const edited = await req('PUT', issue.base, { version: draft.version, subject: 'Changed | DataTalks.Club Weekly' });
    assert.strictEqual(edited.status, 200);
    const afterEdit = await send(issue, 'sponsor-gate-006');
    assert.strictEqual(afterEdit.status, 409);
    assert.strictEqual(afterEdit.body.code, 'approval_required');
    assert.strictEqual((await req('GET', `${issue.base}/sponsor-test`, undefined, { query: { slot: 'primary' } })).body.sponsorTest.ready, false);
    assert.strictEqual(gmailSends.length, 0);
    assert.deepStrictEqual(relay.calls, []);
  });

  it('never sends to the previous booking: another sponsor or company on the slot drops its route, and the request must name the booked sponsor', async () => {
    const issue = await approvedIssue();
    const wrongSponsor = await send(issue, 'sponsor-who-0001', { sponsor: 'Someone Else' });
    assert.strictEqual(wrongSponsor.status, 409);
    assert.strictEqual(wrongSponsor.body.code, 'sponsor_changed');
    assert.strictEqual(wrongSponsor.body.sponsor, 'Synthetic Cloud');
    assert.strictEqual((await send(issue, 'sponsor-who-0002', { sponsor: undefined })).body.code, 'sponsor_changed');

    const id = issue.id;
    const sameBooking = (await req('GET', `/api/newsletter-issues/${id}`)).body;
    const kept = await req('PUT', `/api/newsletter-issues/${id}`, { version: sameBooking.version, slots: { primary: { ...sameBooking.slots.primary, documentUrl: sameBooking.slots.primary.documentUrl } } });
    assert.strictEqual(kept.status, 200, JSON.stringify(kept.body));
    assert.deepStrictEqual((await getNewsletterIssue(client, id))!.slots.primary.route, ROUTE, 'the same booking keeps its route');

    // The editor re-books the slot for another sponsor and sends the old slot back, route and all.
    const renamed = await req('PUT', `/api/newsletter-issues/${id}`, { version: kept.body.version, slots: { primary: { ...kept.body.slots.primary, sponsor: 'Replacement Co', route: ROUTE } } });
    assert.strictEqual(renamed.status, 200, JSON.stringify(renamed.body));
    assert.strictEqual((await getNewsletterIssue(client, id))!.slots.primary.route, undefined, 'another sponsor drops the previous route');
    const view = (await req('GET', `${issue.base}/sponsor-test`, undefined, { query: { slot: 'primary' } })).body.sponsorTest;
    assert.deepStrictEqual([view.sponsor, view.ready, view.recipient], ['Replacement Co', false, null]);
    assert.match(view.reason, /No sponsor address is recorded yet/);
    assert.strictEqual((await send(issue, 'sponsor-who-0003', { sponsor: 'Replacement Co' })).body.code, 'sponsor_test_not_ready');
    assert.strictEqual((await send(issue, 'sponsor-who-0004')).body.code, 'sponsor_test_not_ready');

    // Same name, another company: also another booking.
    const other = await approvedIssue();
    await updateNewsletterIssue(client, (await getNewsletterIssue(client, other.id))!, {
      slots: { ...(await getNewsletterIssue(client, other.id))!.slots, primary: { ...(await getNewsletterIssue(client, other.id))!.slots.primary, organizationId: 'org-a' } },
    });
    const before = (await req('GET', `/api/newsletter-issues/${other.id}`)).body;
    const moved = await req('PUT', `/api/newsletter-issues/${other.id}`, { version: before.version, slots: { primary: { ...before.slots.primary, organizationId: 'org-b' } } });
    assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));
    assert.strictEqual((await getNewsletterIssue(client, other.id))!.slots.primary.route, undefined, 'another company drops the previous route');
    assert.strictEqual(gmailSends.length, 0, 'nothing went to the previous sponsor');
  });

  it('refuses a slot without a route, a route not sent from Orin, and a slot booked for DataTalks.Club', async () => {
    const noRoute = await approvedIssue({});
    const view = await req('GET', `${noRoute.base}/sponsor-test`, undefined, { query: { slot: 'primary' } });
    assert.strictEqual(view.body.sponsorTest.ready, false);
    assert.match(view.body.sponsorTest.reason, /No sponsor address is recorded yet\. Send the sponsor email \(email-sponsor\) first/);
    assert.strictEqual((await send(noRoute, 'sponsor-noroute-1')).body.code, 'sponsor_test_not_ready');

    const otherSender = await approvedIssue({ route: { ...ROUTE, sender: 'someone@datatalks.club' } });
    assert.strictEqual((await send(otherSender, 'sponsor-sender-01')).body.code, 'sponsor_test_not_ready');

    const toOwner = await approvedIssue({ route: { ...ROUTE, to: 'alexey@datatalks.club' } });
    assert.strictEqual((await send(toOwner, 'sponsor-owner-001', { recipient: 'alexey@datatalks.club' })).body.code, 'sponsor_test_not_ready');

    const unbooked = await req('GET', `${noRoute.base}/sponsor-test`, undefined, { query: { slot: 'secondary' } });
    assert.strictEqual(unbooked.body.sponsorTest.ready, false);
    assert.match(unbooked.body.sponsorTest.reason, /no booked sponsor/);
    assert.strictEqual(gmailSends.length, 0);
  });

  it('records failed and unknown outcomes once, never retries them, and leaves the draft untouched', async () => {
    const issue = await approvedIssue();
    const before = untouched((await req('GET', issue.base)).body.draft);

    gmailMode = 'http400';
    const failed = await send(issue, 'sponsor-fail-0001');
    assert.strictEqual(failed.status, 502, JSON.stringify(failed.body));
    assert.strictEqual(failed.body.sponsorTest.state, 'failed');
    assert.strictEqual(failed.body.sponsorTest.reason, 'gmail_http_400');
    assert.strictEqual(failed.body.code, 'sponsor_test_failed');
    assert.match(failed.body.error, /HTTP 400/);

    gmailMode = 'unreachable';
    const unknown = await send(issue, 'sponsor-unknown-01');
    assert.strictEqual(unknown.status, 504, JSON.stringify(unknown.body));
    assert.strictEqual(unknown.body.sponsorTest.state, 'unknown');
    assert.match(unknown.body.sponsorTest.error, /check Orin's Sent folder/);
    assert.strictEqual(unknown.body.code, 'sponsor_test_unknown');
    assert.match(unknown.body.error, /check Orin's Sent folder/);

    gmailMode = 'http500';
    const unknown500 = await send(issue, 'sponsor-unknown-02');
    assert.strictEqual(unknown500.body.sponsorTest.state, 'unknown');

    gmailMode = 'ok';
    const sendsBefore = gmailSends.length;
    for (const id of ['sponsor-fail-0001', 'sponsor-unknown-01', 'sponsor-unknown-02']) {
      const replay = await send(issue, id);
      assert.strictEqual(replay.status, 200);
      assert.strictEqual(replay.body.replayed, true);
      assert.notStrictEqual(replay.body.sponsorTest.state, 'sent', 'a replay reports the recorded outcome');
    }
    assert.strictEqual(gmailSends.length, sendsBefore, 'a replay of a failed or unknown request never sends');
    assert.deepStrictEqual(untouched((await req('GET', issue.base)).body.draft), before);
    assert.deepStrictEqual(relay.calls, []);
  });

  it('works on a scheduled email without touching the Relay campaign, its schedule or the receipt; one test per slot at a time', async () => {
    const issue = await approvedIssue();
    const approval = issue.approved.approval;
    const test = await req('POST', `${issue.base}/test-send`, { requestId: 'internal-test-01', allowMissingEvents: true });
    assert.strictEqual(test.status, 200, JSON.stringify(test.body));
    const receipt = await req('POST', `${issue.base}/test-receipt`, { version: approval.draftVersion, payloadHash: approval.payloadHash, testRequestId: 'internal-test-01' });
    assert.strictEqual(receipt.status, 200, JSON.stringify(receipt.body));
    const at = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const scheduled = await req('POST', `${issue.base}/schedule`, { scheduledAt: at, payloadHash: approval.payloadHash, version: receipt.body.draft.version, requestId: 'sched-sponsor-01', allowMissingEvents: true });
    assert.strictEqual(scheduled.status, 200, JSON.stringify(scheduled.body));
    const key = scheduled.body.delivery.campaignKey;
    const campaignBefore = JSON.stringify(relay.campaigns.get(key));
    const before = untouched((await req('GET', issue.base)).body.draft);
    assert.strictEqual(before.locked, true);
    relay.calls = [];

    // Two concurrent sponsor tests of the same slot: one sends, the other is refused.
    const [a, b] = await Promise.all([send(issue, 'sponsor-race-0001'), send(issue, 'sponsor-race-0002')]);
    const statuses = [a, b].map((r) => r.status).sort();
    assert.deepStrictEqual(statuses, [200, 409], JSON.stringify([a.body, b.body]));
    assert.strictEqual([a, b].find((r) => r.status === 409)!.body.code, 'sponsor_test_running');
    assert.strictEqual(gmailSends.length, 1);
    // The lock is released afterwards.
    assert.strictEqual((await send(issue, 'sponsor-after-0001')).status, 200);

    assert.deepStrictEqual(relay.calls, [], 'no Relay call at all');
    assert.strictEqual(JSON.stringify(relay.campaigns.get(key)), campaignBefore, 'the Relay campaign and its schedule are unchanged');
    assert.deepStrictEqual(untouched((await req('GET', issue.base)).body.draft), before);
    // The sponsor test never counts as the owner's internal test.
    const asReceipt = await req('POST', `${issue.base}/test-receipt`, { version: approval.draftVersion, payloadHash: approval.payloadHash, testRequestId: 'sponsor-after-0001' });
    assert.strictEqual(asReceipt.body.code, 'test_send_required');
  });

  /** A booked organization with a live Contact for the coordinator and one for the booking address. */
  async function bookedOrganization(issueId: string, route: unknown = ROUTE) {
    const { item: organization } = await createOrganizationAtomic(client, { displayName: `Proof Org ${issueId}` }, 'test');
    await createContactAtomic(client, { organizationId: organization.id, name: 'Coordinator', emails: [COORDINATOR] }, 'test');
    await createContactAtomic(client, { organizationId: organization.id, name: 'Booker', emails: [SPONSOR_MAILBOX] }, 'test');
    const issue = (await getNewsletterIssue(client, issueId))!;
    const { route: _drop, ...primary } = issue.slots.primary as Record<string, unknown>;
    await updateNewsletterIssue(client, issue, { slots: { ...issue.slots, primary: { ...primary, organizationId: organization.id, ...(route ? { route } : {}) } } });
    inbound.set('reqmsg0001', { threadId: 'thread-sponsor', from: COORDINATOR, to: ['orin@datatalks.club'] });
    return organization.id;
  }

  const recipientUrl = (issue: { base: string }) => `${issue.base}/sponsor-test/recipient`;

  it('records the sponsor coordinator from their own request, keeps the route, and the test goes only to them', async () => {
    const issue = await approvedIssue();
    await bookedOrganization(issue.id);
    const before = (await req('GET', issue.base)).body.draft;
    const routeBefore = JSON.stringify((await getNewsletterIssue(client, issue.id))!.slots.primary!.route);

    const dry = await req('POST', recipientUrl(issue), { slot: 'primary', messageId: 'reqmsg0001', dryRun: true });
    assert.strictEqual(dry.status, 200, JSON.stringify(dry.body));
    assert.strictEqual(dry.body.dryRun, true);
    assert.strictEqual(dry.body.sponsorProofRecipient.recipient, COORDINATOR);
    assert.strictEqual(dry.body.sponsorTest.recipient, SPONSOR_MAILBOX, 'a dry run records nothing');

    const recorded = await req('POST', recipientUrl(issue), { slot: 'primary', messageId: 'reqmsg0001' });
    assert.strictEqual(recorded.status, 200, JSON.stringify(recorded.body));
    assert.strictEqual(recorded.body.sponsorTest.recipient, COORDINATOR);
    assert.deepStrictEqual(recorded.body.sponsorTest.cc, ['alexey@datatalks.club']);
    const again = await req('POST', recipientUrl(issue), { slot: 'primary', messageId: 'reqmsg0001' });
    assert.strictEqual(again.body.replayed, true);

    assert.strictEqual(JSON.stringify((await getNewsletterIssue(client, issue.id))!.slots.primary!.route), routeBefore, 'the booking route is retained');
    assert.deepStrictEqual(untouched((await req('GET', issue.base)).body.draft), untouched(before));
    assert.strictEqual(gmailSends.length, 0, 'recording sends nothing');
    assert.deepStrictEqual(relay.calls, []);

    // The old address is no longer confirmable; the coordinator is.
    assert.strictEqual((await send(issue, 'proof-old-0001')).body.code, 'sponsor_recipient_changed');
    const sent = await send(issue, 'proof-new-0001', { recipient: COORDINATOR });
    assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
    const raw = Buffer.from(gmailSends[0].raw, 'base64url').toString('utf8');
    assert.match(raw, /^To: coordinator@sponsor\.example\r?$/m);
    assert.doesNotMatch(raw, /contact@sponsor\.example/);
  });

  it('serves a booking with no recorded route', async () => {
    const issue = await approvedIssue({});
    await bookedOrganization(issue.id, null);
    inbound.set('reqmsg0001', { threadId: 'thread-anything', from: COORDINATOR, to: ['orin@datatalks.club'] });
    assert.strictEqual((await req('GET', `${issue.base}/sponsor-test`, undefined, { query: { slot: 'primary' } })).body.sponsorTest.ready, false);
    assert.strictEqual((await req('POST', recipientUrl(issue), { slot: 'primary', messageId: 'reqmsg0001' })).status, 200);
    const sent = await send(issue, 'proof-noroute-1', { recipient: COORDINATOR });
    assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
  });

  it('refuses non-owners, unknown contacts, other threads, outbound mail, the route address and a rebooked slot', async () => {
    const issue = await approvedIssue();
    const orgId = await bookedOrganization(issue.id);
    const record = (messageId = 'reqmsg0001', as = 'owner', slot = 'primary') => req('POST', recipientUrl(issue), { slot, messageId }, { as });
    assert.strictEqual((await record('reqmsg0001', 'agent')).status, 403);
    inbound.set('reqother001', { threadId: 'thread-sponsor', from: 'stranger@else.example', to: ['orin@datatalks.club'] });
    assert.strictEqual((await record('reqother001')).body.code, 'sponsor_proof_contact_unknown');
    inbound.set('reqthread001', { threadId: 'thread-other', from: COORDINATOR, to: ['orin@datatalks.club'] });
    assert.strictEqual((await record('reqthread001')).body.code, 'sponsor_proof_wrong_thread');
    inbound.set('reqout00001', { threadId: 'thread-sponsor', from: 'orin@datatalks.club', to: [COORDINATOR] });
    assert.strictEqual((await record('reqout00001')).body.code, 'sponsor_proof_sender_invalid');
    inbound.set('reqnotto001', { threadId: 'thread-sponsor', from: COORDINATOR, to: ['someone@else.example'] });
    assert.strictEqual((await record('reqnotto001')).body.code, 'sponsor_proof_not_inbound');
    inbound.set('reqroute001', { threadId: 'thread-sponsor', from: SPONSOR_MAILBOX, to: ['orin@datatalks.club'] });
    assert.strictEqual((await record('reqroute001')).body.code, 'sponsor_proof_is_route');
    assert.strictEqual((await record('missing0001')).body.code, 'sponsor_proof_message_unreadable');
    assert.strictEqual((await record('reqmsg0001', 'owner', 'secondary')).body.code, 'sponsor_proof_not_ready');

    // A typed address is ignored: the recipient is always the request's sender.
    const typed = await req('POST', recipientUrl(issue), { slot: 'primary', messageId: 'reqmsg0001', recipient: 'x@else.example' });
    assert.strictEqual(typed.body.sponsorProofRecipient.recipient, COORDINATOR);

    // The slot is then rebooked for another sponsor: the proof no longer applies.
    const current = (await getNewsletterIssue(client, issue.id))!;
    await updateNewsletterIssue(client, current, { slots: { ...current.slots, primary: { ...current.slots.primary!, sponsor: 'Other Sponsor', organizationId: orgId } } });
    const view = (await req('GET', `${issue.base}/sponsor-test`, undefined, { query: { slot: 'primary' } })).body.sponsorTest;
    assert.notStrictEqual(view.recipient, COORDINATOR);
    assert.strictEqual(gmailSends.length, 0);
  });
});
