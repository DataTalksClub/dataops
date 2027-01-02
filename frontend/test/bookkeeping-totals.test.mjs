import assert from "node:assert/strict";
import { test } from "node:test";
import { escapeHtml } from "../src/core/html.js";
import { monthTableMarkup, formatEur } from "../src/surfaces/finance/overview.js";
import { createBookkeepingFinance } from "../src/surfaces/finance/bookkeeping-vat.js";
import { monthTotalsRowMarkup } from "../src/surfaces/finance/bookkeeping-totals.js";
import { formatAmount } from "../src/surfaces/finance/bookkeeping-format.js";

test("year table and ledger footer share booked EUR after credits and VAT across months", async () => {
  const months = [10, 11, 12].map((n) => ({
    month: `2043-${n}`, incomeNetOfVat: 110 + n, expensesNetOfVat: n - 11.25,
    netProfitExVat: 121.25, operatingExpenses: n + 4, inputVat: 15.25,
  }));
  const summary = { months, period: { label: "2043" }, totals: {} };
  const finance = createBookkeepingFinance({ getLens: () => "2043", loadYear: async () => summary, refresh() {} });
  await finance.ensure();
  const year = monthTableMarkup(summary, escapeHtml);
  for (const row of months) {
    const footer = monthTotalsRowMarkup(row.month, finance.totalsForMonth(row.month), escapeHtml);
    for (const key of ["incomeNetOfVat", "expensesNetOfVat", "netProfitExVat"]) {
      assert.ok(year.includes(formatEur(row[key], { sign: key === "netProfitExVat" })));
      assert.ok(footer.includes(formatAmount(row[key])));
    }
  }
  finance.invalidate();
  assert.match(monthTotalsRowMarkup("2043-12", finance.totalsForMonth("2043-12"), escapeHtml), /Totals unavailable/);
});

test("Finance statement fees appear exactly once with or without a reconcile projection", async () => {
  const { monthlyLedgerEntries } = await import("../src/surfaces/finance/bookkeeping-vat.js");
  const fee = { id: "fee", bankKey: "key", date: "2043-12-01", month: "2043-12", line: "operating", eur: 2 };
  const index = new Map([["fee", fee], ["bank-only:key", fee]]);
  const rows = monthlyLedgerEntries([], fee.month, index);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reconciliationOnly, true);
  assert.deepEqual(monthlyLedgerEntries(rows, fee.month, index), rows);
  assert.deepEqual(monthlyLedgerEntries([], "2043-11", index), []);
});
