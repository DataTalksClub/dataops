import { createUserWithId } from '../src/db/users';
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBDocumentClient as DocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_SPONSOR_CRM } from '../src/db/tableNames';
import { handler } from '../src/handler';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import type { LambdaResponse } from '../src/types';

const ADMIN_ID = '00000000-0000-0000-0000-00000000000a';
const OPERATOR_ID = '00000000-0000-0000-0000-00000000000b';
const ROUTE = '/api/sponsor-crm/admin/type-index/restamp';
const ORG_PK = 'ORGANIZATION#restamp-org';
const HISTORY_PK = 'HISTORY#organization:restamp-org';

describe('sponsor CRM type index restamp (one-off)', () => {
  let client: DynamoDBDocumentClient;
  // Without the stamping wrapper: a row as the deployed bundle wrote it while it matched no command.
  let raw: DynamoDBDocumentClient;
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    raw = DocumentClient.from(new DynamoDBClient({
      region: 'us-east-1', endpoint: `http://127.0.0.1:${port}`, credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }));
    await createUserWithId(client, ADMIN_ID, { name: 'Restamp Admin', email: 'restamp-admin@example.test', role: 'admin' });
    await createUserWithId(client, OPERATOR_ID, { name: 'Restamp Operator', email: 'restamp-operator@example.test', role: 'operator' });
  });
  after(stopLocal);

  const invoke = (method: string, path: string, body?: unknown, userId = ADMIN_ID): Promise<LambdaResponse> => {
    const url = new URL(path, 'http://crm-restamp.test');
    return handler({
      httpMethod: method,
      path: url.pathname,
      headers: { 'x-user-id': userId },
      queryStringParameters: Object.fromEntries(url.searchParams),
      body: body === undefined ? null : JSON.stringify(body),
    }, {}) as Promise<LambdaResponse>;
  };
  const data = (response: LambdaResponse) => JSON.parse(response.body);
  const stored = (pk: string, sk = pk) => raw.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: { PK: pk, SK: sk }, ConsistentRead: true }));
  const listed = async () => data(await invoke('GET', '/api/sponsor-crm/directory/companies?search=Restamp%20Org&active=all')).total;

  it('previews by default, stamps only on dryRun:false, and makes the row listable again', async () => {
    await raw.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: { PK: ORG_PK, SK: ORG_PK, id: 'restamp-org', displayName: 'Restamp Org', version: 4, createdAt: 'x', updatedAt: 'x' } }));
    await raw.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: { PK: HISTORY_PK, SK: 'h1', id: 'h1' } }));
    assert.equal(await listed(), 0);

    const preview = await invoke('POST', ROUTE);
    assert.equal(preview.statusCode, 200);
    assert.equal(data(preview).mode, 'dry-run');
    assert.equal(data(preview).applied, 0);
    assert.equal(data(preview).byType.ORGANIZATION, 1, 'only the indexed row is planned; history is not');
    assert.equal((await stored(ORG_PK)).Item?.GSI5PK, undefined, 'a dry run writes nothing');

    const applied = await invoke('POST', ROUTE, { dryRun: false });
    assert.equal(applied.statusCode, 200);
    assert.equal(data(applied).mode, 'applied');
    assert.equal(data(applied).applied, 1);
    assert.equal(data(applied).done, true);
    assert.equal(data(applied).nextCursor, null);
    assert.equal((await stored(ORG_PK)).Item?.GSI5PK, 'ORGANIZATION');
    assert.equal((await stored(ORG_PK)).Item?.version, 4, 'the record itself is untouched');
    assert.equal((await stored(HISTORY_PK, 'h1')).Item?.GSI5PK, undefined, 'rows outside the index stay outside it');
    assert.equal(await listed(), 1);

    const again = await invoke('POST', ROUTE, { dryRun: false });
    assert.equal(data(again).planned, 0, 'idempotent');
  });

  it('is an admin-only write', async () => {
    const refused = await invoke('POST', ROUTE, { dryRun: false }, OPERATOR_ID);
    assert.equal(refused.statusCode, 403);
    assert.match(data(refused).error, /active admin/);
    assert.equal((await invoke('GET', ROUTE)).statusCode, 405);
  });

  it('refuses what it cannot honour instead of guessing', async () => {
    assert.equal((await invoke('POST', ROUTE, { cursor: 'not-a-cursor' })).statusCode, 400);
    assert.equal((await invoke('POST', ROUTE, { cursor: 7 })).statusCode, 400);
    assert.equal((await invoke('POST', ROUTE, { maxPages: 0 })).statusCode, 400);
    assert.equal((await invoke('POST', ROUTE, { dryRun: 'no' })).statusCode, 400);
    const bounded = await invoke('POST', ROUTE, { maxPages: '1000' });
    assert.equal(bounded.statusCode, 200);
  });
});
