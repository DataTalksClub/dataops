import assert from "node:assert/strict";
import { test } from "node:test";

import { escapeHtml } from "../src/core/html.js";
import { statementLineOf, statementLinePath, transactionIdOf, transactionPath } from "../src/surfaces/finance/bookkeeping-paths.js";
import {
  suggestionsMarkup, transactionRecordMarkup, transactionStep,
} from "../src/surfaces/finance/bookkeeping-transaction-record.js";

const amount = (value, currency) => `${Number(value).toFixed(2)} ${currency}`;
const record = (options) => transactionRecordMarkup({ escape: escapeHtml, formatAmount: amount, ...options });
const count = (markup, pattern) => (markup.match(pattern) || []).length;
const facts = (markup) => Object.fromEntries(
  [...markup.matchAll(/<dt>([^<]*)<\/dt><dd>(.*?)<\/dd>/g)].map(([, term, value]) => [term, value.replace(/<[^>]+>/g, "")]),
);
const badges = (markup) => [...markup.matchAll(/<span class="dk-badge[^"]*"[^>]*>([^<]*)<\/span>/g)].map(([, label]) => label);
const nextText = (markup) => /<p class="dk-next__text">([^<]*)<\/p>/.exec(markup)?.[1] ?? null;
const filledButtons = (markup) => [...markup.matchAll(/class="dk-button dk-button--primary[^"]*"[^>]*>([^<]*)</g)].map(([, label]) => label);

const expense = {
  id: "transaction-1", transactionDate: "2024-10-12", paidDate: "2024-10-13", entryType: "expense",
  counterparty: "Example Registrar", description: "Domain renewal", amount: "178.49", currency: "EUR",
  subtype: "Subscription", category: "Infrastructure",
};
const pending = { id: "transaction-1", kind: "transaction", review: "pending", classified: true, period: "2024-10" };
const reviewed = { ...pending, review: "reviewed", reviewedAt: "2024-11-02T08:00:00.000Z" };
const invoice = { id: "doc-1", status: "active", documentType: "invoice", originalFilename: "registrar-2024-10.pdf" };
const candidate = {
  bankKey: "bank-1", period: "2024-10", accountLabel: "Finom EUR",
  line: { date: "2024-10-13", amount: "-178.49", currency: "EUR", counterparty: "EXAMPLE REGISTRAR", reference: "R-1" },
};

test("a transaction and a statement line each have an address of their own", () => {
  assert.equal(transactionPath("a b"), "/bookkeeping/transactions/a%20b");
  assert.equal(transactionIdOf("/bookkeeping/transactions/a%20b"), "a b");
  assert.equal(transactionIdOf("/bookkeeping/transactions/a%20b/"), "a b");
  for (const other of ["/bookkeeping", "/bookkeeping/transactions", "/bookkeeping/transactions/a/b", "/bookkeeping/invoices/x", "/bookkeeping/transactions/%E0"]) {
    assert.equal(transactionIdOf(other), "", other);
  }
  assert.equal(statementLinePath("2024-10", "finom:1/2"), "/bookkeeping/statement-lines/2024-10/finom%3A1%2F2");
  assert.deepEqual(statementLineOf("/bookkeeping/statement-lines/2024-10/finom%3A1%2F2"), { period: "2024-10", bankKey: "finom:1/2" });
  for (const other of ["/bookkeeping/statement-lines/2024-13/x", "/bookkeeping/statement-lines/2024-10", "/bookkeeping/statement-lines/x/y"]) {
    assert.equal(statementLineOf(other), null, other);
  }
});

test("the head is the page head of a record: the way back by name, the kind, the counterparty, one state, the amount, the day and the account", () => {
  const markup = record({
    transaction: expense, invoices: [invoice], review: reviewed, accountName: "Finom EUR",
    origin: { label: "Bookkeeping, October 2024", href: "/bookkeeping?month=2024-10" }, documentHtml: "<div data-record-pdf></div>",
  });
  assert.match(markup, /^<article class="dk-record dk-record--document bk-record-page bk-tx-record" data-tx-record="transaction-1">/);
  assert.match(markup, /<a class="dk-record__back" href="\/bookkeeping\?month=2024-10" data-record-back>[\s\S]*?<span>Bookkeeping, October 2024<\/span><\/a>/);
  assert.match(markup, /<p class="dk-record__context">Expense<\/p><h1 class="dk-record__title" tabindex="-1">Example Registrar<\/h1>/);
  assert.deepEqual(badges(markup), ["Reviewed"]);
  assert.match(markup, /data-tx-state="reviewed"/);
  assert.match(markup, /<span class="dk-record__fact dk-record__fact--data" data-tx-amount>−178\.49 EUR<\/span>/);
  assert.equal(count(markup, /178\.49 EUR/g), 1);
  assert.match(markup, /<span class="dk-record__fact">13 Oct 2024<\/span><span class="dk-record__fact">Finom EUR<\/span>/);
  // Opened by its address, the way back is Bookkeeping itself.
  assert.match(record({ transaction: expense }), /<a class="dk-record__back" href="\/bookkeeping" data-record-back>/);
});

test("the state badge is the review state; a second badge only names what the next step is about", () => {
  assert.deepEqual(badges(record({ transaction: expense, invoices: [invoice], review: pending })), ["Pending review"]);
  assert.deepEqual(badges(record({ transaction: expense, review: pending })), ["Pending review", "No invoice"]);
  assert.deepEqual(badges(record({ transaction: expense, invoices: [invoice], review: { ...pending, classified: false } })), ["Pending review", "No category"]);
  // Both missing: the badge follows the step, which is the invoice.
  assert.deepEqual(badges(record({ transaction: expense, review: { ...pending, classified: false } })), ["Pending review", "No invoice"]);
  // A row that needs no review (a tax, an owner withdrawal) is posted and asks for no invoice.
  const exempt = record({ transaction: expense, review: { ...pending, review: "exempt" } });
  assert.deepEqual(badges(exempt), ["Posted"]);
  assert.equal(nextText(exempt), "Nothing left to do");
  assert.deepEqual(badges(record({ transaction: { ...expense, voidStatus: "voided" }, review: pending })), ["Voided"]);
});

test("the Next band says the one step in order: the invoice, the category, the statement line, the review, then nothing", () => {
  const base = { needsInvoice: false, statementCandidates: [], statementLink: null, awaitsReview: false, review: null };
  assert.equal(transactionStep({ ...base, voided: true, needsInvoice: true }), "");
  assert.equal(transactionStep({ ...base, needsInvoice: true, review: { classified: false }, statementCandidates: [candidate], awaitsReview: true }), "invoice");
  assert.equal(transactionStep({ ...base, review: { classified: false }, statementCandidates: [candidate], awaitsReview: true }), "category");
  assert.equal(transactionStep({ ...base, statementCandidates: [candidate], awaitsReview: true }), "statement");
  assert.equal(transactionStep({ ...base, statementCandidates: [candidate], statementLink: {}, awaitsReview: true }), "review");
  assert.equal(transactionStep(base), "");

  // No invoice and nothing suggested: uploading the PDF is the step and the page's one filled button.
  const bare = record({ transaction: expense, review: pending, suggestions: { documents: [], sponsor: { deals: [] } } });
  assert.equal(nextText(bare), "Attach the invoice");
  assert.deepEqual(filledButtons(bare), ["Upload PDF"]);
  assert.match(bare, /<div class="dk-next__actions"><button type="button" class="dk-button dk-button--primary" data-tx-upload>Upload PDF<\/button>/);
  assert.doesNotMatch(bare, /dk-next__meta|data-tx-suggestions/);
  // While another step is open, marking the row reviewed waits in the head.
  assert.match(bare, /<div class="dk-record__actions"><button type="button" class="dk-button dk-button--secondary" data-mark-reviewed>Mark reviewed<\/button>/);

  const unclassified = record({ transaction: { ...expense, category: "" }, invoices: [invoice], review: { ...pending, classified: false } });
  assert.equal(nextText(unclassified), "Set the category");
  assert.match(unclassified, /<button type="button" class="dk-button dk-button--secondary" data-tx-go="category">Go to Category<\/button>/);
  assert.deepEqual(filledButtons(unclassified), []);

  const toMatch = record({ transaction: expense, invoices: [invoice], review: pending, statementCandidates: [candidate] });
  assert.equal(nextText(toMatch), "Match it to a statement line");
  assert.match(toMatch, /<select class="dk-select bk-tx-candidates" data-statement-candidate aria-label="Statement line"><option value="bank-1">13 Oct 2024 · −178\.49 EUR · EXAMPLE REGISTRAR · R-1 · Finom EUR<\/option>/);
  assert.deepEqual(filledButtons(toMatch), ["Link line"]);
  assert.doesNotMatch(toMatch, /data-tx-statement/);

  const toReview = record({ transaction: expense, invoices: [invoice], review: pending });
  assert.equal(nextText(toReview), "Check it against the PDF, then mark it reviewed");
  assert.deepEqual(filledButtons(toReview), ["Mark reviewed"]);
  assert.equal(count(toReview, /data-mark-reviewed/g), 1);
  assert.equal(nextText(record({ transaction: expense, review: pending, noInvoiceNeeded: true })), "Check it, then mark it reviewed");

  const done = record({ transaction: expense, invoices: [invoice], review: reviewed });
  assert.match(done, /class="dk-next dk-next--idle"[^>]*data-tx-next>[\s\S]*Nothing left to do/);
  assert.deepEqual(filledButtons(done), []);
  // The undo is the one item of the More menu.
  assert.match(done, /<button type="button" class="dk-menu__item" role="menuitem" data-unmark-reviewed>Set back to pending review<\/button>/);
  assert.doesNotMatch(toReview, /data-unmark-reviewed/);
});

test("the first attached file is the document beside the record; Open PDF opens it and the others are named links", () => {
  const second = { id: "doc-2", status: "active", documentType: "receipt", originalFilename: "card-receipt.pdf" };
  const markup = record({ transaction: expense, invoices: [invoice, second], review: reviewed, documentHtml: "<div data-record-pdf></div>" });
  assert.match(markup, /<aside class="dk-record__document" aria-label="registrar-2024-10\.pdf"><div data-record-pdf><\/div><\/aside>/);
  assert.match(markup, /<button type="button" class="dk-button dk-button--secondary" data-tx-open-pdf>Open PDF<\/button>/);
  assert.match(markup, /data-tx-documents>[\s\S]*Other documents[\s\S]*data-view-document="doc-2" aria-label="Open card-receipt\.pdf">card-receipt\.pdf<\/button><span class="bk-tx-row__meta">Receipt<\/span>/);
  assert.doesNotMatch(markup, /data-view-document="doc-1"/);
  // One file: nothing lists it a second time.
  assert.doesNotMatch(record({ transaction: expense, invoices: [invoice], documentHtml: "<div data-record-pdf></div>" }), /data-tx-documents/);
  // No file: the record keeps the reading column, with no document pane and no button for one.
  const bare = record({ transaction: expense, review: pending, documentHtml: "<div data-record-pdf></div>" });
  assert.match(bare, /^<article class="dk-record bk-record-page bk-tx-record"/);
  assert.doesNotMatch(bare, /dk-record__document|dk-record--document|data-tx-open-pdf|data-record-pdf/);
});

test("what can be changed is a form grid: what the payment was for, Type and Category from the values in use", () => {
  const markup = record({
    transaction: { ...expense, category: "" }, invoices: [invoice], review: { ...pending, classified: false },
    vocabulary: { subtype: ["Service", "Subscription"], category: ["Infrastructure", "Office"] },
  });
  assert.match(markup, /<form class="bk-tx-form" data-tx-fields novalidate>[\s\S]*<div class="dk-form-grid">/);
  assert.match(markup, /<label class="dk-field dk-field--wide"><span class="dk-label">What for<\/span>\s*<input class="dk-input" name="description" value="Domain renewal" maxlength="300" \/>/);
  assert.match(markup, /<span class="dk-label">Type<\/span>\s*<select class="dk-select" name="subtype">\s*<option value="">–<\/option>\s*<option value="Service">Service<\/option><option value="Subscription" selected>Subscription<\/option>/);
  // A category the expense still needs says so once, at its field.
  assert.match(markup, /<span class="dk-label">Category <span class="dk-field__flag" data-tx-needed>needed<\/span><\/span>\s*<select class="dk-select" name="category">\s*<option value="" selected>–<\/option>/);
  assert.equal(count(markup, /data-tx-needed/g), 1);
  assert.match(markup, /<button type="submit" class="dk-button dk-button--secondary" data-tx-save disabled>Save changes<\/button>/);
  // A value in use nowhere else is still offered.
  assert.match(record({ transaction: { ...expense, category: "Rare" }, vocabulary: { category: ["Office"] } }), /<option value="Rare" selected>Rare<\/option>/);
  // The form holds these values, so the facts do not repeat them.
  assert.deepEqual(Object.keys(facts(markup)).filter((term) => ["What for", "Type", "Category"].includes(term)), []);
  assert.doesNotMatch(markup, /dk-hint|bk-tx-note/);
});

test("a sponsor payment names its deal as a link and takes only its classification", () => {
  const markup = record({
    transaction: { ...expense, entryType: "income", counterparty: "Synthetic Sponsor", description: "Sponsor payment for deal deal-7", sponsorDealId: "deal-7" },
    review: pending, noInvoiceNeeded: true,
  });
  assert.match(markup, /<p class="dk-record__context">Income · <a href="\/sponsors\/deals\/deal-7">Sponsor deal<\/a><\/p>/);
  assert.match(markup, /data-tx-amount>\+178\.49 EUR</);
  assert.doesNotMatch(markup, /name="description"/);
  assert.match(markup, /name="subtype"[\s\S]*name="category"/);
  assert.equal(facts(markup)["What for"], "Sponsor payment");
});

test("the facts say each remaining value once, and the invoice the payment was booked from is a named link", () => {
  const markup = record({
    transaction: {
      ...expense, currency: "USD", amountEur: "165.00", exchangeRate: "1.0818", exchangeRateDate: "2024-10-13", exchangeRateSource: "ecb",
      vatAmount: "12.00", vatCurrency: "USD", reverseCharge: true, invoiceId: "f".repeat(64), invoiceNumber: "R-2024-9",
    },
    invoices: [invoice], review: reviewed,
  });
  assert.deepEqual(facts(markup), {
    "Transaction date": "12 Oct 2024",
    "Original amount": "−178.49 USD",
    "Exchange rate": "1 EUR = 1.0818 USD · 13 Oct 2024 · ecb",
    VAT: "12.00 USD · Reverse charge",
    "Reviewed on": "2 Nov 2024",
    "Forwarded invoice": "No. R-2024-9",
  });
  assert.match(markup, new RegExp(`<a href="/bookkeeping/invoices/${"f".repeat(64)}" data-tx-invoice>No\\. R-2024-9</a>`));
  assert.match(markup, /data-tx-amount>−165\.00 EUR</);
  assert.equal(facts(record({ transaction: { ...expense, vatEur: "0" } })).VAT, undefined);
  assert.equal(facts(record({ transaction: { ...expense, vatAmount: "9.00", vatEur: "8.10" } })).VAT, "8.10 EUR");
});

test("the matched statement line is a closed row that says which line; an unmatched one keeps its control out of the band while another step leads", () => {
  const link = {
    accountLabel: "Finom EUR", statementId: "statement-1", statementPeriod: "2024-10", statementRowIndex: 4,
    line: { date: "2024-10-13", amount: "-178.49", currency: "EUR", counterparty: "EXAMPLE REGISTRAR", reference: "R-1" },
  };
  const matched = record({ transaction: expense, invoices: [invoice], review: reviewed, statementLink: link, accountName: "Finom EUR" });
  assert.match(matched, /<details class="dk-disclosure" data-tx-disclosure="statement">[\s\S]*Statement line<\/span><span class="dk-disclosure__meta">October 2024 statement, line of 13 Oct 2024<\/span>/);
  assert.deepEqual(facts(matched), {
    "Transaction date": "12 Oct 2024", "Reviewed on": "2 Nov 2024", Statement: "October 2024", "Line date": "13 Oct 2024", "Line amount": "−178.49 EUR",
    "Name on the statement": "EXAMPLE REGISTRAR", Reference: "R-1", "Line in the file": "5",
  });
  assert.match(matched, /data-view-bank-statement="statement-1">Open statement<\/button>/);
  assert.match(record({ transaction: expense, statementLink: link, isOpen: (key) => key === "statement" }), /<details class="dk-disclosure" open data-tx-disclosure="statement">/);

  const waiting = record({ transaction: expense, review: pending, statementCandidates: [candidate] });
  assert.equal(nextText(waiting), "Attach the invoice");
  assert.match(waiting, /data-tx-statement>[\s\S]*<div class="bk-tx-match"><select[\s\S]*<button type="button" class="dk-button dk-button--secondary" data-link-statement-row>Link line<\/button>/);
});

test("a payment split across invoices lists its rows", () => {
  const markup = record({
    transaction: { ...expense, amount: "90.00", allocations: [
      { documentId: "doc-1", counterparty: "Example Market", description: "Desk lamp", amount: "60.00", currency: "EUR", category: "Office" },
      { documentId: "doc-2", description: "", counterparty: "Example Market", amount: "30.00" },
    ] },
  });
  assert.match(markup, /data-tx-allocations>[\s\S]*Split<\/h2><span class="dk-record__section-meta">2 invoice rows<\/span>/);
  assert.match(markup, /<span class="bk-tx-row__name">Desk lamp<\/span><span class="bk-tx-row__meta">Example Market · Office<\/span><\/div>\s*<span class="dk-mono bk-tx-row__amount">−60\.00 EUR<\/span>/);
  assert.match(markup, /<span class="bk-tx-row__name">Example Market<\/span><\/div>\s*<span class="dk-mono bk-tx-row__amount">−30\.00 EUR<\/span>/);
});

test("suggested matches lead a record without an invoice and are a closed row once one is attached; only the first leads", () => {
  const suggestions = {
    documents: [
      { id: "doc-9", documentType: "invoice", facts: { counterparty: "Example Registrar", amount: "178.49", currency: "EUR", transactionDate: "2024-10-12" }, reasons: ["same amount", "same day"] },
      { id: "doc-8", documentType: "receipt", facts: {}, reasons: ["same vendor"] },
    ],
    sponsor: { deals: [{ dealId: "deal-3", organizationName: "Synthetic Sponsor", dealTitle: "Newsletter", outstanding: "500", currency: "EUR", reasons: ["same amount"] }] },
  };
  const list = suggestionsMarkup({ suggestions, humanize: (value) => value.toUpperCase(), formatAmount: amount, e: escapeHtml, lead: true });
  assert.match(list, /data-view-document="doc-9"\s+aria-label="View INVOICE · Example Registrar · 178\.49 EUR · 12 Oct 2024">/);
  assert.match(list, /<span class="bk-tx-row__meta">Same amount, same day<\/span>/);
  assert.deepEqual([...list.matchAll(/dk-button--(primary|secondary) dk-button--sm"/g)].map(([, variant]) => variant), ["primary", "secondary", "secondary"]);
  assert.match(list, /Sponsor deal · Synthetic Sponsor · Newsletter · 500\.00 EUR outstanding[\s\S]*href="\/sponsors\/deals\/deal-3">Open deal<\/a>/);

  const missing = record({ transaction: expense, review: pending, suggestions });
  assert.equal(nextText(missing), "Attach the invoice");
  assert.match(missing, /<p class="dk-next__meta">3 suggested matches below<\/p>/);
  // The best suggestion carries the one filled button; uploading stays beside it, quieter.
  assert.deepEqual(filledButtons(missing), ["Attach"]);
  assert.match(missing, /<button type="button" class="dk-button dk-button--secondary" data-tx-upload>Upload PDF<\/button>/);
  assert.match(missing, /data-tx-suggestions>[\s\S]*Suggested matches/);

  const dealOnly = record({ transaction: expense, review: pending, suggestions: { documents: [], sponsor: suggestions.sponsor } });
  assert.equal(nextText(dealOnly), "Match it to a sponsor deal");
  assert.match(dealOnly, /<p class="dk-next__meta">1 possible deal below<\/p>/);

  const attached = record({ transaction: expense, invoices: [invoice], review: reviewed, suggestions });
  assert.doesNotMatch(attached, /data-tx-suggestions/);
  assert.match(attached, /data-tx-disclosure="suggestions">[\s\S]*Other suggestions<\/span><span class="dk-disclosure__meta">2 files, 1 sponsor deal<\/span>/);
  assert.deepEqual(filledButtons(attached), []);
  // Suggestions that could not be read say so in their own section.
  assert.match(record({ transaction: expense, review: pending, suggestions: { failed: true } }), /data-tx-suggestions>[\s\S]*role="status">Suggestions could not be loaded\./);
});

test("a voided transaction says so, asks for nothing and shows its values as facts", () => {
  const markup = record({ transaction: { ...expense, voidStatus: "voided" }, review: pending });
  assert.deepEqual(badges(markup), ["Voided"]);
  assert.doesNotMatch(markup, /dk-next|data-tx-fields|data-mark-reviewed|data-tx-upload/);
  assert.deepEqual(facts(markup), { "What for": "Domain renewal", Type: "Subscription", Category: "Infrastructure", "Transaction date": "12 Oct 2024" });
});

test("dynamic values are escaped before being inserted into the markup", () => {
  const markup = record({
    transaction: { ...expense, id: 'tx"1', counterparty: "<b>Vendor</b>", description: 'A "quoted" <thing>', category: "<i>Cat</i>" },
    invoices: [{ id: 'doc"1', originalFilename: "<script>.pdf" }, { id: "doc-2", originalFilename: "<img>.pdf" }],
    origin: { label: "<Origin>", href: '/bookkeeping?month="x"' },
    documentHtml: "<div data-record-pdf></div>",
  });
  assert.doesNotMatch(markup, /<b>Vendor|<script>|<img>|<i>Cat|<Origin>|<thing>/);
  assert.match(markup, /data-tx-record="tx&quot;1"/);
  assert.match(markup, /&lt;b&gt;Vendor&lt;\/b&gt;/);
  assert.throws(() => transactionRecordMarkup({ transaction: expense, formatAmount: amount }), /escape must be a function/);
  assert.throws(() => transactionRecordMarkup({ transaction: expense, escape: escapeHtml }), /formatAmount must be a function/);
});
