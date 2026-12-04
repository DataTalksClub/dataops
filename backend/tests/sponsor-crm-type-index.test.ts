import { before, after, describe, it } from 'node:test';
import assert from 'node:assert';
import { GetCommand, PutCommand, TransactWriteCommand, BatchWriteCommand, type DynamoDBDocumentClient as DocClient } from '@aws-sdk/lib-dynamodb';

import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import { createOrganizationAtomic, listCrmItems, listCrmRecords, withCrmReadSnapshot } from '../src/db/sponsorCrm';
import { entityTypeOf, entityTypeOfPrefix, stampSponsorCrmWrite } from '../src/db/sponsorCrmTypeIndex';
import { TABLE_SPONSOR_CRM, TABLE_TASKS } from '../src/db/tableNames';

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

  it('recognises commands by class, not by class name', () => {
    // The Lambda bundle renames colliding SDK classes (esbuild emits PutCommand2).
    class PutCommand2 extends PutCommand {}
    class TransactWriteCommand2 extends TransactWriteCommand {}
    const put = new PutCommand2({ TableName: TABLE_SPONSOR_CRM, Item: { PK: 'ORGANIZATION#1', SK: 'ORGANIZATION#1' } });
    assert.deepEqual(stampSponsorCrmWrite(put), ['ORGANIZATION']);
    assert.equal(put.input.Item!.GSI5PK, 'ORGANIZATION');
    const transact = new TransactWriteCommand2({ TransactItems: [{ Put: { TableName: TABLE_SPONSOR_CRM, Item: { PK: 'CONTACT#1', SK: 'CONTACT#1' } } }] });
    assert.deepEqual(stampSponsorCrmWrite(transact), ['CONTACT']);
    assert.equal(transact.input.TransactItems![0].Put!.Item!.GSI5PK, 'CONTACT');
  });
});

describe('sponsor CRM type index: storage', () => {
  let client: DocClient;
  before(async () => {
    client = await getClient(await startLocal());
    await createTables(client);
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
});
