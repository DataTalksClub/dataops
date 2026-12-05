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
let server;

// Stored notes, pictures and exit history stay in the data; no row shows them.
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
      id: "inv-pending-2", transactionId: "tx-pending-2", name: "Synthetic Desk Monitor", type: "accessory",
      vendor: "Synthetic Shop", acquisitionDate: "2026-11-18", amount: "320.00", currency: "EUR",
      amountEur: "320.00", status: "awaiting-delivery", usage: "active",
      source: { transactionId: "tx-pending-2", documentId: "doc-pending-2", invoiceNumber: "SYN-1041", date: "2026-11-18" },
    },
    {
      id: "inv-returned", transactionId: "tx-returned", name: "Synthetic Desk Chair", type: "furniture",
      vendor: "Synthetic Home", acquisitionDate: "2026-01-15", amount: "449.00", currency: "EUR",
      amountEur: "449.00", status: "returned", returnedDate: "2026-01-29", usage: "active",
      disposals: [{ id: "d-2", kind: "returned", date: "2026-01-29", notes: "armrest arrived cracked" }],
      source: { transactionId: "tx-returned", documentId: "doc-returned", invoiceNumber: "SYN-0111", date: "2026-01-15" },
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

test.describe("Inventory rows are read-only", () => {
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
    test(`no row has Details or Edit; only pending rows can be marked received, once (${viewport.name})`, async ({ browser }) => {
      const context = await browser.newContext({ baseURL: server.baseURL, viewport });
      const page = await context.newPage();
      const requests = [];
      await routeInventory(page, requests);
      const root = await page.goto("/inventory");
      assertOwnedServerResponse(server, root, "inventory root");
      await expect(page.getByRole("heading", { name: "Inventory" })).toBeVisible();
      const list = page.locator("[data-inventory]");
      const rows = list.locator(".bk-inv-row");
      await expect(rows).toHaveCount(5);

      // Normal, pending, returned and sold rows: no Details, Edit, field,
      // picture, note, exit history or Payment link anywhere on the list.
      await expect(list.getByText(/Details|Edit|Payment/)).toHaveCount(0);
      await expect(list.locator("details, summary, input, select, textarea, img")).toHaveCount(0);
      await expect(list.getByText(DELIVERY_NOTE)).toHaveCount(0);
      await expect(list.getByText(/Shared by the events team|Front view|armrest arrived cracked|to a colleague/)).toHaveCount(0);

      // Every row reads its own invoice; the only other button is Mark received, on the two pending rows.
      await expect(list.getByRole("button", { name: /^Open the invoice for / })).toHaveCount(5);
      await expect(list.getByRole("button", { name: "Mark received" })).toHaveCount(0);
      await expect(list.getByRole("button", { name: /^Mark .* received$/ })).toHaveCount(2);
      await expect(page.locator('[data-inv="inv-laptop"] button')).toHaveCount(1);
      await expect(page.locator('[data-inv="inv-returned"] button')).toHaveCount(1);
      await expect(page.locator('[data-inv="inv-sold"] button')).toHaveCount(1);
      await expect(page.locator('[data-inv="inv-pending"] button')).toHaveCount(2);

      for (const dark of [false, true]) {
        await setTheme(page, dark);
        await page.screenshot({ path: path.join(SCREENSHOTS, `${viewport.name}-${dark ? "dark" : "light"}-inventory.png`) });
      }
      await expectNoPageOverflow(page, viewport.width);

      // One tap, exactly one request, the control disappears, the total holds.
      const total = (await page.locator("[data-inv-total]").innerText()).replace(/\s+/g, " ").trim();
      // Two pending items and the laptop; the returned chair and the sold headset have left.
      expect(total).toBe("3 items · €4,133.58");
      const pending = page.locator('[data-inv="inv-pending"]');
      await pending.getByRole("button", { name: /^Mark .* received$/ }).dblclick();
      await expect.poll(() => requests.length).toBe(1);
      await expect(pending).not.toContainText("Pending");
      await expect(pending.getByRole("button", { name: /received/ })).toHaveCount(0);
      expect(requests[0].id).toBe("inv-pending");
      expect(requests[0].body.delivery).toBe("received");
      await expect(list.getByRole("button", { name: /^Mark .* received$/ })).toHaveCount(1);
      expect((await page.locator("[data-inv-total]").innerText()).replace(/\s+/g, " ").trim()).toBe(total);
      await page.waitForTimeout(200);
      expect(requests).toHaveLength(1);
      await expectNoPageOverflow(page, viewport.width);

      const accessibility = await new AxeBuilder({ page }).include(".bookkeeping-surface").analyze();
      expect(accessibility.violations.filter((item) => ["critical", "serious"].includes(item.impact))).toEqual([]);
      await context.close();
    });
  }
});
