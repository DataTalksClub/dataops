import assert from "node:assert/strict";
import test from "node:test";

import { escapeHtml } from "../src/core/html.js";
import { groupByMonth, ledgerTableMarkup, pendingInvoiceEntry } from "../src/surfaces/finance/bookkeeping-ledger.js";
import { monthTotals } from "../src/surfaces/finance/bookkeeping-totals.js";
import { createBookkeepingReview } from "../src/surfaces/finance/bookkeeping-review.js";
import {
  carriedPeriods,
  createOpenInvoices,
  openInvoiceRows,
  openInvoicesMarkup,
  reversedPairIds,
} from "../src/surfaces/finance/bookkeeping-unpaid-invoices.js";

const A = "2044-03", B = "2044-04", LATER = "2044-06";
const draft = (id, date, extra = {}) => pendingInvoiceEntry({
  id, status: "pending", createdAt: `${date}T09:00:00.000Z`,
  fields: { counterparty: `Invented Host ${id}`, description: "Invented plan", transactionDate: date, amount: "8.00", currency: "EUR", ...extra },
});
const decided = (id, disposition) => ({ id: `invoice-draft:${id}`, kind: "invoice-draft", review: "reviewed", classified: true, disposition });
const decision = (kind, extra = {}) => ({ reportPeriod: A, kind, reason: "Invented reason", evidence: "Invented statement check", by: "invented-admin", at: `${B}-02T08:00:00.000Z`, ...extra });

const drafts = [
  draft("unpaid", `${A}-11`),
  draft("deferred", `${A}-12`),
  draft("waiting", `${A}-13`),
];
const reviewRows = [
  decided("unpaid", "verified-unpaid"),
  decided("deferred", "deferred"),
  { id: "invoice-draft:waiting", kind: "invoice-draft", review: "pending", classified: true },
];
const reviewOf = (id) => reviewRows.find((row) => row.id === id) || null;
const monthViews = [{ period: A, rows: [], invoiceDispositions: {
  "ledger:unpaid": decision("verified-unpaid"),
  "ledger:deferred": decision("deferred", { targetPeriod: LATER }),
} }];
const open = (lens, workingMonth, list = drafts) => openInvoiceRows({ drafts: list, reviewOf, monthViews, lens, workingMonth });
const fakeLedger = { addEventListener() {} };
const page = (lens, workingMonth, list = drafts) => createOpenInvoices({
  ledger: fakeLedger, cache: new Map([[A, monthViews[0]]]), getLens: () => lens, getDrafts: () => list,
  getWorkingMonth: () => workingMonth, reviewOf, render() {}, e: escapeHtml,
});

test("a draft recorded as not paid in its month is out of that month's table and Total; a draft awaiting review stays", () => {
  const posted = { id: "posted", transactionDate: `${A}-05`, counterparty: "Invented Posted", amount: "100.00", currency: "EUR", entryType: "expense", category: "Tools" };
  const rows = page(A, B).tableRows([posted, ...drafts]);
  assert.deepEqual(rows.map((entry) => entry.id), ["posted", "invoice-draft:waiting"]);
  const groups = groupByMonth(rows);
  assert.deepEqual(monthTotals(groups[0]), { rows: 2, unconverted: 0, net: -108, vat: 0 });
  const markup = ledgerTableMarkup({ groups, vocab: {}, reviewOf, e: escapeHtml });
  assert.match(markup, /data-pending-invoice="waiting"/);
  assert.doesNotMatch(markup, /data-pending-invoice="(unpaid|deferred)"|Unpaid|Deferred/);
  assert.deepEqual(open(A, B), [], "the month it was dated in does not list it either");
  assert.equal(page(A, B).markup(), "");
});

test("an unpaid invoice is listed once, under the month being worked on; a deferred one under the month it names", () => {
  assert.deepEqual(open(B, B).map((row) => [row.id, row.state, row.reason]), [["unpaid", "Not paid in March 2044", "Invented reason"]]);
  assert.deepEqual(open(LATER, B).map((row) => [row.id, row.state]), [["deferred", "Deferred to June 2044"]]);
  assert.deepEqual(open("2044-05", B), [], "a month between the two lists neither");
  // Once the named month has come or passed, the deferred invoice is carried like any other.
  assert.deepEqual(open("2044-07", "2044-07").map((row) => row.id), ["unpaid", "deferred"]);
  assert.deepEqual(open(LATER, "2044-07"), []);
  assert.deepEqual(open("2044", B), [], "only a month lists them");
});

test("a paid invoice is an ordinary row of the month it was paid in and leaves the open list", () => {
  // Verifying a draft posts it: the page no longer has it among its pending drafts.
  const paid = { id: "tx-paid", invoiceId: "unpaid", transactionDate: `${A}-11`, paidDate: `${B}-03`, counterparty: "Invented Host unpaid", amount: "8.00", currency: "EUR", entryType: "expense", category: "Tools" };
  const pending = drafts.filter((entry) => entry.invoiceDraftId !== "unpaid");
  assert.deepEqual(groupByMonth([paid]).map((group) => group.month), [B]);
  assert.deepEqual(open(B, B, pending), []);
  // A draft given a paid date before it is verified moves to that month as a draft to review.
  const moved = draft("unpaid", `${A}-11`, { paidDate: `${B}-03` });
  assert.equal(groupByMonth([moved])[0].month, B);
});

test("a charge and its full refund recorded as not paid are no debt: in no table and in no open list", () => {
  const pair = [
    draft("charge", `${A}-20`, { counterparty: "Invented Plans", amount: "100.00", currency: "USD" }),
    draft("refund", `${A}-20`, { counterparty: "Invented Plans", amount: "100.00", currency: "USD", subtype: "Refund" }),
    draft("other", `${A}-20`, { counterparty: "Invented Plans", amount: "40.00", currency: "USD" }),
  ];
  const rows = [decided("charge", "verified-unpaid"), decided("refund", "verified-unpaid"), decided("other", "verified-unpaid")];
  const of = (id) => rows.find((row) => row.id === id) || null;
  assert.deepEqual([...reversedPairIds(pair, of)].sort(), ["invoice-draft:charge", "invoice-draft:refund"]);
  assert.deepEqual(openInvoiceRows({ drafts: pair, reviewOf: of, monthViews: [], lens: B, workingMonth: B }).map((row) => row.id), ["other"]);
  // Without a recorded decision on both, the two are ordinary drafts to review.
  assert.equal(reversedPairIds(pair, (id) => (id === "invoice-draft:charge" ? of(id) : null)).size, 0);
});

test("the section is one closed disclosure with the count; each row opens its invoice and carries the recorded reason", () => {
  const markup = openInvoicesMarkup(open("2044-07", "2044-07"), { e: escapeHtml });
  assert.match(markup, /^<details class="dk-disclosure bk-unpaid" data-unpaid-invoices>/);
  assert.match(markup, /<span class="dk-disclosure__title">Invoices not paid yet<\/span><span class="dk-disclosure__meta">2 invoices<\/span>/);
  assert.equal((markup.match(/<li class="bk-unpaid__row row-click"/g) || []).length, 2);
  assert.match(markup, /href="\/bookkeeping\/invoices\/unpaid" data-open-invoice-review="unpaid"/);
  assert.match(markup, /<span class="bk-unpaid__amount bk-amount--negative">−€8\.00<\/span>\s*<span class="bk-unpaid__state">Not paid in March 2044<\/span>/);
  assert.match(markup, /<span class="bk-unpaid__reason" title="Invented reason\nEvidence: Invented statement check">Invented reason<\/span>/);
  assert.match(openInvoicesMarkup(open(B, B), { open: true, e: escapeHtml }), /^<details class="dk-disclosure bk-unpaid" open data-unpaid-invoices>[\s\S]*>1 invoice</);
  assert.equal(openInvoicesMarkup([], { e: escapeHtml }), "");
});

test("only the current month or a later one reads the earlier months of pending drafts, after its own state", async () => {
  assert.deepEqual(carriedPeriods(drafts, B, B), [A]);
  assert.deepEqual(carriedPeriods(drafts, A, B), [], "an earlier month carries nothing");
  assert.deepEqual(carriedPeriods(drafts, "2044", B), []);
  const requests = [];
  let renders = 0;
  const review = createBookkeepingReview({
    workApiUrl: (path) => path, getLens: () => B, onChange: () => { renders += 1; }, getEarlierPeriods: () => [A],
    request: async (url) => {
      requests.push(url);
      return url.includes("periods=") ? { items: [{ period: A, rows: reviewRows }] } : { period: B, rows: [] };
    },
  });
  await review.refresh();
  assert.deepEqual(requests, [`/api/bookkeeping/review?period=${B}`, `/api/bookkeeping/review?periods=${A}`]);
  assert.equal(renders, 2);
  assert.equal(review.rowOf("invoice-draft:unpaid").disposition, "verified-unpaid");
  assert.equal(review.stateFor(B).period, B);
});
