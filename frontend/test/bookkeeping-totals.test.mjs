import assert from "node:assert/strict";
import { test } from "node:test";

import { groupByMonth, ledgerTableMarkup, pendingInvoiceEntry } from "../src/surfaces/finance/bookkeeping-ledger.js";
import { excludedRowsText, monthTotals, monthTotalsRowMarkup } from "../src/surfaces/finance/bookkeeping-totals.js";
import { escapeHtml } from "../src/core/html.js";

const base = { transactionDate: "2026-07-10", currency: "EUR" };
const income = (id, amount, extra = {}) => ({ ...base, id, amount, entryType: "income", counterparty: `Synthetic Client ${id}`, ...extra });
const expense = (id, amount, extra = {}) => ({ ...base, id, amount, entryType: "expense", counterparty: `Synthetic Vendor ${id}`, ...extra });
const draft = (id, fields) => pendingInvoiceEntry({
  id, status: "pending", source: { artifactId: `artifact-${id}` },
  fields: { transactionDate: "2026-07-12", counterparty: `Synthetic Draft ${id}`, currency: "EUR", ...fields },
});

// Synthetic month: VAT on income and on expenses, a VAT-free bank fee, two
// pending drafts (one without EUR), two posted foreign rows without EUR and
// a statement line still waiting for its receipt.
const rows = [
  income("in-vat", "1190.00"),
  income("in-plain", "500.00"),
  expense("out-vat", "119.00"),
  expense("out-plain", "40.00"),
  { ...expense("fee", "2.50"), reconciliationOnly: true, bankKey: "bank-fee-1", reconciliationLabel: "Bank fee", reconciliationState: "confirmed" },
  draft("draft-eur", { amount: "238.00", vatAmount: "38.00" }),
  draft("draft-usd", { amount: "25.00", currency: "USD" }),
  income("in-usd", "300.00", { currency: "USD" }),
  expense("out-usd", "45.50", { currency: "USD" }),
  { ...expense("receipt", "12.00"), reconciliationOnly: true, missingReceipt: true, bankKey: "bank-receipt-1", statementRef: "Synthetic Bank" },
];
const finance = new Map([
  ["in-vat", { vatEur: 190 }],
  ["out-vat", { vatEur: "19.00" }],
]);
const group = () => groupByMonth(rows)[0];
const text = (markup) => markup.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

test("month totals count posted EUR rows only and keep the excluded rows as separate sums", () => {
  const totals = monthTotals(group(), finance);
  assert.equal(totals.rows, 10);
  assert.equal(totals.counted, 5);
  assert.equal(totals.net, 1000 + 500 - 100 - 40 - 2.5);
  assert.equal(totals.vat, 209, "the VAT column total adds income and expense VAT as displayed");
  assert.equal(totals.vatOnIncome, 190);
  assert.equal(totals.vatOnExpenses, 19);
  assert.equal(totals.moneyIn, 1690);
  assert.equal(totals.moneyOut, 161.5);
  assert.equal(totals.cashTotal, 1528.5);
  assert.deepEqual(totals.pending, { count: 2, net: -238, unconverted: 1 });
  assert.deepEqual(totals.awaitingReceipt, { count: 1, net: -12, unconverted: 0 });
  assert.deepEqual(totals.unconverted, { count: 2, amounts: ["+$300.00", "−$45.50"] });
  assert.equal(totals.unallocated, 0);
});

test("net, VAT on income and VAT on expenses derive the cash total to the cent", () => {
  const totals = monthTotals(group(), finance);
  const derived = Math.round((totals.net + totals.vatOnIncome - totals.vatOnExpenses - totals.supplierCredits.net + totals.unallocated) * 100) / 100;
  assert.equal(derived, totals.cashTotal);
  assert.ok(totals.cashTotal < totals.net + totals.vatOnIncome, "expense VAT is why cash can be below net");
});

test("the footer says in words which rows are left out and what they amount to", () => {
  assert.deepEqual(excludedRowsText(monthTotals(group(), finance)), [
    "2 pending review rows −€238.00, 1 more without EUR value",
    "1 statement line awaiting a receipt −€12.00",
    "2 rows without EUR value: +$300.00, −$45.50",
  ]);
  assert.deepEqual(excludedRowsText(monthTotals(groupByMonth([draft("only-usd", { amount: "9.00", currency: "USD" })])[0])), [
    "1 pending review row without EUR value",
  ]);
  const many = Array.from({ length: 6 }, (_, index) => expense(`usd-${index}`, `${index + 1}.00`, { currency: "USD" }));
  assert.deepEqual(excludedRowsText(monthTotals(groupByMonth(many)[0])), [
    "6 rows without EUR value: −$1.00, −$2.00, −$3.00, −$4.00 and 2 more",
  ]);
});

test("the rendered footer lets a reader reconcile net, VAT and cash with the rows", () => {
  const markup = ledgerTableMarkup({ groups: [group()], vocab: {}, e: escapeHtml, financeEntriesById: finance, hideGroupHead: true });
  const columnTotals = text(markup.match(/<tr class="bk-month__column-totals">[\s\S]*?<\/tr>/)[0]);
  const footer = markup.match(/<tr class="bk-month__totals-row">[\s\S]*?<\/tr>/)[0];
  assert.equal(columnTotals, "Total 5 of 10 rows €1,357.50 €209.00");
  assert.equal(text(footer.match(/<div class="bk-month__totals-line" data-totals-cash>[\s\S]*?<\/div>/)[0]),
    "Cash incl. VAT Money in €1,690.00 − Money out €161.50 = Grand total €1,528.50");
  assert.equal(text(footer.match(/<div class="bk-month__totals-line" data-totals-derivation>[\s\S]*?<\/div>/)[0]),
    "Net to cash Net €1,357.50 + VAT on income €190.00 − VAT on expenses €19.00 = Grand total €1,528.50");
  assert.equal(text(footer.match(/<div class="bk-month__totals-line" data-totals-excluded>[\s\S]*?<\/div>/)[0]),
    "Not counted 2 pending review rows −€238.00, 1 more without EUR value 1 statement line awaiting a receipt −€12.00"
    + " 2 rows without EUR value: +$300.00, −$45.50");
});

test("a month where every row counts and nothing carries VAT keeps a one-line footer", () => {
  const plain = groupByMonth([income("a", "100.00"), expense("b", "30.00")])[0];
  const markup = monthTotalsRowMarkup(plain, new Map(), escapeHtml);
  assert.doesNotMatch(markup, /data-totals-derivation|data-totals-excluded|bk-month__totals-count/);
  assert.match(text(markup), /^Total €70\.00 €0\.00 Cash incl\. VAT Money in €100\.00 − Money out €30\.00 = Grand total €70\.00$/);
});

test("supplier refunds stay in the Net column and are named in the derivation, not in cash", () => {
  const refund = expense("refund", "24.00", { subtype: "Refund" });
  const month = groupByMonth([income("a", "100.00"), expense("b", "30.00"), refund])[0];
  const totals = monthTotals(month, new Map([["refund", { vatEur: 4 }]]));
  assert.equal(totals.net, 90);
  assert.equal(totals.cashTotal, 70);
  assert.deepEqual(totals.supplierCredits, { count: 1, net: 20 });
  const markup = monthTotalsRowMarkup(month, new Map([["refund", { vatEur: 4 }]]), escapeHtml);
  assert.match(text(markup), /Net to cash Net €90\.00 − Supplier refunds €20\.00 = Grand total €70\.00/);
});

test("a payment whose invoice rows do not add up to it shows the difference instead of hiding it", () => {
  const payment = expense("payment", "100.00", { allocations: [
    { amount: "60.00", currency: "EUR", vatAmount: "10.00", vatCurrency: "EUR" },
    { amount: "30.00", currency: "EUR" },
  ] });
  const month = groupByMonth([payment])[0];
  const totals = monthTotals(month);
  assert.equal(totals.rows, 2);
  assert.equal(totals.moneyOut, 100, "cash counts the payment once");
  assert.equal(totals.net, -80);
  assert.equal(totals.unallocated, -10);
  assert.match(text(monthTotalsRowMarkup(month, new Map(), escapeHtml)),
    /Net -€80\.00 \+ VAT on income €0\.00 − VAT on expenses €10\.00 \+ Not split into invoice rows -€10\.00 = Grand total -€100\.00/);
});
