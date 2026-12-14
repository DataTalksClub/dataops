import { before, after, describe, it } from 'node:test';
import assert from 'node:assert';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handler } from '../src/handler';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import { createTemplate } from '../src/db/templates';
import { createUserWithId } from '../src/db/users';
import { createFile } from '../src/db/files';
import { getCrmRecord, updateDealAtomic } from '../src/db/sponsorCrm';
import { socialPostExclusion } from '../src/sponsorCrm/socialPostCard';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const OPERATOR = '00000000-0000-0000-0000-0000000000a3';

const invoke = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const url = new URL(path, 'http://sponsor-post.test');
  return handler({
    httpMethod: method, path: url.pathname, headers,
    queryStringParameters: Object.fromEntries(url.searchParams),
    body: body === undefined ? null : JSON.stringify(body),
  }, {});
};
const data = (response: any) => JSON.parse(response.body);
const as = (id: string, extra: Record<string, string> = {}) => ({ 'x-user-id': id, ...extra });

// A public-safe stand-in with the same refs and dependency shape as the
// authored `sponsor-post` Template: both publish variants, one SoW Task.
const task = (refId: string, offsetDays: number, extra: Record<string, unknown> = {}) => ({
  refId, description: `Synthetic ${refId} {n}`, offsetDays, ...extra,
});
const TASKS = [
  task('sow-signed', -14, { proofRequirement: { type: 'url', label: 'Signed SoW', required: true } }),
  task('billing-vat-check', -14),
  task('finom-invoice', -12, { dependsOn: ['billing-vat-check'] }),
  task('send-invoice', -12, { dependsOn: ['finom-invoice'] }),
  task('payment-check', -5, { dependsOn: ['send-invoice'] }),
  task('payment-confirmation', -3, { dependsOn: ['payment-check'] }),
  task('publish-after-sow', 0, { dependsOn: ['sow-signed'], repeat: { countField: 'posts' } }),
  task('publish-after-payment', 0, { dependsOn: ['payment-confirmation'], repeat: { countField: 'posts' } }),
  task('proof-after-sow', 1, { dependsOn: ['publish-after-sow'], repeat: { countField: 'posts' } }),
  task('proof-after-payment', 1, { dependsOn: ['publish-after-payment'], repeat: { countField: 'posts' } }),
  task('bank-fees', 3, { dependsOn: ['payment-confirmation'] }),
];

describe('sponsored social post Card', () => {
  let client: DynamoDBDocumentClient;
  let templateId: string;
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, OWNER, { name: 'Alexey', email: 'alexey@datatalks.club', role: 'admin' });
    await createUserWithId(client, STAFF, { name: 'Other Admin', email: 'staff@example.test', role: 'admin' });
    await createUserWithId(client, OPERATOR, { name: 'Operator', email: 'operator@example.test', role: 'operator' });
    templateId = (await createTemplate(client, {
      name: 'Synthetic sponsored post', type: 'sponsor-post', origin: 'custom',
      countFields: [{ id: 'posts', label: 'Number of posts', default: 1, min: 1, max: 10 }],
      taskDefinitions: TASKS,
    }, 'sponsor-post-test')).id;
  });
  after(stopLocal);

  async function deal(paymentTiming: string | undefined, trusted: boolean) {
    const organization = data(await invoke('POST', '/api/sponsor-crm/organizations', {
      displayName: `Acme ${Math.random().toString(36).slice(2, 7)}`,
      ...(trusted ? { trusted: true } : {}),
    }, as(OWNER)));
    const created = data(await invoke('POST', '/api/sponsor-crm/deals', {
      organizationId: organization.id, status: 'open', ...(paymentTiming ? { paymentTiming } : {}),
    }, as(OWNER)));
    return { organization, deal: created };
  }
  const refs = (result: any) => result.tasks.map((item: any) => item.ref).sort();
  const dry = async (dealId: string, counts = { posts: 2 }) => invoke('POST', '/api/cards', {
    templateId, dealId, anchorDate: '2027-01-20', counts, dryRun: true,
  }, as(OWNER));

  it('pay-after-publish, untrusted: SoW Task exists and gates every publish Task', async () => {
    const { deal: untrusted } = await deal('pay-after-publish', false);
    const response = await dry(untrusted.id);
    assert.equal(response.statusCode, 200, response.body);
    const result = data(response);
    assert.equal(result.dryRun, true);
    assert.deepEqual(refs(result), [
      'bank-fees', 'billing-vat-check', 'finom-invoice', 'payment-check', 'payment-confirmation',
      'proof-after-sow#1', 'proof-after-sow#2', 'publish-after-sow#1', 'publish-after-sow#2',
      'send-invoice', 'sow-signed',
    ]);
    for (const ref of ['publish-after-sow#1', 'publish-after-sow#2']) {
      const publish = result.tasks.find((item: any) => item.ref === ref);
      assert.equal(publish.dependsOn?.length, 1, ref);
    }
    assert.equal(result.card.dealId, untrusted.id);
    assert.equal(result.card.counts.posts, 2);
  });

  it('pay-after-publish, trusted company: no SoW Task and publish Tasks are not gated', async () => {
    const { deal: trusted } = await deal('pay-after-publish', true);
    const result = data(await dry(trusted.id));
    assert.ok(!refs(result).includes('sow-signed'));
    assert.deepEqual(refs(result).filter((ref: string) => ref.startsWith('publish-')), ['publish-after-sow#1', 'publish-after-sow#2']);
    for (const item of result.tasks.filter((entry: any) => entry.ref.startsWith('publish-'))) {
      assert.equal(item.dependsOn, undefined, item.ref);
    }
    assert.equal(result.card.excludedTemplateTasks.refs.includes('sow-signed'), true);
  });

  it('prepaid: no SoW Task and publish Tasks wait for the payment confirmation', async () => {
    const { deal: prepaid } = await deal('prepaid', false);
    const result = data(await dry(prepaid.id));
    assert.ok(!refs(result).includes('sow-signed'));
    assert.deepEqual(refs(result).filter((ref: string) => ref.startsWith('publish-')), ['publish-after-payment#1', 'publish-after-payment#2']);
    assert.deepEqual(refs(result).filter((ref: string) => ref.startsWith('proof-')), ['proof-after-payment#1', 'proof-after-payment#2']);
    const confirmation = result.tasks.find((item: any) => item.ref === 'payment-confirmation');
    for (const item of result.tasks.filter((entry: any) => entry.ref.startsWith('publish-'))) {
      assert.equal(item.dependsOn?.length, 1, item.ref);
    }
    assert.ok(confirmation);
  });

  it('a prepaid deal of a trusted company is still prepaid-gated', () => {
    const exclusion = socialPostExclusion({ paymentTiming: 'prepaid' } as any, { trusted: true } as any);
    assert.ok(exclusion.refs.includes('sow-signed'));
    assert.ok(!exclusion.refs.includes('publish-after-payment'));
  });

  it('creates the Card for real with one publish and proof Task per post', async () => {
    const { deal: untrusted } = await deal('pay-after-publish', false);
    const response = await invoke('POST', '/api/cards', {
      templateId, dealId: untrusted.id, anchorDate: '2027-01-20', counts: { posts: 3 },
    }, as(OWNER));
    assert.equal(response.statusCode, 201, response.body);
    const created = data(response);
    assert.equal(created.card.dealId, untrusted.id);
    const descriptions = created.tasks.map((item: any) => item.templateTaskRef);
    assert.equal(descriptions.filter((ref: string) => ref.startsWith('publish-after-sow#')).length, 3);
    assert.equal(descriptions.filter((ref: string) => ref.startsWith('proof-after-sow#')).length, 3);
    const sow = created.tasks.find((item: any) => item.templateTaskRef === 'sow-signed');
    const publish = created.tasks.find((item: any) => item.templateTaskRef === 'publish-after-sow#1');
    assert.deepEqual(publish.dependsOn, [sow.id]);
  });

  it('refuses a post Card without a deal, with a missing payment timing, or on another template', async () => {
    const missingDeal = await invoke('POST', '/api/cards', { templateId, anchorDate: '2027-01-20' }, as(OWNER));
    assert.equal(missingDeal.statusCode, 400);
    assert.equal(data(missingDeal).code, 'deal-required');
    const { deal: unset } = await deal(undefined, false);
    const noTiming = await dry(unset.id);
    assert.equal(noTiming.statusCode, 422);
    assert.equal(data(noTiming).code, 'payment-timing-required');
    const other = await createTemplate(client, {
      name: 'Other', type: 'other-synthetic', origin: 'custom', taskDefinitions: [task('only', 0)],
    }, 'other-synthetic-test');
    const wrong = await invoke('POST', '/api/cards', { templateId: other.id, dealId: unset.id, title: 'x', anchorDate: '2027-01-20' }, as(OWNER));
    assert.equal(wrong.statusCode, 400);
    assert.equal(data(wrong).code, 'deal-unsupported');
  });

  it('rejects an unknown paymentTiming on a deal', async () => {
    const { organization } = await deal('prepaid', false);
    const response = await invoke('POST', '/api/sponsor-crm/deals', { organizationId: organization.id, status: 'open', paymentTiming: 'later' }, as(OWNER));
    assert.equal(response.statusCode, 400);
  });

  describe('signed SoW as proof', () => {
    async function sowCard() {
      const { deal: untrusted } = await deal('pay-after-publish', false);
      const created = data(await invoke('POST', '/api/cards', {
        templateId, dealId: untrusted.id, anchorDate: '2027-01-20', counts: { posts: 1 },
      }, as(OWNER)));
      const sow = created.tasks.find((item: any) => item.templateTaskRef === 'sow-signed');
      return { dealId: untrusted.id as string, sow };
    }
    const close = (task: any, body: Record<string, unknown> = {}) => invoke('PUT', `/api/tasks/${task.id}`, {
      status: 'done', expectedVersion: task.version, ...body,
    }, as(OWNER));

    it('refuses to close the SoW Task without a file or link', async () => {
      const { sow } = await sowCard();
      const refused = await close(sow);
      assert.equal(refused.statusCode, 400, refused.body);
      assert.match(data(refused).error, /signed Statement of Work/);
      const insecure = await close(sow, { link: 'http://example.test/sow.pdf' });
      assert.equal(insecure.statusCode, 400, insecure.body);
    });

    it('closes with an https link and shows it on the deal', async () => {
      const { sow, dealId } = await sowCard();
      const done = await close(sow, { link: 'https://example.test/signed-sow.pdf' });
      assert.equal(done.statusCode, 200, done.body);
      const shown = data(await invoke('GET', `/api/sponsor-crm/deals/${dealId}`, undefined, as(OWNER)));
      assert.equal(shown.sowDocument.kind, 'link');
      assert.equal(shown.sowDocument.url, 'https://example.test/signed-sow.pdf');
      assert.equal(shown.sowDocument.taskId, sow.id);
    });

    it('closes with an uploaded file and shows it on the deal', async () => {
      const { sow, dealId } = await sowCard();
      const file = await createFile(client, {
        taskId: sow.id, filename: 'signed-sow.pdf', category: 'document', storagePath: 'synthetic/signed-sow.pdf',
      });
      const done = await close(sow);
      assert.equal(done.statusCode, 200, done.body);
      const shown = data(await invoke('GET', `/api/sponsor-crm/deals/${dealId}`, undefined, as(OWNER)));
      assert.equal(shown.sowDocument.kind, 'file');
      assert.equal(shown.sowDocument.fileId, file.id);
      assert.equal(shown.sowDocument.filename, 'signed-sow.pdf');
    });

    it('closes without a Task proof when the SoW was signed through DataOps esign and is already on the deal', async () => {
      const { sow, dealId } = await sowCard();
      const stored = (await getCrmRecord(client, 'deal', dealId))!;
      await updateDealAtomic(client, stored, {
        sowDocument: { kind: 'file', attachmentId: 'attachment-1', contractId: 'contract-1', filename: 'sow-signed.pdf', recordedBy: 'esign', recordedAt: new Date().toISOString() },
      }, 'system:esign');
      const done = await close(sow);
      assert.equal(done.statusCode, 200, done.body);
      const shown = data(await invoke('GET', `/api/sponsor-crm/deals/${dealId}`, undefined, as(OWNER)));
      assert.equal(shown.sowDocument.contractId, 'contract-1');
    });

    it('does not let a deal edit set the SoW document directly', async () => {
      const { dealId } = await sowCard();
      const current = data(await invoke('GET', `/api/sponsor-crm/deals/${dealId}`, undefined, as(OWNER)));
      const response = await invoke('PUT', `/api/sponsor-crm/deals/${dealId}`, {
        version: current.version, sowDocument: { kind: 'link', url: 'https://example.test/x' },
      }, as(OWNER));
      assert.equal(response.statusCode, 400, response.body);
    });

    it('does not gate other Tasks', async () => {
      const { deal: untrusted } = await deal('pay-after-publish', false);
      const created = data(await invoke('POST', '/api/cards', {
        templateId, dealId: untrusted.id, anchorDate: '2027-01-20',
      }, as(OWNER)));
      const billing = created.tasks.find((item: any) => item.templateTaskRef === 'billing-vat-check');
      assert.equal((await close(billing)).statusCode, 200);
    });
  });

  describe('trusted flag permission', () => {
    it('only an owner identity signed in personally can set it', async () => {
      const organization = data(await invoke('POST', '/api/sponsor-crm/organizations', { displayName: 'Trust Co' }, as(OWNER)));
      assert.notEqual(organization.trusted, true);

      const staff = await invoke('PUT', `/api/sponsor-crm/organizations/${organization.id}`, { version: organization.version, trusted: true }, as(STAFF));
      assert.equal(staff.statusCode, 403, staff.body);
      assert.equal(data(staff).code, 'trusted_owner_only');
      const operator = await invoke('PUT', `/api/sponsor-crm/organizations/${organization.id}`, { version: organization.version, trusted: true }, as(OPERATOR));
      assert.ok([401, 403].includes(operator.statusCode), operator.body);
      const token = await invoke('PUT', `/api/sponsor-crm/organizations/${organization.id}`, { version: organization.version, trusted: true }, as(OWNER, { 'x-api-token-id': 'tok' }));
      assert.equal(token.statusCode, 403, token.body);
      const created = await invoke('POST', '/api/sponsor-crm/organizations', { displayName: 'Self Trusted', trusted: true }, as(STAFF));
      assert.equal(created.statusCode, 403, created.body);

      const owner = await invoke('PUT', `/api/sponsor-crm/organizations/${organization.id}`, { version: organization.version, trusted: true }, as(OWNER));
      assert.equal(owner.statusCode, 200, owner.body);
      assert.equal(data(owner).trusted, true);

      // Other edits stay open to staff and keep the flag; revoking is gated too.
      const edited = data(await invoke('PUT', `/api/sponsor-crm/organizations/${organization.id}`, { version: data(owner).version, notes: 'hello' }, as(STAFF)));
      assert.equal(edited.trusted, true);
      const revoke = await invoke('PUT', `/api/sponsor-crm/organizations/${organization.id}`, { version: edited.version, trusted: false }, as(STAFF));
      assert.equal(revoke.statusCode, 403, revoke.body);
    });
  });
});
