import assert from "node:assert/strict";
import { test } from "node:test";
import {
  invoiceIdOf, invoiceListMarkup, invoiceMissingFields, invoiceNextMarkup, invoicePath, invoiceReadinessMarkup, invoiceRecordMarkup,
  invoiceStateBadges, invoiceUnavailableMarkup, invoiceWarnings,
} from "../src/surfaces/finance/invoice-record.js";
import { escapeHtml as escape } from "../src/core/html.js";

const draft = {
  id: "a".repeat(64), revision: 3, status: "pending",
  fields: { counterparty: "Example <Vendor>", description: "Hosting, November", amount: "12.00", currency: "USD", archiveRequired: true },
  extraction: { method: "template:synthetic", evidence: ["Invoice total label", "finance:template:synthetic"], issues: ["Confirm payment evidence and actual EUR bank amount"] },
  source: { intakeItemIds: ["intake-demo"], artifactId: "artifact-demo", checksum: "c".repeat(64) },
  destinations: { dropbox: { state: "pending", operationId: "archive-demo" }, sheets: { state: "pending", operationId: "sheet-demo" } },
  audit: [{ action: "staged", actor: "email-intake", at: "2026-10-03T08:00:00Z", revision: 1 }],
  missingEvidence: ["paymentEvidence", "amountEur"], publicationStatus: "not-confirmed", duplicateInvoiceIds: [],
};
const complete = {
  counterparty: "A", description: "B", paymentEvidence: "C", invoiceNumber: "D", accountContext: "E",
  transactionDate: "2026-10-01", paidDate: "2026-10-02", amount: "12.00", amountEur: "11.00", currency: "USD", archiveRequired: true,
};
const count = (text, part) => text.split(part).length - 1;
const menuOf = (markup) => markup.slice(markup.indexOf('class="dk-menu"'), markup.indexOf("</header>"));
const withIssues = (issues, more = {}) => ({ ...draft, ...more, extraction: { ...draft.extraction, issues } });

test("one invoice has an address of its own", () => {
  const id = "a".repeat(64);
  assert.equal(invoicePath(id), `/bookkeeping/invoices/${id}`);
  assert.equal(invoiceIdOf(invoicePath(id)), id);
  assert.equal(invoiceIdOf(`${invoicePath(id)}/`), id);
  for (const other of ["/bookkeeping", "/bookkeeping/invoices", "/bookkeeping/invoices/a/b", "/bookkeeping/tuition/x", "/bookkeeping/invoices/%E0"]) {
    assert.equal(invoiceIdOf(other), "", other);
  }
});

test("a pending invoice is a page record: the way back, the provider, one state, and nothing of the queue around it", () => {
  const markup = invoiceRecordMarkup(draft, escape);
  assert.match(markup, /<a class="dk-record__back" href="\/bookkeeping" data-invoice-back>[\s\S]*?<span>Bookkeeping<\/span><\/a>/);
  assert.ok(markup.includes('<p class="dk-record__context">Invoice</p>'));
  assert.match(markup, /<h1 class="dk-record__title" tabindex="-1">Example &lt;Vendor&gt;<\/h1>/);
  assert.ok(markup.includes('<span class="dk-badge dk-badge--info">To review</span>'));
  // While it is edited the head keeps the amount; the form holds the description, the date and the number.
  assert.deepEqual([...markup.matchAll(/class="dk-record__fact[^"]*">([^<]*)</g)].map((match) => match[1]), ["12.00 USD"]);
  assert.equal(count(markup, "Hosting, November"), 1);
  // No queue around the record.
  assert.doesNotMatch(markup, /Forwarded invoices|dk-split|data-review-invoice|data-invoice-readiness|to review</);
  // The way back follows where the invoice was opened from.
  const fromList = invoiceRecordMarkup(draft, escape, { origin: { label: "Forwarded invoices", href: "/bookkeeping?view=invoices" } });
  assert.match(fromList, /class="dk-record__back" href="\/bookkeeping\?view=invoices" data-invoice-back>[\s\S]*?<span>Forwarded invoices<\/span>/);
  // Open PDF is the one secondary button; the rare and the destructive action are menu items, the destructive one last.
  assert.equal(count(markup.slice(0, markup.indexOf("</header>")), "dk-button dk-button--secondary\""), 1);
  const menu = menuOf(markup);
  assert.ok(menu.indexOf('data-invoice-action="reextract"') < menu.indexOf("data-invoice-reject"));
  assert.match(menu, /dk-menu__item dk-menu__item--danger" role="menuitem" data-invoice-reject>Reject invoice…/);
  // The values to check come before the closed rows; each closed row says what is inside.
  assert.ok(markup.indexOf('data-invoice-group="payment"') < markup.indexOf("dk-disclosures"));
  for (const meta of ["Not filled in", "Not published yet", "Read by the provider&#39;s layout · 1 value found", "Last: received by Email intake, 3 Oct 2026"]) {
    assert.ok(markup.includes(`<span class="dk-disclosure__meta">${meta}</span>`), meta);
  }
  assert.ok(!/<details[^>]* open/.test(markup), "every row starts closed");
  // No storage key, operation id, intake id, checksum or reader code is shown.
  assert.doesNotMatch(markup.replaceAll(draft.id, ""), /intake-demo|artifact-demo|archive-demo|sheet-demo|c{64}|finance:template|template:synthetic/);
});

test("while values are missing the Next band counts them and reaches the first one, with no filled button", () => {
  const markup = invoiceRecordMarkup(draft, escape);
  assert.equal(count(markup, "dk-button--primary"), 0);
  assert.ok(!markup.includes("data-invoice-verify"));
  const next = invoiceNextMarkup(draft);
  assert.match(next, /2 values still needed/);
  assert.ok(!next.includes("dk-next__meta"));
  // The first one in the order the form shows them, not the order the server lists them.
  assert.match(next, /<button type="button" class="dk-button dk-button--secondary" data-invoice-go="amountEur">Go to Paid in EUR<\/button>/);
  assert.doesNotMatch(next, /Payment evidence|disabled/);
  assert.match(invoiceNextMarkup(draft, { missing: ["paidDate"], dirty: true }), /1 value still needed[\s\S]*data-invoice-go="paidDate">Go to Date paid/);
});

test("a value the invoice still needs is marked once at its field and never hidden in a closed row", () => {
  const markup = invoiceRecordMarkup({ ...draft, fields: { ...draft.fields, archiveRequired: false }, missingEvidence: ["archiveExceptionReason"] }, escape);
  assert.match(markup, /<details class="dk-disclosure" open data-invoice-section="filing">/);
  assert.deepEqual([...markup.matchAll(/data-invoice-needed="(\w+)">/g)].map((match) => match[1]), ["archiveExceptionReason"]);
  assert.match(markup, /Why the PDF is not archived <span class="dk-field__flag" data-invoice-needed="archiveExceptionReason">needed<\/span>/);
  assert.match(markup, /Provider <span class="dk-field__flag" data-invoice-needed="counterparty" hidden>/);
  // The fields are a compact form grid; a long value takes the row.
  assert.match(markup, /<div class="dk-form-grid"><label class="dk-field dk-field--wide"><span class="dk-label">Provider/);
  assert.match(markup, /<label class="dk-field"><span class="dk-label">Date sent/);
});

test("a complete pending invoice has its one filled button, and verifying says when it saves first", () => {
  const ready = { ...draft, missingEvidence: [] };
  const next = invoiceNextMarkup(ready);
  assert.match(next, /Check the values against the PDF, then verify[\s\S]*dk-button--primary" data-invoice-verify>Verify and publish/);
  // No sentence under the step; with unsaved edits the button itself says it saves first.
  assert.ok(!next.includes("dk-next__meta"));
  const dirty = invoiceNextMarkup(ready, { dirty: true });
  assert.ok(dirty.includes("data-invoice-verify>Save, verify and publish<") && !dirty.includes("dk-next__meta"));
  assert.equal(count(invoiceRecordMarkup(ready, escape), "dk-button--primary"), 1);
});

test("the client's missing-value rule is the server's, in the order of the form", () => {
  assert.deepEqual(invoiceMissingFields(complete), []);
  assert.deepEqual(invoiceMissingFields({ ...complete, paidDate: "", amountEur: null, currency: "usd" }), ["currency", "paidDate", "amountEur"]);
  assert.deepEqual(invoiceMissingFields({ ...complete, amount: "0", archiveRequired: false }), ["amount", "archiveExceptionReason"]);
});

test("every code the reader reports becomes a sentence at its field or about the invoice; none reaches the screen", () => {
  const codes = [
    "missing:counterparty", "missing:invoiceNumber", "missing:date", "missing:currency", "missing:net", "missing:vat", "missing:gross",
    "missing:vatRate", "missing:description", "invalid:date", "invalid:currency", "invalid:net", "invalid:vat", "invalid:gross",
    "invalid:vatRate", "unexpected:period", "inconsistent:net+vat=gross", "inconsistent:vatRate", "unsupported:document-type",
    "confidence:low", "uncertain:gross", "uncertain:paymentChannel", "uncertain:description", "contradiction:description",
    "disagreement:net", "disagreement:vat", "disagreement:gross", "disagreement:vatRate", "disagreement:currency", "disagreement:date",
    "disagreement:invoiceNumber", "disagreement:direction", "reader-unavailable:retry-extraction", "conversion-unavailable:retry-extraction",
    "Credit note with conflicting refunded amounts (10.00, 12.00): confirm the refunded amount",
    "PDF text extraction failed: spawn pdftotext ENOENT", "Blank conversion \u2014 original needed",
    "Provider identified from the email, not the document: confirm it against the PDF",
    "Unsupported or ambiguous layout: complete the draft manually", "Total not identified: enter the invoice amount during review",
    "some-new:code",
  ];
  const record = withIssues(codes, { missingEvidence: invoiceMissingFields(draft.fields) });
  const { fields, notes } = invoiceWarnings(record);
  const sentences = [...Object.values(fields).flat().map((item) => item.text), ...notes];
  for (const sentence of sentences) {
    assert.match(sentence, /^[A-Z].*\.$/, sentence);
    assert.doesNotMatch(sentence, /[a-z]:[a-zA-Z+]|ENOENT|retry-extraction|vatRate|net\+vat/, sentence);
  }
  assert.deepEqual(fields.vatRate.map((item) => item.text), [
    "Not found in the PDF.", "The value read from the PDF is not valid.", "The rate does not match the net and VAT amounts.",
    "Two readings of the PDF disagree on this value.",
  ]);
  assert.deepEqual(fields.transactionDate.map((item) => item.text), [
    "Not found in the PDF.", "The value read from the PDF is not valid.", "The date is outside the expected period.",
    "Two readings of the PDF disagree on this value.",
  ]);
  assert.ok(fields.amount.some((item) => item.text === "The credit note shows different refunded amounts (10.00, 12.00). Enter the one that was refunded."));
  assert.deepEqual(fields.counterparty.map((item) => item.text), ["Not found in the PDF.", "Taken from the email, not from the PDF."]);
  assert.deepEqual(fields.grossAmountEur.map((item) => item.text), ["No exchange rate was available."]);
  const remarks = [
    "Not recognised as an invoice, a receipt or a credit note.",
    "Low confidence in the values.",
    "The reader was not sure about payment channel.",
    "Income or expense was unclear: treated as an expense.",
    "The reader was unavailable: only labelled values were picked up.",
    "The text of the PDF could not be read: the values come from its page images.",
    "The layout of this PDF was not recognised.",
    "The reader flagged some new code.",
  ];
  assert.deepEqual(notes, remarks);
  const markup = invoiceRecordMarkup(record, escape);
  assert.doesNotMatch(markup, /(missing|invalid|uncertain|disagreement|inconsistent|confidence|unexpected|contradiction|unsupported|some-new):[a-zA-Z]/);
  assert.doesNotMatch(markup, /retry-extraction|ENOENT/);
  // A value in doubt opens its closed row; the band says how many there are once nothing is missing.
  assert.match(markup, /<details class="dk-disclosure" open data-invoice-section="tax">/);
  assert.match(invoiceNextMarkup({ ...record, missingEvidence: [] }), /<p class="dk-next__meta">\d+ values marked to check<\/p>/);
  // What the reader said about the reading as a whole is listed in its own closed row, not in a box above the form.
  assert.ok(!markup.includes("dk-callout") && !markup.includes("data-invoice-check"));
  assert.ok(markup.includes(`<span class="dk-disclosure__meta">Read by the provider&#39;s layout · 1 value found · ${remarks.length} remarks</span>`));
  assert.equal(count(markup.slice(markup.indexOf("data-invoice-remarks")), "<li>"), remarks.length);
  assert.ok(markup.indexOf("data-invoice-remarks") > markup.indexOf('data-invoice-section="source"'));
});

test("what a field still needs is said once: a needed value is not also 'not found', and an absent optional one says so while empty", () => {
  const record = withIssues(["missing:date", "missing:vatRate", "disagreement:gross"], { missingEvidence: invoiceMissingFields(draft.fields) });
  const markup = invoiceRecordMarkup(record, escape);
  // Date sent is required: "needed" in the label, the "not found" line stays hidden.
  assert.match(markup, /data-invoice-needed="transactionDate">needed<\/span>/);
  assert.match(markup, /<span class="dk-hint dk-hint--warning" data-invoice-not-found="transactionDate" hidden>/);
  // VAT rate is optional: it says why it is empty, in its (closed) row.
  assert.match(markup, /<span class="dk-hint dk-hint--warning" data-invoice-not-found="vatRate">Not found in the PDF\.<\/span>/);
  assert.match(markup, /<details class="dk-disclosure" data-invoice-section="tax">/);
  assert.match(markup, /name="amount"[^>]*\/><span class="dk-hint dk-hint--warning" data-invoice-doubt="amount">Two readings of the PDF disagree on this value\.<\/span>/);
  // No box above the form repeats the fields.
  assert.ok(!markup.includes("dk-callout"));
});

test("partial publication is the exception badge and the step; the destinations say which one failed", () => {
  const record = {
    ...draft, status: "confirmed", publicationStatus: "incomplete", missingEvidence: [],
    fields: { ...draft.fields, invoiceNumber: "INV-7", transactionDate: "2026-10-01", paidDate: "2026-10-04", amountEur: "11.00", paymentEvidence: "Bank line" },
    verification: { actor: "user-1", at: "2026-10-04T09:30:00Z", revision: 3 },
    destinations: { dropbox: { state: "verified", operationId: "archive-demo", reference: "Invoices 2026 / file.pdf" }, sheets: { state: "blocked", operationId: "sheet-demo", error: "Header mapping incompatible" } },
  };
  const markup = invoiceRecordMarkup(record, escape, { people: { "user-1": "Grace" } });
  assert.deepEqual(invoiceStateBadges(record), [{ label: "Verified", tone: "success" }, { label: "Not published", tone: "danger" }]);
  assert.match(markup, /Publication did not finish[\s\S]*Header mapping incompatible[\s\S]*dk-button--primary" data-invoice-action="retry">Retry publication/);
  assert.ok(!invoiceNextMarkup({ ...record, destinations: {} }).includes("dk-next__meta"), "no filler sentence when no error was reported");
  assert.equal(count(markup, "dk-button--primary"), 1);
  assert.ok(markup.includes('<span class="dk-disclosure__meta">Expense sheet: blocked · Archive: published</span>'));
  assert.match(markup, /<dt>Values verified by<\/dt><dd>Grace, 4 Oct 2026, 09:30<\/dd>/);
  assert.match(markup, /<dt>Archive<\/dt><dd>Published: Invoices 2026 \/ file\.pdf<\/dd>/);
  // A verified invoice is read, not edited: facts, each once; what the head states is not listed again.
  assert.ok(!markup.includes("<input") && !markup.includes("data-invoice-fields") && !markup.includes("data-invoice-verify"));
  assert.deepEqual([...markup.matchAll(/class="dk-record__fact[^"]*">([^<]*)</g)].map((match) => match[1]), ["12.00 USD", "Sent 1 Oct 2026", "No. INV-7"]);
  assert.match(markup, /<dt>What it is for<\/dt><dd>Hosting, November<\/dd>/);
  assert.match(markup, /<dt>Paid in EUR<\/dt><dd><span class="dk-mono">11\.00 EUR<\/span><\/dd>/);
  assert.equal(count(markup, "12.00 USD"), 1);
  assert.ok(!markup.includes("<dt>Provider</dt>") && !markup.includes("<dt>Amount</dt>") && !markup.includes("<dt>Date sent</dt>"));
  assert.ok(!markup.includes("data-dk-record-more"), "nothing destructive or rare is left to offer");
});

test("a published or rejected invoice has nothing to do; the next one to review is a small link in the band", () => {
  const next = "b".repeat(64);
  for (const [record, word] of [[{ ...draft, status: "rejected" }, "Rejected"], [{ ...draft, status: "confirmed", publicationStatus: "complete" }, "Published"]]) {
    const markup = invoiceRecordMarkup(record, escape, { nextId: next, more: 2 });
    assert.ok(!markup.includes("dk-button--primary"));
    assert.ok(!markup.includes("data-invoice-action=") && !markup.includes("data-invoice-reject") && !markup.includes("data-invoice-save"));
    assert.match(markup, new RegExp(`dk-next dk-next--idle[\\s\\S]*${word}\\. 2 more to review\\.[\\s\\S]*href="/bookkeeping/invoices/${next}" data-invoice-open="${next}">Next invoice`));
    assert.match(invoiceNextMarkup(record), new RegExp(`${word}\\. Nothing left to do\\.`));
  }
});

test("untouched drafts offer re-reading the PDF; corrected or re-read drafts do not", () => {
  assert.ok(invoiceRecordMarkup(draft, escape).includes('data-invoice-action="reextract"'));
  for (const action of ["corrected", "re-extracted"]) {
    const changed = { ...draft, audit: [...draft.audit, { action, actor: "operator", at: "2026-10-04T00:00:00Z", revision: 2 }] };
    assert.ok(!invoiceRecordMarkup(changed, escape).includes('data-invoice-action="reextract"'));
  }
});

test("a blank conversion and a possible duplicate are one exception badge each, with no sentence; the other draft opens from the menu by name", () => {
  const other = "b".repeat(64);
  const record = {
    ...draft,
    extraction: { ...draft.extraction, blankConversion: true, issues: ["Blank conversion \u2014 original needed", "Confirm payment evidence and actual EUR bank amount"] },
    duplicateInvoiceIds: [other],
  };
  assert.deepEqual(invoiceStateBadges(record).map((badge) => badge.label), ["To review", "Original needed"]);
  assert.deepEqual(invoiceStateBadges({ ...draft, duplicateInvoiceIds: [other] }).map((badge) => badge.label), ["To review", "Possible duplicate"]);
  const markup = invoiceRecordMarkup(record, escape, { siblings: { [other]: "Example, 12.00 USD, 1 Oct 2026" } });
  assert.doesNotMatch(markup, /dk-callout|came through blank|Same provider|original needed/);
  const menu = menuOf(markup);
  assert.match(menu, new RegExp(`^[^]*?<a class="dk-menu__item" role="menuitem" href="/bookkeeping/invoices/${other}" data-invoice-open="${other}">Open Example, 12\\.00 USD, 1 Oct 2026</a>`));
  assert.ok(menu.indexOf("data-invoice-open") < menu.indexOf("data-invoice-reject"));
  // The other draft is named, never shown as an id.
  assert.ok(!markup.replaceAll(`invoices/${other}`, "").replaceAll(`open="${other}"`, "").includes(other.slice(0, 8)));
});

test("the PDF takes a column beside the record when the page passes one", () => {
  const plain = invoiceRecordMarkup(draft, escape);
  assert.ok(!plain.includes("dk-record--document") && !plain.includes("dk-record__document"));
  const beside = invoiceRecordMarkup(draft, escape, { documentHtml: '<div data-invoice-pdf></div>' });
  assert.match(beside, /<article class="dk-record dk-record--document invoice-record"/);
  assert.match(beside, /<aside class="dk-record__document" aria-label="Invoice PDF"><div data-invoice-pdf><\/div><\/aside>/);
  // The whole record, head included, is the column beside the document.
  assert.ok(beside.indexOf("dk-record__column") < beside.indexOf("dk-record__head"));
  assert.ok(beside.indexOf("dk-disclosures") < beside.indexOf("dk-record__document\""));
});

test("an address without an invoice says so in the record's place, with the way back and Retry", () => {
  const missing = invoiceUnavailableMarkup({ missing: true }, escape);
  assert.match(missing, /Invoice not found[\s\S]*No forwarded invoice exists at this address[\s\S]*data-invoice-retry>Retry/);
  assert.match(missing, /class="dk-record__back" href="\/bookkeeping" data-invoice-back/);
  assert.match(invoiceUnavailableMarkup({ missing: false, error: "offline <now>" }, escape), /Invoice unavailable[\s\S]*role="alert">The invoice could not be loaded: offline &lt;now&gt;/);
});

test("the list of all forwarded invoices is plain rows, the ones to review first, each a link to its page", () => {
  const rows = [
    { ...draft, id: "b".repeat(64), status: "confirmed", publicationStatus: "complete", fields: { ...draft.fields, counterparty: "Amazon Web Services", transactionDate: "2026-08-02" } },
    { ...draft, id: "c".repeat(64), fields: { ...draft.fields, counterparty: "OpenAI", description: "ChatGPT Plus", transactionDate: "2026-08-01" } },
    { ...draft, id: "d".repeat(64), status: "rejected", fields: { counterparty: "" } },
  ];
  const markup = invoiceListMarkup(rows, escape);
  assert.deepEqual([...markup.matchAll(/data-review-invoice="([a-d])/g)].map((match) => match[1]), ["c", "b", "d"]);
  assert.match(markup, new RegExp(`<a class="invoice-list__row" href="/bookkeeping/invoices/${"c".repeat(64)}" data-review-invoice=`));
  // A plain list: no pane beside it and no selected row.
  assert.doesNotMatch(markup, /dk-split|aria-current/);
  // Only an invoice to review carries a badge; the amount reads as data.
  assert.equal(count(markup, 'class="dk-badge'), 1);
  assert.ok(markup.includes('<span>1 Aug 2026</span><span class="dk-mono">12.00 USD</span>'));
  assert.ok(markup.includes("<span>Published</span>") && markup.includes("<span>Rejected</span>") && markup.includes("Unidentified provider"));
  const empty = invoiceListMarkup([], escape);
  assert.ok(empty.includes("No invoices received.") && !empty.includes("invoice-list__row"));
});

test("publication readiness is a closed row under the list", () => {
  const blocked = invoiceReadinessMarkup({ ready: false, checks: [{ name: "source-storage", ready: true, message: "ok" }, { name: "publication-config", ready: false, message: "Settings missing" }] }, escape);
  assert.match(blocked, /<summary>Publication is blocked · 1 check<\/summary>/);
  assert.match(blocked, /Source storage: ready<\/li><li>Publication settings: needs attention<span class="invoice-readiness__why">Settings missing/);
  assert.match(invoiceReadinessMarkup({ ready: true, checks: [] }, escape), /Publication is ready/);
  assert.match(invoiceReadinessMarkup({ error: "offline" }, escape), /Publication could not be checked/);
});

test("an invoice that prints no VAT rate can still be verified: the empty rate is marked at its field and blocks nothing", () => {
  // The server does not require a VAT rate; the reader only reports that it found none.
  const record = withIssues(["missing:vatRate", "missing:net", "missing:vat"], { fields: { ...complete }, missingEvidence: [] });
  assert.deepEqual(invoiceMissingFields(record.fields), []);
  const markup = invoiceRecordMarkup(record, escape);
  assert.match(markup, /dk-button--primary" data-invoice-verify>Verify and publish</);
  assert.ok(!markup.includes("disabled data-invoice-verify") && !markup.includes("dk-next__meta"));
  assert.match(markup, /name="vatRate"[^>]*value="" \/><span class="dk-hint dk-hint--warning" data-invoice-not-found="vatRate">Not found in the PDF\.<\/span>/);
  // Entering 0 (no VAT on this invoice) is a value like any other, and the mark goes.
  const zero = invoiceRecordMarkup({ ...record, fields: { ...record.fields, vatRate: "0" } }, escape);
  assert.match(zero, /data-invoice-not-found="vatRate" hidden>/);
});
