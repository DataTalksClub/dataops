import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { BatchWriteCommand, GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { listBookkeepingItems, listTransactions, putBookkeepingItem } from '../src/db/bookkeeping';
import { loadedBookkeepingRows, preloadBookkeepingTable, withBookkeepingReadSnapshot } from '../src/db/bookkeepingTableRead';
import { TABLE_BOOKKEEPING } from '../src/db/tableNames';
import { financeSummary } from '../src/finance/service';
import { listInvoices } from '../src/invoices/store';
import { buildMonth, loadMonthReviews, snapshot } from '../src/reconcile/monthService';
import { listStatements, saveStatement, type StatementRecord } from '../src/reconcile/service';
import { defaultStatementSelection } from '../src/reconcile/statementSelection';
import { truncateTestTables, useTestDatabase } from './helpers/db';

const pad = (n: number, width = 2) => String(n).padStart(width, '0');
const filler = 'synthetic memo '.repeat(55);

/** A bookkeeping table the size of the real one: over 1 MB, so every scan pages and every segment is used. */
async function seed(client: DynamoDBDocumentClient) {
  const items: Record<string, unknown>[] = [];
  const periods = Array.from({ length: 24 }, (_, index) => `${2025 + Math.floor(index / 12)}-${pad((index % 12) + 1)}`);
  for (let index = 0; index < 1200; index += 1) {
    const period = periods[index % periods.length];
    const id = `synthetic-tx-${pad(index, 4)}`;
    items.push({
      PK: `BOOKKEEPING#${id}`, SK: `BOOKKEEPING#${id}`, id,
      transactionDate: `${period}-${pad((index % 27) + 1)}`, paidDate: `${period}-${pad((index % 27) + 1)}`,
      counterparty: `Synthetic Vendor ${index % 40}`, description: `Synthetic line ${index}`, memo: filler,
      amount: (10 + (index % 500)).toFixed(2), currency: 'EUR', entryType: index % 5 === 0 ? 'income' : 'expense',
      category: index % 7 === 0 ? '' : 'Consulting', createdAt: `2026-01-01T00:00:${pad(index % 60)}.000Z`, updatedAt: '2026-01-02T00:00:00.000Z',
      ...(index % 11 === 0 ? { voidStatus: 'voided' } : {}),
    });
    if (index % 3 === 0) {
      const documentId = `synthetic-doc-${pad(index, 4)}`;
      items.push({
        PK: `DOCUMENT#${documentId}`, SK: `DOCUMENT#${documentId}`, id: documentId, status: 'active', documentType: 'invoice',
        filename: `${documentId}.pdf`, createdAt: `2026-01-03T00:00:${pad(index % 60)}.000Z`, facts: { amount: (10 + (index % 500)).toFixed(2), currency: 'EUR', notes: filler.slice(0, 200) },
      });
      items.push({
        PK: `LINK#${documentId}#${id}`, SK: `LINK#${documentId}#${id}`, id: `${documentId}#${id}`, documentId, transactionId: id,
        coverageType: 'evidence', createdAt: `2026-01-04T00:00:${pad(index % 60)}.000Z`,
      });
    }
    if (index % 100 === 0) {
      items.push({ PK: `SPONSOR_FINANCE_CLAIM#transaction#${id}`, SK: `SPONSOR_FINANCE_CLAIM#transaction#${id}`, sourceId: id, dealId: `synthetic-deal-${index}` });
    }
  }
  for (let index = 0; index < 50; index += 1) {
    const id = pad(index, 4).repeat(16);
    items.push({
      PK: `INVOICE#${id}`, SK: `INVOICE#${id}`, id, revision: 1, status: index % 4 === 0 ? 'pending' : 'confirmed',
      fields: { transactionDate: `2026-${pad((index % 12) + 1)}-05`, counterparty: `Synthetic Vendor ${index}`, amount: '24.00', currency: 'EUR' },
      extraction: { method: 'synthetic', evidence: [], issues: [] }, source: { intakeItemIds: [], checksum: id },
      destinations: {}, createdAt: '2026-01-05T00:00:00.000Z', updatedAt: `2026-01-05T00:${pad(index)}:00.000Z`,
    });
  }
  // Keys the lists must not pick up although they share a prefix's first letters.
  items.push({ PK: 'INVOICE_CURSOR#synthetic', SK: 'INVOICE_CURSOR#synthetic', nextRow: 4 });
  items.push({ PK: 'TAX_SCHEDULE#synthetic', SK: 'TAX_SCHEDULE#synthetic', id: 'synthetic' });
  for (let at = 0; at < items.length; at += 25) {
    await client.send(new BatchWriteCommand({ RequestItems: { [TABLE_BOOKKEEPING]: items.slice(at, at + 25).map((Item) => ({ PutRequest: { Item } })) } }));
  }
  for (const [index, period] of periods.entries()) {
    for (const accountId of ['finom', 'revolut'] as const) {
      await saveStatement(client, {
        accountId, period, filename: `synthetic-${accountId}-${period}.csv`,
        rows: Array.from({ length: 12 }, (_, row) => ({
          date: `${period}-${pad(row + 2)}`, amount: (-(10 + ((index * 12 + row) % 500))).toFixed(2), currency: 'EUR',
          counterparty: `Synthetic Vendor ${(index * 12 + row) % 40}`, reference: `Synthetic line ${index * 12 + row}`,
        })),
        balances: [{ currency: 'EUR', amount: '1000.00', asOf: `${period}-28` }],
      });
    }
  }
  // One month keeps an explicit statement selection: only its Finom statement is active.
  const june = (await listBookkeepingItems(client, 'statement')).filter((statement) => statement.period === '2026-06' && statement.accountId === 'finom');
  assert.equal(june.length, 1);
  await client.send(new PutCommand({
    TableName: TABLE_BOOKKEEPING,
    Item: {
      PK: 'RECONCILE-MONTH#2026-06', SK: 'RECONCILE-MONTH#2026-06', period: '2026-06', state: 'open', version: 1,
      decisions: { pairs: [], rejected: [], exceptions: {}, proofs: {} }, log: [], updatedAt: '2026-07-01T00:00:00.000Z',
      statementSelection: Object.fromEntries(Object.entries(defaultStatementSelection(june as unknown as StatementRecord[])).map(([key, refs]) => [key, refs])),
    },
  }));
}

/** Count storage calls made while `operation` runs. */
async function counting<T>(client: DynamoDBDocumentClient, operation: () => Promise<T>) {
  const calls = { scans: 0, gets: 0 };
  const send = client.send;
  (client as unknown as { send: unknown }).send = (...args: unknown[]) => {
    if (args[0] instanceof ScanCommand && (args[0].input as { TableName?: string }).TableName === TABLE_BOOKKEEPING) calls.scans += 1;
    if (args[0] instanceof GetCommand && (args[0].input as { TableName?: string }).TableName === TABLE_BOOKKEEPING) calls.gets += 1;
    return (send as (...a: unknown[]) => Promise<unknown>).apply(client, args);
  };
  try {
    return { result: await operation(), calls };
  } finally {
    (client as unknown as { send: unknown }).send = send;
  }
}

describe('one read of the bookkeeping table serves every list of an invocation', () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    ({ client } = await useTestDatabase());
    await truncateTestTables(client);
    await seed(client);
  });

  const lists = {
    transactions: (db: DynamoDBDocumentClient) => listTransactions(db),
    documents: (db: DynamoDBDocumentClient) => listBookkeepingItems(db, 'document'),
    links: (db: DynamoDBDocumentClient) => listBookkeepingItems(db, 'link'),
    accounts: (db: DynamoDBDocumentClient) => listBookkeepingItems(db, 'account'),
    months: (db: DynamoDBDocumentClient) => listBookkeepingItems(db, 'reconcile-month'),
    ledgerWithAudit: (db: DynamoDBDocumentClient) => listBookkeepingItems(db, 'bookkeeping'),
    invoices: (db: DynamoDBDocumentClient) => listInvoices(db),
    statements: (db: DynamoDBDocumentClient) => listStatements(db),
  };

  it('the table is large enough that a scan pages', async () => {
    const first = await client.send(new ScanCommand({ TableName: TABLE_BOOKKEEPING }));
    assert.ok(first.LastEvaluatedKey, 'more than one 1 MB page');
  });

  it('every list is identical, order included, whether it scans for its own kind or reads the preloaded table', async () => {
    const scanned: Record<string, unknown> = {};
    for (const [name, list] of Object.entries(lists)) scanned[name] = await list(client);
    assert.equal((scanned.transactions as unknown[]).length, 1200 - 110);
    assert.equal((scanned.invoices as unknown[]).length, 50);
    assert.equal((scanned.statements as unknown[]).length, 47, 'June 2026 keeps only its selected Finom statement');
    await withBookkeepingReadSnapshot(async () => {
      preloadBookkeepingTable(client);
      const { calls } = await counting(client, async () => {
        for (const [name, list] of Object.entries(lists)) assert.deepStrictEqual(await list(client), scanned[name], name);
      });
      assert.deepEqual(calls, { scans: 0, gets: 0 }, 'every list came from the one preloaded read');
    });
  });

  it('a write in the same invocation is seen by the next read', async () => {
    await withBookkeepingReadSnapshot(async () => {
      preloadBookkeepingTable(client);
      const before = await listTransactions(client);
      const { item } = await putBookkeepingItem(client, 'bookkeeping', {
        id: 'synthetic-written-in-scope', transactionDate: '2026-12-01', counterparty: 'Synthetic Late Vendor',
        description: 'Written after the preload', amount: '5.00', currency: 'EUR', entryType: 'expense',
      });
      assert.equal(loadedBookkeepingRows(), null, 'the write dropped the preloaded rows');
      const after = await listTransactions(client);
      assert.equal(after.length, before.length + 1);
      assert.ok(after.some((row) => row.id === item.id));
      // The next computation preloads again and sees it too.
      const data = await snapshot(client);
      assert.ok(data.transactions.some((row) => row.id === item.id));
    });
  });

  it('a month view, a review state and the finance summary each read the table once', async () => {
    const reference = await snapshot(client);
    for (const [name, compute] of Object.entries({
      month: () => buildMonth(client, '2026-06'),
      review: () => loadMonthReviews(client, ['2026-06']),
      summary: () => financeSummary(client, { year: '2026' }, '2026-12-18'),
    })) {
      const { calls } = await counting(client, compute);
      assert.ok(calls.scans >= 4 && calls.scans <= 12, `${name}: one parallel scan of the table, not one per kind (${calls.scans} scan calls)`);
      assert.ok(calls.gets <= 3, `${name}: month records come from the same read (${calls.gets} gets)`);
    }
    // The snapshot is built from exactly the lists compared above.
    assert.deepStrictEqual(reference.transactions, await listTransactions(client));
    assert.deepStrictEqual(reference.statements, await listStatements(client));
    assert.deepStrictEqual(reference.invoices, await listInvoices(client));
  });

  it('outside an invocation scope a preload does nothing and lists scan as before', async () => {
    preloadBookkeepingTable(client);
    assert.equal(loadedBookkeepingRows(), null);
  });
});
