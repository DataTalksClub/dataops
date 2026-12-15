import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getCardConsistent } from '../src/db/cards';
import { getClient } from '../src/db/client';
import { createCrmRecord } from '../src/db/sponsorCrm';
import { TABLE_SPONSOR_CRM } from '../src/db/tableNames';
import { createTask, getTaskConsistent } from '../src/db/tasks';
import { createTemplate } from '../src/db/templates';
import { createUserWithId } from '../src/db/users';
import { handler } from '../src/handler';
import { deliverableTaskId } from '../src/sponsorCrm/dealFollowUps';
import { SOW_SOP_ID } from '../src/sponsorCrm/dealSowGate';
import { financeKey } from '../src/sponsorFinance/core';
import { invoiceTaskId } from '../src/sponsorFinance/invoiceTask';

const ADMIN = '00000000-0000-0000-0000-0000000000a1';
const OPERATOR = '00000000-0000-0000-0000-0000000000a2';
const DATE = '2026-10-12';
const templateId = 'historical-sponsored-post-test';
const json = (response: { body: string }) => JSON.parse(response.body);
const url = (dealId: string) => `/api/sponsor-crm/deals/${dealId}/adopt-sponsor-post`;
const invoke = (method: string, path: string, body?: unknown, actor = ADMIN, queryStringParameters?: Record<string, string>) =>
  handler({ httpMethod: method, path, headers: { 'x-user-id': actor }, queryStringParameters,
    body: body === undefined ? null : JSON.stringify(body) }, {});
const taskDefinition = (refId: string, extra = {}) => ({ refId, description: refId, offsetDays: 0, ...extra });
const proofRequirement = { type: 'url', required: true, label: 'Proof' };

describe('historical sponsor-post adoption', () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    client = await getClient(await startLocal());
    await createTables(client);
    await createUserWithId(client, ADMIN, { name: 'Admin', email: 'admin@example.test', role: 'admin' });
    await createUserWithId(client, OPERATOR, { name: 'Operator', email: 'operator@example.test', role: 'operator' });
    await createTemplate(client, {
      name: 'Synthetic sponsored post', type: 'sponsor-post',
      countFields: [{ id: 'posts', label: 'Posts', default: 1, min: 1, max: 10 }],
      taskDefinitions: [
        taskDefinition('sow-signed', { proofRequirement }),
        taskDefinition('finom-invoice'),
        taskDefinition('payment-confirmation'),
        taskDefinition('publish-after-sow', { repeat: { countField: 'posts' }, dependsOn: ['sow-signed'], proofRequirement }),
        taskDefinition('publish-after-payment', { repeat: { countField: 'posts' }, dependsOn: ['payment-confirmation'], proofRequirement }),
        taskDefinition('proof-after-sow', { repeat: { countField: 'posts' }, dependsOn: ['publish-after-sow'] }),
      ],
    }, templateId);
  });
  after(stopLocal);

  async function fixture(timing?: string, published = false) {
    const { item: company } = await createCrmRecord(client, 'organization', { displayName: 'Fixture Sponsor' });
    const { item: deal } = await createCrmRecord(client, 'deal', {
      organizationId: company.id, title: 'Fixture social post', status: 'agreed',
      ...(timing ? { paymentTiming: timing } : {}),
    });
    const { item: delivery } = await createCrmRecord(client, 'deliverable', {
      dealId: deal.id, organizationId: company.id, channel: 'social', contentType: 'X post',
      plannedPublicationDate: DATE, ...(published ? { publishedAt: DATE, artifactUrls: ['https://example.test/live'] } : {}),
    });
    return { deal, delivery, subject: { type: 'sponsor-deal', id: deal.id } };
  }

  it('previews exact IDs, honors the SoW prerequisite and performs no writes', async () => {
    const { deal, delivery, subject } = await fixture('pay-after-publish');
    const sow = await createTask(client, { description: 'Existing signed SoW Task', status: 'todo', date: DATE, subject, instructionDocId: SOW_SOP_ID });
    const invoice = await createTask(client, { id: invoiceTaskId(deal.id), description: 'Original invoice work', status: 'done',
      date: DATE, subject, link: 'https://example.test/original', comment: 'Original invoice proof' });
    const publish = await createTask(client, { id: deliverableTaskId(delivery.id), description: 'Publish on X', status: 'todo',
      date: DATE, subject, dependsOn: [sow.id], instructionDocId: SOW_SOP_ID });
    const financeKeyValue = financeKey(deal.id);
    const financeRow = { PK: financeKeyValue, SK: financeKeyValue, id: financeKeyValue, dealId: deal.id,
      version: 3, recordType: 'sponsor-finance', invoiceLinkId: 'original-invoice-link',
      paymentLinkIds: [], recordedPaymentIds: [], paymentFollowUpTaskIds: [] };
    await client.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: financeRow }));
    assert.equal((await invoke('POST', url(deal.id), {}, OPERATOR)).statusCode, 403);

    const dryRun = await invoke('POST', url(deal.id), {});
    assert.equal(dryRun.statusCode, 200, dryRun.body);
    const plan = json(dryRun);
    assert.deepEqual(plan.blockers, []);
    assert.deepEqual(plan.tasks.find((task: any) => task.id === publish.id).dependsOn, [sow.id]);
    assert.equal(plan.gateTaskId, sow.id);
    assert.equal(plan.createdTaskCount, 0);
    assert.equal(plan.finance.invoiceLinkId, 'original-invoice-link');
    assert.equal(await getCardConsistent(client, plan.cardId), null);
    assert.deepEqual(await getTaskConsistent(client, invoice.id), invoice);

    assert.equal(plan.applyAvailable, false);
    assert.deepEqual(await getTaskConsistent(client, publish.id), publish);
    assert.equal((await invoke('POST', url(deal.id), { reviewToken: 'b'.repeat(64) })).statusCode, 400);
    assert.equal(await getCardConsistent(client, plan.cardId), null);
  });
});
