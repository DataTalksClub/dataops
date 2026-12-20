const { test, expect } = require('@playwright/test');
const { createDocsCacheRoot } = require('./helpers/docs-content-root');
const { setupPageWithAuth } = require('./helpers/auth');
const { seedOperationsData } = require('./helpers/seed-operations-data');
const {
  assertOwnedServerResponse,
  startOwnedTestServer,
  stopOwnedTestServer,
} = require('./helpers/isolated-capability-server');

// The phone layout, checked on the phone it was reported on (a Pixel 7a:
// 412x915 CSS px at 2.625x) and on the narrowest phone the app supports.
// The rules under test are shared ones: the shell's touch floor and hit
// areas, the 16px text of fields, the dialog sheets, the calendar agenda.
const PHONES = [
  { name: 'Pixel 7a 412x915', viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625 },
  { name: '360x800', viewport: { width: 360, height: 800 }, deviceScaleFactor: 2 },
];
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 15; Pixel 7a) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const TOUCH = 44;
const LONG_TITLE =
  'Synthetic phone layout card with a title long enough to wrap onto three lines in the head of a full screen dialog';

// Every screen a phone fix in this spec's commit touched, with the element
// that says the screen has rendered.
const SCREENS = [
  { path: '/tasks', ready: '.ops-queue-list, .ops-empty' },
  { path: '/cards', ready: '.ops-workflows-grid' },
  { path: '/templates', ready: '.runtime-template-inspector .dk-split' },
  { path: '/recurring', ready: '.ops-recurring-surface' },
  { path: '/newsletter', ready: '.newsletter-surface' },
  { path: '/calendar', ready: '.calendar-grid', calendar: true },
  { path: '/plans', ready: '.mkt-surface' },
  { path: '/sponsors/pipeline', ready: '.sponsor-crm-surface' },
  { path: '/sponsors/money', ready: '.sponsor-crm-surface' },
  { path: '/sponsors/followups', ready: '.sponsor-crm-surface' },
];

let server;
let card;
let task;

test.beforeAll(async () => {
  server = await startOwnedTestServer({
    environment: { DTC_CACHE_ROOT: createDocsCacheRoot('phone-layout') },
  });
  await seedOperationsData(server.baseURL);
  const post = async (path, data) => {
    const response = await fetch(`${server.baseURL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    expect(response.ok, `${path} answered ${response.status}`).toBe(true);
    return response.json();
  };
  const templates = await (await fetch(`${server.baseURL}/api/templates`)).json();
  const day = (offset) => {
    const date = new Date();
    date.setDate(date.getDate() + offset);
    return date.toISOString().slice(0, 10);
  };
  card = (await post('/api/cards', {
    title: LONG_TITLE,
    stage: 'preparation',
    anchorDate: day(12),
    templateId: templates.templates[0].id,
  })).card;
  const titles = [
    'Phone task one',
    'Synthetic phone task whose name is long enough to need a second line on a narrow phone screen',
    'Synthetic phone task three',
  ];
  for (const [index, description] of titles.entries()) {
    const created = await post('/api/tasks', { description, date: day(index + 2), cardId: card.id });
    if (index === 0) task = created.task || created;
  }
});

test.afterAll(async () => stopOwnedTestServer(server));

async function open(page, path, ready, { calendar = false } = {}) {
  if (calendar) {
    // The grid renders once its items arrive; a fixed payload keeps the
    // layout check off the spinner (as calendar-seams.spec.js does).
    await page.route('**/api/calendar-items**', (route) =>
      route.fulfill({
        json: new URL(route.request().url()).pathname.endsWith('/overlays')
          ? { items: [] }
          : { items: [], holidays: [], alerts: [], timeZone: 'Europe/Berlin' },
      }),
    );
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await setupPageWithAuth(page);
  const response = await page.goto(`${server.baseURL}${path}`);
  assertOwnedServerResponse(server, response, `phone layout ${path}`);
  await expect(page.locator(ready).first()).toBeVisible({ timeout: 20_000 });
}

// The page scrolls inside main, so sideways scroll can hide there while the
// document itself stays as wide as the screen. Both are measured.
function sidewaysScroll(page) {
  return page.evaluate(() => {
    const main = document.querySelector('#main-content');
    return {
      document: document.documentElement.scrollWidth - window.innerWidth,
      main: main.scrollWidth - main.clientWidth,
    };
  });
}

function box(locator) {
  return locator.evaluate((node) => {
    const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
    return { left, right, top, bottom, width, height };
  });
}

for (const phone of PHONES) {
  test.describe(phone.name, () => {
    test.use({
      viewport: phone.viewport,
      deviceScaleFactor: phone.deviceScaleFactor,
      isMobile: true,
      hasTouch: true,
      userAgent: USER_AGENT,
    });

    for (const screen of SCREENS) {
      test(`${screen.path} does not scroll sideways`, async ({ page }) => {
        await open(page, screen.path, screen.ready, screen);
        await page.waitForTimeout(400);
        const scroll = await sidewaysScroll(page);
        expect(scroll.document, 'document wider than the screen').toBeLessThanOrEqual(1);
        expect(scroll.main, 'main scrolls sideways').toBeLessThanOrEqual(1);
      });
    }

    test('the drawer opens over the page, keeps focus inside, and closing it restores focus and scroll', async ({ page }) => {
      await open(page, '/tasks', '.ops-queue-list');
      const main = page.locator('#main-content');
      await main.evaluate((node) => { node.scrollTop = 240; });
      const scrolled = await main.evaluate((node) => node.scrollTop);
      const menu = page.locator('#mobile-menu-button');
      const shell = page.locator('.dk-shell');
      const drawer = page.locator('#sidebar');

      await expect(drawer).toHaveCSS('transition-property', 'none');
      await menu.tap();
      await expect(shell).toHaveAttribute('data-drawer', 'open');
      await expect(menu).toHaveAttribute('aria-expanded', 'true');
      const sheet = await box(drawer);
      expect(sheet.left).toBeGreaterThanOrEqual(0);
      expect(sheet.right).toBeLessThanOrEqual(phone.viewport.width);
      expect(sheet.bottom).toBeLessThanOrEqual(phone.viewport.height + 1);
      await expect(drawer).toHaveCSS('transition-property', 'none');
      // Focus starts in the drawer and Tab never leaves it.
      for (let step = 0; step < 40; step += 1) {
        expect(await page.evaluate(() => document.querySelector('#sidebar').contains(document.activeElement))).toBe(true);
        await page.keyboard.press('Tab');
      }
      // Every destination is a 44px row; the last one is reachable by scrolling the drawer.
      const items = drawer.locator('.dk-nav-item:visible');
      for (const item of await items.all()) expect((await box(item)).height).toBeGreaterThanOrEqual(TOUCH);
      await items.last().scrollIntoViewIfNeeded();
      expect((await box(items.last())).bottom).toBeLessThanOrEqual(phone.viewport.height + 1);

      await page.keyboard.press('Escape');
      await expect(shell).not.toHaveAttribute('data-drawer', 'open');
      await expect(menu).toBeFocused();
      expect(await main.evaluate((node) => node.scrollTop)).toBe(scrolled);

      // The scrim closes it too.
      await menu.tap();
      await expect(shell).toHaveAttribute('data-drawer', 'open');
      await page.touchscreen.tap(phone.viewport.width - 12, phone.viewport.height / 2);
      await expect(shell).not.toHaveAttribute('data-drawer', 'open');
      expect(await main.evaluate((node) => node.scrollTop)).toBe(scrolled);
    });

    test('the top bar and the Queue toolbar are 44px targets, and the account is named on a cold deep link', async ({ page }) => {
      await open(page, '/tasks', '.ops-queue-list');
      for (const selector of ['#mobile-menu-button', '.dk-topbar .dk-account-trigger']) {
        const target = await box(page.locator(selector));
        expect(target.width, selector).toBeGreaterThanOrEqual(TOUCH);
        expect(target.height, selector).toBeGreaterThanOrEqual(TOUCH);
      }
      const filters = page.locator('.ops-queue-filters');
      for (const control of await filters.locator('select:visible, button:visible').all()) {
        expect((await box(control)).height).toBeGreaterThanOrEqual(TOUCH);
      }
      // Whose work and the create actions share the first row; nothing is cut at the edge.
      const assignee = await box(filters.locator('.ops-queue-assignee-filter select'));
      const create = await box(filters.getByRole('button', { name: /New task/ }));
      expect(Math.abs(assignee.top - create.top)).toBeLessThanOrEqual(1);
      for (const control of await filters.locator('select:visible, button:visible').all()) {
        expect((await box(control)).right).toBeLessThanOrEqual(phone.viewport.width - 15);
      }

      // A route that never loads the work model still names the signed-in account.
      await open(page, '/calendar', '.calendar-grid', { calendar: true });
      await expect(page.locator('.dk-topbar [data-account-menu-avatar]')).toHaveText('G');
      await page.locator('.dk-topbar .dk-account-trigger').tap();
      const menu = page.locator('#settings-menu');
      await expect(menu).toBeVisible();
      await expect(menu).toContainText('Grace');
      await expect(menu).not.toContainText('Loading signed-in identity');
      const panel = await box(menu);
      expect(panel.left).toBeGreaterThanOrEqual(0);
      expect(panel.right).toBeLessThanOrEqual(phone.viewport.width);
      expect(panel.bottom).toBeLessThanOrEqual(phone.viewport.height);
    });

    test('a Queue row is as tall as its text, and its controls keep their shape inside 44px hit areas', async ({ page }) => {
      await open(page, '/tasks?assignee=all', '.ops-queue-list');
      const row = page.locator('.ops-queue-row', { hasText: 'Phone task one' });
      await expect(row).toBeVisible();
      // A card line and a one-line title: no empty band under the title.
      expect((await box(row)).height).toBeLessThanOrEqual(68);
      expect((await box(row)).height).toBeGreaterThanOrEqual(TOUCH);
      expect((await box(row.locator('.ops-queue-main'))).height).toBeLessThanOrEqual(32);
      // The tick is a 44px column.
      expect((await box(row.locator('.ops-queue-check'))).width).toBeGreaterThanOrEqual(TOUCH);
      // The info button stays 24px to the eye and carries a 44px area that
      // ends above the title under it.
      const info = row.locator('.ops-queue-origin-info');
      expect((await box(info)).height).toBeLessThanOrEqual(24);
      const area = await info.evaluate((node) => {
        const style = getComputedStyle(node, '::after');
        const matrix = new DOMMatrixReadOnly(style.transform);
        const rect = node.getBoundingClientRect();
        const top = rect.top + parseFloat(style.top) + matrix.m42;
        return { width: parseFloat(style.width), height: parseFloat(style.height), bottom: top + parseFloat(style.height) };
      });
      expect(area.width).toBeGreaterThanOrEqual(TOUCH);
      expect(area.height).toBeGreaterThanOrEqual(TOUCH);
      expect(area.bottom).toBeLessThanOrEqual((await box(row.locator('.ops-queue-main'))).top + 1);
      // A long name shows three lines and an ellipsis, never a clipped line.
      const long = page.locator('.ops-queue-row', { hasText: 'Synthetic phone task whose name is long enough' });
      const title = long.locator('.ops-queue-main strong');
      expect(await title.evaluate((node) => getComputedStyle(node).webkitLineClamp)).toBe('3');
    });

    test('a link in a row is never grown into a box, and a small link has a 44px hit area', async ({ page }) => {
      await open(page, '/newsletter', '.newsletter-surface');
      const chip = page.locator('.newsletter-card-chip').first();
      await expect(chip).toBeVisible();
      // The Card chip is one text line with its own padding, not a 44px box.
      expect((await box(chip)).height).toBeLessThanOrEqual(36);
      // No rule gives a link a minimum height or block padding, and every
      // link that is small in both directions carries a hit area.
      const links = await page.evaluate(() => [...document.querySelectorAll('#main-content a')]
        .filter((link) => link.getClientRects().length)
        .map((link) => {
          const style = getComputedStyle(link);
          const area = getComputedStyle(link, '::after');
          const rect = link.getBoundingClientRect();
          const grown = area.content !== 'none' && area.position === 'absolute';
          return {
            text: link.textContent.trim().slice(0, 30),
            boxed: parseFloat(style.minHeight) >= 44 || parseFloat(style.paddingTop) >= 16,
            target: Math.max(rect.width, rect.height, grown ? parseFloat(area.width) : 0),
          };
        }));
      expect(links.length).toBeGreaterThan(0);
      expect(links.filter((link) => link.boxed)).toEqual([]);
      expect(links.filter((link) => link.target < 44)).toEqual([]);
      // The short "Edit" beside an issue's name keeps its text size inside the area.
      const edit = page.locator('.newsletter-issue-edit').first();
      expect((await box(edit)).height).toBeLessThanOrEqual(28);
      const area = await edit.evaluate((node) => {
        const style = getComputedStyle(node, '::after');
        return { position: style.position, height: parseFloat(style.height), width: parseFloat(style.width) };
      });
      expect(area).toEqual({ position: 'absolute', height: 44, width: 44 });

      // A classless link gets the area from main without growing its line.
      await page.evaluate(() => {
        const link = document.createElement('a');
        link.href = '/tasks';
        link.textContent = 'Deal';
        link.dataset.probe = 'plain-link';
        document.querySelector('#main-content .newsletter-surface').prepend(link);
      });
      const plain = page.locator('[data-probe="plain-link"]');
      expect((await box(plain)).height).toBeLessThanOrEqual(24);
      const plainArea = await plain.evaluate((node) => {
        const style = getComputedStyle(node, '::after');
        return { position: style.position, height: parseFloat(style.height), width: parseFloat(style.width) };
      });
      expect(plainArea.position).toBe('absolute');
      expect(plainArea.height).toBe(44);
      expect(plainArea.width).toBeGreaterThanOrEqual(TOUCH);
    });

    test('the Card dialog is a full screen sheet: the head holds a long title, rows are even, nothing scrolls sideways', async ({ page }) => {
      await open(page, `/cards?cardId=${card.id}`, '#card-panel .card-checklist-item');
      const panel = page.locator('#card-panel .workflow-modal-panel');
      const sheet = await box(panel);
      expect(Math.round(sheet.width)).toBe(phone.viewport.width);
      expect(Math.round(sheet.height)).toBe(phone.viewport.height);
      // The title wraps inside the head, and the body starts under it.
      const head = await box(panel.locator('.task-panel-header'));
      const title = await box(panel.locator('#card-panel-title'));
      const body = panel.locator('#card-panel-body');
      expect(title.bottom).toBeLessThanOrEqual(head.bottom);
      expect((await box(body)).top).toBeGreaterThanOrEqual(head.bottom - 1);
      expect(await body.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      expect((await box(panel.locator('#card-panel-close'))).width).toBeGreaterThanOrEqual(TOUCH);

      // Checklist rows: 44px for one line, the same padding around two lines,
      // the date on the row's right edge, the box inside a 44px hit area.
      // The three Tasks created here, plus whatever the Template brings.
      const rows = panel.locator('.card-checklist-item');
      expect(await rows.count()).toBeGreaterThanOrEqual(3);
      const short = rows.filter({ hasText: 'Phone task one' });
      const long = rows.filter({ hasText: 'Synthetic phone task whose name is long enough' });
      const shortBox = await box(short);
      expect(shortBox.height).toBeGreaterThanOrEqual(TOUCH);
      expect(shortBox.height).toBeLessThanOrEqual(48);
      const padding = async (row) => {
        const outer = await box(row);
        const label = await box(row.locator('.card-checklist-label'));
        return { above: Math.round(label.top - outer.top), below: Math.round(outer.bottom - label.bottom) };
      };
      expect(await padding(long)).toEqual(await padding(short));
      const date = await box(short.locator('.card-checklist-date'));
      expect(shortBox.right - date.right).toBeLessThanOrEqual(12);
      const tick = short.locator('input[type="checkbox"]');
      expect((await box(tick)).height).toBeLessThanOrEqual(20);
      const area = await tick.evaluate((node) => {
        const style = getComputedStyle(node, '::after');
        return { height: parseFloat(style.height), width: parseFloat(style.width) };
      });
      expect(area.height).toBeGreaterThanOrEqual(TOUCH);
      expect(area.width).toBeGreaterThanOrEqual(TOUCH);
      // A touch inside the area but outside the 18px box still lands on the tick.
      const hit = await tick.evaluate((node) => {
        node.scrollIntoView({ block: 'center' });
        const rect = node.getBoundingClientRect();
        const target = document.elementFromPoint(rect.left + rect.width / 2, rect.bottom + 10);
        return target === node;
      });
      expect(hit).toBe(true);
    });

    test('the Task dialog is a full screen sheet and its Documents form is a styled form', async ({ page }) => {
      await open(page, `/tasks?taskId=${task.id}`, '#task-panel .task-panel-body');
      const panel = page.locator('#task-panel .task-modal-panel');
      const sheet = await box(panel);
      expect(Math.round(sheet.width)).toBe(phone.viewport.width);
      expect(Math.round(sheet.height)).toBe(phone.viewport.height);
      expect((await box(panel.locator('#task-panel-close'))).height).toBeGreaterThanOrEqual(TOUCH);
      await panel.locator('[data-task-section="documents"] > summary').tap();
      const form = panel.getByRole('region', { name: 'Task documents', exact: true });
      const create = form.getByRole('button', { name: 'Create document', exact: true });
      const refresh = form.getByRole('button', { name: 'Refresh documents', exact: true });
      await expect(create).toHaveClass(/dk-button/);
      await expect(refresh).toHaveClass(/dk-button/);
      // The two actions share a row; the fields above them are as wide as the form.
      expect(Math.abs((await box(create)).top - (await box(refresh)).top)).toBeLessThanOrEqual(1);
      const title = form.getByRole('textbox', { name: 'New document title' });
      await expect(title).toHaveClass(/dk-input/);
      const body = panel.locator('#task-panel-body');
      expect(await body.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    });

    test('fields are typed at 16px, so focusing one never zooms the page', async ({ page }) => {
      const small = () => page.evaluate(() => [...document.querySelectorAll(
        'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="file"]):not([type="range"]), select, textarea',
      )].filter((field) => field.getClientRects().length && parseFloat(getComputedStyle(field).fontSize) < 16)
        .map((field) => `${field.tagName.toLowerCase()}.${field.className} ${getComputedStyle(field).fontSize}`));

      await open(page, '/tasks', '.ops-queue-list');
      expect(await small()).toEqual([]);
      await page.locator('#mobile-menu-button').tap();
      await expect(page.locator('#search-input')).toBeVisible();
      expect(await small()).toEqual([]);
      await page.keyboard.press('Escape');

      await page.getByRole('button', { name: /New task/ }).tap();
      const form = page.locator('.quick-form-overlay');
      await expect(form).toBeVisible();
      expect(await small()).toEqual([]);
      const panel = await box(form.locator('.quick-form-panel'));
      expect(panel.right).toBeLessThanOrEqual(phone.viewport.width);
      expect(panel.bottom).toBeLessThanOrEqual(phone.viewport.height + 1);

      await open(page, `/cards?cardId=${card.id}`, '#card-panel .card-checklist-item');
      for (const details of await page.locator('#card-panel details').all()) {
        await details.evaluate((node) => { node.open = true; });
      }
      expect(await small()).toEqual([]);
    });

    test('the calendar is an agenda: a week is a list of its days and never scrolls sideways', async ({ page }) => {
      await open(page, '/calendar', '.calendar-grid', { calendar: true });
      const weeks = page.locator('.calendar-weeks > .calendar-week');
      await expect(weeks.first()).toBeVisible();
      for (const week of await weeks.all()) {
        expect(await week.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      }
      const first = weeks.first();
      const days = first.locator('section.calendar-day');
      await expect(days).toHaveCount(5);
      // Days stack: same left edge, each under the one before, as wide as the week.
      const boxes = [];
      for (const day of await days.all()) boxes.push(await box(day));
      const weekBox = await box(first);
      for (const [index, day] of boxes.entries()) {
        expect(Math.abs(day.left - boxes[0].left)).toBeLessThanOrEqual(1);
        expect(day.width).toBeGreaterThanOrEqual(weekBox.width - 4);
        expect(day.height).toBeGreaterThanOrEqual(TOUCH);
        if (index > 0) expect(day.top).toBeGreaterThanOrEqual(boxes[index - 1].bottom - 1);
      }
      // The band above the days names the week.
      const band = first.locator('.calendar-week-number .iso-week');
      expect(await band.evaluate((node) => getComputedStyle(node, '::before').content)).toBe('"Week "');
      // The date is the day's own 44px target and opens its schedule.
      const date = days.first().locator('.calendar-day-date-btn');
      expect((await box(date)).height).toBeGreaterThanOrEqual(TOUCH);
      await date.tap();
      const dialog = page.locator('[data-day-dialog]');
      await expect(dialog).toBeVisible();
      const sheet = await box(dialog);
      expect(sheet.left).toBeGreaterThanOrEqual(0);
      expect(sheet.right).toBeLessThanOrEqual(phone.viewport.width);
      expect(sheet.bottom).toBeLessThanOrEqual(phone.viewport.height + 1);
      await dialog.locator('[data-day-close]').tap();

      // Layers and view: every control stays on the screen.
      await page.getByRole('button', { name: 'Calendar layers and view' }).tap();
      for (const select of await page.locator('.calendar-filter-section select').all()) {
        const control = await box(select);
        expect(control.right).toBeLessThanOrEqual(phone.viewport.width - 15);
        expect(control.height).toBeGreaterThanOrEqual(TOUCH);
      }
      const scroll = await sidewaysScroll(page);
      expect(scroll.main).toBeLessThanOrEqual(1);
    });

    test('a tapped row keeps no hover fill, and the period navigator is set in regular weight', async ({ page }) => {
      await open(page, '/tasks?assignee=all', '.ops-queue-list');
      // A touch screen leaves :hover on the last tapped element; hover styles
      // only apply where the pointer can hover.
      expect(await page.evaluate(() => matchMedia('(hover: hover)').matches)).toBe(false);
      const rows = page.locator('.ops-queue-row');
      const resting = await rows.nth(1).evaluate((node) => getComputedStyle(node).backgroundColor);
      await rows.first().locator('.ops-queue-due').tap();
      await page.keyboard.press('Escape');
      await expect(page.locator('#task-panel')).toBeHidden();
      expect(await rows.first().evaluate((node) => getComputedStyle(node).backgroundColor)).toBe(resting);

      await open(page, '/calendar', '.calendar-grid', { calendar: true });
      for (const selector of ['.period-nav__today', '.period-nav__title']) {
        expect(await page.locator(selector).first().evaluate((node) => getComputedStyle(node).fontWeight), selector).toBe('400');
      }
    });

    test('CRM views keep their tab bar above the page', async ({ page }) => {
      for (const view of ['money', 'followups']) {
        await open(page, `/sponsors/${view}`, '.sponsor-crm-surface');
        const tabs = page.locator('.sponsor-crm-surface > .crm-views');
        await expect(tabs).toBeVisible();
        const content = page.locator('.sponsor-crm-surface > :not(.crm-header):not(.surface-status):not(.crm-views):visible').first();
        await expect(content).toBeVisible();
        expect((await box(tabs)).bottom).toBeLessThanOrEqual((await box(content)).top + 1);
      }
    });
  });
}
