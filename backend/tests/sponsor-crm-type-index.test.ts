import { before, after, describe, it } from 'node:test';
import assert from 'node:assert';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand, BatchWriteCommand, type DynamoDBDocumentClient as DocClient } from '@aws-sdk/lib-dynamodb';

import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { backfillSponsorCrmEntityType } from '../scripts/backfill-sponsor-crm-entity-type';
import { getClient } from '../src/db/client';
import { createUserWithId } from '../src/db/users';
import { setDefaultAssignee } from '../src/db/workspaceSettings';
import { createOrganizationAtomic, listCrmItems, listCrmRecords, withCrmReadSnapshot } from '../src/db/sponsorCrm';
import { entityTypeOf, entityTypeOfPrefix, stampSponsorCrmWrite } from '../src/db/sponsorCrmTypeIndex';
import { TABLE_SPONSOR_CRM, TABLE_TASKS } from '../src/db/tableNames';
import { handler } from '../src/handler';

describe('sponsor CRM type index: stamping', () => {
  it('derives the type from PK for indexed types only', () => {
    assert.equal(entityTypeOf('DEAL#1'), 'DEAL');
    assert.equal(entityTypeOf('NEWSLETTER-ISSUE#1'), 'NEWSLETTER-ISSUE');
    assert.equal(entityTypeOf('SPONSOR_FINANCE_PAYMENT#d#p'), 'SPONSOR_FINANCE_PAYMENT');
    for (const pk of ['HISTORY#deal-1', 'MESSAGE#1', 'MESSAGE_TARGET#deal:1', 'COMMUNICATION#1', 'DEAL_COMMUNICATION#1', 'CONTRACT-HISTORY#1', 'SPONSOR_FINANCE_CLAIM#x', 'DEAL', undefined]) {
      assert.equal(entityTypeOf(pk), undefined, String(pk));
    }
    assert.equal(entityTypeOfPrefix('CONTACT#'), 'CONTACT');
    assert.throws(() => entityTypeOfPrefix('CONTACT'), /not an indexed entity type/);
  });

  it('stamps Put, TransactWrite and BatchWrite items on the CRM table without mutating them', () => {
    const item = { PK: 'DEAL#1', SK: 'DEAL#1', id: '1' };
    const put = new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: item });
    assert.deepEqual(stampSponsorCrmWrite(put), ['DEAL']);
    assert.equal(put.input.Item!.GSI5PK, 'DEAL');
    assert.equal((item as Record<string, unknown>).GSI5PK, undefined, 'caller object untouched');

    const transact = new TransactWriteCommand({ TransactItems: [
      { Put: { TableName: TABLE_SPONSOR_CRM, Item: { PK: 'CONTACT#1', SK: 'CONTACT#1' } } },
      { Put: { TableName: TABLE_SPONSOR_CRM, Item: { PK: 'HISTORY#contact:1', SK: 'x' } } },
      { Put: { TableName: TABLE_TASKS, Item: { PK: 'DEAL#elsewhere', SK: 'x' } } },
      { Update: { TableName: TABLE_SPONSOR_CRM, Key: { PK: 'ORGANIZATION#1', SK: 'ORGANIZATION#1' }, UpdateExpression: 'ADD version :one' } },
    ] });
    assert.deepEqual(stampSponsorCrmWrite(transact), ['CONTACT', 'ORGANIZATION']);
    const items = transact.input.TransactItems!;
    assert.equal(items[0].Put!.Item!.GSI5PK, 'CONTACT');
    assert.equal(items[1].Put!.Item!.GSI5PK, undefined, 'history stays out of the sparse index');
    assert.equal(items[2].Put!.Item!.GSI5PK, undefined, 'other tables are untouched');

    const batch = new BatchWriteCommand({ RequestItems: { [TABLE_SPONSOR_CRM]: [{ PutRequest: { Item: { PK: 'LEAD#1', SK: 'LEAD#1' } } }] } });
    stampSponsorCrmWrite(batch);
    assert.equal(batch.input.RequestItems![TABLE_SPONSOR_CRM][0].PutRequest!.Item!.GSI5PK, 'LEAD');
  });

  it('stamps commands even when a bundler renames colliding SDK command classes', () => {
    class RenamedPutCommand extends PutCommand {}
    Object.defineProperty(RenamedPutCommand, 'name', { value: 'PutCommand63' });
    class RenamedTransactWriteCommand extends TransactWriteCommand {}
    Object.defineProperty(RenamedTransactWriteCommand, 'name', { value: 'TransactWriteCommand18' });

    const tx = new RenamedTransactWriteCommand({
      TransactItems: [{ Put: { TableName: TABLE_SPONSOR_CRM, Item: { PK: 'ORGANIZATION#bundled-1', SK: 'ORGANIZATION#bundled-1' } } }],
    });
    assert.equal(tx.constructor.name, 'TransactWriteCommand18');
    assert.deepEqual(stampSponsorCrmWrite(tx), ['ORGANIZATION']);
    assert.equal(tx.input.TransactItems![0].Put!.Item!.GSI5PK, 'ORGANIZATION');

    const put = new RenamedPutCommand({ TableName: TABLE_SPONSOR_CRM, Item: { PK: 'CONTACT#bundled-2', SK: 'CONTACT#bundled-2' } });
    assert.equal(put.constructor.name, 'PutCommand63');
    assert.deepEqual(stampSponsorCrmWrite(put), ['CONTACT']);
    assert.equal(put.input.Item!.GSI5PK, 'CONTACT');
  });
});

describe('sponsor CRM type index: storage', () => {
  let client: DocClient;
  let raw: DocClient;
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    // A client without the stamping wrapper stands in for rows written before
    // the index existed.
    raw = DynamoDBDocumentClient.from(new DynamoDBClient({
      region: 'us-east-1', endpoint: `http://127.0.0.1:${port}`, credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }));
  });
  after(stopLocal);

  it('lists a type through the index and never returns other row kinds', async () => {
    const { item } = await createOrganizationAtomic(client, { displayName: 'Indexed Org' }, 'tester');
    const stored = (await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: { PK: `ORGANIZATION#${item.id}`, SK: `ORGANIZATION#${item.id}` } }))).Item!;
    assert.equal(stored.GSI5PK, 'ORGANIZATION');
    const organizations = await listCrmRecords(client, 'organization');
    assert.ok(organizations.some((org) => org.id === item.id));
    assert.ok(organizations.every((org) => org.GSI5PK === undefined));
    assert.ok((await listCrmItems(client, 'CONTACT#')).every((row) => String(row.PK).startsWith('CONTACT#')));
  });

  it('backfill is a dry run by default, stamps legacy rows on apply, and is idempotent', async () => {
    await raw.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: { PK: 'DEAL#legacy-1', SK: 'DEAL#legacy-1', id: 'legacy-1', version: 1, createdAt: 'x', updatedAt: 'x' } }));
    await raw.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: { PK: 'CONTACT#legacy-2', SK: 'CONTACT#legacy-2', id: 'legacy-2', version: 3, createdAt: 'x', updatedAt: 'x' } }));
    await raw.send(new PutCommand({ TableName: TABLE_SPONSOR_CRM, Item: { PK: 'HISTORY#legacy-1', SK: 'h1', id: 'h1' } }));
    assert.ok(!(await listCrmRecords(client, 'deal')).some((deal) => deal.id === 'legacy-1'), 'unstamped rows are not listed');

    const dryRun = await backfillSponsorCrmEntityType(client, { apply: false });
    assert.equal(dryRun.mode, 'dry-run');
    assert.equal(dryRun.planned, 2);
    assert.deepEqual(dryRun.byType, { DEAL: 1, CONTACT: 1 });
    assert.equal(dryRun.applied, 0);
    assert.equal((await raw.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: { PK: 'DEAL#legacy-1', SK: 'DEAL#legacy-1' } }))).Item!.GSI5PK, undefined, 'dry run writes nothing');

    const applied = await backfillSponsorCrmEntityType(client, { apply: true });
    assert.equal(applied.applied, 2);
    const contact = (await raw.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: { PK: 'CONTACT#legacy-2', SK: 'CONTACT#legacy-2' } }))).Item!;
    assert.equal(contact.GSI5PK, 'CONTACT');
    assert.equal(contact.version, 3, 'backfill never bumps the record version');
    const history = (await raw.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: { PK: 'HISTORY#legacy-1', SK: 'h1' } }))).Item!;
    assert.equal(history.GSI5PK, undefined);
    assert.ok((await listCrmRecords(client, 'deal')).some((deal) => deal.id === 'legacy-1'));

    const again = await backfillSponsorCrmEntityType(client, { apply: true });
    assert.equal(again.planned, 0);
    assert.equal(again.applied, 0);
  });

  it('memoizes each type per scope and re-reads a type after it is written', async () => {
    const queries: string[] = [];
    const observed = { send: (command: any) => {
      if (command.constructor.name === 'QueryCommand' && command.input.IndexName === 'GSI-EntityType') queries.push(command.input.ExpressionAttributeValues[':type']);
      return client.send(command);
    } } as unknown as DocClient;
    await withCrmReadSnapshot(async () => {
      await listCrmRecords(observed, 'organization');
      await listCrmRecords(observed, 'organization');
      await listCrmRecords(observed, 'deal');
      assert.deepEqual(queries, ['ORGANIZATION', 'DEAL'], 'repeat reads are served from the scope');
      const { item } = await createOrganizationAtomic(observed, { displayName: 'Written Mid-Scope' }, 'tester');
      const after = await listCrmRecords(observed, 'organization');
      assert.ok(after.some((org) => org.id === item.id), 'a write invalidates its type');
      await listCrmRecords(observed, 'deal');
      assert.deepEqual(queries, ['ORGANIZATION', 'DEAL', 'ORGANIZATION'], 'other types stay memoized');
    });
    await listCrmRecords(observed, 'deal');
    assert.equal(queries.length, 4, 'nothing is memoized outside a scope');
  });

  it('indexes new companies and people right after create, accepts name/displayName on both, and names bad/missing organization fields', async () => {
    const actorId = '00000000-0000-0000-0000-000000000002';
    await createUserWithId(client, actorId, { name: 'CRM Tester', email: 'crm-tester@example.test', role: 'admin' });
    await setDefaultAssignee(client, { defaultAssigneeId: actorId, expectedVersion: 0 });
    const invoke = (method: string, reqPath: string, body?: unknown) => {
      const url = new URL(reqPath, 'http://crm-index-regression.test');
      return handler({
        httpMethod: method,
        path: url.pathname,
        headers: {},
        queryStringParameters: Object.fromEntries(url.searchParams),
        body: body === undefined ? null : JSON.stringify(body),
      }, {});
    };

    const missingOrgName = await invoke('POST', '/api/sponsor-crm/organizations', { domain: 'noname.example' });
    assert.equal(missingOrgName.statusCode, 400);
    assert.match(JSON.parse(missingOrgName.body).error, /displayName/);

    const badOrgNotes = await invoke('POST', '/api/sponsor-crm/organizations', { name: 'Bad Notes Co', notes: 123 });
    assert.equal(badOrgNotes.statusCode, 400);
    assert.match(JSON.parse(badOrgNotes.body).error, /notes/);

    const orgRes = await invoke('POST', '/api/sponsor-crm/organizations', {
      name: 'Kalshi Regression',
      domain: 'kalshi-regression.example',
      follow_up_at: '2026-12-07',
      follow_up_status: 'open',
      sourceKey: 'kalshi-regression-org',
    });
    assert.equal(orgRes.statusCode, 201);
    const org = JSON.parse(orgRes.body);
    assert.equal(org.displayName, 'Kalshi Regression');
    assert.equal(org.name, undefined);

    const personRes = await invoke('POST', '/api/sponsor-crm/contacts', {
      displayName: 'David Regression',
      organizationId: org.id,
      emails: ['dpiegaro@kalshi-regression.example'],
      follow_up_at: '2026-12-07',
      follow_up_status: 'open',
      sourceKey: 'david-regression-contact',
    });
    assert.equal(personRes.statusCode, 201);
    const person = JSON.parse(personRes.body);
    assert.equal(person.name, 'David Regression');
    assert.equal(person.displayName, undefined);

    const companiesByDomain = JSON.parse((await invoke('GET', '/api/sponsor-crm/directory/companies?search=kalshi-regression.example&active=all')).body);
    assert.ok(companiesByDomain.items.some((item: any) => item.id === org.id), 'company visible in directory search by domain');

    const peopleByEmail = JSON.parse((await invoke('GET', '/api/sponsor-crm/directory/people?search=dpiegaro@kalshi-regression.example&active=all')).body);
    assert.ok(peopleByEmail.items.some((item: any) => item.id === person.id), 'person visible in directory search by email');

    const orgList = JSON.parse((await invoke('GET', '/api/sponsor-crm/organizations?search=Kalshi%20Regression')).body);
    assert.ok(orgList.items.some((item: any) => item.id === org.id), 'company visible in sponsors organizations list');

    const followups = JSON.parse((await invoke('GET', '/api/sponsor-crm/followups')).body);
    assert.ok(followups.records.some((rec: any) => rec.id === org.id && rec.follow_up_at === '2026-12-07'), 'company follow-up visible');
    assert.ok(followups.records.some((rec: any) => rec.id === person.id && rec.follow_up_at === '2026-12-07'), 'person follow-up visible');

    const allCompanies = JSON.parse((await invoke('GET', '/api/sponsor-crm/directory/companies?limit=100')).body);
    const shortPrefix = org.id.slice(0, 8);
    assert.equal(allCompanies.items.filter((item: any) => item.id.startsWith(shortPrefix)).length, 1, 'short-id prefix resolves newly created company');
  });
});
