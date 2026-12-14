import { before, after, describe, it } from 'node:test';
import assert from 'node:assert';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handler } from '../src/handler';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import { createUserWithId } from '../src/db/users';
import { setContractEmailDepsForTests } from '../src/sponsorContracts/emailDelivery';
import { setKnowledgeEmailTemplateLoaderForTests } from '../src/sponsorDocs/knowledgeEmailTemplate';
import { listDealAttachments } from '../src/db/dealAttachments';
import { addDays } from '../src/relativeDates';
import { berlinDate } from '../src/sponsorFinance/core';
import { fillSowTemplate, presignProvider, sowTemplateBody } from '../src/sponsorContracts/sowDraft';

const USER_ID = '00000000-0000-0000-0000-0000000000b1';
const SIGNER_A = 'first@example.test';
const SIGNER_B = 'second@example.test';

// Public-safe stand-in with the same [FIELD] names and block layout as the authored template.
const TEMPLATE = [
  '---', 'id: template.sales.sponsorship.lightweight-binding-sponsorship-sow', 'doc_type: template', '---', '', '# Synthetic SoW', '', '```text',
  'Synthetic Statement of Work', '',
  'Provider: Synthetic Provider. Contact: [PROVIDER_CONTACT_EMAIL].',
  'Sponsor: [SPONSOR_LEGAL_NAME], [SPONSOR_ADDRESS], [SPONSOR_COUNTRY]. Billing contact: [SPONSOR_BILLING_EMAIL]. Campaign contact: [SPONSOR_CAMPAIGN_CONTACT].', '',
  '2. Scope and deliverables', '', 'Package: [PACKAGE_NAME] (agreed [AGREEMENT_DATE]).', '', 'Included deliverables:', '',
  '- [DELIVERABLE_1]', '- [DELIVERABLE_2]', '- [DELIVERABLE_3]', '- [DELIVERABLE_4]', '',
  '[Add or remove listed deliverables so the list matches the agreed package.]', '',
  'Reschedule notice: [RESCHEDULE_NOTICE_DAYS] days.', '',
  '3. Fee', '', 'The fee is [FEE_AMOUNT] [CURRENCY], billed on invoice [INVOICE_NUMBER], issued [INVOICE_ISSUE_DATE], due [INVOICE_DUE_DATE] ([PAYMENT_TERMS]).', '',
  'Provider', '', 'Name: Synthetic Provider', 'Date: ______________________', 'Signature: ______________________', '',
  'Sponsor', '', 'Name: ______________________', 'Signature: ______________________', '```', '', '## Notes', '',
].join('\n');

const invoke = (method: string, path: string, body?: unknown) => {
  const url = new URL(path, 'http://sow.test');
  return handler({ httpMethod: method, path: url.pathname, headers: {}, queryStringParameters: Object.fromEntries(url.searchParams), body: body === undefined ? null : JSON.stringify(body) }, {});
};
const data = (response: any) => JSON.parse(response.body);
const INVOICE = { INVOICE_NUMBER: 'INV-2027-001', INVOICE_ISSUE_DATE: '2027-01-02', INVOICE_DUE_DATE: '2027-01-16', PAYMENT_TERMS: 'net 14', SPONSOR_ADDRESS: '1 Example Street, Example City' };

describe('short-lead SoW from the knowledge template', () => {
  let client: DynamoDBDocumentClient;
  const sentMail: any[] = [];
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, USER_ID, { name: 'SoW Tester', email: 'staff@example.test', role: 'admin' });
    process.env.DAPIER_API_TOKEN = 'test-token';
    setContractEmailDepsForTests({ fetchImpl: (async (url: any, init: any) => {
      if (String(url).includes('/api/agent/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      sentMail.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'gmail-' + sentMail.length }), { status: 200 });
    }) as any, retryDelaysMs: [0, 0] });
    setKnowledgeEmailTemplateLoaderForTests(async (id) => ({ id, revision: 'rev-test', markdown: TEMPLATE, status: 'proposed' }));
  });
  after(async () => { setKnowledgeEmailTemplateLoaderForTests(null); await stopLocal(); });

  async function shortLeadDeal(leadDays = 1) {
    const organization = data(await invoke('POST', '/api/sponsor-crm/organizations', { displayName: 'Acme Sponsor GmbH', country: 'DE' }));
    const contact = data(await invoke('POST', '/api/sponsor-crm/contacts', { organizationId: organization.id, name: 'Pat Sponsor', emails: [SIGNER_A], primary: true }));
    const deal = data(await invoke('POST', '/api/sponsor-crm/deals', {
      organizationId: organization.id, primaryContactId: contact.id, status: 'agreed', title: 'Two sponsored posts', amountEur: 900, paymentTiming: 'pay-after-publish',
    }));
    const planned = addDays(berlinDate(), leadDays);
    for (const [channel, contentType] of [['social', 'X post'], ['social', 'LinkedIn post']]) {
      const created = await invoke('POST', '/api/sponsor-crm/deliverables', { dealId: deal.id, channel, contentType, plannedPublicationDate: planned });
      assert.equal(created.statusCode, 201, created.body);
    }
    return { organization, contact, deal, planned };
  }

  it('fills the template from the deal with no lead-time minimum and no fixed cancellation wording', async () => {
    const { deal, planned } = await shortLeadDeal(1);
    const dry = data(await invoke('POST', '/api/sponsor-crm/contracts/sow', { dealId: deal.id, overrides: INVOICE }));
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.missing, []);
    assert.deepEqual(dry.signers, [{ email: SIGNER_A, name: 'Pat Sponsor' }]);
    assert.deepEqual(dry.deliverables, [`LinkedIn post - planned ${planned}`, `X post - planned ${planned}`]);
    assert.match(dry.text, /Sponsor: Acme Sponsor GmbH, 1 Example Street, Example City, DE\./);
    assert.match(dry.text, /The fee is 900\.00 EUR, billed on invoice INV-2027-001, issued 2027-01-02, due 2027-01-16 \(net 14\)\./);
    assert.match(dry.text, new RegExp(`- LinkedIn post - planned ${planned}\\n- X post - planned ${planned}\\n`));
    assert.doesNotMatch(dry.text, /\[[A-Z_0-9]+\]|Add or remove|DELIVERABLE_3/);
    assert.doesNotMatch(dry.text, /\n\n\n/);
    assert.doesNotMatch(dry.text, /one month after signing|50 percent|at least 30 days/i);
    assert.equal(sentMail.length, 0, 'a dry run emails nobody');
  });

  it('lists the fields nothing could fill and refuses to create until they are given', async () => {
    const { deal } = await shortLeadDeal(2);
    const dry = data(await invoke('POST', '/api/sponsor-crm/contracts/sow', { dealId: deal.id }));
    assert.deepEqual(dry.missing.sort(), ['INVOICE_DUE_DATE', 'INVOICE_ISSUE_DATE', 'INVOICE_NUMBER', 'PAYMENT_TERMS', 'SPONSOR_ADDRESS']);
    const refused = await invoke('POST', '/api/sponsor-crm/contracts/sow', { dealId: deal.id, linkOnly: true, ownerApproved: true });
    assert.equal(refused.statusCode, 422);
    assert.equal(data(refused).code, 'sow_fields_missing');
  });

  it('needs the owner approval of the exact text before it creates anything', async () => {
    const { deal } = await shortLeadDeal(1);
    const refused = await invoke('POST', '/api/sponsor-crm/contracts/sow', { dealId: deal.id, overrides: INVOICE, linkOnly: true });
    assert.equal(refused.statusCode, 400);
    assert.equal(data(refused).code, 'owner_approval_required');
    assert.equal(data(await invoke('GET', `/api/sponsor-crm/contracts?dealId=${deal.id}`)).items.length, 0);
  });

  it('link-only mints one link per signer without any email; signing in order stores the signed SoW on the deal', async () => {
    const { deal } = await shortLeadDeal(1);
    const before = sentMail.length;
    const created = await invoke('POST', '/api/sponsor-crm/contracts/sow', {
      dealId: deal.id, overrides: INVOICE, linkOnly: true, ownerApproved: true,
      signers: [{ email: SIGNER_A, name: 'Pat Sponsor' }, { email: SIGNER_B, name: 'Sam Finance' }],
    });
    assert.equal(created.statusCode, 201, created.body);
    const request = data(created);
    assert.equal(request.linkOnly, true);
    assert.equal(request.links.length, 2);
    assert.deepEqual(request.links.map((item: any) => item.role), ['external', 'external-2']);
    assert.equal(sentMail.length, before, 'no email from DataOps');
    assert.equal(request.contract.status, 'sent');
    const tokens = request.links.map((item: any) => new URL(item.link).searchParams.get('token'));

    process.env.SKIP_AUTH = 'false';
    try {
      const outOfOrder = await invoke('POST', `/api/sponsor-crm/contracts/${request.id}/sign`, { token: tokens[1], typedName: 'Sam Finance', consent: true });
      assert.equal(outOfOrder.statusCode, 409);
      assert.equal(data(outOfOrder).code, 'signer_out_of_order');
      const first = await invoke('POST', `/api/sponsor-crm/contracts/${request.id}/sign`, { token: tokens[0], typedName: 'Pat Sponsor', consent: true });
      assert.equal(first.statusCode, 200, first.body);
      assert.equal(data(first).contract.status, 'viewed');
      const second = await invoke('POST', `/api/sponsor-crm/contracts/${request.id}/sign`, { token: tokens[1], typedName: 'Sam Finance', consent: true });
      assert.equal(second.statusCode, 200, second.body);
      assert.equal(data(second).contract.status, 'signed');
    } finally {
      process.env.SKIP_AUTH = 'true';
    }
    assert.equal(sentMail.length, before, 'link-only also skips the signed-copy emails');
    const status = data(await invoke('GET', `/api/sponsor-crm/contracts/${request.id}`));
    assert.ok(status.recordAttachmentId);
    const attachments = await listDealAttachments(client, deal.id);
    assert.equal(attachments.length, 1);
    const shown = data(await invoke('GET', `/api/sponsor-crm/deals/${deal.id}`));
    assert.equal(shown.sowDocument.kind, 'file');
    assert.equal(shown.sowDocument.attachmentId, attachments[0].id);
    assert.equal(shown.sowDocument.contractId, request.id);
  });

  it('send mode emails each signer their own link', async () => {
    const { deal } = await shortLeadDeal(3);
    const before = sentMail.length;
    const created = await invoke('POST', '/api/sponsor-crm/contracts/sow', {
      dealId: deal.id, overrides: INVOICE, send: true, ownerApproved: true,
      signers: [{ email: SIGNER_A }, { email: SIGNER_B }],
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(sentMail.length - before, 2);
    assert.equal(data(created).links.length, 2);
  });

  it('presigns only the Provider block and keeps the sponsor block for the signer', () => {
    const draft = fillSowTemplate(sowTemplateBody(TEMPLATE), {
      deal: { id: 'd', version: 1, createdAt: '', updatedAt: '', title: 'T', amountEur: 10 }, organization: null, contact: null, deliverables: [], today: '2027-01-01', overrides: INVOICE,
    });
    const signed = presignProvider(draft.text, '2027-01-01');
    assert.match(signed, /Date: 2027-01-01\nSignature: signed electronically by Alexey Grigorev/);
    assert.match(signed, /Sponsor\n\nName: _+\nSignature: _+/);
  });
});
