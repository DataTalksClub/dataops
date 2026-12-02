const { test, expect } = require('@playwright/test');
const path = require('node:path');
const { TEST_SERVER_PORT } = require('./test-server-port');
const { berlinBusinessDate } = require('./helpers/business-date');
const { emptyTemplateId } = require('./helpers/card-template');

const SHOT_ROOT = path.resolve(
  __dirname,
  '..',
  '..',
  '.tmp',
  'screenshots',
  'issue-208-browser',
);
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const BASE_URL = `http://127.0.0.1:${TEST_SERVER_PORT}`;

function json(route, status, payload) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  });
}

async function captureDesktopAndMobile(page, name) {
  await page.setViewportSize(DESKTOP);
  await page.waitForTimeout(200);
  await page.screenshot({
    path: path.join(SHOT_ROOT, `${name}-desktop.png`),
    fullPage: true,
  });
  await page.setViewportSize(MOBILE);
  await page.waitForTimeout(200);
  await page.screenshot({
    path: path.join(SHOT_ROOT, `${name}-mobile.png`),
    fullPage: true,
  });
  await page.setViewportSize(DESKTOP);
}

async function keyboardRetry(page, control, cursorResponse) {
  await control.focus();
  await expect(control).toBeFocused();
  await Promise.all([
    cursorResponse,
    page.keyboard.press('Enter'),
  ]);
}

test.describe('issue 208 paginated collections', () => {
  test('Home reports retained Cards across a failed continuation and recovers without duplicates', async ({ page }) => {
    let continuationOnline = false;
    let firstPageRequests = 0;
    let continuationRequests = 0;
    const task = {
      id: 'pagination-retained-task', description: 'Review the retained card',
      cardId: 'pagination-card-a', date: berlinBusinessDate(Date.now()),
      assigneeId: '00000000-0000-0000-0000-000000000001', status: 'todo',
      version: 1, taskHistory: [],
    };
    await page.route('**/api/tasks*', (route) => {
      const params = new URL(route.request().url()).searchParams;
      const empty = params.has('endDate') || params.get('status') === 'waiting' ||
        params.get('cardId') === 'pagination-card-b';
      return json(route, 200, { tasks: empty ? [] : [task] });
    });
    const card = (id, title) => ({
      anchorDate: '2026-08-26',
      id,
      openTaskCount: 0,
      stage: 'preparation',
      status: 'active',
      taskCount: 0,
      title,
      version: 1,
    });
    await page.route('**/api/cards*', async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      if (!cursor) {
        firstPageRequests += 1;
        return json(route, 200, {
          cards: {
            items: [card('pagination-card-a', 'Card page one')],
            nextCursor: 'opaque-cards-cursor',
          },
        });
      }
      continuationRequests += 1;
      if (!continuationOnline) return json(route, 503, { error: 'Cards continuation offline' });
      return json(route, 200, {
        cards: {
          items: [
            { ...card('pagination-card-a', 'Duplicate page one') },
            card('pagination-card-b', 'Card page two'),
          ],
        },
      });
    });

    await page.goto(`${BASE_URL}/tasks`);
    const summary = page.locator('[data-summary-id="tasks-queue"]');
    await expect(summary).toHaveAttribute('data-summary-state', 'partial');
    await expect(summary).toContainText('Some task sources are unavailable.');
    await expect(summary.locator('.surface-summary-detail')).toHaveCount(0);
    await expect(page.locator('.ops-queue-row strong')).toHaveText(task.description);
    await expect(page.locator('.ops-queue-row')).toContainText('Card page one');
    await captureDesktopAndMobile(page, 'cards-continuation-failure');

    const retainedFirstPageRequests = firstPageRequests;
    const failedContinuationRequests = continuationRequests;
    continuationOnline = true;
    await keyboardRetry(
      page,
      summary.getByRole('button', { name: /Retry loading tasks/ }),
      page.waitForResponse((response) =>
        Boolean(new URL(response.url()).searchParams.get('cursor')),
      ),
    );
    await expect(summary).toHaveCount(0);
    await expect(page.locator('.ops-queue-row strong')).toHaveText(task.description);
    expect(firstPageRequests).toBe(retainedFirstPageRequests);
    expect(continuationRequests).toBe(failedContinuationRequests + 1);
    await captureDesktopAndMobile(page, 'cards-continuation-recovered-queue');
    await page.goto(`${BASE_URL}/cards`);
    await expect(page.locator('.ops-workflows-board')).toBeVisible();
    await expect(page.locator('.workflow-card-title')).toHaveText([
      'Card page one',
      'Card page two',
    ]);
    await captureDesktopAndMobile(page, 'cards-duplicate-free-recovery');
  });

  test('task Files follow a cursor and recover a failed continuation', async ({ page, request }) => {
    const cardResponse = await request.post(`${BASE_URL}/api/cards`, {
      data: {
        anchorDate: '2026-08-26',
        stage: 'preparation',
        templateId: await emptyTemplateId(request, BASE_URL),
        title: 'Issue 208 pagination Card',
      },
    });
    expect(cardResponse.status()).toBe(201);
    const card = (await cardResponse.json()).card;
    const taskResponse = await request.post(`${BASE_URL}/api/tasks`, {
      data: {
        date: '2026-08-26',
        description: 'Issue 208 paged evidence',
        cardId: card.id,
        requiresFile: true,
      },
    });
    expect(taskResponse.status()).toBe(201);
    const taskId = (await taskResponse.json()).id;
    let continuationOnline = false;
    await page.route('**/api/files*', async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      if (!cursor) {
        return json(route, 200, {
          files: {
            items: [{ filename: 'evidence-one.txt', id: 'file-a' }],
            nextCursor: 'opaque-files-cursor',
          },
        });
      }
      if (!continuationOnline) return json(route, 503, { error: 'Files continuation offline' });
      return json(route, 200, {
        files: {
          items: [
            { filename: 'duplicate-one.txt', id: 'file-a' },
            { filename: 'evidence-two.txt', id: 'file-b' },
          ],
        },
      });
    });

    await page.goto(
      `${BASE_URL}/cards?cardId=${encodeURIComponent(card.id)}&taskId=${encodeURIComponent(taskId)}`,
    );
    const files = page.locator('#task-panel .task-file-list');
    const failure = files.locator('.task-file-error');
    await expect(failure).toContainText('More files are available');
    await expect(failure).toContainText('Files continuation offline');
    await expect(files.locator('.task-file-item .task-file-download')).toHaveText([
      'evidence-one.txt',
    ]);
    await expect(failure.getByRole('button', { name: 'Retry loading files' })).toBeVisible();
    await captureDesktopAndMobile(page, 'task-files-continuation-failure');

    continuationOnline = true;
    await keyboardRetry(
      page,
      failure.getByRole('button', { name: 'Retry loading files' }),
      page.waitForResponse((response) =>
        Boolean(new URL(response.url()).searchParams.get('cursor')),
      ),
    );
    await expect(files.locator('.task-file-error')).toHaveCount(0);
    await expect(files.locator('.task-file-item .task-file-download')).toHaveText([
      'evidence-one.txt',
      'evidence-two.txt',
    ]);
    await captureDesktopAndMobile(page, 'task-files-duplicate-free-recovery');
  });
});
