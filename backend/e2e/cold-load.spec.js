// A cold deep link.
//
// Opening an address directly (a bookmark, a link from chat) paints the shell
// before the application module has run. That first paint used to show the
// Queue selected in the sidebar whatever the address was. These tests hold the
// application module back and pin what is on screen meanwhile. Synthetic data
// only.
const { test, expect } = require('@playwright/test');
const { setupPageWithAuth } = require('./helpers/auth');
const { createDocsCacheRoot } = require('./helpers/docs-content-root');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');

let server;

test.beforeAll(async () => {
  server = await startOwnedTestServer({
    environment: { DTC_CACHE_ROOT: createDocsCacheRoot('cold-load') },
  });
});

test.afterAll(async () => stopOwnedTestServer(server));

const selected = (page) => page.evaluate(() => [...document.querySelectorAll('#sidebar .workspace-nav-button')]
  .filter((item) => item.classList.contains('is-active') || item.getAttribute('aria-current'))
  .map((item) => item.textContent.trim()));

const visibleAdminOnly = (page) => page.evaluate(() => [...document.querySelectorAll('#sidebar [data-admin-only]')]
  .filter((item) => item.offsetParent !== null).length);

// Opens the address with the application module held back, so the page stays
// on its first paint until release() is called.
async function openHeld(page, address, rememberedRole) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupPageWithAuth(page);
  await page.addInitScript((role) => {
    if (role) localStorage.setItem('dataops-access-role', role);
    else localStorage.removeItem('dataops-access-role');
  }, rememberedRole);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route(/\/src\/app\.js(\?|$)/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`${server.baseURL}${address}`, { waitUntil: 'commit' });
  await page.locator('#sidebar .dk-sidebar__foot').waitFor({ state: 'attached' });
  return release;
}

for (const [address, destination] of [
  ['/bookkeeping', 'Bookkeeping'],
  ['/sponsors/deals/synthetic-deal', 'CRM'],
  ['/newsletter/synthetic-issue', 'Newsletter'],
  ['/cards', 'Cards'],
]) {
  test(`the first paint of ${address} selects ${destination}, not the Queue`, async ({ page }) => {
    const release = await openHeld(page, address, 'admin');
    expect(await selected(page)).toEqual([destination]);
    await expect(page.locator('#sidebar .workspace-nav-button', { hasText: destination }).first()).toBeVisible();
    release();
    await expect(page.locator('body')).toHaveAttribute('data-workspace-view', /.+/);
    expect(await selected(page)).toEqual([destination]);
  });
}

test('the first paint of the landing address selects the Queue', async ({ page }) => {
  const release = await openHeld(page, '/', 'admin');
  expect(await selected(page)).toEqual(['Queue']);
  release();
});

for (const [account, role] of [['nothing remembered', ''], ['a remembered ordinary role', 'operator']]) {
  test(`an account with ${account} sees no admin-only destination on the first paint`, async ({ page }) => {
    const release = await openHeld(page, '/newsletter', role);
    expect(await selected(page)).toEqual(['Newsletter']);
    expect(await visibleAdminOnly(page)).toBe(0);
    release();
  });
}

test('a closed address paints no selected destination for an account that cannot open it', async ({ page }) => {
  const release = await openHeld(page, '/bookkeeping', 'operator');
  expect(await visibleAdminOnly(page)).toBe(0);
  await expect(page.locator('#sidebar .workspace-nav-button.is-active:visible')).toHaveCount(0);
  await expect(page.locator('#sidebar [data-tasks-section="queue"]')).not.toHaveClass(/is-active/);
  release();
});
