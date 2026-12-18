// Forwarded invoices arrive by email and live in document storage; a browser
// test gets a stateful synthetic stand-in for /api/bookkeeping/invoices so the
// review can be driven end to end. Every name, number and amount is invented.
// Invoice ids are 64 hex characters.
const invoiceId = (character) => character.repeat(64);
const REQUIRED = ['counterparty', 'description', 'paymentEvidence', 'invoiceNumber', 'accountContext', 'transactionDate', 'paidDate', 'amount', 'amountEur', 'currency'];
const missingOf = (fields) => REQUIRED.filter((name) => !String(fields[name] || '').trim());
const OPERATOR = '00000000-0000-0000-0000-000000000001';

function syntheticInvoices() {
  const base = (key, fields, more = {}) => ({
    id: invoiceId(key), revision: 1, status: 'pending', fields: { archiveRequired: true, quantity: 1, ...fields },
    extraction: { method: 'template:synthetic', evidence: ['labeled total with EUR currency'], issues: [], documentType: 'invoice' },
    source: { intakeItemIds: ['intake-synthetic'], artifactId: 'artifact-synthetic', checksum: 'e'.repeat(64) },
    destinations: { dropbox: { state: 'pending', operationId: 'op-archive' }, sheets: { state: 'pending', operationId: 'op-sheet' } },
    audit: [{ action: 'staged', actor: 'email-intake', at: '2026-12-10T08:14:00.000Z', revision: 1 }],
    createdAt: '2026-12-10T08:14:00.000Z', updatedAt: '2026-12-10T08:14:00.000Z',
    duplicateInvoiceIds: [], missingEvidence: missingOf(fields), publicationStatus: 'not-confirmed', ...more,
  });
  const paid = { paidDate: '2026-12-03', amountEur: '1190.00', paymentEvidence: 'Bank statement line 3 Dec', accountContext: 'Business account' };
  const published = {
    dropbox: { state: 'verified', operationId: 'op-archive', reference: 'Invoices 2026 / synthetic.pdf' },
    sheets: { state: 'verified', operationId: 'op-sheet', reference: 'Expenses 2026, row 9' },
  };
  return [
    // Complete: ready to verify.
    base('a', {
      counterparty: 'Northwind Hosting', description: 'Cloud hosting, November', transactionDate: '2026-12-01', amount: '1190.00', currency: 'EUR',
      invoiceNumber: 'INV-0412', netAmount: '1000.00', vatAmount: '190.00', vatRate: '19', grossAmountEur: '1190.00', category: 'Infrastructure', ...paid,
    }),
    // Foreign currency, in an earlier month than the others, payment not entered yet, with what the reader reported as codes.
    base('b', {
      counterparty: 'Lumen Analytics', description: 'Product analytics', transactionDate: '2026-11-27', amount: '468.00', currency: 'USD',
      invoiceNumber: 'LA-88213', grossAmountEur: '431.18', exchangeRate: '1.0854', exchangeRateDate: '2026-11-27', exchangeRateSource: 'ecb',
    }, { extraction: { method: 'openai', evidence: ['labeled total with USD currency'], issues: ['missing:vatRate', 'disagreement:gross', 'confidence:medium'], documentType: 'receipt' } }),
    // Two drafts with the same provider and number.
    base('c', { counterparty: 'Example Print Shop', description: 'Stickers', transactionDate: '2026-12-08', amount: '84.50', currency: 'EUR', invoiceNumber: 'R-5512' },
      { duplicateInvoiceIds: [invoiceId('e')] }),
    base('e', { counterparty: 'Example Print Shop', description: 'Stickers, second copy', transactionDate: '2026-12-09', amount: '84.50', currency: 'EUR', invoiceNumber: 'R-5512' },
      { duplicateInvoiceIds: [invoiceId('c')] }),
    // Verified, publication did not finish.
    base('d', { counterparty: 'Polar Mail', description: 'Transactional email', transactionDate: '2026-12-02', amount: '59.00', currency: 'EUR', invoiceNumber: 'PM-77', ...paid, amountEur: '59.00' }, {
      status: 'confirmed', publicationStatus: 'incomplete',
      destinations: { dropbox: { state: 'verified', operationId: 'op-archive', reference: 'Invoices 2026 / Polar Mail PM-77.pdf' }, sheets: { state: 'blocked', operationId: 'op-sheet', error: 'The sheet did not confirm the row' } },
    }),
    // Verified and published.
    base('1', {
      counterparty: 'Harbor Telecom', description: 'Office internet, November', transactionDate: '2026-11-28', amount: '49.90', currency: 'EUR', invoiceNumber: 'HT-2291',
      netAmount: '41.93', vatAmount: '7.97', vatRate: '19', category: 'Office', ...paid, paidDate: '2026-11-30', amountEur: '49.90',
    }, {
      status: 'confirmed', publicationStatus: 'complete', destinations: published,
      verification: { revision: 2, actor: OPERATOR, at: '2026-12-11T09:30:00.000Z' },
      audit: [
        { action: 'staged', actor: 'email-intake', at: '2026-12-10T08:14:00.000Z', revision: 1 },
        { action: 'verified', actor: OPERATOR, at: '2026-12-11T09:30:00.000Z', revision: 2 },
        { action: 'published', actor: 'system', at: '2026-12-11T09:30:04.000Z', revision: 2 },
      ],
    }),
    // Rejected.
    base('2', { counterparty: 'Quill Stationery', description: 'Order confirmation, not an invoice', transactionDate: '2026-12-05', amount: '18.40', currency: 'EUR', invoiceNumber: 'Q-104' }, {
      status: 'rejected',
      audit: [
        { action: 'staged', actor: 'email-intake', at: '2026-12-10T08:14:00.000Z', revision: 1 },
        { action: 'rejected', actor: OPERATOR, at: '2026-12-12T11:05:00.000Z', revision: 1 },
      ],
    }),
  ];
}

// A one-page PDF with a few lines of text, so the document column has a real file to show.
function syntheticInvoicePdf(lines = ['Northwind Hosting', 'Invoice INV-0412', 'Total 1,190.00 EUR']) {
  const text = lines.map((line, index) => `BT /F1 ${index ? 12 : 18} Tf 72 ${760 - index * 28} Td (${line.replace(/[()\\]/g, '')}) Tj ET`).join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

/** Serves the synthetic invoices to `page`; returns the records and the writes the page made. */
async function mockInvoices(page, { baseURL = '', documentBody } = {}) {
  const items = syntheticInvoices();
  const calls = [];
  const reads = [];
  // `documentBody` ({ contentType, body }) stands in for the PDF where a
  // screenshot cannot capture the browser's own PDF viewer.
  await page.route('**/synthetic-invoice.pdf*', (route) => route.fulfill(documentBody
    ? { status: 200, ...documentBody }
    : { status: 200, contentType: 'application/pdf', headers: { 'content-disposition': 'inline' }, body: syntheticInvoicePdf() }));
  await page.route(/\/api\/bookkeeping\/invoices(\/|\?|$)/, async (route) => {
    const request = route.request();
    const tail = new URL(request.url()).pathname.replace('/api/bookkeeping/invoices', '');
    const method = request.method();
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (method === 'GET') reads.push(tail);
    if (tail === '' && method === 'GET') return json(200, { items });
    if (tail === '/readiness') return json(200, { ready: true, checks: [{ name: 'source-storage', ready: true, message: 'ok' }] });
    const match = /^\/([a-f0-9]{64})(?:\/([\w-]+))?$/.exec(tail);
    const record = match && items.find((item) => item.id === match[1]);
    if (!record) return json(404, { error: 'Not found' });
    if (method === 'GET') return json(200, match[2] === 'document' ? { url: `${baseURL}/synthetic-invoice.pdf`, expiresIn: 300 } : record);
    const body = JSON.parse(request.postData() || '{}');
    calls.push({ method, action: match[2] || 'save', id: record.id, body });
    if (body.revision !== record.revision) return json(409, { error: 'Review changed: reload the current revision' });
    const at = '2026-12-18T10:00:00.000Z';
    if (method === 'PUT') {
      Object.assign(record.fields, body.fields);
      record.revision += 1;
      record.missingEvidence = missingOf(record.fields);
      record.audit.push({ action: 'corrected', actor: OPERATOR, at, revision: record.revision });
    }
    if (match[2] === 'verify' || body.verified) {
      if (record.missingEvidence.length) return json(409, { error: 'payment-or-invoice-evidence-required' });
      Object.assign(record, { status: 'confirmed', publicationStatus: 'complete', verification: { revision: record.revision, actor: OPERATOR, at } });
      record.destinations = { dropbox: { state: 'verified', operationId: 'op-archive', reference: 'Invoices 2026 / synthetic.pdf' }, sheets: { state: 'verified', operationId: 'op-sheet', reference: 'Expenses 2026, row 12' } };
    }
    if (match[2] === 'reject') record.status = 'rejected';
    if (match[2] === 'retry') { record.publicationStatus = 'complete'; record.destinations.sheets = { state: 'verified', operationId: 'op-sheet', reference: 'Expenses 2026, row 13' }; }
    return json(200, record);
  });
  return { items, calls, reads };
}

module.exports = { invoiceId, mockInvoices, syntheticInvoicePdf, syntheticInvoices };
