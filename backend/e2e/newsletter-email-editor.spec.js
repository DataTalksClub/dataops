const { test, expect } = require('@playwright/test');
const { createDocsCacheRoot } = require('./helpers/docs-content-root');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');

// The newsletter email is built in DataOps: start an empty draft (nothing is
// imported), add blocks from the type picker, watch the live preview follow the
// unsaved form, open the full rendered email, and see that only the owner can
// approve (this E2E actor is not the owner). No page ever offers a Relay import,
// a Relay sync or the retired Markdown package.

const SCREENSHOTS = process.env.NEWSLETTER_EDITOR_SCREENSHOT_DIR || '';
let server;
test.use({ screenshot: 'off', trace: 'off', video: 'off' });

test.beforeAll(async () => {
  server = await startOwnedTestServer({
    environment: { DTC_CACHE_ROOT: createDocsCacheRoot('newsletter-email-editor') },
  });
});

test.afterAll(async () => {
  await stopOwnedTestServer(server);
});

test('builds an issue email in DataOps with a live preview, and approval stays with the owner', async ({ browser }) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({ baseURL: server.baseURL, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const browserRelayCalls = [];
  page.on('request', (req) => { if (/relay\.datatalks\.club/.test(req.url())) browserRelayCalls.push(req.url()); });
  try {
    const created = await context.request.post('/api/newsletter-issues', {
      data: { kind: 'weekly', publicationDate: '2027-04-04', issueNumber: 977, status: 'drafting', slots: { primary: {}, secondary: {} } },
    });
    expect(created.status(), await created.text()).toBe(201);
    const issue = await created.json();

    await page.goto(`/newsletter/${issue.id}`);
    // The issue is a record page: the way back, one state, and the next step with the page's one filled button.
    await expect(page.locator('.dk-record__back')).toHaveText('Newsletter');
    await expect(page.locator('.dk-record__title')).toHaveText('Weekly #977');
    await expect(page.locator('.dk-record__state .dk-badge')).toHaveText(['Drafting']);
    await expect(page.locator('[data-issue-next-step]')).toContainText('Start the email draft');
    await expect(page.locator('[data-start-draft]')).toBeVisible();
    await expect(page.locator('.dk-button--primary:visible')).toHaveText(['Start the draft']);
    await expect(page.locator('[data-issue-disclosures]')).toBeHidden();
    await expect(page.locator('body')).not.toContainText('Import blocks from Relay');
    await page.locator('[data-start-draft]').click();
    await expect(page.locator('[data-block-id]')).toHaveCount(1);

    await page.locator('[data-add-block]').click();
    await page.locator('[data-block-picker] [data-block-type="feature"]').click();
    await expect(page.locator('[data-block-id]')).toHaveCount(2);
    const form = page.locator('[data-block-form]');
    await form.locator('input[name="title"]').fill('E2E feature title');
    await expect(page.locator('[data-live-preview]')).toHaveAttribute('srcdoc', /E2E feature title/);
    await form.locator('[data-action="save"]').click();
    await expect(page.locator('[data-editor-status]')).toContainText('Saved Feature');

    const envelope = page.locator('[data-envelope-form]');
    await envelope.locator('input[name="subject"]').fill('E2E subject | DataTalks.Club Weekly');
    await envelope.locator('[data-action="save-envelope"]').click();
    await expect(page.locator('[data-editor-status]')).toContainText('Subject saved');
    // The next step follows the draft; the full email opens from it, and nowhere else.
    await expect(page.locator('[data-issue-next-step]')).toContainText('Finish the email');
    await expect(page.locator('[data-full-email-link]')).toHaveCount(1);
    await expect(page.locator('[data-full-email-link]')).toHaveAttribute('href', `/newsletter-issues/${issue.id}/preview`);
    await expect(page.locator('.dk-button--primary:visible')).toHaveText(['Save block']);
    // History and the technical record are closed rows that say what is inside.
    await expect(page.locator('[data-issue-history] .dk-disclosure__meta')).toContainText('Last change');
    await page.locator('[data-issue-history] summary').click();
    await expect(page.locator('[data-issue-history] [data-history] li').first()).toContainText('changed the subject');
    await expect(page.locator('[data-issue-technical]')).not.toHaveAttribute('open', '');
    // The issue is edited from its own page, and an open slot is booked from its row.
    await expect(page.locator('[data-issue-sponsors] [data-slot-book]')).toHaveText(['Book a sponsor', 'Book a sponsor']);
    await page.locator('[data-issue-edit]').click();
    await expect(page.locator('dialog[open] [data-dialog-title]')).toHaveText('Weekly #977');
    await page.locator('dialog[open] textarea[name="planningNote"]').fill('Synthetic planning note');
    await page.locator('dialog[open] [data-save]').click();
    await expect(page.locator('[data-issue-facts]')).toContainText('Synthetic planning note');
    for (const retired of ['Sync with Relay', 'Check Relay', 'Edit Markdown', 'Markdown &']) {
      await expect(page.locator('body')).not.toContainText(retired);
    }
    if (SCREENSHOTS) await page.screenshot({ path: `${SCREENSHOTS}/editor-1280.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, 'the editor fits a phone width').toBeLessThanOrEqual(1);
    if (SCREENSHOTS) await page.screenshot({ path: `${SCREENSHOTS}/editor-390.png`, fullPage: true });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/newsletter-issues/${issue.id}/preview`);
    await expect(page.locator('[data-email-frame]')).toHaveAttribute('srcdoc', /E2E feature title/);
    await expect(page.locator('[data-envelope]')).toContainText('E2E subject | DataTalks.Club Weekly');
    await expect(page.locator('[data-review-panel]')).toContainText('Only Alexey or Orin approves');
    await expect(page.locator('[data-approve-form]')).toHaveCount(0);
    if (SCREENSHOTS) await page.screenshot({ path: `${SCREENSHOTS}/full-email-1280.png`, fullPage: true });

    const draft = await (await context.request.get(`/api/newsletter-issues/${issue.id}/draft`)).json();
    const approve = await context.request.post(`/api/newsletter-issues/${issue.id}/draft/approve`, {
      data: { version: draft.draft.version, payloadHash: draft.draft.payloadHash },
    });
    expect(approve.status()).toBe(403);
    expect((await approve.json()).code).toBe('newsletter_owner_required');
    expect(browserRelayCalls).toEqual([]);
  } finally {
    await context.close();
  }
});
