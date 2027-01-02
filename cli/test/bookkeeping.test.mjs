import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { run } = await import("../src/cli.mjs");
const sheet = await import("../src/bookkeepingSheet.mjs");

// Sanitized fixtures: invented providers and amounts in the sheet's layouts.
const CURRENT = [
  'Date sent,Date paid,Provider,What,"Price, $","Price, EUR",Statement,Count,Comment,Entry Type,Type,Period,Category',
  "2 Sep 2026,2 Sep 2026,Example Cloud,Cloud services,-120.50,-110.25,Bank A,1,,Expense,Cloud purchase,Monthly,Infrastructure",
  '3 Sep 2026,3 Sep 2026,Example Sponsor,"Sponsorship, part 1",,"5,000",Bank A,1,,Income,,,',
  "4 Sep 2026,4 Sep 2026,Example Tool,Yearly plan,,-99.00,Bank B,1,,Expense,Subscription,Anually,Work-related tools ",
  "5 Sep 2026,5 Sep 2026,Example Host,Hosting,-TODO,-TODO,,,,,,,",
].join("\n");
const OLD = ['Date,Date paid,Provider,What,"Price, $","Price, EUR",Notes', "2024-07-10,2024-07-10,Example Cafe,Business lunch,,\"-63,00\",1"].join("\n");
const TAXES = ["2024-08-12,Example Tax Office,Quarterly VAT,47.40", "2024-08-15,Example Health Fund,,,-900.10", ",Example Tax Office ..."].join("\n");

function exportDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "bookkeeping-sheet-"));
  writeFileSync(path.join(dir, "2026.csv"), CURRENT);
  writeFileSync(path.join(dir, "2024.csv"), OLD);
  writeFileSync(path.join(dir, "taxes.csv"), TAXES);
  return dir;
}

test("sheet amounts and dates parse in every format the sheet uses", () => {
  assert.deepEqual(sheet.sheetAmount("-290.66"), { value: "290.66", negative: true });
  assert.deepEqual(sheet.sheetAmount("1,492.25"), { value: "1492.25", negative: false });
  assert.equal(sheet.sheetAmount("-12,240").value, "12240.00");
  assert.equal(sheet.sheetAmount("- 109,76").value, "109.76");
  assert.equal(sheet.sheetAmount("-5.086.00").value, "5086.00");
  assert.equal(sheet.sheetAmount("-247.76999999999998").value, "247.77");
  assert.equal(sheet.sheetAmount("€12.50").value, "12.50");
  assert.equal(sheet.sheetAmount("£13.25").value, "13.25");
  assert.equal(sheet.sheetAmount("N/A"), null);
  assert.equal(sheet.sheetAmount("-TODO"), null);
  assert.equal(sheet.sheetDate("2 Jan 2026"), "2026-01-02");
  assert.equal(sheet.sheetDate("Sep 30, 2026"), "2026-09-30");
  assert.equal(sheet.sheetDate("2024-07-15"), "2024-07-15");
  assert.equal(sheet.sheetDate("31 Feb 2026"), "");
  assert.deepEqual(sheet.parseCsv('a,"b, ""c""\nd",e\n'), [["a", 'b, "c"\nd', "e"]]);
});

test("rows map to transactions with content keys that survive reordering", () => {
  const rows = sheet.readTab("2026", sheet.parseCsv(CURRENT));
  const [cloud, sponsor, tool, todo] = rows;
  assert.deepEqual(cloud.record, {
    transactionDate: "2026-09-02", paidDate: "2026-09-02", counterparty: "Example Cloud", description: "Cloud services",
    amount: "120.50", currency: "USD", amountEur: "110.25", entryType: "expense", statementRef: "Bank A", quantity: 1,
    subtype: "Cloud purchase", period: "Monthly", category: "Infrastructure",
  });
  assert.equal(sponsor.record.entryType, "income");
  assert.equal(sponsor.record.amount, "5000.00");
  assert.equal(tool.record.period, "Annually", "spelling variants collapse to one value");
  assert.equal(tool.record.category, "Work-related", "trimmed, and the old long spelling merges into the short one");
  assert.deepEqual(todo, { tab: "2026", row: 5, skip: "placeholder amount (TODO)" });
  const lines = CURRENT.split("\n");
  const reordered = sheet.readTab("2026", sheet.parseCsv([lines[0], lines[3], lines[1], lines[2]].join("\n")));
  assert.deepEqual(new Set(reordered.map((row) => row.sourceKey)), new Set(rows.filter((row) => row.record).map((row) => row.sourceKey)));
  const twice = sheet.readTab("2026", sheet.parseCsv([lines[0], lines[1], lines[1]].join("\n")));
  assert.notEqual(twice[0].sourceKey, twice[1].sourceKey, "identical rows keep separate keys");
});

test("classification variants merge into one spelling", () => {
  assert.equal(sheet.canonical("period", "One-time purchase"), "One-time");
  assert.equal(sheet.canonical("category", " Work-related tools"), "Work-related");
  assert.equal(sheet.canonical("category", "Course Workshop"), "Workshop");
  assert.equal(sheet.canonical("category", "Course Module"), "Course Module", "other values keep their spelling");
});

test("old tabs and the headerless taxes tab map their own layouts", () => {
  const [lunch] = sheet.readTab("2024", sheet.parseCsv(OLD));
  assert.equal(lunch.record.amount, "63.00");
  assert.equal(lunch.record.quantity, 1, "the old Notes column is the invoice count");
  const taxes = sheet.readTab("taxes", sheet.parseCsv(TAXES));
  assert.equal(taxes[0].record.counterparty, "Example Tax Office");
  assert.equal(taxes[0].record.description, "Quarterly VAT");
  assert.equal(taxes[0].record.entryType, "income");
  assert.equal(taxes[0].record.category, "Taxes");
  assert.equal(taxes[1].record.category, "Health Insurance");
  assert.equal(taxes[1].record.amount, "900.10");
  assert.equal(taxes[2].skip, "no date");
});

test("the plan adds missing rows, updates differing fields and never clears or deletes", () => {
  const rows = sheet.readTab("2026", sheet.parseCsv(CURRENT));
  const [cloud, sponsor, tool] = rows;
  const existing = [
    { id: "t-cloud", sourceType: "spreadsheet", sourceKey: cloud.sourceKey, ...cloud.record, statementRef: "Bank B" },
    // Classified in DataOps; the sheet has no Type yet, so it stays.
    { id: "t-sponsor", sourceType: "spreadsheet", sourceKey: sponsor.sourceKey, ...sponsor.record, subtype: "Sponsorship", period: "Reccurent" },
    // The sheet corrected the amount: re-paired by date and provider, not duplicated.
    { id: "t-tool", sourceType: "spreadsheet", sourceKey: "sheet:2026:stale", ...tool.record, amount: "9900.00" },
    { id: "t-gone", sourceType: "spreadsheet", sourceKey: "sheet:2026:removed", transactionDate: "2026-01-01", counterparty: "Example Gone", amount: "1.00", currency: "EUR" },
    { id: "t-manual", sourceType: "manual", sourceKey: "manual-1", transactionDate: "2026-09-02", counterparty: "Example Cloud", amount: "120.50", currency: "USD" },
  ];
  const plan = sheet.planSync(rows, existing);
  assert.equal(plan.creates.length, 0);
  assert.equal(plan.unchanged, 0);
  const byId = Object.fromEntries(plan.updates.map((update) => [update.id, update.changes]));
  assert.deepEqual(byId["t-cloud"], { statementRef: "Bank A" });
  assert.deepEqual(byId["t-sponsor"], { period: "Recurrent" }, "DataOps-only values keep, with the canonical spelling");
  assert.deepEqual(byId["t-tool"], { amount: "99.00", sourceKey: tool.sourceKey });
  assert.deepEqual(plan.orphans.map((item) => item.id), ["t-gone"]);
  assert.deepEqual(plan.skipped.map((item) => item.row), [5]);
  const later = sheet.planSync(rows, [
    // Same content under an older key: matched, and the key moves to the content key.
    { id: "t-old-key", sourceType: "spreadsheet", sourceKey: "sheet:2026:r2", ...cloud.record },
    // A sponsor deal holds this payment: differences are reported, never written.
    { id: "t-claimed", sourceType: "spreadsheet", sourceKey: "sheet:2026:r3", sponsorDealId: "deal-1", ...sponsor.record, description: "Old text" },
  ]);
  assert.deepEqual(later.updates.map((update) => [update.id, update.changes]), [["t-old-key", { sourceKey: cloud.sourceKey }]]);
  assert.deepEqual(later.locked.map((entry) => [entry.id, entry.changes]), [["t-claimed", { description: "Sponsorship, part 1" }]]);
  assert.deepEqual(later.creates.map((entry) => entry.row), [4]);
  const fresh = sheet.planSync(rows, []);
  assert.equal(fresh.creates.length, 3);
  assert.equal(fresh.creates[0].record.sourceType, "spreadsheet");
});

test("classification fills only from agreeing history of the same provider and direction", () => {
  const item = (id, fields) => ({ id, transactionDate: "2026-09-01", entryType: "expense", ...fields });
  const plan = sheet.planClassification([
    item("a", { counterparty: "Example Tool", subtype: "Subscription", category: "Work-related tools", period: "Monthly" }),
    item("b", { counterparty: "example tool", subtype: "Subscription", category: "Work-related tools", period: "Yearly" }),
    item("c", { counterparty: "Example Tool" }),
    item("d", { counterparty: "Example Unknown" }),
    item("e", { counterparty: "Example Tool", entryType: "income" }),
    item("f", { counterparty: "Example Tool", transactionDate: "2024-01-01" }),
    item("g", { counterparty: "Example Tool", sponsorDealId: "deal-1" }),
  ], { since: "2025-01-01" });
  assert.deepEqual(plan.locked.map((entry) => entry.id), ["g"]);
  assert.deepEqual(plan.fills, [{ id: "c", transactionDate: "2026-09-01", counterparty: "Example Tool", changes: { subtype: "Subscription", category: "Work-related" } }]);
  assert.deepEqual(plan.unresolved.map((entry) => entry.id), ["d", "e"]);
});

test("sync is a dry run until --apply, then creates and updates through the API", async () => {
  const dir = exportDir();
  let calls = fakePortal({ "GET /api/bookkeeping/transactions": { items: [] } });
  let io = captureIo();
  assert.equal(await run(["bookkeeping", "sync", dir], io), 0);
  assert.ok(calls.every((call) => call.method === "GET"), "a dry run writes nothing");
  assert.match(io.text(), /dry-run: sheetRows 6, create 6, update 0, locked 0, unchanged 0, orphans 0, skipped 2/);

  calls = fakePortal({
    "GET /api/bookkeeping/transactions": { items: [] },
    "POST /api/bookkeeping/transactions": ({ body }) => ({ status: 201, body: { id: "new", ...body } }),
  });
  io = captureIo();
  assert.equal(await run(["bookkeeping", "sync", dir, "--apply", "--json"], io), 0);
  const result = io.json();
  assert.deepEqual(result.applied, { created: 6, updated: 0 });
  assert.equal(calls.filter((call) => call.method === "POST").length, 6);
});

test("sync --sheet reads every tab through the Sheets API with the dapier token", async () => {
  const google = [];
  const portal = fakePortal({ "GET /api/bookkeeping/transactions": { items: [] } });
  const portalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (!String(url).startsWith("https://sheets.googleapis.com/")) return portalFetch(url, options);
    google.push({ url: String(url), auth: options.headers?.Authorization });
    if (String(url).includes("?fields=")) return new Response(JSON.stringify({ sheets: [{ properties: { title: "2026" } }] }));
    return new Response(JSON.stringify({ valueRanges: [{ values: sheet.parseCsv(CURRENT).map((row) => row.map((cell) => (/^-?\d+(\.\d+)?$/.test(cell) ? Number(cell) : cell))) }] }));
  };
  process.env.DAPIER_ACCESS_TOKEN = "google-test-token";
  try {
    const io = captureIo();
    assert.equal(await run(["bookkeeping", "sync", "--sheet", "sheet-id", "--json"], io), 0);
    assert.equal(io.json().counts.create, 3);
    assert.ok(google.every((call) => call.auth === "Bearer google-test-token"));
    assert.match(google[1].url, /UNFORMATTED_VALUE/);
    assert.equal(portal.length, 1);
  } finally {
    delete process.env.DAPIER_ACCESS_TOKEN;
  }
});

test("set is a dry run by default and applies stored values through audited ledger update", async () => {
  const existing = { id: "ledger-123", category: null, subtype: null, amountEur: null };
  let calls = fakePortal({
    "GET /api/bookkeeping/transactions/ledger-123": existing,
    "PUT /api/bookkeeping/transactions/ledger-123": ({ body }) => ({ status: 200, body: { ...existing, ...body, audit: [{ action: "updated" }] } }),
  });
  let io = captureIo();
  assert.equal(await run(["bookkeeping", "set", "ledger-123", "--category", "Work-related", "--subtype", "Subscription", "--amount-eur", "578.8", "--rate-source", "ECB 30 Oct 2026"], io), 0);
  assert.deepEqual(calls.map((call) => call.method), ["GET"], "dry-run does not write");
  assert.match(io.text(), /dry-run: would update ledger-123/);
  assert.match(io.text(), /amountEur="578\.80"/);

  calls = fakePortal({
    "GET /api/bookkeeping/transactions/ledger-123": existing,
    "PUT /api/bookkeeping/transactions/ledger-123": ({ body }) => ({ status: 200, body: { ...existing, ...body, audit: [{ action: "updated" }] } }),
    "PUT /api/bookkeeping/transactions/ledger-123/classification": ({ body }) => ({ status: 200, body: { ...existing, ...body, audit: [{ action: "updated" }] } }),
  });
  io = captureIo();
  assert.equal(await run(["bookkeeping", "set", "ledger-123", "--category", "Refund", "--amount-eur", "578.80", "--rate-source", "ECB 30 Oct 2026", "--apply", "--json"], io), 0);
  assert.deepEqual(calls.map((call) => `${call.method} ${call.route}`), [
    "GET /api/bookkeeping/transactions/ledger-123",
    "PUT /api/bookkeeping/transactions/ledger-123",
    "PUT /api/bookkeeping/transactions/ledger-123/classification",
  ]);
  assert.deepEqual(calls[1].body, { amountEur: "578.80", rateSource: "ECB 30 Oct 2026" });
  assert.deepEqual(calls[2].body, { category: "Refund" });
  assert.equal(io.json().transaction.audit[0].action, "updated");
});

test("set classifies a payment a sponsor deal holds through the classification route only", async () => {
  const held = { id: "receipt-held", sourceType: "sponsor-receipt", sponsorDealId: "invented-deal", category: null, subtype: null };
  const calls = fakePortal({
    "GET /api/bookkeeping/transactions/receipt-held": held,
    "PUT /api/bookkeeping/transactions/receipt-held/classification": ({ body }) => ({ status: 200, body: { ...held, ...body } }),
  });
  const io = captureIo();
  assert.equal(await run(["bookkeeping", "set", "receipt-held", "--category", "Newsletter", "--subtype", "Sponsorship", "--apply", "--json"], io), 0);
  assert.deepEqual(calls.map((call) => `${call.method} ${call.route}`), [
    "GET /api/bookkeeping/transactions/receipt-held",
    "PUT /api/bookkeeping/transactions/receipt-held/classification",
  ]);
  assert.deepEqual(calls[1].body, { category: "Newsletter", subtype: "Sponsorship" });
  assert.equal(io.json().transaction.category, "Newsletter");
});

const reviewState = (overrides = {}) => ({
  period: "2043-02", pending: 2, unclassified: 1, ready: false,
  rows: [
    { id: "tx-ready", kind: "transaction", date: "2043-02-03", counterparty: "Invented Tool", amount: "12.00", currency: "EUR", review: "pending", classified: true },
    { id: "invoice-draft:abc", kind: "invoice-draft", date: "2043-02-10", counterparty: "Invented Host", amount: "8.57", currency: "EUR", review: "pending", classified: true, needs: "Verify and publish the invoice; it still lacks paid date" },
    { id: "tx-blank", kind: "transaction", date: "2043-02-12", counterparty: "Invented Shop", amount: "40.00", currency: "EUR", review: "reviewed", classified: false },
    { id: "tx-done", kind: "transaction", date: "2043-02-14", counterparty: "Invented Done", amount: "5.00", currency: "EUR", review: "reviewed", classified: true },
    { id: "tx-tax", kind: "transaction", date: "2043-02-15", counterparty: "Invented Tax Office", amount: "90.00", currency: "EUR", review: "exempt", classified: true },
  ],
  ...overrides,
});

test("list searches the ledger by text and month", async () => {
  const rows = [
    { id: "tx-a", transactionDate: "2043-02-03", amount: "-2100.00", currency: "EUR", counterparty: "Invented AI", description: "Ultra Annual Subscription", entryType: "Expense", subtype: "Subscription", category: "Work-related tools", period: "2043-02" },
    { id: "tx-b", transactionDate: "2043-02-01", amount: "-9.99", currency: "EUR", counterparty: "Invented Cafe", description: "Business lunch", period: "2043-02" },
    { id: "tx-c", transactionDate: "2043-01-15", amount: "500.00", currency: "EUR", counterparty: "Invented AI", description: "Refund", period: "2043-01" },
  ];
  fakePortal({ "GET /api/finance/summary": { months: [{ month: "2043-02", incomeNetOfVat: 0, expensesNetOfVat: 0, netProfitExVat: 0 }] }, "GET /api/bookkeeping/transactions": { items: rows } });
  const io = captureIo();
  assert.equal(await run(["bookkeeping", "list", "--search", "invented ai"], io), 0);
  const text = io.text();
  assert.match(text, /tx-a/);
  assert.match(text, /tx-c/);
  assert.doesNotMatch(text, /tx-b/);
  assert.match(text, /2 rows\./);

  const byMonth = captureIo();
  assert.equal(await run(["bookkeeping", "list", "--month", "2043-02"], byMonth), 0);
  assert.match(byMonth.text(), /tx-a/);
  assert.doesNotMatch(byMonth.text(), /tx-c/);
  assert.equal(await run(["bookkeeping", "list", "--month", "2043"], captureIo()), 2);
});

test("review lists what keeps a month's accountant outputs back", async () => {
  fakePortal({ "GET /api/bookkeeping/review": ({ query }) => { assert.equal(query.period, "2043-02"); return reviewState(); } });
  const io = captureIo();
  assert.equal(await run(["bookkeeping", "review", "2043-02"], io), 0);
  const text = io.text();
  assert.match(text, /^2043-02: 2 rows pending review, 1 row without a category\. The accountant outputs are refused until both are zero\./);
  assert.match(text, /Invented Tool {2}\[pending review\] {2}tx-ready/);
  assert.match(text, /Invented Host {2}\[pending review\] {2}invoice-draft:abc\n {6}Verify and publish the invoice; it still lacks paid date/);
  assert.match(text, /Invented Shop {2}\[no category\] {2}tx-blank/);
  assert.doesNotMatch(text, /Invented Done|Invented Tax Office/);

  fakePortal({ "GET /api/bookkeeping/review": reviewState({ pending: 0, unclassified: 0, ready: true, rows: [] }) });
  const ready = captureIo();
  assert.equal(await run(["bookkeeping", "review", "2043-02"], ready), 0);
  assert.match(ready.text(), /every row is reviewed and classified; the accountant outputs are available/);
  assert.equal(await run(["bookkeeping", "review", "2043"], captureIo()), 2);
});

test("review and mark use the same month-end row and refuse ambiguous or missing prefixes before writing", async () => {
  const period = "2043-02";
  const id = "abcd1234" + "0".repeat(56);
  const row = { ...reviewState().rows[0], date: "2043-02-28", id };
  const rows = [row];
  const calls = fakePortal({
    "GET /api/bookkeeping/review": ({ query }) => reviewState({ rows: query.period === period ? rows : [] }),
    "POST /api/bookkeeping/review/mark": () => ({ changed: 1, state: reviewState() }),
  });
  const list = captureIo();
  assert.equal(await run(["bookkeeping", "review", period, "--json"], list), 0);
  const prefix = list.json().rows[0].id.slice(0, 8);
  const preview = captureIo();
  assert.equal(await run(["bookkeeping", "mark-reviewed", period, prefix, "--json"], preview), 0);
  assert.deepEqual(preview.json().ids, [id]);
  assert.equal(await run(["bookkeeping", "mark-reviewed", period, prefix, id, "--apply"], captureIo()), 0);
  assert.deepEqual(calls.at(-1).body, { period, ids: [id] });
  assert.equal(await run(["bookkeeping", "mark-reviewed", "2043-03", prefix, "--apply"], captureIo()), 2);
  rows.push({ ...row, id: prefix + "1".repeat(56) });
  assert.equal(await run(["bookkeeping", "mark-reviewed", period, prefix, "--apply"], captureIo()), 2);
  assert.equal(calls.filter(({ method }) => method === "POST").length, 1);
});

test("mark-reviewed previews, then marks the named rows or every ready row on --apply; unmark-reviewed sets them back", async () => {
  const saved = (changed) => ({ period: "2043-02", changed, state: reviewState({ pending: 1 }) });
  let calls = fakePortal({
    "GET /api/bookkeeping/review": reviewState(),
    "POST /api/bookkeeping/review/mark": ({ body }) => saved(body.ids.length),
    "POST /api/bookkeeping/review/undo": ({ body }) => saved(body.ids.length),
  });
  let io = captureIo();
  assert.equal(await run(["bookkeeping", "mark-reviewed", "2043-02", "tx-ready"], io), 0);
  assert.deepEqual(calls.map((call) => call.method), [], "a dry run of named rows asks the portal nothing");
  assert.match(io.text(), /dry-run: would have 1 row of 2043-02 marked reviewed\. Add --apply to write\./);

  io = captureIo();
  assert.equal(await run(["bookkeeping", "mark-reviewed", "2043-02", "--all", "--apply"], io), 0);
  assert.deepEqual(calls.at(-1).body, { period: "2043-02", ids: ["tx-ready"] }, "--all takes the posted rows that are pending, never a draft");
  assert.match(io.text(), /2043-02: 1 row marked reviewed\. Still pending review: 1; without a category: 1\./);

  io = captureIo();
  assert.equal(await run(["bookkeeping", "unmark-reviewed", "2043-02", "tx-done", "tx-blank", "--apply", "--json"], io), 0);
  assert.equal(calls.at(-1).route, "/api/bookkeeping/review/undo");
  assert.deepEqual(calls.at(-1).body, { period: "2043-02", ids: ["tx-done", "tx-blank"] });
  assert.equal(io.json().changed, 2);

  for (const args of [["mark-reviewed", "2043-02"], ["mark-reviewed", "2043-02", "tx-ready", "--all"], ["unmark-reviewed", "2043-02", "--all"], ["mark-reviewed", "tx-ready"]]) {
    assert.equal(await run(["bookkeeping", ...args], captureIo()), 2, args.join(" "));
  }
});

test("a refused month output prints the plain refusal and where to see the rows", async () => {
  const refusal = {
    error: "February 2043 cannot be exported yet: 2 rows pending review, 1 row without a category.",
    code: "month_not_ready", reportPeriod: "2043-02",
    reasons: [{ code: "pending_review", count: 2, rowIds: ["tx-ready", "invoice-draft:abc"] }, { code: "unclassified", count: 1, rowIds: ["tx-blank"] }],
    rows: reviewState().rows.slice(0, 3).map((row) => ({ ...row, internal: "synthetic-secret-not-for-cli" })),
    token: "synthetic-secret-not-for-cli",
  };
  fakePortal({
    "GET /api/bookkeeping/reports/accountant": { status: 409, body: refusal },
    "GET /api/reconcile/months/2043-02/package": { status: 409, body: refusal },
    "POST /api/bookkeeping/review/mark": { status: 409, body: { error: "Verify and publish the invoice; it still lacks paid date", code: "review_refused", refused: [] } },
  });
  for (const args of [["api", "GET", "/api/bookkeeping/reports/accountant?period=2043-02&format=csv"], ["reconcile", "package", "2043-02", "--draft"]]) {
    const io = captureIo();
    assert.equal(await run(args, io), 5, args.join(" "));
    assert.deepEqual(io.errors, [`error: ${refusal.error}`, "Show the rows: dataops bookkeeping review 2043-02"]);
    assert.equal(io.text(), "");
  }
  const io = captureIo();
  assert.equal(await run(["api", "GET", "/api/bookkeeping/reports/accountant?period=2043-02&format=csv", "--json"], io), 5);
  const error = JSON.parse(io.errors.join("")).error;
  assert.equal(error.code, "month_not_ready");
  assert.deepEqual(error.details.reasons, [{ code: "pending_review", count: 2 }, { code: "unclassified", count: 1 }]);
  assert.deepEqual(error.details.rows.map((row) => [row.id, row.review, row.classified]), [["tx-ready", "pending", true], ["invoice-draft:abc", "pending", true], ["tx-blank", "reviewed", false]]);
  assert.doesNotMatch(io.errors.join(""), /synthetic-secret-not-for-cli/);

  const refused = captureIo();
  assert.equal(await run(["bookkeeping", "mark-reviewed", "2043-02", "invoice-draft:abc", "--apply"], refused), 5);
  assert.deepEqual(refused.errors, ["error: Verify and publish the invoice; it still lacks paid date"]);
});

test("sponsor receipt conversion uses the owner-aware canonical receipt route", async () => {
  const existing = { id: "receipt-synthetic", sourceType: "sponsor-receipt", amountEur: null };
  const calls = fakePortal({
    "GET /api/bookkeeping/transactions/receipt-synthetic": existing,
    "PUT /api/sponsor-crm/finance/receipts/receipt-synthetic/conversion": ({ body }) => ({
      status: 200, body: { ...existing, ...body, audit: [{ action: "receipt-conversion-updated" }] },
    }),
  });
  const io = captureIo();
  assert.equal(await run([
    "bookkeeping", "set", "receipt-synthetic", "--amount-eur", "578.8",
    "--rate-source", "ECB 30 Oct 2026", "--apply", "--json",
  ], io), 0);
  assert.deepEqual(calls.map((call) => call.route), [
    "/api/bookkeeping/transactions/receipt-synthetic",
    "/api/sponsor-crm/finance/receipts/receipt-synthetic/conversion",
  ]);
  assert.deepEqual(calls[1].body, { amountEur: "578.80", rateSource: "ECB 30 Oct 2026" });
  assert.equal(io.json().transaction.audit[0].action, "receipt-conversion-updated");
});

test("classify --apply writes only the filled fields", async () => {
  const calls = fakePortal({
    "GET /api/bookkeeping/transactions": {
      items: [
        { id: "a", transactionDate: "2026-08-01", entryType: "expense", counterparty: "Example Tool", subtype: "Subscription", category: "AI Tools" },
        { id: "b", transactionDate: "2026-09-01", entryType: "expense", counterparty: "Example Tool" },
      ],
    },
    "PUT /api/bookkeeping/transactions/b": ({ body }) => ({ id: "b", ...body }),
  });
  const io = captureIo();
  assert.equal(await run(["bookkeeping", "classify", "--apply"], io), 0);
  assert.deepEqual(calls.find((call) => call.method === "PUT").body, { subtype: "Subscription", category: "AI Tools" });
  assert.match(io.text(), /applied: updated 1, failed 0/);
});

const platformIncomeArgs = [
  "bookkeeping", "add-income",
  "--date", "2026-10-01",
  "--amount", "17.25",
  "--currency", "USD",
  "--counterparty", "Synthetic Learning Platform",
  "--reference", "synthetic-ref-2026-10-01",
  "--period", "2026-10",
  "--category", "Affiliate income",
  "--comment", "Synthetic affiliate payout; test statement SYN-1; received via test wallet.",
];

test("add-income is a dry run by default and records an idempotent platform payout on apply", async () => {
  const calls = fakePortal({
    "GET /api/bookkeeping/transactions": { items: [] },
    "POST /api/bookkeeping/transactions": ({ body }) => ({ status: 201, body: { id: "income-1", addedAt: "2026-11-01", ...body } }),
  });
  const dryIo = captureIo();
  assert.equal(await run([...platformIncomeArgs, "--json"], dryIo), 0);
  const dry = dryIo.json();
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.outcome, "would-create");
  assert.equal(dry.transaction.incomePeriod, "2026-10");
  assert.equal(dry.transaction.sourceKey, "platform-payout:synthetic-ref-2026-10-01");
  assert.equal(calls.filter((call) => call.method === "POST").length, 0);

  const applyIo = captureIo();
  assert.equal(await run([...platformIncomeArgs, "--apply", "--json"], applyIo), 0);
  const applied = applyIo.json();
  assert.equal(applied.mode, "apply");
  assert.equal(applied.outcome, "created");
  assert.equal(applied.transaction.addedAt, "2026-11-01");
  assert.equal(applied.transaction.entryType, "income");
  assert.equal(applied.transaction.amount, "17.25");
  const post = calls.find((call) => call.method === "POST");
  assert.equal(post.body.sourceType, "platform-payout");
  assert.equal(post.body.statementRef, "synthetic-ref-2026-10-01");
});

test("add-income replays an existing reference without writing and rejects conflicting details", async () => {
  const existing = {
    id: "income-1",
    transactionDate: "2026-10-01",
    amount: "17.25",
    currency: "USD",
    counterparty: "Synthetic Learning Platform",
    description: "Synthetic affiliate payout; test statement SYN-1; received via test wallet.",
    entryType: "income",
    statementRef: "synthetic-ref-2026-10-01",
    incomePeriod: "2026-10",
    category: "Affiliate income",
    comment: "Synthetic affiliate payout; test statement SYN-1; received via test wallet.",
    sourceType: "platform-payout",
    sourceKey: "platform-payout:synthetic-ref-2026-10-01",
    addedAt: "2026-11-01",
  };
  const calls = fakePortal({ "GET /api/bookkeeping/transactions": { items: [existing] } });
  const replayIo = captureIo();
  assert.equal(await run([...platformIncomeArgs, "--apply", "--json"], replayIo), 0);
  assert.equal(replayIo.json().outcome, "existing");
  assert.equal(calls.filter((call) => call.method === "POST").length, 0);

  const conflictIo = captureIo();
  assert.notEqual(await run([...platformIncomeArgs, "--amount", "19.00", "--apply"], conflictIo), 0);
  assert.match(conflictIo.errors.join("\n"), /reference.*different details/i);
  assert.equal(calls.filter((call) => call.method === "POST").length, 0);
});

const refundArgs = [
  "bookkeeping", "add-income", "--type", "refund",
  "--date", "2026-10-15",
  "--amount", "59.99",
  "--currency", "EUR",
  "--counterparty", "Synthetic Marketplace",
  "--reference", "SYN-CN-0001",
  "--comment", "Synthetic credit note for a returned ticket; credited to the vendor balance.",
];

test("add-income --type refund is a dry run by default and classifies a credit note, not a payout", async () => {
  const calls = fakePortal({ "GET /api/bookkeeping/transactions": { items: [] } });
  const io = captureIo();
  assert.equal(await run([...refundArgs, "--json"], io), 0);
  const dry = io.json();
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.outcome, "would-create");
  assert.equal(dry.transaction.sourceType, "credit-note");
  assert.equal(dry.transaction.sourceKey, "credit-note:SYN-CN-0001");
  assert.equal(dry.transaction.entryType, "expense");
  assert.equal(dry.transaction.subtype, "Refund");
  assert.equal(dry.transaction.category, "Refund", "the category defaults to Refund");
  assert.equal(dry.transaction.incomePeriod, undefined, "a credit note has no payout period");
  assert.equal(dry.transaction.statementRef, "SYN-CN-0001");
  assert.equal(calls.filter((call) => call.method === "POST").length, 0);

  const textIo = captureIo();
  assert.equal(await run(refundArgs, textIo), 0);
  assert.match(textIo.text(), /dry-run: would-create credit note 2026-10-15  59\.99 EUR  Synthetic Marketplace  number SYN-CN-0001/);
});

test("add-income --type refund applies with evidence links and replays without writing", async () => {
  const calls = fakePortal({
    "GET /api/bookkeeping/transactions": { items: [] },
    "POST /api/bookkeeping/transactions": ({ body }) => ({ status: 201, body: { id: "cn-1", addedAt: "2026-11-01", ...body } }),
    "POST /api/bookkeeping/links": ({ body }) => ({ status: 201, body: { id: `link-${body.documentId}`, outcome: "created", ...body } }),
  });
  const io = captureIo();
  assert.equal(await run([...refundArgs, "--document", "doc-proof-1", "--apply", "--json"], io), 0);
  const applied = io.json();
  assert.equal(applied.outcome, "created");
  assert.equal(applied.transaction.addedAt, "2026-11-01");
  const post = calls.find((call) => call.method === "POST" && call.route === "/api/bookkeeping/transactions");
  assert.equal(post.body.sourceType, "credit-note");
  assert.equal(post.body.sourceKey, "credit-note:SYN-CN-0001");
  assert.equal(post.body.subtype, "Refund");
  assert.equal(post.body.entryType, "expense");
  const link = calls.find((call) => call.method === "POST" && call.route === "/api/bookkeeping/links");
  assert.deepEqual(link.body, { documentId: "doc-proof-1", transactionId: "cn-1", coverageType: "evidence" });
  assert.deepEqual(applied.documents, [{ documentId: "doc-proof-1", linked: true }]);

  const existing = { id: "cn-1", addedAt: "2026-11-01", ...post.body };
  const replayCalls = fakePortal({
    "GET /api/bookkeeping/transactions": { items: [existing] },
    "POST /api/bookkeeping/links": ({ body }) => ({ status: 200, body: { id: `link-${body.documentId}`, outcome: "existing", ...body } }),
  });
  const replayIo = captureIo();
  assert.equal(await run([...refundArgs, "--document", "doc-proof-1", "--apply", "--json"], replayIo), 0);
  assert.equal(replayIo.json().outcome, "existing");
  assert.equal(replayCalls.filter((call) => call.route === "/api/bookkeeping/transactions" && call.method === "POST").length, 0);
  assert.equal(replayCalls.filter((call) => call.route === "/api/bookkeeping/links").length, 1, "relinking stays idempotent at the API");

  fakePortal({ "GET /api/bookkeeping/transactions": { items: [existing] } });
  const conflictIo = captureIo();
  assert.notEqual(await run([...refundArgs, "--amount", "49.99", "--apply"], conflictIo), 0);
  assert.match(conflictIo.errors.join("\n"), /credit note with different details/i);
});

test("refund replay rejects a row whose refund classification changed before linking evidence", async () => {
  const dryIo = captureIo();
  fakePortal({ "GET /api/bookkeeping/transactions": { items: [] } });
  assert.equal(await run([...refundArgs, "--json"], dryIo), 0);
  const existing = { ...dryIo.json().transaction, id: "changed-refund", subtype: "Payout" };
  const calls = fakePortal({ "GET /api/bookkeeping/transactions": { items: [existing] } });
  const io = captureIo();
  assert.notEqual(await run([...refundArgs, "--document", "proof", "--apply"], io), 0);
  assert.match(io.errors.join("\n"), /different details \(subtype\)/);
  assert.equal(calls.filter((call) => call.method !== "GET").length, 0);
});

test("add-income --type refund uploads --evidence PDFs and links them to the row", async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "credit-note-")), "SYN-CN-0002.pdf");
  writeFileSync(file, "%PDF-synthetic credit note");
  const calls = fakePortal({
    "GET /api/bookkeeping/transactions": { items: [] },
    "POST /api/bookkeeping/transactions": ({ body }) => ({ status: 201, body: { id: "cn-2", addedAt: "2026-11-01", ...body } }),
    "POST /api/bookkeeping/documents/prepare": ({ body }) => ({
      status: 201,
      body: { document: { id: `doc-${body.documentType}`, sha256: body.sha256 }, uploadUrl: "https://portal.test/upload?doc=1", uploadHeaders: {} },
    }),
    "PUT /upload": () => ({ status: 200, body: "" }),
    "POST /api/bookkeeping/documents/doc-other-evidence/complete": () => ({ status: 200, body: { document: { id: "doc-other-evidence" }, outcome: "created" } }),
    "POST /api/bookkeeping/links": ({ body }) => ({ status: 201, body: { id: `link-${body.documentId}`, outcome: "created", ...body } }),
  });
  const io = captureIo();
  assert.equal(await run([...refundArgs, "--reference", "SYN-CN-0002", "--evidence", file, "--apply", "--json"], io), 0);
  const prepared = calls.find((call) => call.method === "POST" && call.route === "/api/bookkeeping/documents/prepare");
  assert.equal(prepared.body.documentType, "other-evidence");
  assert.equal(prepared.body.sourceRef, "credit-note:SYN-CN-0002");
  assert.equal(prepared.body.originalFilename, "SYN-CN-0002.pdf");
  const upload = calls.find((call) => call.method === "PUT");
  assert.ok(upload, "the PDF bytes are uploaded once");
  const link = calls.find((call) => call.method === "POST" && call.route === "/api/bookkeeping/links");
  assert.equal(link.body.documentId, "doc-other-evidence");
  assert.equal(link.body.transactionId, "cn-2");
  assert.deepEqual(io.json().documents, [{ documentId: "doc-other-evidence", linked: true, uploaded: true }]);
});

test("add-income --type refund validates type and period and dry-runs evidence without writing", async () => {
  const calls = fakePortal({ "GET /api/bookkeeping/transactions": { items: [] } });
  const badType = captureIo();
  assert.notEqual(await run(["bookkeeping", "add-income", "--type", "payout", "--date", "2026-10-15"], badType), 0);
  assert.match(badType.errors.join("\n"), /--type must be platform-payout or refund/);

  const withPeriod = captureIo();
  assert.notEqual(await run([...refundArgs, "--period", "2026-10"], withPeriod), 0);
  assert.match(withPeriod.errors.join("\n"), /--period only applies to platform payouts/);

  const io = captureIo();
  assert.equal(await run([...refundArgs, "--document", "doc-proof-9"], io), 0);
  assert.match(io.text(), /would link document doc-proof-9/);
  assert.equal(calls.filter((call) => call.method === "POST").length, 0, "a dry run neither uploads nor links");
});

test("agent-guide documents dataops bookkeeping add-income", async () => {
  const io = captureIo();
  const code = await run(["agent-guide"], io);
  assert.equal(code, 0);
  assert.match(io.text(), /dataops bookkeeping add-income --date YYYY-MM-DD/);
  assert.match(io.text(), /under Platform payouts/);
  assert.match(io.text(), /--type refund/);
});

test("pending-document commands show the source and only cancel with --apply", async () => {
  const item = {
    id: "doc-interrupted", status: "cleanup-required", documentType: "invoice",
    sourceRef: "sponsor-deal:synthetic", uploadAuthorizationExpiresAt: "2026-10-01T10:00:00Z",
    canCancel: true,
  };
  const path = "/api/bookkeeping/documents";
  const calls = fakePortal({
    [`GET ${path}/pending`]: { items: [item] },
    [`POST ${path}/doc-interrupted/cancel`]: { outcome: "cancelled" },
  });
  const list = ["bookkeeping", "pending-documents", "--source-ref", item.sourceRef];
  const listing = captureIo();
  assert.equal(await run(list, listing), 0);
  assert.match(listing.text(), /doc-interrupted.*cleanup-required.*sponsor-deal:synthetic.*yes/);
  assert.deepEqual(calls[0].query, { sourceRef: item.sourceRef });
  const json = captureIo();
  assert.equal(await run([...list, "--json"], json), 0);
  assert.deepEqual(json.json().items, [item]);

  const cancel = ["bookkeeping", "cancel-document", item.id];
  assert.equal(await run(cancel, captureIo()), 0);
  assert.equal(calls.length, 2);
  const applied = captureIo();
  assert.equal(await run([...cancel, "--apply", "--json"], applied), 0);
  assert.equal(applied.json().outcome, "cancelled");
  assert.deepEqual(calls[2].body, {});
});

test("facts reads only unattached invoices and receipts that were not read yet", async () => {
  const calls = fakePortal({
    "GET /api/bookkeeping/documents": {
      items: [
        { id: "d-new", status: "active", documentType: "invoice", linkRefCount: 0 },
        { id: "d-read", status: "active", documentType: "invoice", linkRefCount: 0, facts: { method: "deterministic-text" } },
        { id: "d-attached", status: "active", documentType: "receipt", linkRefCount: 1 },
        { id: "d-statement", status: "active", documentType: "bank-statement", linkRefCount: 0 },
      ],
    },
    "POST /api/bookkeeping/documents/d-new/facts": { id: "d-new", facts: { method: "deterministic-stripe" } },
  });
  let io = captureIo();
  assert.equal(await run(["bookkeeping", "facts"], io), 0);
  assert.match(io.text(), /dry-run: 1 unattached/);
  assert.equal(calls.filter((call) => call.method === "POST").length, 0);
  io = captureIo();
  assert.equal(await run(["bookkeeping", "facts", "--apply"], io), 0);
  assert.match(io.text(), /applied: read 1 \(deterministic-stripe 1\), failed 0/);
});

test("bookkeeping show preserves stored fields and filters evidence links with GET only", async () => {
  const transaction = {
    id: "tx-one", transactionDate: "2026-10-15", amount: "59.99", currency: "EUR",
    entryType: "income", sourceType: "platform-payout", category: "Refund",
    counterparty: "Example Vendor", statementRef: "Example Bank", bankTransactionId: "bank-one",
    voidedAt: "2026-10-16T12:00:00Z", createdAt: "2026-10-15T12:00:00Z",
    updatedAt: "2026-10-16T12:00:00Z", updatedBy: "example-actor",
  };
  const link = { id: "link-one", transactionId: transaction.id, documentId: "doc-one", coverageType: "evidence" };
  const calls = fakePortal({
    "GET /api/bookkeeping/transactions/tx-one": transaction,
    "GET /api/bookkeeping/links": { items: [link, { transactionId: "other", documentId: "other-doc" }] },
  });
  for (const flags of [["--json"], []]) {
    const io = captureIo();
    assert.equal(await run(["bookkeeping", "show", "tx-one", ...flags], io), 0);
    assert.deepEqual(io.json(), { ...transaction, links: [link] });
  }
  assert.deepEqual(calls.map(({ method, route }) => [method, route]), [
    ["GET", "/api/bookkeeping/transactions/tx-one"], ["GET", "/api/bookkeeping/links"],
    ["GET", "/api/bookkeeping/transactions/tx-one"], ["GET", "/api/bookkeeping/links"],
  ]);
  assert.ok(calls.every(({ headers }) => headers.Authorization === "Bearer dops_test"));
});

test("bookkeeping show reports not found and unauthorized without further requests", async () => {
  for (const [status, error, exit] of [[404, "Not found", 4], [401, "Unauthorized", 3], [403, "Forbidden", 3]]) {
    const calls = fakePortal({ "GET /api/bookkeeping/transactions/missing": { status, body: { error } } });
    const io = captureIo();
    assert.equal(await run(["bookkeeping", "show", "missing", "--json"], io), exit);
    assert.equal(JSON.parse(io.errors[0]).error.status, status);
    assert.match(io.errors[0], new RegExp(error));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
  }
});

test("bookkeeping show requires exactly one id and encodes the path segment", async () => {
  const calls = fakePortal({
    "GET /api/bookkeeping/transactions/a%2Fb": { id: "a/b" },
    "GET /api/bookkeeping/links": { items: [] },
  });
  for (const ids of [[], ["one", "two"]])
    assert.equal(await run(["bookkeeping", "show", ...ids], captureIo()), 2);
  assert.equal(calls.length, 0);
  const io = captureIo();
  assert.equal(await run(["bookkeeping", "show", "a/b", "--json"], io), 0);
  assert.deepEqual(io.json(), { id: "a/b", links: [] });
});


test("TODO in either amount column skips a placeholder even with a valid other amount", () => {
  const rows = sheet.readTab("2030", sheet.parseCsv('Date,Provider,"Price, $","Price, EUR"\n2030-02-01,Example Pending,-43.25,-TODO\n2030-02-02,Example Pending,-TODO,-38.10'));
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.skip === "placeholder amount (TODO)"));
  assert.equal(sheet.planSync(rows, []).creates.length, 0);
});

test("explicit DataOps markers reuse canonical rows and preserve every existing field", () => {
  const source = 'Date,Provider,What,"Price, EUR",Statement,Category\n2030-02-01,Example Stale,Stale label,-43.25,Bank [dataops:canonical-id],Stale category';
  const rows = sheet.readTab("2030", sheet.parseCsv(source));
  const canonical = { id: "canonical-id", sourceType: "invoice", sourceKey: "native-source", transactionDate: "2030-02-03", paidDate: "2030-02-05", amount: "47.00", currency: "EUR", counterparty: "Example Corrected", category: "Verified", sponsorDealId: "held-deal", audit: [{ action: "verified" }] };
  const before = structuredClone(canonical);
  const plan = sheet.planSync(rows, [canonical]);
  assert.equal(plan.creates.length, 0);
  assert.equal(plan.updates.length, 0);
  assert.equal(plan.references[0].id, canonical.id);
  assert.deepEqual(canonical, before);
  assert.equal(plan.conflicts.length, 0);
});

test("invoice publication markers resolve an explicit ledger link without fuzzy amount/name pairing", () => {
  const rows = sheet.readTab("2030", sheet.parseCsv('Date,Provider,"Price, EUR",Statement\n2030-02-01,Example Vendor,-43.25,[dataops:draft-id]'));
  const ledger = [{ id: "credit-ledger", sourceType: "credit-note", sourceKey: "credit-note:synthetic-42", amount: "43.25", currency: "EUR" }];
  const plan = sheet.planSync(rows, ledger, { invoiceLinks: [{ id: "draft-id", ledgerTransactionId: "credit-ledger" }] });
  assert.equal(plan.creates.length, 0);
  assert.equal(plan.references[0].id, "credit-ledger");
  assert.equal(plan.updates.length, 0);
  const unrelated = sheet.planSync(rows, ledger);
  assert.equal(unrelated.creates.length, 0);
  assert.equal(unrelated.conflicts.length, 1);
  const unmarked = sheet.readTab("2030", sheet.parseCsv('Date,Provider,"Price, EUR"\n2030-02-01,Example Vendor,-43.25'));
  assert.equal(sheet.planSync(unmarked, ledger).creates.length, 1, "equal values never suppress separate native cash");
});

test("missing, malformed, multiple and ambiguous publication references cannot become new transactions", () => {
  const make = (ref) => sheet.readTab("2030", sheet.parseCsv(`Date,Provider,"Price, EUR",Statement\n2030-02-01,Example Vendor,-43.25,${ref}`));
  for (const ref of ["[dataops:missing]", "[dataops:]", "[dataops:a] [dataops:b]"]) {
    const plan = sheet.planSync(make(ref), []);
    assert.equal(plan.creates.length, 0);
    assert.equal(plan.conflicts.length, 1);
  }
  const ambiguous = sheet.planSync(make("[dataops:draft]"), [{ id: "first", invoiceId: "draft" }, { id: "second", invoiceId: "draft" }]);
  assert.equal(ambiguous.creates.length, 0);
  assert.match(ambiguous.conflicts[0].reason, /ambiguous/);
});

test("sync resolves a confirmed invoice ledger link through the CLI GET route", async () => {
  const draftId = "d".repeat(64);
  const dir = mkdtempSync(path.join(tmpdir(), "sync-linked-invoice-"));
  writeFileSync(path.join(dir, "2030.csv"), `Date,Provider,"Price, EUR",Statement\n2030-02-01,Example Vendor,-43.25,[dataops:${draftId}]`);
  const calls = fakePortal({
    "GET /api/bookkeeping/transactions": { items: [{ id: "linked-ledger", sourceKey: "credit-note:synthetic", sourceType: "credit-note" }] },
    [`GET /api/bookkeeping/invoices/${draftId}`]: { id: draftId, status: "confirmed", ledgerTransactionId: "linked-ledger" },
  });
  const io = captureIo();
  assert.equal(await run(["bookkeeping", "sync", dir, "--apply", "--json"], io), 0);
  assert.equal(io.json().counts.referenced, 1);
  assert.equal(io.json().counts.create, 0);
  assert.ok(calls.every((call) => call.method === "GET"));
});

test("sync apply refuses every write when a publication reference is unresolved", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sync-reference-conflict-"));
  writeFileSync(path.join(dir, "2030.csv"), 'Date,Provider,"Price, EUR",Statement\n2030-02-01,Example Missing,-43.25,[dataops:missing]\n2030-02-02,Example New,-12.00,');
  const calls = fakePortal({ "GET /api/bookkeeping/transactions": { items: [] } });
  const io = captureIo();
  assert.notEqual(await run(["bookkeeping", "sync", dir, "--apply"], io), 0);
  assert.match(io.errors.join(" "), /no writes performed/);
  assert.ok(calls.every((call) => call.method === "GET"));
});


test("draft lookup absence stays a conflict and lookup denial is not an empty result", async () => {
  const draftId = "e".repeat(64);
  const dir = mkdtempSync(path.join(tmpdir(), "sync-draft-lookup-"));
  writeFileSync(path.join(dir, "2030.csv"), `Date,Provider,"Price, EUR",Statement\n2030-02-01,Example Vendor,-43.25,[dataops:${draftId}]`);
  for (const status of [404, 403]) {
    const calls = fakePortal({
      "GET /api/bookkeeping/transactions": { items: [] },
      [`GET /api/bookkeeping/invoices/${draftId}`]: { status, body: { error: "synthetic lookup failure" } },
    });
    const io = captureIo();
    const exit = await run(["bookkeeping", "sync", dir, "--json"], io);
    if (status === 404) {
      assert.equal(exit, 0);
      assert.equal(io.json().counts.conflicts, 1);
      assert.equal(io.json().counts.create, 0);
    } else assert.notEqual(exit, 0);
    assert.ok(calls.every((call) => call.method === "GET"));
  }
});

test("an invoiceId source link reuses the ledger and voided references stay unresolved", () => {
  const rows = sheet.readTab("2030", sheet.parseCsv('Date,Provider,"Price, EUR",Statement\n2030-02-01,Example Vendor,-43.25,[dataops:invoice-source]'));
  const ledger = { id: "ledger-target", invoiceId: "invoice-source", sourceType: "invoice" };
  assert.equal(sheet.planSync(rows, [ledger]).references[0].id, "ledger-target");
  const voided = sheet.planSync(rows, [{ ...ledger, voidStatus: "voided" }]);
  assert.equal(voided.conflicts.length, 1);
  assert.equal(voided.creates.length, 0);
});

test("accountant-report prints the bare report content and passes period and format", async () => {
  const content = "Date,Counterparty,Amount\n2043-02-01,Example Vendor,-12.00\n";
  const calls = fakePortal({
    "GET /api/bookkeeping/reports/accountant": { reportPeriod: "2043-02", format: "csv", count: 1, excludedCount: 0, content },
  });
  const io = captureIo();
  assert.equal(await run(["bookkeeping", "accountant-report", "2043-02"], io), 0);
  assert.deepEqual(calls[0].query, { period: "2043-02", format: "csv" });
  assert.equal(io.text(), content.replace(/\n$/, ""));

  const jsonIo = captureIo();
  assert.equal(await run(["bookkeeping", "accountant-report", "2043-02", "--format", "tsv", "--json"], jsonIo), 0);
  assert.deepEqual(calls[1].query, { period: "2043-02", format: "tsv" });
  assert.equal(jsonIo.json().count, 1);
});

test("accountant-report refuses a bad period or format before calling the portal", async () => {
  const calls = fakePortal({ "GET /api/bookkeeping/reports/accountant": {} });
  assert.equal(await run(["bookkeeping", "accountant-report"], captureIo()), 2);
  assert.equal(await run(["bookkeeping", "accountant-report", "2043-13"], captureIo()), 2);
  assert.equal(await run(["bookkeeping", "accountant-report", "2043-02", "--format", "pdf"], captureIo()), 2);
  assert.equal(calls.length, 0);
});

test("vat-report prints VAT by month and passes --year", async () => {
  const payload = {
    months: [
      { month: "2043-02", currency: "EUR", outputVat: 190, inputVat: 57, net: 133, transactionCount: 3 },
      { month: "2043-01", currency: "EUR", outputVat: 95, inputVat: 19, net: 76, transactionCount: 2 },
    ],
    transactions: [{ id: "tx-a" }, { id: "tx-b" }, { id: "tx-c" }, { id: "tx-d" }, { id: "tx-e" }],
  };
  const calls = fakePortal({ "GET /api/bookkeeping/reports/vat": payload });
  const io = captureIo();
  assert.equal(await run(["bookkeeping", "vat-report", "--year", "2043"], io), 0);
  assert.deepEqual(calls[0].query, { year: "2043" });
  assert.match(io.text(), /2043-02\s+EUR\s+190\.00\s+57\.00\s+133\.00\s+3/);
  assert.match(io.text(), /5 transactions with VAT in 2043\./);

  const jsonIo = captureIo();
  assert.equal(await run(["bookkeeping", "vat-report", "--json"], jsonIo), 0);
  assert.deepEqual(calls[1].query, {});
  assert.deepEqual(jsonIo.json(), payload);

  assert.equal(await run(["bookkeeping", "vat-report", "--year", "43"], captureIo()), 2);
  assert.equal(calls.length, 2);
});

test("reports lists the existing monthly snapshots, newest month first", async () => {
  const payload = {
    items: [
      { id: "report-a", month: "2043-01", status: "generated", archiveDocumentId: "doc-a", transactionIds: ["tx-a"], documentIds: ["doc-1", "doc-2"], reconciliation: { transactionCount: 4, excludedTransactionCount: 1, documentCount: 2, businessStatementCount: 2 } },
      { id: "report-b", month: "2043-02", status: "ready", transactionIds: [], documentIds: [], reconciliation: { transactionCount: 2, excludedTransactionCount: 0, documentCount: 3, businessStatementCount: 2 } },
    ],
  };
  const calls = fakePortal({ "GET /api/bookkeeping/reports": payload });
  const io = captureIo();
  assert.equal(await run(["bookkeeping", "reports"], io), 0);
  assert.deepEqual(calls.map((call) => `${call.method} ${call.route}`), ["GET /api/bookkeeping/reports"]);
  const lines = io.text().split("\n");
  assert.match(lines[1], /2043-02\s+ready\s+2\s+0\s+3/);
  assert.match(lines[2], /2043-01\s+generated\s+4\s+1\s+2\s+doc-a\s+report-a/);
  assert.match(io.text(), /2 snapshots\./);

  const jsonIo = captureIo();
  assert.equal(await run(["bookkeeping", "reports", "--json"], jsonIo), 0);
  assert.deepEqual(jsonIo.json(), payload);
});

test("ledger search shows void status and reason while the active list excludes voids", async () => {
  fakePortal({ "GET /api/finance/summary": { months: [{ month: "2043-02", incomeNetOfVat: 0, expensesNetOfVat: 0, netProfitExVat: 0 }] }, "GET /api/bookkeeping/transactions": ({ query }) => ({ items: query.includeVoided === "true"
    ? [{ id: "zero", counterparty: "Example", transactionDate: "2043-02-01", voidStatus: "voided", voidReason: "Owner exclusion" }] : [] }) });
  const io = captureIo();
  assert.equal(await run(["bookkeeping", "list", "--month", "2043-02", "--search", "Example"], io), 0);
  assert.match(io.text(), /\[voided\] Owner exclusion/);
  const active = captureIo();
  assert.equal(await run(["bookkeeping", "list", "--month", "2043-02"], active), 0);
  assert.match(active.text(), /0 rows/);
});

test("month list keeps all sources and review states on the paid date with the Finance totals", async () => {
  const months = [10, 11, 12].map((n) => ({
    month: `2043-${n}`, incomeNetOfVat: 110 + n, expensesNetOfVat: n - 11.25, netProfitExVat: 121.25,
  }));
  const items = months.flatMap(({ month }) => Array.from({ length: 51 }, (_, i) => ({
    id: month + i, transactionDate: "2043-09-30", paidDate: month + "-01", period: "2043-09",
    sourceType: ["invoice", "statement", "manual"][i % 3], reviewed: i % 2 === 0,
  })));
  fakePortal({
    "GET /api/bookkeeping/transactions": { items },
    "GET /api/finance/summary": ({ query }) => {
      assert.equal(query.year, "2043");
      return { months };
    },
  });
  for (const totals of months) {
    const io = captureIo();
    assert.equal(await run(["bookkeeping", "list", "--month", totals.month, "--json"], io), 0);
    assert.deepEqual(io.json().totals, totals);
    assert.equal(io.json().items.length, 51);
    assert.ok(io.json().items.every((item) => item.paidDate.startsWith(totals.month)));
  }
});
