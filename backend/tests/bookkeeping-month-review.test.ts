import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { getClient } from "../src/db/client";
import { createDocumentLink, getBookkeepingItem, putBookkeepingItem } from "../src/db/bookkeeping";
import { paymentRowDigest, type InvoiceDisposition } from "../src/finance/accountantReadiness";
import { isClassified, monthReviewState, MonthNotReadyError, notReadyReasons } from "../src/finance/monthReview";
import type { Invoice } from "../src/invoices/model";
import { createInvoice } from "../src/invoices/store";
import type { MonthRow } from "../src/reconcile/month";
import { attachProof, buildMonths, closeMonth, monthPackage } from "../src/reconcile/monthService";
import { saveStatement } from "../src/reconcile/service";
import { handleBookkeepingRoutes } from "../src/routes/bookkeeping";
import { handleReconcileRoutes } from "../src/routes/reconcile";
import { createUserWithId } from "../src/db/users";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { TABLE_BOOKKEEPING, TABLE_INTAKE } from "../src/db/tableNames";
import { createTables, startLocal, stopLocal } from "../scripts/local-dynamodb";

const draft = (id: string, fields: Invoice["fields"], createdAt = "2041-03-20T10:00:00.000Z"): Invoice => ({
  id, revision: 1, status: "pending", fields,
  extraction: { method: "synthetic", evidence: [], issues: [] },
  source: { intakeItemIds: [], artifactId: `artifact-${id}`, checksum: "0".repeat(64) },
  destinations: { dropbox: { state: "pending", operationId: "a" }, sheets: { state: "pending", operationId: "b" } },
  audit: [], createdAt, updatedAt: createdAt,
});

describe("month review state", () => {
  const period = "2041-03";
  const tx = (id: string, extra: Record<string, unknown> = {}) => ({
    id, transactionDate: `${period}-05`, counterparty: `Invented ${id}`, description: "Invented service",
    amount: "10.00", currency: "EUR", entryType: "expense", category: "Consulting", ...extra,
  });
  const state = (transactions: Array<Record<string, unknown>>, extra: Partial<Parameters<typeof monthReviewState>[0]> = {}) =>
    monthReviewState({ period, transactions, invoices: [], monthRows: [], dispositions: {}, ...extra });

  it("keeps a posted row pending until it carries an explicit mark", () => {
    const result = state([tx("plain"), tx("marked", { reviewedAt: "2041-04-01T08:00:00.000Z", reviewedBy: "invented-admin" })]);
    assert.deepEqual(result.rows.map((row) => [row.id, row.review]), [["marked", "reviewed"], ["plain", "pending"]]);
    assert.equal(result.rows[0].reviewedBy, "invented-admin");
    assert.equal(result.pending, 1);
    assert.equal(result.ready, false);
    assert.equal(result.rows[1].needs, undefined, "a posted row can be marked as it is");
  });

  it("exempts tax, health-insurance and owner-withdrawal rows and rows reconciliation excludes", () => {
    const result = state([
      tx("tax", { category: "Taxes" }),
      tx("health", { category: "Health Insurance" }),
      tx("draw", { category: "Owner pay", ownerPayType: "draw" }),
      tx("transfer", { category: "" }),
    ], { excludedLedgerIds: new Set(["transfer"]) });
    assert.deepEqual(result.rows.map((row) => row.review), ["exempt", "exempt", "exempt", "exempt"]);
    assert.ok(result.rows.every((row) => row.classified && row.exempt));
    assert.equal(result.ready, true);
  });

  it("counts an expense without a category as unclassified whatever its Type; income, a blank Type and a recorded statement fee do not count", () => {
    const reviewed = { reviewedAt: "2041-04-01T08:00:00.000Z", reviewedBy: "invented-admin" };
    const result = state([
      tx("no-category", { ...reviewed, category: "", subtype: "Subscription" }),
      tx("no-type", { ...reviewed, subtype: "" }),
      tx("income", { ...reviewed, entryType: "income", category: undefined, subtype: undefined }),
      tx("fee", { ...reviewed, category: undefined }),
      tx("no-direction", { ...reviewed, entryType: undefined }),
    ], { feeLedgerIds: new Set(["fee"]) });
    assert.deepEqual(result.rows.map((row) => [row.id, row.classified]),
      [["fee", true], ["income", true], ["no-category", false], ["no-direction", false], ["no-type", true]]);
    assert.equal(result.pending, 0);
    assert.equal(result.unclassified, 2);
    assert.equal(result.ready, false);
  });

  it("classifies a split payment by its invoice rows, each falling back to the payment's category", () => {
    const allocation = (documentId: string, category?: string) => ({
      documentId, counterparty: "Invented Part", description: "Invented part", amount: "5.00", currency: "EUR", ...(category ? { category } : {}),
    });
    assert.equal(isClassified(tx("a", { category: "", allocations: [allocation("d1", "Tools"), allocation("d2", "Tools")] })), true);
    assert.equal(isClassified(tx("b", { category: "", allocations: [allocation("d1", "Tools"), allocation("d2")] })), false);
    assert.equal(isClassified(tx("c", { category: "Tools", allocations: [allocation("d1"), allocation("d2")] })), true);
  });

  it("selects rows by cash date and leaves voided rows and other months out", () => {
    const result = state([
      tx("paid-here", { transactionDate: "2041-02-27", paidDate: `${period}-02` }),
      tx("paid-later", { paidDate: "2041-04-02" }),
      tx("voided", { voidStatus: "voided" }),
      tx("pulled-in", { transactionDate: "2041-02-27" }),
    ], { alsoTransactionIds: new Set(["pulled-in"]) });
    assert.deepEqual(result.rows.map((row) => row.id).sort(), ["paid-here", "pulled-in"]);
  });

  it("keeps an invoice draft pending and says what verification still needs", () => {
    const result = state([], { invoices: [
      draft("a".repeat(64), { counterparty: "Invented Host", description: "Hosting", invoiceNumber: "INV-1", transactionDate: `${period}-30`, amount: "81.30", currency: "EUR" }),
      draft("b".repeat(64), { counterparty: "Invented Other", transactionDate: "2041-04-02" }),
      draft("c".repeat(64), { counterparty: "Invented Undated" }, `${period}-11T09:00:00.000Z`),
      { ...draft("d".repeat(64), { transactionDate: `${period}-03` }), status: "rejected" },
    ] });
    assert.deepEqual(result.rows.map((row) => row.id), [`invoice-draft:${"c".repeat(64)}`, `invoice-draft:${"a".repeat(64)}`]);
    const row = result.rows[1];
    assert.equal(row.review, "pending");
    assert.equal(row.classified, true, "a draft is classified when it is verified");
    assert.match(row.needs!, /Verify and publish the invoice; it still lacks payment evidence, merchant account, paid date, paid amount in EUR/);
  });

  it("does not list a draft that is already booked", () => {
    const id = "e".repeat(64);
    const result = state([tx("booked", { invoiceId: id, reviewedAt: "2041-04-01T08:00:00.000Z" })], {
      invoices: [draft(id, { transactionDate: `${period}-05` })],
    });
    assert.deepEqual(result.rows.map((row) => row.id), ["booked"]);
  });

  it("counts a draft with a valid unpaid or deferred decision as reviewed by that decision, and pending again once the row changes", () => {
    const id = "f".repeat(64);
    const monthRow: MonthRow = {
      id: `ledger:${id}`, date: `${period}-30`, counterparty: "Invented Host", amount: "-81.30", currency: "EUR",
      documents: [{ id: `artifact-${id}` }], status: "payment-proof-missing",
    };
    const disposition: InvoiceDisposition = {
      reportPeriod: period, kind: "deferred", targetPeriod: "2041-04", reason: "Collected next month", evidence: "Invented vendor notice",
      rowDigest: paymentRowDigest(monthRow, period), by: "invented-admin", at: "2041-04-01T09:00:00.000Z",
    };
    const invoices = [draft(id, { counterparty: "Invented Host", transactionDate: `${period}-30`, amount: "81.30", currency: "EUR" })];
    const result = state([], { invoices, monthRows: [monthRow], dispositions: { [monthRow.id]: disposition } });
    assert.deepEqual(result.rows.map((row) => [row.review, row.disposition, row.reviewedBy, row.reviewedAt]),
      [["reviewed", "deferred", "invented-admin", "2041-04-01T09:00:00.000Z"]]);
    assert.equal(result.ready, true);
    const changed = state([], { invoices, monthRows: [{ ...monthRow, amount: "-82.30" }], dispositions: { [monthRow.id]: disposition } });
    assert.equal(changed.rows[0].review, "pending");
    // The open invoice is carried on the page only: it is no row of the next
    // month's review, so it cannot hold that month's export back.
    const next = monthReviewState({ period: "2041-04", transactions: [], invoices, monthRows: [], dispositions: {} });
    assert.deepEqual([next.rows, next.ready], [[], true]);
    // Paid and published, it is a row of the month it was paid in and of no other.
    const paid = { id: "paid", invoiceId: id, transactionDate: `${period}-30`, paidDate: "2041-04-03", counterparty: "Invented Host",
      amount: "81.30", currency: "EUR", entryType: "expense", category: "Consulting", reviewedAt: "2041-04-04T08:00:00.000Z" };
    assert.deepEqual(state([paid], { invoices, monthRows: [monthRow], dispositions: { [monthRow.id]: disposition } }).rows, []);
    assert.deepEqual(monthReviewState({ period: "2041-04", transactions: [paid], invoices, monthRows: [], dispositions: {} }).rows.map((row) => [row.id, row.review]),
      [["paid", "reviewed"]]);
  });

  it("keeps a statement line awaiting its receipt pending and leaves recorded statement lines out", () => {
    const bank = (key: string) => ({ key, accountId: "invented-bank", date: `${period}-09`, amount: "-12.00", currency: "EUR", counterparty: "Invented Shop", reference: "", statementId: "s" });
    const row = (key: string, extra: Partial<MonthRow> = {}): MonthRow => ({
      id: key, date: `${period}-09`, counterparty: "Invented Shop", amount: "-12.00", currency: "EUR",
      bank: bank(key) as MonthRow["bank"], documents: [], status: "no-invoice", ...extra,
    });
    const result = state([tx("from-statement", { sourceKey: "statement:booked", reviewedAt: "2041-04-01T08:00:00.000Z" })], { monthRows: [
      row("awaiting"),
      row("fee", { status: "matched", exception: { kind: "bank_fee", proof: "bank-row", satisfied: true } }),
      row("tax", { tax: true }),
      row("booked"),
    ] });
    assert.deepEqual(result.rows.map((item) => [item.id, item.kind, item.review]), [
      ["from-statement", "transaction", "reviewed"], ["statement:awaiting", "statement-line", "pending"],
    ]);
    assert.match(result.rows[1].needs!, /receipt or invoice/);
  });

  it("words the refusal with both counts and carries one code with a reason per cause", () => {
    assert.equal(notReadyReasons({ pending: 3, unclassified: 5 }), "3 rows pending review, 5 rows without a category");
    assert.equal(notReadyReasons({ pending: 1, unclassified: 0 }), "1 row pending review");
    assert.equal(notReadyReasons({ pending: 0, unclassified: 1 }), "1 row without a category");
    const error = new MonthNotReadyError(state([tx("pending", { category: "" }), tx("blank", { category: "", reviewedAt: "2041-04-01T08:00:00.000Z" })]));
    assert.equal(error.message, "March 2041 cannot be exported yet: 1 row pending review, 2 rows without a category.");
    const body = error.body();
    assert.equal(body.code, "month_not_ready");
    assert.equal(body.reportPeriod, period);
    assert.deepEqual(body.reasons, [
      { code: "pending_review", count: 1, rowIds: ["pending"] },
      { code: "unclassified", count: 2, rowIds: ["blank", "pending"] },
    ]);
    assert.deepEqual(body.rows.map((row) => row.id), ["blank", "pending"]);
  });
});

describe("review actions and the export gate", () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    client = await getClient(await startLocal());
    await createTables(client);
    await createUserWithId(client, "invented-admin", { email: "invented-admin@example.test", name: "Invented Admin", role: "admin" } as never);
  });
  after(async () => { await stopLocal(); });

  const call = async (method: string, path: string, body?: unknown, query?: Record<string, string>, user = "invented-admin") => {
    const response = await handleBookkeepingRoutes(path, method, {
      httpMethod: method, path, headers: { "x-user-id": user }, body: body === undefined ? null : JSON.stringify(body),
      queryStringParameters: query || null,
    }, client, true);
    return { status: response.statusCode, body: JSON.parse(response.body) };
  };
  const payment = async (id: string, period: string, extra: Record<string, unknown> = {}) => {
    await putBookkeepingItem(client, "bookkeeping", {
      id, transactionDate: `${period}-06`, paidDate: `${period}-06`, counterparty: `Invented ${id}`, description: "Invented service",
      amount: "31.00", currency: "EUR", entryType: "expense", category: "Consulting", ...extra,
    });
    const document = (await putBookkeepingItem(client, "document", { id: `proof-${id}`, status: "active", documentType: "receipt", originalFilename: "invented.pdf" })).item;
    await createDocumentLink(client, { documentId: document.id, transactionId: id, coverageType: "evidence" });
    await attachProof(client, period, "invented-operator", id, document.id);
  };
  const report = (period: string, format = "csv") => call("GET", "/api/bookkeeping/reports/accountant", undefined, { period, format });
  const mark = (period: string, ids: string[], user?: string) => call("POST", "/api/bookkeeping/review/mark", { period, ids }, undefined, user);
  const undo = (period: string, ids: string[]) => call("POST", "/api/bookkeeping/review/undo", { period, ids });

  it("applies a short fee row ID from the selected review month and refuses ambiguous batches", async () => {
    const period = "2044-12";
    const prefix = "ab12cd34";
    const id = prefix + "0".repeat(56);
    const fee = { amount: "42.20", currency: "EUR", category: "Bank fees", transactionDate: "2044-12-12" };
    await payment(id, period, { ...fee, paidDate: fee.transactionDate });
    const list = await call("GET", "/api/bookkeeping/review", undefined, { period });
    const row = list.body.rows.find((item: { id: string }) => item.id === id);
    assert.deepEqual([row.date, row.review], [fee.transactionDate, "pending"]);
    const applied = await mark(period, [row.id.slice(0, 8)]);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.changed, 1);
    assert.equal((await getBookkeepingItem(client, "bookkeeping", id))?.reviewedBy, "invented-admin");
    assert.equal((await undo(period, [prefix])).body.changed, 1);
    assert.equal((await mark("2045-01", [prefix])).status, 409);

    const other = prefix + "1".repeat(56);
    await payment(other, period, { transactionDate: "2044-12-31", paidDate: "2044-12-31" });
    const rejected = await mark(period, [id, prefix]);
    assert.equal(rejected.status, 409);
    assert.match(rejected.body.refused[0].reason, /Ambiguous/);
    for (const key of [id, other]) assert.equal((await getBookkeepingItem(client, "bookkeeping", key))?.reviewedAt, undefined);
    const boundary = await mark(period, [other.slice(0, 9), other]);
    assert.equal(boundary.body.changed, 1);
    assert.equal((await getBookkeepingItem(client, "bookkeeping", other))?.reviewedBy, "invented-admin");
  });

  it("refuses every month output while a row is pending, and serves them once the last row is marked", async () => {
    const period = "2042-01";
    await payment("review-a", period);
    await payment("review-b", period);
    const state = await call("GET", "/api/bookkeeping/review", undefined, { period });
    assert.equal(state.status, 200);
    assert.deepEqual([state.body.pending, state.body.unclassified, state.body.ready], [2, 0, false]);

    const expected = "January 2042 cannot be exported yet: 2 rows pending review.";
    for (const format of ["csv", "tsv", "html"]) {
      const refused = await report(period, format);
      assert.equal(refused.status, 409);
      assert.equal(refused.body.code, "month_not_ready");
      assert.equal(refused.body.error, expected);
      assert.deepEqual(refused.body.reasons, [{ code: "pending_review", count: 2, rowIds: ["review-a", "review-b"] }]);
      assert.equal(refused.body.content, undefined);
    }
    const snapshot = await call("POST", "/api/bookkeeping/reports/snapshot", { month: period });
    assert.deepEqual([snapshot.status, snapshot.body.code, snapshot.body.error], [409, "month_not_ready", expected]);
    const stored = (await putBookkeepingItem(client, "report", { id: "review-ready-report", month: period, status: "ready", transactionIds: ["review-a", "review-b"], documentIds: [] })).item;
    const archive = await call("POST", `/api/bookkeeping/reports/${stored.id}/archive`);
    assert.deepEqual([archive.status, archive.body.code], [409, "month_not_ready"]);
    await assert.rejects(() => monthPackage(client, period, { draft: true }), (error: unknown) =>
      error instanceof MonthNotReadyError && error.message === expected);
    const packageRoute = await handleReconcileRoutes(`/api/reconcile/months/${period}/package`, "GET", {
      httpMethod: "GET", path: `/api/reconcile/months/${period}/package`, headers: { "x-user-id": "invented-admin" },
      queryStringParameters: { draft: "true" }, body: null,
    }, client);
    assert.equal(packageRoute.statusCode, 409);
    assert.deepEqual([JSON.parse(packageRoute.body).code, JSON.parse(packageRoute.body).error], ["month_not_ready", expected]);

    assert.equal((await mark(period, ["review-a"])).body.state.pending, 1);
    assert.equal((await report(period)).body.error, "January 2042 cannot be exported yet: 1 row pending review.");
    const last = await mark(period, ["review-b"]);
    assert.deepEqual([last.status, last.body.changed, last.body.state.ready], [200, 1, true]);
    const served = await report(period);
    assert.equal(served.status, 200, JSON.stringify(served.body));
    assert.equal(served.body.count, 2);
    assert.equal((await monthPackage(client, period, { draft: true })).csv, served.body.content);
  });

  it("records who marked a row and when, and undoes it", async () => {
    const period = "2042-02";
    await payment("who-a", period);
    const marked = await mark(period, ["who-a"], "invented-reviewer");
    assert.equal(marked.status, 200);
    const row = marked.body.state.rows.find((item: any) => item.id === "who-a");
    assert.equal(row.review, "reviewed");
    assert.equal(row.reviewedBy, "invented-reviewer");
    assert.ok(Number.isFinite(Date.parse(row.reviewedAt)));
    const stored = await getBookkeepingItem(client, "bookkeeping", "who-a");
    assert.equal(stored?.reviewedBy, "invented-reviewer");
    assert.equal(stored?.reviewedAt, row.reviewedAt);
    assert.deepEqual((stored?.audit as any[]).at(-1), { action: "reviewed", actor: "invented-reviewer", at: row.reviewedAt });

    assert.equal((await mark(period, ["who-a"], "invented-other")).body.changed, 0, "marking again changes nothing");
    assert.equal((await getBookkeepingItem(client, "bookkeeping", "who-a"))?.reviewedBy, "invented-reviewer");

    const undone = await undo(period, ["who-a"]);
    assert.deepEqual([undone.status, undone.body.changed, undone.body.state.pending], [200, 1, 1]);
    const after = await getBookkeepingItem(client, "bookkeeping", "who-a");
    assert.equal(after?.reviewedAt, undefined);
    assert.equal(after?.reviewedBy, undefined);
    assert.equal((after?.audit as any[]).at(-1).action, "review-undone");
    assert.equal((await report(period)).body.code, "month_not_ready");
  });

  it("keeps the mark through an edit and never accepts one through the transaction API", async () => {
    const period = "2042-03";
    await payment("edit-a", period);
    const forged = await call("PUT", "/api/bookkeeping/transactions/edit-a", { comment: "Invented note", reviewedAt: "2042-04-01T00:00:00.000Z", reviewedBy: "invented-forger" });
    assert.equal(forged.status, 200);
    assert.equal(forged.body.reviewedAt, undefined);
    await mark(period, ["edit-a"]);
    const edited = await call("PUT", "/api/bookkeeping/transactions/edit-a", { comment: "Invented second note" });
    assert.equal(edited.body.reviewedBy, "invented-admin");
    const created = await call("POST", "/api/bookkeeping/transactions", {
      transactionDate: `${period}-09`, counterparty: "Invented New", description: "Invented new service", amount: "5.00", currency: "EUR",
      reviewedAt: "2042-04-01T00:00:00.000Z", reviewedBy: "invented-forger",
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.reviewedAt, undefined, "a new row starts pending");
  });

  it("refuses rows that are not ready, exempt or not in the month, and changes nothing when one of several is refused", async () => {
    const period = "2042-04";
    await payment("refuse-a", period);
    await payment("refuse-tax", period, { category: "Taxes" });
    const invoiceId = "9".repeat(64);
    await createInvoice(client, draft(invoiceId, { counterparty: "Invented Host", transactionDate: `${period}-12`, amount: "8.57", currency: "EUR" }, `${period}-12T08:00:00.000Z`));

    const draftRefused = await mark(period, [`invoice-draft:${invoiceId}`]);
    assert.equal(draftRefused.status, 409);
    assert.equal(draftRefused.body.code, "review_refused");
    assert.match(draftRefused.body.error, /^Verify and publish the invoice; it still lacks /);

    const exempt = await mark(period, ["refuse-tax"]);
    assert.deepEqual([exempt.status, exempt.body.code], [409, "review_refused"]);
    assert.match(exempt.body.error, /stay out of the accountant outputs/);

    const elsewhere = await mark(period, ["who-a"]);
    assert.equal(elsewhere.body.error, "Not a row of April 2042");

    const several = await mark(period, ["refuse-a", `invoice-draft:${invoiceId}`, "missing-row"]);
    assert.equal(several.status, 409);
    assert.equal(several.body.error, "2 of 3 rows cannot be marked reviewed; nothing was changed");
    assert.deepEqual(several.body.refused.map((item: any) => item.id), [`invoice-draft:${invoiceId}`, "missing-row"]);
    assert.equal((await getBookkeepingItem(client, "bookkeeping", "refuse-a"))?.reviewedAt, undefined);

    assert.equal((await undo(period, [`invoice-draft:${invoiceId}`])).body.code, "review_refused");
    for (const body of [{ period: "2042", ids: ["refuse-a"] }, { period, ids: [] }, { period }]) {
      assert.equal((await call("POST", "/api/bookkeeping/review/mark", body)).status, 400);
    }
    await mark(period, ["refuse-a"]);
    const refused = await report(period);
    assert.equal(refused.body.error, "April 2042 cannot be exported yet: 1 row pending review.");
    assert.deepEqual(refused.body.rows.map((row: any) => [row.id, row.kind]), [[`invoice-draft:${invoiceId}`, "invoice-draft"]]);
  });

  it("refuses a month with every row reviewed but one without a category, and serves it once that row is classified", async () => {
    const period = "2042-05";
    await payment("class-a", period);
    await payment("class-blank", period, { category: undefined, subtype: "Subscription" });
    await payment("class-income", period, { entryType: "income", category: undefined, subtype: undefined });
    await payment("class-tax", period, { category: "Taxes" });
    await payment("class-draw", period, { category: "Owner pay", ownerPayType: "draw" });
    await mark(period, ["class-a", "class-blank", "class-income"]);
    const refused = await report(period);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, "May 2042 cannot be exported yet: 1 row without a category.");
    assert.deepEqual(refused.body.reasons, [{ code: "unclassified", count: 1, rowIds: ["class-blank"] }]);
    const saved = await call("PUT", "/api/bookkeeping/transactions/class-blank", { category: "Tools" });
    assert.equal(saved.status, 200);
    const served = await report(period);
    assert.equal(served.status, 200, JSON.stringify(served.body));
    assert.equal(served.body.count, 3, "the income row without Type or Category and the exempt rows do not block");
  });

  it("names both reasons with their counts when both apply", async () => {
    const period = "2042-06";
    await payment("both-pending", period);
    await payment("both-blank", period, { category: "" });
    await payment("both-reviewed-blank", period, { category: "" });
    await mark(period, ["both-reviewed-blank"]);
    const refused = await report(period);
    assert.equal(refused.body.error, "June 2042 cannot be exported yet: 2 rows pending review, 2 rows without a category.");
    assert.deepEqual(refused.body.reasons.map((reason: any) => [reason.code, reason.count]), [["pending_review", 2], ["unclassified", 2]]);
  });

  it("sets Type and Category on a payment a sponsor deal holds, changes nothing else about it, and marks it reviewed", async () => {
    const period = "2042-08";
    await payment("held-income", period, { entryType: "income", category: undefined, sourceType: "sponsor-receipt", statementRef: "invented-ref" });
    const claim = "SPONSOR_FINANCE_CLAIM#transaction#held-income";
    await client.send(new PutCommand({ TableName: TABLE_BOOKKEEPING, Item: { PK: claim, SK: claim, recordType: "sponsor-finance-claim", kind: "transaction", sourceId: "held-income", dealId: "invented-deal" } }));
    const before = await getBookkeepingItem(client, "bookkeeping", "held-income");
    assert.equal((await call("PUT", "/api/bookkeeping/transactions/held-income", { category: "Newsletter" })).status, 409, "the generic route still refuses a held payment");

    const path = "/api/bookkeeping/transactions/held-income/classification";
    for (const body of [{ category: "Newsletter", amount: "1.00" }, { counterparty: "Invented Other" }, {}, { category: 5 }, { subtype: "x".repeat(301) }]) {
      assert.equal((await call("PUT", path, body)).status, 400, JSON.stringify(body));
    }
    const saved = await call("PUT", path, { category: " Newsletter ", subtype: "Sponsorship" }, undefined, "invented-classifier");
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual([saved.body.category, saved.body.subtype, saved.body.sponsorDealId], ["Newsletter", "Sponsorship", "invented-deal"]);
    const after = await getBookkeepingItem(client, "bookkeeping", "held-income");
    for (const field of ["updatedAt", "amount", "currency", "counterparty", "description", "paidDate", "transactionDate", "statementRef", "sourceType", "entryType"]) {
      assert.equal(after?.[field], before?.[field], `${field} is untouched`);
    }
    assert.deepEqual((after?.audit as any[]).at(-1).changes, { category: { from: null, to: "Newsletter" }, subtype: { from: null, to: "Sponsorship" } });
    assert.equal((after?.audit as any[]).at(-1).actor, "invented-classifier");
    const cleared = await call("PUT", path, { subtype: null });
    assert.deepEqual([cleared.status, cleared.body.subtype, cleared.body.category], [200, undefined, "Newsletter"]);

    const marked = await mark(period, ["held-income"]);
    assert.deepEqual([marked.status, marked.body.state.ready], [200, true]);
    const reviewed = await getBookkeepingItem(client, "bookkeeping", "held-income");
    assert.equal(reviewed?.reviewedBy, "invented-admin");
    assert.equal(reviewed?.updatedAt, before?.updatedAt, "the deal's payment identity is kept");
    assert.equal((await undo(period, ["held-income"])).body.state.pending, 1);
    assert.equal((await getBookkeepingItem(client, "bookkeeping", "held-income"))?.updatedAt, before?.updatedAt);

    await payment("plain-expense", period, { category: undefined });
    const plain = await call("PUT", "/api/bookkeeping/transactions/plain-expense/classification", { category: "Tools" });
    assert.deepEqual([plain.status, plain.body.category], [200, "Tools"]);
    assert.equal((await call("PUT", "/api/bookkeeping/transactions/missing-row/classification", { category: "Tools" })).status, 404);
    assert.equal((await call("POST", path, { category: "Tools" })).status, 405);
  });

  it("answers several months at once and rejects a malformed period", async () => {
    const several = await call("GET", "/api/bookkeeping/review", undefined, { periods: "2042-05,2042-06" });
    assert.deepEqual(several.body.items.map((item: any) => [item.period, item.ready]), [["2042-05", true], ["2042-06", false]]);
    for (const query of [{ period: "2042" }, { period: "2042-13" }, {}, { periods: Array(13).fill("2042-01").join(",") }]) {
      assert.equal((await call("GET", "/api/bookkeeping/review", undefined, query as Record<string, string>)).status, 400);
    }
  });

  it("answers one transaction with everything its record shows: its evidence, its review row and month, the rows of the months around it and the values in use", async () => {
    const period = "2042-11";
    await payment("record-a", period, { subtype: "Subscription", category: "Tools" });
    await payment("record-b", period, { subtype: "subscription", category: "Tools" });
    const { status, body } = await call("GET", "/api/bookkeeping/transactions/record-a/record");
    assert.equal(status, 200);
    assert.equal(body.transaction.id, "record-a");
    assert.equal(body.transaction.counterparty, "Invented record-a");
    assert.deepEqual(body.documents.map((document: any) => [document.id, document.originalFilename]), [["proof-record-a", "invented.pdf"]]);
    assert.deepEqual(body.links.map((link: any) => [link.documentId, link.transactionId, link.coverageType]), [["proof-record-a", "record-a", "evidence"]]);
    assert.equal(body.documents[0].s3Key, undefined);
    assert.deepEqual([body.review.id, body.review.kind, body.review.review, body.review.period], ["record-a", "transaction", "pending", period]);
    // The sixth of a month is within ten days of the month before it.
    assert.deepEqual(body.months.map((month: any) => month.period), ["2042-10", period]);
    assert.ok(body.months[1].rows.some((row: any) => row.ledger?.id === "record-a"));
    assert.equal(body.statement, null);
    assert.ok(body.vocabulary.category.includes("Tools") && body.vocabulary.category.includes("Consulting"));
    assert.equal(body.vocabulary.subtype.filter((value: string) => value.toLowerCase() === "subscription").length, 1);

    await call("POST", "/api/bookkeeping/review/mark", { period, ids: ["record-a"] });
    assert.equal((await call("GET", "/api/bookkeeping/transactions/record-a/record")).body.review.review, "reviewed");
    assert.equal((await call("GET", "/api/bookkeeping/transactions/no-such-row/record")).status, 404);
    assert.equal((await call("PUT", "/api/bookkeeping/transactions/record-a/record", {})).status, 405);
  });

  it("preserves record month rows while reading intake only for drafts that can match", async () => {
    const period = "2055-02";
    await payment("record-scope", period, { transactionDate: `${period}-15`, paidDate: `${period}-15` });
    await saveStatement(client, {
      accountId: "finom", period,
      rows: [{ date: `${period}-15`, amount: "-14.00", currency: "EUR", counterparty: "Invented Cloud" }],
    });
    const fields = { amount: "14.00", currency: "EUR", counterparty: "Invented Cloud" };
    for (const [id, date] of [["draft-dated", `${period}-15`], ["draft-undated", ""], ["draft-irrelevant", "2054-01-15"]]) {
      const key = `INTAKE#${id}`;
      await client.send(new PutCommand({
        TableName: TABLE_INTAKE,
        Item: { PK: key, SK: key, id, sourceReceivedAt: `${period}-15T00:00:00.000Z`, metadata: { recipientRoute: "invoice" } },
      }));
      const invoice = draft(id, date ? { ...fields, transactionDate: date } : fields);
      invoice.source.intakeItemIds = [id];
      await createInvoice(client, invoice);
    }
    const [month] = await buildMonths(client, [period]);
    const fullRows = JSON.parse(JSON.stringify(month.rows));
    const intakeKeys: string[] = [];
    const send = client.send;
    client.send = ((command: unknown, ...args: unknown[]) => {
      if (command instanceof GetCommand && command.input.TableName === TABLE_INTAKE) {
        intakeKeys.push(String(command.input.Key?.PK));
      }
      return Reflect.apply(send, client, [command, ...args]);
    }) as typeof client.send;
    try {
      const { status, body } = await call("GET", "/api/bookkeeping/transactions/record-scope/record");
      assert.equal(status, 200);
      assert.deepEqual(body.months, [{ period, rows: fullRows }]);
      assert.deepEqual(intakeKeys.sort(), ["INTAKE#draft-dated", "INTAKE#draft-undated"]);
    } finally {
      client.send = send;
    }
  });

  it("treats closing and reviewing as separate: a closed month still takes marks, and still refuses export for a row added later", async () => {
    const period = "2042-07";
    await payment("closed-a", period);
    await closeMonth(client, period, "invented-closer");
    assert.equal((await report(period)).body.code, "month_not_ready", "closing a month marks nothing reviewed");
    assert.equal((await mark(period, ["closed-a"])).status, 200);
    assert.equal((await report(period)).status, 200);
    await putBookkeepingItem(client, "bookkeeping", {
      id: "closed-late", transactionDate: `${period}-20`, counterparty: "Invented Late", description: "Invented late entry",
      amount: "4.00", currency: "EUR", entryType: "expense", category: "Consulting",
    });
    const refused = await report(period);
    assert.equal(refused.body.error, "July 2042 cannot be exported yet: 1 row pending review.");
    assert.equal((await undo(period, ["closed-a"])).status, 200);
  });
});
