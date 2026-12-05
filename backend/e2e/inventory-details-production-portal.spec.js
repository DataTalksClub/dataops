const { test, expect } = require("@playwright/test");
const AxeBuilder = require("@axe-core/playwright").default;
const fs = require("fs");
const path = require("path");
const { createDocsCacheRoot } = require("./helpers/docs-content-root");
const {
  assertOwnedServerResponse,
  startOwnedTestServer,
  stopOwnedTestServer,
} = require("./helpers/isolated-capability-server");

// Screenshots land beside the other design specs unless the caller names a
// fresh directory (INVENTORY_SHOTS), e.g. for before/after comparisons.
const SCREENSHOTS = process.env.INVENTORY_SHOTS
  || path.resolve(__dirname, "..", "..", ".tmp", "screenshots", "inventory-details");
// Set to 1 to capture only the read-only states (the shape before Edit existed).
const READ_ONLY_RUN = process.env.INVENTORY_READ_ONLY_RUN === "1";
let server;

const DELIVERY_NOTE = "Ships in about two weeks from the supplier; confirm the delivery address with the courier before the parcel leaves the depot.";

function items() {
  return [
    {
      id: "inv-pending", transactionId: "tx-pending", name: "Synthetic Studio Desktop", type: "computer",
      vendor: "Synthetic Shop", acquisitionDate: "2026-11-20", amount: "2000.00", currency: "EUR",
      amountEur: "2000.00", status: "awaiting-delivery", usage: "active", notes: DELIVERY_NOTE,
      source: { transactionId: "tx-pending", documentId: "doc-pending", invoiceNumber: "SYN-1042", date: "2026-11-20" },
    },
    {
      id: "inv-laptop", transactionId: "tx-laptop", name: "Synthetic Laptop 14", type: "computer",
      vendor: "Synthetic Shop", acquisitionDate: "2026-03-02", amount: "1813.58", currency: "EUR",
      amountEur: "1813.58", status: "in-use", usage: "active", notes: "Shared by the events team.",
      images: [{ url: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='48' height='48'%3E%3Crect width='48' height='48' fill='%23888'/%3E%3C/svg%3E", caption: "Front view" }],
      source: { transactionId: "tx-laptop", documentId: "doc-laptop", invoiceNumber: "SYN-0917", date: "2026-03-02" },
    },
    {
      id: "inv-sold", transactionId: "tx-sold", name: "Synthetic Headset", type: "audio",
      vendor: "Synthetic Audio", acquisitionDate: "2025-05-12", amount: "180.00", currency: "EUR",
      amountEur: "180.00", status: "disposed", disposedDate: "2026-09-01", usage: "active",
      disposals: [{ id: "d-1", kind: "sold", date: "2026-09-01", proceeds: "40", currency: "EUR", notes: "to a colleague" }],
      source: { transactionId: "tx-sold", documentId: "doc-sold", invoiceNumber: "SYN-0301", date: "2025-05-12" },
    },
  ];
}

async function routeInventory(page, requests) {
  const state = items();
  await page.route("**/api/bookkeeping/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname.endsWith("/api/bookkeeping/inventory")) return route.fulfill({ json: { items: state } });
    const put = pathname.match(/\/api\/bookkeeping\/inventory\/([^/]+)$/);
    if (put && request.method() === "PUT") {
      const body = request.postDataJSON();
      requests.push({ id: put[1], body });
      const index = state.findIndex((item) => item.id === put[1]);
      if (body.delivery === "received") state[index] = { ...state[index], status: "in-use" };
      else state[index] = { ...state[index], ...body };
      return route.fulfill({ json: state[index] });
    }
    return route.fulfill({ json: { items: [] } });
  });
}

async function setTheme(page, dark) {
  await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
  await page.evaluate((enabled) => {
    document.documentElement.dataset.theme = enabled ? "dark" : "light";
    localStorage.setItem("dakit-theme", enabled ? "dark" : "light");
  }, dark);
}

async function expectNoPageOverflow(page, width) {
  const dimensions = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
  }));
  expect(dimensions.documentWidth).toBeLessThanOrEqual(width);
  expect(dimensions.bodyWidth).toBeLessThanOrEqual(width);
}

test.describe("Inventory expanded Details", () => {
  test.beforeAll(async () => {
    fs.mkdirSync(SCREENSHOTS, { recursive: true });
    server = await startOwnedTestServer({
      environment: {
        DTC_CACHE_ROOT: createDocsCacheRoot("inventory-details-production-portal"),
      },
    });
  });

  test.afterAll(async () => {
    await stopOwnedTestServer(server);
  });

  const viewports = [
    { name: "mobile", width: 360, height: 800 },
    { name: "desktop", width: 1440, height: 900 },
  ];

  for (const viewport of viewports) {
    test(`pending Details is compact, read-only first, and editable on request (${viewport.name})`, async ({ browser }) => {
      const context = await browser.newContext({ baseURL: server.baseURL, viewport });
      const page = await context.newPage();
      const requests = [];
      await routeInventory(page, requests);
      const root = await page.goto("/inventory");
      assertOwnedServerResponse(server, root, "inventory root");
      await expect(page.getByRole("heading", { name: "Inventory" })).toBeVisible();
      const row = page.locator('[data-inv="inv-pending"]');
      await expect(row).toContainText("Pending");
      await row.locator("summary").click();
      const details = row.locator("[data-inv-details]");
      await expect(details).toHaveJSProperty("open", true);

      for (const dark of [false, true]) {
        const theme = dark ? "dark" : "light";
        await setTheme(page, dark);
        await row.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SCREENSHOTS, `${viewport.name}-${theme}-pending-details.png`) });
        if (READ_ONLY_RUN) continue;
        // Opening Details is read-only: the whole note, one primary action, one quiet Edit.
        await expect(details).toContainText(DELIVERY_NOTE);
        await expect(details.getByRole("button", { name: /Mark .* received/ })).toHaveCount(1);
        await expect(details.getByRole("button", { name: "Edit" })).toHaveCount(1);
        await expect(details.locator("input, select, textarea")).toHaveCount(0);
        await expect(details.getByRole("button", { name: /Return|Dispose|Add picture/ })).toHaveCount(0);
      }
      await expectNoPageOverflow(page, viewport.width);
      if (READ_ONLY_RUN) {
        await context.close();
        return;
      }

      // Edit shows the fields and management actions, and exits again.
      await details.getByRole("button", { name: "Edit" }).click();
      await expect(details.locator('[data-inv-field="type"]')).toBeVisible();
      await expect(details.locator('[data-inv-field="notes"]')).toHaveValue(DELIVERY_NOTE);
      await expect(details.getByRole("button", { name: /Return|Dispose/ })).toHaveCount(0);
      for (const dark of [false, true]) {
        await setTheme(page, dark);
        await row.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SCREENSHOTS, `${viewport.name}-${dark ? "dark" : "light"}-pending-editing.png`) });
      }
      await expectNoPageOverflow(page, viewport.width);
      await details.locator('[data-inv-field="type"]').selectOption("accessory");
      await expect.poll(() => requests.at(-1)?.body).toEqual({ type: "accessory" });
      await expect(details.locator('[data-inv-field="type"]')).toBeVisible();
      await details.getByRole("button", { name: "Done" }).click();
      await expect(details.locator("input, select")).toHaveCount(0);
      await expect(details).toContainText(DELIVERY_NOTE);

      // An item in use keeps its sale and return actions, behind Edit.
      const laptop = page.locator('[data-inv="inv-laptop"]');
      await laptop.locator("summary").click();
      const laptopDetails = laptop.locator("[data-inv-details]");
      await expect(laptopDetails.getByRole("button", { name: /Return|Dispose|Add picture/ })).toHaveCount(0);
      await expect(laptopDetails.locator("img")).toHaveCount(1);
      await expect(laptopDetails.getByRole("button", { name: /Remove/ })).toHaveCount(0);
      await laptopDetails.getByRole("button", { name: "Edit" }).click();
      await expect(laptopDetails.getByRole("button", { name: /Return/ })).toHaveCount(1);
      await expect(laptopDetails.getByRole("button", { name: /Dispose/ })).toHaveCount(1);
      await expect(laptopDetails.getByRole("button", { name: /Add a picture/ })).toHaveCount(1);
      await page.screenshot({ path: path.join(SCREENSHOTS, `${viewport.name}-light-in-use-editing.png`) });

      // Marking received works straight from the read-only view.
      await row.locator("summary").scrollIntoViewIfNeeded();
      await details.getByRole("button", { name: /Mark .* received/ }).click();
      await expect.poll(() => requests.at(-1)?.body.delivery).toBe("received");
      await expect(row).not.toContainText("Pending");

      const accessibility = await new AxeBuilder({ page }).include(".bookkeeping-surface").analyze();
      expect(accessibility.violations.filter((item) => ["critical", "serious"].includes(item.impact))).toEqual([]);
      await context.close();
    });

    test(`collapsing Details from Edit, an inline form or a confirmation reopens read-only (${viewport.name})`, async ({ browser }) => {
      const context = await browser.newContext({ baseURL: server.baseURL, viewport });
      const page = await context.newPage();
      const requests = [];
      await routeInventory(page, requests);
      const root = await page.goto("/inventory");
      assertOwnedServerResponse(server, root, "inventory root");
      const pending = page.locator('[data-inv="inv-pending"]');
      const pendingDetails = pending.locator("[data-inv-details]");
      const laptop = page.locator('[data-inv="inv-laptop"]');
      const laptopDetails = laptop.locator("[data-inv-details]");
      const expectReadOnly = async (details) => {
        await expect(details.locator("input, select, textarea")).toHaveCount(0);
        await expect(details.getByRole("button", { name: /^(Done|Return…|Dispose…|Record|Attach|Keep|Add picture…)$/ })).toHaveCount(0);
        await expect(details.getByRole("button", { name: "Edit" })).toHaveCount(1);
      };

      // The laptop's Details stays open throughout: collapsing another row leaves it alone.
      await laptop.locator("summary").click();

      // Pending: edit the note, collapse (the note saves once on blur), reopen.
      await pending.locator("summary").click();
      await pendingDetails.getByRole("button", { name: "Edit" }).click();
      await pendingDetails.locator('[data-inv-field="notes"]').fill("Arrives Friday.");
      await pending.locator("summary").click();
      await expect(pendingDetails).toHaveJSProperty("open", false);
      await expect.poll(() => requests.filter((r) => r.id === "inv-pending").map((r) => r.body)).toEqual([{ notes: "Arrives Friday." }]);
      await expect(pending.locator("summary")).toBeFocused();
      await expect(laptopDetails).toHaveJSProperty("open", true);
      await pending.locator("summary").click();
      await expectReadOnly(pendingDetails);
      await expect(pendingDetails).toContainText("Arrives Friday.");
      await expect(pendingDetails.getByRole("button", { name: /Mark .* received/ })).toHaveCount(1);
      for (const dark of [false, true]) {
        await setTheme(page, dark);
        await pending.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SCREENSHOTS, `${viewport.name}-${dark ? "dark" : "light"}-pending-reopened.png`) });
      }
      await setTheme(page, false);
      await expectNoPageOverflow(page, viewport.width);

      // In use: an open Return form, then a pending Remove question, each dropped by collapsing.
      const collapseAndReopen = async () => {
        await laptop.locator("summary").click();
        await expect(laptopDetails).toHaveJSProperty("open", false);
        await laptop.locator("summary").click();
        await expectReadOnly(laptopDetails);
        await expect(laptopDetails).toContainText("Shared by the events team.");
        await expect(laptopDetails.locator("img")).toHaveCount(1);
      };
      await laptopDetails.getByRole("button", { name: "Edit" }).click();
      await laptopDetails.getByRole("button", { name: "Return…" }).click();
      await expect(laptopDetails.locator("[data-inv-disposal]").first()).toBeVisible();
      await collapseAndReopen();
      await laptopDetails.getByRole("button", { name: "Edit" }).click();
      await laptopDetails.getByRole("button", { name: "Remove picture 1" }).click();
      await expect(laptopDetails.getByRole("button", { name: "Keep" })).toBeFocused();
      await collapseAndReopen();
      for (const dark of [false, true]) {
        await setTheme(page, dark);
        await laptop.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SCREENSHOTS, `${viewport.name}-${dark ? "dark" : "light"}-in-use-reopened.png`) });
      }
      // Nothing beyond the one note was written.
      expect(requests).toEqual([{ id: "inv-pending", body: { notes: "Arrives Friday." } }]);
      await context.close();
    });
  }
});
