// A link to a record deep inside a surface opens it in one wave of reads.
//
// The email queue, a sales campaign and Bookkeeping used to read the record's
// surroundings first and only then ask for what the link named: the queue's
// list before the linked email, the campaign before its email drafts, the
// ledger before its evidence and before the month's summary and statement
// lines. A Bookkeeping transaction is a page of its own now and reads only
// itself. Each step was a round trip and usually another loading message.
// These tests pin the target: reads that do not depend on each other start
// together, each is made once, and the page shows one loading state shaped
// like the destination. A link to a Card opens the Card dialog over the page
// it is on, the same way a link to a Task does; a link to a document or to a
// person opens that record. Synthetic data only.
const { test, expect } = require('@playwright/test');
const { setupPageWithAuth } = require('./helpers/auth');
const { createDocsCacheRoot } = require('./helpers/docs-content-root');
const { seedOperationsData } = require('./helpers/seed-operations-data');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');
const { addLink, chainedReads, recordStates, statesOf, watchApi } = require('./helpers/navigation-recording');

const PLAN_ID = 'synthetic-link-plan';
// Where the sponsor thank-you template lives; the deal's finance panel links to it.
const TEMPLATE_ADDRESS = '/06-finance-and-compliance/create-and-collect-invoices/templates/email-to-sponsor-when-payment-has-been-received.md';
const TEMPLATE_DOC = [
  '---',
  'id: template.finance.bookkeeping.email-to-sponsor-when-payment-has-been-received',
  'title: Synthetic payment received email',
  'summary: Synthetic thank-you template.',
  'doc_type: template',
  'domain: finance',
  '---',
  '',
  '# Synthetic payment received email',
  '',
  'Thank you for <WHAT_WAS_PAID>.',
  '',
].join('\n');

let server;
let transactionId;
let waitingEmailId;
let rejectedEmailId;
let salesCampaignId;
let card;
let personTask;

async function send(method, path, body) {
  const response = await fetch(`${server.baseURL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  expect(response.ok, `${method} ${path} ${response.status}`).toBeTruthy();
  return response.json();
}

// Slows reads at the server, so reads made one after another are told apart
// from reads made together, and every state the page passes through stays on
// screen long enough to be recorded.
async function slow(paths, delayMs = 250) {
  await send('POST', '/__e2e__/route-faults', {
    faults: paths.map((path) => ({ method: 'GET', path, delayMs, remaining: 20 })),
  });
}

const queueEmail = (key, subject) => send('POST', '/api/email-queue/items', {
  idempotencyKey: key,
  basis: 'custom',
  content: {
    recipients: [{ email: `${key}@example.invalid`, name: 'Synthetic Lead' }],
    subject,
    text: 'A synthetic note.\n\nSecond paragraph.',
  },
});

// Every API read has answered and no new one follows. The email preview keeps
// the network busy, so the queue cannot wait for the page to go idle.
async function settled(page, timeline) {
  await expect.poll(() => timeline.length > 0 && timeline.every((entry) => entry.finishedAt !== null)).toBe(true);
  await page.waitForTimeout(400);
  expect(timeline.every((entry) => entry.finishedAt !== null)).toBe(true);
}

// Opens a light page to click from, with everything it loads settled.
async function openOrigin(page, path = '/plans') {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupPageWithAuth(page);
  await page.goto(`${server.baseURL}${path}`);
  await expect(page.locator('#document-list h1').first()).toBeVisible();
  await page.waitForLoadState('networkidle');
}

test.beforeAll(async () => {
  server = await startOwnedTestServer({
    environment: {
      DTC_CACHE_ROOT: createDocsCacheRoot('deep-link-navigation', { [`content${TEMPLATE_ADDRESS}`]: TEMPLATE_DOC }),
    },
  });
  await seedOperationsData(server.baseURL);
  const created = await send('POST', '/api/bookkeeping/transactions', {
    description: 'Synthetic sponsor payment', transactionDate: '2026-11-12', counterparty: 'Synthetic Link Sponsor',
    amount: '1500.00', currency: 'EUR', entryType: 'income',
  });
  transactionId = (created.item || created.transaction || created).id;

  waitingEmailId = (await queueEmail('deep-link-waiting', 'Synthetic waiting hello')).item.id;
  const rejected = (await queueEmail('deep-link-rejected', 'Synthetic rejected hello')).item;
  rejectedEmailId = rejected.id;
  await send('POST', `/api/email-queue/items/${rejectedEmailId}/reject`, { revision: rejected.revision, reason: 'synthetic' });

  const campaign = await send('POST', '/api/sales-campaigns', {
    kind: 'dated', title: 'Synthetic sponsor push', milestoneDate: '2027-03-31', nextAction: 'Start outreach',
  });
  salesCampaignId = campaign.campaign.id;

  await send('POST', '/api/plans', {
    id: PLAN_ID, title: 'Synthetic link plan', status: 'active', ownerId: '00000000-0000-0000-0000-000000000001',
  });
  card = (await send('GET', '/api/cards')).cards.items[0];

  const organization = await send('POST', '/api/sponsor-crm/organizations', {
    displayName: 'Synthetic Link Sponsor', domain: 'link-sponsor.example',
  });
  const person = await send('POST', '/api/sponsor-crm/contacts', {
    organizationId: organization.id, name: 'Synthetic Link Person', emails: ['person@link-sponsor.example'],
  });
  const task = await send('POST', '/api/tasks', {
    description: 'Synthetic follow-up with a person', date: '2026-11-20', subject: { type: 'sponsor-person', id: person.id },
  });
  personTask = await send('GET', `/api/tasks/${task.id}`);
});

test.afterAll(async () => stopOwnedTestServer(server));

test.afterEach(async () => {
  await fetch(`${server.baseURL}/__e2e__/route-faults`, { method: 'DELETE' });
});

test('a link to an email outside the open tab reads it together with the queue', async ({ page }) => {
  await openOrigin(page);
  await slow(['/api/email-queue', `/api/email-queue/items/${rejectedEmailId}`]);
  const link = await addLink(page, `/email-queue?item=${rejectedEmailId}`);
  await recordStates(page);
  const { requests, documents, timeline } = watchApi(page);
  await link.click();

  await expect(page.locator('.eq-detail .dk-split__title')).toHaveText('Synthetic rejected hello');
  await settled(page, timeline);
  expect(documents).toEqual([]);
  // The rejected email is not in the "To review" tab: its own read does not wait for the list.
  expect([...requests].sort()).toEqual([
    `GET /api/email-queue/items/${rejectedEmailId}`,
    'GET /api/email-queue?status=review',
  ]);
  expect(chainedReads(timeline)).toEqual([]);
  // The email pane goes from loading to the email, never through "not in the queue".
  const headings = new Set((await statesOf(page)).slice(1).flatMap((state) => state.headings));
  expect([...headings].sort()).toEqual(['Email', 'Email queue', 'Emails', 'Synthetic rejected hello']);
  await expect(page.getByText('This email is not in the queue')).toHaveCount(0);
});

test('a link to an email waiting for review asks only for its exact copy after it', async ({ page }) => {
  await openOrigin(page);
  await slow(['/api/email-queue', `/api/email-queue/items/${waitingEmailId}`]);
  const link = await addLink(page, `/email-queue?item=${waitingEmailId}`);
  const { requests, timeline } = watchApi(page);
  await link.click();

  await expect(page.locator('.eq-detail .dk-split__title')).toHaveText('Synthetic waiting hello');
  await expect(page.locator('.eq-queue')).not.toContainText('Loading');
  await settled(page, timeline);
  expect(new Set(requests).size).toBe(requests.length);
  // The exact copy is presented only for an email that can be approved, so it follows the email itself.
  expect(chainedReads(timeline)).toEqual([`GET /api/email-queue/items/${waitingEmailId}/review`]);
});

test('a sales campaign opens with its email drafts in one wave and one paint', async ({ page }) => {
  await openOrigin(page);
  await slow([`/api/sales-campaigns/${salesCampaignId}`, '/api/email-queue']);
  const link = await addLink(page, `/sales-campaigns/${salesCampaignId}`);
  await recordStates(page);
  const { requests, documents, timeline } = watchApi(page);
  await link.click();

  await expect(page.getByRole('heading', { name: 'Synthetic sponsor push' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Email drafts' })).toBeVisible();
  // The campaign is a record page: the way back is named after the list it returns to.
  await expect(page.locator('#document-list .dk-record__back')).toHaveText('Sales campaigns');
  await expect(page.locator('#document-list .dk-next')).toContainText('Outreach starts');
  await page.waitForLoadState('networkidle');
  expect(documents).toEqual([]);
  expect([...requests].sort()).toEqual([
    `GET /api/email-queue?campaignId=${salesCampaignId}`,
    `GET /api/sales-campaigns/${salesCampaignId}`,
  ]);
  expect(chainedReads(timeline)).toEqual([]);

  // One loading state, then the whole campaign: never the campaign without its drafts section.
  const states = (await statesOf(page)).slice(1);
  expect([...new Set(states.flatMap((state) => state.loading))]).toEqual(['Loading campaign']);
  const painted = states.filter((state) => state.headings.includes('Synthetic sponsor push'));
  expect(painted.length).toBeGreaterThan(0);
  expect(painted.every((state) => state.headings.includes('Email drafts'))).toBe(true);
});

test('a Bookkeeping month opens from Finance with every read in one wave', async ({ page }) => {
  // Finance lists the months of the current year; the seeded money is dated 2026.
  await page.clock.setFixedTime(new Date('2026-12-15T10:00:00Z'));
  await openOrigin(page, '/finance');
  const link = page.locator('a[href^="/bookkeeping?month="]').first();
  await expect(link).toBeVisible();
  const month = new URL(await link.getAttribute('href'), server.baseURL).searchParams.get('month');
  const [year, monthNumber] = month.split('-').map(Number);
  const shifted = (delta) => {
    const index = year * 12 + (monthNumber - 1) + delta;
    return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
  };
  const reads = [
    '/api/bookkeeping/transactions', '/api/bookkeeping/invoices',
    '/api/bookkeeping/documents', '/api/bookkeeping/links', '/api/bookkeeping/accounts', '/api/bookkeeping/reports',
    '/api/finance/summary', '/api/bookkeeping/review',
    `/api/reconcile/months/${shifted(-1)}`, `/api/reconcile/months/${month}`, `/api/reconcile/months/${shifted(1)}`,
  ];
  await slow(reads);
  await recordStates(page);
  const { requests, documents, timeline } = watchApi(page);
  await link.click();

  await expect(page).toHaveURL(new RegExp(`/bookkeeping\\?month=${month}`));
  await expect(page.locator('.bookkeeping-ledger')).not.toContainText('Loading transactions');
  await page.waitForLoadState('networkidle');
  expect(documents).toEqual([]);
  // The address names the month, so nothing waits for the ledger to work it out.
  // The month's review state is one of those reads, not a round after them.
  const query = { '/api/finance/summary': `?year=${year}`, '/api/bookkeeping/review': `?period=${month}` };
  expect([...requests].sort()).toEqual(reads.map((path) => `GET ${path}${query[path] || ''}`).sort());
  expect(chainedReads(timeline)).toEqual([]);

  // Finance, then the month: the table's own loading state first, and after it
  // at most the place the year's summary fills, never a second whole-page state.
  const loading = [...new Set((await statesOf(page)).flatMap((state) => state.loading))];
  expect(loading[0]).toBe('Loading transactions');
  expect(loading.slice(1).every((state) => state === SUMMARY_LOADING)).toBe(true);
});

const SUMMARY_LOADING = 'Loading tax and health-insurance entries';
const MONTH_READS = [
  '/api/bookkeeping/transactions', '/api/bookkeeping/invoices',
  '/api/bookkeeping/documents', '/api/bookkeeping/links', '/api/bookkeeping/accounts', '/api/bookkeeping/reports',
  '/api/finance/summary', '/api/bookkeeping/review', '/api/reconcile/months/2026-10', '/api/reconcile/months/2026-11', '/api/reconcile/months/2026-12',
];

// A slowed read must not reach into the next test.
test.afterEach(() => fetch(`${server.baseURL}/__e2e__/route-faults`, { method: 'DELETE' }));

test('the month table is drawn when the transactions arrive and does not wait for a slow summary', async ({ page }) => {
  await openOrigin(page);
  await slow(['/api/finance/summary'], 2500);
  await page.goto(`${server.baseURL}/bookkeeping?month=2026-11`);
  const row = page.locator('.bookkeeping-ledger [data-tx]', { hasText: 'Synthetic Link Sponsor' });
  await expect(row).toBeVisible({ timeout: 2000 });
  // The summary has not answered: its section says so in its own place, under the drawn table.
  await expect(page.locator('.bookkeeping-ledger .bk-mandatory-payments').first()).toContainText(SUMMARY_LOADING);
  await expect(page.locator('.bookkeeping-ledger')).not.toContainText(SUMMARY_LOADING, { timeout: 5000 });
  await expect(row).toBeVisible();
});

test('returning to a month shows it at once from memory while every read is taken again behind it', async ({ page }) => {
  await openOrigin(page, '/bookkeeping?month=2026-11');
  const row = page.locator('.bookkeeping-ledger [data-tx]', { hasText: 'Synthetic Link Sponsor' });
  await expect(row).toBeVisible();
  await page.waitForLoadState('networkidle');

  // Leave the month the way a record page does, then come back with every read slow.
  await (await addLink(page, '/finance')).click();
  await expect(page).toHaveURL(/\/finance$/);
  await expect(page.locator('#document-list h1').first()).toBeVisible();
  await page.waitForLoadState('networkidle');
  // Long enough away that nothing in memory counts as just read.
  await page.waitForTimeout(10_500);
  await slow(MONTH_READS, 2000);
  await recordStates(page);
  const { requests, timeline } = watchApi(page);
  const leftAt = Date.now();
  await page.goBack();
  await expect(row).toBeVisible({ timeout: 1000 });
  expect(Date.now() - leftAt).toBeLessThan(1500);
  // No read has answered yet, and the page shows the month, never a loading state.
  const monthReads = () => timeline.filter((entry) => /\/api\/(bookkeeping|finance|reconcile)\//.test(entry.request));
  expect(monthReads().length).toBeGreaterThan(5);
  expect(monthReads().every((entry) => entry.finishedAt === null)).toBe(true);
  await page.waitForLoadState('networkidle');
  await expect(row).toBeVisible();
  expect((await statesOf(page)).flatMap((state) => state.loading)).toEqual([]);
  // Each address is read again exactly once.
  const monthRequests = requests.filter((request) => /\/api\/(bookkeeping|finance|reconcile)\//.test(request));
  expect(new Set(monthRequests).size).toBe(monthRequests.length);
  expect(monthRequests).toEqual(expect.arrayContaining(['GET /api/bookkeeping/transactions', 'GET /api/finance/summary?year=2026', 'GET /api/bookkeeping/review?period=2026-11']));
});

test('a link to a Bookkeeping transaction reads its record in one wave and never the ledger', async ({ page }) => {
  await openOrigin(page);
  const recordReads = [`/api/bookkeeping/transactions/${transactionId}/record`, `/api/bookkeeping/transactions/${transactionId}/suggestions`];
  await slow(recordReads);
  // The address a transaction had while it was a dialog over its month lands on its page.
  const link = await addLink(page, `/bookkeeping?tx=${transactionId}`);
  await recordStates(page);
  const { requests, documents, timeline } = watchApi(page);
  await link.click();

  await expect(page).toHaveURL(new RegExp(`/bookkeeping/transactions/${transactionId}$`));
  await expect(page.locator('.bk-tx-record h1')).toHaveText('Synthetic Link Sponsor');
  await page.waitForLoadState('networkidle');
  expect(documents).toEqual([]);
  // The record and what may belong to it, together and once each: no ledger,
  // no list of every document or link, no month of statement lines.
  expect([...requests].sort()).toEqual(recordReads.map((path) => `GET ${path}`).sort());
  expect(chainedReads(timeline)).toEqual([]);
  // Plans, then one loading state shaped like the record, then the record.
  const states = await statesOf(page);
  expect([...new Set(states.flatMap((state) => state.loading))]).toEqual(['Loading transaction']);
  expect(await page.locator('.bookkeeping-ledger, dialog[open]').count()).toBe(0);
  const painted = states.filter((state) => state.headings.includes('Synthetic Link Sponsor'));
  expect(painted.length).toBeGreaterThan(0);
  expect(painted.every((state) => state.headings.includes('Booking'))).toBe(true);
});

test('a Card link on a plan opens the Card dialog over the plan', async ({ page }) => {
  // No API links a Card to a plan yet, so the plan's real work response is
  // given one Card that exists. Nothing else on the page is intercepted.
  await page.route(`**/api/plans/${PLAN_ID}/work`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.cards = [{ id: card.id, title: card.title, anchorDate: card.anchorDate, stage: card.stage }];
    return route.fulfill({ response, json: body });
  });
  await openOrigin(page, `/plans/${PLAN_ID}`);
  const link = page.locator(`a[href="/cards?cardId=${card.id}"]`);
  await expect(link).toBeVisible();
  const { requests, documents } = watchApi(page);
  await link.click();

  await expect(page.locator('#card-panel')).toBeVisible();
  await expect(page.locator('#card-panel')).toContainText(card.title);
  await expect(page).toHaveURL(new RegExp(`/plans/${PLAN_ID}\\?card=${card.id}$`));
  await page.waitForLoadState('networkidle');
  expect(documents).toEqual([]);
  // The Cards board is not loaded just to carry the dialog, and the plan stays under it.
  expect(requests.filter((request) => /^GET \/api\/(cards(\?|$)|tasks\?status|recurring|templates(\?|$))/.test(request))).toEqual([]);
  expect(requests.filter((request) => request.startsWith(`GET /api/plans/${PLAN_ID}`))).toEqual([]);
  await expect(page.getByRole('heading', { name: 'Synthetic link plan' })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/plans/${PLAN_ID}$`));
  await expect(page.locator('#card-panel')).toBeHidden();
});

test('a link to a template document opens the document in the application', async ({ page }) => {
  await openOrigin(page);
  const link = await addLink(page, TEMPLATE_ADDRESS);
  const { documents } = watchApi(page);
  await link.click();

  await expect(page.locator('#document-title')).toHaveValue('Synthetic payment received email');
  await expect(page.locator('#document-path')).toHaveText(`content${TEMPLATE_ADDRESS}`);
  await expect(page).toHaveURL(`${server.baseURL}${TEMPLATE_ADDRESS}`);
  // The template, not the Work Queue, and without loading the application again.
  expect(documents).toEqual([]);
  // The sidebar follows: the document sits under Process Docs, not under the page the link was on.
  await expect(page.locator('#docs-nav-button')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.workspace-nav-button[data-workspace-view="plans"]')).not.toHaveAttribute('aria-current', 'page');

  await page.goBack();
  await expect(page).toHaveURL(/\/plans$/);
});

test('the subject link of a Task about a person opens that person', async ({ page }) => {
  const { subject } = personTask;
  expect(subject.href).toBe(`/sponsors/people/${subject.id}`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupPageWithAuth(page);
  const { requests } = watchApi(page);
  await page.goto(`${server.baseURL}${subject.href}`);

  await expect(page.locator('[data-person-title]')).toHaveText('Synthetic Link Person');
  await expect(page).toHaveURL(`${server.baseURL}/sponsors/people/${subject.id}`);
  // The person's record on its own: the People list is neither shown nor searched.
  await expect(page.locator('[data-open-person]')).toHaveCount(0);
  expect(requests.filter((request) => /^GET \/api\/sponsor-crm\/directory\/people(\?|$)/.test(request))).toEqual([]);
});
