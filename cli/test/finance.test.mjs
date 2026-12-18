import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { run } = await import("../src/cli.mjs");

const totals = (fields) => ({
  moneyIn: 0, moneyOut: 0, net: 0, operatingIncome: 0, operatingExpenses: 0, outputVat: 0, inputVat: 0,
  incomeNetOfVat: 0, expensesNetOfVat: 0, netProfitExVat: 0, projectedVat: 0, vatPaid: 0, vatRefunded: 0,
  incomeTax: 0, tradeTax: 0, otherTaxes: 0, healthInsurance: 0, taxesTotal: 0, taxRefunds: 0, netAfterTaxes: 0, entryCount: 0, unconvertedCount: 0, ...fields,
});
const OCTOBER = {
  period: { kind: "year", label: "2026", from: "2026-01-01", to: "2026-12-31", months: ["2026-10", "2026-11"] },
  baseCurrency: "EUR",
  totals: totals({ moneyIn: 26460.49, moneyOut: 1000, net: 25460.49, netProfitExVat: 25460.49, incomeNetOfVat: 26460.49, expensesNetOfVat: 1000, netAfterTaxes: 25460.49, entryCount: 7 }),
  months: [
    { month: "2026-10", future: false, ...totals({ moneyIn: 26460.49, moneyOut: 1000, net: 25460.49, netProfitExVat: 25460.49 }) },
    { month: "2026-11", future: true, ...totals({}) },
  ],
  byCurrency: [
    { currency: "EUR", moneyIn: "21100.00", moneyOut: "1000.00", moneyInEur: 21100, moneyOutEur: 1000 },
    { currency: "USD", moneyIn: "6000.00", moneyOut: "0.00", moneyInEur: 5360.49, moneyOutEur: 0 },
    { currency: "GBP", moneyIn: "25.00", moneyOut: "0.00", moneyInEur: 33.10, moneyOutEur: 0 },
  ],
  entries: [
    { id: "r1", date: "2026-10-23", amount: "6000", currency: "USD", eur: 5360.49, rate: 1.1193, rateDate: "2026-10-23", rateSource: "ecb", counterparty: "Payer & Co" },
    { id: "r2", date: "2026-10-24", amount: "25", currency: "GBP", eur: 33.1, rate: null, rateDate: null, rateSource: null, counterparty: "No-rate Ltd" },
  ],
  taxRefunds: [],
  duplicates: [],
  gaps: [],
  rules: ["Ledger rows are the only thing counted."],
  rateErrors: [],
};

describe("dataops finance summary", () => {
  test("--year prints the headline numbers in EUR with no yearly Currencies dump", async () => {
    const calls = fakePortal({ "GET /api/finance/summary": OCTOBER });
    const io = captureIo();
    assert.equal(await run(["finance", "summary", "--year", "2026"], io), 0);
    assert.deepEqual(calls[0].query, { year: "2026" });
    const text = io.text();
    assert.match(text, /Finance summary 2026 \(EUR\)/);
    assert.match(text, /Net profit excluding VAT:\s+25,460\.49/);
    assert.match(text, /Projected VAT position:\s+0\.00 \(nothing owed\)/);
    assert.doesNotMatch(text, /no VAT amount|vat-unknown/i);
    assert.match(text, /2026-10\s+26,460\.49\s+1,000\.00\s+25,460\.49/);
    assert.match(text, /2026-11 \*/);
    assert.match(text, /Total\s+26,460\.49/);
    assert.match(text, /\* not over yet/);
    // Yearly Currencies conversion dump is gone: totals stay EUR-only. The API
    // payload (--json) still carries byCurrency/entries; per-row original
    // currency, FX and EUR equivalent live on the bookkeeping row/detail only.
    assert.doesNotMatch(text, /Currency/);
    assert.doesNotMatch(text, /In \(original\)|In \(EUR\)|Out \(original\)/);
    assert.doesNotMatch(text, /USD —/);
    assert.doesNotMatch(text, /GBP —/);
    assert.doesNotMatch(text, /per EUR/);
    assert.doesNotMatch(text, /(?:^|\n)Conversions(?: to EUR)?(?:\n|$)/);
  });

  test("--json returns the portal's payload unchanged", async () => {
    fakePortal({ "GET /api/finance/summary": OCTOBER });
    const io = captureIo();
    assert.equal(await run(["finance", "summary", "--year", "2026", "--json"], io), 0);
    assert.deepEqual(io.json(), OCTOBER);
  });

  test("--year and --current-year query the matching year; the current year resolves dynamically", async () => {
    const calls = fakePortal({ "GET /api/finance/summary": OCTOBER });
    await run(["finance", "summary", "--year", "2026"], captureIo());
    await run(["finance", "summary", "--current-year"], captureIo());
    const berlinYear = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric" }).format(new Date());
    assert.deepEqual(calls.map((c) => c.query), [{ year: "2026" }, { year: berlinYear }]);
  });

  test("needs exactly one valid period", async () => {
    fakePortal({});
    for (const argv of [[], ["--year", "2026", "--current-year"], ["--year", "26"], ["--month", "2026-10"], ["--ytd"]]) {
      const io = captureIo();
      assert.equal(await run(["finance", "summary", ...argv], io), 2, argv.join(" "));
    }
  });
});

const UPCOMING = {
  today: "2026-10-31", from: "2026-10-24", to: "2026-12-30", days: 60,
  debits: [
    { scheduleId: "vat-2026-q3", label: "VAT Q3/2026", taxType: "vat", dueDate: "2026-11-10", date: "2026-11-10", shifted: null, amount: 659.28, currency: "EUR", source: "USt-VA", sourceRef: "Q3/2026", approximate: false, status: "scheduled", matched: null },
    { scheduleId: "gewst", label: "Trade tax prepayment", taxType: "trade-tax", dueDate: "2026-11-15", date: "2026-11-16", shifted: "due 2026-11-15 falls on Sunday", amount: 3296, currency: "EUR", source: "Bescheid", sourceRef: null, approximate: false, status: "scheduled", matched: null },
    { scheduleId: "tk", label: "TK health insurance", taxType: "health-insurance", dueDate: "2026-11-16", date: "2026-11-16", shifted: null, amount: 1179.36, currency: "EUR", source: "recurring", sourceRef: null, approximate: true, status: "scheduled", matched: null },
  ],
  dueNext30: 5134.64, dueInWindow: 5134.64,
  balance: { accountId: "finom", amount: 5000, currency: "EUR", asOf: "2026-10-30", source: "statement", stale: false, ageDays: 1 },
  shortfall: true,
  warnings: ["Balance 5000.00 EUR is below the 5134.64 EUR due in the next 30 days"],
};

describe("dataops finance upcoming and schedule", () => {
  test("upcoming prints dates, amounts, tax types, sources, the 30-day total and the shortfall", async () => {
    const calls = fakePortal({ "GET /api/finance/upcoming": UPCOMING });
    const io = captureIo();
    assert.equal(await run(["finance", "upcoming"], io), 0);
    assert.deepEqual(calls[0].query, { days: "60" });
    const text = io.text();
    assert.match(text, /2026-11-10\s+659\.28\s+VAT\s+VAT Q3\/2026\s+USt-VA Q3\/2026\s+scheduled/);
    assert.match(text, /2026-11-16 ~\s+1,179\.36\s+Health insurance/);
    assert.match(text, /2026-11-16: Trade tax prepayment moved, due 2026-11-15 falls on Sunday/);
    assert.match(text, /Due in the next 30 days:\s+5,134\.64/);
    assert.match(text, /Balance \(finom, as of 2026-10-30\):\s+5,000\.00 EUR\s+! SHORTFALL/);
  });

  test("upcoming --days and --json pass through; bad days are refused", async () => {
    const calls = fakePortal({ "GET /api/finance/upcoming": UPCOMING });
    const io = captureIo();
    assert.equal(await run(["finance", "upcoming", "--days", "30", "--json"], io), 0);
    assert.deepEqual(calls[0].query, { days: "30" });
    assert.deepEqual(io.json(), UPCOMING);
    assert.equal(await run(["finance", "upcoming", "--days", "0"], captureIo()), 2);
  });

  test("schedule set sends the entry with the version that was read", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "fin-"));
    const file = path.join(dir, "gewst.json");
    writeFileSync(file, JSON.stringify({ label: "Trade tax prepayment", taxType: "trade-tax", amount: "3500.00", currency: "EUR", rule: { kind: "quarterly", months: [2, 5, 8, 11], day: 15 }, source: "Bescheid" }));
    const calls = fakePortal({ "PUT /api/finance/tax-schedule/gewst": (call) => ({ ...call.body, id: "gewst", version: 3 }) });
    const io = captureIo();
    assert.equal(await run(["finance", "schedule", "set", "gewst", "--file", file, "--expected-version", "2"], io), 0);
    assert.equal(calls[0].body.expectedVersion, 2);
    assert.equal(calls[0].body.amount, "3500.00");
    assert.match(io.text(), /Saved gewst version 3: Trade tax prepayment, 3,500\.00 EUR/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("dataops finance taxes", () => {
  const bucket = { "income-tax": 1000, "trade-tax": 3296, "health-insurance": 1179.36, other: 0 };
  const t = { outputVat: 190, inputVat: 19, projectedVat: 171, vatPaid: 100, vatRefunded: 0, vatSettled: 100, vatOutstanding: 71, taxes: bucket, taxesTotal: 5475.36, taxRefunds: 0, totalTaxesAndTk: 5575.36 };
  const TAXES = {
    period: OCTOBER.period, baseCurrency: "EUR", open: false, netProfitExVat: 900, totals: t,
    months: [{ month: "2026-10", future: false, ...t }], entries: [], gaps: [], rules: ["Taxes come from the same entries."],
  };

  test("prints VAT projected next to paid, other taxes by type and TK", async () => {
    const calls = fakePortal({ "GET /api/finance/taxes": TAXES });
    const io = captureIo();
    assert.equal(await run(["finance", "taxes", "--year", "2026"], io), 0);
    assert.deepEqual(calls[0].query, { year: "2026" });
    const text = io.text();
    assert.match(text, /Tax ledger 2026 \(EUR\)/);
    assert.match(text, /Projected VAT position:\s+171\.00 \(owed to the Finanzamt\)/);
    assert.match(text, /VAT actually paid:\s+100\.00\s+outstanding: 71\.00/);
    assert.match(text, /3,296\.00/);
    assert.match(text, /1,179\.36/);
  });

  test("--json returns the portal payload and a period is required", async () => {
    fakePortal({ "GET /api/finance/taxes": TAXES });
    const io = captureIo();
    assert.equal(await run(["finance", "taxes", "--current-year", "--json"], io), 0);
    assert.deepEqual(io.json(), TAXES);
    assert.notEqual(await run(["finance", "taxes"], captureIo()), 0);
  });

  test("summary shows ESt, GewSt and TK separately and together, and lists refunds outside taxes", async () => {
    const totalsWithTaxes = { ...OCTOBER.totals, incomeTax: 1000, tradeTax: 3296, healthInsurance: 1179.36, taxesTotal: 5475.36, taxRefunds: 1234.56 };
    fakePortal({ "GET /api/finance/summary": { ...OCTOBER, totals: totalsWithTaxes, taxRefunds: [{ id: "ledger-refund", date: "2026-10-15", month: "2026-10", eur: 1234.56, taxType: "other", counterparty: "Finanzamt Example", description: "Synthetic refund" }] } });
    const io = captureIo();
    assert.equal(await run(["finance", "summary", "--year", "2026"], io), 0);
    const text = io.text();
    assert.match(text, /Einkommensteuer \+ Soli\s+-1,000\.00/);
    assert.match(text, /Gewerbesteuer\s+-3,296\.00/);
    assert.match(text, /Health insurance \(TK\)\s+-1,179\.36/);
    assert.match(text, /Taxes and TK paid\s+-5,475\.36/);
    assert.match(text, /Tax refunds received \(cash, not a negative tax\)\s+1,234\.56/);
    assert.match(text, /2026-10-15\s+1,234\.56\s+ledger-refund/);
  });

  test("summary shows owner pay on its own line", async () => {
    fakePortal({ "GET /api/finance/summary": { ...OCTOBER, totals: { ...OCTOBER.totals, ownerPay: 4500, netAfterOwnerPay: 20960.49 } } });
    const io = captureIo();
    assert.equal(await run(["finance", "summary", "--year", "2026"], io), 0);
    assert.match(io.text(), /Owner pay \(below net profit\)\s+-4,500\.00/);
    assert.match(io.text(), /Net after owner pay\s+20,960\.49/);
  });
});

describe("dataops finance tax-estimate", () => {
  const ESTIMATE = {
    year: 2043, basis: "grundtarif-berlin", profitEur: 100000, zvEEur: 100000,
    incomeTax: { tariflich: 30000, section35Relief: 4000, einkommensteuer: 26000 },
    soli: 500, tradeTax: { messbetrag: 2642.5, steuer: 10834.25 }, totalEstimate: 37334.25,
    paid: { incomeTax: 20000, tradeTax: 10000 }, paidTotal: 30000, remaining: 7334.25,
    assessment: null,
    planning: {
      ownerPayEur: 12000,
      businessBalance: { totalEur: 50000, accounts: [{ accountId: "finom", wallet: "", amountEur: 50000, asOf: "2043-06-01" }] },
      projectedAfterTaxEur: 62665.75, safeToWithdrawEur: 42665.75,
      formula: ["Safe to withdraw now = balance minus remaining tax."],
    },
    inputs: ["Profit earned so far in 2043: 100000 EUR"],
    formula: ["Einkommensteuer: tariff minus relief."],
    sources: ["§ 32a EStG"],
    disclaimer: "Rough estimate, not a tax return.",
  };

  test("prints the estimate, what is paid and remaining, and the planning numbers", async () => {
    const calls = fakePortal({ "GET /api/finance/tax-estimate": ESTIMATE });
    const io = captureIo();
    assert.equal(await run(["finance", "tax-estimate", "--year", "2043"], io), 0);
    assert.deepEqual(calls[0].query, { year: "2043" });
    const text = io.text();
    assert.match(text, /Tax estimate 2043 \(EUR, profit earned so far\)/);
    assert.match(text, /Total tax estimate:\s+37,334\.25/);
    assert.match(text, /Remaining:\s+7,334\.25/);
    assert.match(text, /Einkommensteuer\s+26,000\.00/);
    assert.match(text, /Gewerbesteuer \(Berlin\)\s+10,834\.25/);
    assert.match(text, /Projected money after tax:\s+62,665\.75/);
    assert.match(text, /Safe to withdraw now:\s+42,665\.75 EUR/);
    assert.match(text, /Rough estimate, not a tax return\./);
  });

  test("--json returns the portal payload and a period is required", async () => {
    fakePortal({ "GET /api/finance/tax-estimate": ESTIMATE });
    const io = captureIo();
    assert.equal(await run(["finance", "tax-estimate", "--current-year", "--json"], io), 0);
    assert.deepEqual(io.json(), ESTIMATE);
    assert.notEqual(await run(["finance", "tax-estimate"], captureIo()), 0);
  });
});
