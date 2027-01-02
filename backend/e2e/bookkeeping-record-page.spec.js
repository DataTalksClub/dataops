const { test, expect } = require('@playwright/test');
const { createDocsCacheRoot } = require('./helpers/docs-content-root');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');
const { seedBookkeepingRecords, send, MONTH } = require('./helpers/bookkeeping-records');
const { invoiceId, mockInvoices, syntheticInvoicePdf } = require('./helpers/synthetic-invoices');

// Every row of the Bookkeeping table opens the same kind of screen: a record
// page with the way back, the head, the one next step, the values and, where
// the record has one, its document beside it. A posted transaction, a split
// payment, a statement line without a transaction and a forwarded invoice are
// that page; none of them is a dialog over the table. Synthetic data only.
let server;
let books;
test.beforeAll(async () => {
  server = await startOwnedTestServer({
    environment: { SPONSOR_FINANCE_ENABLED: 'true', DTC_CACHE_ROOT: createDocsCacheRoot('bookkeeping-record-page') },
  });
  books = await seedBookkeepingRecords(server.baseURL);
});
test.afterAll(async () => stopOwnedTestServer(server));

async function open(browser, url, viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ baseURL: server.baseURL, viewport });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  if (url) await page.goto(url);
  return { context, page, errors };
}
// The seeded books are dated 2026, and only dates in the current year are shown without it.
const readInBooksYear = (page) => page.clock.setFixedTime(new Date('2026-12-15T10:00:00Z'));
const record = (page) => page.locator('.bk-record-page');
const transactionUrl = (id) => `/bookkeeping/transactions/${id}`;
const lineUrl = (line) => `/bookkeeping/statement-lines/${MONTH}/${encodeURIComponent(line.key)}`;
const at = (url) => new RegExp(`${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
const pdfFile = (name, ...lines) => ({ name, mimeType: 'application/pdf', buffer: syntheticInvoicePdf(lines) });

// The one shape: the way back by name, the kind, the counterparty as the only
// heading of the page, the state, the amount first among the facts, the next
// step said once, and nothing of the table around it.
async function expectRecordPage(page, { back, kind, title, badges, next }) {
  const article = record(page);
  await expect(article.locator('h1')).toHaveText(title);
  await expect(page.locator('h1')).toHaveCount(1);
  await expect(article.locator('.dk-record__back')).toHaveText(back);
  await expect(article.locator('.dk-record__context')).toHaveText(kind);
  await expect(article.locator('.dk-record__state .dk-badge')).toHaveText(badges);
  await expect(article.locator('.dk-record__fact').first()).toHaveClass(/dk-record__fact--data/);
  await expect(article.locator('.dk-next')).toHaveCount(1);
  await expect(article.locator('.dk-next__text')).toHaveText(next);
  expect(await article.locator('.dk-button--primary').count()).toBeLessThanOrEqual(1);
  await expect(page.locator('.bookkeeping-ledger, [data-period-toolbar], dialog[open]')).toHaveCount(0);
  // No sentence explains a block: states are badges, the step is said in the band.
  await expect(article.locator('.bk-tx-note, .dk-callout, .dk-record__section > p, .dk-next__meta')).toHaveCount(0);
  const tops = await article.evaluate((element) => ['.dk-record__back', '.dk-record__title', '.dk-record__state', '.dk-next', '.dk-record__body']
    .map((selector) => element.querySelector(selector).getBoundingClientRect().top));
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
}

test('every row of a month opens the same record page, by a real link, and the way back returns to the month', async ({ browser }) => {
  const { context, page, errors } = await open(browser);
  await mockInvoices(page, { baseURL: server.baseURL });
  const checkIt = 'Check it against the PDF, then mark it reviewed';
  const kinds = [
    { row: `[data-tx="${books.withDocument.id}"]`, url: transactionUrl(books.withDocument.id), kind: 'Expense', title: 'Northwind Hosting', badges: ['Pending review'], next: checkIt },
    { row: `[data-tx="${books.bare.id}"]`, url: transactionUrl(books.bare.id), kind: 'Expense', title: 'Example Cafe', badges: ['Pending review', 'No invoice'], next: 'Attach the invoice' },
    { row: `[data-tx="${books.income.id}"]`, url: transactionUrl(books.income.id), kind: 'Income', title: 'Synthetic Sponsor', badges: ['Pending review', 'No invoice'], next: 'Attach the invoice' },
    { row: `[data-allocation-parent="${books.split.id}"]`, url: transactionUrl(books.split.id), kind: 'Expense', title: 'Harbor Marketplace', badges: ['Pending review'], next: checkIt },
    { row: `[data-bank-only="${books.awaiting.key}"]`, url: lineUrl(books.awaiting), kind: 'Statement line', title: 'Example Hosting', badges: ['Pending review', 'No receipt'], next: 'Attach the receipt or invoice' },
    { row: `[data-bank-only="${books.fee.key}"]`, url: lineUrl(books.fee), kind: 'Statement line · Bank fee', title: 'Example Tools', badges: ['Recorded'], next: 'Nothing left to do' },
  ];
  await page.goto(`/bookkeeping?month=${MONTH}`);
  for (const { row: selector, url, ...shape } of kinds) {
    const row = page.locator(`.bk-table ${selector}`).first();
    await expect(row.locator('a[data-record-link]')).toHaveAttribute('href', url);
    // A click anywhere on the row opens what its link names.
    await row.locator('.bk-col-date').click();
    await expect(page).toHaveURL(at(url));
    await expectRecordPage(page, { back: 'Bookkeeping, August 2026', ...shape });
    await record(page).locator('.dk-record__back').click();
    await expect(page).toHaveURL(at(`/bookkeeping?month=${MONTH}`));
    await expect(row).toBeVisible();
  }
  // A forwarded invoice that is not posted yet is the same page.
  await page.goto('/bookkeeping?month=2026-11');
  await page.locator(`[data-pending-invoice="${invoiceId('b')}"] .bk-col-date`).click();
  await expect(page).toHaveURL(at(`/bookkeeping/invoices/${invoiceId('b')}`));
  await expectRecordPage(page, { back: 'Bookkeeping, November 2026', kind: 'Receipt', title: 'Lumen Analytics', badges: ['To review'], next: '4 values still needed' });
  await page.goBack();

  // The row's link is real: a modified click opens the record in a new tab and the month stays.
  await page.goto(`/bookkeeping?month=${MONTH}`);
  const link = page.locator(`[data-tx="${books.withDocument.id}"] a[data-record-link]`);
  const [tab] = await Promise.all([context.waitForEvent('page'), link.click({ modifiers: ['ControlOrMeta'] })]);
  await expect(tab).toHaveURL(at(transactionUrl(books.withDocument.id)));
  await expect(tab.locator('.bk-tx-record h1')).toHaveText('Northwind Hosting');
  await expect(page).toHaveURL(at(`/bookkeeping?month=${MONTH}`));
  // The Deal chip and the row's controls are not the row's link.
  await page.locator(`[data-tx="${books.bare.id}"] [data-inline-field="subtype"]`).click();
  await expect(page).toHaveURL(at(`/bookkeeping?month=${MONTH}`));
  expect(errors).toEqual([]);
  await context.close();
});

test('a transaction opens before suggested matches and accepts edits while they load', async ({ browser }) => {
  const { context, page, errors } = await open(browser);
  const id = books.bare.id;
  let releaseSuggestions;
  const delayed = new Promise((resolve) => { releaseSuggestions = resolve; });
  try {
    await page.route(`**/api/bookkeeping/transactions/${id}/suggestions`, async (route) => {
      await delayed;
      await route.fulfill({ json: { documents: [{ id: 'synthetic-suggestion', filename: 'synthetic-suggestion.pdf' }] } });
    });
    await page.goto(transactionUrl(id));
    await expect(record(page).locator('h1')).toHaveText('Example Cafe');
    await expect(record(page).getByText('Loading suggestions…')).toBeVisible();
    const description = record(page).getByRole('textbox', { name: 'What for' });
    await description.fill('Synthetic unsaved change');
    await description.evaluate((input) => input.setSelectionRange(2, 8));
    releaseSuggestions();
    await expect(record(page).getByRole('button', { name: 'Attach', exact: true })).toBeVisible();
    await expect(description).toHaveValue('Synthetic unsaved change');
    await expect(description).toBeFocused();
    expect(await description.evaluate((input) => [input.selectionStart, input.selectionEnd])).toEqual([2, 8]);
    expect(errors).toEqual([]);
  } finally {
    releaseSuggestions();
    await context.close();
  }
});

test('the address of a transaction opens it in one wave with its document beside it, and never reads the ledger', async ({ browser }) => {
  const { context, page, errors } = await open(browser);
  await readInBooksYear(page);
  const reads = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^\/api\/(bookkeeping|reconcile|finance)\//.test(url.pathname)) reads.push(`${request.method()} ${url.pathname}`);
  });
  const id = books.withDocument.id;
  await page.goto(transactionUrl(id));
  await expectRecordPage(page, { back: 'Bookkeeping', kind: 'Expense', title: 'Northwind Hosting', badges: ['Pending review'], next: 'Check it against the PDF, then mark it reviewed' });
  const article = record(page);
  await expect(article.locator('.dk-record__fact')).toHaveText(['−€119.00', '5 Aug']);
  // The attached PDF sits beside the record and stays while the record scrolls.
  const frame = article.locator('.dk-record__document iframe');
  await expect(frame).toHaveAttribute('title', 'Invoice PDF');
  await expect(article.locator('.dk-record__document')).toHaveAttribute('aria-label', 'northwind-hosting-august.pdf');
  const boxes = await page.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    return { column: box('.dk-record__column'), paper: box('.dk-record__document'), viewport: innerHeight, wide: document.documentElement.scrollWidth <= innerWidth };
  });
  expect(boxes.paper.left).toBeGreaterThanOrEqual(boxes.column.right);
  expect(boxes.paper.bottom).toBeLessThanOrEqual(boxes.viewport);
  expect(boxes.wide).toBe(true);
  // What can be changed is a form; the one filled button is the step.
  await expect(article.locator('[name=description]')).toHaveValue('Cloud hosting, August');
  await expect(article.locator('[name=category]')).toHaveValue('Infrastructure');
  await expect(article.locator('.dk-button--primary')).toHaveText(['Mark reviewed']);
  await expect(article.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  // The record with what it shows, its suggestions, and the PDF's address: no ledger, no list of every document or link, no month.
  // The shell keeps the network busy on a cold load, so the reads are polled for and then given a moment to stay as they are.
  const expected = [
    `GET /api/bookkeeping/documents/${books.invoice.id}/download`,
    `GET /api/bookkeeping/transactions/${id}/record`,
    `GET /api/bookkeeping/transactions/${id}/suggestions`,
  ];
  await expect.poll(() => [...reads].sort()).toEqual(expected);
  await page.waitForTimeout(1000);
  expect([...reads].sort()).toEqual(expected);
  await page.reload();
  await expect(article.locator('h1')).toHaveText('Northwind Hosting');
  // Opened by its address, the way back is Bookkeeping itself.
  await article.getByRole('link', { name: 'Bookkeeping' }).click();
  await expect(page).toHaveURL(/\/bookkeeping$/);
  await expect(page.getByRole('heading', { name: 'Bookkeeping', exact: true })).toBeVisible();
  // The addresses a transaction had while it was a dialog land on its page.
  for (const old of [`/bookkeeping?month=${MONTH}&tx=${id}`, `/inventory?tx=${id}`]) {
    await page.goto(old);
    await expect(page).toHaveURL(at(transactionUrl(id)));
    await expect(article.locator('h1')).toHaveText('Northwind Hosting');
  }
  expect(errors).toEqual([]);
  await context.close();
});

test('a transaction without a document keeps the reading column; the PDF is attached, the category set and the row reviewed on the page', async ({ browser }) => {
  const created = await send(server.baseURL, 'POST', '/api/bookkeeping/transactions', {
    transactionDate: `${MONTH}-20`, counterparty: 'Quill Stationery', description: 'Paper', amount: '64.90', currency: 'EUR', entryType: 'expense',
  });
  const id = (created.item || created.transaction || created).id;
  const { context, page, errors } = await open(browser, transactionUrl(id));
  const article = record(page);
  await expectRecordPage(page, { back: 'Bookkeeping', kind: 'Expense', title: 'Quill Stationery', badges: ['Pending review', 'No invoice'], next: 'Attach the invoice' });
  // No document: no pane for one, the record at the reading measure, and uploading the PDF is the one filled button.
  await expect(article.locator('.dk-record__document, [data-tx-open-pdf]')).toHaveCount(0);
  expect((await article.boundingBox()).width).toBeLessThanOrEqual(896);
  await expect(article.locator('.dk-button--primary')).toHaveText(['Upload PDF']);
  await expect(article.locator('.dk-record__actions').getByRole('button', { name: 'Mark reviewed' })).toHaveCount(1);

  const chooser = page.waitForEvent('filechooser');
  await article.getByRole('button', { name: 'Upload PDF' }).click();
  await (await chooser).setFiles(pdfFile('quill-receipt.pdf', 'Quill Stationery', 'Receipt Q-104', 'Total 64.90 EUR'));
  await expect(page.locator('[data-record-status]')).toHaveText('Attached the invoice.');
  await expect(article.locator('.dk-record__document')).toHaveAttribute('aria-label', 'quill-receipt.pdf');
  await expect(article.locator('.dk-record__document iframe')).toBeVisible();
  await expect(article.getByRole('button', { name: 'Open PDF' })).toHaveCount(1);
  // The next thing: the category, marked once at its field.
  await expect(article.locator('.dk-record__state .dk-badge')).toHaveText(['Pending review', 'No category']);
  await expect(article.locator('.dk-next__text')).toHaveText('Set the category');
  await expect(article.locator('[data-tx-needed]')).toHaveCount(1);
  await article.getByRole('button', { name: 'Go to Category' }).click();
  await expect(article.locator('[name=category]')).toBeFocused();
  await article.locator('[name=category]').selectOption('Infrastructure');
  await article.locator('[name=subtype]').selectOption('Subscription');
  await article.locator('[name=description]').fill('Paper and pens');
  await expect(article.locator('[data-tx-unsaved]')).toBeVisible();
  await article.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.locator('[data-record-status]')).toHaveText('Saved.');
  await expect(article.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  const saved = await send(server.baseURL, 'GET', `/api/bookkeeping/transactions/${id}`);
  expect(saved).toMatchObject({ description: 'Paper and pens', category: 'Infrastructure', subtype: 'Subscription' });
  // Then the review, in the band; its undo is the one item of the More menu.
  await expect(article.locator('.dk-record__state .dk-badge')).toHaveText(['Pending review']);
  await expect(article.locator('.dk-next__text')).toHaveText('Check it against the PDF, then mark it reviewed');
  await expect(article.getByRole('button', { name: 'Mark reviewed' })).toHaveCount(1);
  await article.getByRole('button', { name: 'Mark reviewed' }).click();
  await expect(article.locator('.dk-record__state .dk-badge')).toHaveText(['Reviewed']);
  await expect(article.locator('.dk-next__text')).toHaveText('Nothing left to do');
  await expect(article.locator('.dk-button--primary')).toHaveCount(0);
  await article.getByRole('button', { name: 'More actions' }).click();
  await expect(article.getByRole('menuitem')).toHaveText(['Set back to pending review']);
  await article.getByRole('menuitem', { name: 'Set back to pending review' }).click();
  await expect(article.locator('.dk-record__state .dk-badge')).toHaveText(['Pending review']);
  expect(errors).toEqual([]);
  await context.close();
});

test('a statement line awaiting its receipt takes the PDF and becomes its transaction on the same page; a recorded line only reads', async ({ browser }) => {
  const { context, page, errors } = await open(browser);
  await readInBooksYear(page);
  await page.goto(lineUrl(books.fee));
  const article = record(page);
  await expectRecordPage(page, { back: 'Bookkeeping', kind: 'Statement line · Bank fee', title: 'Example Tools', badges: ['Recorded'], next: 'Nothing left to do' });
  await expect(article.locator('.dk-record__fact')).toHaveText(['−€27.00', '15 Aug', 'Revolut Business']);
  await expect(article.locator('.dk-button--primary, .dk-record__document')).toHaveCount(0);
  await expect(article.getByRole('button', { name: 'Open statement' })).toHaveCount(1);

  const reads = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^\/api\/(bookkeeping|reconcile)\//.test(url.pathname) && request.method() === 'GET') reads.push(url.pathname);
  });
  await page.goto(lineUrl(books.awaiting));
  await expectRecordPage(page, { back: 'Bookkeeping', kind: 'Statement line', title: 'Example Hosting', badges: ['Pending review', 'No receipt'], next: 'Attach the receipt or invoice' });
  await expect(article.locator('.dk-record__fact')).toHaveText(['−€18.50', '12 Aug', 'Finom EUR']);
  expect(reads).toEqual([`/api/reconcile/months/${MONTH}`]);
  const chooser = page.waitForEvent('filechooser');
  await article.getByRole('button', { name: 'Upload PDF' }).click();
  await (await chooser).setFiles(pdfFile('example-hosting-receipt.pdf', 'Example Hosting', 'Receipt', 'Total 18.50 EUR'));
  // The line is booked with its receipt: the transaction opens in its place, the same layout with the PDF beside it.
  await expect(page).toHaveURL(/\/bookkeeping\/transactions\/[^/?]+$/);
  await expectRecordPage(page, { back: 'Bookkeeping', kind: 'Expense', title: 'Example Hosting', badges: ['Pending review', 'No category'], next: 'Set the category' });
  await expect(article.locator('.dk-record__document')).toHaveAttribute('aria-label', 'example-hosting-receipt.pdf');
  await expect(article.locator('.dk-record__fact')).toHaveText(['−€18.50', '12 Aug', 'Finom EUR']);
  const booked = page.url();
  // The line's own address leads to that transaction from now on.
  await page.goto(lineUrl(books.awaiting));
  await expect(page).toHaveURL(booked);
  await page.goto('/bookkeeping/statement-lines/2026-08/no-such-line');
  await expect(article.locator('h1')).toHaveText('Statement line not found');
  expect(errors).toEqual([]);
  await context.close();
});

test('a verified invoice and the transaction booked from it are the same page with the same PDF beside it', async ({ browser }) => {
  // The payment the verified invoice was booked as.
  const created = await send(server.baseURL, 'POST', '/api/bookkeeping/transactions', {
    transactionDate: '2026-12-01', paidDate: '2026-12-03', counterparty: 'Northwind Hosting', description: 'Cloud hosting, November',
    amount: '1190.00', currency: 'EUR', entryType: 'expense', category: 'Infrastructure',
  });
  const id = (created.item || created.transaction || created).id;
  const { context, page, errors } = await open(browser);
  const { calls } = await mockInvoices(page, { baseURL: server.baseURL });
  // Invoices are synthetic here, so the link from the payment to its invoice is added to what the server answers.
  const fromInvoice = (transaction) => (transaction.id === id
    ? { ...transaction, invoiceId: invoiceId('a'), invoiceNumber: 'INV-0412', documentArtifactId: 'artifact-synthetic' } : transaction);
  let verified = false;
  await page.route('**/api/bookkeeping/transactions', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    // The payment exists once the invoice is verified.
    return route.fulfill({ response, json: { ...body, items: body.items.filter((item) => verified || item.id !== id).map(fromInvoice) } });
  });
  await page.route(`**/api/bookkeeping/transactions/${id}/record`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({ response, json: { ...body, transaction: fromInvoice(body.transaction) } });
  });
  const layout = () => page.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const round = ({ left, top, width }) => ({ left: Math.round(left), top: Math.round(top), width: Math.round(width) });
    const title = box('.dk-record__title');
    return {
      column: round(box('.dk-record__column')), paper: round(box('.dk-record__document')), title: { left: Math.round(title.left), top: Math.round(title.top) },
      pdf: document.querySelector('.dk-record__document iframe').getAttribute('src'),
    };
  });

  await page.goto('/bookkeeping?month=2026-12');
  await page.locator(`[data-pending-invoice="${invoiceId('a')}"] .bk-col-date`).click();
  await expectRecordPage(page, { back: 'Bookkeeping, December 2026', kind: 'Invoice', title: 'Northwind Hosting', badges: ['To review'], next: 'Check the values against the PDF, then verify' });
  await expect(record(page).locator('.dk-record__document iframe')).toBeVisible();
  const asDraft = await layout();
  verified = true;
  await record(page).getByRole('button', { name: 'Verify and publish' }).click();
  await expect.poll(() => calls.length).toBe(1);
  // Verified: back on the month, where the same row is now a posted transaction.
  await expect(page).toHaveURL(/\/bookkeeping(\?month=2026-12)?$/);
  await expect(page.locator(`[data-pending-invoice="${invoiceId('a')}"]`)).toHaveCount(0);
  const posted = page.locator(`.bk-table [data-tx="${id}"]`);
  await expect(posted).toContainText('Northwind Hosting');
  await posted.locator('.bk-col-date').click();
  await expect(page).toHaveURL(at(transactionUrl(id)));
  await expectRecordPage(page, { back: 'Bookkeeping, December 2026', kind: 'Expense', title: 'Northwind Hosting', badges: ['Pending review'], next: 'Check it against the PDF, then mark it reviewed' });
  await expect(record(page).locator('.dk-record__document iframe')).toBeVisible();
  // The same head position, the same column, the same PDF: only the state and the step changed.
  expect(await layout()).toEqual(asDraft);
  await expect(record(page).locator('.dk-record__document')).toHaveAttribute('aria-label', 'Invoice INV-0412');
  // The invoice it was booked from stays one named link away, with how it was read and published.
  await expect(record(page).getByRole('link', { name: 'No. INV-0412' })).toHaveAttribute('href', `/bookkeeping/invoices/${invoiceId('a')}`);
  expect(errors).toEqual([]);
  await context.close();
});

test('on a phone a transaction is one column with its PDF behind a button, and nothing scrolls sideways', async ({ browser }) => {
  const { context, page, errors } = await open(browser, transactionUrl(books.split.id), { width: 390, height: 844 });
  const article = record(page);
  await expect(article.locator('h1')).toHaveText('Harbor Marketplace');
  await expect(article.locator('.dk-record__document')).toBeHidden();
  await expect(article.getByRole('button', { name: 'Open PDF' })).toBeVisible();
  // A split payment lists its invoice rows, and its second file by name.
  await expect(article.locator('[data-tx-allocations] .bk-tx-row')).toHaveCount(2);
  await expect(article.locator('[data-tx-documents] .bk-tx-row')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // The PDF is not read while its column is not shown.
  const downloads = [];
  page.on('request', (request) => { if (/\/documents\/[^/]+\/download/.test(request.url())) downloads.push(request.url()); });
  await page.reload();
  await expect(article.locator('h1')).toHaveText('Harbor Marketplace');
  await page.waitForTimeout(1000);
  expect(downloads).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});
