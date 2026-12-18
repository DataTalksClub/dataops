// Podcast: /podcast opens on the Pipeline lane (what's in flight);
// /podcast?view=seasons is the seasons overview. A row or cell opens the
// episode's own page at /podcast/<id> (a dakit record: the way back, its
// state, the next step, then publication and details), the link survives a
// reload, and Create Card makes the episode's Card from the podcast Template
// and links it. A phone shows the same page in one column.
const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { releaseFriday } = require('./helpers/release-friday');
const { setupPageWithAuth } = require('./helpers/auth');
const { createDocsCacheRoot } = require('./helpers/docs-content-root');
const { startOwnedTestServer, stopOwnedTestServer } = require('./helpers/isolated-capability-server');

const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 390, height: 844 };
const NARROW = { width: 375, height: 812 };
// Set PODCAST_SCREENSHOTS=<dir> to also capture the page in both themes.
const SHOTS = process.env.PODCAST_SCREENSHOTS || '';
let server;
const episodes = {};

// The tests share one seeded register and build on each other's writes, so
// a retry reruns the group from a fresh server.
test.describe.configure({ mode: 'serial' });

async function api(method, route, body) {
  const response = await fetch(`${server.baseURL}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  expect(response.ok, `${method} ${route} ${response.status}`).toBeTruthy();
  return response.status === 204 ? null : response.json();
}

function isoDate(offsetDays) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

test.beforeAll(async () => {
  server = await startOwnedTestServer({
    environment: {
      DTC_CACHE_ROOT: createDocsCacheRoot('podcast-page'),
      E2E_SEED_PODCAST_TEMPLATE: '1',
    },
  });
  // The Pipeline list sorts upcoming episodes by key date ascending: booked
  // episodes by recordingDate (T+5 and T+19 here), later stages by releaseDate.
  // releaseFriday rounds forward and lands anywhere in [T+o, T+o+6], so the
  // edited episode's release offset (12) keeps it strictly between the two
  // recordings on every run weekday while never colliding with the schedule
  // test's releaseFriday(5) slot (which lands by T+11); release dates are
  // unique across episodes.
  const fixtures = [
    ['next', { season: 25, episode: 4, releaseAssignmentStatus: 'provisional', releaseDate: releaseFriday(35), title: 'Shipping models on a budget', guests: [{ name: 'Ada Example' }], status: 'booked', recordingDate: isoDate(5) }],
    ['edited', {
      season: 25, episode: 3, releaseAssignmentStatus: 'final', title: 'Data contracts in practice', guests: [{ name: 'Bo Placeholder' }], status: 'edited',
      recordingDate: isoDate(-12), releaseDate: releaseFriday(12), notes: 'Synthetic note: trim the intro.',
    }],
    ['later', { season: 25, episode: 5, releaseAssignmentStatus: 'provisional', releaseDate: releaseFriday(42), title: 'Feature stores revisited', guests: [{ name: 'Cy Sample' }, { name: 'Di Mock' }], status: 'booked', recordingDate: isoDate(19) }],
    ['published', {
      season: 25, episode: 2, releaseAssignmentStatus: 'final', title: 'From notebook to service', guests: [{ name: 'Eve Fixture' }], status: 'published',
      recordingDate: isoDate(-60), releaseDate: releaseFriday(-30),
      publication: { spotify: { publicVerifiedAt: new Date(Date.now() - 29 * 86400000).toISOString(), episodeUrl: 'https://open.spotify.com/episode/synthetic1' } },
      links: {
        youtube: 'https://www.youtube.com/watch?v=synthetic1',
        spotify: 'https://open.spotify.com/episode/synthetic1',
        apple: 'https://podcasts.apple.com/podcast/synthetic1',
        website: 'https://datatalks.example/podcast/s25e2',
      },
    }],
    ['older', { season: 24, episode: 9, releaseAssignmentStatus: 'final', title: 'Hiring your first data engineer', guests: [{ name: 'Fay Dummy' }], status: 'published', releaseDate: releaseFriday(-200), publication: { spotify: { publicVerifiedAt: new Date(Date.now() - 199 * 86400000).toISOString(), episodeUrl: 'https://open.spotify.com/episode/synthetic0' } } }],
  ];
  for (const [key, body] of fixtures) episodes[key] = await api('POST', '/api/podcast-episodes', body);
});

test.afterAll(async () => stopOwnedTestServer(server));

async function shoot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await page.screenshot({ path: path.join(SHOTS, `podcast-${name}-${theme}.png`) });
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
}

test('podcast list opens an episode page, deep-links it, and creates its card', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await setupPageWithAuth(page);
  await page.goto(`${server.baseURL}/podcast`);
  await expect(page.getByRole('heading', { level: 1, name: 'Podcast' })).toBeVisible();
  await expect(page.locator('#podcast-nav-button')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.dk-stat-strip')).toHaveCount(0);
  const rows = page.locator('.podcast-list .dk-split__item');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('S25E4');
  await expect(rows.first()).toContainText('Ada Example: Shipping models on a budget');
  await expect(rows.nth(1)).toContainText('S25E3');

  // The list is the Pipeline lane: published episodes live on the seasons overview.
  const stage = page.getByRole('combobox', { name: 'Filter episodes by stage' });
  await stage.selectOption({ label: 'Edited' });
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('S25E3');
  await stage.selectOption({ label: 'All stages' });
  await expect(rows).toHaveCount(3);
  // The list is page content: no pane header, no inner scroll box.
  await expect(page.locator('.podcast-header').getByRole('button', { name: /New episode/ })).toBeVisible();
  await expect(page.locator('.podcast-list .dk-split__head')).toHaveCount(0);
  expect(await page.locator('.podcast-list-scroll').evaluate((node) => getComputedStyle(node).overflowY)).toBe('visible');
  await page.getByRole('searchbox', { name: 'Search episodes by guest or title' }).fill('cy');
  await expect(rows).toHaveCount(1);
  await page.getByRole('searchbox', { name: 'Search episodes by guest or title' }).fill('');
  await shoot(page, 'list');

  await page.goto(`${server.baseURL}/podcast/${episodes.published.id}?view=seasons`);
  const detail = page.locator('.podcast-episode');
  await expect(detail.locator('h1.dk-record__title')).toHaveText('From notebook to service');
  // The episode owns the canvas: no Podcast heading or view tabs above it,
  // and the way back returns to the list it was opened from.
  await expect(page.locator('.podcast-header')).toHaveCount(0);
  await expect(page.locator('.podcast-views')).toHaveCount(0);
  await expect(detail.locator('.dk-record__back')).toHaveAttribute('href', '/podcast?view=seasons');
  await expect(detail.locator('.dk-record__state .dk-badge')).toHaveText(['Published']);
  await expect(detail.locator('.podcast-link')).toHaveText(['YouTube', 'Spotify', 'Apple Podcasts', 'Website']);
  // Published: links and what is missing, no plan rows, no evidence nags, nothing due.
  await expect(detail.locator('.podcast-links-missing')).toHaveText('Missing: Anchor');
  await expect(detail.getByText('Intended release')).toHaveCount(0);
  await expect(detail.getByText('Spotify schedule')).toHaveCount(0);
  await expect(detail.getByText('Website release needs evidence')).toHaveCount(0);
  await expect(detail.getByRole('button', { name: 'Create Card' })).toHaveCount(0);
  await expect(detail.locator('.dk-next')).toContainText('Published. Nothing is due.');
  await expect(detail.locator('.dk-button--primary')).toHaveCount(0);
  await shoot(page, 'detail-links');
  await detail.locator('.dk-record__back').click();
  await expect(page).toHaveURL(/\/podcast\?view=seasons$/);
  await expect(page.locator('.podcast-season').first()).toBeVisible();

  await page.goto(`${server.baseURL}/podcast`);
  await page.locator(`[data-episode-id="${episodes.next.id}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/podcast/${episodes.next.id}$`));
  await page.reload();
  await expect(detail.locator('h1.dk-record__title')).toHaveText('Shipping models on a budget');
  // The code is said once, in the head; the list is one step back.
  await expect(detail.getByText('S25E4')).toHaveCount(1);
  await expect(page.locator('.podcast-list')).toHaveCount(0);
  await shoot(page, 'detail');

  // The next step carries the one filled button: first the Card, then the Card's work.
  const next = detail.locator('.dk-next');
  await expect(next).toContainText('Create the Card that runs this episode');
  await expect(detail.locator('.dk-button--primary')).toHaveText(['Create Card']);
  await next.getByRole('button', { name: 'Create Card' }).click();
  await expect(next).toContainText('Record the episode');
  await expect(next).toContainText('Card in Preparation, 3 of 3 Tasks open.');
  const openCard = next.getByRole('link', { name: 'Open Card' });
  await expect(detail.locator('.dk-button--primary')).toHaveText(['Open Card']);
  await shoot(page, 'detail-card');
  const linked = await api('GET', `/api/podcast-episodes/${episodes.next.id}`);
  expect(linked.card.id).toBeTruthy();
  // The Card opens over the episode; Back closes it there.
  await openCard.click();
  await expect(page).toHaveURL(new RegExp(`/podcast/${episodes.next.id}\\?card=${linked.card.id}$`));
  await expect(page.locator('#card-panel')).toBeVisible();
  await page.goBack();
  await expect(page.locator('#card-panel')).toBeHidden();
  await expect(openCard).toBeVisible();

  // No Mark button in the row: ticking the Card's recording Task moves the
  // episode, and the More menu only corrects it.
  await expect(detail.getByRole('button', { name: /^Mark / })).toHaveCount(0);
  await expect(next).toContainText('The status follows its Tasks.');
  const listed = await api('GET', `/api/tasks?cardId=${encodeURIComponent(linked.card.id)}`);
  const tasks = Array.isArray(listed) ? listed : listed.items || listed.tasks;
  const recording = tasks.find((task) => task.templateTaskRef === 'actual-stream');
  await api('PUT', `/api/tasks/${recording.id}`, { expectedVersion: recording.version, status: 'done' });
  await page.reload();
  await expect(detail.locator('[data-episode-status]')).toHaveText('Recorded');
  expect((await api('GET', `/api/podcast-episodes/${episodes.next.id}`)).status).toBe('recorded');
});

test('status corrections live in the More menu, and Cancel episode asks first', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  const spare = await api('POST', '/api/podcast-episodes', {
    title: 'Synthetic spare interview', guests: [{ name: 'Ira Spare' }], status: 'booked', recordingDate: isoDate(33),
  });
  await setupPageWithAuth(page);
  await page.goto(`${server.baseURL}/podcast/${spare.id}`);
  const detail = page.locator('.podcast-episode');
  await expect(detail.locator('[data-episode-status]')).toHaveText('Booked');
  await expect(detail.locator('.dk-button--danger')).toHaveCount(0);
  await detail.getByRole('button', { name: 'More actions' }).click();
  await expect(detail.getByRole('menuitem')).toHaveText(['Mark recorded', 'Mark edited', 'Mark scheduled', 'Mark published', 'Cancel episode…']);
  await detail.getByRole('menuitem', { name: 'Mark recorded' }).click();
  await expect(detail.locator('[data-episode-status]')).toHaveText('Recorded');
  await expect(detail.locator('.podcast-message')).toHaveText('Marked recorded.');

  await detail.getByRole('button', { name: 'More actions' }).click();
  await detail.getByRole('menuitem', { name: 'Cancel episode…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Cancel this episode?' });
  await expect(dialog).toContainText('Synthetic spare interview');
  await dialog.getByRole('button', { name: 'Keep episode' }).click();
  await expect(dialog).toBeHidden();
  expect((await api('GET', `/api/podcast-episodes/${spare.id}`)).status).toBe('recorded');
  await detail.getByRole('button', { name: 'More actions' }).click();
  await detail.getByRole('menuitem', { name: 'Cancel episode…' }).click();
  await expect(dialog.locator('.dk-button--danger')).toHaveText('Cancel episode');
  await dialog.getByRole('button', { name: 'Cancel episode' }).click();
  await expect(detail.locator('[data-episode-status]')).toHaveText('Cancelled');
  await expect(detail.locator('.dk-next')).toContainText('Cancelled. Nothing is due.');
  expect((await api('GET', `/api/podcast-episodes/${spare.id}`)).status).toBe('cancelled');
});

test('an edit made elsewhere is a conflict that keeps the typed values', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await setupPageWithAuth(page);
  await page.goto(`${server.baseURL}/podcast/${episodes.later.id}`);
  const detail = page.locator('.podcast-episode');
  await detail.getByRole('button', { name: 'Edit' }).click();
  await detail.getByLabel('Notes').fill('Typed before the conflict');
  const current = await api('GET', `/api/podcast-episodes/${episodes.later.id}`);
  await api('PUT', `/api/podcast-episodes/${episodes.later.id}`, { version: current.version, title: 'Renamed elsewhere' });
  await detail.getByRole('button', { name: 'Save episode' }).click();
  await expect(detail.locator('.podcast-message')).toContainText('changed since you opened it');
  await expect(detail.getByLabel('Notes')).toHaveValue('Typed before the conflict');
  await detail.getByRole('button', { name: 'Reload episode' }).click();
  await expect(detail.locator('h1.dk-record__title')).toHaveText('Renamed elsewhere');
});

test('New episode loads before it opens and lands on the created episode', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await setupPageWithAuth(page);
  await page.goto(`${server.baseURL}/podcast?view=seasons`);
  await expect(page.locator('.podcast-season').first()).toBeVisible();
  await page.keyboard.press('c');
  const dialog = page.getByRole('dialog', { name: 'New episode' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Season')).toHaveValue('25');
  await expect(dialog.getByLabel('Episode', { exact: true })).toHaveValue('6');
  await dialog.getByLabel('Guests').fill('Gil Synthetic');
  await dialog.getByLabel('Episode topic / working title').fill('Synthetic created episode');
  await dialog.getByRole('button', { name: 'Create episode' }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/podcast\/[^/]+$/);
  await expect(page.locator('.podcast-episode h1.dk-record__title')).toHaveText('Synthetic created episode');
  await expect(page.locator('.podcast-episode .podcast-message')).toHaveText('Episode created.');
});

test('a phone shows the list, then the deep-linked episode page with its way back', async ({ page }) => {
  await page.setViewportSize(MOBILE);
  await setupPageWithAuth(page);
  await page.goto(`${server.baseURL}/podcast`);
  const list = page.locator('.podcast-list');
  await expect(list).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await shoot(page, 'mobile-list');
  // At 360px the filter row wraps (search drops to its own line) and nothing is cut off.
  await page.setViewportSize({ width: 360, height: 780 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  const searchBox = await page.locator('.podcast-search').boundingBox();
  expect(searchBox.x + searchBox.width).toBeLessThanOrEqual(360);
  await page.setViewportSize(MOBILE);

  await page.goto(`${server.baseURL}/podcast/${episodes.edited.id}`);
  const detail = page.locator('.podcast-episode');
  await expect(detail.locator('h1.dk-record__title')).toHaveText('Data contracts in practice');
  await expect(list).toHaveCount(0);
  // One column in reading order: head, actions, next step, then the sections.
  const tops = [];
  for (const part of ['.dk-record__title', '.dk-record__actions', '.dk-next', '.podcast-publication']) {
    tops.push((await detail.locator(part).boundingBox()).y);
  }
  expect([...tops].sort((a, b) => a - b)).toEqual(tops);
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
  await page.setViewportSize(MOBILE);
  await shoot(page, 'mobile-detail');
  for (const control of [detail.locator('.dk-record__back'), detail.getByRole('button', { name: 'Edit' }), detail.getByRole('button', { name: 'More actions' }), detail.locator('.dk-next .dk-button')]) {
    await expect.poll(async () => (await control.boundingBox())?.height || 0).toBeGreaterThanOrEqual(44);
  }
  // The More menu opens inside the page.
  await detail.getByRole('button', { name: 'More actions' }).click();
  const menu = await detail.locator('.dk-menu').boundingBox();
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(MOBILE.width);
  await page.keyboard.press('Escape');
  await detail.locator('.dk-record__back').click();
  await expect(page).toHaveURL(/\/podcast$/);
  await expect(list).toBeVisible();
  await expect(detail).toHaveCount(0);
});

test('schedule shows not-recorded without evidence and keeps plan apart from evidence', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  const gated = await api('POST', '/api/podcast-episodes', {
    season: 26, episode: 1, releaseAssignmentStatus: 'final', title: 'Synthetic gated episode', guests: [{ name: 'Gil Gate' }],
    status: 'edited', recordingDate: isoDate(-20), releaseDate: releaseFriday(5),
    // Synthetic fixture: deliberately dated near-term ahead of the lower-numbered S25 seeds.
    releaseOrderOverride: { reason: 'e2e fixture needs a near-term schedule row' },
  });
  await setupPageWithAuth(page);
  await page.goto(`${server.baseURL}/podcast`);
  await page.getByRole('link', { name: 'Schedule' }).click();
  await expect(page).toHaveURL(/\/podcast\/schedule$/);
  const row = page.locator(`.podcast-schedule__row[data-episode-id="${gated.id}"]`);
  // A plan alone claims nothing external.
  await expect(row.locator('[data-track="spotify"]')).toHaveText('Not recorded');
  await expect(row.locator('[data-track="transcript"]')).toHaveText('Not recorded');
  await expect(row.locator('[data-track="website"]')).toHaveText('Not recorded');
  await expect(row.locator('.podcast-schedule__evidence')).toHaveCount(0);
  const verified = page.locator(`.podcast-schedule__row[data-episode-id="${episodes.older.id}"]`);
  await expect(verified.locator('[data-track="spotify"]')).toHaveText('Public on Spotify');
  await expect(verified.locator('[data-track="website"]')).toHaveText('Not recorded');
  await shoot(page, 'schedule');

  await row.locator('.podcast-schedule__episode').click();
  const detail = page.locator('.podcast-episode');

  // Record Spotify scheduling evidence: the intended date stays untouched.
  await detail.getByRole('button', { name: 'Edit' }).click();
  await detail.getByLabel('Timezone').fill('Asia/Tokyo');
  const future = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 11) + '09:30';
  await detail.getByLabel('Spotify scheduled for').fill(future);
  await detail.getByRole('button', { name: 'Save episode' }).click();
  await expect(detail.locator('[data-track="spotify"]')).toHaveText('Scheduled in Spotify');
  expect((await api('GET', `/api/podcast-episodes/${gated.id}`)).releaseDate).toBe(releaseFriday(5));

  // Transcript review needs proof.
  await detail.getByRole('button', { name: 'Edit' }).click();
  await detail.getByLabel('Transcript reviewed').check();
  await detail.getByRole('button', { name: 'Save episode' }).click();
  await expect(detail.locator('[role="alert"]')).toContainText('proof');
  await detail.getByLabel('Transcript review proof link').fill('https://example.com/synthetic-review');
  await detail.getByLabel('Website already live (historical)').fill('https://datatalks.example/podcast/synthetic-gated');
  await detail.getByRole('button', { name: 'Save episode' }).click();
  await expect(detail.locator('[data-track="website"]')).toHaveText('Seen live');
  await expect(detail.locator('[data-track="transcript"]')).toHaveText('Reviewed');

  await detail.getByRole('button', { name: 'Edit' }).click();
  await detail.getByLabel('I played the public Spotify episode and it works').check();
  await detail.getByLabel('Public Spotify episode link').fill('https://open.spotify.com/episode/syntheticgated');
  await detail.getByRole('button', { name: 'Save episode' }).click();
  await expect(detail.locator('[data-track="spotify"]')).toHaveText('Public on Spotify');
  await expect(detail.locator('[data-track="website"]')).toHaveText('Seen live');

  await detail.getByRole('button', { name: 'Edit' }).click();
  await detail.getByLabel('Website release link').fill('https://datatalks.example/podcast/synthetic-gated');
  await detail.getByRole('button', { name: 'Save episode' }).click();
  await expect(detail.locator('[data-track="website"]')).toHaveText('Released');
  const saved = await api('GET', `/api/podcast-episodes/${gated.id}`);
  expect(saved.readiness.website).toBe('released');
  expect(saved.publication.websiteObserved.proofUrl).toContain('synthetic-gated');
});

// The API refuses a second episode with the same number, so duplicates are
// covered by the unit tests; here the overview shows gaps.
test('seasons overview shows each season as status cells and gaps, and Pipeline flags a stuck episode', async ({ page }) => {
  const stuck = await api('POST', '/api/podcast-episodes', {
    title: 'Synthetic stuck interview', guests: [{ name: 'Hal Stuck' }], status: 'recorded', recordingDate: isoDate(-120),
  });
  await page.setViewportSize(DESKTOP);
  await setupPageWithAuth(page);
  await page.goto(`${server.baseURL}/podcast?view=seasons`);
  await expect(page.locator('.podcast-views [data-podcast-view="seasons"]')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.podcast-season')).toHaveCount(3);
  await expect(page.locator('.podcast-season__title')).toHaveText(['Season 26', 'Season 25', 'Season 24']);
  const s25 = page.locator('.podcast-season[data-season="25"]');
  await expect(s25.locator('.podcast-cell')).toHaveText(['E1', 'E2', 'E3', 'E4', 'E5']);
  await expect(s25.locator('.podcast-cell--gap')).toHaveText(['E1']);
  await expect(s25.locator(`[data-episode-id="${episodes.edited.id}"]`)).toHaveAttribute('data-status', 'edited');
  const s24 = page.locator('.podcast-season[data-season="24"]');
  await expect(s24.locator('.podcast-season__head')).toHaveText(/^Season 24\s*1 published$/);
  await expect(s24.locator('.podcast-cell--gap')).toHaveCount(8);
  // The overview takes the whole width: an episode opens as its own page.
  const detail = page.locator('.podcast-episode');
  await expect(detail).toHaveCount(0);
  const split = page.locator('.podcast-split');
  const listBox = await page.locator('.podcast-split > .dk-split__list').boundingBox();
  const splitBox = await split.boundingBox();
  expect(listBox.width).toBeGreaterThan(splitBox.width - 4);
  await expect(page.locator('.dk-stat-strip')).toHaveCount(0);
  await shoot(page, 'seasons');

  // In-flight episodes with no season live in the Pipeline view, flagged when stuck.
  await page.goto(`${server.baseURL}/podcast`);
  const stuckRow = page.locator(`[data-episode-id="${stuck.id}"]`);
  await expect(stuckRow).toContainText('Stuck');
  await expect(stuckRow.locator('.podcast-row__flag'))
    .toHaveAttribute('title', 'Stuck: recorded 4 months ago, still not edited');
  await page.goto(`${server.baseURL}/podcast?view=seasons`);

  // Hover shows the summary; a click opens the episode's page.
  const cell = s25.locator(`[data-episode-id="${episodes.published.id}"]`);
  await cell.hover();
  const peek = page.locator('.podcast-peek-card');
  await expect(peek).toBeVisible();
  await expect(peek).toContainText('Eve Fixture: From notebook to service');
  await expect(peek.locator('.podcast-peek__link')).toHaveText(['YouTube', 'Spotify', 'Apple Podcasts', 'Website']);
  await shoot(page, 'seasons-hover');
  await page.mouse.move(0, 0);
  await cell.click();
  await expect(page).toHaveURL(new RegExp(`/podcast/${episodes.published.id}\\?view=seasons$`));
  await expect(detail.locator('h1.dk-record__title')).toHaveText('From notebook to service');
  await expect(page.locator('.podcast-season')).toHaveCount(0);
  await shoot(page, 'seasons-detail');

  // The way back, and the season in the context line, return to the overview.
  await detail.locator('.dk-record__context').getByRole('link', { name: 'Season 25' }).click();
  await expect(page).toHaveURL(/\/podcast\?view=seasons$/);
  await expect(detail).toHaveCount(0);
  await cell.click();
  await expect(detail.locator('h1.dk-record__title')).toHaveText('From notebook to service');
  await page.goBack();
  await expect(page.locator('.podcast-season').first()).toBeVisible();

  // Keyboard focus opens the same summary.
  await s24.locator(`[data-episode-id="${episodes.older.id}"]`).focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(page.locator('.podcast-peek-card')).toContainText('Fay Dummy: Hiring your first data engineer');

  // The Pipeline is one tab away.
  await page.locator('.podcast-views [data-podcast-view="pipeline"]').click();
  await expect(page).toHaveURL(/\/podcast$/);
  await expect(page.locator('.podcast-status-filter')).toBeVisible();
  await page.reload();
  await expect(page.locator('.podcast-views [data-podcast-view="pipeline"]')).toHaveAttribute('aria-current', 'page');

  await page.setViewportSize(NARROW);
  await page.goto(`${server.baseURL}/podcast?view=seasons`);
  await expect(page.locator('.podcast-season').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await shoot(page, 'seasons-mobile');
  await s25.locator(`[data-episode-id="${episodes.edited.id}"]`).click();
  await expect(page.locator('.podcast-episode h1.dk-record__title')).toHaveText('Data contracts in practice');
  await expect(page.locator('.podcast-season')).toHaveCount(0);
});
