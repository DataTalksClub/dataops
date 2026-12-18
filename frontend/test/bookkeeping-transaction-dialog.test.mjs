import assert from "node:assert/strict";
import { test } from "node:test";

import { escapeHtml } from "../src/core/html.js";
import { formatAmount } from "../src/surfaces/finance/bookkeeping-format.js";
import {
  bookkeepingTransactionDialogMarkup,
  bookkeepingTransactionMissingMarkup,
  bookkeepingTransactionSummaryMarkup,
  suggestionsMarkup,
} from "../src/surfaces/finance/bookkeeping-transaction-dialog.js";

const amount = (value, currency) => `${Number(value).toFixed(2)} ${currency}`;
const summary = (options) => bookkeepingTransactionSummaryMarkup({ escape: escapeHtml, formatAmount: amount, ...options });
const count = (markup, pattern) => (markup.match(pattern) || []).length;
const facts = (markup) => Object.fromEntries(
  [...markup.matchAll(/<dt>([^<]*)<\/dt><dd>(.*?)<\/dd>/g)].map(([, term, value]) => [term, value.replace(/<[^>]+>/g, "")]),
);

test("the dialog head carries the record's name and one close control", () => {
  const markup = bookkeepingTransactionDialogMarkup({
    titleId: "transaction-details-title",
    title: "Go Daddy <transaction>",
    content: "<p>Record</p>",
    escape: escapeHtml,
  });

  assert.doesNotMatch(markup, /<dialog\b/);
  assert.match(markup, /<div class="dk-dialog__head">\s*<h2 id="transaction-details-title">Go Daddy &lt;transaction&gt;<\/h2>/);
  assert.match(markup, /class="dk-icon-button" data-close-transaction-dialog aria-label="Close transaction details"/);
  assert.match(markup, /<div class="dk-dialog__body"><p>Record<\/p><\/div>/);
  assert.equal(count(markup, /data-close-transaction-dialog/g), 1);
});

test("the record says the state once, the amount once, and lists the other facts once each", () => {
  const markup = summary({
    transaction: {
      id: "transaction-1",
      transactionDate: "2024-09-12",
      paidDate: "2024-09-13",
      entryType: "expense",
      counterparty: "Go Daddy",
      description: ".COM Domain Registration",
      amount: "178.49",
      currency: "EUR",
      category: "Software and web services",
      subtype: "Subscription",
      vatAmount: "28.50",
      vatCurrency: "EUR",
    },
    invoice: { id: "invoice-1", originalFilename: "domain-renewal.pdf" },
    accountName: "Finom",
  });

  assert.match(markup, /<article class="dk-record bk-tx-record" data-tx-record="transaction-1">/);
  assert.match(markup, /<p class="dk-record__context">Expense<\/p>/);
  assert.doesNotMatch(markup, /dk-record__title/, "the dialog head carries the title");
  // One badge, then the amount in mono with its currency, the day the money moved and the account.
  assert.equal(count(markup, /class="dk-badge/g), 1);
  assert.match(markup, /<span class="dk-badge dk-badge--success" data-tx-state="attached">Invoice attached<\/span>/);
  assert.match(markup, /<span class="dk-record__fact dk-record__fact--data" data-tx-amount>−178\.49 EUR<\/span>/);
  assert.match(markup, /<span class="dk-record__fact">13 Sept? 2024<\/span><span class="dk-record__fact">Finom<\/span>/);
  assert.equal(count(markup, /178\.49/g), 1, "the amount is said once");
  // The file is opened from its name.
  assert.match(markup, /<button type="button" class="bk-text-link bk-tx-row__name" data-view-document="invoice-1" aria-label="Open invoice · domain-renewal\.pdf">domain-renewal\.pdf<\/button>/);
  assert.deepEqual(facts(markup), {
    "What for": ".COM Domain Registration",
    "Transaction date": facts(markup)["Transaction date"],
    VAT: "28.50 EUR",
    Category: "Software and web services",
    Type: "Subscription",
  });
  assert.match(facts(markup)["Transaction date"], /^12 Sept? 2024$/);
  assert.doesNotMatch(markup, /Raw bank name|Name at the bank|EUR amount|Original amount/);
  assert.doesNotMatch(markup, /dk-button--primary/, "nothing is left to decide here");
});

test("VAT prefers the converted EUR value and a zero is no fact", () => {
  const transaction = { entryType: "expense", counterparty: "Vendor", transactionDate: "2024-09-12", amount: "110.35", currency: "USD", vatAmount: "110.35", vatCurrency: "USD" };
  assert.equal(facts(summary({ transaction: { ...transaction, vatEur: 98.12 } })).VAT, "98.12 EUR");
  assert.equal(facts(summary({ transaction: { ...transaction, vatEur: 0 } })).VAT, undefined);
  assert.equal(facts(summary({ transaction: { ...transaction, vatAmount: "", reverseCharge: true } })).VAT, "Reverse charge");
});

test("every active receipt PDF is listed by name with its kind", () => {
  const documents = [1, 2, 3].map((number) => ({
    id: `receipt-${number}`, status: "active", documentType: "receipt",
    originalFilename: `synthetic-${number}.pdf`,
  }));
  const markup = summary({
    transaction: { counterparty: "Saved Vendor", description: "Saved purpose", amount: "123", currency: "EUR" },
    documents: [...documents, { id: "inactive", status: "deleted", documentType: "receipt" }],
  });
  assert.equal(count(markup, /data-view-document="receipt-/g), 3);
  assert.equal(count(markup, /<span class="bk-tx-row__meta">Receipt<\/span>/g), 3);
  assert.match(markup, /<h3 class="dk-record__section-title">Invoices<\/h3>/);
  assert.doesNotMatch(markup, /data-view-document="inactive"|No invoice/);
});

test("a missing invoice is the state and the next step; a foreign payment adds what was charged", () => {
  const markup = summary({
    transaction: {
      entryType: "income",
      counterparty: "Example Ltd",
      transactionDate: "2024-09-20",
      amount: "100.00",
      currency: "USD",
      amountEur: "92.30",
      exchangeRate: "1.0834",
      exchangeRateDate: "2024-09-20",
      exchangeRateSource: "ecb",
    },
  });

  assert.match(markup, /<p class="dk-record__context">Income<\/p>/);
  assert.match(markup, /<span class="dk-badge dk-badge--warning" data-tx-state="missing">No invoice<\/span>/);
  assert.equal(count(markup, /No invoice/g), 1);
  assert.match(markup, /data-tx-amount>\+92\.30 EUR</);
  assert.match(markup, /<p class="dk-next__text">Attach the invoice<\/p>/);
  assert.equal(count(markup, /Attach the invoice/g), 1, "the next step is said once");
  assert.equal(facts(markup)["Original amount"], "+100.00 USD");
  assert.match(facts(markup)["Exchange rate"], /^1 EUR = 1\.0834 USD · 20 Sept? 2024 · ecb$/);
  assert.match(markup, /<h3 class="dk-record__section-title">Suggested matches<\/h3><p class="bk-tx-note" role="status">Looking for matches…<\/p>/);
});

test("with the invoice attached the statement match is the next step, and its control is the one filled button", () => {
  const candidate = {
    bankKey: "revolut|row-1",
    accountLabel: "Revolut Business EUR",
    line: { date: "2024-09-12", amount: "-178.49", currency: "EUR", counterparty: "Go Daddy", reference: ".COM Domain Registration" },
  };
  const transaction = { id: "tx-1", entryType: "expense", counterparty: "Go Daddy", amount: "178.49", currency: "EUR" };
  const withInvoice = summary({ transaction, invoice: { id: "doc-1", originalFilename: "a.pdf" }, statementCandidates: [candidate] });
  assert.match(withInvoice, /<p class="dk-next__text">Match it to a statement line<\/p><select class="dk-select bk-tx-candidates" data-statement-candidate aria-label="Statement line">/);
  assert.match(withInvoice, /<option value="revolut\|row-1">12 Sept? 2024 · −178\.49 EUR · Go Daddy · \.COM Domain Registration · Revolut Business EUR<\/option>/);
  assert.match(withInvoice, /<div class="dk-next__actions"><button type="button" class="dk-button dk-button--primary" data-link-statement-row>Link line<\/button>/);
  assert.equal(count(withInvoice, /dk-button--primary/g), 1);
  assert.equal(count(withInvoice, /data-statement-candidate/g), 1);
  assert.doesNotMatch(withInvoice, /data-tx-statement/);

  // While the invoice is the step, the match keeps a secondary control in its own section.
  const withoutInvoice = summary({ transaction, statementCandidates: [candidate], suggestions: { documents: [], sponsor: { deals: [] } } });
  assert.match(withoutInvoice, /<p class="dk-next__text">Attach the invoice<\/p>/);
  assert.match(withoutInvoice, /data-tx-statement>.*<button type="button" class="dk-button dk-button--secondary" data-link-statement-row>Link line<\/button>/s);
  assert.equal(count(withoutInvoice, /data-statement-candidate/g), 1);
  assert.doesNotMatch(withoutInvoice, /dk-button--primary/);
});

test("the statement step has a loading, a failed and an unmatched reading", () => {
  const transaction = { counterparty: "Vendor", amount: "10", currency: "EUR" };
  const invoice = { id: "doc-1", originalFilename: "a.pdf" };
  const pending = summary({ transaction, invoice, statementPending: true });
  assert.match(pending, /class="dk-next dk-next--idle".*Checking the bank statement…/s);
  assert.doesNotMatch(pending, /Not matched to a statement|Nothing to match yet/);
  const failed = summary({ transaction, invoice, statementError: "gateway <down>" });
  assert.match(failed, /Could not check the bank statement<\/p><p class="dk-next__meta">gateway &lt;down&gt;<\/p>/);
  assert.equal(count(failed, /data-retry-statement-link/g), 1);
  assert.match(summary({ transaction, invoice }), /Nothing to match yet<\/p><p class="dk-next__meta">No line in the uploaded statements fits this payment\.<\/p>/);
  // Without an invoice the same three readings live in the Statement section.
  assert.match(summary({ transaction, statementPending: true }), /data-tx-statement>.*Checking the linked statement line…/s);
  assert.match(summary({ transaction, statementError: "boom" }), /data-tx-statement>.*Could not load statement details: boom.*data-retry-statement-link/s);
  assert.match(summary({ transaction }), /data-tx-statement>.*Not matched to a statement\./s);
});

test("the matched statement line is a closed row that says which line, with each fact once", () => {
  const transaction = { id: "tx-1", entryType: "expense", counterparty: "Go Daddy", amount: "178.49", currency: "EUR", transactionDate: "2024-09-12" };
  const statementLine = {
    accountLabel: "Revolut Business EUR",
    statementPeriod: "2024-08",
    bankKey: "revolut|row-1",
    statementRowIndex: 11,
    line: { date: "2024-09-12", amount: "-178.49", currency: "EUR", counterparty: "Go Daddy Europe", reference: ".COM Domain Registration" },
  };
  const options = { transaction, invoice: { id: "doc-1", originalFilename: "a.pdf" }, accountName: "Revolut Business EUR" };
  const markup = summary({ ...options, statementLink: { ...statementLine, statementArtifactId: "statement-artifact" } });

  assert.match(markup, /<details class="dk-disclosure" data-tx-disclosure="statement"><summary>/);
  assert.doesNotMatch(markup, /<details[^>]* open/);
  assert.match(markup, /<span class="dk-disclosure__title">Statement line<\/span><span class="dk-disclosure__meta">August 2024 statement, line of 12 Sept? 2024<\/span>/);
  assert.match(markup, /class="dk-next dk-next--idle".*Nothing left to do/s);
  const body = markup.slice(markup.indexOf("dk-disclosure__body"));
  assert.deepEqual(Object.keys(facts(body)), ["Statement", "Line date", "Line amount", "Name on the statement", "Reference", "Line in the file"]);
  assert.equal(facts(body)["Line amount"], "−178.49 EUR");
  assert.equal(facts(body)["Line in the file"], "12");
  assert.equal(count(markup, /Revolut Business EUR/g), 1, "the account stays on the state line");
  assert.match(body, /<button type="button" class="dk-button dk-button--secondary dk-button--sm" data-view-artifact="statement-artifact">Open statement<\/button>/);
  assert.doesNotMatch(markup, /<input|<textarea|contenteditable|data-statement-candidate/);
  assert.match(summary({ ...options, statementLink: { ...statementLine, statementDocumentId: "statement-document" } }), /data-view-document="statement-document"/);
  assert.match(summary({ ...options, statementLink: statementLine, isOpen: (key) => key === "statement" }), /data-tx-disclosure="statement"/);
  assert.match(summary({ ...options, statementLink: statementLine, isOpen: (key) => key === "statement" }), /<details class="dk-disclosure" open/);
});

test("dynamic values are escaped before being inserted into the markup", () => {
  const markup = summary({
    transaction: {
      entryType: "expense",
      counterparty: "Bank <name>",
      description: "What <for>",
      amount: "1.00",
      currency: "EUR",
      category: 'Tools "and" services',
    },
    invoice: { id: 'invoice" onclick="alert(1)', filename: "receipt <one>.pdf" },
  });

  assert.match(markup, /Tools &quot;and&quot; services/);
  assert.match(markup, /<dt>What for<\/dt><dd>What &lt;for&gt;<\/dd>/);
  assert.match(markup, />receipt &lt;one&gt;\.pdf<\/button>/);
  assert.match(markup, /data-view-document="invoice&quot; onclick=&quot;alert\(1\)"/);
  assert.doesNotMatch(markup, /data-view-document="invoice" onclick="alert\(1\)"/);
});

test("a sponsor payment names its deal as a link in the context line and edits What in place", () => {
  const markup = summary({
    transaction: {
      id: "receipt-1",
      entryType: "income",
      counterparty: "OMANE LLC",
      description: "Sponsor payment for deal deal-123",
      sponsorDealId: "deal-123",
      transactionDate: "2026-11-18",
      amount: "1070",
      currency: "USD",
    },
    editableWhat: true,
  });

  assert.match(markup, /<p class="dk-record__context">Income · <a href="\/sponsors\/deals\/deal-123">Sponsor deal<\/a><\/p>/);
  assert.equal(count(markup, /deal-123/g), 1);
  assert.match(markup, /<form class="bk-tx-what" data-what-form>\s*<label class="dk-label" for="bk-tx-what-input">What for<\/label>/);
  assert.match(markup, /name="description" value="Sponsor payment"/);
  assert.equal(count(markup, /What for/g), 1, "the editable field replaces the fact");
  assert.doesNotMatch(markup, /Sponsor payment for deal deal-123/);
  // No EUR value yet: the state line shows what was charged, and Details does not repeat it.
  assert.match(markup, /data-tx-amount>\+1070\.00 USD</);
  assert.equal(count(markup, /1070\.00/g), 1);
});

test("a payment split across invoices lists its rows", () => {
  const markup = summary({
    transaction: {
      id: "tx-9", entryType: "expense", counterparty: "Synthetic Shop", amount: "300", currency: "EUR",
      allocations: [
        { documentId: "doc-a", description: "Laptop stand", counterparty: "Synthetic Shop", amount: "100", category: "Equipment" },
        { documentId: "doc-b", description: "Desk lamp", amount: "200", category: "Equipment" },
      ],
    },
    invoice: { id: "doc-a", originalFilename: "a.pdf" },
  });
  assert.match(markup, /<h3 class="dk-record__section-title">Split<\/h3><span class="dk-record__section-meta">2 invoice rows<\/span>/);
  assert.match(markup, /Laptop stand<\/span><span class="bk-tx-row__meta">Synthetic Shop · Equipment<\/span>/);
  assert.match(markup, /<span class="dk-mono bk-tx-row__amount">−200\.00 EUR<\/span>/);
});

test("suggested matches offer attaching a file or opening the sponsor deal; only the first leads", () => {
  const options = { e: escapeHtml, formatAmount };
  assert.match(suggestionsMarkup({ ...options, suggestions: null }), /Looking for matches/);
  assert.match(suggestionsMarkup({ ...options, suggestions: { failed: true } }), /Suggestions are unavailable right now/);
  assert.match(suggestionsMarkup({ ...options, suggestions: { documents: [], sponsor: { deals: [] } } }), /No matching invoice or sponsor deal/);
  const suggestions = {
    documents: [{ id: "doc-9", documentType: "invoice", facts: { counterparty: "Cloudbase <Inc>", amount: "86.00", currency: "EUR", transactionDate: "2024-09-02" }, reasons: ["same amount", "1 day apart"] }],
    sponsor: { deals: [{ dealId: "deal 1", organizationName: "Example Sponsor", outstanding: "2000", currency: "EUR", reasons: ["sponsor name matches"] }] },
  };
  const markup = suggestionsMarkup({ ...options, suggestions, lead: true });
  assert.match(markup, /class="dk-button dk-button--primary dk-button--sm" data-attach-suggestion="doc-9">Attach</);
  assert.match(markup, /class="bk-text-link bk-tx-row__name" data-view-document="doc-9"/);
  assert.equal(count(markup, /data-view-document="doc-9"/g), 1, "the file opens from its name, not from a second View button");
  assert.match(markup, /Cloudbase &lt;Inc&gt;/);
  assert.match(markup, /Same amount, 1 day apart/);
  assert.match(markup, /class="dk-button dk-button--secondary dk-button--sm" href="\/sponsors\/deals\/deal%201">Open deal</);
  assert.match(markup, /€2,000\.00 outstanding/);
  assert.equal(count(markup, /dk-button--primary/g), 1);
  assert.doesNotMatch(suggestionsMarkup({ ...options, suggestions }), /dk-button--primary/);
  const confirming = suggestionsMarkup({
    ...options, lead: true,
    suggestions: { documents: [], sponsor: { deals: [{ dealId: "deal-2", organizationName: "Example Sponsor", outstanding: "0", currency: "EUR", reasons: ["confirms the payment recorded on 2024-09-04"], replacesPaymentId: "a".repeat(32) }] } },
  });
  assert.match(confirming, /Confirms the payment recorded on 2024-09-04/);
  assert.match(confirming, /class="dk-button dk-button--primary dk-button--sm" href="\/sponsors\/deals\/deal-2">Open deal</);
  assert.doesNotMatch(confirming, /outstanding/, "a paid deal shows no zero balance");
});

test("suggestions lead the record without an invoice and are a closed row once one is attached", () => {
  const transaction = { id: "tx-1", entryType: "expense", counterparty: "Example Tools", amount: "27", currency: "EUR" };
  const suggestions = {
    documents: [
      { id: "doc-1", documentType: "invoice", facts: { counterparty: "Example Tools", amount: "27.00", currency: "EUR" }, reasons: ["same amount"] },
      { id: "doc-2", documentType: "receipt", facts: {}, reasons: ["same counterparty"] },
    ],
    sponsor: { deals: [] },
  };
  const missing = summary({ transaction, suggestions, statementPending: true });
  assert.match(missing, /<p class="dk-next__meta">2 suggested matches below<\/p>/);
  assert.equal(count(missing, /dk-button--primary/g), 1);
  assert.match(missing, /dk-button--primary dk-button--sm" data-attach-suggestion="doc-1"/);
  assert.doesNotMatch(missing, /data-tx-disclosure="suggestions"/);

  const attached = summary({ transaction, suggestions, invoice: { id: "doc-0", originalFilename: "a.pdf" }, statementPending: true });
  assert.match(attached, /data-tx-disclosure="suggestions"><summary>.*<span class="dk-disclosure__title">Other suggestions<\/span><span class="dk-disclosure__meta">2 files<\/span>/s);
  assert.doesNotMatch(attached, /dk-button--primary|Suggested matches/);
  // Nothing found is no row at all.
  assert.doesNotMatch(summary({ transaction, suggestions: { documents: [] }, invoice: { id: "doc-0" } }), /data-tx-disclosure="suggestions"/);
  // Only a sponsor deal fits: that is the step.
  const deal = summary({ transaction: { ...transaction, entryType: "income" }, suggestions: { documents: [], sponsor: { deals: [{ dealId: "d1", organizationName: "Example Robotics" }] } } });
  assert.match(deal, /<p class="dk-next__text">Match it to a sponsor deal<\/p><p class="dk-next__meta">1 possible deal below<\/p>/);
});

test("a voided transaction says so and asks for nothing", () => {
  const markup = summary({ transaction: { id: "tx-1", entryType: "expense", counterparty: "Vendor", amount: "5", currency: "EUR", voidStatus: "voided" } });
  assert.match(markup, /<span class="dk-badge" data-tx-state="voided">Voided<\/span>/);
  assert.doesNotMatch(markup, /dk-next|Suggested matches|data-tx-statement/);
});

test("a transaction the ledger does not have says so and offers the way back", () => {
  const markup = bookkeepingTransactionMissingMarkup();
  assert.match(markup, /This transaction is not in the ledger/);
  assert.match(markup, /<button type="button" class="dk-button dk-button--secondary" data-close-transaction-dialog>Back to the transactions<\/button>/);
});
