const { test, expect } = require("@playwright/test");
const AxeBuilder = require("@axe-core/playwright").default;
const fs = require("fs");
const path = require("path");
const { createDocsCacheRoot } = require("./helpers/docs-content-root");
const { REVIEW_MONTH, routeReviewMonth } = require("./helpers/bookkeeping-review-rows");
const {
  assertOwnedServerResponse,
  startOwnedTestServer,
  stopOwnedTestServer,
} = require("./helpers/isolated-capability-server");

const SCREENSHOTS = path.resolve(
  __dirname,
  "..",
  "..",
  ".tmp",
  "screenshots",
  "bookkeeping-sponsors",
);
let server;

async function setTheme(page, dark) {
  await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
  await page.evaluate((enabled) => {
    document.documentElement.dataset.theme = enabled ? "dark" : "light";
    localStorage.setItem("dakit-theme", enabled ? "dark" : "light");
  }, dark);
}

async function expectPalette(page, dark) {
  const palette = await page.evaluate(() => {
    const style = getComputedStyle(document.body);
    return {
      page: style.getPropertyValue("--dk-bg-page").trim(),
      surface: style.getPropertyValue("--dk-bg-surface").trim(),
      border: style.getPropertyValue("--dk-border-default").trim(),
      text: style.getPropertyValue("--dk-text-primary").trim(),
    };
  });
  expect(palette).toEqual(dark
    ? { page: "#0d1117", surface: "#161b22", border: "#30363d", text: "#e6edf3" }
    : { page: "#ffffff", surface: "#ffffff", border: "#d0d7de", text: "#24292f" });
}

async function expectNoPageOverflow(page, width) {
  const dimensions = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
  }));
  expect(dimensions.documentWidth).toBeLessThanOrEqual(width);
  expect(dimensions.bodyWidth).toBeLessThanOrEqual(width);
}

async function routeBookkeeping(page) {
  const transactions = [
    {
      id: "entry-subscription",
      transactionDate: "2026-07-03",
      paidDate: "2026-07-04",
      counterparty: "Example Analytics",
      description: "Monthly reporting subscription",
      amount: "84.00",
      currency: "EUR",
      category: "software",
      entryType: "expense",
      statementRef: "July statement",
    },
    {
      id: "entry-production",
      transactionDate: "2026-07-11",
      counterparty: "Example Studio",
      description: "Workshop production support",
      amount: "320.00",
      currency: "EUR",
      category: "production",
      entryType: "expense",
    },
  ];
  await page.route("**/api/bookkeeping/**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/transactions")) return route.fulfill({ json: { items: transactions } });
    if (pathname.endsWith("/documents")) return route.fulfill({ json: { items: [{ id: "document-july", originalFilename: "Example Studio invoice.pdf", documentType: "invoice" }] } });
    if (pathname.endsWith("/links")) return route.fulfill({ json: { items: [{ id: "link-july", documentId: "document-july", transactionId: "entry-production" }] } });
    if (pathname.endsWith("/accounts")) return route.fulfill({ json: { items: [{ id: "account-business", displayName: "Business account", kind: "bank" }] } });
    if (pathname.endsWith("/reports")) return route.fulfill({ json: { items: [] } });
    // One transaction's record page reads the transaction with what it shows, and its suggestions.
    const record = /\/transactions\/([^/]+)\/(record|suggestions)$/.exec(pathname);
    const transaction = record && transactions.find((item) => item.id === decodeURIComponent(record[1]));
    if (transaction && record[2] === "suggestions") return route.fulfill({ json: { documents: [], sponsor: { deals: [] } } });
    if (transaction) return route.fulfill({ json: { transaction, links: [], documents: [], months: [], statement: null, review: null, vocabulary: {} } });
    return route.fulfill({ status: 404, json: { error: "Synthetic route unavailable" } });
  });
}

async function routeSponsors(page) {
  let unlinkInvoiceRequests = 0;
  const organization = { id: "organization-example", displayName: "Example Learning Lab", version: 1 };
  const contact = {
    id: "contact-example",
    organizationId: organization.id,
    name: "Example Partner",
    emails: ["partner@example.invalid"],
    primary: true,
    version: 1,
  };
  const booking = {
    id: "booking-example",
    organizationId: organization.id,
    primaryContactId: contact.id,
    status: "agreed",
    productKind: "one-off",
    deliverables: [{
      id: "deliverable-example",
      dealId: "booking-example",
      channel: "main",
      plannedPublicationDate: "2026-09-18",
      materialDeadline: "2026-09-08",
    }],
    notes: "Confirm the public campaign link before scheduling.",
    version: 2,
  };
  await page.route("**/api/sponsor-crm/**", (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname.endsWith("/organizations")) return route.fulfill({ json: { items: [organization] } });
    if (pathname.endsWith("/contacts")) return route.fulfill({ json: { items: [contact] } });
    if (pathname.endsWith("/leads")) return route.fulfill({ json: { items: [] } });
    if (pathname.endsWith("/messages")) return route.fulfill({ json: { items: [] } });
    if (pathname.endsWith("/deals")) return route.fulfill({ json: { items: [booking] } });
    // The record open reads the bounded singular deal (real D route); the
    // list mock above is not a substitute for it.
    if (pathname.endsWith(`/deals/${booking.id}`)) return route.fulfill({ json: booking });
    // Bounded directories, saved views and lazy record reads serve the new
    // CRM lists/record tabs from the same fixtures (D API shapes).
    if (pathname === "/api/sponsor-crm/pipeline") return route.fulfill({ json: {
      items: [{
        id: booking.id,
        organizationId: organization.id,
        organizationName: organization.displayName,
        stage: "agreed",
        title: null,
        primaryContact: { name: contact.name, email: contact.emails[0] },
        nextTask: null,
        lastContacted: null,
        amountEur: null,
      }],
      counts: { agreed: 1 },
      total: 1,
      nextCursor: null,
      financeEnabled: true,
    } });
    if (pathname === "/api/sponsor-crm/views") return route.fulfill({ json: {
      items: [{
        id: "builtin:companies:active",
        entity: "companies",
        name: "Active",
        builtin: true,
        filters: { active: "true" },
        resolvedFilters: { active: "true" },
        sort: { field: "name", direction: "asc" },
      }],
      total: 1,
    } });
    if (pathname === "/api/sponsor-crm/directory/companies") return route.fulfill({ json: {
      items: [{
        id: organization.id,
        displayName: organization.displayName,
        relationship: "talking",
        active: true,
        primaryPerson: { id: contact.id, name: contact.name, email: contact.emails[0] },
        lastTouch: null,
        openDealCount: 1,
        version: organization.version,
        updatedAt: "2026-09-03T00:00:00Z",
      }],
      total: 1,
      nextCursor: null,
    } });
    // A deal opened by its ID reads its company beside the deal, through the
    // deal's own company route; it answers with the same summary.
    if (pathname === `/api/sponsor-crm/directory/companies/${organization.id}`
      || pathname === `/api/sponsor-crm/directory/deals/${booking.id}/company`) return route.fulfill({ json: {
      id: organization.id,
      displayName: organization.displayName,
      active: true,
      lastTouch: null,
      version: organization.version,
      updatedAt: "2026-09-03T00:00:00Z",
    } });
    if (pathname === "/api/sponsor-crm/directory/people") return route.fulfill({ json: {
      items: [{
        id: contact.id,
        organizationId: contact.organizationId,
        companyName: organization.displayName,
        name: contact.name,
        emails: contact.emails,
        primary: contact.primary,
        lastTouch: null,
        active: true,
        version: contact.version,
        updatedAt: "2026-09-03T00:00:00Z",
      }],
      total: 1,
      nextCursor: null,
    } });
    if (pathname.startsWith("/api/sponsor-crm/activity/")) return route.fulfill({ json: {
      targetType: "organization",
      targetId: organization.id,
      items: [],
      total: 0,
      nextCursor: null,
      sources: {},
      relatedWork: [],
      tasksScope: "open",
      reads: {},
    } });
    if (pathname.endsWith(`/deals/${booking.id}/history`)) return route.fulfill({ json: { items: [{ oldStatus: "open", newStatus: "agreed", createdAt: "2026-08-28T09:00:00Z", note: "Waiting for reviewed copy." }] } });
    if (pathname.endsWith(`/deals/${booking.id}/finance/invoice/invoice-example`) && request.method() === "DELETE") {
      unlinkInvoiceRequests += 1;
      return route.fulfill({ json: { status: "unlinked" } });
    }
    if (pathname.endsWith(`/deals/${booking.id}/finance`)) return route.fulfill({ json: {
      enabled: true,
      classified: true,
      role: "admin",
      finance: { version: 3, invoiceRequirement: "required", amountDue: "1200.00", currency: "EUR", taxMode: "included", dueOn: "2026-09-30", invoiceRequestedAt: "2026-08-29T10:00:00Z" },
      invoiceState: "issued",
      paymentState: "partially-paid",
      timingState: "on-track",
      outstanding: "700.00",
      invoice: { id: "invoice-example", label: "September sponsor invoice", uploadedAt: "2026-08-30" },
      payments: [{ id: "payment-example", effectiveDate: "2026-09-01", amount: "500.00", currency: "EUR", source: "ledger" }],
      reconciliationStatus: "coherent",
      paymentLinkCount: 1,
      paymentLinkLimit: 20,
    } });
    if (pathname.includes(`/deals/${booking.id}/communications`)) return route.fulfill({ json: {
      items: [
        { id: "suggestion-example", recordType: "communication-suggestion", communicationType: "materials-reminder", status: "open", safeReason: "Materials are due before the publication slot." },
        { id: "draft-example", recordType: "communication-draft-version", communicationId: "communication-example", version: 2, reviewState: "awaiting_review", reviewable: true },
      ],
      nextCursor: null,
      config: { enabled: true },
      permissions: { role: "admin", canApprove: true, canCancel: true, canReconcile: true },
    } });
    if (pathname.endsWith("/communications/communication-example/presentations") && request.method() === "POST") return route.fulfill({ json: {
      presentationId: "presentation-example",
      token: "one-time-review-token",
      previewHash: "synthetic-review-hash",
      preview: {
        from: "operations@example.invalid",
        replyTo: "operations@example.invalid",
        to: "partner@example.invalid",
        communicationType: "materials-reminder",
        subject: "Materials for the September newsletter",
        body: "Hello Example Partner,\n\nPlease review the public campaign link before the material deadline.",
        publicLinks: ["https://example.org/campaign"],
      },
    } });
    if (pathname.endsWith("/communications/communication-example/presentations/presentation-example/reject") && request.method() === "POST") return route.fulfill({ json: { status: "revoked" } });
    return route.fulfill({ status: 404, json: { error: "Synthetic route unavailable" } });
  });
  return { unlinkInvoiceRequests: () => unlinkInvoiceRequests };
}

test.describe("Bookkeeping and Sponsors design prototype", () => {
  test.beforeAll(async () => {
    fs.mkdirSync(SCREENSHOTS, { recursive: true });
    server = await startOwnedTestServer({
      environment: {
        DTC_CACHE_ROOT: createDocsCacheRoot(
          "issue-190-docs-cache/bookkeeping-sponsors-design-production-portal",
        ),
      },
    });
  });

  test.afterAll(async () => {
    await stopOwnedTestServer(server);
  });

  test("Bookkeeping reflows the transaction list in exact light and dark palettes", async ({ browser }) => {
    const context = await browser.newContext({ baseURL: server.baseURL, viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await routeBookkeeping(page);
    const root = await page.goto("/bookkeeping");
    assertOwnedServerResponse(server, root, "bookkeeping design root");
    await expect(page.getByRole("heading", { name: "Bookkeeping" })).toBeVisible();
    // The page is the transaction list for the latest month with activity.
    await expect(page.locator("[data-period-heading]")).toHaveText("July 2026");
    const studioRow = page.locator(".bk-row").filter({ hasText: "Example Studio" });
    await expect(studioRow.locator(".bk-cell-icon--missing")).toHaveAttribute("aria-label", "No invoice attached");
    await expect(studioRow.locator(".bk-col-eur")).toHaveText("−€320.00");
    await expectPalette(page, false);
    await expectNoPageOverflow(page, 1440);
    await page.screenshot({ path: path.join(SCREENSHOTS, "bookkeeping-desktop-light.png") });

    await setTheme(page, true);
    await expect(page.getByRole("heading", { name: "Bookkeeping" })).toBeVisible();
    await expectPalette(page, true);
    await page.screenshot({ path: path.join(SCREENSHOTS, "bookkeeping-desktop-dark.png") });

    for (const width of [820, 420]) {
      await page.setViewportSize({ width, height: 844 });
      await expectNoPageOverflow(page, width);
      await expect(studioRow).toBeVisible();
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoPageOverflow(page, 390);
    await page.screenshot({ path: path.join(SCREENSHOTS, "bookkeeping-mobile-dark.png") });
    await setTheme(page, false);
    await expectPalette(page, false);
    await page.screenshot({ path: path.join(SCREENSHOTS, "bookkeeping-mobile-light.png") });

    await studioRow.locator(".bk-col-date").click();
    const transactionRecord = page.locator(".bk-tx-record");
    await expect(transactionRecord.getByRole("heading", { level: 1 })).toHaveText("Example Studio");
    await expectNoPageOverflow(page, 390);
    await transactionRecord.getByRole("link", { name: /^Bookkeeping/ }).click();
    await expect(studioRow).toBeVisible();

    const accessibility = await new AxeBuilder({ page }).include(".bookkeeping-surface").analyze();
    expect(accessibility.violations.filter((item) => ["critical", "serious"].includes(item.impact))).toEqual([]);
    await context.close();
  });

  test("Bookkeeping keeps review in one column on every kind of row and lists unpaid invoices apart", async ({ browser }) => {
    const context = await browser.newContext({ baseURL: server.baseURL, viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    await routeReviewMonth(page);
    await page.goto(`/bookkeeping?month=${REVIEW_MONTH}`);
    const ledger = page.locator(".bookkeeping-ledger");
    const row = (name) => ledger.locator(".bk-table .bk-row").filter({ hasText: name });
    await expect(row("Example Corner Shop").locator('[data-review-state="pending"]')).toBeVisible();
    await expect(ledger.locator("[data-unpaid-invoices]")).toBeVisible();

    // One state, one form: a ring while a row waits, a check once reviewed,
    // a word only on the draft; rows that need no review say nothing.
    const state = (name) => row(name).locator(".bk-col-review [data-review-state]");
    await expect(state("Northwind Hosting")).toHaveAttribute("data-review-state", "pending");
    await expect(state("Northwind Hosting")).toHaveAccessibleName("Mark Northwind Hosting reviewed");
    await expect(state("Example Analytics")).toHaveAttribute("data-review-state", "reviewed");
    await expect(state("Example Print Shop")).toHaveText("Draft");
    await expect(state("Example Corner Shop")).toHaveAttribute("title", "Attach its receipt");
    await expect(state("Example Tax Office")).toHaveCount(0);
    await expect(ledger.locator(".bk-table")).not.toContainText("Pending review");
    await expect(ledger.locator(".bk-table thead .bk-col-review")).toHaveText("Review");

    // The review controls of every kind of row start on one line, the Deal
    // links on another, and every description ends at the same place.
    const edges = await ledger.locator(".bk-table").evaluate((table) => {
      const round = (value) => Math.round(value * 2) / 2;
      const lefts = (selector) => [...new Set([...table.querySelectorAll(selector)].map((node) => round(node.getBoundingClientRect().left)))];
      const rights = (selector) => [...new Set([...table.querySelectorAll(selector)].map((node) => round(node.getBoundingClientRect().right)))];
      return {
        rows: table.querySelectorAll(".bk-row").length,
        states: table.querySelectorAll(".bk-row [data-review-state]").length,
        review: lefts(".bk-row [data-review-state]"),
        deal: lefts(".bk-row [data-deal-link]"),
        who: rights(".bk-row .bk-who"),
        cells: rights(".bk-row td.bk-col-who"),
        total: rights(".bk-month__column-totals .bk-col-eur").concat(rights(".bk-row .bk-col-eur")),
        table: table.getBoundingClientRect().width,
        container: table.parentElement.clientWidth,
      };
    });
    expect(edges.rows).toBe(12);
    expect(edges.states).toBe(9);
    expect(edges.review).toHaveLength(1);
    expect(edges.deal).toHaveLength(1);
    expect(edges.who).toHaveLength(1);
    expect(edges.cells).toHaveLength(1);
    expect(new Set(edges.total).size).toBe(1);
    expect(edges.table).toBeLessThanOrEqual(edges.container);

    // Invoices recorded as not paid are no rows of the table or its Total:
    // they wait in one closed section, each with the recorded decision. A
    // charge and its full refund are in neither.
    for (const name of ["Example Cloud", "Example Telecom", "Example Plans"]) await expect(row(name)).toHaveCount(0);
    await expect(ledger.locator("[data-month-total] + .bk-col-eur")).toHaveText("€8,629.19");
    const unpaid = ledger.locator("[data-unpaid-invoices]");
    await expect(unpaid).not.toHaveAttribute("open", "");
    await expect(unpaid.locator(".dk-disclosure__title")).toHaveText("Invoices not paid yet");
    await expect(unpaid.locator(".dk-disclosure__meta")).toHaveText("2 invoices");
    await unpaid.locator("summary").click();
    await expect(unpaid.locator(".bk-unpaid__row")).toHaveCount(2);
    await expect(unpaid.locator(".bk-unpaid__row").first()).toContainText("Example Telecom");
    await expect(unpaid.locator(".bk-unpaid__row").first().locator(".bk-unpaid__state")).toHaveText("Deferred to March 2044");
    await expect(unpaid.locator(".bk-unpaid__row").nth(1).locator(".bk-unpaid__state")).toHaveText("Not paid in March 2044");
    await expect(unpaid.locator(".bk-unpaid__row").nth(1).locator(".bk-unpaid__reason")).toHaveText("Charged to the card in the following month, as every year");
    await expect(unpaid).not.toContainText("Example Plans");

    // The ring marks its row: the row then carries the check, and the section stays open.
    await state("Northwind Hosting").click();
    await expect(page.locator("[data-bookkeeping-status]")).toContainText("Marked reviewed.");
    await expect(state("Northwind Hosting")).toHaveAttribute("data-review-state", "reviewed");
    await expect(page.locator("[data-review-summary]")).toContainText("6 rows pending review");
    await expect(unpaid).toHaveAttribute("open", "");
    await page.locator("[data-review-show]").first().click();
    await expect(ledger).toHaveAttribute("data-review-focus", "");

    // A phone keeps the ring at the end of the row as a full touch target.
    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoPageOverflow(page, 390);
    const phone = await ledger.locator(".bk-table").evaluate((table) => {
      const boxes = [...table.querySelectorAll(".bk-row [data-mark-reviewed]")].map((node) => node.getBoundingClientRect());
      return { lefts: [...new Set(boxes.map((box) => Math.round(box.left)))], smallest: Math.min(...boxes.flatMap((box) => [box.width, box.height])) };
    });
    expect(phone.lefts).toHaveLength(1);
    expect(phone.smallest).toBeGreaterThanOrEqual(44);
    await expect(row("Example Print Shop").locator('[data-review-chip="draft"]')).toBeVisible();
    await context.close();
  });

  // A phone reads the month as a list: every row is two lines of one height,
  // whatever it carries (a Deal link, Draft, No category, a statement line's
  // status), with the amounts on one right edge and one review column.
  for (const viewport of [{ width: 412, height: 915 }, { width: 360, height: 800 }]) {
    test(`Bookkeeping month is a two-line list on a ${viewport.width}px phone`, async ({ browser }) => {
      const context = await browser.newContext({ baseURL: server.baseURL, viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      const page = await context.newPage();
      await routeReviewMonth(page);
      await page.goto(`/bookkeeping?month=${REVIEW_MONTH}`);
      const ledger = page.locator(".bookkeeping-ledger");
      const row = (name) => ledger.locator(".bk-table .bk-row").filter({ hasText: name });
      await expect(row("Example Corner Shop").locator('[data-review-state="pending"]')).toBeVisible();
      await expect(ledger.locator("[data-unpaid-invoices]")).toBeVisible();
      await expectNoPageOverflow(page, viewport.width);

      const list = await ledger.locator(".bk-table").evaluate((table) => {
        const box = (node) => node.getBoundingClientRect();
        const round = (value) => Math.round(value * 2) / 2;
        const rows = [...table.querySelectorAll(".bk-row")];
        const clipped = (node) => node.scrollWidth > node.clientWidth;
        const texts = [...table.querySelectorAll(".bk-row .bk-who__name, .bk-row .bk-who__what")];
        return {
          heights: [...new Set(rows.map((node) => round(box(node).height)))],
          nameTops: [...new Set(rows.map((node) => round(box(node.querySelector(".bk-who__name")).top - box(node).top)))],
          amountTops: [...new Set(rows.map((node) => round(box(node.querySelector(".bk-col-money")).top - box(node).top)))],
          dateTops: [...new Set(rows.map((node) => round(box(node.querySelector(".bk-col-date")).top - box(node).top)))],
          nameLefts: [...new Set(rows.map((node) => round(box(node.querySelector(".bk-who__name")).left)))],
          amountRights: [...new Set([...table.querySelectorAll(".bk-row .bk-col-money, .bk-month__column-totals .bk-col-money")].map((node) => round(box(node).right)))],
          reviewLefts: [...new Set(rows.map((node) => round(box(node.querySelector(".bk-col-review")).left)))],
          // Every row ends in a mark: the ring, the check, or the dash of a row that needs no review.
          unmarked: rows.filter((node) => {
            const cell = node.querySelector(".bk-col-review");
            const shown = [...cell.children].some((child) => box(child).width > 0);
            return !shown && getComputedStyle(cell, "::after").content === "none";
          }).length,
          marks: [...table.querySelectorAll(".bk-row [data-mark-reviewed]")].map((node) => [box(node).width, box(node).height]),
          deals: [...table.querySelectorAll(".bk-row [data-deal-link]")].map((node) => [box(node).width, box(node).height]),
          // A text that does not fit ends in an ellipsis, and none runs under the amount or the review mark.
          clipped: texts.filter(clipped).length,
          clippedWithoutEllipsis: texts.filter((node) => clipped(node) && getComputedStyle(node).textOverflow !== "ellipsis").length,
          overlapping: rows.filter((node) => box(node.querySelector(".bk-who__name")).right > box(node.querySelector(".bk-col-money")).left
            || [...node.querySelectorAll(".bk-who__name, .bk-who__what, .bk-who__tags, .bk-col-money")].some((part) => box(part).right > box(node.querySelector(".bk-col-review")).left)).length,
          hiddenColumns: [...table.querySelectorAll(".bk-row :is(.bk-col-vat, .bk-col-class, .bk-col-flag, .bk-col-account)")].filter((node) => box(node).width > 0).length,
        };
      });
      expect(list.heights).toHaveLength(1);
      expect(list.heights[0]).toBeGreaterThanOrEqual(44);
      expect(list.heights[0]).toBeLessThanOrEqual(56);
      for (const edge of ["nameTops", "amountTops", "dateTops", "nameLefts", "amountRights", "reviewLefts"]) expect(list[edge], edge).toHaveLength(1);
      expect(list.unmarked).toBe(0);
      expect(list.marks.length).toBeGreaterThan(0);
      for (const [width, height] of list.marks) { expect(width).toBeGreaterThanOrEqual(44); expect(height).toBeGreaterThanOrEqual(44); }
      // The Deal link is a word on line two with a 44px wide touch area; it adds no line.
      expect(list.deals).toHaveLength(2);
      for (const [width, height] of list.deals) { expect(width).toBeGreaterThanOrEqual(44); expect(height).toBeGreaterThanOrEqual(24); }
      expect(list.clipped).toBeGreaterThan(0);
      expect(list.clippedWithoutEllipsis).toBe(0);
      expect(list.overlapping).toBe(0);
      expect(list.hiddenColumns).toBe(0);
      await expect(row("Example Print Shop").locator('[data-review-chip="draft"]')).toBeVisible();
      await expect(row("Blank Category Vendor").locator('[data-review-chip="unclassified"]')).toBeVisible();
      await expect(ledger.locator(".bk-month__column-totals")).toContainText("Total net");
      await expect(ledger.locator(".bk-month__column-totals .bk-col-vat")).toContainText("VAT");

      // The ring marks its row and opens nothing; a tap anywhere else on the row opens its record.
      const here = page.url();
      await row("Northwind Hosting").locator("[data-mark-reviewed]").tap();
      await expect(page.locator("[data-bookkeeping-status]")).toContainText("Marked reviewed.");
      expect(page.url()).toBe(here);
      await row("Example Analytics").locator(".bk-col-money").tap();
      await expect(page).toHaveURL(/\/bookkeeping\/transactions\/row-reviewed$/);
      await context.close();
    });
  }

  test("Sponsors uses booking master/detail sections and preserves exact review safety", async ({ browser }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext({ baseURL: server.baseURL, viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const sponsorRouteState = await routeSponsors(page);
    const root = await page.goto("/sponsors");
    assertOwnedServerResponse(server, root, "sponsor design root");
    await expect(page.getByRole("heading", { name: "CRM" })).toBeVisible();
    // Sponsors opens on Pipeline; sponsor work lives in the Tasks queue.
    await expect(page.getByRole("heading", { name: "Pipeline" })).toBeVisible();
    await expect(page).toHaveURL(/\/sponsors\/pipeline$/);
    await expect(page.locator('[data-crm-nav-tab="queue"]')).toHaveCount(0);
    await expect(page.locator("[data-crm-pipeline]")).toContainText("Agreed");
    await expect(page.locator("[data-crm-pipeline]")).not.toContainText("Inquiry");
    await page.screenshot({ path: path.join(SCREENSHOTS, "sponsors-pipeline-light.png") });
    await page.locator('[data-crm-bookings] [data-open-deal]').first().click();
    await expect(page.locator("[data-record-title]")).toHaveText("One-off");
    await expect(page.locator(".crm-deal-head [data-record-company]")).toHaveText("Example Learning Lab");
    await expect(page.locator('[data-record-tabs][role="tablist"]')).toContainText("Finance");
    // Finance evidence loads on its tab.
    await page.locator('[data-record-tab="finance"]').click();
    const financePanel = page.locator('[data-finance-panel]');
    await expect(financePanel.locator(".finance-status")).toHaveText("Evidence consistent");
    await expect(financePanel).toContainText("€1,200.00");
    await expect(financePanel).toContainText("€700.00");
    await expect(financePanel).toContainText("30 Sept");
    await expect(financePanel).toContainText("uploaded 30 Aug");
    const ledgerPayment = financePanel.locator('.finance-payment-row[data-finance-payment-source="ledger"]');
    await expect(ledgerPayment.locator(".dk-mono")).toHaveText([/^1 Sept(?: 2026)?$/, "€500.00"]);
    await expect(financePanel.getByRole("button", { name: /^Unlink 1 Sept(?: 2026)? payment$/ })).toBeVisible();
    await expect(financePanel).not.toContainText("2026-09-30");
    // History and drafts live behind Activity: the timeline plus the lazy
    // read-only archive disclosure (no eager mail/communications dump).
    await page.locator('[data-record-tab="activity"]').click();
    const archiveHost = page.locator("[data-record-archive-host]");
    await archiveHost.locator("[data-record-archive] > summary").click();
    await expect(archiveHost).toContainText("Archived draft v2");
    await expect(page.locator(".crm-master")).toBeHidden();
    await expect(page).toHaveURL(/\/sponsors\/deals\/booking-example$/);
    await expect(page.locator("[data-record-back]")).toHaveText("Pipeline");
    await expectPalette(page, false);
    await expectNoPageOverflow(page, 1440);
    await page.screenshot({ path: path.join(SCREENSHOTS, "sponsors-desktop-light.png") });

    await setTheme(page, true);
    await expect(page.locator("[data-record-title]")).toHaveText("One-off");
    await expect(page.locator(".crm-deal-head [data-record-company]")).toHaveText("Example Learning Lab");
    await expectPalette(page, true);
    await expect(page.locator("[data-crm-detail] [data-record-title]")).toHaveCSS(
      "color",
      "rgb(240, 246, 252)",
    );
    await page.screenshot({ path: path.join(SCREENSHOTS, "sponsors-desktop-dark.png") });

    // The read-only exact preview opens from the archive disclosure. It is
    // already open from the history proof above: re-clicking its summary
    // would fold it shut, so only expand when it is actually closed.
    await page.locator('[data-record-tab="activity"]').click();
    const reviewArchive = page.locator("[data-record-archive-host]");
    const reviewDisclosure = reviewArchive.locator("[data-record-archive]");
    if ((await reviewDisclosure.getAttribute("open")) === null) {
      await reviewDisclosure.locator("> summary").click();
    }
    await expect(reviewDisclosure).toHaveAttribute("open", "");
    await page.getByRole("button", { name: "Review exact draft" }).click();
    const review = page.locator("[data-communication-review-dialog]");
    await expect(review).toContainText("nothing here approves, queues, or sends");
    await expect(review.getByRole("heading", { name: "Materials for the September newsletter" })).toBeVisible();
    await review.getByRole("button", { name: "Reject / close" }).click();
    await expect(review).not.toBeVisible();

    // Finance mutations act on the finance surface: return to its real
    // visible tab first (the review closed back onto Activity).
    await page.locator('[data-record-tab="finance"]').click();
    await expect(page.locator("[data-finance-panel]")).toBeVisible();
    await page.getByRole("button", { name: "Unlink invoice" }).click();
    const confirm = page.locator("[data-sponsor-confirm-dialog]");
    await expect(confirm).toContainText("The file stays in Bookkeeping");
    await confirm.getByRole("button", { name: "Keep current record" }).click();
    await expect(page.getByRole("button", { name: "Unlink invoice" })).toBeFocused();
    await page.getByRole("button", { name: "Unlink invoice" }).click();
    await confirm.getByRole("button", { name: "Unlink invoice" }).click();
    await expect.poll(sponsorRouteState.unlinkInvoiceRequests).toBe(1);

    for (const width of [820, 420]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(page.locator(".crm-master")).toBeHidden();
      await expect(page.locator(".crm-detail-pane")).toBeVisible();
      await expectNoPageOverflow(page, width);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoPageOverflow(page, 390);
    await page.screenshot({ path: path.join(SCREENSHOTS, "sponsors-mobile-dark.png") });
    await setTheme(page, false);
    await expect(page.locator("[data-record-title]")).toHaveText("One-off");
    await expect(page.locator(".crm-deal-head [data-record-company]")).toHaveText("Example Learning Lab");
    await expectPalette(page, false);
    await page.screenshot({ path: path.join(SCREENSHOTS, "sponsors-mobile-light.png") });

    const accessibility = await new AxeBuilder({ page }).include(".sponsor-crm-surface").analyze();
    expect(accessibility.violations.filter((item) => ["critical", "serious"].includes(item.impact))).toEqual([]);
    await context.close();
  });
});
