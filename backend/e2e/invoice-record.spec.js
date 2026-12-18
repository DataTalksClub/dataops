const { test, expect } = require('@playwright/test');
const { createDocsCacheRoot } = require('./helpers/docs-content-root');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');
const { invoiceId: id, mockInvoices } = require('./helpers/synthetic-invoices');

// One forwarded invoice is a record page at /bookkeeping/invoices/<id>, checked
// beside its PDF. The list of all of them is a plain view of Bookkeeping.
let server;
// The spec owns its docs content root: without one a clean runner has none, the
// shell keeps asking for it, and the page never goes network-idle.
test.beforeAll(async () => {
  server = await startOwnedTestServer({ environment: { SPONSOR_FINANCE_ENABLED: 'true', DTC_CACHE_ROOT: createDocsCacheRoot('invoice-record') } });
});
test.afterAll(async () => stopOwnedTestServer(server));

async function open(browser, url, viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ baseURL: server.baseURL, viewport });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  const mock = await mockInvoices(page, { baseURL: server.baseURL });
  await page.goto(url);
  return { context, page, errors, ...mock };
}
const record = (page) => page.locator('.invoice-record');
const invoiceUrl = (key) => new RegExp(`/bookkeeping/invoices/${id(key)}$`);
const noQueueAround = async (page) => {
  await expect(page.getByRole('heading', { name: 'Forwarded invoices' })).toHaveCount(0);
  await expect(page.locator('[data-review-invoice], .dk-split, [data-invoice-readiness], [data-invoice-count]')).toHaveCount(0);
  await expect(page.getByText('Publication is ready')).toHaveCount(0);
};

test('an invoice clicked in the ledger opens alone as a page, and Back returns to the month where it was', async ({ browser }) => {
  // A short window, so the month's rows scroll.
  // November is not the month Bookkeeping opens on, so the address names it.
  const { context, page, errors } = await open(browser, '/bookkeeping?month=2026-11', { width: 1440, height: 420 });
  const draft = page.locator(`[data-pending-invoice="${id('b')}"]`);
  await expect(draft).toBeVisible();
  await expect(draft.locator('[data-open-invoice-review]')).toHaveAttribute('href', `/bookkeeping/invoices/${id('b')}`);
  // The rows are drawn before the sections under them have answered: the page is as long as it gets once they have.
  await page.waitForLoadState('networkidle');
  // Scrolled a little: the row stays in view, so clicking it does not scroll the page again.
  const scrolled = await page.evaluate(() => {
    const main = document.querySelector('main.dk-main');
    main.scrollTop = 40;
    return main.scrollTop;
  });
  expect(scrolled).toBe(40);
  await draft.locator('[data-open-invoice-review]').click();
  await expect(page).toHaveURL(invoiceUrl('b'));
  expect(await page.evaluate(() => history.state.recordOrigin)).toEqual({ label: 'Bookkeeping, November 2026', href: '/bookkeeping?month=2026-11' });
  // Only the invoice: the Bookkeeping heading, the month navigator and the list of the other invoices are gone.
  await expect(record(page).locator('h1')).toHaveText('Lumen Analytics');
  await expect(page.locator('h1')).toHaveCount(1);
  await expect(page.locator('[data-period-toolbar], .bookkeeping-ledger')).toHaveCount(0);
  await noQueueAround(page);
  await expect(record(page).getByRole('link', { name: 'Bookkeeping' })).toHaveAttribute('href', '/bookkeeping?month=2026-11');

  // The way back returns to the same month, scrolled as it was; Back afterwards does not reopen the invoice.
  await record(page).getByRole('link', { name: 'Bookkeeping' }).click();
  await expect(page).toHaveURL(/\/bookkeeping\?month=2026-11$/);
  await expect(draft).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.querySelector('main.dk-main').scrollTop)).toBe(scrolled);
  await page.goForward();
  await expect(page).toHaveURL(invoiceUrl('b'));
  await expect(record(page).locator('h1')).toHaveText('Lumen Analytics');
  await page.goBack();
  await expect(draft).toBeVisible();
  // A whole-row click opens the same page.
  await draft.locator('.bk-col-date').click();
  await expect(page).toHaveURL(invoiceUrl('b'));
  expect(errors).toEqual([]);
  await context.close();
});

test('the address of an invoice opens it directly: one record-shaped load, the record beside its PDF, nothing of the ledger', async ({ browser }) => {
  const { context, page, reads, errors } = await open(browser, `/bookkeeping/invoices/${id('a')}`);
  const requests = [];
  page.on('request', (request) => { if (request.url().includes('/api/bookkeeping/')) requests.push(new URL(request.url()).pathname); });
  await expect(record(page).locator('.dk-record__context')).toHaveText('Invoice');
  await expect(record(page).locator('h1')).toHaveText('Northwind Hosting');
  await expect(record(page).locator('.dk-record__state .dk-badge')).toHaveText(['To review']);
  // While it is edited the head keeps the amount; the form holds the rest.
  await expect(record(page).locator('.dk-record__fact')).toHaveText(['1,190.00 EUR']);
  await noQueueAround(page);
  // Complete: the one filled button is the step.
  await expect(record(page).locator('.dk-next__text')).toHaveText('Check the values against the PDF, then verify');
  await expect(record(page).locator('.dk-next__meta')).toHaveCount(0);
  await expect(record(page).locator('.dk-button--primary')).toHaveText(['Verify and publish']);
  await expect(record(page).locator('[data-invoice-needed]:visible, .dk-hint--warning:visible, .dk-callout')).toHaveCount(0);
  // The PDF sits beside the values and stays while they scroll.
  const frame = record(page).locator('.dk-record__document iframe');
  await expect(frame).toHaveAttribute('src', /\/synthetic-invoice\.pdf#/);
  const boxes = await page.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    return { column: box('.dk-record__column'), paper: box('.dk-record__document'), viewport: innerHeight, wide: document.documentElement.scrollWidth <= innerWidth };
  });
  expect(boxes.paper.left).toBeGreaterThanOrEqual(boxes.column.right);
  expect(boxes.paper.bottom).toBeLessThanOrEqual(boxes.viewport);
  expect(boxes.wide).toBe(true);
  await page.evaluate(() => { const main = document.querySelector('main.dk-main'); main.scrollTop = main.scrollHeight; });
  const stuck = await page.evaluate(() => document.querySelector('.dk-record__document').getBoundingClientRect());
  expect(stuck.top).toBeGreaterThanOrEqual(0);
  expect(stuck.bottom).toBeLessThanOrEqual(boxes.viewport);
  // Secondary material is closed and says what is inside; rare and destructive actions are in the menu.
  await expect(record(page).locator('.dk-disclosure__title')).toHaveText(['Tax and EUR estimate', 'Classification and archive', 'Publication', 'What was read from the PDF', 'History']);
  await expect(record(page).locator('[data-invoice-section="tax"] .dk-disclosure__meta')).toHaveText('VAT 19% · about 1,190.00 EUR');
  await record(page).getByRole('button', { name: 'More actions' }).click();
  await expect(record(page).getByRole('menuitem')).toHaveText(['Re-read values from the PDF', 'Reject invoice…']);
  await page.keyboard.press('Escape');
  // No id, storage key, checksum or reader code on screen.
  expect(await record(page).innerText()).not.toMatch(/intake-synthetic|artifact-synthetic|op-sheet|e{64}|a{64}|template:synthetic/);
  // The page read its invoice, the others it may name, and the PDF link: never the ledger.
  expect(reads).toEqual(expect.arrayContaining([`/${id('a')}`, '', `/${id('a')}/document`]));
  expect(reads.filter((tail) => tail === `/${id('a')}`)).toHaveLength(1);
  await page.reload();
  await expect(record(page).locator('h1')).toHaveText('Northwind Hosting');
  expect(requests.filter((path) => /transactions|documents|links|accounts/.test(path))).toEqual([]);
  // Opened by its address, the way back is Bookkeeping itself.
  await record(page).getByRole('link', { name: 'Bookkeeping' }).click();
  await expect(page).toHaveURL(/\/bookkeeping$/);
  await expect(page.getByRole('heading', { name: 'Bookkeeping', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
  await context.close();
});

test('missing values are marked once at their fields; the band counts them, reaches the first, and gives way to Verify, which returns to the ledger', async ({ browser }) => {
  const { context, page, calls, errors } = await open(browser, '/bookkeeping?month=2026-11');
  await page.locator(`[data-pending-invoice="${id('b')}"] [data-open-invoice-review]`).click();
  await expect(record(page).locator('.dk-record__context')).toHaveText('Receipt');
  // A foreign-currency receipt: what the bank took in EUR is still to enter.
  await expect(record(page).locator('.dk-record__fact')).toHaveText(['468.00 USD']);
  await expect(record(page).locator('.dk-next__text')).toHaveText('4 values still needed');
  await expect(record(page).locator('.dk-next__meta, .dk-callout')).toHaveCount(0);
  await expect(record(page).locator('.dk-button--primary')).toHaveCount(0);
  await expect(record(page).getByRole('button', { name: 'Verify and publish' })).toHaveCount(0);
  await expect(record(page).locator('[data-invoice-needed]:visible')).toHaveCount(4);
  // What the reader reported is said in words at the field, never as a code and never in a box above the form.
  await expect(record(page).locator('[data-invoice-doubt="amount"]')).toHaveText('Two readings of the PDF disagree on this value.');
  expect(await record(page).innerText()).not.toMatch(/missing:|disagreement:|confidence:|vatRate/);
  await expect(record(page).locator('[data-invoice-section="source"] .dk-disclosure__meta')).toHaveText('Read by the model · 1 value found · 1 remark');
  await expect(record(page).getByRole('button', { name: 'Save changes' })).toBeDisabled();

  await record(page).getByRole('button', { name: 'Go to Date paid' }).click();
  await expect(record(page).locator('[name="paidDate"]')).toBeFocused();
  await record(page).locator('[name="paidDate"]').fill('2026-12-05');
  await record(page).locator('[name="amountEur"]').fill('431.20');
  await record(page).locator('[name="paymentEvidence"]').fill('Card statement 5 Dec');
  await expect(record(page).locator('.dk-next__text')).toHaveText('1 value still needed');
  await expect(record(page).locator('[data-invoice-needed]:visible')).toHaveCount(1);
  // A partial save keeps the invoice in review at a new revision.
  await record(page).getByRole('button', { name: 'Save changes' }).click();
  await expect(record(page).getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await expect(record(page).locator('[data-invoice-needed]:visible')).toHaveCount(1);
  await expect.poll(() => calls.length).toBe(1);
  expect(calls.at(-1)).toMatchObject({ method: 'PUT', action: 'save', body: { revision: 1, fields: { amountEur: '431.20', paidDate: '2026-12-05' } } });
  expect(calls.at(-1).body.verified).toBeUndefined();
  // The optional VAT rate says why it is empty, inside its closed row.
  await record(page).locator('[data-invoice-section="tax"] summary').click();
  await expect(record(page).locator('[data-invoice-not-found="vatRate"]')).toHaveText('Not found in the PDF.');
  await expect(record(page).locator('[data-invoice-section="tax"]')).toContainText('Rate used: 1.0854 USD per EUR');

  await record(page).getByRole('button', { name: 'Go to Merchant account' }).click();
  await page.keyboard.type('Business card');
  await expect(record(page).locator('.dk-next__text')).toHaveText('Check the values against the PDF, then verify');
  await expect(record(page).locator('.dk-next__meta')).toHaveText('1 value marked to check');
  // Unsaved edits: the one filled button says it saves first.
  await expect(record(page).locator('.dk-button--primary')).toHaveText(['Save, verify and publish']);
  await record(page).getByRole('button', { name: 'Save, verify and publish' }).click();
  // Finished: back where it was opened from, not in a queue; the ledger says what happened and the draft row is gone.
  await expect(page).toHaveURL(/\/bookkeeping\?month=2026-11$/);
  expect(calls.at(-1)).toMatchObject({ method: 'PUT', body: { revision: 2, verified: true, fields: { accountContext: 'Business card' } } });
  await expect(page.locator('[data-bookkeeping-status]')).toHaveText('Verified and published: Lumen Analytics, 468.00 USD.');
  await expect(page.getByRole('heading', { name: 'November 2026' })).toBeVisible();
  await expect(page.locator('[data-pending-invoice]')).toHaveCount(0);
  expect(errors).toEqual([]);
  await context.close();
});

test('Reject asks first with a danger button and returns to where the invoice was opened; a possible duplicate names the other draft', async ({ browser }) => {
  const { context, page, calls } = await open(browser, '/bookkeeping?view=invoices');
  await page.locator(`[data-review-invoice="${id('c')}"]`).click();
  await expect(page).toHaveURL(invoiceUrl('c'));
  await expect(record(page).locator('.dk-record__state .dk-badge')).toHaveText(['To review', 'Possible duplicate']);
  // The badge says it; no sentence repeats it. The other draft opens from the menu, by name.
  await expect(record(page).locator('.dk-callout')).toHaveCount(0);
  await record(page).getByRole('button', { name: 'More actions' }).click();
  await expect(record(page).getByRole('menuitem')).toHaveText(['Open Example Print Shop, 84.50 EUR, 9 Dec 2026', 'Re-read values from the PDF', 'Reject invoice…']);
  // The other draft takes this page's place; the way back still leads to the list.
  await record(page).getByRole('menuitem', { name: /^Open Example Print Shop/ }).click();
  await expect(page).toHaveURL(invoiceUrl('e'));
  await expect(record(page).locator('[name="description"]')).toHaveValue('Stickers, second copy');
  await expect(record(page).getByRole('link', { name: 'Forwarded invoices' })).toHaveAttribute('href', '/bookkeeping?view=invoices');

  await record(page).getByRole('button', { name: 'More actions' }).click();
  await record(page).getByRole('menuitem', { name: 'Reject invoice…' }).click();
  const confirm = page.locator('dialog.record-confirm');
  await expect(confirm.getByRole('heading', { name: 'Reject this invoice?' })).toBeVisible();
  await expect(confirm).toContainText('Example Print Shop, 84.50 EUR, 9 Dec 2026');
  await expect(confirm.locator('.dk-button--danger')).toHaveText('Reject invoice');
  await expect(confirm.locator('.dk-button--primary')).toHaveCount(0);
  await confirm.getByRole('button', { name: 'Keep invoice' }).click();
  expect(calls).toEqual([]);
  await record(page).getByRole('button', { name: 'More actions' }).click();
  await record(page).getByRole('menuitem', { name: 'Reject invoice…' }).click();
  await confirm.getByRole('button', { name: 'Reject invoice' }).click();
  await expect(page).toHaveURL(/\/bookkeeping\?view=invoices$/);
  expect(calls.at(-1)).toMatchObject({ method: 'POST', action: 'reject', id: id('e') });
  await expect(page.locator(`[data-review-invoice="${id('e')}"]`)).toContainText('Rejected');
  await context.close();
});

test('the list of all forwarded invoices is a plain list: no pane beside it, a row opens the invoice page', async ({ browser }) => {
  const { context, page, errors } = await open(browser, '/bookkeeping?month=2026-12');
  // The one entry point to the whole list: Bookkeeping's More menu, with the count.
  await page.locator('[data-more] > summary').click();
  const entry = page.getByRole('menuitem', { name: /Forwarded invoices/ });
  await expect(entry).toContainText('4 to review');
  await entry.click();
  await expect(page).toHaveURL(/view=invoices$/);
  await expect(page.getByRole('heading', { name: 'Forwarded invoices' })).toBeVisible();
  await expect(page.locator('[data-invoice-count]')).toHaveText('4 to review');
  await expect(page.locator('.dk-split, [data-invoice-detail], .invoice-record')).toHaveCount(0);
  await expect(page.locator('[data-review-invoice] .invoice-list__name')).toHaveText([
    'Lumen Analytics', 'Northwind Hosting', 'Example Print Shop', 'Example Print Shop', 'Harbor Telecom', 'Polar Mail', 'Quill Stationery',
  ]);
  await expect(page.locator('[data-invoice-readiness] summary')).toHaveText('Publication is ready');
  await page.locator(`[data-review-invoice="${id('1')}"]`).click();
  await expect(page).toHaveURL(invoiceUrl('1'));
  await noQueueAround(page);
  // A published invoice is read, not edited: facts, the state once, the account that verified it named.
  await expect(record(page).locator('.dk-record__state .dk-badge')).toHaveText(['Published']);
  await expect(record(page).locator('.dk-record__fact')).toHaveText(['49.90 EUR', 'Sent 28 Nov 2026', 'No. HT-2291']);
  await expect(record(page).locator('input, .dk-button--primary')).toHaveCount(0);
  await expect(record(page).locator('.dk-next__text')).toHaveText('Published. 4 more to review.');
  await record(page).locator('[data-invoice-section="publication"] summary').click();
  await expect(record(page).locator('[data-invoice-section="publication"] dd').first()).toContainText('Grace');
  // The next one to review stays a small link in the band; it replaces this page.
  await record(page).getByRole('link', { name: 'Next invoice' }).click();
  await expect(page).toHaveURL(invoiceUrl('b'));
  await record(page).getByRole('link', { name: 'Forwarded invoices' }).click();
  await expect(page).toHaveURL(/view=invoices$/);
  await expect(page.locator('[data-review-invoice]')).toHaveCount(7);
  await page.getByRole('button', { name: '← Transactions' }).click();
  await expect(page.getByRole('heading', { name: 'Bookkeeping', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
  await context.close();
});

test('a failed publication stays on the record and is retried from the Next band; a rejected invoice only reads', async ({ browser }) => {
  const { context, page, calls } = await open(browser, `/bookkeeping/invoices/${id('d')}`);
  await expect(record(page).locator('.dk-record__state .dk-badge')).toHaveText(['Verified', 'Not published']);
  await expect(record(page).locator('.dk-next__text')).toHaveText('Publication did not finish');
  await expect(record(page).locator('.dk-next__meta')).toHaveText('The sheet did not confirm the row');
  await expect(record(page).locator('.dk-callout')).toHaveCount(0);
  await record(page).getByRole('button', { name: 'Retry publication' }).click();
  await expect(record(page).locator('.dk-record__state .dk-badge')).toHaveText(['Published']);
  expect(calls.at(-1)).toMatchObject({ method: 'POST', action: 'retry', id: id('d') });
  await expect(page).toHaveURL(invoiceUrl('d'));

  await page.goto(`/bookkeeping/invoices/${id('2')}`);
  await expect(record(page).locator('.dk-record__state .dk-badge')).toHaveText(['Rejected']);
  await expect(record(page).locator('input, .dk-button--primary')).toHaveCount(0);
  await expect(record(page).getByRole('button', { name: 'More actions' })).toHaveCount(0);
  await expect(record(page).getByRole('button', { name: 'Open PDF' })).toBeVisible();
  await context.close();
});

test('on a phone the invoice is one column with the PDF behind its button, and nothing scrolls sideways', async ({ browser }) => {
  const { context, page, reads } = await open(browser, `/bookkeeping/invoices/${id('b')}`, { width: 390, height: 844 });
  await expect(record(page).locator('h1')).toHaveText('Lumen Analytics');
  await expect(record(page).locator('.dk-record__document')).toBeHidden();
  await expect(record(page).locator('iframe')).toHaveCount(0);
  expect(reads).not.toContain(`/${id('b')}/document`);
  await expect(record(page).getByRole('button', { name: 'Open PDF' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const fields = await page.evaluate(() => [...document.querySelectorAll('[data-invoice-group="invoice"] .dk-field')].map((field) => field.getBoundingClientRect().left));
  expect(new Set(fields).size).toBe(1);
  const back = record(page).getByRole('link', { name: 'Bookkeeping' });
  expect((await back.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await context.close();
});

test('an address without an invoice says so in the record\'s place, with the way back', async ({ browser }) => {
  const { context, page } = await open(browser, `/bookkeeping/invoices/${id('9')}`);
  await expect(record(page).locator('h1')).toHaveText('Invoice not found');
  await expect(record(page).getByRole('button', { name: 'Retry' })).toBeVisible();
  await noQueueAround(page);
  await record(page).getByRole('link', { name: 'Bookkeeping' }).click();
  await expect(page.getByRole('heading', { name: 'Bookkeeping', exact: true })).toBeVisible();
  await context.close();
});
