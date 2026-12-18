/**
 * Admin-only areas, with authentication ENABLED.
 *
 * The workspace has two account categories. An admin opens everything; every
 * other account is refused finance, bookkeeping and inventory, the CRM, sales
 * campaigns, the Documents surface and account management, whichever client
 * it uses. This file drives the real bearer middleware in `src/router.ts`
 * with a real admin and a real operator, table-driven over the closed areas
 * so that adding or removing a prefix is a one-line, reviewable act.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { handler } from '../src/handler';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { humanBearer } from './helpers/human-bearer';
import { createUserWithId } from '../src/db/users';
import { createApiToken } from '../src/db/apiTokens';
import { adminOnlyAreaForRequest, teamUserListing, type AdminOnlyArea } from '../src/identity/adminOnlyAreas';
import type { LambdaEvent, LambdaResponse, User } from '../src/types';

const ADMIN_ID = 'areas-admin';
const OPERATOR_ID = 'areas-operator';
const ADMIN_EMAIL = 'areas-admin@example.test';
const OPERATOR_EMAIL = 'areas-operator@example.test';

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
  { method: 'GET', path: '/api/email-queue' },
  { method: 'GET', path: '/api/automations' },
  { method: 'GET', path: '/api/newsletter-issues' },
  { method: 'GET', path: '/api/calendar-items' },
  { method: 'GET', path: '/api/podcast-episodes' },
  { method: 'GET', path: '/api/plans' },
  { method: 'GET', path: '/api/promotion' },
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
      { method: 'GET', path: '/api/sponsor-crm/newsletters' },
      { method: 'GET', path: '/api/sponsor-crm/organizations' },
    ]) {
      const response = await invoke(route, { Authorization: `Bearer ${operatorApiToken}` });
      assert.strictEqual(response.statusCode, 403, describeResponse(route, response));
      assert.strictEqual(parsed(response).code, 'admin_only_area', describeResponse(route, response));
      assert.strictEqual(parsed(response).area, 'crm');
    }
    const open = await invoke({ method: 'GET', path: '/api/cards' }, { Authorization: `Bearer ${operatorApiToken}` });
    assert.strictEqual(open.statusCode, 200, describeResponse({ method: 'GET', path: '/api/cards' }, open));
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
