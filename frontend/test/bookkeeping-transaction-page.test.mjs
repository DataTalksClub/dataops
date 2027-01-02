import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { escapeHtml } from "../src/core/html.js";
import { transactionRecordView } from "../src/surfaces/finance/bookkeeping-transaction-page.js";
import { statementLineRecordMarkup, statementLineRow, statementLineStep } from "../src/surfaces/finance/bookkeeping-statement-line.js";
import { recordUnavailableMarkup } from "../src/surfaces/finance/record-page.js";

const transaction = {
  id: "tx-1", transactionDate: "2026-10-12", entryType: "expense", counterparty: "Example Registrar",
  description: "Domain renewal", amount: "178.49", currency: "EUR", statementRef: "Finom - statement.pdf",
};
const bank = (key, more = {}) => ({
  key, statementId: "statement-1", accountId: "finom", date: "2026-10-13", amount: "-178.49", currency: "EUR",
  counterparty: "EXAMPLE REGISTRAR", reference: "R-1", ...more,
});

test("the record answer becomes what the page shows: the files, the statement match, the account and the review row", () => {
  const document = { id: "doc-1", status: "active", documentType: "invoice", originalFilename: "registrar.pdf" };
  const answer = {
    transaction,
    links: [{ transactionId: "tx-1", documentId: "doc-1", coverageType: "evidence" }],
    documents: [document],
    months: [{ period: "2026-10", rows: [{ id: "bank-1", ledger: { id: "tx-1" }, bank: bank("bank-1"), documents: [] }] }],
    statement: { id: "statement-1", period: "2026-10", accountId: "finom", documentId: "statement-doc", rows: [] },
    review: { id: "tx-1", kind: "transaction", review: "pending", classified: true, period: "2026-10" },
    vocabulary: { subtype: ["Subscription"], category: ["Infrastructure"] },
  };
  const view = transactionRecordView(answer);
  assert.deepEqual(view.invoices, [document]);
  assert.equal(view.statementLink.statementId, "statement-1");
  assert.equal(view.statementLink.line.reference, "R-1");
  assert.deepEqual(view.statementCandidates, []);
  assert.equal(view.accountName, "Finom EUR");
  assert.equal(view.review.period, "2026-10");
  assert.equal(view.noInvoiceNeeded, false);
  assert.deepEqual(view.vocabulary.category, ["Infrastructure"]);

  // Not paired yet: the lines that fit it are offered, and the account is the one the row names.
  const unmatched = transactionRecordView({
    ...answer, statement: null, links: [], documents: [],
    months: [{ period: "2026-10", rows: [{ id: "bank-2", bank: bank("bank-2"), documents: [] }, { id: "bank-3", bank: bank("bank-3", { amount: "-1.00" }), documents: [] }] }],
  });
  assert.equal(unmatched.statementLink, null);
  assert.deepEqual(unmatched.statementCandidates.map((candidate) => [candidate.bankKey, candidate.period]), [["bank-2", "2026-10"]]);
  assert.equal(unmatched.accountName, "Finom");
  assert.deepEqual(unmatched.invoices, []);

  // A payment booked from a forwarded invoice shows that invoice's PDF.
  const booked = transactionRecordView({ ...answer, links: [], documents: [], transaction: { ...transaction, invoiceId: "f".repeat(64), documentArtifactId: "artifact-1", invoiceNumber: "R-9" } });
  assert.deepEqual(booked.invoices.map((item) => [item.id, item.originalFilename]), [[`invoice:${"f".repeat(64)}`, "Invoice R-9"]]);

  // A fee or a tax recorded in reconciliation has no invoice to ask for.
  const row = (more) => ({ id: "bank-1", ledger: { id: "tx-1" }, bank: bank("bank-1"), documents: [], ...more });
  for (const more of [{ tax: true }, { exception: { kind: "bank_fee", satisfied: true } }]) {
    assert.equal(transactionRecordView({ ...answer, months: [{ period: "2026-10", rows: [row(more)] }] }).noInvoiceNeeded, true);
  }
  assert.equal(transactionRecordView({ ...answer, months: [{ period: "2026-10", rows: [row({ exception: { kind: "bank_fee", satisfied: false } })] }] }).noInvoiceNeeded, false);
});

test("the page reads its record and its suggestions together, and never the ledger", () => {
  const source = readFileSync(new URL("../src/surfaces/finance/bookkeeping-transaction-page.js", import.meta.url), "utf8");
  assert.match(source, /const record = api\(`\$\{path\}\/record`\);\s+const suggested = api\(`\$\{path\}\/suggestions`\)/);
  assert.doesNotMatch(source, /api\("\/transactions"\)|api\("\/documents"\)|api\("\/links"\)(?!,)|\/api\/reconcile\/months/);
  assert.match(source, /recordSkeletonMarkup\("Loading transaction"\)/);
});

const awaiting = { id: "bank-9", status: "no-invoice", date: "2026-10-13", counterparty: "Example Hosting", amount: "-18.50", currency: "EUR", documents: [],
  bank: bank("bank-9", { counterparty: "Example Hosting", amount: "-18.50", reference: "Synthetic subscription", wallet: "" }) };
const badges = (markup) => [...markup.matchAll(/<span class="dk-badge[^"]*"[^>]*>([^<]*)<\/span>/g)].map(([, label]) => label);
const nextText = (markup) => /<p class="dk-next__text">([^<]*)<\/p>/.exec(markup)?.[1] ?? null;

test("a statement line awaiting its receipt is the same record page: it says what is missing and takes the PDF", () => {
  assert.equal(statementLineRow({ rows: [{ id: "x", bank: bank("other") }, awaiting] }, "bank-9"), awaiting);
  assert.equal(statementLineRow({ rows: [] }, "bank-9"), null);
  assert.equal(statementLineStep(awaiting), "receipt");
  const markup = statementLineRecordMarkup(awaiting, escapeHtml, { origin: { label: "Bookkeeping, October 2026", href: "/bookkeeping?month=2026-10" } });
  assert.match(markup, /^<article class="dk-record bk-record-page bk-line-record" data-line-record="bank-9">/);
  assert.match(markup, /<a class="dk-record__back" href="\/bookkeeping\?month=2026-10" data-record-back>[\s\S]*?<span>Bookkeeping, October 2026<\/span>/);
  assert.match(markup, /<p class="dk-record__context">Statement line<\/p><h1 class="dk-record__title" tabindex="-1">Example Hosting<\/h1>/);
  assert.deepEqual(badges(markup), ["Pending review", "No receipt"]);
  assert.match(markup, /data-line-amount>−€18\.50<\/span><span class="dk-record__fact">13 Oct( 2026)?<\/span><span class="dk-record__fact">Finom EUR<\/span>/);
  assert.equal(nextText(markup), "Attach the receipt or invoice");
  assert.match(markup, /<button type="button" class="dk-button dk-button--primary" data-line-upload>Upload PDF<\/button>/);
  assert.match(markup, /<button type="button" class="dk-button dk-button--secondary" data-view-bank-statement="statement-1">Open statement<\/button>/);
  assert.match(markup, /<dt>Reference<\/dt><dd>Synthetic subscription<\/dd>/);
  assert.doesNotMatch(markup, /dk-record__document|dk-hint|bank-9<|statement-1</);

  // A forwarded invoice that may belong to the line is verified first.
  const withDraft = { ...awaiting, emailInvoiceCandidates: [{ invoiceId: "a".repeat(64), artifactId: "artifact-1" }] };
  assert.equal(statementLineStep(withDraft), "invoice");
  const draft = statementLineRecordMarkup(withDraft, escapeHtml);
  assert.equal(nextText(draft), "Verify the forwarded invoice");
  assert.match(draft, new RegExp(`<a class="dk-button dk-button--primary" href="/bookkeeping/invoices/${"a".repeat(64)}">Open invoice</a>`));
  assert.doesNotMatch(draft, /data-line-upload/);
});

test("a statement line recorded in reconciliation names its kind and has nothing left to do", () => {
  const fee = { ...awaiting, status: "exception", exception: { kind: "bank_fee", proof: "bank-row", satisfied: true } };
  assert.equal(statementLineStep(fee), "");
  const markup = statementLineRecordMarkup(fee, escapeHtml);
  assert.match(markup, /<p class="dk-record__context">Statement line · Bank fee<\/p>/);
  assert.deepEqual(badges(markup), ["Recorded"]);
  assert.match(markup, /class="dk-next dk-next--idle"[^>]*data-line-next>[\s\S]*Nothing left to do/);
  assert.doesNotMatch(markup, /dk-button--primary|data-line-upload/);

  const withdrawal = {
    ...awaiting, exception: { kind: "owner_withdrawal", proof: "note", satisfied: false }, missing: "destination account note",
    withdrawalDestination: { code: "n26", source: "set" },
  };
  assert.equal(statementLineStep(withdrawal), "proof");
  const open = statementLineRecordMarkup(withdrawal, escapeHtml);
  assert.match(open, /Statement line · Owner withdrawal/);
  assert.deepEqual(badges(open), ["Recorded", "Proof needed"]);
  assert.equal(nextText(open), "Destination account note");
  assert.match(open, /<dt>Sent to<\/dt><dd>N26<\/dd>/);
  assert.match(statementLineRecordMarkup({ ...awaiting, exception: { kind: "internal_transfer", satisfied: true } }, escapeHtml), /Statement line · Internal transfer/);
});

test("a record that is missing or failed to load says so in the record's place, with the way back and Retry", () => {
  const missing = recordUnavailableMarkup({ missing: true, title: "Transaction not found", message: "No transaction exists at this address.", className: "bk-tx-record" }, escapeHtml);
  assert.match(missing, /^<article class="dk-record bk-record-page bk-tx-record">/);
  assert.match(missing, /class="dk-record__back" href="\/bookkeeping" data-record-back/);
  assert.match(missing, /Transaction not found[\s\S]*<p role="status">No transaction exists at this address\.<\/p>[\s\S]*data-record-retry>Retry/);
  const failed = recordUnavailableMarkup({ title: "Invoice unavailable", message: "offline <now>", origin: { label: "Inventory", href: "/inventory" } }, escapeHtml);
  assert.match(failed, /href="\/inventory" data-record-back>[\s\S]*<span>Inventory<\/span>[\s\S]*role="alert">offline &lt;now&gt;/);
});
