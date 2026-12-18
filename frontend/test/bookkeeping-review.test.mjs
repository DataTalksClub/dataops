import assert from "node:assert/strict";
import test from "node:test";

import { escapeHtml } from "../src/core/html.js";
import { groupByMonth, ledgerTableMarkup, pendingInvoiceEntry } from "../src/surfaces/finance/bookkeeping-ledger.js";
import { mountBookkeepingNavigation } from "../src/surfaces/finance/bookkeeping-navigation.js";
import {
  createBookkeepingReview,
  markableRowIds,
  mountBookkeepingReviewActions,
  notReadyMessage,
  notReadyReasons,
  reviewBarMarkup,
  reviewPeriodsFor,
} from "../src/surfaces/finance/bookkeeping-review.js";
import { transactionRecordMarkup } from "../src/surfaces/finance/bookkeeping-transaction-record.js";

const period = "2044-03";
const tx = (id, extra = {}) => ({
  id, transactionDate: `${period}-05`, counterparty: `Invented ${id}`, description: "Invented service",
  amount: "10.00", currency: "EUR", entryType: "expense", subtype: "", category: "Tools", ...extra,
});
const reviewRow = (id, extra = {}) => ({ id, kind: "transaction", date: `${period}-05`, review: "pending", classified: true, ...extra });
const stateOf = (rows) => {
  const pending = rows.filter((row) => row.review === "pending").length;
  const unclassified = rows.filter((row) => row.classified === false).length;
  return { period, rows, pending, unclassified, ready: pending === 0 && unclassified === 0 };
};
const table = (entries, rows) => ledgerTableMarkup({
  groups: groupByMonth(entries), vocab: { subtype: ["Subscription"], category: ["Tools"] },
  reviewOf: (id) => rows.find((row) => row.id === id) || null, e: escapeHtml,
});
const rowOf = (markup, id) => markup.match(new RegExp(`<tr class="[^"]*"\\s+data-tx="${id}"[\\s\\S]*?</tr>`))?.[0] || "";

const reviewCell = (row) => row.match(/<td class="bk-col-review">([\s\S]*?)<\/td>/)?.[1];

test("the Review column: a ring that marks a pending posted row, a check on a reviewed one, nothing on an exempt one", () => {
  const markup = table([tx("waiting"), tx("done"), tx("tax", { category: "Taxes" })], [
    reviewRow("waiting"),
    reviewRow("done", { review: "reviewed", reviewedAt: "2044-04-01T08:00:00.000Z", reviewedBy: "invented-admin" }),
    reviewRow("tax", { review: "exempt" }),
  ]);
  const waiting = rowOf(markup, "waiting");
  assert.match(waiting, /class="bk-row is-pending-review"/);
  assert.match(reviewCell(waiting), /^<button type="button" class="dk-icon-button dk-icon-button--sm bk-review-mark" data-review-state="pending" data-mark-reviewed="waiting"\s+aria-label="Mark Invented waiting reviewed" title="Mark reviewed"><svg/);
  assert.doesNotMatch(waiting, /Pending review|dk-badge/, "the default state is a ring, never a chip");
  const done = rowOf(markup, "done");
  assert.match(done, /class="bk-row"/);
  assert.match(reviewCell(done), /^<span class="bk-review-glyph bk-review-glyph--reviewed" data-review-state="reviewed" role="img"\s+aria-label="Reviewed" title="Reviewed 1 Apr 2044"><svg/);
  assert.doesNotMatch(done, /data-mark-reviewed|<circle/, "a reviewed row has a check and no ring");
  const tax = rowOf(markup, "tax");
  assert.match(tax, /class="bk-row"/);
  assert.equal(reviewCell(tax), "", "a row that needs no review says nothing");
  // Every row has the cell in the same place, the last one, and the head names it.
  for (const id of ["waiting", "done", "tax"]) assert.match(rowOf(markup, id), /<td class="bk-col-review">[\s\S]*?<\/td>\s*<\/tr>$/, id);
  assert.match(markup, /<th scope="col" class="bk-col-review">Review<\/th>\s*<\/tr>/);
  assert.match(markup, /<td colspan="4" class="bk-month__totals-spacer"><\/td>\s*<td class="bk-col-review"><\/td>\s*<\/tr>/, "the Total row keeps the column");
});

test("a table with a sponsor payment keeps room for the Deal link on every row", () => {
  const deal = tx("deal", { entryType: "income", sponsorDealId: "deal-invented" });
  assert.match(table([tx("plain"), deal], []), /<table class="bk-table bk-table--deals">/);
  assert.match(table([tx("plain")], []), /<table class="bk-table">/);
});

test("an expense without a category is the only row marked unclassified: a blank Type alone is not", () => {
  const markup = table([tx("blank", { category: "" }), tx("typeless"), tx("income", { entryType: "income", category: "" })], [
    reviewRow("blank", { review: "reviewed", classified: false }),
    reviewRow("typeless", { review: "reviewed" }),
    reviewRow("income", { review: "reviewed" }),
  ]);
  const blank = rowOf(markup, "blank");
  assert.match(blank, /class="bk-row is-uncategorised"/);
  assert.match(blank, /class="bk-inline-select bk-inline-select--missing" data-inline-field="category"[^>]*>\s*<option value="" selected>Set category<\/option>/);
  assert.match(blank, /class="bk-inline-select" data-inline-field="subtype"[^>]*>\s*<option value="" selected>–<\/option>/, "Type keeps its plain dash");
  assert.match(blank, /data-review-chip="unclassified">No category</, "the phone layout hides the Category column, so the row says it");
  assert.doesNotMatch(blank, /Pending review|data-mark-reviewed/);
  for (const id of ["typeless", "income"]) {
    assert.match(rowOf(markup, id), /class="bk-row"/, id);
    assert.doesNotMatch(rowOf(markup, id), /Set category|No category/, id);
  }
});

test("an invoice draft says Draft in the Review column and has no mark", () => {
  const draft = (id, date) => pendingInvoiceEntry({ id, status: "pending", createdAt: `${date}T09:00:00.000Z`,
    fields: { counterparty: `Invented Host ${id}`, transactionDate: date, amount: "8.00", currency: "EUR" } });
  const entries = [draft("d-open", `${period}-10`), draft("d-unknown", `${period}-13`)];
  const markup = table(entries, [
    reviewRow("invoice-draft:d-open", { kind: "invoice-draft", needs: "Verify and publish the invoice; it still lacks paid date" }),
  ]);
  const row = (id) => markup.match(new RegExp(`<tr class="[^"]*"\\s+data-pending-invoice="${id}"[\\s\\S]*?</tr>`))[0];
  for (const id of ["d-open", "d-unknown"]) {
    assert.match(row(id), /is-pending-review/, "a draft the state does not cover is pending by nature");
    assert.match(reviewCell(row(id)), /^<span class="dk-badge bk-review-label" data-review-state="draft"[^>]*>Draft<\/span><span class="bk-review-glyph bk-review-glyph--draft" aria-hidden="true"><svg[\s\S]*<\/svg><\/span>$/, id);
    assert.match(row(id), /class="dk-badge bk-review-label bk-review-chip" data-review-chip="draft">Draft</, "a phone row says it under the name");
  }
  assert.doesNotMatch(markup, /data-mark-reviewed/, "a draft is reviewed by verifying it, never from the table");
});

test("a split payment shows its review once and marks only the invoice rows that resolve to no category", () => {
  const split = tx("split", { category: "", allocations: [
    { documentId: "d1", counterparty: "Invented Part A", description: "First", amount: "4.00", currency: "EUR", category: "Tools" },
    { documentId: "d2", counterparty: "Invented Part B", description: "Second", amount: "6.00", currency: "EUR" },
  ] });
  const markup = table([split], [reviewRow("split", { classified: false })]);
  const rows = markup.match(/<tr class="bk-row bk-row--allocation-child[\s\S]*?<\/tr>/g);
  assert.equal(rows.length, 2);
  assert.match(rows[0], /is-pending-review"/);
  assert.match(reviewCell(rows[0]), /data-mark-reviewed="split"/);
  assert.equal(reviewCell(rows[1]), "", "the payment's review is said once, on its first invoice row");
  assert.doesNotMatch(rows[0], /No category|is-uncategorised/);
  assert.match(rows[1], /bk-row--allocation-child is-uncategorised"/);
  assert.match(rows[1], /<span class="bk-class-missing">No category<\/span>/);
  assert.doesNotMatch(rows[1], /data-mark-reviewed|data-review-state/);
});

test("a statement line awaiting its receipt shows the pending ring without a mark", () => {
  const line = { transactionDate: `${period}-09`, amount: "12", currency: "EUR", entryType: "expense", counterparty: "Invented Shop",
    description: "Card payment", reconciliationOnly: true, missingReceipt: true, bankKey: "bank-9", statementRef: "Invented Bank" };
  const markup = table([line], [reviewRow("statement:bank-9", { kind: "statement-line", needs: "Attach its receipt" })]);
  assert.match(markup, /class="bk-row bk-row--statement-only is-pending-review" data-bank-only="bank-9"/);
  assert.match(markup, /Missing receipt or invoice/);
  assert.match(markup, /<td class="bk-col-review"><span class="bk-review-glyph" data-review-state="pending" role="img"\s+aria-label="Pending review: Attach its receipt" title="Attach its receipt"><svg/);
  assert.doesNotMatch(markup, /data-mark-reviewed|dk-badge/);
});

test("the month line says what is left, offers the rows and one explicit bulk step, and disappears when the month is ready", () => {
  const state = stateOf([
    reviewRow("a"), reviewRow("b", { classified: false }),
    reviewRow("invoice-draft:x", { kind: "invoice-draft" }), reviewRow("c", { review: "reviewed", classified: false }),
    reviewRow("tax", { review: "exempt" }),
  ]);
  assert.equal(notReadyReasons(state), "3 rows pending review, 2 rows without a category");
  assert.equal(notReadyMessage(state), "March 2044 cannot be exported yet: 3 rows pending review, 2 rows without a category.");
  assert.equal(notReadyReasons({ pending: 1, unclassified: 0 }), "1 row pending review");
  assert.equal(notReadyReasons({ pending: 0, unclassified: 1 }), "1 row without a category");
  assert.deepEqual(markableRowIds(state), ["a", "b"]);
  const bar = reviewBarMarkup(state, escapeHtml);
  assert.match(bar, /<strong>Not ready to export<\/strong>3 rows pending review, 2 rows without a category/);
  assert.match(bar, /data-review-show>Show rows</);
  assert.match(bar, /data-review-mark-all>Mark 2 rows reviewed</);
  assert.doesNotMatch(reviewBarMarkup(stateOf([reviewRow("invoice-draft:x", { kind: "invoice-draft" })]), escapeHtml), /data-review-mark-all/,
    "nothing to mark when every pending row needs something first");
  assert.equal(reviewBarMarkup(stateOf([reviewRow("a", { review: "reviewed" })]), escapeHtml), "");
  assert.equal(reviewBarMarkup(null, escapeHtml), "");
});

test("a month lens reads its month, a year its twelve months, and all records none", () => {
  assert.deepEqual(reviewPeriodsFor("2044-03"), ["2044-03"]);
  assert.deepEqual(reviewPeriodsFor("2044").slice(0, 2).concat(reviewPeriodsFor("2044").at(-1)), ["2044-01", "2044-02", "2044-12"]);
  assert.deepEqual(reviewPeriodsFor("all"), []);
});

function reviewHarness(initial) {
  const calls = [];
  let state = initial;
  let lens = period;
  const request = async (url, options = {}) => {
    calls.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
    if (options.method === "POST") {
      const reviewed = url.endsWith("/mark");
      const ids = JSON.parse(options.body).ids;
      state = stateOf(state.rows.map((row) => ids.includes(row.id) ? { ...row, review: reviewed ? "reviewed" : "pending" } : row));
      return { period, changed: ids.length, state };
    }
    return url.includes("periods=") ? { items: [state] } : state;
  };
  let changes = 0;
  const review = createBookkeepingReview({ request, workApiUrl: (path) => path, getLens: () => lens, onChange: () => { changes += 1; } });
  return { review, calls, changes: () => changes, setLens: (next) => { lens = next; } };
}

test("the review state is read for the lens and replaced by what a mark or an undo returns", async () => {
  const harness = reviewHarness(stateOf([reviewRow("a"), reviewRow("b")]));
  await harness.review.refresh();
  assert.deepEqual(harness.calls.map((call) => call.url), [`/api/bookkeeping/review?period=${period}`]);
  assert.equal(harness.review.stateFor(period).pending, 2);
  assert.equal(harness.review.rowOf("a").review, "pending");
  assert.equal(harness.review.periodOf("b"), period);
  await harness.review.mark(period, ["a"]);
  assert.deepEqual(harness.calls.at(-1), { url: "/api/bookkeeping/review/mark", method: "POST", body: { period, ids: ["a"] } });
  assert.equal(harness.review.rowOf("a").review, "reviewed");
  await harness.review.undo(period, ["a"]);
  assert.equal(harness.calls.at(-1).url, "/api/bookkeeping/review/undo");
  assert.equal(harness.review.stateFor(period).pending, 2);
  assert.equal(harness.changes(), 3);
  harness.setLens("2044");
  await harness.review.refresh();
  assert.match(harness.calls.at(-1).url, /\?periods=2044-01%2C2044-02/);
  harness.setLens("all");
  await harness.review.refresh();
  assert.equal(harness.review.rowOf("a"), null, "all records carries no review marks");
});

function actionsHarness(state, { confirmAnswer = true } = {}) {
  const harness = reviewHarness(state);
  const handlers = [];
  const focus = [];
  const firstRow = { scrollIntoView: () => focus.push("scrolled"), querySelector: () => ({ focus: () => focus.push("focused") }) };
  const ledger = { dataset: {}, contains: () => true, querySelector: () => firstRow };
  const surface = { addEventListener: (_type, handler) => handlers.push(handler) };
  const status = { textContent: "", innerHTML: "" };
  const confirmations = [];
  let shown = 0;
  const actions = mountBookkeepingReviewActions({
    surface, ledger, status, review: harness.review, getLens: () => period, escapeHtml,
    showLedger: () => { shown += 1; },
    safeAction: async (action) => { await action(); },
    confirm: async (options) => { confirmations.push(options); return confirmAnswer; },
    documentRef: {},
  });
  const click = async (selector, dataset = {}) => {
    const element = { dataset, disabled: false };
    handlers.forEach((handler) => handler({ target: { closest: (query) => query.split(",").map((part) => part.trim()).includes(selector) ? element : null } }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    return element;
  };
  return { ...harness, actions, click, status, ledger, confirmations, focus, shown: () => shown };
}

test("the row's mark records one row; the bulk step asks first and sends exactly the rows that need nothing else", async () => {
  const harness = actionsHarness(stateOf([reviewRow("a"), reviewRow("b"), reviewRow("invoice-draft:x", { kind: "invoice-draft" })]));
  await harness.review.refresh();
  await harness.click("[data-mark-reviewed]", { markReviewed: "a" });
  assert.deepEqual(harness.calls.at(-1).body, { period, ids: ["a"] });
  assert.equal(harness.status.textContent, "Marked reviewed.");

  await harness.click("[data-review-mark-all]");
  assert.equal(harness.confirmations.length, 1);
  assert.equal(harness.confirmations[0].title, "Mark 1 row reviewed?");
  assert.equal(harness.confirmations[0].message,
    "This records that you checked this row of March 2044. 1 more row needs something first (an invoice to verify or a receipt to attach) and stays pending.");
  assert.equal(harness.confirmations[0].confirmVariant, "primary");
  assert.deepEqual(harness.calls.at(-1).body, { period, ids: ["b"] });

  const declined = actionsHarness(stateOf([reviewRow("a")]), { confirmAnswer: false });
  await declined.review.refresh();
  await declined.click("[data-review-mark-all]");
  assert.equal(declined.calls.filter((call) => call.method === "POST").length, 0, "declining writes nothing");
});

test("a refused export names the reasons and offers the rows; Show them brings them into view", async () => {
  const harness = actionsHarness(stateOf([reviewRow("a")]));
  harness.actions.refuseExport("March 2044 cannot be exported yet: 1 row pending review.");
  assert.equal(harness.status.innerHTML,
    'March 2044 cannot be exported yet: 1 row pending review. <button type="button" class="bk-status__action" data-review-show>Show them</button>');
  await harness.click("[data-review-show]");
  assert.equal(harness.shown(), 1, "a secondary view steps back to the transaction list");
  assert.equal(harness.ledger.dataset.reviewFocus, "");
  assert.deepEqual(harness.focus, ["scrolled", "focused"]);
});

function navigationHarness({ lens = period, reviewState, loadAccountantReport }) {
  const handlers = new Map();
  const status = { textContent: "" };
  const toolbar = { querySelector: () => ({ textContent: "" }), querySelectorAll: () => [] };
  const surface = {
    querySelector: (selector) => selector === "[data-period-toolbar]" ? toolbar : { addEventListener: (_event, handler) => handlers.set(selector, handler) },
    addEventListener() {},
  };
  const refusals = [];
  let refreshed = 0;
  let downloads = 0;
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    createElement: () => { downloads += 1; return { click() {}, set href(_value) {}, set download(_value) {} }; },
    body: { append() {}, removeChild() {} },
  } });
  mountBookkeepingNavigation({
    surface, status, setLens: () => {}, getLens: () => lens, getEntries: () => [], lensEntries: () => [tx("a")],
    loadAccountantReport, getReviewState: () => reviewState, refreshReview: () => { refreshed += 1; },
    refuseExport: (message) => refusals.push(message),
  });
  const restore = () => {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument); else delete globalThis.document;
  };
  return { handlers, status, refusals, refreshed: () => refreshed, downloads: () => downloads, restore };
}

test("every export control answers a month that is not ready with the same refusal and produces nothing", async () => {
  const message = "March 2044 cannot be exported yet: 1 row pending review, 1 row without a category.";
  const reviewState = stateOf([reviewRow("a", { classified: false })]);
  const calls = [];
  const harness = navigationHarness({ reviewState, loadAccountantReport: async (reportPeriod, format) => {
    calls.push(format);
    throw Object.assign(new Error(message), { payload: { error: message, code: "month_not_ready", reportPeriod, reasons: [], rows: [] } });
  } });
  try {
    await harness.handlers.get("[data-export-report-csv]")();
    await harness.handlers.get("[data-copy-report]")();
    harness.handlers.get("[data-export-full-csv]")();
    assert.deepEqual(calls, ["csv", "tsv"], "the accountant outputs are asked of the server, which refuses");
    assert.deepEqual(harness.refusals, [message, message, message]);
    assert.equal(harness.refreshed(), 2, "a server refusal re-reads the review state");
    assert.equal(harness.downloads(), 0);
    assert.equal(harness.status.textContent, "");
  } finally { harness.restore(); }
});

test("a year or all-records full export is the working ledger and is not held back", () => {
  const harness = navigationHarness({ lens: "2044", reviewState: null, loadAccountantReport: async () => assert.fail("not asked") });
  try {
    harness.handlers.get("[data-export-full-csv]")();
    assert.deepEqual(harness.refusals, []);
    assert.match(harness.status.textContent, /Exported full CSV \(datatalksclub-2044-full\.csv\)/);
  } finally { harness.restore(); }
});

const record = (review, extra = {}) => transactionRecordMarkup({
  transaction: tx("rec"), invoices: [{ id: "doc-1", originalFilename: "invented.pdf" }], review,
  statementLink: { statementId: "s", accountLabel: "Invented Bank" }, escape: escapeHtml, formatAmount: (value) => `€${value}`, ...extra,
});

test("the transaction record offers the mark as its next step once nothing else is open, and in its head while a step is", () => {
  const settled = record(reviewRow("rec"));
  assert.match(settled, /Check it against the PDF, then mark it reviewed/);
  assert.equal((settled.match(/data-mark-reviewed/g) || []).length, 1, "the control is said once");
  assert.match(settled, /class="dk-button dk-button--primary"[^>]*data-mark-reviewed/);
  assert.match(settled, /<span class="dk-badge dk-badge--info" data-tx-state="pending">Pending review<\/span>/);

  const open = record(reviewRow("rec"), { invoices: [], statementLink: null });
  assert.match(open, /Attach the invoice/);
  assert.equal((open.match(/data-mark-reviewed/g) || []).length, 1);
  assert.match(open, /class="dk-button dk-button--secondary"[^>]*data-mark-reviewed/, "the mark waits in the head as a secondary action");
  assert.doesNotMatch(open, /mark it reviewed/);
});

test("a reviewed record says so and when, offers the way back in its menu, and an exempt one says nothing", () => {
  const reviewed = record(reviewRow("rec", { review: "reviewed", reviewedAt: "2044-04-02T08:00:00.000Z", reviewedBy: "invented-admin" }));
  assert.match(reviewed, /<span class="dk-badge dk-badge--success" data-tx-state="reviewed">Reviewed<\/span>/);
  assert.match(reviewed, /<dt>Reviewed on<\/dt><dd>2 Apr 2044<\/dd>/);
  assert.match(reviewed, /data-unmark-reviewed[^>]*>Set back to pending review</);
  assert.match(reviewed, /Nothing left to do/);
  assert.doesNotMatch(reviewed, /data-mark-reviewed/);

  for (const markup of [record(reviewRow("rec", { review: "exempt" })), record(null)]) {
    assert.doesNotMatch(markup, /data-mark-reviewed|data-unmark-reviewed|Reviewed|Pending review/);
    assert.match(markup, /data-tx-state="posted">Posted</);
  }
});
