const { test, expect } = require("@playwright/test");
const { uploadBookkeepingEvidence } = require("./helpers/bookkeeping-evidence");
const { createDocsCacheRoot } = require("./helpers/docs-content-root");
const {
  assertOwnedServerResponse,
  startOwnedTestServer,
  stopOwnedTestServer,
} = require("./helpers/isolated-capability-server");

let server;

async function gotoOwnedBookkeepingPage(page) {
  const response = await page.goto("/bookkeeping");
  assertOwnedServerResponse(server, response, "bookkeeping browser session");
  return response;
}

test.describe("production portal bookkeeping", () => {
  test.beforeAll(async () => {
    server = await startOwnedTestServer({
      environment: {
        DTC_CACHE_ROOT: createDocsCacheRoot(
          "issue-190-docs-cache/bookkeeping-production-portal",
        ),
      },
    });
  });

  test.afterAll(async () => {
    await stopOwnedTestServer(server);
  });

  test("loads the real frontend Bookkeeping surface and operator states", async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext({ baseURL: server.baseURL });
    const page = await context.newPage();

    await gotoOwnedBookkeepingPage(page);
    await expect(page.getByRole("heading", { name: "Bookkeeping" })).toBeVisible();
    await expect(page.getByText("No transactions recorded for")).toBeVisible();

    await page.locator("[data-bookkeeping-add]").click();
    const entryForm = page.locator(".bookkeeping-entry-dialog");
    const addButton = entryForm.getByRole("button", { name: "Add transaction" });
    await addButton.click();
    // The date presets to the lens month, so the first missing field is the
    // counterparty.
    await expect(entryForm.getByRole("alert")).toHaveText("Counterparty is required.");
    await expect(entryForm.getByLabel("Counterparty")).toBeFocused();
    await expect(entryForm.getByLabel("Counterparty")).toHaveAttribute("aria-invalid", "true");
    await entryForm.locator("[name=transactionDate]").fill("2026-10-03");
    await entryForm.locator("[name=counterparty]").fill("Synthetic Portal Vendor");
    await entryForm.locator("[name=description]").fill("Synthetic browser evidence");
    await entryForm.locator("[name=amount]").fill("20.00");
    await addButton.click();
    // The new transaction opens as its record page: the counterparty is the
    // title, then one state, the amount once and the one next step.
    const detail = page.locator(".bk-tx-record");
    await expect(page).toHaveURL(/\/bookkeeping\/transactions\/[^/?]+$/);
    const transactionId = decodeURIComponent(new URL(page.url()).pathname.split("/").pop());
    await expect(detail.getByRole("heading", { level: 1 })).toHaveText("Synthetic Portal Vendor");
    await expect(detail.locator("[name=description]")).toHaveValue("Synthetic browser evidence");
    await expect(detail.locator(".dk-record__context")).toHaveText("Expense");
    await expect(detail.locator(".dk-badge")).toHaveText(["Pending review", "No invoice"]);
    await expect(detail.getByText("€20.00")).toHaveCount(1);
    await expect(detail.locator(".dk-next__text")).toHaveText("Attach the invoice");
    await expect(detail.locator(".dk-button--primary")).toHaveText(["Upload PDF"]);
    await expect(page.locator(".bookkeeping-ledger, dialog[open]")).toHaveCount(0);
    // The way back returns to the month, where the new row is.
    await detail.getByRole("link", { name: /^Bookkeeping/ }).click();
    const createdRow = page.locator(".bk-row").filter({ hasText: "Synthetic Portal Vendor" });
    await expect(createdRow).toContainText("−€20.00");
    expect(await createdRow.getAttribute("data-tx")).toBe(transactionId);
    const updated = await context.request.put(`/api/bookkeeping/transactions/${transactionId}`, {
      data: { category: "synthetic-testing", counterparty: "Saved Portal Vendor", description: "Saved operator description" },
    });
    expect(updated.ok()).toBe(true);
    await page.reload();
    const savedRow = page.locator(`[data-tx="${transactionId}"]`);
    await expect(savedRow).toContainText("Saved Portal Vendor");
    await expect(savedRow).toContainText("Saved operator description");
    await expect(savedRow.locator('[data-inline-field="category"]')).toHaveValue("synthetic-testing");
    await uploadBookkeepingEvidence(page, context, transactionId, {
      month: "2026-10", filename: "synthetic-upload.pdf",
    });
    await page.goto("/bookkeeping?month=2026-10");
    await expect(savedRow.getByRole("button", { name: "View synthetic-upload.pdf", exact: true })).toHaveCount(1);
    await expect(savedRow.locator("a[data-record-link]")).toHaveAttribute("href", `/bookkeeping/transactions/${transactionId}`);
    await savedRow.locator(".bk-col-date").click();
    await expect(page).toHaveURL(new RegExp(`/bookkeeping/transactions/${transactionId}$`));
    await expect(detail.getByRole("heading", { level: 1 })).toHaveText("Saved Portal Vendor");
    await expect(detail.locator("[name=description]")).toHaveValue("Saved operator description");
    // The attached file is the document beside the record, and Open PDF opens it.
    await expect(detail.locator(".dk-record__document")).toHaveAttribute("aria-label", "synthetic-upload.pdf");
    await expect(detail.getByRole("button", { name: "Open PDF" })).toHaveCount(1);
    await expect(detail.locator(".dk-badge")).toHaveText(["Pending review"]);
    await expect(detail.locator(".dk-next__text")).not.toHaveText("Attach the invoice");
    await detail.getByRole("link", { name: "Bookkeeping, October 2026" }).click();
    // October is the month Bookkeeping opens on, so its address does not name it.
    await expect(page).toHaveURL(/\/bookkeeping$/);
    await expect(savedRow).toBeVisible();
    // The address a transaction had over its month lands on its page; one the books do not have says so in the record's place.
    await page.goto("/bookkeeping?month=2026-10&tx=00000000-0000-4000-8000-00000000dead");
    await expect(page).toHaveURL(/\/bookkeeping\/transactions\/00000000-0000-4000-8000-00000000dead$/);
    await expect(detail.getByRole("heading", { level: 1 })).toHaveText("Transaction not found");
    await detail.getByRole("link", { name: "Bookkeeping" }).click();
    await expect(page).toHaveURL(/\/bookkeeping$/);
    const linksResponse = await context.request.get(
      `${server.baseURL}/api/bookkeeping/links`,
    );
    expect(linksResponse.status()).toBe(200);
    assertOwnedServerResponse(server, linksResponse, "bookkeeping links");
    const links = await linksResponse.json();
    expect(links.items).toHaveLength(1);
    expect(links.items[0].transactionId).toBe(transactionId);

    // The list has no filters; an old address that carried them opens the
    // whole month and the address drops them.
    await page.goto("/bookkeeping?month=2026-10&q=nothing-matches&account=Nowhere&dir=income&category=None");
    await expect(savedRow).toBeVisible();
    await expect(page.locator('.bookkeeping-surface :is(input[type="search"], [data-filter], [data-shown-count], .bk-filters)')).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Filters" })).toHaveCount(0);
    await expect(page).not.toHaveURL(/[?&](q|account|dir|category)=/);

    // Statements and unmatched files live in a secondary view.
    await page.locator(".bk-more > summary").click();
    await page.getByRole("menuitem", { name: /Files & statements/ }).click();
    await expect(page).toHaveURL(/view=files/);
    const documents = page.locator(".bookkeeping-documents");
    await expect(documents).not.toContainText("expire after five minutes");
    await expect(documents).toContainText("synthetic-upload.pdf");
    await expect(documents).toContainText("Receipt · matched to 1 entry");
    await page.getByRole("button", { name: "Set up business accounts" }).click();
    await expect(page.locator("[data-bookkeeping-status]")).toContainText("2 business accounts ready");
    await page.locator(".bookkeeping-upload-panel > summary").click();
    await page.getByRole("button", { name: "Upload PDF" }).click();
    await expect(page.locator("[data-bookkeeping-status]")).toContainText("Choose a PDF first");
    await page.locator("#bookkeeping-evidence").getByRole("button", { name: "← Transactions" }).click();
    await expect(savedRow).toBeVisible();

    const faultResponse = await context.request.post(
      `${server.baseURL}/__e2e__/route-faults`,
      {
        data: {
          faults: [
            {
              method: "GET",
              path: "/api/bookkeeping/transactions",
              status: 503,
              remaining: 10,
            },
          ],
        },
      },
    );
    expect(faultResponse.ok()).toBe(true);
    await page.reload();
    await expect(page.locator(".bookkeeping-ledger")).toContainText(
      "Could not load bookkeeping: Synthetic route failure (503)",
    );
    await expect(page.locator("[data-bookkeeping-status]")).toContainText(
      "Retry by reopening Bookkeeping",
    );
    const clearFaults = await context.request.delete(
      `${server.baseURL}/__e2e__/route-faults`,
    );
    expect(clearFaults.ok()).toBe(true);
    await page.reload();
    await expect(savedRow).toContainText("Saved Portal Vendor");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => dakitShell.toggleDrawer(document.querySelector(".dk-shell"), false));
    await expect(
      page.locator(".dk-topbar").getByRole("button", { name: "New" }),
    ).toHaveCount(0);
    const topbarGeometry = await page.locator(".dk-topbar").evaluate((bar) => {
      const bounds = bar.getBoundingClientRect();
      return {
        top: bounds.top,
        bottom: bounds.bottom,
        children: [...bar.children].map((child) => {
          const rect = child.getBoundingClientRect();
          return {
            top: rect.top,
            bottom: rect.bottom,
            left: rect.left,
            right: rect.right,
          };
        }),
      };
    });
    expect(topbarGeometry.children).toHaveLength(3);
    for (const child of topbarGeometry.children) {
      expect(child.top).toBeGreaterThanOrEqual(topbarGeometry.top);
      expect(child.bottom).toBeLessThanOrEqual(topbarGeometry.bottom);
      expect(child.left).toBeGreaterThanOrEqual(0);
      expect(child.right).toBeLessThanOrEqual(390);
    }
    const dimensions = await page.locator(".bookkeeping-surface").evaluate(
      (element) => ({
        client: element.clientWidth,
        scroll: element.scrollWidth,
        page: document.documentElement.scrollWidth,
      }),
    );
    expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.client);
    expect(dimensions.page).toBeLessThanOrEqual(390);
    await context.close();
  });

  test("year/month navigation exports only the selected period and copies report data", async ({ browser }) => {
    test.setTimeout(60_000);
    const fs = require("fs/promises");
    const context = await browser.newContext({ baseURL: server.baseURL, acceptDownloads: true });
    const page = await context.newPage();
    const samples = [
      { transactionDate: "2024-01-02", counterparty: "January Export Vendor", amount: "100.1234", currency: "EUR", entryType: "expense" },
      { transactionDate: "2024-12-02", counterparty: 'December, "Export" Vendor', amount: "25.4321", currency: "USD", amountEur: "23.4500", rateSource: "Synthetic booked EUR fixture", entryType: "income" },
      { transactionDate: "2024-12-03", counterparty: "Excluded Export Tax", amount: "10.00", currency: "EUR", entryType: "expense", category: "Taxes" },
      { transactionDate: "2025-01-02", counterparty: "Next Year Export Vendor", amount: "20.00", currency: "EUR", entryType: "expense" },
    ];
    for (const entry of samples) {
      const response = await context.request.post("/api/bookkeeping/transactions", { data: { description: "Export browser fixture", ...entry } });
      expect(response.ok(), await response.text()).toBe(true);
      if (entry.category !== "Taxes") {
        const created = await response.json();
        const transaction = created.item || created.transaction || created;
        const evidence = await uploadBookkeepingEvidence(page, context, transaction.id, {
          month: entry.transactionDate.slice(0, 7), filename: `synthetic-export-${entry.transactionDate}.pdf`,
        });
        const proof = await context.request.post(`/api/reconcile/months/${entry.transactionDate.slice(0, 7)}/proof`, {
          data: { transactionId: transaction.id, documentId: evidence.id },
        });
        expect(proof.ok(), await proof.text()).toBe(true);
      }
    }
    await gotoOwnedBookkeepingPage(page);
    const period = page.locator("[data-period-toolbar]");
    await period.locator("[data-picker-toggle]").click();
    await expect(period.locator("[data-picker-month]")).toHaveText([
      "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]);
    const pickerYear = period.locator("[data-picker-year]");
    for (let step = 0; step < 20 && (await pickerYear.textContent()) !== "2024"; step += 1) {
      const shown = Number(await pickerYear.textContent());
      await period.locator(shown > 2024 ? "[data-picker-prev-year]" : "[data-picker-next-year]").click();
    }
    await expect(pickerYear).toHaveText("2024");
    await period.getByRole("button", { name: "Whole year", exact: true }).click();
    await expect(period.locator("[data-period-heading]")).toHaveText("2024 (whole year)");
    const ledger = page.locator(".bookkeeping-ledger");
    await expect(ledger).toContainText("January Export Vendor");
    await expect(ledger).toContainText('December, "Export" Vendor');
    await expect(ledger).not.toContainText("Next Year Export Vendor");
    // The year shows each month's review state: every posted row is pending
    // until someone marks it, and an expense without a category says so.
    await expect(ledger.locator(".bk-row.is-pending-review")).toHaveCount(2);
    const unclassified = ledger.locator(".bk-row.is-uncategorised");
    await expect(unclassified).toHaveCount(1);
    await expect(unclassified).toContainText("January Export Vendor");
    await expect(unclassified.getByLabel("Category for January Export Vendor")).toContainText("Set category");
    const more = page.locator(".bk-more > summary");
    await more.click();
    await page.getByRole("menuitem", { name: "Accountant package & VAT" }).click();
    await expect(page.locator("[data-package-review]")).toContainText("Choose a month");
    await expect(page.locator("[data-report]")).toBeDisabled();
    await page.locator("#bookkeeping-package").getByRole("button", { name: "← Transactions" }).click();

    await more.click();
    await page.getByRole("menuitem", { name: "Export accountant CSV", exact: true }).click();
    await expect(page.locator("[data-bookkeeping-status]")).toContainText("Select a month");
    await period.locator("[data-picker-toggle]").click();
    await period.locator('[data-picker-month="11"]').click();
    await expect(period.locator("[data-period-heading]")).toHaveText("December 2024");

    // A month with a row pending review refuses every export and points at
    // the row; the tax payment needs no review and does not count.
    const status = page.locator("[data-bookkeeping-status]");
    const refusal = "December 2024 cannot be exported yet: 1 row pending review.";
    const reviewBar = page.locator("[data-review-bar]");
    await expect(reviewBar).toContainText("Not ready to export");
    await expect(reviewBar).toContainText("1 row pending review");
    const pendingRow = ledger.locator(".bk-row.is-pending-review");
    await expect(pendingRow).toHaveCount(1);
    await expect(pendingRow).toContainText('December, "Export" Vendor');
    await expect(pendingRow.locator('.bk-col-review [data-review-state="pending"]')).toHaveAttribute("title", "Mark reviewed");
    for (const item of ["Export accountant CSV", "Copy accountant table", "Export all fields (CSV)"]) {
      await more.click();
      const control = page.getByRole("menuitem", { name: item, exact: true });
      await expect(control).toBeEnabled();
      await control.click();
      await expect(status).toContainText(refusal);
    }
    await status.getByRole("button", { name: "Show them" }).click();
    await expect(ledger).toHaveAttribute("data-review-focus", "");
    await more.click();
    await page.getByRole("menuitem", { name: "Accountant package & VAT" }).click();
    const preflight = page.locator("[data-preflight-review]");
    await expect(preflight).toContainText("1 row pending review");
    await preflight.getByRole("button", { name: "Show them" }).click();
    await expect(page).not.toHaveURL(/view=package/);

    // Marking the last pending row reviewed opens the exports.
    await pendingRow.getByRole("button", { name: 'Mark December, "Export" Vendor reviewed' }).click();
    await expect(status).toContainText("Marked reviewed.");
    await expect(reviewBar).toHaveCount(0);
    await expect(ledger.locator(".bk-row.is-pending-review")).toHaveCount(0);
    await expect(ledger.locator('[data-review-state="pending"]')).toHaveCount(0);
    await expect(ledger.locator('.bk-row[data-tx] [data-review-state="reviewed"]')).toHaveCount(1);
    const reportDownload = page.waitForEvent("download");
    await more.click();
    await page.getByRole("menuitem", { name: "Export accountant CSV", exact: true }).click();
    const report = await reportDownload;
    expect(report.suggestedFilename()).toBe("datatalksclub-2024-12.csv");
    const reportText = await fs.readFile(await report.path(), "utf8");
    expect(reportText.trim().split(/\r?\n/)).toEqual([
      '"Date","Company","What","Amount, EUR"',
      '"2024-12-02","December, ""Export"" Vendor","Export browser fixture","23.4500"',
    ]);
    expect(reportText).not.toContain("Excluded Export Tax");
    expect(reportText).not.toContain("Next Year Export Vendor");

    const fullDownload = page.waitForEvent("download");
    await more.click();
    await page.getByRole("menuitem", { name: "Export all fields (CSV)", exact: true }).click();
    const full = await fullDownload;
    expect(full.suggestedFilename()).toBe("datatalksclub-2024-12-full.csv");
    expect(await fs.readFile(await full.path(), "utf8")).toContain("Excluded Export Tax");

    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { window.__copiedReport = text; } } }));
    await more.click();
    await page.getByRole("menuitem", { name: "Copy accountant table", exact: true }).click();
    await expect(page.locator("[data-bookkeeping-status]")).toContainText("Copied report table for December 2024 (1 transactions)");
    const copied = await page.evaluate(() => window.__copiedReport);
    expect(copied.trim().split(/\r?\n/)).toEqual([
      "Date\tCompany\tWhat\tAmount, EUR",
      '2024-12-02\tDecember, "Export" Vendor\tExport browser fixture\t23.4500',
    ]);
    expect(copied).not.toContain("January Export Vendor");
    expect(copied).not.toContain("Excluded Export Tax");

    const heading = period.locator("[data-period-heading]");
    await period.locator("[data-picker-toggle]").click();
    await expect(pickerYear).toHaveText("2024");
    await period.locator('[data-picker-month="11"]').click();
    await expect(heading).toHaveText("December 2024");
    await expect(ledger).not.toContainText("January Export Vendor");
    await period.getByRole("button", { name: "Next month", exact: true }).click();
    await expect(heading).toHaveText("January 2025");
    await expect(ledger).toContainText("Next Year Export Vendor");
    await period.locator("[data-picker-toggle]").click();
    await period.getByRole("button", { name: "Whole year", exact: true }).click();
    await expect(heading).toHaveText("2025 (whole year)");
    await period.locator("[data-prev]").click();
    await expect(heading).toHaveText("2024 (whole year)");
    await expect(period.locator("[data-prev]")).toHaveAttribute("aria-label", "Previous year");
    await period.locator("[data-prev]").click();
    await expect(heading).toHaveText("2023 (whole year)");
    await expect(ledger).toContainText("No transactions recorded for 2023");
    await period.locator("[data-picker-toggle]").click();
    await period.getByRole("button", { name: "All records", exact: true }).click();
    await expect(heading).toHaveText("All records");
    await expect(period.locator("[data-prev]")).toBeDisabled();
    await expect(ledger).toContainText("Next Year Export Vendor");
    await context.close();
  });

});
