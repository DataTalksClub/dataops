// "Open this record" is one transition.
//
// A link to a record in another surface (the "Deal" chip on a Bookkeeping
// row, a newsletter issue on the planner) used to reload the whole
// application and then walk through the destination's parent list and
// several loading messages before the record appeared. These tests pin the
// target behaviour: no page load, one loading state shaped like the record,
// only the requests the record needs, each of them once, and Back returns to
// the page the link was on. Synthetic data only.
const { test, expect } = require('@playwright/test');
const { setupPageWithAuth } = require('./helpers/auth');
const { createDocsCacheRoot } = require('./helpers/docs-content-root');
const { seedOperationsData } = require('./helpers/seed-operations-data');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');
const { recordStates, statesOf, watchApi } = require('./helpers/navigation-recording');

let server;
let organizationId;
let dealId;
let transactionId;

async function send(method, path, body) {
  const response = await fetch(`${server.baseURL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  expect(response.ok, `${method} ${path} ${response.status}`).toBeTruthy();
  return response.json();
}

// Slows the record's reads at the server, so every state the page passes
// through stays on screen long enough to be recorded.
async function slow(paths, delayMs = 250) {
  await send('POST', '/__e2e__/route-faults', {
    faults: paths.map((path) => ({ method: 'GET', path, delayMs, remaining: 20 })),
  });
}

test.beforeAll(async () => {
  server = await startOwnedTestServer({
    environment: { DTC_CACHE_ROOT: createDocsCacheRoot('record-link-navigation') },
  });
  await seedOperationsData(server.baseURL);
  const organization = await send('POST', '/api/sponsor-crm/organizations', {
    displayName: 'Synthetic Link Sponsor', domain: 'link-sponsor.example',
  });
  organizationId = (organization.organization || organization).id;
  const deal = await send('POST', '/api/sponsor-crm/deals', {
    organizationId, status: 'open', productKind: 'one-off', amountEur: 1500,
  });
  dealId = (deal.deal || deal).id;
  const created = await send('POST', '/api/bookkeeping/transactions', {
    description: 'Synthetic sponsor payment', transactionDate: '2026-11-12', counterparty: 'Synthetic Link Sponsor',
    amount: '1500.00', currency: 'EUR', entryType: 'income',
  });
  transactionId = (created.item || created.transaction || created).id;
});

test.afterAll(async () => stopOwnedTestServer(server));

test.afterEach(async () => {
  await fetch(`${server.baseURL}/__e2e__/route-faults`, { method: 'DELETE' });
});

// The ledger names a row's deal only through a sponsor-finance claim, which
// the isolated server's database cannot write; the claim is added to the real
// ledger response instead. Nothing else on the page is intercepted.
async function claimTransactionForDeal(page) {
  await page.route('**/api/bookkeeping/transactions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    const items = Array.isArray(body) ? body : body.items || body.transactions || [];
    for (const item of items) if (item.id === transactionId) item.sponsorDealId = dealId;
    return route.fulfill({ response, json: body });
  });
}

test('the Bookkeeping "Deal" chip opens the deal in one transition', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupPageWithAuth(page);
  await claimTransactionForDeal(page);
  await page.goto(`${server.baseURL}/bookkeeping`);
  const chip = page.locator('a[data-deal-link]').first();
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAttribute('href', `/sponsors/deals/${dealId}`);
  await page.waitForLoadState('networkidle');

  await slow([
    `/api/sponsor-crm/deals/${dealId}`,
    `/api/sponsor-crm/directory/deals/${dealId}/company`,
    `/api/sponsor-crm/activity/deal/${dealId}`,
    '/api/sponsor-crm/pipeline',
  ]);
  await recordStates(page);
  const { requests, documents } = watchApi(page);
  await chip.click();

  await expect(page).toHaveURL(new RegExp(`/sponsors/deals/${dealId}$`));
  await expect(page.locator('[data-record-panel="overview"]')).toContainText('Deal details');
  await expect(page.locator('.crm-deal-head [data-record-company]')).toHaveText('Synthetic Link Sponsor');
  await page.waitForLoadState('networkidle');

  // No page load: the application that showed Bookkeeping shows the deal.
  expect(documents).toEqual([]);

  // Bookkeeping, then one loading state shaped like the deal, then the deal.
  const states = await statesOf(page);
  const loading = [...new Set(states.flatMap((state) => state.loading))];
  expect(loading).toEqual(['Loading deal']);
  expect(states.some((state) => state.headings.includes('Pipeline'))).toBe(false);
  const afterClick = states.slice(1).map((state) => state.headings.join(' / '));
  // The record owns the canvas: the CRM heading steps aside for the deal's own.
  expect([...new Set(afterClick)]).toEqual(['Loading deal…', 'One-off / Deal details / Recent activity']);

  // Only what the deal page shows, each read once, none of them a list, and
  // every one asked for by the deal's id: no read waits for another's answer.
  const crm = requests.filter((request) => request.includes('/api/sponsor-crm/'));
  expect([...crm].sort()).toEqual([
    `GET /api/sponsor-crm/activity/deal/${dealId}?limit=3`,
    `GET /api/sponsor-crm/deals/${dealId}`,
    `GET /api/sponsor-crm/directory/deals/${dealId}/company`,
    `GET /api/sponsor-crm/pipeline?view=all&dealId=${dealId}&limit=1`,
  ]);
  expect(new Set(requests).size).toBe(requests.length);

  // Back returns to the page the link was on.
  await page.goBack();
  await expect(page).toHaveURL(/\/bookkeeping/);
  await expect(page.getByRole('heading', { name: 'Bookkeeping' })).toBeVisible();
  await expect(page.locator('a[data-deal-link]').first()).toBeVisible();
});

test('a cold deal address shows the deal without the Pipeline list behind it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupPageWithAuth(page);
  const { requests } = watchApi(page);
  await page.goto(`${server.baseURL}/sponsors/deals/${dealId}`);
  await expect(page.locator('[data-record-panel="overview"]')).toContainText('Deal details');
  await page.waitForLoadState('networkidle');
  const crm = requests.filter((request) => request.includes('/api/sponsor-crm/'));
  expect(crm.filter((request) => request.includes('/pipeline'))).toEqual([
    `GET /api/sponsor-crm/pipeline?view=all&dealId=${dealId}&limit=1`,
  ]);
  expect(new Set(crm).size).toBe(crm.length);
  await expect(page.locator('[data-crm-bookings]')).toBeHidden();
});

test('a newsletter issue link opens the issue with one loading state and no page load', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupPageWithAuth(page);
  await page.goto(`${server.baseURL}/newsletter`);
  const link = page.locator('a[href^="/newsletter/"]').first();
  await expect(link).toBeVisible();
  const issueId = (await link.getAttribute('href')).split('/').pop();
  await page.waitForLoadState('networkidle');

  await slow([`/api/newsletter-issues/${issueId}`, `/api/newsletter-issues/${issueId}/draft`]);
  await recordStates(page);
  const { requests, documents } = watchApi(page);
  await link.click();

  await expect(page).toHaveURL(new RegExp(`/newsletter/${issueId}$`));
  await expect(page.locator('[data-newsletter-editor]')).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(documents).toEqual([]);
  const loading = [...new Set((await statesOf(page)).flatMap((state) => state.loading))];
  expect(loading).toEqual(['Loading newsletter issue']);
  const reads = requests.filter((request) => request.startsWith(`GET /api/newsletter-issues/${issueId}`));
  expect([...reads].sort()).toEqual([
    `GET /api/newsletter-issues/${issueId}`,
    `GET /api/newsletter-issues/${issueId}/draft`,
  ]);

  await page.goBack();
  await expect(page).toHaveURL(/\/newsletter$/);
});

test('a link to a Task opens its dialog over the page it was on', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupPageWithAuth(page);
  await send('POST', '/api/tasks', {
    description: 'Synthetic follow-up for the link sponsor',
    date: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    subject: { type: 'sponsor-deal', id: dealId },
  });
  await page.goto(`${server.baseURL}/sponsors/followups`);
  const link = page.locator('.crm-followups a[href*="taskId="]').first();
  await expect(link).toBeVisible();
  await page.waitForLoadState('networkidle');
  const { requests, documents } = watchApi(page);
  await link.click();
  await expect(page.locator('#task-panel')).toBeVisible();
  await expect(page).toHaveURL(/\/sponsors\/followups\?taskId=/);
  await page.waitForLoadState('networkidle');
  expect(documents).toEqual([]);
  // The Work Queue is not loaded just to carry the dialog.
  expect(requests.filter((request) => /^GET \/api\/(cards|tasks\?|recurring|templates)/.test(request))).toEqual([]);
  await expect(page.locator('.crm-followups')).toBeVisible();
});

// One sponsor newsletter with one issue that names a sponsor, which files a lead.
async function seedSponsorNewsletter() {
  const newsletter = await send('POST', '/api/sponsor-crm/newsletters', {
    name: 'Synthetic Link Weekly', url: 'https://link-weekly.example.invalid',
    senders: ['weekly@link-weekly.example.invalid'], expectedIntervalDays: 7, subscriptionStatus: 'subscribed',
  });
  const issue = await send('POST', `/api/sponsor-crm/newsletters/${newsletter.id}/issues`, {
    issueKey: 'link-weekly/1', title: 'Synthetic issue one', publishedAt: '2026-11-03', source: 'public-archive',
    sponsors: [{ name: 'Synthetic Issue Sponsor', url: 'https://issue-sponsor.example.invalid', blurb: 'Synthetic' }],
  });
  return { newsletterId: newsletter.id, leadId: issue.leads[0].id };
}

test('a cold sponsor newsletter address reads that newsletter, not the newsletter list', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupPageWithAuth(page);
  const { newsletterId } = await seedSponsorNewsletter();
  const { requests } = watchApi(page);
  await page.goto(`${server.baseURL}/sponsors/newsletters/${newsletterId}`);
  await expect(page.locator('[data-crm-newsletter-detail]')).toContainText('Synthetic issue one');
  await page.waitForLoadState('networkidle');
  const crm = requests.filter((request) => request.includes('/api/sponsor-crm/'));
  // The newsletter and its issues, each once; the list is not read behind it.
  expect([...crm].sort()).toEqual([
    `GET /api/sponsor-crm/newsletters/${newsletterId}`,
    `GET /api/sponsor-crm/newsletters/${newsletterId}/issues`,
  ]);
  await expect(page.locator('[data-crm-newsletters]')).toBeHidden();

  // Going back reads the list then, once.
  await page.locator('[data-close-newsletter]').click();
  await expect(page.locator('[data-crm-newsletters] [data-open-newsletter]').first()).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(requests.filter((request) => request.startsWith('GET /api/sponsor-crm/newsletters?'))).toHaveLength(1);
});

test('a cold lead address asks for the lead beside its list, not after it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupPageWithAuth(page);
  const { leadId } = await seedSponsorNewsletter();
  // The list answers late: a lead read that waited for it would start after the delay.
  await slow(['/api/sponsor-crm/leads'], 600);
  const started = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/sponsor-crm/leads')) started.push({ path: url.pathname + url.search, at: Date.now() });
  });
  await page.goto(`${server.baseURL}/sponsors/leads/${leadId}`);
  await expect(page.locator(`[data-lead-row="${leadId}"]`)).toBeVisible();
  await page.waitForLoadState('networkidle');
  const list = started.find((request) => request.path.startsWith('/api/sponsor-crm/leads?'));
  const lead = started.find((request) => request.path === `/api/sponsor-crm/leads/${leadId}`);
  expect(list, 'the list is read').toBeTruthy();
  expect(lead, 'the lead is read').toBeTruthy();
  expect(Math.abs(lead.at - list.at)).toBeLessThan(300);
  expect(started.filter((request) => request.path === `/api/sponsor-crm/leads/${leadId}`)).toHaveLength(1);
});
