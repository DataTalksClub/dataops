import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createUserWithId } from '../src/db/users';
import { setDefaultAssignee } from '../src/db/workspaceSettings';
import { getClient } from '../src/db/client';
import { handler } from '../src/handler';
import { addWorkingDays } from '../src/sponsorCrm/outreachFollowUp';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';

const TEST_ACTOR = '00000000-0000-0000-0000-000000000007';

function invoke(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const url = new URL(path, 'http://sponsor-outreach.test');
  return handler({
    httpMethod: method,
    path: url.pathname,
    headers: { 'x-user-id': TEST_ACTOR, ...headers },
    queryStringParameters: Object.fromEntries(url.searchParams),
    body: body === undefined ? null : JSON.stringify(body),
  }, {});
}

const data = (response: any) => JSON.parse(response.body);

describe('sponsor outreach automatic CRM follow-up', () => {
  before(async () => {
    const port = await startLocal();
    const client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, TEST_ACTOR, { name: 'Orin Test', email: 'orin@example.test', role: 'admin' });
    await setDefaultAssignee(client, { defaultAssigneeId: TEST_ACTOR, expectedVersion: 0 });
  });

  after(stopLocal);

  it('computes working days (Mon–Fri) accurately across weekends', () => {
    // Tue 2026-11-24 + 5 working days = Tue 2026-12-01
    assert.equal(addWorkingDays('2026-11-24', 5), '2026-12-01');
    // Fri 2026-12-04 + 5 working days = Fri 2026-12-11
    assert.equal(addWorkingDays('2026-12-04', 5), '2026-12-11');
    // Sat 2026-12-05 + 5 working days = Fri 2026-12-11
    assert.equal(addWorkingDays('2026-12-05', 5), '2026-12-11');
    // Fri 2026-12-04 + 1 working day = Mon 2026-12-07
    assert.equal(addWorkingDays('2026-12-04', 1), '2026-12-07');
  });

  it('creates an owned company-subject follow-up due in 5 working days for verified sent sponsorship outreach without opening a deal', async () => {
    const org = data(await invoke('POST', '/api/sponsor-crm/organizations', {
      displayName: 'Fixture Outreach Co',
      domain: 'fixture-outreach.example.invalid',
      sourceKey: 'outreach-org-1',
    }));
    await invoke('POST', '/api/sponsor-crm/contacts', {
      organizationId: org.id,
      name: 'Gabriel Fixture',
      emails: ['gabriel@fixture-outreach.example.invalid'],
      sourceKey: 'outreach-contact-1',
    });

    const res = await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'gabriel@fixture-outreach.example.invalid',
      direction: 'outbound',
      threadId: '1a20eb014531ca9d',
      messageId: '1a20f13d0bcfb220',
      mailbox: 'alexey@datatalks.club',
      subject: 'DE Zoomcamp 2027 sponsorship',
      snippet: 'Sent media kit and EUR 20,000 sponsorship proposal for DE Zoomcamp 2027.',
      classification: 'sponsorship-outreach',
      sentAt: '2026-11-24T17:04:00Z',
    });
    assert.equal(res.statusCode, 201, res.body);
    const body = data(res);
    assert.equal(body.followUp.outcome, 'created');
    assert.equal(body.followUp.date, '2026-12-01');
    assert.deepEqual(body.followUp.subject, { type: 'sponsor-company', id: org.id });
    assert.equal(body.followUp.assigneeId, TEST_ACTOR);

    const taskRes = await invoke('GET', `/api/tasks/${body.followUp.taskId}`);
    assert.equal(taskRes.statusCode, 200);
    const task = data(taskRes);
    assert.equal(task.status, 'todo');
    assert.equal(task.date, '2026-12-01');
    assert.equal(task.assigneeId, TEST_ACTOR);
    assert.equal(task.instructionDocId, 'sop.sales.crm.adding-deals-in-crm-table');
    assert.equal(task.source, 'sponsor-outreach-followup');
    assert.deepEqual(task.subject, {
      type: 'sponsor-company',
      id: org.id,
      label: 'Fixture Outreach Co',
      href: `/sponsors/companies/${org.id}`,
    });
    assert.match(task.description, /Fixture Outreach Co/);
    assert.match(task.description, /DE Zoomcamp 2027 sponsorship/);
    assert.match(task.description, /Gabriel Fixture/);
    assert.match(task.link, /1a20eb014531ca9d/);

    // Visible in /api/sponsor-crm/followups
    const followups = data(await invoke('GET', '/api/sponsor-crm/followups'));
    assert.ok(followups.items.some((item: any) => item.task.id === task.id && item.subjectType === 'sponsor-company'));

    // Never opens a deal
    const deals = data(await invoke('GET', `/api/sponsor-crm/deals?organizationId=${org.id}`));
    assert.equal(deals.items.length, 0);
  });

  it('is retry- and concurrency-safe: replays and concurrent calls never create duplicate tasks or messages', async () => {
    const org = data(await invoke('POST', '/api/sponsor-crm/organizations', {
      displayName: 'Idempotent Co',
      domain: 'idempotent.example.invalid',
      sourceKey: 'outreach-org-idemp',
    }));
    await invoke('POST', '/api/sponsor-crm/contacts', {
      organizationId: org.id,
      name: 'Sam Idemp',
      emails: ['sam@idempotent.example.invalid'],
      sourceKey: 'outreach-contact-idemp',
    });

    const payload = {
      personEmail: 'sam@idempotent.example.invalid',
      direction: 'outbound',
      threadId: 'thread-idemp-1',
      messageId: 'msg-idemp-1',
      mailbox: 'alexey@datatalks.club',
      subject: 'DE Zoomcamp 2027 sponsorship',
      snippet: 'Sharing sponsorship options for DE Zoomcamp 2027.',
      classification: 'sponsorship-outreach',
      sentAt: '2026-11-24T12:00:00Z',
    };

    // Concurrent calls for the exact same message
    const responses = await Promise.all([
      invoke('POST', '/api/sponsor-crm/messages', payload),
      invoke('POST', '/api/sponsor-crm/messages', payload),
      invoke('POST', '/api/sponsor-crm/messages', payload),
    ]);
    for (const r of responses) {
      assert.ok([200, 201].includes(r.statusCode), `unexpected status ${r.statusCode}: ${r.body}`);
    }
    const taskIds = new Set(responses.map((r) => data(r).followUp.taskId));
    assert.equal(taskIds.size, 1);

    // Replay again sequentially -> 200 duplicate, existing task
    const replay = await invoke('POST', '/api/sponsor-crm/messages', payload);
    assert.equal(replay.statusCode, 200);
    assert.equal(data(replay).followUp.outcome, 'existing');
    assert.equal(data(replay).followUp.taskId, [...taskIds][0]);

    // Second outbound message on the same thread -> still only ONE task
    const secondMsg = await invoke('POST', '/api/sponsor-crm/messages', {
      ...payload,
      messageId: 'msg-idemp-2',
      sentAt: '2026-11-24T14:00:00Z',
      snippet: 'Forgot to attach the case study PDF.',
    });
    assert.equal(secondMsg.statusCode, 201);
    assert.equal(data(secondMsg).followUp.outcome, 'existing');
    assert.equal(data(secondMsg).followUp.taskId, [...taskIds][0]);

    const followups = data(await invoke('GET', '/api/sponsor-crm/followups'));
    const orgTasks = followups.items.filter((item: any) => item.subjectType === 'sponsor-company' && item.subjectId === org.id);
    assert.equal(orgTasks.length, 1);
  });

  it('creates a new thread follow-up without overwriting an unrelated old thread task on the same company', async () => {
    const org = data(await invoke('POST', '/api/sponsor-crm/organizations', {
      displayName: 'Multi Thread Co',
      domain: 'multithread.example.invalid',
      sourceKey: 'outreach-org-multi',
    }));
    const oldTask = data(await invoke('POST', '/api/tasks', {
      description: 'Old 2026 LLM Zoomcamp thread reminder',
      date: '2026-10-26',
      comment: 'Old thread 19dc07f3d1253e76',
      subject: { type: 'sponsor-company', id: org.id },
    }));

    const res = await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'new@multithread.example.invalid',
      direction: 'outbound',
      threadId: 'thread-2027-new',
      messageId: 'msg-2027-new',
      mailbox: 'alexey@datatalks.club',
      subject: 'DE Zoomcamp 2027 sponsorship',
      snippet: 'DE Zoomcamp 2027 sponsorship proposal attached.',
      classification: 'sponsorship-outreach',
      sentAt: '2026-11-24T10:00:00Z',
    });
    assert.equal(res.statusCode, 201);
    const body = data(res);
    assert.equal(body.followUp.outcome, 'created');
    assert.notEqual(body.followUp.taskId, oldTask.id);

    // Old task is completely untouched
    const reloadedOld = data(await invoke('GET', `/api/tasks/${oldTask.id}`));
    assert.equal(reloadedOld.description, 'Old 2026 LLM Zoomcamp thread reminder');
    assert.equal(reloadedOld.date, '2026-10-26');
  });

  it('ignores unclassified routine mail, billing/invoices, bounces, non-work mailboxes, and unsent drafts', async () => {
    const org = data(await invoke('POST', '/api/sponsor-crm/organizations', {
      displayName: 'Filter Co',
      domain: 'filter.example.invalid',
      sourceKey: 'outreach-org-filter',
    }));

    const cases = [
      {
        label: 'routine mail',
        body: { personEmail: 'a@filter.example.invalid', direction: 'outbound', threadId: 't-routine', sentAt: '2026-11-24T10:00:00Z', snippet: 'Thanks for the chat, see you tomorrow!' },
        reason: 'unclassified-routine-mail',
      },
      {
        label: 'billing invoice',
        body: { personEmail: 'ap@filter.example.invalid', direction: 'outbound', threadId: 't-billing', sentAt: '2026-11-24T10:01:00Z', snippet: 'Attached is Invoice #202611/04 for payment.' },
        reason: 'billing-or-finance-mail',
      },
      {
        label: 'explicit billing classification',
        body: { personEmail: 'ap@filter.example.invalid', direction: 'outbound', threadId: 't-billing-cls', sentAt: '2026-11-24T10:02:00Z', classification: 'billing', snippet: 'Sponsorship invoice attached.' },
        reason: 'excluded-classification:billing',
      },
      {
        label: 'bounced message',
        body: { personEmail: 'old@filter.example.invalid', direction: 'outbound', threadId: 't-bounce', sentAt: '2026-11-24T10:03:00Z', classification: 'sponsorship-outreach', snippet: '550 5.2.1 Address not found (inbox inactive)' },
        reason: 'bounced-message',
      },
      {
        label: 'non-work mailbox',
        body: { personEmail: 'a@filter.example.invalid', direction: 'outbound', threadId: 't-personal', sentAt: '2026-11-24T10:04:00Z', mailbox: 'someone@gmail.com', classification: 'sponsorship-outreach', snippet: 'DE Zoomcamp 2027 sponsorship' },
        reason: 'non-work-mailbox',
      },
      {
        label: 'unsent draft',
        body: { personEmail: 'a@filter.example.invalid', direction: 'outbound', threadId: 't-draft', sentAt: '2026-11-24T10:05:00Z', isDraft: true, classification: 'sponsorship-outreach', snippet: 'Draft DE Zoomcamp 2027 sponsorship' },
        reason: 'draft-not-sent',
      },
    ];

    for (const tc of cases) {
      const res = await invoke('POST', '/api/sponsor-crm/messages', tc.body);
      assert.equal(res.statusCode, 201, `${tc.label}: ${res.body}`);
      assert.equal(data(res).followUp.outcome, 'none', tc.label);
      assert.equal(data(res).followUp.reason, tc.reason, tc.label);
    }

    const followups = data(await invoke('GET', '/api/sponsor-crm/followups'));
    const orgTasks = followups.items.filter((item: any) => item.subjectId === org.id);
    assert.equal(orgTasks.length, 0);
  });

  it('respects intentional prospect dates, waiting state, DNC, and snooze rules', async () => {
    // 1. Intentional prospect date + preserving waiting state on replay
    const org1 = data(await invoke('POST', '/api/sponsor-crm/organizations', {
      displayName: 'Intentional Date Co',
      domain: 'intentional.example.invalid',
      sourceKey: 'outreach-org-date',
    }));
    const created = data(await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'lead@intentional.example.invalid',
      direction: 'outbound',
      threadId: 'thread-intentional',
      messageId: 'msg-intentional-1',
      classification: 'sponsorship-outreach',
      sentAt: '2026-11-24T10:00:00Z',
      prospectDate: '2026-12-15',
      snippet: 'Prospect asked to check back Dec 15.',
    }));
    assert.equal(created.followUp.outcome, 'created');
    assert.equal(created.followUp.date, '2026-12-15');

    // Operator moves task to waiting with an intentional followUpAt
    const taskBefore = data(await invoke('GET', `/api/tasks/${created.followUp.taskId}`));
    const waited = await invoke('PUT', `/api/tasks/${taskBefore.id}`, {
      expectedVersion: taskBefore.version,
      status: 'waiting',
      waitingFor: 'Alexey: review draft',
      followUpAt: '2026-12-18',
      followUpChannel: 'internal',
    });
    assert.equal(waited.statusCode, 200, waited.body);

    // Re-processing the thread preserves waiting state and dates
    const replay = data(await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'lead@intentional.example.invalid',
      direction: 'outbound',
      threadId: 'thread-intentional',
      messageId: 'msg-intentional-2',
      classification: 'sponsorship-outreach',
      sentAt: '2026-11-25T10:00:00Z',
      snippet: 'Another message on thread.',
    }));
    assert.equal(replay.followUp.outcome, 'existing');
    const taskAfter = data(await invoke('GET', `/api/tasks/${taskBefore.id}`));
    assert.equal(taskAfter.status, 'waiting');
    assert.equal(taskAfter.followUpAt, '2026-12-18');
    assert.equal(taskAfter.date, '2026-12-15');

    // 2. Do-not-contact company -> skipped
    const dncOrg = data(await invoke('POST', '/api/sponsor-crm/organizations', {
      displayName: 'DNC Co',
      domain: 'dnc.example.invalid',
      doNotContact: true,
      sourceKey: 'outreach-org-dnc',
    }));
    const dncRes = data(await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'info@dnc.example.invalid',
      direction: 'outbound',
      threadId: 'thread-dnc',
      classification: 'sponsorship-outreach',
      sentAt: '2026-11-24T10:00:00Z',
    }));
    assert.equal(dncRes.followUp.outcome, 'skipped');
    assert.equal(dncRes.followUp.reason, 'do-not-contact');

    // 3. Two-nudge snooze threshold -> skipped
    const snoozeRes = data(await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'lead@intentional.example.invalid',
      direction: 'outbound',
      threadId: 'thread-nudge-2',
      classification: 'nudge',
      nudgeCount: 2,
      sentAt: '2026-11-24T10:00:00Z',
    }));
    assert.equal(snoozeRes.followUp.outcome, 'skipped');
    assert.equal(snoozeRes.followUp.reason, 'snooze-after-two-nudges');

    // 4. Snoozed tag -> skipped
    const snoozedOrg = data(await invoke('POST', '/api/sponsor-crm/organizations', {
      displayName: 'Snoozed Co',
      domain: 'snoozed.example.invalid',
      tags: ['snoozed'],
      sourceKey: 'outreach-org-snoozed',
    }));
    const snoozedTagRes = data(await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'hi@snoozed.example.invalid',
      direction: 'outbound',
      threadId: 'thread-snoozed-org',
      classification: 'sponsorship-outreach',
      sentAt: '2026-11-24T10:00:00Z',
    }));
    assert.equal(snoozedTagRes.followUp.outcome, 'skipped');
    assert.equal(snoozedTagRes.followUp.reason, 'snoozed');
    void org1;
    void dncOrg;
    void snoozedOrg;
  });

  it('routes to sponsor-deal only for agreed deals, sponsor-company for open deals, and skips lost deals', async () => {
    const org = data(await invoke('POST', '/api/sponsor-crm/organizations', {
      displayName: 'Deal Routing Co',
      domain: 'dealrouting.example.invalid',
      sourceKey: 'outreach-org-dealroute',
    }));
    const openDeal = data(await invoke('POST', '/api/sponsor-crm/deals', {
      organizationId: org.id, status: 'open', title: 'Unaccepted quote', sourceKey: 'deal-open-1',
    }));
    const agreedDeal = data(await invoke('POST', '/api/sponsor-crm/deals', {
      organizationId: org.id, status: 'agreed', title: 'Agreed workshop', sourceKey: 'deal-agreed-1',
    }));
    const lostDealRes = await invoke('POST', '/api/sponsor-crm/deals', {
      organizationId: org.id, status: 'lost', title: 'Declined deal', lostReason: 'no_budget', sourceKey: 'deal-lost-1',
    });
    assert.equal(lostDealRes.statusCode, 201, lostDealRes.body);
    const lostDeal = data(lostDealRes);

    const openRes = data(await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'a@dealrouting.example.invalid',
      direction: 'outbound',
      threadId: 'thread-open-deal',
      dealId: openDeal.id,
      classification: 'sponsorship-outreach',
      sentAt: '2026-11-24T10:00:00Z',
    }));
    assert.equal(openRes.followUp.outcome, 'created');
    assert.deepEqual(openRes.followUp.subject, { type: 'sponsor-company', id: org.id });

    const agreedRes = data(await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'a@dealrouting.example.invalid',
      direction: 'outbound',
      threadId: 'thread-agreed-deal',
      dealId: agreedDeal.id,
      classification: 'sponsorship-outreach',
      sentAt: '2026-11-24T10:00:00Z',
    }));
    assert.equal(agreedRes.followUp.outcome, 'created');
    assert.deepEqual(agreedRes.followUp.subject, { type: 'sponsor-deal', id: agreedDeal.id });

    const lostRes = data(await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'a@dealrouting.example.invalid',
      direction: 'outbound',
      threadId: 'thread-lost-deal',
      dealId: lostDeal.id,
      classification: 'sponsorship-outreach',
      sentAt: '2026-11-24T10:00:00Z',
    }));
    assert.equal(lostRes.followUp.outcome, 'skipped');
    assert.equal(lostRes.followUp.reason, 'deal-closed-or-archived');
  });

  it('updates the same task to next working day when an inbound reply arrives on a claimed outreach thread', async () => {
    const org = data(await invoke('POST', '/api/sponsor-crm/organizations', {
      displayName: 'Reply Co',
      domain: 'reply.example.invalid',
      sourceKey: 'outreach-org-reply',
    }));
    const sent = data(await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'jane@reply.example.invalid',
      direction: 'outbound',
      threadId: 'thread-reply-1',
      messageId: 'msg-reply-out-1',
      classification: 'sponsorship-outreach',
      sentAt: '2026-11-24T10:00:00Z',
      snippet: 'Sent DE Zoomcamp 2027 proposal.',
    }));
    assert.equal(sent.followUp.outcome, 'created');
    assert.equal(sent.followUp.date, '2026-12-01');

    // Prospect replies on Wed Nov 25 -> review pulled to Thu Nov 26 (next working day)
    const reply = data(await invoke('POST', '/api/sponsor-crm/messages', {
      personEmail: 'jane@reply.example.invalid',
      direction: 'inbound',
      threadId: 'thread-reply-1',
      messageId: 'msg-reply-in-1',
      sentAt: '2026-11-25T15:00:00Z',
      snippet: 'Looks interesting, can we discuss a workshop slot?',
    }));
    assert.equal(reply.followUp.outcome, 'updated');
    assert.equal(reply.followUp.taskId, sent.followUp.taskId);
    assert.equal(reply.followUp.date, '2026-11-26');

    const task = data(await invoke('GET', `/api/tasks/${sent.followUp.taskId}`));
    assert.equal(task.date, '2026-11-26');
    assert.match(task.comment, /Automatic CRM follow-up/);
    assert.match(task.comment, /Inbound reply received on 2026-11-25/);
  });

  it('creates an automatic follow-up for qualified sponsorship email touches via POST /api/sponsor-crm/touches', async () => {
    const org = data(await invoke('POST', '/api/sponsor-crm/organizations', {
      displayName: 'Touch Sponsorship Co',
      domain: 'touchsponsor.example.invalid',
      sourceKey: 'outreach-org-touch',
    }));
    const contact = data(await invoke('POST', '/api/sponsor-crm/contacts', {
      organizationId: org.id,
      name: 'Alex Touch',
      emails: ['alex@touchsponsor.example.invalid'],
      sourceKey: 'outreach-contact-touch',
    }));

    const res = await invoke('POST', '/api/sponsor-crm/touches', {
      targetType: 'contact',
      targetId: contact.id,
      channel: 'email',
      touchedAt: '2026-11-24',
      note: 'Sent DE Zoomcamp 2027 sponsorship email with case study PDF from alexey@datatalks.club',
    });
    assert.equal(res.statusCode, 201, res.body);
    const body = data(res);
    assert.equal(body.followUp.outcome, 'created');
    assert.equal(body.followUp.date, '2026-12-01');
    assert.deepEqual(body.followUp.subject, { type: 'sponsor-company', id: org.id });

    // Re-logging the exact same touch does not duplicate the task
    const replay = await invoke('POST', '/api/sponsor-crm/touches', {
      targetType: 'contact',
      targetId: contact.id,
      channel: 'email',
      touchedAt: '2026-11-24',
      note: 'Sent DE Zoomcamp 2027 sponsorship email with case study PDF from alexey@datatalks.club',
    });
    assert.equal(replay.statusCode, 201);
    assert.equal(data(replay).followUp.outcome, 'existing');
    assert.equal(data(replay).followUp.taskId, body.followUp.taskId);
  });
});
