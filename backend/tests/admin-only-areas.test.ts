/**
 * Admin-only areas, with authentication ENABLED.
 *
 * The workspace has two account categories. An admin opens everything; every
 * other account is refused finance, bookkeeping and inventory, the CRM, sales
 * campaigns, the email queue, the Documents surface and account management, whichever client
 * it uses. This file drives the real bearer middleware in `src/router.ts`
 * with a real admin and a real operator, table-driven over the closed areas
 * so that adding or removing a prefix is a one-line, reviewable act.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { handler } from '../src/handler';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { humanBearer } from './helpers/human-bearer';
import { createUserWithId } from '../src/db/users';
import { createApiToken } from '../src/db/apiTokens';
import { createLibraryDocument } from '../src/db/documentLibrary';
import { createFile } from '../src/db/files';
import { TABLE_CARDS, TABLE_TEMPLATES } from '../src/db/tableNames';
import { ATTACHMENT_FORBIDDEN, resolveAttachments } from '../src/emailQueue/attachments';
import { getEmailQueueItem } from '../src/emailQueue/repository';
import type { VerifiedActor } from '../src/identity/actor';
import { OWNER_WORK_EMAIL } from '../src/identity/operatingIdentities';
import { reconcileAutoDispatch } from '../src/promotion/autoDispatch';
import { adminOnlyAreaForRequest, teamUserListing, type AdminOnlyArea } from '../src/identity/adminOnlyAreas';
import type { LambdaEvent, LambdaResponse, User } from '../src/types';

const ADMIN_ID = 'areas-admin';
const OPERATOR_ID = 'areas-operator';
const ADMIN_EMAIL = 'areas-admin@example.test';
const OPERATOR_EMAIL = 'areas-operator@example.test';
/** The owner account: an admin whose approval releases promotion mail. */
const OWNER_ID = 'areas-owner';
/** A well-formed outbox item id that names nothing. */
const QUEUE_ITEM = `eq-${'0'.repeat(24)}`;

interface RouteCase {
  method: string;
  path: string;
  body?: unknown;
}

interface AreaCase extends RouteCase {
  area: AdminOnlyArea;
}

/**
 * A representative read and write for every closed prefix. The admin runs
 * every one of these too, so the account writes are ones the route refuses on
 * its own: the two test accounts must keep their roles.
 */
const ADMIN_ONLY_ROUTES: AreaCase[] = [
  { area: 'finance', method: 'GET', path: '/api/finance/summary' },
  { area: 'finance', method: 'POST', path: '/api/finance/expenses', body: {} },
  { area: 'finance', method: 'GET', path: '/api/reconcile' },
  { area: 'finance', method: 'POST', path: '/api/reconcile/runs', body: {} },
  { area: 'finance', method: 'GET', path: '/api/tuition' },
  { area: 'finance', method: 'POST', path: '/api/tuition/payments', body: {} },
  { area: 'finance', method: 'POST', path: '/api/vies/check', body: { vatId: 'DE123456789' } },
  { area: 'finance', method: 'POST', path: '/api/vies/preflight', body: {} },
  { area: 'bookkeeping', method: 'GET', path: '/api/bookkeeping' },
  { area: 'bookkeeping', method: 'GET', path: '/api/bookkeeping/invoices' },
  { area: 'bookkeeping', method: 'GET', path: '/api/bookkeeping/inventory' },
  { area: 'bookkeeping', method: 'POST', path: '/api/bookkeeping/inventory', body: { name: 'x' } },
  { area: 'bookkeeping', method: 'GET', path: '/api/bookkeeping/review?period=2026-01' },
  { area: 'bookkeeping', method: 'POST', path: '/api/bookkeeping/review/mark', body: { period: '2026-01', ids: ['x'] } },
  { area: 'bookkeeping', method: 'POST', path: '/api/bookkeeping/review/undo', body: { period: '2026-01', ids: ['x'] } },
  { area: 'bookkeeping', method: 'POST', path: '/api/bookkeeping/review/migrate', body: {} },
  { area: 'bookkeeping', method: 'GET', path: '/api/bookkeeping/reports/accountant?period=2026-01&format=csv' },
  { area: 'finance', method: 'GET', path: '/api/reconcile/months/2026-01/package' },
  // An item's photo is inventory data: fetched, stored and removed by admins only.
  { area: 'bookkeeping', method: 'GET', path: '/api/bookkeeping/inventory/some-item/photo' },
  { area: 'bookkeeping', method: 'PUT', path: '/api/bookkeeping/inventory/some-item/photo', body: {} },
  { area: 'bookkeeping', method: 'DELETE', path: '/api/bookkeeping/inventory/some-item/photo' },
  { area: 'bookkeeping', method: 'GET', path: '/api/bookkeeping/inventory/credit-note-matches' },
  { area: 'bookkeeping', method: 'POST', path: '/api/bookkeeping/invoices/upload', body: {} },
  { area: 'crm', method: 'GET', path: '/api/sponsor-crm/sponsors' },
  { area: 'crm', method: 'POST', path: '/api/sponsor-crm/sponsors', body: {} },
  { area: 'crm', method: 'GET', path: '/api/sponsor-crm/leads' },
  { area: 'crm', method: 'GET', path: '/api/sponsor-crm/deals/some-deal/attachments' },
  { area: 'crm', method: 'GET', path: '/api/sponsor-crm/deals/some-deal/attachments/some-file/content' },
  // The quick-card saved-guest lookup is CRM data too; it is not exempted.
  { area: 'crm', method: 'GET', path: '/api/sponsor-crm/directory/people?q=x' },
  { area: 'crm', method: 'GET', path: '/api/sponsor-crm/directory/deals/some-deal/company' },
  { area: 'sales-campaigns', method: 'GET', path: '/api/sales-campaigns' },
  { area: 'sales-campaigns', method: 'POST', path: '/api/sales-campaigns', body: { name: 'x' } },
  { area: 'sales-campaigns', method: 'GET', path: '/api/sales-campaigns/some-campaign' },
  { area: 'email-queue', method: 'GET', path: '/api/email-queue' },
  { area: 'email-queue', method: 'GET', path: '/api/email-queue?status=review' },
  { area: 'email-queue', method: 'GET', path: '/api/email-queue?campaignId=some-campaign' },
  { area: 'email-queue', method: 'GET', path: '/api/email-queue/forecast' },
  { area: 'email-queue', method: 'GET', path: '/api/email-queue/settings' },
  { area: 'email-queue', method: 'PUT', path: '/api/email-queue/settings', body: { dailyLimit: 0, version: 0 } },
  { area: 'email-queue', method: 'GET', path: '/api/email-queue/backlog-task' },
  { area: 'email-queue', method: 'POST', path: '/api/email-queue/drain', body: { dryRun: true } },
  { area: 'email-queue', method: 'POST', path: '/api/email-queue/items', body: {} },
  { area: 'email-queue', method: 'POST', path: '/api/email-queue/items', body: { idempotencyKey: 'areas-attach', attachments: [{ fileId: 'some-file' }] } },
  { area: 'email-queue', method: 'POST', path: '/api/email-queue/import', body: { drafts: [] } },
  { area: 'email-queue', method: 'POST', path: '/api/email-queue/approve-batch', body: {} },
  { area: 'email-queue', method: 'GET', path: `/api/email-queue/items/${QUEUE_ITEM}` },
  { area: 'email-queue', method: 'GET', path: `/api/email-queue/items/${QUEUE_ITEM}/review` },
  { area: 'email-queue', method: 'GET', path: `/api/email-queue/items/${QUEUE_ITEM}/receipt` },
  { area: 'email-queue', method: 'PUT', path: `/api/email-queue/items/${QUEUE_ITEM}`, body: { revision: 1, patch: {} } },
  { area: 'email-queue', method: 'POST', path: `/api/email-queue/items/${QUEUE_ITEM}/hold`, body: { revision: 1 } },
  { area: 'email-queue', method: 'POST', path: `/api/email-queue/items/${QUEUE_ITEM}/approve`, body: { revision: 1 } },
  { area: 'documents', method: 'GET', path: '/api/document-library' },
  { area: 'documents', method: 'POST', path: '/api/document-library', body: {} },
  { area: 'documents', method: 'GET', path: '/api/document-library/some-document/content' },
  { area: 'documents', method: 'GET', path: '/api/contracts' },
  { area: 'documents', method: 'POST', path: '/api/contracts', body: { dealId: 'some-deal' } },
  { area: 'documents', method: 'GET', path: '/api/contracts/some-contract' },
  { area: 'documents', method: 'GET', path: '/api/contracts/some-contract/pdf' },
  { area: 'documents', method: 'GET', path: '/api/contracts/signature-profile' },
  { area: 'users', method: 'POST', path: '/api/users', body: { name: 'New', email: 'not-an-email' } },
  { area: 'users', method: 'GET', path: `/api/users/${ADMIN_ID}` },
  { area: 'users', method: 'PATCH', path: `/api/users/${OPERATOR_ID}`, body: { role: 'owner' } },
  { area: 'users', method: 'DELETE', path: '/api/users/no-such-account' },
  { area: 'users', method: 'GET', path: `/api/users/${ADMIN_ID}/handover` },
];

/**
 * Staff contract requests dressed up as the signer flow. The staff routes
 * never look at a signing token, so a token must not open them.
 */
const SIGNER_LOOKALIKES: RouteCase[] = [
  { method: 'GET', path: '/api/contracts?token=junk' },
  { method: 'GET', path: '/api/contracts/trash?token=junk' },
  { method: 'GET', path: '/api/contracts/some-contract?token=junk' },
  { method: 'GET', path: '/api/contracts/some-contract/pdf?token=junk' },
  { method: 'GET', path: '/api/contracts/some-contract/audit?token=junk' },
  // A trailing slash or the wrong method falls through to the staff routes.
  { method: 'GET', path: '/api/contracts/some-contract/signing/?token=junk' },
  { method: 'GET', path: '/api/contracts/some-contract/approve?token=junk' },
  { method: 'GET', path: '/api/contracts/some-contract/phone-status?token=junk' },
  { method: 'POST', path: '/api/contracts', body: { token: 'junk', dealId: 'some-deal' } },
  { method: 'POST', path: '/api/contracts/some-contract/send', body: { token: 'junk' } },
  { method: 'POST', path: '/api/contracts/esign', body: { token: 'junk' } },
];

/** Routes a non-admin account works in every day. */
const OPEN_ROUTES: RouteCase[] = [
  { method: 'GET', path: '/api/me' },
  { method: 'GET', path: '/api/users' },
  { method: 'GET', path: '/api/team-members' },
  { method: 'GET', path: '/api/tasks?date=2026-08-13' },
  { method: 'GET', path: '/api/cards' },
  { method: 'GET', path: '/api/templates' },
  { method: 'GET', path: '/api/documents' },
  { method: 'GET', path: '/api/card-documents' },
  { method: 'GET', path: '/api/sponsor-docs' },
  { method: 'GET', path: '/api/people' },
  { method: 'GET', path: '/api/offers' },
  // Neighbours of the closed email queue that hold no outbox data: the ad-hoc
  // intake queue, the text templates, and the direct template send.
  { method: 'GET', path: '/api/queue' },
  { method: 'GET', path: '/api/text-templates' },
  { method: 'POST', path: '/api/email-templates/send', body: {} },
  { method: 'GET', path: '/api/automations' },
  { method: 'GET', path: '/api/newsletter-issues' },
  { method: 'GET', path: '/api/calendar-items' },
  { method: 'GET', path: '/api/podcast-episodes' },
  { method: 'GET', path: '/api/plans' },
  { method: 'GET', path: '/api/promotion/units' },
  { method: 'GET', path: '/api/metrics' },
];

function parsed(response: LambdaResponse): Record<string, any> {
  try {
    return JSON.parse(response.body) || {};
  } catch {
    return {};
  }
}

function describeResponse(route: RouteCase, response: LambdaResponse): string {
  return `${route.method} ${route.path} -> ${response.statusCode} ${String(response.body).slice(0, 200)}`;
}

describe('admin-only areas with authentication enabled', () => {
  let client: DynamoDBDocumentClient;
  let adminToken: string;
  let operatorToken: string;
  let operatorApiToken: string;
  const priorSkipAuth = process.env.SKIP_AUTH;

  before(async () => {
    process.env.SKIP_AUTH = 'false';
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, ADMIN_ID, { name: 'Areas admin', email: ADMIN_EMAIL, role: 'admin' });
    await createUserWithId(client, OPERATOR_ID, { name: 'Areas operator', email: OPERATOR_EMAIL, role: 'operator' });
    adminToken = await humanBearer(client, ADMIN_ID);
    operatorToken = await humanBearer(client, OPERATOR_ID);
    operatorApiToken = (await createApiToken(client, {
      userId: OPERATOR_ID, issuedBy: ADMIN_ID, label: 'areas-test', scopes: ['newsletter:write', 'cards:write'],
    })).token;
  });

  after(async () => {
    if (priorSkipAuth === undefined) delete process.env.SKIP_AUTH;
    else process.env.SKIP_AUTH = priorSkipAuth;
    await stopLocal();
  });

  function invoke(route: RouteCase, headers: Record<string, string> = {}): Promise<LambdaResponse> {
    const [path, queryString] = route.path.split('?');
    const queryStringParameters = queryString
      ? Object.fromEntries(new URLSearchParams(queryString).entries())
      : null;
    return handler({
      httpMethod: route.method,
      path,
      queryStringParameters,
      headers,
      body: route.body === undefined ? null : JSON.stringify(route.body),
    }, {});
  }

  const asOperator = (route: RouteCase) => invoke(route, { Authorization: `Bearer ${operatorToken}` });
  const asAdmin = (route: RouteCase) => invoke(route, { Authorization: `Bearer ${adminToken}` });

  for (const route of ADMIN_ONLY_ROUTES) {
    it(`refuses an operator on ${route.method} ${route.path} as the ${route.area} area`, async () => {
      const response = await asOperator(route);
      assert.strictEqual(response.statusCode, 403, describeResponse(route, response));
      const body = parsed(response);
      assert.deepStrictEqual(Object.keys(body), ['error', 'code', 'area']);
      assert.strictEqual(body.code, 'admin_only_area');
      assert.strictEqual(body.area, route.area);
      assert.match(body.error, / is available to admin accounts only$/);
    });

    it(`lets an admin past the gate on ${route.method} ${route.path}`, async () => {
      const response = await asAdmin(route);
      assert.notStrictEqual(parsed(response).code, 'admin_only_area', describeResponse(route, response));
    });
  }

  it('refuses an operator who also sends admin identity headers', async () => {
    for (const route of ADMIN_ONLY_ROUTES) {
      const response = await invoke(route, {
        Authorization: `Bearer ${operatorToken}`,
        'x-user-id': ADMIN_ID,
        'x-user-role': 'admin',
        'x-portal-auth': 'true',
      });
      assert.strictEqual(parsed(response).code, 'admin_only_area', describeResponse(route, response));
    }
  });

  it('refuses an operator API token the same way as a signed-in operator', async () => {
    // Paths the token scopes themselves allow, so the refusal is the area gate.
    for (const route of [
      { area: 'crm', method: 'GET', path: '/api/sponsor-crm/newsletters' },
      { area: 'crm', method: 'GET', path: '/api/sponsor-crm/organizations' },
      { area: 'email-queue', method: 'GET', path: '/api/email-queue' },
      { area: 'email-queue', method: 'GET', path: `/api/email-queue/items/${QUEUE_ITEM}` },
      { area: 'email-queue', method: 'POST', path: `/api/email-queue/items/${QUEUE_ITEM}/hold`, body: { revision: 1 } },
    ]) {
      const response = await invoke(route, { Authorization: `Bearer ${operatorApiToken}` });
      assert.strictEqual(response.statusCode, 403, describeResponse(route, response));
      assert.strictEqual(parsed(response).code, 'admin_only_area', describeResponse(route, response));
      assert.strictEqual(parsed(response).area, route.area);
    }
    const open = await invoke({ method: 'GET', path: '/api/cards' }, { Authorization: `Bearer ${operatorApiToken}` });
    assert.strictEqual(open.statusCode, 200, describeResponse({ method: 'GET', path: '/api/cards' }, open));
  });

  it('keeps promotion mail reaching the outbox while the outbox itself is closed to the operator', async () => {
    // The Content queue is open: an operator prepares an email there, and the
    // owner's approval queues it in process, never through /api/email-queue.
    await client.send(new PutCommand({
      TableName: TABLE_TEMPLATES,
      Item: { PK: 'TEMPLATE#areas-webinar', SK: 'TEMPLATE#areas-webinar', id: 'areas-webinar', type: 'webinar', name: 'Webinar', version: 1, taskDefinitions: [] },
    }));
    await client.send(new PutCommand({
      TableName: TABLE_CARDS,
      Item: {
        PK: 'CARD#areas-card', SK: 'CARD#areas-card', id: 'areas-card', version: 1, title: 'Areas webinar', status: 'active', stage: 'preparation',
        anchorDate: '2092-07-20', taskCount: 0, openTaskCount: 0, templateId: 'areas-webinar', templateVersion: 1,
        templateDefinitionSnapshot: { taskRefs: [] }, selectedOptionalGroups: [],
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }));
    await createUserWithId(client, OWNER_ID, { name: 'Areas owner', email: OWNER_WORK_EMAIL, role: 'admin' });
    const asOwner = async (route: RouteCase) => invoke(route, { Authorization: `Bearer ${await humanBearer(client, OWNER_ID)}` });

    const createRoute = {
      method: 'POST',
      path: '/api/promotion/units',
      body: {
        occasionKey: 'card:areas-card', channel: 'email', title: 'Webinar reminder', body: 'The webinar starts soon.',
        target: 'subscriber@example.test', plannedDate: '2092-07-15', plannedTime: '11:00', scheduleMode: 'dataops-auto',
      },
    };
    const created = await asOperator(createRoute);
    assert.strictEqual(created.statusCode, 201, describeResponse(createRoute, created));
    const unit = parsed(created).unit;

    const approveRoute = { method: 'POST', path: `/api/promotion/units/${unit.id}/approve`, body: { version: unit.version } };
    const refused = await asOperator(approveRoute);
    assert.strictEqual(parsed(refused).code, 'promotion_owner_required', describeResponse(approveRoute, refused));
    const approved = await asOwner(approveRoute);
    assert.strictEqual(approved.statusCode, 200, describeResponse(approveRoute, approved));
    const dispatch = parsed(approved).unit.autoDispatch;
    assert.strictEqual(dispatch.status, 'queued');
    const queued = await getEmailQueueItem(client, dispatch.queueId);
    assert.strictEqual(queued?.status, 'scheduled');
    assert.strictEqual(queued?.source, 'promotion-auto-dispatch');

    // The scheduled reconcile has no account attached and is idempotent.
    const rerun = await reconcileAutoDispatch(client, { now: new Date().toISOString(), unitIds: [unit.id] });
    assert.deepStrictEqual(rerun.queued, []);

    // The operator still follows the email from the Content queue...
    const unitRoute = { method: 'GET', path: '/api/promotion/units' };
    const listed = await asOperator(unitRoute);
    assert.strictEqual(listed.statusCode, 200, describeResponse(unitRoute, listed));
    assert.ok(listed.body.includes(dispatch.queueId), 'the unit reports its dispatch state');
    // ...and the outbox record stays closed to them and open to an admin.
    const itemRoute = { method: 'GET', path: `/api/email-queue/items/${dispatch.queueId}` };
    assert.strictEqual(parsed(await asOperator(itemRoute)).code, 'admin_only_area');
    const shown = await asAdmin(itemRoute);
    assert.strictEqual(shown.statusCode, 200, describeResponse(itemRoute, shown));
    assert.strictEqual(parsed(shown).item.id, dispatch.queueId);
  });

  describe('email attachments', () => {
    const SHA = 'c'.repeat(64);
    const actor = (id: string, role: 'admin' | 'operator'): VerifiedActor => ({
      id, role, isAdmin: role === 'admin', testBypass: false,
      user: { id, name: id, email: `${id}@example.test`, role, createdAt: '2026-01-01T00:00:00.000Z' },
    });
    const operator = actor(OPERATOR_ID, 'operator');
    const admin = actor(ADMIN_ID, 'admin');
    /** The sender worker and other service identities carry no workspace user. */
    const service: VerifiedActor = { id: 'service-agent', user: null, role: 'operator', isAdmin: true, testBypass: false };
    const stored = { filename: 'closed-name.pdf', contentType: 'application/pdf', sizeBytes: 4321, sha256: SHA };
    const closed: Record<string, string> = {};
    let taskFileId = '';

    before(async () => {
      closed['a library document'] = String((await createLibraryDocument(client, {
        ...stored, title: 'Closed', dossier: 'Sponsors', docType: 'contract', lifecycle: 'active', tags: [],
        storageProvider: 's3', storagePath: 'library/closed-name.pdf', storageUri: 's3://library-test/library/closed-name.pdf', createdBy: ADMIN_ID,
      })).id);
      closed['a file filed under the library task id'] = (await createFile(client, { ...stored, taskId: 'library', storagePath: 'tasks/other/closed-name.pdf' })).id;
      closed['a file stored in the library task folder'] = (await createFile(client, { ...stored, taskId: 'some-task', storagePath: 'tasks/library/closed-name.pdf' })).id;
      taskFileId = (await createFile(client, { ...stored, filename: 'task-proof.pdf', taskId: 'some-task', storagePath: 'tasks/some-task/task-proof.pdf' })).id;
    });

    for (const label of ['a library document', 'a file filed under the library task id', 'a file stored in the library task folder']) {
      it(`refuses an operator ${label} and says nothing about it`, async () => {
        const outcome = await resolveAttachments(client, [{ fileId: closed[label] }], operator);
        assert.strictEqual(outcome.ok, false);
        const text = JSON.stringify(outcome);
        assert.ok(!outcome.ok && outcome.code === ATTACHMENT_FORBIDDEN, text);
        for (const secret of ['closed-name', '4321', SHA]) assert.ok(!text.includes(secret), `${secret} must not be reported`);
      });

      it(`refuses the whole request when ${label} sits beside an open file`, async () => {
        const outcome = await resolveAttachments(client, [{ fileId: taskFileId }, { fileId: closed[label] }], operator);
        assert.ok(!outcome.ok && outcome.code === ATTACHMENT_FORBIDDEN, JSON.stringify(outcome));
      });

      it(`resolves ${label} for an admin and for a service identity`, async () => {
        for (const reader of [admin, service]) {
          const outcome = await resolveAttachments(client, [{ fileId: closed[label] }], reader);
          assert.ok(outcome.ok, JSON.stringify(outcome));
          assert.deepStrictEqual(outcome.value, [{ fileId: closed[label], name: 'closed-name.pdf', contentType: 'application/pdf', sizeBytes: 4321, sha256: SHA }]);
        }
      });
    }

    it('resolves an ordinary Task file for an operator', async () => {
      const outcome = await resolveAttachments(client, [{ fileId: taskFileId }], operator);
      assert.ok(outcome.ok, JSON.stringify(outcome));
      assert.strictEqual(outcome.value[0].name, 'task-proof.pdf');
    });
  });

  for (const route of OPEN_ROUTES) {
    it(`keeps ${route.method} ${route.path} open to an operator`, async () => {
      const response = await asOperator(route);
      assert.notStrictEqual(parsed(response).code, 'admin_only_area', describeResponse(route, response));
      // Some of these want parameters; none may refuse the account itself.
      assert.ok(![401, 403].includes(response.statusCode), describeResponse(route, response));
    });
  }

  it('gives an operator the user list without other accounts\' emails', async () => {
    const response = await asOperator({ method: 'GET', path: '/api/users' });
    assert.strictEqual(response.statusCode, 200, response.body);
    assert.ok(!response.body.includes(ADMIN_EMAIL), 'another account\'s email must not be listed');
    const users: Array<Record<string, unknown>> = parsed(response).users;
    const admin = users.find((user) => user.id === ADMIN_ID)!;
    assert.deepStrictEqual(admin, { id: ADMIN_ID, name: 'Areas admin', role: 'admin', disabled: false });
    const self = users.find((user) => user.id === OPERATOR_ID)!;
    assert.strictEqual(self.email, OPERATOR_EMAIL);
    assert.ok(Array.isArray(parsed(response).formerUsers));
  });

  it('gives an admin the complete user list', async () => {
    const response = await asAdmin({ method: 'GET', path: '/api/users' });
    assert.strictEqual(response.statusCode, 200, response.body);
    const users: Array<Record<string, unknown>> = parsed(response).users;
    assert.strictEqual(users.find((user) => user.id === OPERATOR_ID)!.email, OPERATOR_EMAIL);
    assert.strictEqual(users.find((user) => user.id === ADMIN_ID)!.email, ADMIN_EMAIL);
  });

  it('keeps reporting the role on /api/me', async () => {
    assert.strictEqual(parsed(await asOperator({ method: 'GET', path: '/api/me' })).user.role, 'operator');
    assert.strictEqual(parsed(await asAdmin({ method: 'GET', path: '/api/me' })).user.role, 'admin');
  });

  for (const route of [
    { method: 'GET', path: '/api/contracts/some-contract/signing?token=signer-token' },
    { method: 'POST', path: '/api/contracts/some-contract/sign', body: { token: 'signer-token', typedName: 'A Signer', consent: true } },
    { method: 'POST', path: '/api/contracts/some-contract/decline', body: { token: 'signer-token' } },
    { method: 'POST', path: '/api/contracts/some-contract/phone-status', body: { token: 'signer-token' } },
  ]) {
    it(`hands a signed-in operator's signing request to the token check: ${route.method} ${route.path}`, async () => {
      const response = await asOperator(route);
      assert.notStrictEqual(parsed(response).code, 'admin_only_area', describeResponse(route, response));
      // The contract routes decide: this contract does not exist.
      assert.strictEqual(parsed(response).code, 'contract_not_found', describeResponse(route, response));
    });
  }

  it('accepts the signing token from the x-contract-token header', async () => {
    const route = { method: 'GET', path: '/api/contracts/some-contract/signing' };
    const response = await invoke(route, { Authorization: `Bearer ${operatorToken}`, 'x-contract-token': 'signer-token' });
    assert.strictEqual(parsed(response).code, 'contract_not_found', describeResponse(route, response));
  });

  it('refuses a signing-page path that carries no signing token', async () => {
    const route = { method: 'GET', path: '/api/contracts/some-contract/signing' };
    const response = await asOperator(route);
    assert.strictEqual(parsed(response).code, 'admin_only_area', describeResponse(route, response));
  });

  for (const route of SIGNER_LOOKALIKES) {
    it(`does not let a junk signing token open ${route.method} ${route.path}`, async () => {
      const response = await asOperator(route);
      assert.strictEqual(response.statusCode, 403, describeResponse(route, response));
      assert.strictEqual(parsed(response).code, 'admin_only_area', describeResponse(route, response));
      assert.strictEqual(parsed(response).area, 'documents');
    });
  }

  it('leaves the anonymous signer flow to the contract routes', async () => {
    const route = { method: 'GET', path: '/api/contracts/some-contract/signing?token=signer-token' };
    const response = await invoke(route);
    assert.strictEqual(parsed(response).code, 'contract_not_found', describeResponse(route, response));
  });
});

describe('adminOnlyAreaForRequest', () => {
  const event = (overrides: Partial<LambdaEvent> = {}): LambdaEvent => ({ headers: {}, body: null, ...overrides } as LambdaEvent);
  const area = (method: string, path: string, overrides: Partial<LambdaEvent> = {}) => adminOnlyAreaForRequest(method, path, event(overrides));

  it('maps every closed prefix to its area', () => {
    const expected: Array<[string, AdminOnlyArea]> = [
      ['/api/finance', 'finance'],
      ['/api/finance/summary', 'finance'],
      ['/api/reconcile', 'finance'],
      ['/api/reconcile/runs/1', 'finance'],
      ['/api/tuition', 'finance'],
      ['/api/vies/check', 'finance'],
      ['/api/bookkeeping', 'bookkeeping'],
      ['/api/bookkeeping/inventory/items', 'bookkeeping'],
      ['/api/bookkeeping/invoices', 'bookkeeping'],
      ['/api/sponsor-crm', 'crm'],
      ['/api/sponsor-crm/directory/people', 'crm'],
      ['/api/sales-campaigns', 'sales-campaigns'],
      ['/api/sales-campaigns/abc/targets', 'sales-campaigns'],
      ['/api/email-queue', 'email-queue'],
      ['/api/email-queue/forecast', 'email-queue'],
      ['/api/email-queue/items/abc/review', 'email-queue'],
      ['/api/document-library', 'documents'],
      ['/api/document-library/abc/content', 'documents'],
      ['/api/contracts', 'documents'],
      ['/api/contracts/abc', 'documents'],
      ['/api/users/abc', 'users'],
    ];
    for (const [path, expectedArea] of expected) {
      assert.strictEqual(area('GET', path), expectedArea, path);
    }
  });

  it('matches whole path segments only', () => {
    for (const path of [
      '/api/financex',
      '/api/finance-reports',
      '/api/bookkeepingx',
      '/api/sponsor-crmx',
      '/api/sponsor-docs',
      '/api/sales-campaignsx',
      '/api/email-queuex',
      '/api/email-templates',
      '/api/email-templates/send',
      '/api/text-templates',
      '/api/queue',
      '/api/document-libraryx',
      '/api/documents',
      '/api/documents/abc',
      '/api/contractsx',
      '/api/usersx',
      '/api/user',
      '/api/v1/finance',
      '/finance',
      '/api',
      '/',
    ]) {
      assert.strictEqual(area('GET', path), null, path);
    }
  });

  it('ignores a trailing slash and a query string', () => {
    assert.strictEqual(area('GET', '/api/finance/'), 'finance');
    assert.strictEqual(area('GET', '/api/finance//'), 'finance');
    assert.strictEqual(area('GET', '/api/finance?x=1'), 'finance');
    assert.strictEqual(area('GET', '/api/finance/summary/?x=/api/cards'), 'finance');
    assert.strictEqual(area('GET', '/api/cards?next=/api/finance'), null);
  });

  it('opens only the read of the user collection', () => {
    assert.strictEqual(area('GET', '/api/users'), null);
    assert.strictEqual(area('get', '/api/users/'), null);
    assert.strictEqual(area('GET', '/api/users?x=1'), null);
    assert.strictEqual(area('POST', '/api/users'), 'users');
    assert.strictEqual(area('HEAD', '/api/users'), 'users');
    assert.strictEqual(area('GET', '/api/users/abc'), 'users');
    assert.strictEqual(area('GET', '/api/users/abc/handover'), 'users');
  });

  it('opens the exact signing-page requests that carry a signing token', () => {
    const query = { queryStringParameters: { token: 't' } };
    const header = { headers: { 'X-Contract-Token': 't' } };
    const body = (value: unknown) => ({ body: JSON.stringify(value) });
    assert.strictEqual(area('GET', '/api/contracts/abc/signing', query), null);
    assert.strictEqual(area('get', '/api/contracts/abc/signing', header), null);
    assert.strictEqual(area('POST', '/api/contracts/abc/sign', body({ token: 't' })), null);
    assert.strictEqual(area('POST', '/api/contracts/abc/decline', header), null);
    assert.strictEqual(area('POST', '/api/contracts/abc/approve', body({ token: 't' })), null);
    assert.strictEqual(area('POST', '/api/contracts/abc/request-link', body({ token: 't' })), null);
    assert.strictEqual(area('POST', '/api/contracts/abc/phone-upload', body({ token: 't' })), null);

    assert.strictEqual(area('GET', '/api/contracts/abc/signing'), 'documents');
    assert.strictEqual(area('GET', '/api/contracts/abc/signing', { queryStringParameters: { token: '' } }), 'documents');
    assert.strictEqual(area('POST', '/api/contracts/abc/sign', body({ token: 7 })), 'documents');
    assert.strictEqual(area('POST', '/api/contracts/abc/sign', body({ nested: { token: 't' } })), 'documents');
    assert.strictEqual(area('POST', '/api/contracts/abc/sign', { body: '{"token": "t"' }), 'documents');
    // Staff routes, or signer paths in a shape the signer handler never serves.
    assert.strictEqual(area('GET', '/api/contracts', query), 'documents');
    assert.strictEqual(area('GET', '/api/contracts/abc', query), 'documents');
    assert.strictEqual(area('GET', '/api/contracts/abc/pdf', query), 'documents');
    assert.strictEqual(area('GET', '/api/contracts/abc/signing/', query), 'documents');
    assert.strictEqual(area('GET', '/api/contracts/abc/approve', query), 'documents');
    assert.strictEqual(area('POST', '/api/contracts/abc/signing', query), 'documents');
    assert.strictEqual(area('PUT', '/api/contracts/abc/sign', query), 'documents');
    assert.strictEqual(area('GET', '/api/contracts/abc/extra/signing', query), 'documents');
    assert.strictEqual(area('POST', '/api/contracts/abc/send', body({ token: 't' })), 'documents');
    // A signing token opens nothing outside the contract routes.
    assert.strictEqual(area('GET', '/api/document-library/abc/signing', query), 'documents');
    assert.strictEqual(area('GET', '/api/finance/abc/signing', query), 'finance');
  });
});

describe('teamUserListing', () => {
  const users: User[] = [
    { id: 'a', name: 'Ada', email: 'ada@example.test', createdAt: '2026-01-01T00:00:00.000Z', role: 'admin', preferences: { theme: 'dark' } },
    { id: 'o', name: 'Oli', email: 'oli@example.test', createdAt: '2026-01-02T00:00:00.000Z', role: 'operator', picture: 'https://lh3.googleusercontent.com/a/x' },
    { id: 'd', name: 'Dee', email: 'dee@example.test', createdAt: '2026-01-03T00:00:00.000Z', role: 'operator', disabled: true },
  ];

  it('returns the records untouched for an admin reader', () => {
    assert.strictEqual(teamUserListing(users, users[0]), users);
  });

  it('leaves a request with no workspace user unreduced', () => {
    assert.strictEqual(teamUserListing(users, null), users);
  });

  it('reduces other accounts for a non-admin reader and keeps their own record', () => {
    assert.deepStrictEqual(teamUserListing(users, users[1]), [
      { id: 'a', name: 'Ada', role: 'admin', disabled: false },
      users[1],
      { id: 'd', name: 'Dee', role: 'operator', disabled: true },
    ]);
    assert.deepStrictEqual(teamUserListing(users, users[2])[1], {
      id: 'o', name: 'Oli', role: 'operator', disabled: false, picture: 'https://lh3.googleusercontent.com/a/x',
    });
  });

  it('treats an account without a role as non-admin', () => {
    const reader: User = { id: 'n', name: 'No role', email: 'n@example.test', createdAt: '2026-01-04T00:00:00.000Z' };
    assert.strictEqual(teamUserListing(users, reader).some((user) => 'email' in user), false);
  });
});
