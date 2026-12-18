// Synthetic books for the record pages of Bookkeeping: posted transactions
// with and without a document, a split payment, and two bank statements whose
// lines have no transaction. Every name and amount is invented.
const crypto = require('crypto');
const { syntheticStatementPdf } = require('./bookkeeping-statement');
const { syntheticInvoicePdf } = require('./synthetic-invoices');

const MONTH = '2026-08';

async function send(baseURL, method, path, body) {
  const response = await fetch(`${baseURL}${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`${method} ${path} ${response.status}: ${await response.text()}`);
  return response.status === 204 ? null : response.json();
}

/** Stores a PDF the way the portal does: declared, uploaded to its own address, verified. */
async function storeDocument(baseURL, { filename, documentType = 'invoice', bytes, accountId, statementMonth }) {
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const ownership = { idempotencyKey: crypto.randomUUID() };
  const prepared = await send(baseURL, 'POST', '/api/bookkeeping/documents/prepare', {
    sha256, byteSize: bytes.length, documentType, originalFilename: filename, ...ownership, sourceRef: `e2e-${sha256.slice(0, 24)}`,
    ...(accountId ? { accountId, statementMonth } : {}),
  });
  if (prepared.outcome === 'existing') return prepared.document;
  const uploaded = await fetch(prepared.uploadUrl, { method: 'PUT', headers: prepared.uploadHeaders || { 'content-type': 'application/pdf' }, body: bytes });
  if (!uploaded.ok) throw new Error(`upload ${filename} ${uploaded.status}`);
  return (await send(baseURL, 'POST', `/api/bookkeeping/documents/${prepared.document.id}/complete`, ownership)).document;
}

const pdf = (...lines) => syntheticInvoicePdf(lines);

async function seedBookkeepingRecords(baseURL) {
  const post = (path, body) => send(baseURL, 'POST', path, body);
  const transaction = async (fields) => {
    const created = await post('/api/bookkeeping/transactions', { transactionDate: `${MONTH}-05`, currency: 'EUR', entryType: 'expense', ...fields });
    return created.item || created.transaction || created;
  };
  const attach = async (transactionId, filename, ...lines) => {
    const document = await storeDocument(baseURL, { filename, bytes: pdf(...lines) });
    await post('/api/bookkeeping/links', { documentId: document.id, transactionId, coverageType: 'evidence' });
    return document;
  };

  const { accounts } = await post('/api/bookkeeping/accounts/setup');
  // A later month, so August is not the month Bookkeeping opens on and its address names it.
  await transaction({ counterparty: 'Later Vendor', description: 'September service', amount: '10.00', category: 'Office', transactionDate: '2026-09-02' });
  const withDocument = await transaction({
    counterparty: 'Northwind Hosting', description: 'Cloud hosting, August', amount: '119.00', subtype: 'Subscription', category: 'Infrastructure',
  });
  const invoice = await attach(withDocument.id, 'northwind-hosting-august.pdf', 'Northwind Hosting', 'Invoice NH-0812', 'Total 119.00 EUR');
  const bare = await transaction({ counterparty: 'Example Cafe', description: 'Team lunch', amount: '42.40', transactionDate: `${MONTH}-07` });
  const income = await transaction({
    counterparty: 'Synthetic Sponsor', description: 'Newsletter slot', amount: '1500.00', entryType: 'income', transactionDate: `${MONTH}-09`,
  });
  const split = await transaction({
    counterparty: 'Harbor Marketplace', description: 'Two orders, one card payment', amount: '90.00', transactionDate: `${MONTH}-11`,
  });
  const first = await attach(split.id, 'harbor-order-1.pdf', 'Harbor Marketplace', 'Order 1', 'Total 60.00 EUR');
  const second = await attach(split.id, 'harbor-order-2.pdf', 'Harbor Marketplace', 'Order 2', 'Total 30.00 EUR');
  await send(baseURL, 'PUT', `/api/bookkeeping/transactions/${split.id}/allocations`, { allocations: [
    { documentId: first.id, counterparty: 'Harbor Marketplace', description: 'Desk lamp', amount: '60.00', currency: 'EUR', category: 'Office' },
    { documentId: second.id, counterparty: 'Harbor Marketplace', description: 'Cables', amount: '30.00', currency: 'EUR', category: 'Office' },
  ] });

  // Two statements, one line each: one keeps waiting for its receipt, the other is recorded as a bank fee.
  for (const [index, bank] of ['finom', 'revolut'].entries()) {
    const statement = await storeDocument(baseURL, {
      filename: `synthetic-statement-${bank}.pdf`, documentType: 'bank-statement', bytes: await syntheticStatementPdf(bank),
      accountId: accounts[index].id, statementMonth: MONTH,
    });
    await post('/api/reconcile/statements/import', { documentId: statement.id, period: MONTH });
  }
  const month = await send(baseURL, 'GET', `/api/reconcile/months/${MONTH}`);
  const line = (counterparty) => month.rows.find((row) => row.bank?.counterparty === counterparty && !row.ledger).bank;
  const awaiting = line('Example Hosting');
  const fee = line('Example Tools');
  await post(`/api/reconcile/months/${MONTH}/exception`, { row: fee.key, kind: 'bank_fee', note: 'Synthetic card fee' });
  return { month: MONTH, withDocument, invoice, bare, income, split, awaiting, fee };
}

module.exports = { seedBookkeepingRecords, send, storeDocument, MONTH };
