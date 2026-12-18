const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');

let server, agreement;
const api = async (method, route, body, headers = {}) => {
  const response = await fetch(`${server.baseURL}${route}`, {
    method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`${method} ${route} ${response.status} ${await response.text()}`);
  return response.json();
};
const stored = (id) => api('GET', `/api/tuition/${id}`);

test.beforeAll(async () => {
  server = await startOwnedTestServer();
  agreement = await api('POST', '/api/tuition', {
    studentName: 'Synthetic Student', title: 'Deferred installment', trigger: 'First paid employment', status: 'conditional', amount: '900', currency: 'EUR',
  });
});
test.afterAll(async () => stopOwnedTestServer(server));

test('a tuition agreement opens as its own page and reads only its record and Tasks', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: server.baseURL });
  const page = await context.newPage();
  const requests = [];
  page.on('request', (request) => { const url = new URL(request.url()); if (url.pathname.startsWith('/api/')) requests.push(url.pathname); });
  await page.goto(`/bookkeeping/tuition/${agreement.id}`);
  const record = page.locator('.tuition-record');
  await expect(record.getByRole('heading', { level: 1, name: 'Deferred installment' })).toBeVisible();
  await expect(record.locator('.dk-record__context')).toHaveText('Tuition agreement · Synthetic Student');
  await expect(record.locator('.dk-record__state .dk-badge')).toHaveText(['Conditional']);
  await expect(record.locator('.dk-record__fact--data')).toHaveText('900.00 EUR');
  await expect(record.locator('.dk-next__text')).toHaveText('Wait for the payment trigger');
  await expect(record.locator('.dk-next__meta')).toHaveText('First paid employment');
  await expect(record.locator('.dk-button--primary')).toHaveText(['Mark due']);
  // The page owns the canvas: no Bookkeeping heading, month navigator or ledger read.
  await expect(page.getByRole('heading', { name: 'Bookkeeping', exact: true })).toHaveCount(0);
  await expect(page.locator('[data-period-toolbar]')).toHaveCount(0);
  expect(requests.filter((pathname) => pathname.startsWith('/api/bookkeeping'))).toEqual([]);
  expect(requests).toContain(`/api/tuition/${agreement.id}`);
  // The way back names its destination and lands on the list.
  await record.getByRole('link', { name: 'Tuition agreements' }).click();
  await expect(page).toHaveURL(/\/bookkeeping\?view=tuition$/);
  await expect(page.getByRole('heading', { name: 'Tuition agreements', exact: true })).toBeVisible();
  // The month navigator does not filter agreements: it is not shown over their list.
  await expect(page.locator('[data-period-toolbar]')).toBeHidden();
  await page.locator(`[data-tuition-open="${agreement.id}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/bookkeeping/tuition/${agreement.id}$`));
  await expect(page.locator('.tuition-record h1')).toHaveText('Deferred installment');
  await context.close();
});

test('the agreement is edited in a dialog, keeps its real condition and invents no due date', async ({ browser }, testInfo) => {
  const context = await browser.newContext({ baseURL: server.baseURL });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`/bookkeeping/tuition/${agreement.id}`);
  const record = page.locator('.tuition-record');
  await record.getByRole('button', { name: 'Edit', exact: true }).click();
  const form = page.locator('[data-tuition-form]');
  await expect(form.locator('[name="studentName"]')).toHaveValue('Synthetic Student');
  await expect(form.locator('[name="trigger"]')).toHaveValue('First paid employment');
  await expect(form.locator('[name="dueOn"]')).toHaveValue('');
  // The status is changed on the record, not in the form.
  await expect(form.locator('[name="status"]')).toBeHidden();
  await form.locator('[name="notes"]').fill('Synthetic billing condition retained');
  await form.getByRole('button', { name: 'Save agreement' }).click();
  await expect(record.locator('.tuition-record__notes')).toHaveText('Synthetic billing condition retained');
  let saved = await stored(agreement.id);
  expect(saved.notes).toBe('Synthetic billing condition retained');
  expect(saved.trigger).toBe('First paid employment');
  expect(saved.status).toBe('conditional');
  expect(saved.dueOn).toBeNull();
  await record.getByRole('button', { name: 'Edit', exact: true }).click();
  await form.locator('[name="amount"]').fill('');
  await form.locator('[name="currency"]').fill('');
  await form.getByRole('button', { name: 'Save agreement' }).click();
  await expect(record.locator('.dk-record__state')).toContainText('No amount agreed');
  saved = await stored(agreement.id);
  expect(saved.version).toBe(3);
  expect(saved.amount).toBeUndefined(); expect(saved.currency).toBeUndefined();

  const screenshot = (name) => process.env.DATAOPS_SCREENSHOT_DIR ? path.join(process.env.DATAOPS_SCREENSHOT_DIR, name) : testInfo.outputPath(name);
  await page.screenshot({ path: screenshot('dataops-sponsor-pipeline-tuition-local-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 360, height: 780 });
  await page.evaluate(() => globalThis.dakitShell?.toggleDrawer(document.querySelector('.dk-shell'), false));
  await page.waitForTimeout(250);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.screenshot({ path: screenshot('dataops-sponsor-pipeline-tuition-local-mobile.png'), fullPage: true });
  expect(errors).toEqual([]);
  await context.close();
});

test('the status moves with the one filled button; corrections and Cancel are in the More menu, and Cancel asks first', async ({ browser }) => {
  const item = await api('POST', '/api/tuition', {
    studentName: 'Synthetic Gamma', title: 'First installment', trigger: 'Due on enrolment', status: 'conditional', amount: '1200', currency: 'EUR', dueOn: '2020-01-15',
  });
  const context = await browser.newContext({ baseURL: server.baseURL });
  const page = await context.newPage();
  await page.goto(`/bookkeeping/tuition/${item.id}`);
  const record = page.locator('.tuition-record');
  await record.getByRole('button', { name: 'Mark due' }).click();
  await expect(record.locator('.dk-record__state .dk-badge')).toHaveText(['Due', 'Overdue']);
  await expect(record.locator('.dk-next__text')).toHaveText('Send the invoice');
  expect((await stored(item.id)).status).toBe('due');
  await record.getByRole('button', { name: 'Mark invoiced' }).click();
  await expect(record.locator('.dk-button--primary')).toHaveText(['Mark settled']);
  // A correction back to an earlier status is a menu item.
  await record.getByRole('button', { name: 'More actions' }).click();
  await expect(record.getByRole('menuitem')).toHaveText(['Mark conditional', 'Mark due', 'Cancel agreement…']);
  await record.getByRole('menuitem', { name: 'Mark due' }).click();
  await expect(record.locator('.dk-record__state .dk-badge').first()).toHaveText('Due');
  // Cancel asks first; declining changes nothing.
  await record.getByRole('button', { name: 'More actions' }).click();
  await record.getByRole('menuitem', { name: 'Cancel agreement…' }).click();
  const confirm = page.locator('dialog.record-confirm');
  await expect(confirm.getByRole('heading', { name: 'Cancel this agreement?' })).toBeVisible();
  await expect(confirm.locator('.dk-button--danger')).toHaveText('Cancel agreement');
  await confirm.getByRole('button', { name: 'Keep agreement' }).click();
  await expect(confirm).toHaveCount(0);
  expect((await stored(item.id)).status).toBe('due');
  await record.getByRole('button', { name: 'More actions' }).click();
  await record.getByRole('menuitem', { name: 'Cancel agreement…' }).click();
  await confirm.getByRole('button', { name: 'Cancel agreement' }).click();
  await expect(record.locator('.dk-record__state .dk-badge')).toHaveText(['Cancelled']);
  await expect(record.locator('.dk-next--idle .dk-next__text')).toHaveText('Cancelled. Nothing is due.');
  await expect(record.locator('.dk-button--primary')).toHaveCount(0);
  expect((await stored(item.id)).status).toBe('cancelled');
  await context.close();
});

test('a Task about the agreement links to its page, and the page lists that Task', async ({ browser }) => {
  const item = await api('POST', '/api/tuition', { studentName: 'Synthetic Delta', title: 'Second installment', trigger: 'Due after module two', status: 'due' });
  const task = await api('POST', '/api/tasks', { description: 'Send the synthetic instalment invoice', date: '2026-12-20', subject: { type: 'tuition-agreement', id: item.id } });
  expect(task.subject.href).toBe(`/bookkeeping/tuition/${item.id}`);
  const context = await browser.newContext({ baseURL: server.baseURL });
  const page = await context.newPage();
  await page.goto(`/tasks?assignee=all&taskId=${task.id}`);
  const subject = page.locator('#task-panel .task-context-subject');
  await expect(subject).toHaveText('Synthetic Delta · Second installment');
  await subject.click();
  await expect(page).toHaveURL(new RegExp(`/bookkeeping/tuition/${item.id}$`));
  const record = page.locator('.tuition-record');
  await expect(record.locator('h1')).toHaveText('Second installment');
  const row = record.locator('[data-tuition-tasks] .tuition-record__row');
  await expect(row).toHaveCount(1);
  await expect(row.getByRole('link')).toHaveText('Send the synthetic instalment invoice');
  await expect(record.locator('[data-tuition-tasks] .dk-record__section-meta')).toHaveText('1 open');
  await context.close();
});

test('an account without the finance areas cannot open an agreement', async ({ browser }) => {
  const { user: operator } = await api('POST', '/api/users', { name: `Synthetic Operator ${Date.now()}`, email: `synthetic-${Date.now()}@example.invalid`, role: 'operator' });
  const context = await browser.newContext({ baseURL: server.baseURL, extraHTTPHeaders: { 'x-user-id': operator.id } });
  const page = await context.newPage();
  const denied = await page.request.get(`/api/tuition/${agreement.id}`);
  expect(denied.status()).toBe(403);
  await page.goto(`/bookkeeping/tuition/${agreement.id}`);
  await expect(page.locator('.tuition-record')).toHaveCount(0);
  await expect(page.locator('.dk-main')).toContainText('admin');
  await expect(page.locator('.dk-main')).not.toContainText('Deferred installment');
  // A Task about the agreement names it without a way in.
  const task = await api('POST', '/api/tasks', { description: 'Synthetic closed-area task', date: '2026-12-21', subject: { type: 'tuition-agreement', id: agreement.id } });
  await page.goto(`/tasks?assignee=all&taskId=${task.id}`);
  const subject = page.locator('#task-panel .task-context-subject');
  await expect(subject).toContainText('Synthetic Student');
  expect(await subject.evaluate((node) => node.tagName)).toBe('SPAN');
  await context.close();
});

test('the list retries a failed load, ignores a stale search, and a new agreement is saved once and opens as its page', async ({ browser }) => {
  const beta = await api('POST', '/api/tuition', { studentName: 'Synthetic Beta', title: 'Second installment', trigger: 'Actual agreed condition', status: 'conditional' });
  const context = await browser.newContext({ baseURL: server.baseURL }); const page = await context.newPage();
  let failOnce = true, oldSearchSeen = false, releaseSearch;
  const searchGate = new Promise((resolve) => { releaseSearch = resolve; });
  await page.route('**/api/tuition?*', async (route) => {
    const q = new URL(route.request().url()).searchParams.get('search');
    if (failOnce) { failOnce = false; return route.fulfill({ status: 503, json: { error: 'Synthetic initial outage' } }); }
    if (q === 'old') { oldSearchSeen = true; await searchGate; return route.fulfill({ json: { items: [{ id: 'stale', studentName: 'Stale search result', title: 'Old', trigger: 'Old', status: 'due' }], total: 1, nextCursor: null } }); }
    return route.continue();
  });
  await page.goto('/bookkeeping?view=tuition');
  await expect(page.locator('[data-tuition-status]')).toContainText('Synthetic initial outage');
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.locator('[data-tuition-list]')).toContainText('Synthetic Beta');
  await expect(page.locator(`[data-tuition-open="${beta.id}"]`)).toHaveAttribute('href', `/bookkeeping/tuition/${beta.id}`);
  await page.locator('[data-tuition-search]').fill('old'); await expect.poll(() => oldSearchSeen).toBe(true);
  await page.locator('[data-tuition-search]').fill('Synthetic');
  await expect(page.locator('[data-tuition-list]')).toContainText('Synthetic Beta');
  releaseSearch(); await page.waitForTimeout(250);
  await expect(page.locator('[data-tuition-list]')).not.toContainText('Stale search result');

  let posts = 0, releaseSave;
  const saveGate = new Promise((resolve) => { releaseSave = resolve; });
  await page.route('**/api/tuition', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    posts++; await saveGate; return route.continue();
  });
  await page.getByRole('button', { name: 'Add agreement' }).click();
  const form = page.locator('[data-tuition-form]');
  await expect(page.getByRole('heading', { name: 'New tuition agreement' })).toBeVisible();
  await form.locator('[name="studentName"]').fill('Synthetic Epsilon');
  await form.locator('[name="title"]').fill('Full tuition');
  await form.locator('[name="trigger"]').fill('Due before the first session');
  await form.locator('[name="status"]').selectOption('due');
  await form.evaluate((node) => { node.requestSubmit(); node.requestSubmit(); });
  await expect.poll(() => posts).toBe(1);
  await expect(form.getByRole('button', { name: 'Save agreement' })).toBeDisabled();
  releaseSave();
  await expect(page).toHaveURL(/\/bookkeeping\/tuition\/[0-9a-f-]+$/);
  await expect(page.locator('.tuition-record h1')).toHaveText('Full tuition');
  await expect(page.locator('.tuition-record .dk-record__state .dk-badge')).toHaveText(['Due']);
  expect(posts).toBe(1);
  await context.close();
});

test('an agreement that does not exist says so and offers Retry and the way back', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: server.baseURL }); const page = await context.newPage();
  await page.goto('/bookkeeping/tuition/00000000-0000-4000-8000-00000000dead');
  const record = page.locator('.tuition-record');
  await expect(record.getByRole('heading', { name: 'Tuition agreement not found' })).toBeVisible();
  await expect(record.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(record.getByRole('link', { name: 'Tuition agreements' })).toHaveAttribute('href', '/bookkeeping?view=tuition');
  await context.close();
});
