const { test, expect } = require("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const { createDocsCacheRoot } = require("./helpers/docs-content-root");
const { emptyTemplateId } = require('./helpers/card-template');
const {
  assertOwnedServerResponse,
  startOwnedTestServer,
  stopOwnedTestServer,
} = require("./helpers/isolated-capability-server");

const ROOT = path.resolve(__dirname, "..", "..");
const SCREENSHOT_DIR = path.join(ROOT, ".tmp", "screenshots", "issue-198");
const FIXTURE_DOC_PATH = "content/overview/reference/schedule.md";
const FIXTURE_DOC_ID = "ref.synthetic.characterization-schedule";
const FIXTURE_DOC_TITLE = "Synthetic Characterization Schedule";
const FIXTURE_DOC_SUMMARY = "Synthetic reference used only by browser characterization tests.";
// `buildOperationsReferenceLinks` indexes this exact path, so the docs surface
// only lists this document when `GET /docs` really returned the spec's corpus.
const FIXTURE_DOC = [
  "---",
  `id: ${FIXTURE_DOC_ID}`,
  `title: ${FIXTURE_DOC_TITLE}`,
  `summary: ${FIXTURE_DOC_SUMMARY}`,
  "doc_type: reference",
  "tags: [synthetic]",
  "systems: [dataops]",
  "---",
  "",
  `# ${FIXTURE_DOC_TITLE}`,
  "",
  "Synthetic public-safe content for the characterization corpus.",
  "",
].join("\n");
let server;
let baseURL;

const VISIBLE_ROUTE_HEADINGS = {
  Newsletter: "Newsletter planner",
  Calendar: "Calendar",
  Sponsors: "CRM",
};

async function expectVisibleRouteHeading(page, routeTitle) {
  const heading = VISIBLE_ROUTE_HEADINGS[routeTitle] || routeTitle;
  await expect(
    page.getByRole("heading", { name: heading, exact: true }).first(),
  ).toBeVisible();
}

function assertSameRoutes(grouped, expected) {
  if (JSON.stringify([...grouped].sort()) !== JSON.stringify([...expected].sort())) {
    throw new Error(`Route groups must cover each route exactly once: ${grouped} vs ${expected}`);
  }
}

function observeErrors(page) {
  const errors = [];
  page.on("pageerror", (error) =>
    errors.push(`pageerror url=${page.url()} message=${error.message}`),
  );
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const location = message.location();
    errors.push(
      `console url=${location.url || page.url()} line=${location.lineNumber ?? "unknown"} `
      + `column=${location.columnNumber ?? "unknown"} message=${message.text()}`,
    );
  });
  page.on("requestfailed", (request) => {
    // Navigating between full pages cancels outstanding requests by design.
    if (request.failure()?.errorText === "net::ERR_ABORTED") return;
    errors.push(`requestfailed method=${request.method()} url=${request.url()} `
      + `resource=${request.resourceType()} failure=${request.failure()?.errorText || "unknown"}`);
  });
  page.on("response", (response) => {
    if (response.status() < 400) return;
    const request = response.request();
    errors.push(
      `response method=${request.method()} url=${response.url()} `
      + `resource=${request.resourceType()} status=${response.status()}`,
    );
  });
  return errors;
}

async function expectNoHorizontalOverflow(page, route = page.url()) {
  const metrics = await page.evaluate(() => {
    const viewportWidth = document.documentElement.clientWidth;
    const offenders = [...document.body.querySelectorAll("*")]
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          tag: element.tagName.toLowerCase(),
          id: element.id,
          className: typeof element.className === "string" ? element.className : "",
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          width: Math.round(rect.width),
        };
      })
      .filter(({ left, right }) => left < 0 || right > viewportWidth)
      .sort((left, right) => right.right - left.right)
      .slice(0, 8);
    return {
      viewportWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      offenders,
    };
  });
  const message = `${route} horizontal overflow: ${JSON.stringify(metrics)}`;
  expect(metrics.documentScrollWidth, message).toBeLessThanOrEqual(metrics.viewportWidth);
  expect(metrics.bodyScrollWidth, message).toBeLessThanOrEqual(metrics.viewportWidth);
}

async function createCardWithTask(request) {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const cardResponse = await request.post(`${baseURL}/api/cards`, {
    data: { title: `Characterization card ${suffix}`, anchorDate: "2026-08-12", stage: "preparation", templateId: await emptyTemplateId(request, baseURL) },
  });
  expect(cardResponse.ok()).toBe(true);
  assertOwnedServerResponse(server, cardResponse, "characterization Card fixture");
  const card = (await cardResponse.json()).card;
  const taskResponse = await request.post(`${baseURL}/api/tasks`, {
    data: { description: `Characterization task ${suffix}`, date: "2026-08-12", cardId: card.id },
  });
  expect(taskResponse.ok()).toBe(true);
  assertOwnedServerResponse(server, taskResponse, "characterization Task fixture");
  return { card, task: await taskResponse.json() };
}

async function ownedContext(browser, viewport) {
  const context = await browser.newContext({ baseURL, viewport });
  const health = await context.request.get('/api/health');
  assertOwnedServerResponse(server, health, 'frontend characterization health');
  return context;
}

test.describe("pre-refactor frontend module characterization", () => {
  test.beforeAll(async () => {
    const cacheRoot = createDocsCacheRoot("issue-190-frontend-characterization", {
      [FIXTURE_DOC_PATH]: FIXTURE_DOC,
    });
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    server = await startOwnedTestServer({
      environment: {
        DTC_CACHE_ROOT: cacheRoot,
        E2E_TEMPLATE_ACTOR_ID: "00000000-0000-0000-0000-000000000001",
      },
    });
    baseURL = server.baseURL;
  });

  test.afterAll(async () => {
    await stopOwnedTestServer(server);
  });

  test("shell, the Tasks queue, and account scope retain their primary DOM and interactions; keeps fixed-width sidebar and accessible drawer flows", async ({ browser }) => {
    const context = await ownedContext(browser, { width: 1440, height: 900 });
    const page = await context.newPage();
    const errors = observeErrors(page);
    await page.goto(`${baseURL}/`);
    await expect(page).toHaveURL(`${baseURL}/`);
    await expect(page.locator(".ops-work-queue")).toBeVisible();
    // Tasks sections are first-class nav destinations beside Operations.
    for (const label of ["Queue", "Cards", "Templates", "Recurring"]) {
      await expect(
        page.locator(`.workspace-nav-button[data-tasks-section]:has-text("${label}")`),
      ).toHaveCount(1);
    }
    await expect(page.locator("[data-tasks-section='artifacts']")).toHaveCount(0);
    await page.getByRole("button", { name: "New task" }).click();
    await expect(page.locator(".quick-form-overlay")).toBeVisible();
    await page.locator(".quick-form-overlay").getByRole("button", { name: "Close" }).click();
    await expect(page.locator(".quick-form-overlay")).toHaveCount(0);
    await page.locator("#settings-button").click();
    await expect(page.locator("#settings-menu")).toBeVisible();
    await expect(page.locator("[data-account-actor-name]")).not.toHaveText("Identity unavailable");
    await page.keyboard.press('Escape');
    await page.locator("#sidebar-collapse-button").click();
    await expect(page.locator("#sidebar-collapse-button")).toBeVisible();
    await page.locator("#sidebar-collapse-button").click();
    await expect(page.locator("#sidebar-resize")).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    expect(errors).toEqual([]);
    await context.close();
  });

  test("Cards, archive, card detail, and nested Task restore their canonical URLs", async ({ browser, request }) => {
    const { card, task } = await createCardWithTask(request);
    const context = await ownedContext(browser, { width: 1440, height: 900 });
    const page = await context.newPage();
    const errors = observeErrors(page);

    await page.goto(`${baseURL}/cards`);
    await expect(page.locator(".ops-workflows-board")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Cards" })).toBeVisible();
    await expect(page.locator(".workflow-board-column")).toHaveCount(3);
    await expect(page.getByRole("heading", { name: "Done" })).toHaveCount(0);

    await page.goto(`${baseURL}/cards/archive`);
    await expect(page).toHaveURL(/\/cards\/archive$/);
    await expect(page.getByRole("button", { name: "Back to board" })).toBeVisible();
    await page.reload();
    await expect(page).toHaveURL(/\/cards\/archive$/);

    await page.goto(`${baseURL}/cards?cardId=${encodeURIComponent(card.id)}`);
    await expect(page.locator("#card-panel")).toBeVisible();
    await expect(page.locator("#card-panel-title")).toHaveText(card.title);
    await page.reload();
    await expect(page.locator("#card-panel-title")).toHaveText(card.title);

    await page.goto(`${baseURL}/cards?cardId=${encodeURIComponent(card.id)}&taskId=${encodeURIComponent(task.id)}`);
    await expect(page.locator("#card-panel")).toBeVisible();
    await expect(page.locator("#task-panel")).toBeVisible();
    await expect(page.locator("#task-panel-title")).toHaveText(task.description);
    await page.locator("#task-panel-close").click();
    await expect(page).toHaveURL(new RegExp(`/cards\\?cardId=${card.id}$`));
    await page.goBack();
    await expect(page.locator("#task-panel-title")).toHaveText(task.description);
    await expectNoHorizontalOverflow(page);
    expect(errors).toEqual([]);
    await context.close();
  });

  // Each group is its own test so it gets an independent 30s budget. The app
  // is served as unbundled ES modules, so every fresh browser context pays a
  // cold module-load cost per page; one test walking every surface plus all
  // interactions could exceed a single budget on a loaded runner.
  async function openRetainedSurfaces(browser) {
    const context = await ownedContext(browser, { width: 1440, height: 900 });
    const page = await context.newPage();
    // Overlays are fail-closed on the owner's calendar (503 without a broker); see
    // the mobile-width sweep below.
    await page.route("**/api/calendar-items/overlays*", (route) =>
      route.fulfill({ json: { items: [], sources: {} } }),
    );
    return { context, page, errors: observeErrors(page) };
  }

  const RETAINED_ROUTES = [
    ["/tasks", "Work Queue", ".ops-work-queue"],
    ["/templates", "Templates", ".runtime-template-inspector"],
    ["/recurring", "Recurring", ".ops-recurring-section"],
    ["/newsletter", "Newsletter", ".newsletter-surface"],
    ["/calendar", "Calendar", ".calendar-surface"],
    ["/bookkeeping", "Bookkeeping", ".bookkeeping-surface"],
    // Bare /sponsors opens its default tab at /sponsors/pipeline.
    ["/sponsors", "Sponsors", ".sponsor-crm-surface", "/sponsors/pipeline"],
    ["/processes", "Process Docs", ".ops-surface-docs"],
    ["/admin", "Admin", ".ops-surface-admin"],
    ["/users", "Users", ".ops-surface-users"],
  ];
  const RETAINED_ROUTE_GROUPS = [
    ["/tasks", "/templates", "/recurring"],
    ["/newsletter", "/calendar", "/bookkeeping"],
    ["/sponsors", "/processes", "/admin", "/users"],
  ];
  // Every retained route must belong to exactly one group.
  assertSameRoutes(RETAINED_ROUTE_GROUPS.flat(), RETAINED_ROUTES.map(([route]) => route));

  for (const group of RETAINED_ROUTE_GROUPS) {
    test(`retained top-level surfaces keep canonical route, title, marker, and primary interaction [routes ${group.join(", ")}]`, async ({ browser }) => {
      const { context, page, errors } = await openRetainedSurfaces(browser);
      for (const [route, title, marker, canonical = route] of RETAINED_ROUTES.filter(([r]) => group.includes(r))) {
        await page.goto(`${baseURL}${route}`);
        await expect(page).toHaveURL(`${baseURL}${canonical}`);
        await expectVisibleRouteHeading(page, title);
        await expect(page.locator(marker)).toBeVisible();
        if (route === "/processes") {
          // The docs surface must list the spec's own corpus. Without this the
          // suite would pass just as happily against an empty or wrongly pointed
          // content root.
          await expect(
            page.locator(".ops-surface-docs .ops-docs-catalog-row", { hasText: FIXTURE_DOC_TITLE }),
          ).toBeVisible();
          await page.screenshot({ path: path.join(SCREENSHOT_DIR, "processes.png"), fullPage: true });
        }
        await expectNoHorizontalOverflow(page, route);
      }
      expect(errors).toEqual([]);
      await context.close();
    });
  }

  test("retained top-level surfaces keep canonical route, title, marker, and primary interaction [templates and newsletter]", async ({ browser }) => {
    const { context, page, errors } = await openRetainedSurfaces(browser);
    await page.goto(`${baseURL}/templates`);
    await page.locator(".runtime-template-row").first().click();
    await expect(page.locator(".runtime-template-projection")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save template" })).toHaveCount(0);
    await page.goto(`${baseURL}/newsletter`);
    await page.getByRole("button", { name: "Add issue" }).click();
    await expect(page.locator(".newsletter-surface dialog")).toBeVisible();
    expect(errors).toEqual([]);
    await context.close();
  });

  test("retained top-level surfaces keep canonical route, title, marker, and primary interaction [calendar and bookkeeping]", async ({ browser }) => {
    const { context, page, errors } = await openRetainedSurfaces(browser);
    await page.goto(`${baseURL}/calendar`);
    await expect(page.locator(".calendar-surface")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add activity" })).toHaveCount(0);
    await page.goto(`${baseURL}/bookkeeping?view=files`);
    await expect(page.locator(".bookkeeping-documents")).toContainText(
      /No private documents uploaded|Download/,
    );
    await page.goto(`${baseURL}/bookkeeping`);
    await page.getByRole("button", { name: "Add transaction" }).click();
    await expect(page.locator(".bookkeeping-entry-dialog")).toBeVisible();
    expect(errors).toEqual([]);
    await context.close();
  });

  test("retained top-level surfaces keep canonical route, title, marker, and primary interaction [admin diagnostics]", async ({ browser }) => {
    const { context, page, errors } = await openRetainedSurfaces(browser);
    await page.goto(`${baseURL}/admin`);
    await page.getByRole("button", { name: /Diagnostics/ }).click();
    await expect(page.getByRole("heading", { name: "Read-only diagnostics" })).toBeFocused();
    expect(errors).toEqual([]);
    await context.close();
  });

  test("invalid paths recover to the Tasks queue and unknown programmatic navigation is a no-op", async ({ browser }) => {
    const context = await ownedContext(browser, { width: 1440, height: 900 });
    const page = await context.newPage();
    const errors = observeErrors(page);
    for (const hash of ["/unknown", "/mailing-exports", "/cards?taskId=orphan", "/tasks?date=2026-02-30", "/tasks?taskId=%E0%A4%A"]) {
      await page.goto(`${baseURL}${hash}`);
      await expect(page).toHaveURL(`${baseURL}/`);
      await expect(page.locator(".ops-work-queue")).toBeVisible();
    }
    const before = page.url();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("workspace:navigate", {
      detail: { view: "not-a-view" },
    })));
    await expect(page).toHaveURL(before);
    expect(errors).toEqual([]);
    await context.close();
  });

  // Independently budgeted route groups; see the retained-surfaces note above.
  const MOBILE_ROUTES = [
    "/",
    "/tasks",
    "/cards",
    "/cards/archive",
    "/templates",
    "/recurring",
    "/artifacts",
    "/newsletter",
    "/calendar",
    "/bookkeeping",
    "/sponsors",
    "/processes",
    "/admin",
    "/users",
  ];
  const MOBILE_ROUTE_GROUPS = [
    ["/", "/tasks", "/cards", "/cards/archive"],
    ["/templates", "/recurring", "/artifacts", "/newsletter"],
    ["/calendar", "/bookkeeping", "/sponsors"],
    ["/processes", "/admin", "/users"],
  ];
  assertSameRoutes(MOBILE_ROUTE_GROUPS.flat(), MOBILE_ROUTES);

  for (const routes of MOBILE_ROUTE_GROUPS) {
  test(`all retained routes avoid page overflow and runtime errors at mobile width [routes ${routes.join(", ")}]`, async ({ browser }) => {
    const context = await ownedContext(browser, { width: 390, height: 844 });
    const page = await context.newPage();
    // The overlays endpoint is fail-closed on the owner's calendar (503 without a
    // broker), which this server does not have; this test is about layout and
    // runtime errors, not calendar data.
    await page.route("**/api/calendar-items/overlays*", (route) =>
      route.fulfill({ json: { items: [], sources: {} } }),
    );
    const errors = observeErrors(page);
    for (const route of routes) {
      await page.goto(`${baseURL}${route}`);
      await expect(page.locator("body")).toBeVisible();
      await expectNoHorizontalOverflow(page, route);
      if (route === "/users") {
        const userRow = page.locator(".ops-user-row").first();
        await expect(userRow).toBeVisible();
        const stackedRow = await userRow.evaluate((row) => {
          const rect = row.getBoundingClientRect();
          return {
            display: getComputedStyle(row).display,
            height: rect.height,
            viewportWidth: document.documentElement.clientWidth,
            width: rect.width,
          };
        });
        expect(stackedRow.display).toBe("grid");
        expect(stackedRow.height).toBeGreaterThan(48);
        expect(stackedRow.width).toBeLessThanOrEqual(stackedRow.viewportWidth);
        await expect(userRow.locator(".ops-user-name")).toBeVisible();
        await expect(userRow.locator(".ops-user-email")).toBeVisible();
        await expect(userRow.locator(".ops-user-role")).toBeVisible();
        await expect(userRow.locator(".ops-user-created")).toBeVisible();
        await expect(userRow.locator(".ops-user-actions .ops-user-menu-trigger")).toBeVisible();
        await page.screenshot({
          path: path.join(SCREENSHOT_DIR, "users-mobile-stacked.png"),
          fullPage: true,
        });
      }
    }
    expect(errors).toEqual([]);
    await context.close();
  });
  }
});
