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

// Every request under /api/bookkeeping is answered here from synthetic data;
// nothing reaches a real store. The first PUT for inv-pending-2 fails once so
// the editor's Retry path runs against the real shell.
async function routeInventory(page, requests, fetched) {
  const state = items();
  let failNext = new Set(["inv-pending-2"]);
  await page.route("**/api/bookkeeping/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    fetched.push(`${request.method()} ${pathname}`);
    if (pathname.endsWith("/api/bookkeeping/inventory")) return route.fulfill({ json: { items: state } });
    const put = pathname.match(/\/api\/bookkeeping\/inventory\/([^/]+)$/);
    if (put && request.method() === "PUT") {
      const body = request.postDataJSON();
      requests.push({ id: put[1], body });
      if (failNext.has(put[1])) {
        failNext.delete(put[1]);
        return route.fulfill({ status: 500, json: { error: "Synthetic outage" } });
      }
      const index = state.findIndex((item) => item.id === put[1]);
      const { delivery, receivedDate, ...rest } = body;
      state[index] = { ...state[index], ...rest, ...(delivery === "received" ? { status: "in-use", receivedDate } : {}) };
      return route.fulfill({ json: state[index] });
    }
    if (/\/documents\/[^/]+\/download$/.test(pathname)) return route.fulfill({ json: { downloadUrl: "about:blank" } });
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

test.describe("Inventory: tap an item to open its sheet; Mark received lives there", () => {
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
    { name: "phone", width: 360, height: 800 },
    { name: "tablet", width: 768, height: 1024 },
    { name: "desktop", width: 1280, height: 800 },
  ];

  for (const viewport of viewports) {
    test(`rows are compact; the item opens its sheet where a pending item is marked received (${viewport.name})`, async ({ browser }) => {
      const context = await browser.newContext({ baseURL: server.baseURL, viewport });
      const page = await context.newPage();
      const requests = [];
      const fetched = [];
      await routeInventory(page, requests, fetched);
      const root = await page.goto("/inventory");
      assertOwnedServerResponse(server, root, "inventory root");
      await expect(page.getByRole("heading", { name: "Inventory" })).toBeVisible();
      const list = page.locator("[data-inventory]");
      const rows = list.locator(".bk-inv-row");
      await expect(rows).toHaveCount(5);
      const editor = page.locator("dialog[data-inventory-editor]");

      // The list: no Mark received, Details or Edit, and no stored notes,
      // pictures or exit history. Each row has its item trigger and its invoice.
      await expect(list.getByText(/Mark received|Details|Edit|Payment/)).toHaveCount(0);
      await expect(list.locator("input, select, textarea, img, .dk-button")).toHaveCount(0);
      // The one disclosure is the closed section of items that are not held.
      await expect(list.locator("details")).toHaveCount(1);
      await expect(list.locator("details[data-inv-out]:not([open]) .dk-disclosure__meta")).toHaveText("2 · 1 returned, 1 disposed");
      await expect(list.getByText(DELIVERY_NOTE)).toHaveCount(0);
      await expect(list.getByText(/Shared by the events team|Front view|armrest arrived cracked|to a colleague/)).toHaveCount(0);
      // The three held items show their invoice; the two that are not held keep theirs inside the closed section.
      await expect(list.getByRole("button", { name: /^Open the invoice for / })).toHaveCount(3);
      await expect(list.locator("[data-inv-out] .bk-inv-link")).toHaveCount(2);
      for (const id of ["inv-pending", "inv-laptop", "inv-pending-2", "inv-returned", "inv-sold"])
        await expect(page.locator(`[data-inv="${id}"] button`)).toHaveCount(2);
      // Compact: a pending row is as tall as an in-use one (the badge may round half a pixel).
      const height = async (id) => (await page.locator(`[data-inv="${id}"]`).boundingBox()).height;
      expect(await height("inv-pending")).toBeLessThanOrEqual(await height("inv-laptop") + 2);

      for (const dark of [false, true]) {
        await setTheme(page, dark);
        await page.screenshot({ path: path.join(SCREENSHOTS, `${viewport.name}-${dark ? "dark" : "light"}-list.png`) });
      }
      await setTheme(page, false);
      await expectNoPageOverflow(page, viewport.width);

      // The Invoice link keeps its destination (the item's own PDF) and never opens the editor.
      await page.locator('[data-inv="inv-laptop"]').getByRole("button", { name: /^Open the invoice for / }).click();
      await expect.poll(() => fetched.includes("GET /api/bookkeeping/documents/doc-laptop/download")).toBe(true);
      await expect(editor).toBeHidden();
      for (const extra of context.pages().slice(1)) await extra.close();

      // Keyboard: the item's name is its trigger; Escape closes and focus comes back.
      await page.locator('[data-inv-open="inv-laptop"]').focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("dialog", { name: "Synthetic Laptop 14" })).toBeVisible();
      // Nothing to type into, so no phone keyboard; focus lands on the close control.
      await expect(editor.locator("input:not([type=file]), select, textarea, img, form")).toHaveCount(0);
      await expect(editor.getByRole("button", { name: "Close" })).toBeFocused();
      await expect(editor.getByRole("button", { name: "Mark received" })).toHaveCount(0);
      await expect(editor.getByText("In use")).toBeVisible();
      // The item is a record with an address: one state, the amount once, and
      // the invoice it came from as a named link. Nothing to decide, so no filled button.
      await expect(page).toHaveURL(/\/inventory\?item=inv-laptop$/);
      await expect(editor.locator(".dk-record__context")).toHaveText("Computer · Synthetic Shop");
      await expect(editor.locator(".dk-badge")).toHaveCount(1);
      await expect(editor.getByText("€1,813.58")).toHaveCount(1);
      await expect(editor.getByRole("button", { name: "Invoice SYN-0917" })).toBeVisible();
      await expect(editor.locator(".dk-button--primary, .dk-next")).toHaveCount(0);
      for (const dark of [false, true]) {
        await setTheme(page, dark);
        await page.screenshot({ path: path.join(SCREENSHOTS, `${viewport.name}-${dark ? "dark" : "light"}-sheet-in-use.png`) });
      }
      await setTheme(page, false);
      await page.keyboard.press("Escape");
      await expect(editor).toBeHidden();
      await expect(page).toHaveURL(/\/inventory$/);
      await expect(page.locator('[data-inv-open="inv-laptop"]')).toBeFocused();

      // One tap on the pending row (not on its name) opens its editor.
      const total = (await page.locator("[data-inv-total]").innerText()).replace(/\s+/g, " ").trim();
      expect(total).toBe("3 items · €4,133.58");
      const pending = page.locator('[data-inv="inv-pending"]');
      await pending.locator(".bk-inv-vendor").click();
      await expect(page.getByRole("dialog", { name: "Synthetic Studio Desktop" })).toBeVisible();
      await expect(editor.getByText("Pending")).toBeVisible();
      // The receipt is the record's one step and its one filled button.
      await expect(editor.locator(".dk-next__text")).toHaveText("Mark it received when it arrives");
      await expect(editor.locator(".dk-button--primary")).toHaveCount(1);
      if (viewport.width <= 820) {
        const sheet = await editor.boundingBox();
        expect(Math.round(sheet.width)).toBe(viewport.width);
        expect(Math.round(sheet.height)).toBe(viewport.height);
      }
      for (const dark of [false, true]) {
        await setTheme(page, dark);
        await page.screenshot({ path: path.join(SCREENSHOTS, `${viewport.name}-${dark ? "dark" : "light"}-editor.png`) });
      }
      await setTheme(page, false);
      const accessibility = await new AxeBuilder({ page }).include(".bookkeeping-surface").analyze();
      expect(accessibility.violations.filter((item) => ["critical", "serious"].includes(item.impact))).toEqual([]);

      // A double tap sends one receipt; the editor closes, the row updates, the total holds.
      await editor.getByRole("button", { name: "Mark received" }).dblclick();
      await expect(editor).toBeHidden();
      await expect(pending).not.toContainText("Pending");
      expect(requests).toHaveLength(1);
      expect(requests[0]).toEqual({ id: "inv-pending", body: { delivery: "received", receivedDate: expect.any(String) } });
      expect((await page.locator("[data-inv-total]").innerText()).replace(/\s+/g, " ").trim()).toBe(total);
      await expect(page.locator('[data-inv-open="inv-pending"]')).toBeFocused();
      await page.waitForTimeout(200);
      expect(requests).toHaveLength(1);

      // A failed receipt keeps the sheet open with the reason; Retry finishes it.
      await page.locator('[data-inv-open="inv-pending-2"]').click();
      await expect(editor).toBeVisible();
      await editor.getByRole("button", { name: "Mark received" }).click();
      await expect(editor.getByRole("alert")).toContainText("Could not mark the item received");
      await expect(editor).toBeVisible();
      await editor.getByRole("button", { name: "Mark received" }).click();
      await expect(editor).toBeHidden();
      expect(requests).toHaveLength(3);
      for (const request of requests) expect(Object.keys(request.body).sort()).toEqual(["delivery", "receivedDate"]);
      await expect(list.getByText("Pending")).toHaveCount(0);
      expect((await page.locator("[data-inv-total]").innerText()).replace(/\s+/g, " ").trim()).toBe(total);
      await expectNoPageOverflow(page, viewport.width);

      // A link to an item reopens it over the list; an unknown one says so.
      await page.goto("/inventory?item=inv-returned");
      await expect(page.getByRole("dialog", { name: "Synthetic Desk Chair" })).toBeVisible();
      await expect(editor.locator(".dk-badge")).toHaveText("Returned");
      await expectNoPageOverflow(page, viewport.width);
      await page.goto("/inventory?item=inv-gone");
      await expect(page.getByRole("dialog", { name: "Item not found" })).toContainText("This item is not in the inventory");
      await context.close();
    });
  }
});
