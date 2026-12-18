// An open email in the Email queue is a record in the queue's detail pane:
// the subject in the pane's head, one state, the one step with the screen's one filled button, the message,
// then closed rows. Reject lives in the More menu and confirms; each control
// is on the screen once, and the pane is the only scroller. Synthetic data only.
const { test, expect } = require('@playwright/test');
const { setupPageWithAuth } = require('./helpers/auth');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');

let server;
let waiting;
let other;

async function send(method, path, body, headers = {}) {
  const response = await fetch(`${server.baseURL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  expect(response.ok, `${method} ${path} ${response.status}`).toBeTruthy();
  return response.json();
}

const queueEmail = (key, subject, extra = {}) => send('POST', '/api/email-queue/items', {
  idempotencyKey: key,
  basis: 'custom',
  ...extra,
  content: {
    recipients: [{ email: `${key}@example.invalid`, name: 'Synthetic Lead' }],
    subject,
    text: Array.from({ length: 30 }, (_, index) => `Synthetic paragraph ${index + 1} of a long note.`).join('\n\n'),
  },
});

test.beforeAll(async () => {
  server = await startOwnedTestServer();
  const campaign = await send('POST', '/api/sales-campaigns', {
    kind: 'dated', title: 'Synthetic sponsor push', milestoneDate: '2027-03-31', nextAction: 'Start outreach',
  });
  waiting = (await queueEmail('record-waiting', 'Synthetic record hello', { campaignId: campaign.campaign.id, tags: ['synthetic'] })).item;
  other = (await queueEmail('record-other', 'Synthetic second hello')).item;
});

test.afterAll(async () => stopOwnedTestServer(server));

async function open(page, id, viewport = { width: 1440, height: 900 }) {
  await page.setViewportSize(viewport);
  await setupPageWithAuth(page);
  await page.goto(`${server.baseURL}/email-queue?item=${id}`);
  const record = page.locator('.eq-detail .dk-record');
  await expect(record.locator('[data-action=approve]')).toBeEnabled();
  return record;
}

test('the open email reads state, step, message, then closed rows, with each control once', async ({ page }) => {
  const record = await open(page, waiting.id);
  await expect(record.locator('.dk-record__context')).toHaveText('Custom email · Sales campaign');
  await expect(record.locator('.dk-record__context a')).toHaveAttribute('href', /^\/sales-campaigns\//);
  // The pane's head names the email; the record under it starts at its context.
  await expect(page.locator('.eq-detail .dk-split__title')).toHaveText('Synthetic record hello');
  await expect(record.locator('.dk-record__title')).toHaveCount(0);
  await expect(record.locator('.dk-record__state .dk-badge')).toHaveText(['Needs approval']);
  await expect(record.locator('.dk-next__text')).toHaveText('Approve it, or ask for changes');

  // One filled button on the screen; Reject is not a button beside the others.
  await expect(page.locator('.eq-detail .dk-button--primary:visible')).toHaveText(['Approve revision 1']);
  await expect(record.locator('.dk-record__actions > .dk-button')).toHaveText(['Request changes']);
  await expect(record.getByRole('button', { name: /^Reject/ })).toHaveCount(0);
  const controls = await record.locator('button:visible').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim() || node.getAttribute('aria-label')));
  expect(new Set(controls).size).toBe(controls.length);

  // The message comes before the closed rows, which say what is inside.
  await expect(record.locator('.dk-record__main > *')).toHaveClass([/eq-message/, /dk-disclosures/]);
  await expect(record.locator('.dk-disclosure > summary .dk-disclosure__title')).toHaveText(['Details', 'History']);
  await expect(record.locator('.dk-disclosure > summary .dk-disclosure__meta')).toHaveText(['synthetic', /^Last: Queued, /]);
  expect(await record.locator('.dk-disclosure').evaluateAll((rows) => rows.some((row) => row.open))).toBe(false);

  // A long message lengthens the pane: the pane is the one scroller, and nothing runs off sideways.
  const scroll = await page.evaluate(() => {
    const pane = document.querySelector('.eq-detail .dk-split__scroll');
    const inner = [...pane.querySelectorAll('*')].filter((node) => /(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1);
    return { frame: pane.querySelector('.eq-frame').clientHeight > 900, scrolls: pane.scrollHeight > pane.clientHeight, sideways: pane.scrollWidth - pane.clientWidth, inner: inner.length, page: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
  expect(scroll).toEqual({ frame: true, scrolls: true, sideways: 0, inner: 0, page: 0 });

  // An opened row stays open when the record repaints.
  await record.locator('[data-section=history] > summary').click();
  await record.locator('[data-action=request-changes]').click();
  await expect(record.locator('[data-form=changes] textarea')).toBeFocused();
  await expect(record.locator('[data-section=history]')).toHaveAttribute('open', '');
  // An empty request is not sent.
  await record.locator('[data-action=send-changes]').click();
  await expect(record.locator('[data-form=changes] textarea')).toHaveAttribute('aria-invalid', 'true');
  await record.locator('[data-action=cancel]').click();
  await expect(record.locator('[data-action=approve]')).toBeVisible();
});

test('Reject is in the More menu and confirms with the danger button, on a phone too', async ({ page }) => {
  const record = await open(page, other.id, { width: 390, height: 844 });
  // One pane at a time: the way back is named after the list.
  await expect(page.locator('.eq-detail .dk-split__back')).toHaveText('Emails');
  await expect(page.locator('.eq-list')).toBeHidden();

  await record.locator('[data-dk-record-more]').click();
  const menu = record.locator('.dk-record__more .dk-menu');
  await expect(menu.locator('.dk-menu__item')).toHaveText(['Reject…']);
  const box = await menu.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await menu.locator('.dk-menu__item').click();

  const confirm = record.locator('[data-form=reject]');
  await expect(confirm.locator('.dk-next__text')).toHaveText('Reject this email? It will not be sent.');
  await expect(confirm.locator('button')).toHaveText(['Reject email', 'Keep']);
  await expect(confirm.locator('[data-action=reject-confirm]')).toHaveClass(/dk-button--danger/);
  await expect(confirm.locator('[data-action=keep]')).toBeFocused();
  await expect(page.locator('.eq-detail .dk-button--primary:visible')).toHaveCount(0);

  await confirm.locator('[data-action=keep]').click();
  await expect(record.locator('[data-action=approve]')).toBeVisible();
  expect((await send('GET', `/api/email-queue/items/${other.id}`)).item.status).toBe('pending-approval');

  await record.locator('[data-dk-record-more]').click();
  await menu.locator('.dk-menu__item').click();
  await confirm.locator('[data-action=reject-confirm]').click();
  await expect.poll(async () => (await send('GET', `/api/email-queue/items/${other.id}`)).item.status).toBe('rejected');

  // The rejected email offers nothing more; the way back returns to the list.
  await page.goto(`${server.baseURL}/email-queue?item=${other.id}`);
  const rejected = page.locator('.eq-detail .dk-record');
  await expect(rejected.locator('.dk-record__state .dk-badge')).toHaveText(['Rejected']);
  await expect(rejected.locator('.dk-next')).toHaveClass(/dk-next--idle/);
  await expect(rejected.locator('.dk-record__actions')).toHaveCount(0);
  await page.locator('.eq-detail .dk-split__back').click();
  await expect(page.locator('.eq-list')).toBeVisible();
  await expect(page).toHaveURL(/\/email-queue$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});
