import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { berlinDaysBefore } from '../src/crmWorkspace/berlin';
import { listCompanies } from '../src/crmWorkspace/directory';
import { listAllSponsorDocSummaries } from '../src/db/sponsorDocs';
import { financeLedger, financePaymentRows } from '../src/sponsorFinance/ledger';
import { sponsorPipeline } from '../src/sponsorCrm/pipeline';
import { templateLink } from './helpers/cardTemplate';
import { TABLE_ARTIFACTS, TABLE_CALENDAR, TABLE_CARDS, TABLE_SPONSOR_CRM, TABLE_TASKS } from '../src/db/tableNames';

const today = '2027-01-02';
const now = today + 'T12:00:00Z';
const record = (id: string, fields: Record<string, unknown> = {}) => ({ id, version: 1, updatedAt: now, createdAt: now, ...fields });
const deal = record('deal', { status: 'agreed', organizationId: 'company' });
const company = record('company', { displayName: 'Synthetic Company' });
const task = record('task', { date: today, taskHistory: [], status: 'todo', subject: { type: 'sponsor-deal', id: deal.id } });
const adopted = record('adopted-task', {
  date: today, taskHistory: [], status: 'waiting', cardId: 'adoption-card',
  adoptedSponsorDealId: deal.id, followUpAt: '2027-01-01', waitingFor: 'review', description: 'Synthetic follow-up',
});
const state = {
  recordType: 'sponsor-finance', dealId: deal.id, issuedOn: '2026-12-01',
  amountDue: '100.00', currency: 'EUR', invoiceRequirement: 'required', paymentLinkIds: [], dueOn: '2026-12-31',
};
const backlogPages = Array.from({ length: 30 }, (_, index) => berlinDaysBefore(today, 115 - index * 5));
const docs = Array.from({ length: 60 }, (_, index) => record('doc-' + index, {
  cardId: 'card-' + index, title: 'Synthetic stored title', publicationDate: today, template: 'webinar',
}));
const card = { id: 'card', title: 'Synthetic event', anchorDate: today, ...templateLink(), status: 'active', stage: 'preparation', taskCount: 0, openTaskCount: 0, version: 1 };
const holds = docs.map(({ id }, index) => ({ id: 'hold-' + index, documentUrl: '/synthetic/' + id + '/', status: 'confirmed', version: 2 }));
// Guard the URLs against incidental substring matches with the longer ids.
docs.forEach((doc) => { doc.id += '/'; });

function profileClient(currentHolds = holds) {
  const calls = new Map<string, number>();
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, any> }) {
      const { TableName: table, ExpressionAttributeValues: values, ExclusiveStartKey: cursor, Key } = command.input;
      const name = command.constructor.name;
      const key = table + '/' + name;
      calls.set(key, (calls.get(key) || 0) + 1);
      await delay(12);
      if (table === TABLE_SPONSOR_CRM) {
        const items: Record<string, unknown[]> = { DEAL: [deal], ORGANIZATION: [company], SPONSOR_FINANCE: [state] };
        return { Items: items[values[':type']] || [] };
      }
      if (table === TABLE_TASKS) {
        const page = cursor?.page || 0;
        if (name === 'ScanCommand') {
          return page < 6 ? { LastEvaluatedKey: { page: page + 1 } } : {};
        }
        const project = (row: typeof task | typeof adopted) => Object.fromEntries(
          Object.entries(row).filter(([field]) => !command.input.ProjectionExpression || command.input.ProjectionExpression
            .split(', ').some((name: string) => (command.input.ExpressionAttributeNames?.[name] || name) === field)),
        );
        if (values[':status'] === 'waiting') return { Items: [project(adopted)] };
        const position = cursor === undefined ? 0 : cursor.position + 1;
        const date = backlogPages[position];
        return {
          Items: date === task.date ? [project(task)] : [],
          ...(position + 1 < backlogPages.length ? { LastEvaluatedKey: { date, position } } : {}),
        };
      }
      if (table === TABLE_ARTIFACTS) {
        assert.equal(command.input.FilterExpression, 'begins_with(#dataopsPartition, :prefix)');
        return { Items: command.input.Segment === 0 ? docs : [] };
      }
      if (table === TABLE_CARDS) return { Item: { ...card, id: Key.PK.slice(5) } };
      if (table === TABLE_CALENDAR) {
        if (!cursor) return { LastEvaluatedKey: { page: 1 } };
        return { Items: currentHolds };
      }
      throw new Error('Unexpected storage request');
    },
  };
  return { client: client as unknown as DynamoDBDocumentClient, calls };
}

it('profiles CRM read paths and preserves their synthetic responses', async (t) => {
  const previous = process.env.SPONSOR_FINANCE_ENABLED;
  process.env.SPONSOR_FINANCE_ENABLED = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.SPONSOR_FINANCE_ENABLED;
    else process.env.SPONSOR_FINANCE_ENABLED = previous;
  });
  const measure = async <T>(name: string, run: (client: DynamoDBDocumentClient) => Promise<T>) => {
    const { client, calls } = profileClient();
    const start = performance.now();
    const result = await run(client);
    t.diagnostic(name + ' ' + (performance.now() - start).toFixed(1) + ' ms ' + JSON.stringify(Object.fromEntries(calls)));
    return { result, calls };
  };

  const { result: pipeline, calls: pipelineCalls } = await measure('pipeline', (client) => sponsorPipeline(client, { view: 'all' }, today));
  assert.equal(pipeline.items[0]?.nextTask?.id, adopted.id);
  assert.equal(pipeline.items[0]?.nextTask?.date, adopted.followUpAt);
  assert.equal(pipeline.items[0]?.nextTask?.description, adopted.description);
  assert.equal(pipeline.items[0]?.money, 'overdue');
  assert.equal(pipeline.items[0]?.stage, 'invoiced');
  assert.equal(pipelineCalls.get(TABLE_TASKS + '/ScanCommand') ?? 0, 0);
  assert.equal(pipelineCalls.get(TABLE_TASKS + '/QueryCommand'), 31, 'drains the two status partitions');

  const { result: companies, calls: companyCalls } = await measure('companies', (client) => listCompanies(client, { today }));
  assert.equal(companies.status, 200);
  assert.equal((companies.body as { items: { id: string }[] }).items[0]?.id, company.id);
  assert.equal(companyCalls.get(TABLE_TASKS + '/ScanCommand') ?? 0, 0);

  const { result: summaries, calls: docsCalls } = await measure('docs', listAllSponsorDocSummaries);
  assert.deepEqual(summaries.map(({ id }) => id), docs.map(({ id }) => id));
  assert.deepEqual(summaries.map((doc) => doc.eventMetadata?.holdId), holds.map(({ id }) => id));
  assert.equal(docsCalls.get(TABLE_CALENDAR + '/ScanCommand'), 2);
  const updatedHolds = holds.map((hold) => ({ ...hold, status: 'released', version: hold.version + 1 }));
  const refreshed = await listAllSponsorDocSummaries(profileClient(updatedHolds).client);
  assert.ok(refreshed.every((doc) => doc.eventMetadata?.state === 'released' && doc.eventMetadata.version === 3));

  const full = await financeLedger(profileClient().client, today);
  const { result: paymentRows, calls: paymentCalls } = await measure('payment rows', (client) => financePaymentRows(client, today));
  assert.deepEqual(paymentRows, full.rows.map(({ followUp, ...row }) => row));
  assert.equal(paymentCalls.get(TABLE_TASKS + '/ScanCommand') ?? 0, 0);
});
