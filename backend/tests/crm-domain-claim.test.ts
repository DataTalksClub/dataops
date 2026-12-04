import { createUserWithId } from '../src/db/users';
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBDocumentClient as DocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_SPONSOR_CRM } from '../src/db/tableNames';
import { handler } from '../src/handler';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import type { LambdaResponse } from '../src/types';

const USER_ID = '00000000-0000-0000-0000-00000000000d';

// An HTTP invocation never returns the handler's cron-result shape.
const invoke = (method: string, path: string, body?: unknown): Promise<LambdaResponse> => {
  const url = new URL(path, 'http://crm-domain-claim.test');
  return handler({
    httpMethod: method,
    path: url.pathname,
    headers: { 'x-user-id': USER_ID },
    queryStringParameters: Object.fromEntries(url.searchParams),
    body: body === undefined ? null : JSON.stringify(body),
  }, {}) as Promise<LambdaResponse>;
};
const data = (response: any) => JSON.parse(response.body);

describe('CRM domain claim', () => {
  let client: DynamoDBDocumentClient;
  // Without the stamping wrapper, like a row the directory index does not carry.
  let raw: DynamoDBDocumentClient;
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    raw = DocumentClient.from(new DynamoDBClient({
      region: 'us-east-1', endpoint: `http://127.0.0.1:${port}`, credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }));
    await createUserWithId(client, USER_ID, { name: 'Claim Fixture', email: 'claim@example.test', role: 'admin' });
  });
  after(stopLocal);

  const storedOrg = (id: string, fields: Record<string, unknown>) => ({
    PK: `ORGANIZATION#${id}`, SK: `ORGANIZATION#${id}`, id, version: 1, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', ...fields,
  });
  const storedClaim = (domain: string, organizationId: string) => ({
    PK: `DOMAIN#${domain}`, SK: `DOMAIN#${domain}`, organizationId,
  });
  const claim = async (domain: string) => data(await invoke('GET', `/api/sponsor-crm/directory/domain/${domain}`));
  const create = async (domain: string, displayName: string) =>
    invoke('POST', '/api/sponsor-crm/organizations', { displayName, domain });

  it('names the holder in the domain read and in the refusal of a second company', async () => {
    const first = data(await invoke('POST', '/api/sponsor-crm/organizations', { displayName: 'Claim Holder', domain: 'claimed.example' }));
    assert.equal(first.domain, 'claimed.example');

    const read = await claim('claimed.example');
    assert.equal(read.domain, 'claimed.example');
    assert.equal(read.claim.organizationId, first.id);
    assert.equal(read.claim.stale, false);
    assert.deepEqual(read.claim.organization, { id: first.id, displayName: 'Claim Holder', domain: 'claimed.example', active: true });
    assert.deepEqual(read.organizations.map((org: any) => org.id), [first.id]);

    const refused = await create('claimed.example', 'Second Company');
    assert.equal(refused.statusCode, 409);
    const conflict = data(refused);
    assert.equal(conflict.error, 'Exclusive CRM reference is already claimed');
    assert.equal(conflict.code, 'domain_claimed');
    assert.equal(conflict.domain, 'claimed.example');
    assert.equal(conflict.claim.organizationId, first.id);
    assert.equal(conflict.claim.organization.displayName, 'Claim Holder');
    assert.deepEqual(conflict.organizations.map((org: any) => org.id), [first.id]);
  });

  it('reads the holder directly when the directory does not list the company', async () => {
    // The row is in the table and holds the claim, but no directory list returns it.
    await raw.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: storedOrg('unlisted-org', { displayName: 'Unlisted Holder', domain: 'unlisted.example' }) }));
    await raw.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: storedClaim('unlisted.example', 'unlisted-org') }));

    const listed = data(await invoke('GET', '/api/sponsor-crm/directory/companies?search=unlisted.example&active=all'));
    assert.equal(listed.total, 0);

    const read = await claim('unlisted.example');
    assert.equal(read.claim.organizationId, 'unlisted-org');
    assert.equal(read.claim.stale, false);
    assert.equal(read.claim.organization.displayName, 'Unlisted Holder');
    assert.deepEqual(read.organizations, []);

    const refused = await create('unlisted.example', 'Second Company');
    assert.equal(refused.statusCode, 409);
    assert.equal(data(refused).claim.organization.id, 'unlisted-org');
  });

  it('reports a stale claim when the claiming company is gone, and still refuses a second one', async () => {
    await raw.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: storedClaim('stale.example', 'deleted-org') }));

    const read = await claim('stale.example');
    assert.deepEqual(read.claim, { organizationId: 'deleted-org', organization: null, stale: true });
    assert.deepEqual(read.organizations, []);

    const refused = await create('stale.example', 'Second Company');
    assert.equal(refused.statusCode, 409);
    assert.equal(data(refused).claim.stale, true);
  });

  it('lists a company that carries a domain no claim protects', async () => {
    // Written through the stamped client, so the directory lists it; no claim row exists.
    await client.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: storedOrg('unclaimed-org', { displayName: 'Carried Domain', domain: 'carried.example' }) }));

    const read = await claim('carried.example');
    assert.equal(read.claim, null);
    assert.deepEqual(read.organizations, [{ id: 'unclaimed-org', displayName: 'Carried Domain', domain: 'carried.example', active: true }]);
  });

  it('asks about one claim whatever spelling the domain arrives in, and refuses what is not a domain', async () => {
    const first = data(await invoke('POST', '/api/sponsor-crm/organizations', { displayName: 'Spelling Holder', domain: 'spelled.example' }));
    const read = await claim('WWW.SpelLED.example');
    assert.equal(read.domain, 'spelled.example');
    assert.equal(read.claim.organizationId, first.id);
    for (const bad of ['not-a-domain', '%E0%A4%A']) {
      const response = await invoke('GET', `/api/sponsor-crm/directory/domain/${bad}`);
      assert.equal(response.statusCode, 400, bad);
    }
    assert.equal((await invoke('POST', '/api/sponsor-crm/directory/domain/spelled.example')).statusCode, 405);
  });
});
