import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getCardConsistent } from '../src/db/cards';
import { getClient } from '../src/db/client';
import { createFile, listFilesByTask } from '../src/db/files';
import { createCrmRecord, getCrmRecord } from '../src/db/sponsorCrm';
import { TABLE_BOOKKEEPING, TABLE_SPONSOR_CRM, TABLE_TASKS } from '../src/db/tableNames';
import { createTask, getTaskConsistent, listTasksByCardConsistent, updateTask } from '../src/db/tasks';
import { createTemplate } from '../src/db/templates';
import { createUserWithId } from '../src/db/users';
import { handler } from '../src/handler';
import { deliverableTaskId } from '../src/sponsorCrm/dealFollowUps';
import { SOW_SOP_ID, sowTaskId } from '../src/sponsorCrm/dealSowGate';
import { sponsorPostAdoptionCardId } from '../src/sponsorCrm/adoptedDealTasks';
import { financeKey } from '../src/sponsorFinance/core';
import { invoiceTaskId, invoiceTaskClaimKey } from '../src/sponsorFinance/invoiceTask';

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
    return { company, deal: (await getCrmRecord(client, 'deal', deal.id))!, delivery, subject: { type: 'sponsor-deal', id: deal.id } };
  }

  it('moves exact IDs, retains file proof and the CRM view, and replays without writes', async () => {
    const { deal, delivery, subject } = await fixture('pay-after-publish');
    const sow = await createTask(client, { description: 'Existing signed SoW Task', status: 'todo', date: DATE, subject, instructionDocId: SOW_SOP_ID });
    const invoice = await createTask(client, { id: invoiceTaskId(deal.id), description: 'Original invoice work', status: 'done',
      date: DATE, subject, link: 'https://example.test/original', comment: 'Original invoice proof' });
    const publish = await createTask(client, { id: deliverableTaskId(delivery.id), description: 'Publish on X', status: 'todo',
      date: DATE, subject, dependsOn: [sow.id], instructionDocId: SOW_SOP_ID });
    const file = await createFile(client, { taskId: sow.id, filename: 'original-signed.pdf', contentType: 'application/pdf', size: 20, s3Key: 'fixture/sow' });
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

    const applied = await invoke('POST', url(deal.id), { reviewToken: plan.reviewToken });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.equal(json(applied).outcome, 'adopted');
    const card = (await getCardConsistent(client, plan.cardId))!;
    assert.deepEqual(card.sponsorPostAdoption?.deliverableIds, [delivery.id]);
    assert.equal(card.templateId, templateId);
    assert.equal(card.taskCount, 3);
    assert.equal(card.openTaskCount, 2);
    const tasks = await listTasksByCardConsistent(client, card.id);
    assert.deepEqual(tasks.map((task) => task.id).sort(), [sow.id, invoice.id, publish.id].sort());
    assert(tasks.every((task) => !task.subject && task.adoptedSponsorDealId === deal.id));
    const adoptedInvoice = tasks.find((task) => task.id === invoice.id)!;
    assert.equal(adoptedInvoice.link, invoice.link);
    assert.equal(adoptedInvoice.comment, invoice.comment);
    assert.deepEqual(adoptedInvoice.taskHistory, invoice.taskHistory);
    assert.deepEqual((await listFilesByTask(client, sow.id)).map(({ id }) => id), [file.id]);
    assert.deepEqual(await getCrmRecord(client, 'deal', deal.id), deal);
    assert.deepEqual(await getCrmRecord(client, 'deliverable', delivery.id), delivery);
    assert.deepEqual((await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM,
      Key: { PK: financeKeyValue, SK: financeKeyValue }, ConsistentRead: true }))).Item?.invoiceLinkId, financeRow.invoiceLinkId);

    const replay = await invoke('POST', url(deal.id), { reviewToken: plan.reviewToken });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(json(replay).outcome, 'already-adopted');
    assert.deepEqual(await getCardConsistent(client, card.id), card);
    assert.equal((await getTaskConsistent(client, invoice.id))?.version, invoice.version + 1);
    const crmTasks = await invoke('GET', '/api/tasks', undefined, ADMIN, { subjectType: 'sponsor-deal', subjectId: deal.id });
    assert.deepEqual(json(crmTasks).tasks.map((task: any) => task.id).sort(), tasks.map((task) => task.id).sort());

    const markPublished = await invoke('PUT', `/api/tasks/${publish.id}`, {
      expectedVersion: publish.version + 1, status: 'done', link: 'https://example.test/post',
    });
    assert.equal(markPublished.statusCode, 409, markPublished.body);
    const skip = await invoke('POST', `/api/tasks/${sow.id}/actions/skip`, { expectedVersion: sow.version + 1, reason: 'Skips the sponsor approval' });
    assert.equal(skip.statusCode, 409, skip.body);
    const close = await invoke('PUT', `/api/tasks/${sow.id}`, { expectedVersion: sow.version + 1, status: 'done' });
    assert.equal(close.statusCode, 200, close.body);
    const signed = (await getCrmRecord(client, 'deal', deal.id))?.sowDocument as { fileId: string };
    assert.equal(signed.fileId, file.id);
    const duplicate = await invoke('POST', '/api/cards', { templateId, dealId: deal.id, anchorDate: DATE });
    assert.equal(duplicate.statusCode, 409, duplicate.body);
  });

  it('refuses stale previews and foreign prerequisites without partial moves', async () => {
    const { deal, delivery, subject } = await fixture('pay-after-publish');
    const sow = await createTask(client, { description: 'Existing SoW', status: 'todo', date: DATE, subject, instructionDocId: SOW_SOP_ID });
    const publish = await createTask(client, { id: deliverableTaskId(delivery.id), description: 'Publish', status: 'todo',
      date: DATE, subject, dependsOn: [sow.id] });
    const preview = json(await invoke('POST', url(deal.id), {}));
    await updateTask(client, sow.id, { expectedVersion: sow.version, patch: { description: 'Updated SoW' } });
    assert.equal((await invoke('POST', url(deal.id), { reviewToken: preview.reviewToken })).statusCode, 409);
    assert.equal(await getCardConsistent(client, sponsorPostAdoptionCardId(deal.id)), null);
    assert.deepEqual(await getTaskConsistent(client, publish.id), publish);

    const broken = await fixture(undefined, true);
    const external = await createTask(client, { description: 'Unresolved external edge', date: DATE, status: 'todo', subject: broken.subject });
    const key = `TASK#${external.id}`;
    await client.send(new PutCommand({ TableName: TABLE_TASKS, Item: { PK: key, SK: key, ...external, dependsOn: [sow.id] } }));
    const conflict = json(await invoke('POST', url(broken.deal.id), {}));
    assert.equal(conflict.reviewToken, null);
    assert.match(conflict.blockers.join(' '), /outside this deal/);
  });

  it('keeps already published records and linked receipts without guessing missing timing', async () => {
    const { deal, delivery, subject } = await fixture(undefined, true);
    const receiptId = 'historical-receipt';
    const receipt = `BOOKKEEPING#${receiptId}`;
    const link = `SPONSOR_FINANCE_LINK#${deal.id}#transaction#${receiptId}`;
    await client.send(new PutCommand({ TableName: TABLE_BOOKKEEPING, Item: { PK: receipt, SK: receipt, statementRef: 'fixture' } }));
    await client.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: { PK: link, SK: link } }));
    const finom = await createTask(client, { description: 'Record receipt in Finom', date: DATE, status: 'done', subject, dependsOn: [receiptId] });
    const preview = json(await invoke('POST', url(deal.id), {}));
    assert.deepEqual(preview.blockers, []);
    assert.equal(preview.paymentTiming, null);
    assert.deepEqual(preview.retainedReceiptIds, [receiptId]);
    assert.equal(preview.deliverables[0].taskId, null);
    assert.equal(preview.deliverables[0].publishedOn, DATE);
    const applied = await invoke('POST', url(deal.id), { reviewToken: preview.reviewToken });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.deepEqual(await getCrmRecord(client, 'deliverable', delivery.id), delivery);
    const projected = json(await invoke('GET', `/api/tasks/${finom.id}`));
    assert.deepEqual(projected.dependsOn, [receiptId]);
    assert.equal(projected.prerequisites[0].status, 'done');
  });

  it('uses the existing prepaid confirmation and refuses publication while payment is open', async () => {
    const { deal, delivery, subject } = await fixture('prepaid');
    const gate = await createTask(client, { description: 'Confirm receipt', date: DATE, status: 'todo', subject });
    const publish = await createTask(client, { id: deliverableTaskId(delivery.id), description: 'Publish', date: DATE, status: 'todo', subject });
    const key = invoiceTaskClaimKey(deal.id);
    await client.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: { PK: key, SK: key, taskId: 'invoice-missing',
      followUpTaskIds: { 'confirm-receipt': gate.id } } }));
    const plan = json(await invoke('POST', url(deal.id), {}));
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.gate, 'payment');
    assert.deepEqual(plan.tasks.find((task: any) => task.id === publish.id).dependsOn, [gate.id]);
    const applied = await invoke('POST', url(deal.id), { reviewToken: plan.reviewToken });
    assert.equal(applied.statusCode, 200, applied.body);
    const refused = await invoke('PUT', `/api/tasks/${publish.id}`, {
      expectedVersion: publish.version + 1, status: 'done', link: 'https://example.test/post',
    });
    assert.equal(refused.statusCode, 409, refused.body);
    const unbind = await invoke('PUT', `/api/tasks/${publish.id}`, { expectedVersion: publish.version + 1, dependsOn: [] });
    assert.equal(unbind.statusCode, 409, unbind.body);
  });

  it('creates one Card when two operators apply the same historical preview', async () => {
    const { deal, subject } = await fixture(undefined, true);
    const original = await createTask(client, { description: 'Existing invoice', date: DATE, status: 'done', subject });
    const preview = json(await invoke('POST', url(deal.id), {}));
    const results = await Promise.all([1, 2].map(() => invoke('POST', url(deal.id), { reviewToken: preview.reviewToken })));
    assert(results.every((result) => result.statusCode === 200), JSON.stringify(results.map(json)));
    assert.deepEqual(results.map((result) => json(result).outcome).sort(), ['adopted', 'already-adopted']);
    const card = (await getCardConsistent(client, preview.cardId))!;
    assert.equal(card.taskCount, 1);
    assert.equal(card.openTaskCount, 0);
    assert.equal(card.status, 'archived');
    assert.equal((await getTaskConsistent(client, original.id))?.version, original.version + 1);
  });

  it('keeps the Card and prerequisite coherent when a CRM planner writes an adopted Task', async () => {
    const { deal, delivery, subject } = await fixture('pay-after-publish');
    const sow = await createTask(client, { description: 'Existing SoW', status: 'todo', date: DATE, subject, instructionDocId: SOW_SOP_ID });
    const publish = await createTask(client, { id: deliverableTaskId(delivery.id), description: 'Publish', date: DATE, status: 'todo', subject });
    const preview = json(await invoke('POST', url(deal.id), {}));
    const applied = await invoke('POST', url(deal.id), { reviewToken: preview.reviewToken });
    assert.equal(applied.statusCode, 200, applied.body);
    const claimKey = invoiceTaskClaimKey(deal.id);
    await client.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: {
      PK: claimKey, SK: claimKey, taskId: invoiceTaskId(deal.id), followUpTaskIds: {},
    } }));
    const path = `/api/sponsor-crm/deliverables/${delivery.id}`;
    const edit = await invoke('PUT', path, { version: delivery.version, title: 'Updated publication label' });
    assert.equal(edit.statusCode, 200, edit.body);
    assert.equal(await getTaskConsistent(client, sowTaskId(deal.id)), null);
    const version = json(edit).version;
    const publishBeforeSigning = await invoke('PUT', path, { version, publishedAt: DATE });
    assert.equal(publishBeforeSigning.statusCode, 409, publishBeforeSigning.body);
    assert.match(json(publishBeforeSigning).error, /Complete the adopted publication prerequisite/);
    assert.equal((await getCrmRecord(client, 'deliverable', delivery.id))?.publishedAt, undefined);
    const signed = await invoke('PUT', `/api/tasks/${sow.id}`, {
      expectedVersion: sow.version + 1, status: 'done', link: 'https://example.test/signed',
    });
    assert.equal(signed.statusCode, 200, signed.body);
    const published = await invoke('PUT', path, { version, publishedAt: DATE });
    assert.equal(published.statusCode, 200, published.body);
    const completed = (await getTaskConsistent(client, publish.id))!;
    assert.equal(completed.status, 'done');
    assert.equal(completed.subject, undefined);
    assert.equal(completed.cardId, preview.cardId);
    assert.equal((await getCardConsistent(client, preview.cardId))?.openTaskCount, 0);
    assert.equal((await getCardConsistent(client, preview.cardId))?.status, 'archived');
  });
});
