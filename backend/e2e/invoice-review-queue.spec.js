const { test, expect } = require('@playwright/test');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');

// The forwarded-invoice queue reads invoices that arrive by email and live in
// document storage; the browser gets a stateful synthetic stand-in for
// /api/bookkeeping/invoices so the review can be driven end to end.
const id = (letter) => letter.repeat(64);
const REQUIRED = ['counterparty', 'description', 'paymentEvidence', 'invoiceNumber', 'accountContext', 'transactionDate', 'paidDate', 'amount', 'amountEur', 'currency'];
const missingOf = (fields) => REQUIRED.filter((name) => !String(fields[name] || '').trim());
function syntheticInvoices() {
  const base = (key, fields, more = {}) => ({
    id: id(key), revision: 1, status: 'pending', fields: { archiveRequired: true, quantity: 1, ...fields },
    extraction: { method: 'deterministic-text', evidence: ['Total found on page 1'], issues: [] },
    source: { intakeItemIds: ['intake-synthetic'], artifactId: 'artifact-synthetic', checksum: 'e'.repeat(64) },
    destinations: { dropbox: { state: 'pending', operationId: 'op-archive' }, sheets: { state: 'pending', operationId: 'op-sheet' } },
    audit: [{ action: 'staged', actor: 'email-intake', at: '2026-12-10T08:14:00.000Z', revision: 1 }],
    createdAt: '2026-12-10T08:14:00.000Z', updatedAt: '2026-12-10T08:14:00.000Z',
    duplicateInvoiceIds: [], missingEvidence: missingOf(fields), publicationStatus: 'not-confirmed', ...more,
  });
  const paid = { paidDate: '2026-12-03', amountEur: '1190.00', paymentEvidence: 'Bank statement line 3 Dec', accountContext: 'Business account' };
  return [
    base('a', { counterparty: 'Northwind Hosting', description: 'Cloud hosting, November', transactionDate: '2026-12-01', amount: '1190.00', currency: 'EUR', invoiceNumber: 'INV-0412', ...paid }),
    base('b', { counterparty: 'Lumen Analytics', description: 'Product analytics', transactionDate: '2026-12-04', amount: '468.00', currency: 'USD', invoiceNumber: 'LA-88213' }),
    base('c', { counterparty: 'Example Print Shop', description: 'Stickers', transactionDate: '2026-12-08', amount: '84.50', currency: 'EUR', invoiceNumber: 'R-5512' }),
    base('d', { counterparty: 'Polar Mail', description: 'Transactional email', transactionDate: '2026-12-02', amount: '59.00', currency: 'EUR', invoiceNumber: 'PM-77', ...paid, amountEur: '59.00' }, {
      status: 'confirmed', publicationStatus: 'incomplete',
      destinations: { dropbox: { state: 'verified', operationId: 'op-archive', reference: 'Invoices 2026 / Polar Mail PM-77.pdf' }, sheets: { state: 'blocked', operationId: 'op-sheet', error: 'The sheet did not confirm the row' } },
    }),
  ];
}
async function mockInvoices(page) {
  const items = syntheticInvoices();
  const calls = [];
  await page.route(/\/api\/bookkeeping\/invoices(\/|\?|$)/, async (route) => {
    const request = route.request();
    const tail = new URL(request.url()).pathname.replace('/api/bookkeeping/invoices', '');
    const method = request.method();
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (tail === '' && method === 'GET') return json(200, { items });
    if (tail === '/readiness') return json(200, { ready: true, checks: [{ name: 'source-storage', ready: true, message: 'ok' }] });
    const match = /^\/([a-f0-9]{64})(?:\/([\w-]+))?$/.exec(tail);
    const record = match && items.find((item) => item.id === match[1]);
    if (!record) return json(404, { error: 'Not found' });
    if (method === 'GET') return json(200, match[2] === 'document' ? { url: 'about:blank', expiresIn: 300 } : record);
    const body = JSON.parse(request.postData() || '{}');
    calls.push({ method, action: match[2] || 'save', id: record.id, body });
    if (body.revision !== record.revision) return json(409, { error: 'Review changed: reload the current revision' });
    const at = '2026-12-18T10:00:00.000Z';
    if (method === 'PUT') {
      Object.assign(record.fields, body.fields);
      record.revision += 1;
      record.missingEvidence = missingOf(record.fields);
      record.audit.push({ action: 'corrected', actor: '00000000-0000-0000-0000-000000000001', at, revision: record.revision });
    }
    if (match[2] === 'verify' || body.verified) {
      if (record.missingEvidence.length) return json(409, { error: 'payment-or-invoice-evidence-required' });
      Object.assign(record, { status: 'confirmed', publicationStatus: 'complete', verification: { revision: record.revision, actor: '00000000-0000-0000-0000-000000000001', at } });
      record.destinations = { dropbox: { state: 'verified', operationId: 'op-archive', reference: 'Invoices 2026 / synthetic.pdf' }, sheets: { state: 'verified', operationId: 'op-sheet', reference: 'Expenses 2026, row 12' } };
    }
    if (match[2] === 'reject') record.status = 'rejected';
    if (match[2] === 'retry') { record.publicationStatus = 'complete'; record.destinations.sheets = { state: 'verified', operationId: 'op-sheet', reference: 'Expenses 2026, row 13' }; }
    return json(200, record);
  });
  return { items, calls };
}

let server;
test.beforeAll(async () => { server = await startOwnedTestServer({ environment: { SPONSOR_FINANCE_ENABLED: 'true' } }); });
test.afterAll(async () => stopOwnedTestServer(server));

async function openQueue(browser, url = '/bookkeeping?view=invoices', viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ baseURL: server.baseURL, viewport });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  const mock = await mockInvoices(page);
  await page.goto(url);
  return { context, page, errors, ...mock };
}
const pane = (page) => page.locator('[data-invoice-detail]');
const row = (page, key) => page.locator(`[data-review-invoice="${id(key)}"]`);

test('the queue is a list beside the open invoice, and the address holds the selection', async ({ browser }) => {
  const { context, page, errors } = await openQueue(browser);
  await expect(page.getByRole('heading', { level: 1, name: 'Forwarded invoices' })).toBeVisible();
  // The queue owns the canvas: the Bookkeeping heading and month navigator step aside.
  await expect(page.getByRole('heading', { name: 'Bookkeeping', exact: true })).toBeHidden();
  await expect(page.locator('[data-period-toolbar]')).toBeHidden();
  await expect(page.locator('[data-review-invoice] .dk-split__name')).toHaveText(['Northwind Hosting', 'Lumen Analytics', 'Example Print Shop', 'Polar Mail']);
  await expect(page.locator('[data-invoice-count]')).toHaveText('3 to review');
  await expect(pane(page).locator('.dk-empty__title')).toHaveText('Select an invoice to review it');
  await expect(page.locator('[data-invoice-readiness] summary')).toHaveText('Publication is ready');

  await row(page, 'a').click();
  await expect(page).toHaveURL(new RegExp(`view=invoices&invoice=${id('a')}$`));
  await expect(row(page, 'a')).toHaveAttribute('aria-current', 'true');
  await expect(pane(page).locator('.dk-split__title')).toHaveText('Northwind Hosting');
  const record = pane(page).locator('.invoice-record');
  await expect(record.locator('.dk-record__context')).toHaveText('Invoice · Cloud hosting, November');
  await expect(record.locator('.dk-record__state .dk-badge')).toHaveText(['To review']);
  await expect(record.locator('.dk-record__fact')).toHaveText(['1,190.00 EUR', 'Sent 1 Dec 2026', 'INV-0412']);
  await expect(record.locator('.dk-next__text')).toHaveText('Check the values against the PDF, then verify');
  await expect(record.locator('.dk-button--primary')).toHaveText(['Verify and publish']);
  // Secondary material is closed and says what is inside.
  await expect(record.locator('.dk-disclosure[open]')).toHaveCount(0);
  await expect(record.locator('.dk-disclosure__title')).toHaveText(['Tax and EUR estimate', 'Classification and archive', 'Publication', 'What was read from the PDF', 'History']);
  await expect(record.locator('[data-invoice-section="history"] .dk-disclosure__meta')).toHaveText('Last: received by Email intake, 10 Dec 2026');
  // Destructive and rare actions are in the More menu, the destructive one last.
  await record.getByRole('button', { name: 'More actions' }).click();
  await expect(record.getByRole('menuitem')).toHaveText(['Re-read values from the PDF', 'Reject invoice…']);
  await page.keyboard.press('Escape');
  // No id, storage key or checksum on screen.
  const text = await pane(page).innerText();
  expect(text).not.toMatch(/intake-synthetic|artifact-synthetic|op-sheet|e{64}|a{64}/);

  // Back returns to the list alone; Forward reopens the invoice.
  await page.goBack();
  await expect(page).toHaveURL(/view=invoices$/);
  await expect(pane(page).locator('.dk-empty__title')).toBeVisible();
  await expect(page.locator('[data-review-invoice][aria-current="true"]')).toHaveCount(0);
  await page.goForward();
  await expect(pane(page).locator('.dk-split__title')).toHaveText('Northwind Hosting');
  // The way back to the ledger still leaves the queue.
  await page.getByRole('button', { name: '← Transactions' }).click();
  await expect(page.getByRole('heading', { name: 'Bookkeeping', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
  await context.close();
});

test('filling what is missing enables the one step; verifying saves first and moves on to the next invoice', async ({ browser }) => {
  const { context, page, calls, errors } = await openQueue(browser, `/bookkeeping?view=invoices&invoice=${id('b')}`);
  const record = pane(page).locator('.invoice-record');
  await expect(record.locator('.dk-next__text')).toHaveText('Fill in what is missing before verifying');
  await expect(record.locator('.dk-next__meta')).toHaveText('Payment evidence, Merchant account, Date paid, Paid in EUR');
  await expect(record.getByRole('button', { name: 'Verify and publish' })).toBeDisabled();
  await expect(record.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await expect(record.locator('[data-invoice-needed]:visible')).toHaveCount(4);

  await record.locator('[name="paidDate"]').fill('2026-12-05');
  await record.locator('[name="amountEur"]').fill('431.20');
  await record.locator('[name="paymentEvidence"]').fill('Card statement 5 Dec');
  await expect(record.locator('.dk-next__meta')).toHaveText('Merchant account');
  await expect(record.locator('[data-invoice-needed]:visible')).toHaveCount(1);
  // A partial save keeps the invoice in review at a new revision.
  await record.getByRole('button', { name: 'Save changes' }).click();
  await expect(record.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await expect(record.locator('[data-invoice-needed]:visible')).toHaveCount(1);
  expect(calls.at(-1)).toMatchObject({ method: 'PUT', action: 'save', body: { revision: 1, fields: { amountEur: '431.20', paidDate: '2026-12-05' } } });
  expect(calls.at(-1).body.verified).toBeUndefined();

  await record.locator('[name="accountContext"]').fill('Business card');
  await expect(record.locator('.dk-next__text')).toHaveText('Check the values against the PDF, then verify');
  await expect(record.locator('.dk-next__meta')).toContainText('Verifying saves your changes');
  await record.getByRole('button', { name: 'Verify and publish' }).click();
  await expect(record.locator('.dk-record__state .dk-badge')).toHaveText(['Published']);
  expect(calls.at(-1)).toMatchObject({ method: 'PUT', body: { revision: 2, verified: true, fields: { accountContext: 'Business card' } } });
  // A published invoice is read, not edited; the account that verified it is named.
  await expect(record.locator('input')).toHaveCount(0);
  await expect(record.locator('.dk-button--primary')).toHaveCount(0);
  await record.locator('[data-invoice-section="publication"] summary').click();
  await expect(record.locator('[data-invoice-section="publication"] dd').first()).toContainText('Grace');
  await expect(page.locator('[data-invoice-count]')).toHaveText('2 to review');
  await expect(row(page, 'b').locator('.dk-badge')).toHaveCount(0);

  await expect(record.locator('.dk-next__text')).toHaveText('Published. 2 more to review.');
  await record.getByRole('button', { name: 'Next invoice' }).click();
  await expect(page).toHaveURL(new RegExp(`invoice=${id('a')}$`));
  await expect(pane(page).locator('.dk-split__title')).toHaveText('Northwind Hosting');
  // Nothing was edited here: verifying posts the revision as it stands.
  await pane(page).getByRole('button', { name: 'Verify and publish' }).click();
  await expect(pane(page).locator('.dk-record__state .dk-badge')).toHaveText(['Published']);
  expect(calls.at(-1)).toMatchObject({ method: 'POST', action: 'verify', id: id('a'), body: { revision: 1 } });
  expect(errors).toEqual([]);
  await context.close();
});

test('Reject asks first with a danger button; a failed publication is retried from the Next band', async ({ browser }) => {
  const { context, page, calls } = await openQueue(browser, `/bookkeeping?view=invoices&invoice=${id('c')}`);
  const record = pane(page).locator('.invoice-record');
  await record.getByRole('button', { name: 'More actions' }).click();
  await record.getByRole('menuitem', { name: 'Reject invoice…' }).click();
  const confirm = page.locator('dialog.record-confirm');
  await expect(confirm.getByRole('heading', { name: 'Reject this invoice?' })).toBeVisible();
  await expect(confirm).toContainText('Example Print Shop, 84.50 EUR, 8 Dec 2026');
  await expect(confirm.locator('.dk-button--danger')).toHaveText('Reject invoice');
  await expect(confirm.locator('.dk-button--primary')).toHaveCount(0);
  await confirm.getByRole('button', { name: 'Keep invoice' }).click();
  expect(calls).toEqual([]);
  await record.getByRole('button', { name: 'More actions' }).click();
  await record.getByRole('menuitem', { name: 'Reject invoice…' }).click();
  await confirm.getByRole('button', { name: 'Reject invoice' }).click();
  await expect(record.locator('.dk-record__state .dk-badge')).toHaveText(['Rejected']);
  expect(calls.at(-1)).toMatchObject({ method: 'POST', action: 'reject', id: id('c') });
  await expect(record.getByRole('button', { name: 'More actions' })).toHaveCount(0);

  await row(page, 'd').click();
  await expect(record.locator('.dk-record__state .dk-badge')).toHaveText(['Verified', 'Not published']);
  await expect(record.locator('.dk-next__text')).toHaveText('Publication did not finish');
  await expect(record.locator('.dk-next__meta')).toHaveText('The sheet did not confirm the row');
  await record.getByRole('button', { name: 'Retry publication' }).click();
  await expect(record.locator('.dk-record__state .dk-badge')).toHaveText(['Published']);
  expect(calls.at(-1)).toMatchObject({ method: 'POST', action: 'retry', id: id('d') });
  await context.close();
});

test('a draft waiting in the ledger opens in the queue, the same record as from the list', async ({ browser }) => {
  const { context, page } = await openQueue(browser, '/bookkeeping?month=2026-12');
  const draft = page.locator(`[data-pending-invoice="${id('b')}"]`);
  await expect(draft).toBeVisible();
  await draft.locator('[data-open-invoice-review]').click();
  await expect(page).toHaveURL(new RegExp(`view=invoices&invoice=${id('b')}$`));
  await expect(pane(page).locator('.dk-split__title')).toHaveText('Lumen Analytics');
  await expect(page.locator('.dk-split__list')).toBeVisible();
  await expect(row(page, 'b')).toHaveAttribute('aria-current', 'true');
  // Back returns to the month's ledger.
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Bookkeeping', exact: true })).toBeVisible();
  await expect(draft).toBeVisible();
  await context.close();
});

test('on a phone the list and the invoice take turns, with one way back and no sideways scroll', async ({ browser }) => {
  const { context, page } = await openQueue(browser, `/bookkeeping?view=invoices&invoice=${id('b')}`, { width: 360, height: 780 });
  await expect(pane(page).locator('.dk-split__title')).toHaveText('Lumen Analytics');
  await expect(page.locator('.dk-split__list')).toBeHidden();
  await expect(page.getByRole('button', { name: '← Transactions' })).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const back = pane(page).getByRole('link', { name: 'Back to Invoices' });
  expect((await back.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await back.click();
  await expect(page).toHaveURL(/view=invoices$/);
  await expect(page.locator('.dk-split__list')).toBeVisible();
  await expect(pane(page)).toBeHidden();
  await expect(page.getByRole('button', { name: '← Transactions' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await row(page, 'a').click();
  await expect(pane(page).locator('.dk-split__title')).toHaveText('Northwind Hosting');
  await context.close();
});

test('an invoice that does not exist says so in the pane and leaves the list usable', async ({ browser }) => {
  const { context, page } = await openQueue(browser, `/bookkeeping?view=invoices&invoice=${id('f')}`);
  await expect(pane(page).locator('.dk-split__title')).toHaveText('Invoice not found');
  await expect(pane(page).getByRole('button', { name: 'Retry' })).toBeVisible();
  await row(page, 'a').click();
  await expect(pane(page).locator('.dk-split__title')).toHaveText('Northwind Hosting');
  await context.close();
});
