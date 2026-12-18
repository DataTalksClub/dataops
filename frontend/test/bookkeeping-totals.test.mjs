import assert from "node:assert/strict";
import { test } from "node:test";

import { groupByMonth, ledgerTableMarkup, pendingInvoiceEntry } from "../src/surfaces/finance/bookkeeping-ledger.js";
import { monthTotals, monthTotalsRowMarkup } from "../src/surfaces/finance/bookkeeping-totals.js";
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

test("the Total row counts every row on screen: posted, pending review and awaiting a receipt", () => {
  // No rate is known for USD in this month, so only the three USD rows are missing.
  const totals = monthTotals(group(), finance);
  assert.equal(totals.rows, 10);
  assert.equal(totals.unconverted, 3);
  // 1000 + 500 - 100 - 40 - 2.50 posted, -200 pending draft (238 less 38 VAT), -12 awaiting a receipt.
  assert.equal(totals.net, 1145.5);
  assert.equal(totals.vat, 190 + 19 + 38);
});

test("a foreign row counts at the rate Finance converted it with, or at the nearest known rate", () => {
  const withRates = new Map([
    ...finance,
    // Finance converted this posted row itself.
    ["in-usd", { currency: "USD", eur: 250, rate: 1.2, rateDate: "2026-07-10" }],
  ]);
  const totals = monthTotals(group(), withRates);
  assert.equal(totals.unconverted, 0, "the other USD rows use the month's known USD rate");
  // +250.00 converted by Finance; -45.50 / 1.2 = -37.92; pending -25.00 / 1.2 = -20.83.
  assert.equal(totals.net, Math.round((1145.5 + 250 - 37.92 - 20.83) * 100) / 100);
});

test("a row's booked EUR amount gives the rate for other rows in its currency", () => {
  const booked = groupByMonth([
    income("booked", "110.00", { currency: "USD", amountEur: "100.00" }),
    expense("plain", "55.00", { currency: "USD" }),
  ])[0];
  const totals = monthTotals(booked);
  assert.equal(totals.unconverted, 0);
  assert.equal(totals.net, 50);
});

test("the footer is one Total row: no cash line, no derivation, no list of excluded rows", () => {
  const markup = monthTotalsRowMarkup(group(), finance, escapeHtml);
  assert.equal((markup.match(/<tr/g) || []).length, 1);
  assert.equal(text(markup), "Total net 3 rows without a EUR rate €1,145.50 VAT €247.00");
  assert.doesNotMatch(markup, /Cash incl|Money in|Money out|Grand total|Net to cash|Not counted|of 10 rows/);
});

test("a month in which every row converts shows only the two totals", () => {
  const plain = groupByMonth([income("a", "100.00"), expense("b", "30.00")])[0];
  assert.equal(text(monthTotalsRowMarkup(plain, new Map(), escapeHtml)), "Total net €70.00 VAT €0.00");
});

test("a pending invoice shows and counts its net amount, VAT apart", () => {
  const pending = groupByMonth([draft("draft-only", { amount: "119.00", vatAmount: "19.00" })])[0];
  const totals = monthTotals(pending);
  assert.equal(totals.net, -100);
  assert.equal(totals.vat, 19);
  const table = ledgerTableMarkup({ groups: [pending], vocab: {}, e: escapeHtml });
  assert.match(table, /bk-col-eur bk-amount--negative">−€100\.00<\/td>/, "the row's Net cell is net of VAT like every other row");
});
