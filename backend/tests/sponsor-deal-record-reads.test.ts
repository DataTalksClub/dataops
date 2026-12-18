/**
 * Opening one deal costs that deal.
 *
 * The deal page asks for the deal, its company, its Pipeline row and its
 * activity. Each of those reads the deal's own records by key or by a query
 * scoped to it: never the list of every organization, contact, deal,
 * deliverable or finance state, and never the open backlog of every Task.
 * The scoped answers are the ones the lists give for the same deal.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BatchGetCommand, PutCommand, QueryCommand, ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import { ENTITY_TYPE_INDEX } from '../src/db/sponsorCrmTypeIndex';
import { TABLE_SPONSOR_CRM, TABLE_TASKS } from '../src/db/tableNames';
import { createUserWithId } from '../src/db/users';
import { setDefaultAssignee } from '../src/db/workspaceSettings';
import { route } from '../src/router';

const USER_ID = '00000000-0000-0000-0000-00000000d0d0';
const TODAY = '2026-11-20';

describe('one deal is read by reads scoped to that deal', () => {
  let client: DynamoDBDocumentClient;
  let previousFinance: string | undefined;
  let orgId = '', dealId = '', otherDealId = '', contactId = '', taskId = '';
  // Open Tasks about a neighbouring deal, another company's deal and nothing at all.
  const foreignTaskIds: string[] = [];
  const ownTasksOnly = (ids: string[]) => {
    assert.ok(ids.includes(taskId), 'the deal\'s own Task is listed');
    assert.deepEqual(ids.filter((id) => foreignTaskIds.includes(id)), [], 'no other record\'s Task is listed');
  };

  const call = async (via: DynamoDBDocumentClient, method: string, path: string, body?: unknown) => {
    const url = new URL(path, 'http://deal-record.test');
    const response = await route({
      httpMethod: method, path: url.pathname, headers: {},
      queryStringParameters: Object.fromEntries(url.searchParams),
      body: body === undefined ? null : JSON.stringify(body),
    }, via);
    return { status: response.statusCode, body: JSON.parse(response.body) };
  };

  /** Records every read as "whole" (a type list, a status backlog) or leaves it scoped. */
  function observed() {
    const whole: string[] = [];
    const taskScans: Array<Record<string, any>> = [];
    const via = { send: async (command: any) => {
      const input = command.input || {};
      if (command instanceof QueryCommand && input.IndexName === ENTITY_TYPE_INDEX && !input.FilterExpression) {
        whole.push(`every ${input.ExpressionAttributeValues[':type']}`);
      }
      if (command instanceof QueryCommand && input.TableName === TABLE_TASKS && input.IndexName === 'GSI-Status') {
        whole.push(`every ${input.ExpressionAttributeValues[':status']} Task`);
      }
      // The portal's role may batch-read the bookkeeping and Task tables, not the CRM table.
      if (command instanceof BatchGetCommand && input.RequestItems?.[TABLE_SPONSOR_CRM]) whole.push('batch read of the CRM table');
      if (command instanceof ScanCommand) {
        if (input.TableName === TABLE_TASKS && String(input.FilterExpression).includes('subject.id = :id0')) taskScans.push(input);
        else whole.push(`scan of ${input.TableName}`);
      }
      return client.send(command);
    } } as unknown as DynamoDBDocumentClient;
    return { via, whole, taskScans };
  }

  before(async () => {
    previousFinance = process.env.SPONSOR_FINANCE_ENABLED;
    process.env.SPONSOR_FINANCE_ENABLED = 'true';
    client = await getClient(await startLocal());
    await createTables(client);
    await createUserWithId(client, USER_ID, { name: 'Deal Fixture', email: 'deal-fixture@example.test', role: 'admin' });
    await setDefaultAssignee(client, { defaultAssigneeId: USER_ID, expectedVersion: 0 });

    const org = (await call(client, 'POST', '/api/sponsor-crm/organizations', {
      displayName: 'Synthetic Scoped Sponsor', domain: 'scoped-sponsor.example', sourceKey: 'scoped-org',
    })).body;
    orgId = org.id;
    contactId = (await call(client, 'POST', '/api/sponsor-crm/contacts', {
      organizationId: orgId, name: 'Synthetic Scoped Person', emails: ['person@scoped-sponsor.example'], primary: true,
    })).body.id;
    dealId = (await call(client, 'POST', '/api/sponsor-crm/deals', {
      organizationId: orgId, status: 'agreed', title: 'Scoped deal', amountEur: 1200, sourceKey: 'scoped-deal',
    })).body.id;
    otherDealId = (await call(client, 'POST', '/api/sponsor-crm/deals', {
      organizationId: orgId, status: 'open', title: 'Neighbour deal', sourceKey: 'scoped-deal-other',
    })).body.id;
    // A second company with its own deal, contact and Task: none of it belongs on the page.
    const stranger = (await call(client, 'POST', '/api/sponsor-crm/organizations', {
      displayName: 'Synthetic Other Sponsor', domain: 'other-sponsor.example', sourceKey: 'scoped-org-2',
    })).body;
    const strangerDeal = (await call(client, 'POST', '/api/sponsor-crm/deals', {
      organizationId: stranger.id, status: 'open', sourceKey: 'scoped-deal-3',
    })).body;

    taskId = (await call(client, 'POST', '/api/tasks', {
      description: 'Send the scoped invoice', date: '2026-11-18', subject: { type: 'sponsor-deal', id: dealId },
    })).body.id;
    for (const body of [
      { description: 'Neighbour follow-up', date: '2026-11-10', subject: { type: 'sponsor-deal', id: otherDealId } },
      { description: 'Stranger follow-up', date: '2026-11-11', subject: { type: 'sponsor-deal', id: strangerDeal.id } },
      { description: 'Unrelated open work', date: '2026-11-12' },
    ]) foreignTaskIds.push((await call(client, 'POST', '/api/tasks', body)).body.id);

    // An issued invoice past its due date, so the money facts are not the empty default.
    await client.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: {
      PK: `SPONSOR_FINANCE#${dealId}`, SK: `SPONSOR_FINANCE#${dealId}`, recordType: 'sponsor-finance', dealId,
      invoiceRequirement: 'required', amountDue: '1200.00', currency: 'EUR', invoiceNumber: 'SYN-2026-001',
      issuedOn: '2026-10-01', sentOn: '2026-10-01', dueOn: '2026-10-31',
      paymentLinkIds: [], recordedPaymentIds: [`SPONSOR_FINANCE_PAYMENT#${dealId}#synthetic-payment`], version: 1,
      createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    } }));
    // A payment reported before its bookkeeping row exists: read by its key for the one deal.
    await client.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: {
      PK: `SPONSOR_FINANCE_PAYMENT#${dealId}#synthetic-payment`, SK: `SPONSOR_FINANCE_PAYMENT#${dealId}#synthetic-payment`,
      id: `SPONSOR_FINANCE_PAYMENT#${dealId}#synthetic-payment`, recordType: 'sponsor-finance-payment', dealId, paymentId: 'synthetic-payment',
      receivedOn: '2026-11-05', amount: '400.00', currency: 'EUR', method: 'bank-transfer', actorId: USER_ID, financeVersion: 1,
      createdAt: '2026-11-05T00:00:00.000Z',
    } }));
  });

  after(async () => {
    if (previousFinance === undefined) delete process.env.SPONSOR_FINANCE_ENABLED;
    else process.env.SPONSOR_FINANCE_ENABLED = previousFinance;
    await stopLocal();
  });

  it('the deal itself: same facts as the list gives it, from scoped reads', async () => {
    const { via, whole, taskScans } = observed();
    const one = await call(via, 'GET', `/api/sponsor-crm/deals/${dealId}?today=${TODAY}`);
    assert.equal(one.status, 200);
    assert.deepEqual(whole, [], 'no list of a whole type and no backlog of every open Task');
    assert.ok(taskScans.length > 0 && taskScans.every((scan) =>
      scan.ExpressionAttributeValues[':id0'] === dealId && scan.TotalSegments > 1));
    assert.equal(new Set(taskScans.map((scan) => scan.Segment)).size, taskScans.length, 'the deal\'s Tasks are read once, for the open Tasks and the money facts together');

    const listed = (await call(client, 'GET', `/api/sponsor-crm/deals?organizationId=${orgId}&today=${TODAY}`)).body.items
      .find((item: any) => item.id === dealId);
    assert.deepEqual(one.body, listed);
    assert.equal(one.body.money, 'overdue');
    assert.equal(one.body.finance.invoiceNumber, 'SYN-2026-001');
    ownTasksOnly(one.body.openTasks.map((task: any) => task.id));
  });

  it('the deal\'s Pipeline row: same row as the Pipeline shows, from scoped reads', async () => {
    const { via, whole } = observed();
    const one = await call(via, 'GET', `/api/sponsor-crm/pipeline?view=all&dealId=${dealId}&limit=1&today=${TODAY}`);
    assert.equal(one.status, 200);
    assert.deepEqual(whole, []);
    const listed = (await call(client, 'GET', `/api/sponsor-crm/pipeline?view=all&limit=100&today=${TODAY}`)).body.items
      .find((item: any) => item.id === dealId);
    assert.deepEqual(one.body.items, [listed]);
    assert.equal(listed.stage, 'invoiced');
    assert.ok(listed.nextTask);
    assert.equal(listed.primaryContact.id, contactId);
    assert.equal(one.body.total, 1);
  });

  it('the deal\'s activity: its own open Tasks, without the open backlog', async () => {
    const { via, whole } = observed();
    const activity = await call(via, 'GET', `/api/sponsor-crm/activity/deal/${dealId}?limit=3&today=${TODAY}`);
    assert.equal(activity.status, 200);
    assert.deepEqual(whole, []);
    ownTasksOnly(activity.body.relatedWork.map((work: any) => work.taskId));
    assert.ok(activity.body.items.length > 0);
  });

  it('the deal\'s company is asked for by the deal, so it is read beside the deal', async () => {
    const { via, whole } = observed();
    const company = await call(via, 'GET', `/api/sponsor-crm/directory/deals/${dealId}/company`);
    assert.equal(company.status, 200);
    assert.deepEqual(whole, []);
    assert.deepEqual(company.body, (await call(client, 'GET', `/api/sponsor-crm/directory/companies/${orgId}`)).body);
    assert.equal(company.body.displayName, 'Synthetic Scoped Sponsor');
    assert.equal((await call(client, 'GET', '/api/sponsor-crm/directory/deals/no-such-deal/company')).status, 404);
    assert.equal((await call(client, 'POST', `/api/sponsor-crm/directory/deals/${dealId}/company`, {})).status, 405);
  });

  it('a company\'s and a person\'s activity read the Tasks about that company only', async () => {
    const companyTask = (await call(client, 'POST', '/api/tasks', {
      description: 'Call the scoped sponsor', date: '2026-11-19', subject: { type: 'sponsor-company', id: orgId },
    })).body.id;
    for (const path of [`/api/sponsor-crm/activity/organization/${orgId}`, `/api/sponsor-crm/activity/contact/${contactId}`]) {
      const { via, whole } = observed();
      const activity = await call(via, 'GET', `${path}?limit=3&today=${TODAY}`);
      assert.equal(activity.status, 200);
      assert.deepEqual(whole, [], path);
      assert.deepEqual(activity.body.relatedWork.map((work: any) => work.taskId), [companyTask], path);
    }
  });

  it('the Pipeline list takes only the open Tasks about deals out of storage, not the open backlog', async () => {
    const transferred: string[] = [];
    const filters: unknown[] = [];
    const via = { send: async (command: any) => {
      const result = await client.send(command);
      if (command instanceof QueryCommand && command.input.IndexName === 'GSI-Status') {
        filters.push(command.input.FilterExpression);
        transferred.push(...(result.Items || []).map((item: any) => String(item.id)));
      }
      return result;
    } } as unknown as DynamoDBDocumentClient;
    const list = await call(via, 'GET', `/api/sponsor-crm/pipeline?view=all&limit=100&today=${TODAY}`);
    assert.equal(list.status, 200);
    assert.deepEqual(filters, Array(2).fill('subject.#type = :deal OR attribute_exists(adoptedSponsorDealId)'));
    assert.ok(transferred.includes(taskId));
    // The open Task that is about no deal never leaves storage.
    assert.ok(!transferred.includes(foreignTaskIds[2]));
    assert.ok(list.body.items.find((item: any) => item.id === dealId).nextTask);
  });

  it('the Tasks about one record are listed without reading every Task', async () => {
    const { via, whole } = observed();
    const tasks = await call(via, 'GET', `/api/tasks?subjectType=sponsor-deal&subjectId=${dealId}`);
    assert.equal(tasks.status, 200);
    assert.deepEqual(whole.filter((read) => read.endsWith('Task')), []);
    ownTasksOnly(tasks.body.tasks.map((task: any) => task.id));
  });
});
