// A cold deep link.
//
// Opening an address directly (a bookmark, a link from chat) paints the shell
// before the application module has run. That first paint used to show the
// Queue selected in the sidebar whatever the address was. These tests hold the
// application module back and pin what is on screen meanwhile.
//
// The application is a few hundred unbundled modules and stylesheets. The
// last tests pin that the browser keeps them between loads: each is addressed
// by the hash of its bytes, so a second cold load asks the server for none of
// them. Synthetic data only.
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

// Loads the address in a fresh tab of the same browser profile and records,
// through the DevTools protocol, which frontend files were asked of the server
// and which came out of the browser cache. No request is intercepted here:
// interception switches the browser cache off.
async function loadRecordingFrontendFiles(context, address) {
  const page = await context.newPage();
  await setupPageWithAuth(page);
  const session = await context.newCDPSession(page);
  await session.send('Network.enable');
  const requests = new Map();
  session.on('Network.requestWillBeSent', (event) => {
    const url = new URL(event.request.url);
    if (url.pathname.startsWith('/src/')) requests.set(event.requestId, { path: url.pathname, query: url.search, cached: false });
  });
  session.on('Network.requestServedFromCache', (event) => {
    if (requests.has(event.requestId)) requests.get(event.requestId).cached = true;
  });
  session.on('Network.responseReceived', (event) => {
    if (requests.has(event.requestId) && event.response.fromDiskCache) requests.get(event.requestId).cached = true;
  });
  await page.goto(`${server.baseURL}${address}`);
  await expect(page.locator('body')).toHaveAttribute('data-workspace-view', 'bookkeeping');
  await page.waitForLoadState('networkidle');
  await page.close();
  return [...requests.values()];
}

const isCode = (request) => /\.(js|css)$/.test(request.path);

test('a cold load addresses every module and stylesheet by its hash, each once', async ({ context }) => {
  const requests = (await loadRecordingFrontendFiles(context, '/bookkeeping')).filter(isCode);
  expect(requests.length).toBeGreaterThan(200);
  expect(requests.filter((request) => !/^\?v=[0-9a-f]{16}$/.test(request.query)).map((request) => request.path)).toEqual([]);
  // One address per file: a module reached under two addresses would run twice.
  expect(new Set(requests.map((request) => request.path)).size).toBe(requests.length);
});

test('a second cold load takes every module and stylesheet from the browser cache', async ({ context }) => {
  const first = (await loadRecordingFrontendFiles(context, '/bookkeeping')).filter(isCode);
  expect(first.filter((request) => request.cached)).toEqual([]);
  const second = (await loadRecordingFrontendFiles(context, '/bookkeeping')).filter(isCode);
  expect(second.length).toBe(first.length);
  expect(second.filter((request) => !request.cached).map((request) => request.path)).toEqual([]);
});
