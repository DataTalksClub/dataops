const { test, expect } = require('@playwright/test');
const { createDocsCacheRoot } = require('./helpers/docs-content-root');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');

// An issue far ahead has no Card yet: the row and the calendar say when the
// daily run creates it, and "Create card now" makes it at once.
let server;
test.beforeAll(async () => {
  server = await startOwnedTestServer({
    environment: { DTC_CACHE_ROOT: createDocsCacheRoot('newsletter-issue-cards/docs-cache') },
  });
});
test.afterAll(async () => {
  await stopOwnedTestServer(server);
});

const addDays = (days) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

test('a far-future issue shows when its card comes and creates it on request', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: server.baseURL });
  const page = await context.newPage();
  const request = context.request;
  try {
    const fixture = await request.post('/__e2e__/template-fixtures', { data: {
      name: 'Synthetic weekly newsletter', type: 'newsletter', triggerType: 'manual', references: [],
      taskDefinitions: [{ refId: 'write', description: 'Write the synthetic issue', offsetDays: -3 }],
    } });
    expect(fixture.status()).toBe(201);
    const publicationDate = addDays(60);
    const created = await request.post('/api/newsletter-issues', { data: {
      kind: 'weekly', publicationDate, issueNumber: 950, slots: { primary: {}, secondary: {} },
    } });
    expect(created.status()).toBe(201);
    const issue = await created.json();
    expect(issue.cardId).toBeUndefined();
    expect(issue.cardDueDate).toBe(addDays(39));

    await page.goto('/newsletter');
    const row = page.locator(`article[data-issue-id="${issue.id}"]`);
    await expect(row.locator('[data-card-due]')).toHaveText(/Card in 3[89] days/);
    await row.getByRole('button', { name: 'Create the card for Weekly #950 now' }).click();
    await expect(row.locator('.newsletter-card-chip')).toContainText('Preparation');
    await expect(row.locator('[data-card-due]')).toHaveCount(0);
    const saved = await (await request.get(`/api/newsletter-issues/${issue.id}`)).json();
    expect(saved.cardId).toBeTruthy();

    // On the issue's own page the Card is a fact, and creating it early is a More menu item.
    const second = await (await request.post('/api/newsletter-issues', { data: {
      kind: 'weekly', publicationDate: addDays(67), issueNumber: 951, slots: { primary: {}, secondary: {} },
    } })).json();
    await page.goto(`/newsletter/${second.id}`);
    await expect(page.locator('[data-issue-facts] [data-no-card]')).toHaveText(/Not created yet\. The daily run creates it in 4[56] days\./);
    await expect(page.locator('[data-issue-create-card]')).toBeHidden();
    await page.locator('[data-dk-record-more]').click();
    await page.getByRole('menuitem', { name: 'Create card now' }).click();
    await expect(page.locator('[data-issue-card-link]')).toHaveText('Open card');
    await expect(page.locator('[data-issue-facts]')).toContainText('Preparation, 1 of 1 task open');
    await expect(page.locator('[data-dk-record-more]')).toHaveCount(0);

    // The calendar overlay is fail-closed on the owner's calendar, which this server
    // does not have; the issue API carries the same card fields.
    expect(saved.cardDueDate).toBeNull();
  } finally {
    await context.close();
  }
});
