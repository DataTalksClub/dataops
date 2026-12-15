import { before, after, describe, it } from 'node:test';
import assert from 'node:assert';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handler } from '../src/handler';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import { createUserWithId } from '../src/db/users';
import { createCrmRecord, deterministicCrmId, getCrmRecord } from '../src/db/sponsorCrm';
import { getCardConsistent } from '../src/db/cards';
import { getTaskConsistent } from '../src/db/tasks';
import { TABLE_BOOKKEEPING, TABLE_SPONSOR_CRM, TABLE_TASKS } from '../src/db/tableNames';
import { berlinToday } from '../src/relativeDates';
import { financeFollowUpTaskId, readDealFinanceWorkflow } from '../src/sponsorFinance/dealFollowUps';
import { deliverableCardId, deliverableTaskId } from '../src/sponsorCrm/dealFollowUps';
import { planDealSowGate, SOW_SOP_ID, SOW_TASK_DESCRIPTION, sowTaskId } from '../src/sponsorCrm/dealSowGate';
import type { DealFinanceSchedule } from '../src/sponsorFinance/dealFollowUps';

const OWNER = '00000000-0000-0000-0000-0000000000c1';
const USER = '00000000-0000-0000-0000-0000000000c2';

const invoke = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const url = new URL(path, 'http://deal-sow.test');
  return handler({
    httpMethod: method, path: url.pathname, headers,
    queryStringParameters: Object.fromEntries(url.searchParams),
    body: body === undefined ? null : JSON.stringify(body),
  }, {});
};
const data = (response: any) => JSON.parse(response.body);
const as = (id: string) => ({ 'x-user-id': id });
const DATE = '2027-02-10';

describe('signed SoW gate on CRM deal agreement', () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, OWNER, { name: 'Alexey', email: 'alexey@datatalks.club', role: 'admin' });
    await createUserWithId(client, USER, { name: 'Operator', email: 'operator@example.test', role: 'admin' });
  });
  after(stopLocal);

  const organization = (trusted = false) => invoke('POST', '/api/sponsor-crm/organizations', {
    displayName: `Sponsor ${Math.random().toString(36).slice(2, 8)}`, ...(trusted ? { trusted: true } : {}),
  }, as(OWNER));
  const deal = async (input: Record<string, unknown>) => {
    const org = data(await organization(Boolean(input.trusted)));
    const { trusted, ...fields } = input;
    const response = await invoke('POST', '/api/sponsor-crm/deals', { organizationId: org.id, ...fields }, as(USER));
    assert.equal(response.statusCode, 201, response.body);
    return { org, deal: data(response) };
  };
  const deliverable = async (dealId: string, extra: Record<string, unknown> = {}) => {
    const response = await invoke('POST', '/api/sponsor-crm/deliverables', {
      dealId, channel: 'social', contentType: 'X post', plannedPublicationDate: DATE, ...extra,
    }, as(USER));
    assert.equal(response.statusCode, 201, response.body);
    return data(response);
  };
  /** A deliverable write bumps the deal's version, so the current one is read before each update. */
  const updateDeal = async (current: any, body: Record<string, unknown>) => {
    const version = (await getCrmRecord(client, 'deal', current.id))!.version;
    const response = await invoke('PUT', `/api/sponsor-crm/deals/${current.id}`, { version, ...body }, as(USER));
    assert.equal(response.statusCode, 200, response.body);
    return data(response);
  };
  const sow = (dealId: string) => getTaskConsistent(client, sowTaskId(dealId));
  const publication = (item: any) => getTaskConsistent(client, deliverableTaskId(item.id));
  /** The deal's open SoW Tasks: one at most. */
  const sowTasksOf = async (dealId: string) => (await invoke('GET', `/api/sponsor-crm/deals/${dealId}`, undefined, as(USER)).then((r: any) => data(r).openTasks) as any[])
    .filter((task: any) => task.description === SOW_TASK_DESCRIPTION);
  const resolveDone = async (taskId: string, body: Record<string, unknown> = {}) =>
    invoke('PUT', `/api/tasks/${taskId}`, { status: 'done', expectedVersion: (await getTaskConsistent(client, taskId))!.version, ...body }, as(USER));
  /** Finance recorded the step, as the finance hook would write it. */
  const confirm = async (dealId: string, ...steps: string[]) => {
    for (const step of steps) {
      const current = (await getTaskConsistent(client, financeFollowUpTaskId(dealId, step)))!;
      await client.send(new PutCommand({ TableName: TABLE_TASKS, Item: {
        PK: `TASK#${current.id}`, SK: `TASK#${current.id}`, ...current, status: 'done', version: current.version + 1,
      } }));
    }
  };

  it('an agreed unpaid deal of an untrusted company gets one SoW Task and its publication Task depends on it', async () => {
    const { deal: created } = await deal({
      status: 'won', paymentTiming: 'pay-after-publish', amountEur: 1200,
      deliverable: { channel: 'social', contentType: 'X post', plannedPublicationDate: DATE },
    });
    const task = (await sow(created.id))!;
    assert.ok(task, 'SoW Task exists');
    assert.equal(task.description, SOW_TASK_DESCRIPTION);
    assert.equal(task.status, 'todo');
    assert.equal(task.instructionDocId, SOW_SOP_ID);
    assert.equal(task.templateTaskRef, 'sow-signed');
    assert.deepEqual(task.subject, { type: 'sponsor-deal', id: created.id });
    assert.deepEqual(task.proofRequirement, { type: 'url', required: true, label: 'Signed SoW https link or uploaded file (DataOps accepts either)' });
    assert.equal(task.date, berlinToday());
    const inlineId = deterministicCrmId('deliverable', `deal-inline:${created.id}`);
    assert.deepEqual((await publication({ id: inlineId }))?.dependsOn, [task.id]);
    // Replaying the create changes nothing.
    assert.equal((await sow(created.id))!.version, task.version);
    assert.equal((await sowTasksOf(created.id)).length, 1);
  });

  it('agreeing an open deal creates the SoW Task once and gates every publication Task the deal already has', async () => {
    const { deal: open } = await deal({ status: 'open', paymentTiming: 'pay-after-publish' });
    assert.equal(await sow(open.id), null);
    const post = await deliverable(open.id);
    const slot = await deliverable(open.id, { channel: 'main', contentType: 'Newsletter' });
    assert.equal((await publication(post))!.dependsOn, undefined);
    assert.equal((await publication(slot))!.dependsOn, undefined);
    const ids = [(await publication(post))!.id, (await publication(slot))!.id];

    const agreed = await updateDeal(open, { status: 'agreed' });
    const task = (await sow(open.id))!;
    assert.equal(task.status, 'todo');
    assert.equal(task.date, agreed.agreementDate);
    for (const id of ids) assert.deepEqual((await getTaskConsistent(client, id))!.dependsOn, [task.id]);

    // Repeated lifecycle updates keep every Task and Card id and add nothing.
    const cardId = post.cardId;
    let current = agreed;
    for (const body of [{ title: 'Renamed package' }, { amountEur: 1500 }, { agreementDate: '2026-12-15' }, { status: 'won' }]) {
      current = await updateDeal(current, body);
    }
    assert.equal((await sow(open.id))!.version, task.version);
    assert.equal((await sowTasksOf(open.id)).length, 1);
    for (const id of ids) {
      const publicationTask = (await getTaskConsistent(client, id))!;
      assert.deepEqual(publicationTask.dependsOn, [task.id]);
      assert.equal(publicationTask.status, 'todo');
    }
    const edited = await invoke('PUT', `/api/sponsor-crm/deliverables/${post.id}`, { version: post.version, plannedPublicationDate: '2027-02-12' }, as(USER));
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(data(edited).cardId, cardId);
    assert.equal((await publication(post))!.date, '2027-02-12');
    assert.deepEqual((await publication(post))!.dependsOn, [task.id]);
    const later = await deliverable(open.id, { contentType: 'LinkedIn post' });
    assert.deepEqual((await publication(later))!.dependsOn, [task.id]);
    assert.equal((await sow(open.id))!.version, task.version);
    assert.equal((await sowTasksOf(open.id)).length, 1);
    const shown = data(await invoke('GET', `/api/sponsor-crm/deals/${open.id}`, undefined, as(USER)));
    assert.deepEqual(shown.openTasks.filter((item: any) => item.description === SOW_TASK_DESCRIPTION).map((item: any) => item.dependsOn), [undefined]);
    assert.equal(shown.openTasks.length, 5 + 1 + 3);
  });

  it('the gate is hard: publishing is refused until the SoW Task closes, and closing it records the signed SoW on the deal', async () => {
    const { deal: created } = await deal({ status: 'agreed', paymentTiming: 'pay-after-publish' });
    const post = await deliverable(created.id);
    const task = (await sow(created.id))!;
    const publicationTask = (await publication(post))!;
    const refused = await resolveDone(publicationTask.id, { link: 'https://x.com/example/status/1' });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(data(refused).error, /complete or skip "Statement of Work signed via DataOps" first/);

    const noProof = await resolveDone(task.id);
    assert.equal(noProof.statusCode, 400, noProof.body);
    assert.match(data(noProof).error, /attach the signed Statement of Work/);
    const skipped = await invoke('POST', `/api/tasks/${task.id}/actions/skip`, {
      expectedVersion: task.version, reason: 'Synthetic attempt to skip signing',
    }, as(USER));
    assert.equal(skipped.statusCode, 409, skipped.body);
    assert.equal((await sow(created.id))!.status, 'todo');
    assert.equal((await getCrmRecord(client, 'deal', created.id))!.sowDocument, undefined);

    const signed = await resolveDone(task.id, { link: 'https://sign.example.invalid/sow-signed.pdf' });
    assert.equal(signed.statusCode, 200, signed.body);
    assert.equal((await sow(created.id))!.status, 'done');
    assert.deepEqual((await getCrmRecord(client, 'deal', created.id))!.sowDocument, {
      kind: 'link', url: 'https://sign.example.invalid/sow-signed.pdf', taskId: task.id,
      recordedBy: USER, recordedAt: (await getCrmRecord(client, 'deal', created.id))!.sowDocument.recordedAt,
    });
    // A deal with its signed SoW on record plans no gate for work added afterwards.
    const later = await deliverable(created.id, { contentType: 'Video' });
    assert.equal((await publication(later))!.dependsOn, undefined);
    assert.equal((await sowTasksOf(created.id)).length, 0);
    const published = await resolveDone(publicationTask.id, { link: 'https://x.com/example/status/1' });
    assert.equal(published.statusCode, 200, published.body);
  });

  it('a trusted company skips the SoW and its publication Tasks are not gated', async () => {
    const { deal: created } = await deal({ status: 'agreed', paymentTiming: 'pay-after-publish', trusted: true });
    const post = await deliverable(created.id);
    const later = await deliverable(created.id);
    assert.equal(await sow(created.id), null);
    assert.equal((await publication(post))!.dependsOn, undefined);
    assert.equal((await resolveDone((await publication(post))!.id)).statusCode, 200);
    await updateDeal(created, { paymentTiming: 'prepaid' });
    assert.equal(await sow(created.id), null);
    assert.deepEqual((await publication(later))!.dependsOn, [financeFollowUpTaskId(created.id, 'confirm-receipt')]);
  });

  it('a prepaid deal has no SoW Task and publishing waits for the payment confirmation', async () => {
    const { deal: created } = await deal({ status: 'agreed', paymentTiming: 'prepaid' });
    const post = await deliverable(created.id);
    assert.equal(await sow(created.id), null);
    const confirmation = financeFollowUpTaskId(created.id, 'confirm-receipt');
    assert.ok((await readDealFinanceWorkflow(client, created.id))!.followUpTaskIds!['confirm-receipt'] === confirmation);
    assert.deepEqual((await publication(post))!.dependsOn, [confirmation]);
    const publicationTask = (await publication(post))!;
    const refused = await resolveDone(publicationTask.id, { link: 'https://x.com/example/status/2' });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(data(refused).error, /complete or skip "Confirm receipt of payment to .*" first/);
    // Confirmed payment opens the gate; no SoW Task ever appears.
    await confirm(created.id, 'check-payment', 'confirm-receipt');
    assert.equal((await resolveDone(publicationTask.id, { link: 'https://x.com/example/status/2' })).statusCode, 200);
    assert.equal(await sow(created.id), null);
    assert.equal((await sowTasksOf(created.id)).length, 0);
  });

  it('a deal whose payment is confirmed needs no SoW; publishing waits for the confirmation Task', async () => {
    const { deal: created, org } = await deal({ status: 'agreed', paymentTiming: 'pay-after-publish', trusted: true });
    assert.equal(await sow(created.id), null);
    await confirm(created.id, 'check-payment');
    // The company loses trust: confirmed payment, not a SoW, is what the deal has.
    const untrusted = await invoke('PUT', `/api/sponsor-crm/organizations/${org.id}`, {
      version: (await getCrmRecord(client, 'organization', org.id))!.version, trusted: false,
    }, as(OWNER));
    assert.equal(untrusted.statusCode, 200, untrusted.body);
    const post = await deliverable(created.id);
    assert.equal(await sow(created.id), null);
    assert.deepEqual((await publication(post))!.dependsOn, [financeFollowUpTaskId(created.id, 'confirm-receipt')]);
    // An agreement reads the same payment state from the finance plan of its own write.
    const paid: DealFinanceSchedule = {
      'issue-invoice': { date: DATE, description: '', status: 'done' },
      'send-invoice': { date: DATE, description: '', status: 'done' },
      'check-payment': { date: DATE, description: '', status: 'done' },
      'confirm-receipt': { date: DATE, description: '', status: 'waiting' },
      'book-fees': { date: DATE, description: '', status: 'waiting' },
    };
    const open = await deal({ status: 'open', paymentTiming: 'pay-after-publish' });
    const stored = (await getCrmRecord(client, 'deal', open.deal.id))!;
    const plan = await planDealSowGate(client, { ...stored, status: 'agreed' }, { actorId: USER, enroll: true, financeSchedule: paid });
    assert.deepEqual(plan.items, []);
    assert.deepEqual(plan.gate, { kind: 'payment', taskId: financeFollowUpTaskId(open.deal.id, 'confirm-receipt') });
  });

  it('lifecycle changes reconcile the same SoW Task: lost and archived skip it, a new agreement reactivates it', async () => {
    const { deal: created } = await deal({ status: 'agreed', paymentTiming: 'pay-after-publish' });
    const post = await deliverable(created.id);
    const task = (await sow(created.id))!;
    const lost = await updateDeal(created, { status: 'lost', lostReason: 'timing' });
    let current = (await sow(lost.id))!;
    assert.equal(current.id, task.id);
    assert.equal(current.status, 'skipped');
    assert.equal(current.skippedBy, 'system:sponsor-deal-follow-ups');
    assert.equal(current.skipReason, 'Sponsor follow-up no longer applies');
    const agreedAgain = await updateDeal(lost, { status: 'agreed' });
    current = (await sow(agreedAgain.id))!;
    assert.equal(current.id, task.id);
    assert.equal(current.status, 'todo');
    assert.equal(current.skipReason, undefined);
    assert.deepEqual((await publication(post))!.dependsOn, [task.id]);
    const archived = await invoke('DELETE', `/api/sponsor-crm/deals/${agreedAgain.id}`, undefined, as(USER));
    assert.equal(archived.statusCode, 200, archived.body);
    current = (await sow(agreedAgain.id))!;
    assert.equal(current.status, 'skipped');
    assert.equal((await sowTasksOf(agreedAgain.id)).length, 0);
  });

  it('a deal that becomes prepaid or trusted releases its SoW Task and switches or drops the gate', async () => {
    const { deal: created, org } = await deal({ status: 'agreed', paymentTiming: 'pay-after-publish' });
    const post = await deliverable(created.id);
    const task = (await sow(created.id))!;
    const prepaid = await updateDeal(created, { paymentTiming: 'prepaid' });
    assert.equal((await sow(prepaid.id))!.status, 'skipped');
    assert.equal((await sow(prepaid.id))!.skipReason, 'Deal is prepaid: publishing waits for the payment confirmation');
    const confirmation = financeFollowUpTaskId(prepaid.id, 'confirm-receipt');
    assert.deepEqual((await publication(post))!.dependsOn, [confirmation]);
    const refused = await resolveDone((await publication(post))!.id);
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(data(refused).error, /Confirm receipt of payment/);
    const edited = await invoke('PUT', `/api/sponsor-crm/deliverables/${post.id}`, { version: post.version, title: 'Launch post' }, as(USER));
    assert.equal(edited.statusCode, 200, edited.body);
    assert.deepEqual((await publication(post))!.dependsOn, [financeFollowUpTaskId(prepaid.id, 'confirm-receipt')]);

    const trustedOrg = data(await invoke('PUT', `/api/sponsor-crm/organizations/${org.id}`, { version: (await getCrmRecord(client, 'organization', org.id))!.version, trusted: true }, as(OWNER)));
    assert.equal(trustedOrg.trusted, true);
    const trusted = await updateDeal(prepaid, { paymentTiming: 'pay-after-publish' });
    assert.equal((await sow(trusted.id))!.id, task.id);
    // Already skipped by the system, the Task stays skipped under either cause.
    assert.equal((await sow(trusted.id))!.status, 'skipped');
    assert.equal((await publication(post))!.dependsOn, undefined);
    const later = await deliverable(trusted.id);
    assert.equal((await publication(later))!.dependsOn, undefined);
    assert.equal((await sowTasksOf(trusted.id)).length, 0);
  });

  it('keeps new publication Tasks behind payment when creation races a change to prepaid terms', async () => {
    const { deal: created } = await deal({ status: 'agreed', paymentTiming: 'pay-after-publish' });
    const input = {
      dealId: created.id, channel: 'other', contentType: 'Other', plannedPublicationDate: DATE,
    };
    const createPost = () => invoke('POST', '/api/sponsor-crm/deliverables', input, as(USER));
    const [postResponse, dealResponse] = await Promise.all([
      createPost(),
      invoke('PUT', `/api/sponsor-crm/deals/${created.id}`, { version: created.version, paymentTiming: 'prepaid' }, as(USER)),
    ]);
    assert.ok([200, 409].includes(dealResponse.statusCode), dealResponse.body);
    assert.ok([201, 409].includes(postResponse.statusCode), postResponse.body);
    if (dealResponse.statusCode === 409) await updateDeal(created, { paymentTiming: 'prepaid' });
    const retried = postResponse.statusCode === 409 ? await createPost() : postResponse;
    assert.equal(retried.statusCode, 201, retried.body);
    assert.deepEqual((await publication(data(retried)))!.dependsOn, [financeFollowUpTaskId(created.id, 'confirm-receipt')]);
    assert.equal((await sow(created.id))!.status, 'skipped');
  });

  it('gates unpaid social and first-time deals, preserving the process for other repeat deals', async () => {
    const org = data(await organization());
    const paid = await createCrmRecord(client, 'deal', { organizationId: org.id, status: 'agreed' });
    const paidId = paid.item.id;
    const paymentId = `sow-test-payment-${paidId}`;
    const financeKey = `SPONSOR_FINANCE#${paidId}`;
    await client.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: {
      PK: financeKey, SK: financeKey, id: paidId, recordType: 'sponsor-finance', dealId: paidId,
      version: 1, invoiceRequirement: 'required', issuedOn: '2026-10-01', amountDue: '100.00', currency: 'EUR',
      paymentLinkIds: [`SPONSOR_FINANCE_LINK#${paidId}#transaction#${paymentId}`], recordedPaymentIds: [],
    } }));
    await client.send(new PutCommand({ TableName: TABLE_BOOKKEEPING, Item: {
      PK: `BOOKKEEPING#${paymentId}`, SK: `BOOKKEEPING#${paymentId}`, id: paymentId,
      amount: '100.00', currency: 'EUR', paidDate: '2026-10-10',
    } }));
    const repeat = data(await invoke('POST', '/api/sponsor-crm/deals', {
      organizationId: org.id, status: 'agreed', paymentTiming: 'pay-after-publish',
    }, as(USER)));
    assert.equal(repeat.status, 'agreed');
    assert.equal(await sow(repeat.id), null);
    const newsletter = await deliverable(repeat.id, { channel: 'main', contentType: 'Newsletter' });
    assert.equal(await sow(repeat.id), null);
    assert.equal((await publication(newsletter))!.dependsOn, undefined);
    const post = await deliverable(repeat.id);
    assert.equal((await sow(repeat.id))!.status, 'todo');
    assert.deepEqual((await publication(post))!.dependsOn, [sowTaskId(repeat.id)]);
    assert.deepEqual((await publication(newsletter))!.dependsOn, [sowTaskId(repeat.id)]);
    // One social deliverable makes it a social deal: the newsletter slot is gated too.
    const slot = await deliverable(repeat.id, { channel: 'main', contentType: 'Newsletter' });
    assert.deepEqual((await publication(slot))!.dependsOn, [sowTaskId(repeat.id)]);

    // A first-time sponsor: nothing paid yet, so unpaid delivery of any kind waits for the SoW.
    const { deal: first } = await deal({ status: 'agreed' });
    const firstSlot = await deliverable(first.id, { channel: 'secondary', contentType: 'Newsletter' });
    assert.equal((await sow(first.id))!.status, 'todo');
    assert.deepEqual((await publication(firstSlot))!.dependsOn, [sowTaskId(first.id)]);

    assert.equal((await sowTasksOf(repeat.id)).length, 1);
  });

  it('a publication recorded in CRM closes its Task as a fact and never plans a SoW Task', async () => {
    const { deal: created } = await deal({ status: 'agreed', paymentTiming: 'pay-after-publish' });
    const before = (await sow(created.id))!;
    const published = await deliverable(created.id, { publishedAt: '2026-12-14T13:00:00Z' });
    const task = (await publication(published))!;
    assert.equal(task.status, 'done');
    assert.equal(task.dependsOn, undefined);
    assert.equal((await sow(created.id))!.version, before.version);
    // Work planned afterwards is gated as usual.
    const later = await deliverable(created.id);
    assert.deepEqual((await publication(later))!.dependsOn, [before.id]);
  });

  it('a deal agreed before the follow-ups existed is left alone on a later deliverable', async () => {
    const org = data(await organization());
    const legacy = (await createCrmRecord(client, 'deal', {
      organizationId: org.id, status: 'agreed', paymentTiming: 'pay-after-publish', sourceKey: 'legacy-agreed-deal',
    })).item;
    assert.equal(await readDealFinanceWorkflow(client, legacy.id), undefined);
    const post = await deliverable(legacy.id);
    assert.equal(await sow(legacy.id), null);
    assert.equal((await publication(post))!.dependsOn, undefined);
    assert.equal((await invoke('GET', `/api/sponsor-crm/deals/${legacy.id}`, undefined, as(USER))).statusCode, 200);
  });

  it('rolls back the SoW Task with the deal and its deliverable on a failed write', async () => {
    const org = data(await organization());
    const input = {
      organizationId: org.id, status: 'agreed', paymentTiming: 'pay-after-publish', sourceKey: 'rollback-sow-deal',
      deliverable: { channel: 'social', contentType: 'X post', plannedPublicationDate: DATE },
    };
    const dealId = deterministicCrmId('deal', 'rollback-sow-deal');
    const deliverableId = deterministicCrmId('deliverable', `deal-inline:${dealId}`);
    process.env.SPONSOR_CRM_TEST_FAIL_AFTER = '9';
    let failed: any;
    try { failed = await invoke('POST', '/api/sponsor-crm/deals', input, as(USER)); }
    finally { delete process.env.SPONSOR_CRM_TEST_FAIL_AFTER; }
    assert.equal(failed.statusCode, 500, failed.body);
    assert.equal(await getCrmRecord(client, 'deal', dealId), null);
    assert.equal(await readDealFinanceWorkflow(client, dealId), undefined);
    assert.equal(await sow(dealId), null);
    assert.equal(await getCrmRecord(client, 'deliverable', deliverableId), null);
    assert.equal(await getTaskConsistent(client, deliverableTaskId(deliverableId)), null);
    assert.equal(await getCardConsistent(client, deliverableCardId(deliverableId)), null);
    const created = await invoke('POST', '/api/sponsor-crm/deals', input, as(USER));
    assert.equal(created.statusCode, 201, created.body);
    assert.equal((await sow(dealId))!.status, 'todo');
    assert.deepEqual((await getTaskConsistent(client, deliverableTaskId(deliverableId)))!.dependsOn, [sowTaskId(dealId)]);
  });
});
