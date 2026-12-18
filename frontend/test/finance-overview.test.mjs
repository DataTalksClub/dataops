import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import {
  activateFinanceMonthlyRow, bookkeepingMonthUrl, cashChartMarkup, chartSlots, formatEur, isEmptyYear, isFinishedYear,
  monthTableMarkup, overviewMarkup, periodControlsMarkup, periodFromParams,
  profitChartMarkup, shownMonths, statusLine, taxEstimateMarkup, upcomingMarkup, vatMarkup,
} from "../src/surfaces/finance/overview.js";
import { escapeHtml as e } from "../src/core/html.js";
const totals = (fields) => ({
  moneyIn: 0, moneyOut: 0, net: 0, operatingIncome: 0, operatingExpenses: 0, outputVat: 0, inputVat: 0,
  incomeNetOfVat: 0, expensesNetOfVat: 0, netProfitExVat: 0, projectedVat: 0, vatPaid: 0, vatRefunded: 0, vatOutstanding: 0, ownerPay: 0,
  incomeTax: 0, tradeTax: 0, otherTaxes: 0, healthInsurance: 0, taxesTotal: 0, taxRefunds: 0, netAfterTaxes: 0, entryCount: 0, unconvertedCount: 0, ...fields,
});
const month = (m, fields, future = false) => ({ month: m, future, ...totals(fields) });

const YEAR = {
  period: { kind: "year", label: "2026", from: "2026-01-01", to: "2026-12-31", months: ["2026-09", "2026-10", "2026-11"] },
  totals: totals({ moneyIn: 3000, moneyOut: 1300, net: 1700, netProfitExVat: 2100, incomeNetOfVat: 2500, expensesNetOfVat: 400, projectedVat: 410.5, outputVat: 500, inputVat: 89.5, vatPaid: 300, incomeTax: 300, tradeTax: 100, healthInsurance: 20, taxesTotal: 420, taxRefunds: 1500.5, ownerPay: 50, netAfterTaxes: 1680, netAfterOwnerPay: 1630, entryCount: 4 }),
  months: [month("2026-09", { moneyIn: 1000, moneyOut: 1300, net: -300, netProfitExVat: -100, incomeNetOfVat: 900, expensesNetOfVat: 1000, incomeTax: 20, tradeTax: 10, healthInsurance: 15, taxesTotal: 45, ownerPay: 100, outputVat: 50, inputVat: 15, vatPaid: 45, vatRefunded: 5, projectedVat: 35 }), month("2026-10", { moneyIn: 2000, net: 2000, netProfitExVat: 2200, incomeNetOfVat: 2200, taxRefunds: 1500.5 }), month("2026-11", {}, true)],
  byCurrency: [
    { currency: "USD", moneyIn: "6000.00", moneyOut: "0.00", moneyInEur: 5360.49, moneyOutEur: 0 },
    { currency: "GBP", moneyIn: "25.00", moneyOut: "0.00", moneyInEur: 33.1, moneyOutEur: 0 },
  ],
  entries: [
    { id: "r1", date: "2026-10-23", amount: "6000", currency: "USD", amountEur: "5360.49", bookedRateSource: "ECB 23 Oct 2026", eur: 5360.49, rate: 1.1193, rateDate: "2026-10-23", rateSource: "ecb", counterparty: "<Payer & Co>", category: "Sponsorship", subtype: "Invoice" },
    { id: "r2", date: "2026-10-24", amount: "25", currency: "GBP", amountEur: null, eur: 33.1, rate: null, rateDate: null, rateSource: null, counterparty: "No-rate & Co" },
  ],
  taxRefunds: [{ id: "ledger-refund-1", date: "2026-10-30", month: "2026-10", eur: 1500.5, taxType: "other", counterparty: "Finanzamt <Synthetic>", description: "Erstattung" }],
  duplicates: [{ keptId: "a", droppedId: "b", reason: "sheet row repeats sponsor-receipt row" }],
  gaps: [],
  rules: ["Ledger rows are the only thing counted."],
  rateErrors: [],
};

const TODAY = "2026-10-20";
const CLOSED = {
  ...YEAR,
  period: { kind: "year", label: "2025", from: "2025-01-01", to: "2025-12-31", months: ["2025-11", "2025-12"] },
  months: [month("2025-11", { moneyIn: 10, taxesTotal: 4 }), month("2025-12", { moneyIn: 20 })],
  taxReturn: {
    closed: true, assessed: { incomeTax: 900, soli: 50, tradeTax: 200, vat: 70 }, paid: { incomeTax: 1000, soli: 60, tradeTax: 250, vat: 70 },
    refunded: 160, refundedOn: "2026-10-30", sources: ["Bescheid <synthetic>"], notes: [],
  },
  taxRefunds: [{ id: "ledger-refund-1", date: "2026-10-30", month: "2026-10", taxYear: "2025", eur: 160, taxType: "other", counterparty: "Finanzamt <Synthetic>", description: "Erstattung" }],
};
const ESTIMATE = {
  year: 2026, profitEur: 2100, incomeTax: { einkommensteuer: 310 }, soli: 12, tradeTax: { steuer: 90 }, totalEstimate: 412,
  paid: { incomeTax: 300, tradeTax: 100 }, paidTotal: 400, remaining: 12, assessment: null,
  planning: { projectedAfterTaxEur: 1688, safeToWithdrawEur: 950, ownerPayEur: 50, formula: ["f"],
    businessBalance: { totalEur: 962, accounts: [{ accountId: "a", wallet: "", amountEur: 500, asOf: "2026-10-18" }, { accountId: "b", wallet: "", amountEur: 462, asOf: "2026-10-02" }] } },
  inputs: ["input line"], formula: ["formula line"], sources: ["§ 32a EStG"], disclaimer: "rough",
};

describe("finance overview", () => {
  test("reads only an annual year from the URL and defaults to the current calendar year", () => {
    assert.deepEqual(periodFromParams(new URLSearchParams("month=2025-10"), "2026-10-31"), { year: "2026" });
    assert.deepEqual(periodFromParams(new URLSearchParams("year=2025"), "2026-10-31"), { year: "2025" });
    assert.deepEqual(periodFromParams(new URLSearchParams("year=bad&month=2026-10"), "2026-10-31"), { year: "2026" });
  });

  test("selects the actual current calendar year dynamically", () => {
    assert.deepEqual(periodFromParams(new URLSearchParams(""), "2027-05-01"), { year: "2027" });
    const markup = periodControlsMarkup({ year: "2027" }, "2027-05-01", e);
    assert.deepEqual([...markup.matchAll(/data-fin-year="(\d{4})" aria-pressed="(true|false)"/g)].map((m) => `${m[1]}:${m[2]}`),
      ["2027:true", "2026:false", "2025:false", "2024:false"]);
  });

  test("offers one button per year back to 2024, newest first, with the chosen year pressed", () => {
    const markup = periodControlsMarkup({ year: "2025" }, "2026-11-12", e);
    assert.deepEqual([...markup.matchAll(/data-fin-year="(\d{4})" aria-pressed="(true|false)"/g)].map((m) => `${m[1]}:${m[2]}`),
      ["2026:false", "2025:true", "2024:false"]);
    assert.doesNotMatch(markup, /<select|Year to date|type="month"/);
    assert.match(markup, /<div class="dk-tabs dk-tabs--sm fin-period" role="group" aria-label="Year">/);
  });

  test("styles the Finance VAT year popup with theme tokens and distinct native states", () => {
    const css = readFileSync(new URL("../src/styles/finance.css", import.meta.url), "utf8");
    assert.match(css, /\.bookkeeping-surface \[data-vat-year\] \{ color-scheme: light; \}/);
    assert.match(css, /:root\[data-theme="dark"\] \.bookkeeping-surface \[data-vat-year\] \{ color-scheme: dark; \}/);
    for (const state of [":checked", ":hover", ":focus-visible", ":disabled"])
      assert.match(css, new RegExp(`\\[data-vat-year\\] option${state}`));
    assert.match(css, /var\(--dk-bg-surface\)/);
    assert.match(css, /var\(--dk-text-primary\)/);
  });

  test("formats EUR with a true minus sign and no negative zero", () => {
    assert.equal(formatEur(-300), "−300.00");
    assert.equal(formatEur(-0.001), "0.00");
    assert.equal(formatEur(1700, { sign: true }), "+1,700.00");
    assert.equal(formatEur(null), "–");
  });

  test("leads with profit and its operands, taxes paid by type, the VAT position and owner pay, each figure once", () => {
    const markup = overviewMarkup(YEAR, e, TODAY);
    const year = markup.slice(0, markup.indexOf('class="fin-months"'));
    assert.equal((year.match(/class="fin-fig"/g) || []).length, 4);
    assert.match(year, /Profit <span class="fin-fig__basis">excl\. VAT<\/span><\/h2>\s*<p class="fin-fig__value"><span data-fin-profit>2,100\.00<\/span>/);
    assert.match(year, /<dt>Income<\/dt><dd data-fin-income>2,500\.00<\/dd>/);
    assert.match(year, /<dt>Expenses<\/dt><dd data-fin-expenses>−400\.00<\/dd>/);
    assert.match(year, /Taxes paid<\/h2>\s*<p class="fin-fig__value"><span data-fin-taxes-total data-fin-tax="total">420\.00<\/span>/);
    assert.match(year, /Owner pay<\/h2>\s*<p class="fin-fig__value"><span data-fin-owner-pay>50\.00<\/span><\/p>/);
    // The blocks stand on their labels: no caption restates one, no note sits under one.
    assert.doesNotMatch(markup, /fin-tile|Actual withdrawals|actually paid|passed on to the Finanzamt|not a cost|fin-gaps|fin-cashline/);
    assert.doesNotMatch(markup, /<p class="fin-muted">[^<]{20,}/);
    // Above the months, every figure of the year is printed exactly once.
    const count = (text) => year.split(`>${text}<`).length - 1;
    for (const figure of ["2,100.00", "2,500.00", "−400.00", "420.00", "50.00", "300.00", "100.00", "20.00"]) assert.equal(count(figure), 1, figure);
    assert.ok(markup.indexOf("data-fin-profit") < markup.indexOf("<svg"));
    assert.equal((markup.match(/<svg /g) || []).length, 2);
    assert.doesNotMatch(markup, /dataops finance summary|Projected VAT/);
  });

  test("names the year's cash once, as the legend of the cash chart, with net cash labelled as cash", () => {
    const markup = overviewMarkup(YEAR, e, TODAY);
    const legend = markup.match(/<span class="fin-chart__legend" data-fin-cash>[\s\S]*?<\/figcaption>/)[0];
    assert.match(legend, /Money in <span class="fin-legend__value" data-fin-money-in>3,000\.00</);
    assert.match(legend, /Money out <span class="fin-legend__value" data-fin-money-out>1,300\.00</);
    assert.match(legend, /Net cash <span class="fin-legend__value" data-fin-net-cash>\+1,700\.00</);
    assert.match(markup, /Cash <span class="fin-fig__basis">incl\. VAT, taxes and owner pay<\/span>/);
    assert.match(markup, /2026-09: money in 1,000\.00, money out 1,300\.00, net cash −300\.00 EUR/);
    assert.doesNotMatch(markup, />Net</);
  });

  test("month table groups columns that reconcile: income − expenses = profit, money in − money out = net cash", () => {
    const markup = monthTableMarkup(YEAR, e, TODAY);
    assert.deepEqual([...markup.matchAll(/<th scope="colgroup" colspan="(\d)" class="fin-col-group"><span>([^<]*)<\/span>/g)].map((m) => [m[2], Number(m[1])]),
      [["Excl. VAT", 3], ["Paid from profit", 2], ["Cash, incl. VAT, taxes and owner pay", 3]]);
    assert.deepEqual([...markup.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]),
      ["Month", "Income", "− Expenses", "= Profit", "Taxes", "Owner pay", "Money in", "− Money out", "= Net cash"]);
    assert.doesNotMatch(markup, /Tax refunds|ESt \+ Soli|GewSt|Taxes by type|data-fin-tax-split/);
    const cellsOf = (row) => [...row.matchAll(/<td class="fin-num[^"]*">([^<]+)<\/td>/g)].map((m) => m[1]);
    const rows = [...markup.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => m[1]).filter((row) => /<td class="fin-num/.test(row));
    assert.deepEqual(cellsOf(rows[0]), ["900.00", "1,000.00", "−100.00", "45.00", "100.00", "1,000.00", "1,300.00", "−300.00"]);
    // A refund received in October is not a tax and has no column of its own.
    assert.deepEqual(cellsOf(rows[1]), ["2,200.00", "0.00", "+2,200.00", "0.00", "0.00", "2,000.00", "0.00", "+2,000.00"]);
    const total = markup.match(/<tr class="fin-table__total" data-fin-year-total>[\s\S]*?<\/tr>/)[0];
    assert.match(total, /2026 total/);
    assert.deepEqual(cellsOf(total), ["2,500.00", "400.00", "+2,100.00", "420.00", "50.00", "3,000.00", "1,300.00", "+1,700.00"]);
    assert.doesNotMatch(total, /data-fin-month-link/);
    // The table ends at its total row.
    assert.match(markup, /data-fin-year-total>[\s\S]*?<\/tr><\/tfoot>/);
    // Every printed row can be checked from its own cells.
    const number = (text) => Number(text.replace(/,/g, "").replace("−", "-").replace("+", ""));
    for (const row of [...rows.slice(0, 2), total]) {
      const [income, expenses, profit, , , moneyIn, moneyOut, net] = cellsOf(row).map(number);
      assert.equal(Math.round((income - expenses - profit) * 100), 0);
      assert.equal(Math.round((moneyIn - moneyOut - net) * 100), 0);
    }
  });

  test("marks the current month in progress and never shows a future month in the table", () => {
    assert.deepEqual(shownMonths(YEAR, TODAY).map((m) => [m.month, m.inProgress]), [["2026-09", false], ["2026-10", true]]);
    const markup = overviewMarkup(YEAR, e, TODAY);
    assert.match(markup, /<tr class="is-in-progress" data-fin-in-progress data-fin-bookkeeping-row>\s*<th scope="row"><a class="fin-table__month-link" data-fin-month-link href="\/bookkeeping\?month=2026-10">October<\/a> <span class="fin-muted fin-table__state">in progress<\/span>/);
    assert.doesNotMatch(markup, /2026-11|November|not over/);
    assert.equal(statusLine(YEAR, TODAY), "2026 · in progress · through October · EUR");
  });

  test("the running year lists taxes paid by type under their total and reserves the row for what is ahead", () => {
    const markup = overviewMarkup(YEAR, e, TODAY);
    assert.match(markup, /<dt>Income tax \+ Soli<\/dt><dd data-fin-tax="income-tax">300\.00<\/dd>/);
    assert.match(markup, /<dt>Trade tax<\/dt><dd data-fin-tax="trade-tax">100\.00<\/dd>/);
    assert.match(markup, /<dt>TK health insurance<\/dt><dd data-fin-tax="health-insurance">20\.00<\/dd>/);
    assert.equal((markup.match(/data-fin-tax="total"/g) || []).length, 1);
    assert.doesNotMatch(markup, /data-fin-tax="other"|Other taxes|>Total</);
    assert.match(markup, /data-fin-ahead>\s*<div class="fin-ahead__plan" data-fin-estimate>[\s\S]*data-fin-upcoming>/);
    assert.equal(isFinishedYear(YEAR, TODAY), false);
  });

  test("names what is left under other taxes the way Bookkeeping does, never as a catch-all", () => {
    const withOther = (otherTaxPayments) => overviewMarkup({ ...YEAR, totals: { ...YEAR.totals, otherTaxes: 42.5, taxesTotal: 462.5 }, otherTaxPayments }, e, TODAY);
    const named = withOther([{ purpose: "Late-payment surcharge", eur: 12.5 }, { purpose: null, eur: 30 }]);
    assert.match(named, /<dt>Late-payment surcharge<\/dt><dd data-fin-tax="other">12\.50<\/dd>/);
    assert.match(named, /<dt>Tax office payment<\/dt><dd data-fin-tax="other">30\.00<\/dd>/);
    assert.match(withOther(undefined), /<dt>Tax office payment<\/dt><dd data-fin-tax="other">42\.50<\/dd>/);
    for (const markup of [named, withOther(undefined)]) assert.doesNotMatch(markup, /Other taxes|Tax certificate fee/);
  });

  test("renders no data-gap, caveat or calculation notes even when the API reports gaps and rules", () => {
    const withDiagnostics = {
      ...YEAR,
      gaps: [{ kind: "pending-invoices", message: "Incoming invoice drafts not yet verified", count: 2, ids: ["p1"] },
        { kind: "no-booked-eur", message: "Non-EUR rows without the EUR amount the bank booked", count: 3, ids: [] }],
      rules: ["Confirmed ledger rows count."],
      duplicates: [{ keptId: "a", droppedId: "b", reason: "sheet row repeats a system row" }],
      rateErrors: ["ECB lookup failed for USD on 2026-10-23"],
    };
    const markup = overviewMarkup(withDiagnostics, e, TODAY);
    assert.doesNotMatch(markup, /Data gaps/);
    assert.doesNotMatch(markup, /How these numbers are made/);
    assert.doesNotMatch(markup, /fin-rules|fin-gaps|<ul/);
    assert.doesNotMatch(markup, /Incoming invoice drafts not yet verified|Non-EUR rows|ECB lookup failed/);
    assert.doesNotMatch(markup, /Confirmed ledger rows count/);
    // No yearly Currencies conversion dump: EUR totals only. Per-row original
    // currency, FX and EUR equivalent live on the bookkeeping row/detail only.
    assert.doesNotMatch(markup, /Currenc/);
    assert.doesNotMatch(markup, /byCurrency|by-currency/);
    assert.doesNotMatch(markup, /USD.*EUR|GBP.*EUR/);
    assert.doesNotMatch(markup, /per EUR|ECB reference/);
  });
});

describe("VAT position", () => {
  const withVat = (fields) => ({ ...YEAR, totals: { ...YEAR.totals, ...fields } });

  test("is a block of its own, once, with its components and never inside the taxes total", () => {
    const summary = withVat({ outputVat: 500, inputVat: 89.5, vatPaid: 300, vatRefunded: 0, vatOutstanding: 110.5 });
    const markup = overviewMarkup(summary, e, TODAY);
    assert.equal((markup.match(/VAT position<\/h2>/g) || []).length, 1);
    assert.match(markup, /<span data-fin-vat-position>110\.50<\/span> <span class="fin-fig__state">owed to the tax office<\/span>/);
    assert.match(markup, /<dt>Charged on income<\/dt><dd data-fin-vat-charged>500\.00<\/dd>/);
    assert.match(markup, /<dt>Paid on expenses<\/dt><dd data-fin-vat-deductible>−89\.50<\/dd>/);
    assert.match(markup, /<dt>Paid to the tax office<\/dt><dd data-fin-vat-paid>−300\.00<\/dd>/);
    assert.doesNotMatch(markup, /data-fin-vat-refunded/);
    // Charged − on expenses − paid = the position; the taxes total is untouched.
    assert.equal(Math.round((500 - 89.5 - 300 - 110.5) * 100), 0);
    assert.match(markup, /data-fin-tax="total">420\.00</);
    const taxes = markup.slice(markup.indexOf("fin-col--taxes"), markup.indexOf("fin-col--vat"));
    assert.doesNotMatch(taxes, /VAT/);
  });

  test("words the sign: overpaid when more went out than the year's VAT, settled at zero", () => {
    const overpaid = vatMarkup(withVat({ outputVat: 500, inputVat: 100, vatPaid: 700, vatRefunded: 50, vatOutstanding: -250 }), e);
    assert.match(overpaid, /<span data-fin-vat-position>250\.00<\/span> <span class="fin-fig__state">overpaid, due back<\/span>/);
    assert.match(overpaid, /<dt>Tax office refund<\/dt><dd data-fin-vat-refunded>\+50\.00<\/dd>/);
    assert.doesNotMatch(overpaid, /−250/);
    const settled = vatMarkup(withVat({ outputVat: 500, inputVat: 100, vatPaid: 400, vatRefunded: 0, vatOutstanding: 0 }), e);
    assert.match(settled, /<span data-fin-vat-position>0\.00<\/span> <span class="fin-fig__state">settled<\/span>/);
  });

  test("a year without VAT says so in the same place instead of a row of zeros", () => {
    const none = vatMarkup(withVat({ outputVat: 0, inputVat: 0, vatPaid: 0, vatRefunded: 0, vatOutstanding: 0 }), e);
    assert.match(none, /VAT position<\/h2>\s*<p class="fin-fig__value fin-fig__value--none" data-fin-vat-none>No VAT in 2026<\/p>/);
    assert.doesNotMatch(none, /0\.00|fin-reg/);
  });
});

describe("year states keep one layout", () => {
  const blocks = (markup) => ["data-fin-year-row", "fin-col--profit", "fin-col--taxes", "fin-col--vat", "data-fin-ahead", "data-fin-charts", "fin-table--months", "data-fin-empty"]
    .filter((hook) => markup.includes(hook));

  test("an in-progress year has the year row, the ahead row, the charts and the table", () => {
    assert.deepEqual(blocks(overviewMarkup(YEAR, e, TODAY)),
      ["data-fin-year-row", "fin-col--profit", "fin-col--taxes", "fin-col--vat", "data-fin-ahead", "data-fin-charts", "fin-table--months"]);
  });

  test("a finished year drops the ahead row and nothing else", () => {
    const past = { ...CLOSED, taxReturn: undefined };
    assert.deepEqual(blocks(overviewMarkup(past, e, "2026-11-12")),
      ["data-fin-year-row", "fin-col--profit", "fin-col--taxes", "fin-col--vat", "data-fin-charts", "fin-table--months"]);
    assert.match(overviewMarkup(CLOSED, e, "2026-11-12"), /class="fin-row fin-row--year is-assessed"/);
    assert.doesNotMatch(overviewMarkup(past, e, "2026-11-12"), /is-assessed/);
  });

  test("a sparse year keeps every block and lays its two months out on a full year's axis", () => {
    const sparse = {
      ...YEAR,
      period: { kind: "year", label: "2027", from: "2027-01-01", to: "2027-12-31", months: [] },
      totals: totals({ moneyIn: 120, moneyOut: 20, net: 100, incomeNetOfVat: 100, expensesNetOfVat: 10, netProfitExVat: 90, entryCount: 2 }),
      months: Array.from({ length: 12 }, (_, i) => month(`2027-${String(i + 1).padStart(2, "0")}`,
        i === 0 ? { moneyIn: 120, moneyOut: 20, net: 100, incomeNetOfVat: 100, expensesNetOfVat: 10, netProfitExVat: 90 } : {}, i > 1)),
      taxRefunds: [],
    };
    const markup = overviewMarkup(sparse, e, "2027-02-10");
    assert.deepEqual(blocks(markup),
      ["data-fin-year-row", "fin-col--profit", "fin-col--taxes", "fin-col--vat", "data-fin-ahead", "data-fin-charts", "fin-table--months"]);
    assert.equal((markup.match(/data-fin-bookkeeping-row/g) || []).length, 2);
    const cash = cashChartMarkup(chartSlots(sparse, "2027-02-10"), e);
    assert.equal((cash.match(/class="fin-chart__month/g) || []).length, 2);
    assert.equal((cash.match(/class="fin-chart__tick is-future"/g) || []).length, 10);
    assert.deepEqual([...cash.matchAll(/text-anchor="middle">([^<]+)</g)].map((m) => m[1]),
      ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);
  });

  test("an empty year is one empty state: no zero figures, no chart, no table", () => {
    const empty = { ...YEAR, totals: totals({}), months: YEAR.months.map((m) => month(m.month, {}, m.future)), taxRefunds: [], entries: [] };
    assert.equal(isEmptyYear(empty), true);
    assert.equal(isEmptyYear(YEAR), false);
    assert.equal(isEmptyYear({ ...empty, taxReturn: CLOSED.taxReturn }), false);
    const markup = overviewMarkup(empty, e, TODAY);
    assert.deepEqual(blocks(markup), ["data-fin-empty"]);
    assert.match(markup, /Nothing booked in 2026/);
    assert.match(markup, /href="\/bookkeeping"/);
    assert.doesNotMatch(markup, /0\.00|<svg|<table/);
  });
});

describe("finished years show actuals only", () => {
  test("a closed year shows assessed, paid and refunded per Bescheid and no estimate of any kind", () => {
    const markup = overviewMarkup(CLOSED, e, "2026-11-12");
    assert.equal(statusLine(CLOSED, "2026-11-12"), "2025 · closed · assessed per Bescheid · EUR");
    assert.match(markup, /Taxes assessed <span class="fin-fig__basis">income tax, Soli and trade tax<\/span><\/h2>\s*<p class="fin-fig__value"><span data-fin-taxes-total>1,150\.00/);
    assert.match(markup, /<th scope="col"><\/th><th scope="col" class="fin-num">Assessed<\/th><th scope="col" class="fin-num">Paid<\/th><th scope="col" class="fin-num">Balance<\/th>/);
    assert.match(markup, /data-fin-official-income-tax><th scope="row">Income tax<\/th><td class="fin-num">900\.00<\/td><td class="fin-num">1,000\.00<\/td><td class="fin-num">−100\.00/);
    assert.match(markup, /data-fin-official-soli><th scope="row">Solidarity surcharge<\/th><td class="fin-num">50\.00<\/td><td class="fin-num">60\.00<\/td><td class="fin-num">−10\.00/);
    assert.match(markup, /data-fin-official-trade-tax><th scope="row">Trade tax<\/th><td class="fin-num">200\.00<\/td><td class="fin-num">250\.00<\/td><td class="fin-num">−50\.00/);
    assert.match(markup, /data-fin-official-vat><th scope="row">VAT<\/th><td class="fin-num">70\.00<\/td><td class="fin-num">70\.00<\/td><td class="fin-num">0\.00/);
    assert.match(markup, /data-fin-official-balance><th scope="row">Total with VAT<\/th><td class="fin-num">1,220\.00<\/td><td class="fin-num">1,380\.00<\/td><td class="fin-num">−160\.00/);
    assert.match(markup, /data-fin-official-refund><th scope="row">Refunded for 2025 <span class="fin-muted">paid out 2026-10-30<\/span><\/th>\s*<td><\/td><td class="fin-num">160\.00/);
    assert.doesNotMatch(markup, /data-fin-estimate|estimate|Projected|Safe to withdraw|Expected tax|in progress/i);
    assert.doesNotMatch(markup, /Balance is assessed minus paid|A refund belongs to the tax year/);
    assert.equal((markup.match(/data-fin-bookkeeping-row/g) || []).length, 2);
  });

  test("an amount carried forward is a row of the table, not a sentence under it", () => {
    const carried = { ...CLOSED, taxReturn: { ...CLOSED.taxReturn, offsets: [{ amount: 40, target: "trade tax 2026" }] } };
    assert.match(overviewMarkup(carried, e, "2026-11-12"), /data-fin-official-carried><th scope="row">Carried to trade tax 2026<\/th>\s*<td><\/td><td class="fin-num">40\.00/);
    assert.doesNotMatch(overviewMarkup(carried, e, "2026-11-12"), /Not paid out but carried/);
  });

  test("a refund is listed under the tax year it settles, with the bank date it arrived on", () => {
    const markup = overviewMarkup(CLOSED, e, "2026-11-12");
    assert.match(markup, /data-fin-refunds>\s*<summary>Refunds for 2025: 160\.00 in 1 payment<\/summary>/);
    assert.match(markup, /<a href="\/bookkeeping\?month=2026-10">2026-10-30<\/a>\s*<span class="fin-muted">Finanzamt &lt;Synthetic&gt;<\/span>/);
  });

  test("a past year without a Bescheid is still finished: ledger actuals, no estimate", () => {
    const past = { ...CLOSED, taxReturn: undefined };
    assert.equal(isFinishedYear(past, "2026-11-12"), true);
    assert.equal(statusLine(past, "2026-11-12"), "2025 · finished · actual figures · EUR");
    assert.doesNotMatch(overviewMarkup(past, e, "2026-11-12"), /data-fin-estimate|estimate/i);
  });
});

describe("planning estimate for the running year", () => {
  test("shows the tax still to pay from its operands and what is safe to withdraw from the dated balance", () => {
    const markup = taxEstimateMarkup(ESTIMATE, e);
    assert.match(markup, /Tax still to pay <span class="fin-fig__basis">rough estimate<\/span><\/h2>\s*<p class="fin-fig__value"><span data-fin-est-remaining>12\.00<\/span>/);
    assert.match(markup, /<dt>Expected tax for 2026<\/dt><dd data-fin-est-total>412\.00<\/dd>/);
    assert.match(markup, /<dt>Paid toward it<\/dt><dd data-fin-est-paid>−400\.00<\/dd>/);
    assert.match(markup, /Safe to withdraw now <span class="fin-fig__basis">rough estimate<\/span><\/h2>\s*<p class="fin-fig__value"><span data-fin-planning-safe>950\.00<\/span>/);
    assert.match(markup, /<dt>Account balance <span class="fin-reg__state" data-fin-balance-as-of>as of 2026-10-02<\/span><\/dt><dd data-fin-planning-balance>962\.00<\/dd>/);
    assert.match(markup, /<dt>Year-end after tax<\/dt><dd data-fin-planning-after-tax>1,688\.00<\/dd>/);
    // 412 expected − 400 paid = 12 still to pay; 962 balance − 12 = 950 safe to withdraw.
    for (const figure of ["412.00", "−400.00", "12.00", "950.00", "962.00", "1,688.00"]) assert.equal(markup.split(`>${figure}<`).length - 1, 1, figure);
    assert.doesNotMatch(markup, /Inputs, formula|statutory|input line|formula line|§ 32a|rough<\/p>|Already paid/);
  });

  test("says paid ahead when more was paid than expected, and names a missing statement on the figure", () => {
    const ahead = taxEstimateMarkup({ ...ESTIMATE, remaining: -30, planning: { ...ESTIMATE.planning, safeToWithdrawEur: null, businessBalance: { totalEur: null, accounts: [] } } }, e);
    assert.match(ahead, /Tax paid ahead <span/);
    assert.match(ahead, /<span data-fin-est-remaining>30\.00<\/span>/);
    assert.match(ahead, /<span data-fin-planning-safe><span class="fin-muted">needs a bank statement<\/span><\/span>/);
    assert.doesNotMatch(ahead, /Account balance/);
  });

  test("renders nothing for an assessed year", () => {
    assert.equal(taxEstimateMarkup({ ...ESTIMATE, assessment: { closed: true } }, e), "");
  });
});

describe("upcoming tax debits section", () => {
  const upcoming = (fields) => ({
    days: 60, dueNext30: 500, dueInWindow: 900, shortfall: false,
    warnings: ["Balance is 20 days old (as of 2026-10-01); upload a current statement before relying on it", "GewSt Q4 due 2026-11-10 (500.00 EUR) is not in the ledger or a statement yet"],
    balance: { amount: 4000, currency: "EUR", accountId: "acc", asOf: "2026-10-19", stale: true },
    debits: [{ date: "2026-11-10", amount: 500, taxType: "trade-tax", label: "GewSt Q4", source: "schedule", status: "not-seen" }],
    ...fields,
  });

  test("puts the amount due first and the schedule behind a disclosure", () => {
    const markup = upcomingMarkup(upcoming({}), e);
    assert.match(markup, /Tax debits, next 30 days<\/h2>\s*<p class="fin-fig__value"><span data-fin-due30>500\.00<\/span><\/p>/);
    assert.match(markup, /<dt>Next 60 days<\/dt><dd data-fin-due-window>900\.00<\/dd>/);
    assert.match(markup, /<details class="fin-details" data-fin-upcoming-schedule>\s*<summary>Schedule: 1 debit<\/summary>/);
    assert.match(markup, /Trade tax <span class="fin-muted">Not seen yet<\/span>/);
  });

  test("prints none of the generated warnings; a shortfall is a state on the figure", () => {
    const markup = upcomingMarkup(upcoming({}), e);
    assert.doesNotMatch(markup, /days old|before relying|not in the ledger|<ul|<li|fin-gaps|Shortfall:/);
    assert.doesNotMatch(markup, /data-fin-shortfall/);
    assert.match(upcomingMarkup(upcoming({ shortfall: true }), e), /<span class="dk-badge dk-badge--danger" data-fin-shortfall>balance short<\/span>/);
    assert.match(upcomingMarkup(upcoming({ debits: [] }), e), /data-fin-upcoming-none>No scheduled debits in this window\./);
  });
});

describe("month charts", () => {
  test("the profit axis follows the data: gridlines and EUR labels for the range that has bars", () => {
    const markup = profitChartMarkup(shownMonths(YEAR, TODAY), e);
    // September lost 100, October made 2200: the axis runs from −1.3k to 2.5k.
    assert.equal((markup.match(/<line /g) || []).length, 4);
    assert.match(markup, /fin-chart__grid fin-chart__base/);
    assert.match(markup, />2\.5k</);
    assert.match(markup, />1\.3k</);
    assert.match(markup, />−1\.3k</);
    assert.doesNotMatch(markup, />−2\.5k</);
    assert.equal((markup.match(/fin-chart__profit"/g) || []).length, 1);
    assert.equal((markup.match(/fin-chart__loss"/g) || []).length, 1);
    assert.match(markup, /2026-09: profit −100\.00 EUR, excluding VAT/);
    assert.match(markup, /2026-10: profit \+2,200\.00 EUR, excluding VAT/);
    assert.match(markup, /aria-label="Profit per month excluding VAT/);
  });

  test("a year without a loss reserves no space below zero", () => {
    const markup = profitChartMarkup([month("2026-01", { netProfitExVat: 8000 }), month("2026-02", { netProfitExVat: 5000 })], e);
    assert.deepEqual([...markup.matchAll(/text-anchor="end">([^<]+)</g)].map((m) => m[1]), ["10k", "5k", "0"]);
  });

  test("adapts to a losing range with negatives below the baseline", () => {
    const months = [month("2026-01", { netProfitExVat: -30000 }), month("2026-02", { netProfitExVat: 5000 })];
    const markup = profitChartMarkup(months, e);
    assert.deepEqual([...markup.matchAll(/text-anchor="end">([^<]+)</g)].map((m) => m[1]), ["25k", "0", "−25k", "−50k"]);
    assert.equal((markup.match(/fin-chart__profit"/g) || []).length, 1);
    assert.equal((markup.match(/fin-chart__loss"/g) || []).length, 1);
  });

  test("keeps one decimal on small intermediate labels and draws nothing without months", () => {
    const markup = profitChartMarkup([month("2026-01", { netProfitExVat: 3 }), month("2026-02", { netProfitExVat: -2 })], e);
    assert.match(markup, />2\.5</);
    assert.match(markup, />−2\.5</);
    assert.equal(profitChartMarkup([], e), "");
    assert.equal(cashChartMarkup([], e), "");
  });

  test("is drawn at the width it gets: real-size text, one-letter months when the slots are narrow", () => {
    const slots = Array.from({ length: 12 }, (_, i) => month(`2026-${String(i + 1).padStart(2, "0")}`, { moneyIn: 100 * (i + 1), moneyOut: 50, net: 100 * (i + 1) - 50 }));
    const narrow = cashChartMarkup(slots, e, { width: 326 });
    assert.match(narrow, /<svg viewBox="0 0 326 220" width="326" height="220"/);
    assert.deepEqual([...narrow.matchAll(/text-anchor="middle">([^<]+)</g)].map((m) => m[1]).join(""), "JFMAMJJASOND");
    const wide = cashChartMarkup(slots, e, { width: 548 });
    assert.match(wide, /<svg viewBox="0 0 548 220"/);
    assert.match(wide, />Jan<[\s\S]*>Dec</);
    assert.match(cashChartMarkup(slots, e, { width: 4000 }), /viewBox="0 0 720 220"/);
  });

  test("the charts reuse theme tokens and the calm chart hooks", () => {
    const css = readFileSync(new URL("../src/styles/finance.css", import.meta.url), "utf8");
    for (const hook of [".fin-chart__profit", ".fin-chart__loss", ".fin-chart__in", ".fin-chart__out", ".fin-chart__net", ".fin-legend__swatch--in", ".fin-legend__swatch--out", ".fin-legend__dot"])
      assert.ok(css.includes(hook), hook);
  });
});

describe("month rows open Bookkeeping", () => {
  test("links a month to its Bookkeeping page", () => {
    assert.equal(bookkeepingMonthUrl("2026-10"), "/bookkeeping?month=2026-10");
    assert.equal(bookkeepingMonthUrl("Total"), "");
  });

  test("a plain click on a month row follows its link; modified clicks and selections do not", () => {
    let clicks = 0;
    const link = { click: () => { clicks += 1; } };
    const row = { querySelector: () => link };
    const target = { closest: (selector) => (selector === "tr[data-fin-bookkeeping-row]" ? row : null) };
    assert.equal(activateFinanceMonthlyRow({ target, button: 0, detail: 1 }, null), true);
    assert.equal(activateFinanceMonthlyRow({ target, button: 0, detail: 1, metaKey: true }, null), false);
    assert.equal(activateFinanceMonthlyRow({ target, button: 0, detail: 1 }, { isCollapsed: false, toString: () => "x" }), false);
    assert.equal(clicks, 1);
  });

  test("the stylesheet styles the calm layout hooks", () => {
    const css = readFileSync(new URL("../src/styles/finance.css", import.meta.url), "utf8");
    for (const hook of [".fin-row", ".fin-fig", ".fin-reg", ".fin-details", ".fin-charts", ".fin-table--months", ".fin-col-group", ".is-in-progress", "@container fin"])
      assert.ok(css.includes(hook), hook);
    // The overview keeps to the dakit content width and its own 12-column grid.
    assert.match(css, /\.finance-overview-surface \{[^}]*max-width: var\(--dk-size-content-max\)/);
    assert.match(css, /repeat\(12, minmax\(0, 1fr\)\)/);
  });
});
