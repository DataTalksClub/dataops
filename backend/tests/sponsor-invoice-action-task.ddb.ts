import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { getClient } from '../src/db/client';
import { createCrmRecord, createDealAtomic, getCrmRecord } from '../src/db/sponsorCrm';
import { createTables, TABLE_SPONSOR_CRM, TABLE_TASKS, TABLE_USERS } from '../scripts/local-dynamodb';
import { evaluateSponsorFinanceAlerts } from '../src/sponsorFinance/alerts';
import {
  INVOICE_TASK_INSTRUCTION_DOC_ID,
  INVOICE_TASK_SOURCE,
  INVOICE_TASK_TAG,
  isInvoiceTask,
  syncDealInvoiceTask,
} from '../src/sponsorFinance/invoiceTask';
import { readDealFinanceWorkflow, reconcileDealFinanceFollowUps } from '../src/sponsorFinance/dealFollowUps';
import { relatedDealTasks } from '../src/sponsorFinance/paymentFollowUp';
import { sowTaskId } from '../src/sponsorCrm/dealSowGate';
import type { LambdaEvent, LambdaResponse, Task } from '../src/types';

// Synthetic sponsors only, through the real deal and finance HTTP routes and the
// DynamoDB Local transaction gate: the claim row is what keeps the action unique.
describe('sponsor deal invoice action Task', () => {
  let client: DynamoDBDocumentClient;
  const ADMIN = 'invoice-action-admin-1';
  const OWNER = 'invoice-action-owner-1';
  const today = berlinToday();
  const day = (offset: number) => {
    const date = new Date(`${today}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  };

  function berlinToday(): string {
    const parts = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const value = (type: string) => parts.find((item) => item.type === type)!.value;
    return `${value('year')}-${value('month')}-${value('day')}`;
  }

  const invoke = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const [pathname, search = ''] = path.split('?');
    const event: LambdaEvent = {
      httpMethod: method,
      path: pathname,
      queryStringParameters: Object.fromEntries(new URLSearchParams(search)),
      headers: { 'x-user-id': ADMIN, ...headers },
      body: body === undefined ? null : JSON.stringify(body),
    };
    const response: LambdaResponse = await (await import('../src/handler')).handler(event, {});
    return { status: response.statusCode, body: JSON.parse(response.body || '{}') };
  };
  const put = (table: string, item: Record<string, unknown>) => client.send(new PutCommand({ TableName: table, Item: item }));

  let sequence = 0;
  const key = (label: string) => `invoice-action-${label}-${sequence}-${'k'.repeat(8)}`;

  async function organization() {
    sequence += 1;
    const created = await invoke('POST', '/api/sponsor-crm/organizations', { displayName: `Synthetic Invoice Sponsor ${sequence}` });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    return String(created.body.id);
  }

  async function openDeal(extra: Record<string, unknown> = {}) {
    const organizationId = await organization();
    const created = await invoke('POST', '/api/sponsor-crm/deals', {
      organizationId, status: 'open', productKind: 'one-off', title: `Newsletter package ${sequence}`, amountEur: 5000, owner: OWNER, ...extra,
    });
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    return created.body as { id: string; version: number };
  }

  const deal = async (dealId: string) => (await invoke('GET', `/api/sponsor-crm/deals/${dealId}`)).body as { id: string; version: number };
  const agree = async (dealId: string) => {
    const current = await deal(dealId);
    const updated = await invoke('PUT', `/api/sponsor-crm/deals/${dealId}`, { version: current.version, status: 'agreed', agreementDate: today });
    assert.strictEqual(updated.status, 200, JSON.stringify(updated.body));
  };
  const finance = async (dealId: string) => (await invoke('GET', `/api/sponsor-crm/deals/${dealId}/finance`)).body as { finance?: { version: number } };
  const financeWrite = async (dealId: string, method: string, action: string, body: Record<string, unknown>, label: string) => {
    const current = await deal(dealId);
    const projection = await finance(dealId);
    const response = await invoke(method, `/api/sponsor-crm/deals/${dealId}/finance${action ? `/${action}` : ''}`, {
      dealVersion: current.version, expectedVersion: projection.finance?.version ?? 0, ...body,
    }, { 'idempotency-key': key(label) });
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const classify = (dealId: string, extra: Record<string, unknown> = {}) => financeWrite(dealId, 'PUT', '', {
    invoiceRequirement: 'required', amountDue: '5000', currency: 'EUR', taxMode: 'included', ...extra,
  }, `classify-${JSON.stringify(extra).length}`);

  /** What the Active queue reads: open Tasks due today or earlier, not waiting. */
  const activeQueue = async (): Promise<Task[]> => {
    const lanes = await Promise.all([
      invoke('GET', `/api/tasks?date=${today}`),
      invoke('GET', '/api/tasks?status=todo'),
    ]);
    for (const lane of lanes) assert.strictEqual(lane.status, 200, JSON.stringify(lane.body));
    const tasks = new Map<string, Task>();
    for (const lane of lanes) for (const task of lane.body.tasks as Task[]) tasks.set(task.id, task);
    return [...tasks.values()].filter((task) => task.status === 'todo' && task.date <= today && !task.followUpAt && !task.waitingFor);
  };
  /** Every Task about the deal in any status (consistent read), or only those in `status`. */
  const dealTasks = async (dealId: string, status?: string): Promise<Task[]> =>
    (await relatedDealTasks(client, dealId, false)).filter((task) => !status || task.status === status);
  const invoiceActions = async (dealId: string) => (await activeQueue())
    .filter((task) => task.subject?.type === 'sponsor-deal' && task.subject.id === dealId && isInvoiceTask(task));
  const task = async (id: string) => (await client.send(new GetCommand({ TableName: TABLE_TASKS, Key: { PK: `TASK#${id}`, SK: `TASK#${id}` }, ConsistentRead: true }))).Item as Task;

  before(async () => {
    if (!process.env.DYNAMODB_ENDPOINT?.startsWith('http://127.0.0.1:')) throw new Error('Run through the DynamoDB Local transaction gate');
    client = await getClient();
    await createTables(client);
    process.env.IS_LOCAL = 'true';
    process.env.SPONSOR_FINANCE_ENABLED = 'true';
    await put(TABLE_USERS, { PK: `USER#${ADMIN}`, SK: `USER#${ADMIN}`, id: ADMIN, role: 'admin', disabled: false });
    await put(TABLE_USERS, { PK: `USER#${OWNER}`, SK: `USER#${OWNER}`, id: OWNER, role: 'operator', disabled: false });
  });

  after(async () => {
    client.destroy();
    delete process.env.IS_LOCAL;
    delete process.env.SPONSOR_FINANCE_ENABLED;
  });

  it('puts exactly one invoice action in Active the moment the deal is agreed, and keeps it single across retries and deliverables', async () => {
    const { id: dealId } = await openDeal();
    assert.deepStrictEqual(await invoiceActions(dealId), [], 'an open (unconfirmed) deal owes no invoice yet');
    await agree(dealId);
    const [action, ...extra] = await invoiceActions(dealId);
    assert.ok(action, 'the agreed deal has its invoice action in Active immediately');
    assert.deepStrictEqual(extra, []);
    assert.strictEqual(action.date, today);
    assert.strictEqual(action.status, 'todo');
    assert.strictEqual(action.source, INVOICE_TASK_SOURCE);
    assert.deepStrictEqual(action.tags, [INVOICE_TASK_TAG]);
    assert.strictEqual(action.assigneeId, OWNER, 'the deal owner owns the invoice action');
    assert.strictEqual(action.instructionDocId, INVOICE_TASK_INSTRUCTION_DOC_ID);
    assert.match(action.description, /^Request billing details and issue the invoice for Synthetic Invoice Sponsor \d+ — Newsletter package \d+\./);
    assert.match(action.description, /Record invoice terms for 5000 EUR in Finance/);

    // Three booked deliverables, further deal edits, a duplicate route retry and racing syncs: still one.
    for (const position of ['primary', 'secondary', 'main']) {
      const deliverable = await invoke('POST', '/api/sponsor-crm/deliverables', { dealId, channel: 'main', title: `Slot ${position}`, plannedPublicationDate: day(10) });
      assert.strictEqual(deliverable.status, 201, JSON.stringify(deliverable.body));
    }
    const current = await deal(dealId);
    assert.strictEqual((await invoke('PUT', `/api/sponsor-crm/deals/${dealId}`, { version: current.version, title: `Newsletter package ${sequence}` })).status, 200);
    await Promise.all([1, 2, 3, 4].map(() => syncDealInvoiceTask(client, dealId)));
    const after = await dealTasks(dealId);
    assert.equal(after.length, 9, 'five finance Tasks, three publication Tasks and one SoW prerequisite');
    assert.equal(after.filter((item) => item.id === sowTaskId(dealId)).length, 1);
    assert.deepStrictEqual(after.filter(isInvoiceTask).map((item) => item.id), [action.id]);
  });

  it('shows billing prerequisites apart from payment and refreshes them when billing details arrive', async () => {
    const { id: dealId } = await openDeal();
    await agree(dealId);
    await classify(dealId);
    await financeWrite(dealId, 'PUT', 'follow-through', { waitingOn: { party: 'sponsor', reason: 'billing-details', since: today, note: 'AP contact asked' } }, 'waiting');
    let [action] = await invoiceActions(dealId);
    assert.ok(action, 'waiting on the sponsor keeps the action in Active, not Waiting');
    assert.match(action.description, /Billing prerequisites: amount 5000 EUR, tax included; waiting on sponsor for billing details since \d{4}-\d{2}-\d{2} \(AP contact asked\)/);
    assert.doesNotMatch(action.description, /outstanding|overdue|paid/i, 'payment state is not mixed into the billing prerequisites');

    await financeWrite(dealId, 'PUT', 'follow-through', {
      waitingOn: null, evidence: [{ kind: 'email', ref: 'synthetic-billing-details-1', label: 'Billing details received' }],
    }, 'received');
    [action] = await invoiceActions(dealId);
    assert.match(action.description, /billing details: no open blocker, 1 evidence item on file/);
    assert.doesNotMatch(action.description, /waiting on sponsor/);
  });

  it('separates issuing, sending, payment checking and the work after payment', async () => {
    const { id: dealId } = await openDeal();
    await agree(dealId);
    await classify(dealId);
    const ids = (await readDealFinanceWorkflow(client, dealId))!.followUpTaskIds!;
    await financeWrite(dealId, 'POST', 'issue', { invoiceNumber: 'SYN-INV-1', issuedOn: today, dueOn: day(30) }, 'issue');
    assert.equal((await task(ids['issue-invoice'])).status, 'done');
    assert.equal((await task(ids['send-invoice'])).status, 'todo');
    assert.equal((await task(ids['check-payment'])).date, day(30));
    assert.equal((await task(ids['confirm-receipt'])).status, 'waiting');

    await financeWrite(dealId, 'POST', 'issue', { invoiceNumber: 'SYN-INV-1', issuedOn: today, dueOn: day(30), sentOn: today }, 'sent');
    assert.equal((await task(ids['send-invoice'])).status, 'done');
    await financeWrite(dealId, 'POST', 'recorded-payments', {
      receivedOn: today, amount: '5000', currency: 'EUR', method: 'bank-report',
    }, 'reported-payment');
    assert.equal((await task(ids['check-payment'])).status, 'todo');
    assert.equal((await task(ids['confirm-receipt'])).status, 'waiting');
    const reports = (await invoke('GET', `/api/sponsor-crm/deals/${dealId}/finance`)).body.payments;
    await financeWrite(dealId, 'POST', 'receipts', {
      receivedOn: today, amount: '5000', currency: 'EUR', reference: 'synthetic-bank-statement',
      counterparty: 'Synthetic Sponsor', replacesPaymentId: reports[0].id,
    }, 'verified-payment');
    assert.equal((await task(ids['check-payment'])).status, 'done');
    for (const step of ['confirm-receipt', 'book-fees'] as const) {
      assert.equal((await task(ids[step])).status, 'todo');
      assert.equal((await task(ids[step])).date, today);
    }
    await syncDealInvoiceTask(client, dealId);
    assert.equal((await dealTasks(dealId)).filter((item) => Object.values(ids).includes(item.id)).length, 5);
  });

  it('skips the scheduled tasks when classified as not requiring an invoice', async () => {
    const { id } = await openDeal();
    await classify(id, { invoiceRequirement: 'not-required' });
    await agree(id);
    assert.equal((await dealTasks(id, 'skipped')).length, 5);
    assert.deepEqual((await dealTasks(id, 'todo')).map(({ id: taskId }) => taskId), [sowTaskId(id)]);
  });

  it('links legacy invoice work at stage change without rewriting it', async () => {
    const organizationId = await organization();
    const { item: { id: dealId } } = await createCrmRecord(client, 'deal', {
      organizationId, status: 'open', active: true, amountEur: 5000,
    });
    const manual = await invoke('POST', '/api/tasks', {
      description: 'Issue and send the €5,000 synthetic newsletter package invoice', date: day(2),
      subject: { type: 'sponsor-deal', id: dealId }, assigneeId: ADMIN,
    });
    assert.strictEqual(manual.status, 201, JSON.stringify(manual.body));
    const unrelated = await invoke('POST', '/api/tasks', {
      description: 'Vendor setup: await marketing operations confirmation and invoice instructions', date: day(-1),
      subject: { type: 'sponsor-deal', id: dealId },
    });
    assert.strictEqual(unrelated.status, 201, JSON.stringify(unrelated.body));
    const original = await task(manual.body.id);
    await agree(dealId);
    const workflow = (await readDealFinanceWorkflow(client, dealId))!;
    assert.strictEqual(workflow.followUpTaskIds?.['issue-invoice'], original.id);
    assert.deepStrictEqual(await task(original.id), original);
    const vendor = await task(unrelated.body.id);
    assert.ok(!vendor.tags?.includes(INVOICE_TASK_TAG), 'a prerequisite Task about invoicing is not taken over');
    assert.strictEqual(vendor.description, 'Vendor setup: await marketing operations confirmation and invoice instructions');
    assert.strictEqual((await dealTasks(dealId)).filter(({ id }) => id !== sowTaskId(dealId)).length, 6);

    // The classified deal already has a send-invoice step that Finance can surface.
    await classify(dealId);
    assert.deepStrictEqual(await task(original.id), original);
    const current = await deal(dealId);
    const projection = await finance(dealId);
    const followUp = await invoke('POST', `/api/sponsor-crm/deals/${dealId}/finance/follow-up`, {
      dealVersion: current.version, expectedVersion: projection.finance!.version,
    }, { 'idempotency-key': key('follow-up') });
    assert.strictEqual(followUp.status, 409, JSON.stringify(followUp.body));
    assert.strictEqual(followUp.body.taskId, (await readDealFinanceWorkflow(client, dealId))!.followUpTaskIds!['send-invoice']);
  });

  it('creates a single set in concurrent idempotent deal creates', async () => {
    const organizationId = await organization();
    const input = {
      organizationId, status: 'agreed', productKind: 'one-off', title: 'Synthetic race',
      amountEur: 900, agreementDate: today, sourceKey: 'sponsor-invoice-action-test-race',
    };
    const raced = await Promise.all([1, 2, 3].map(() => createDealAtomic(client, input, ADMIN)));
    assert.equal(raced.filter(({ duplicate }) => !duplicate).length, 1);
    const id = raced[0].item.id;
    assert.equal(new Set(raced.map(({ item }) => item.id)).size, 1);
    const tasks = await dealTasks(id);
    assert.equal(tasks.length, 6);
    assert.equal(tasks.filter(({ id: taskId }) => taskId === sowTaskId(id)).length, 1);
  });

  it('enrolls a historical agreed deal once and leaves its existing invoice claim intact', async () => {
    const organizationId = await organization();
    const { item: legacy } = await createCrmRecord(client, 'deal', {
      organizationId, status: 'agreed', active: true, title: 'Synthetic backlog', amountEur: 1200, agreementDate: '2026-01-10',
    });
    const action = await syncDealInvoiceTask(client, legacy.id, { today, actorId: ADMIN });
    assert.equal(action.outcome, 'created');
    const stored = (await getCrmRecord(client, 'deal', legacy.id))!;
    assert.ok(await reconcileDealFinanceFollowUps(client, stored, { actorId: ADMIN }) > 0);
    assert.equal(await reconcileDealFinanceFollowUps(client, stored, { actorId: ADMIN }), 0);
    const claim = await readDealFinanceWorkflow(client, legacy.id);
    assert.equal(claim?.taskId, action.taskId);
    assert.equal((await dealTasks(legacy.id)).length, 5);
    const sweep = await evaluateSponsorFinanceAlerts(client, today);
    assert.equal(sweep.invoiceTaskFailures, 0);
    assert.equal((await dealTasks(legacy.id)).length, 5);
  });

  it('classifies the first finance state of a fresh sourceKey deal agreed on creation, leaving unknown tax unknown', async () => {
    const organizationId = await organization();
    const contact = await invoke('POST', '/api/sponsor-crm/contacts', { organizationId, name: 'Synthetic Contact', emails: [`c${sequence}@example.invalid`] });
    assert.strictEqual(contact.status, 201, JSON.stringify(contact.body));
    const created = await invoke('POST', '/api/sponsor-crm/deals', {
      organizationId, contactId: contact.body.id, status: 'agreed', productKind: 'one-off', title: 'Synthetic sourceKey deal', amountEur: 500,
      scope: 'One sponsored post. Billing instructions require verification.',
      sourceKey: `email:synthetic${sequence}:classify-${Date.now()}`,
    });
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const dealId = String(created.body.id);
    assert.strictEqual(created.body.version, 1);
    const [action] = await invoiceActions(dealId);
    assert.ok(action, 'creation projects the invoice action');
    const request = {
      dealVersion: 1, expectedVersion: 0, invoiceRequirement: 'required', amountDue: '500', currency: 'EUR', taxMode: 'unknown',
    };
    // A JSON-number amount used to surface as 409 "Finance state changed"; it is a 400 and writes nothing.
    const numeric = await invoke('PUT', `/api/sponsor-crm/deals/${dealId}/finance`, { ...request, amountDue: 500 }, { 'idempotency-key': key('numeric-classify') });
    assert.strictEqual(numeric.status, 400, JSON.stringify(numeric.body));
    assert.match(numeric.body.error, /decimal strings/);
    assert.strictEqual((await finance(dealId)).finance, undefined);
    // The optimistic checks still hold: a stale expectedVersion is a conflict.
    const stale = await invoke('PUT', `/api/sponsor-crm/deals/${dealId}/finance`, { ...request, expectedVersion: 3 }, { 'idempotency-key': key('stale-classify') });
    assert.strictEqual(stale.status, 409, JSON.stringify(stale.body));
    const headers = { 'idempotency-key': key('first-classify') };
    const first = await invoke('PUT', `/api/sponsor-crm/deals/${dealId}/finance`, request, headers);
    assert.strictEqual(first.status, 200, JSON.stringify(first.body));
    assert.strictEqual(first.body.projection.finance.taxMode, 'unknown');
    const replay = await invoke('PUT', `/api/sponsor-crm/deals/${dealId}/finance`, request, headers);
    assert.strictEqual(replay.status, 200, JSON.stringify(replay.body));
    assert.deepStrictEqual((await dealTasks(dealId)).filter(isInvoiceTask).map((item) => item.id), [action.id]);
  });
});
