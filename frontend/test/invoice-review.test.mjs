import assert from "node:assert/strict";
import { test } from "node:test";
import { invoiceReviewShellMarkup, markOpenInvoiceRow } from "../src/surfaces/finance/invoices.js";
import {
  invoiceMissingFields, invoiceNextMarkup, invoiceQueueMarkup, invoiceReadinessMarkup, invoiceRecordMarkup, invoiceStateBadges,
} from "../src/surfaces/finance/invoice-record.js";
import { escapeHtml as escape } from "../src/core/html.js";

const draft = {
  id: "a".repeat(64), revision: 3, status: "pending",
  fields: { counterparty: "Example <Vendor>", description: "Hosting, November", amount: "12.00", currency: "USD", archiveRequired: true },
  extraction: { method: "deterministic-text", evidence: ["Invoice total label"], issues: ["Payment requires bank evidence"] },
  source: { intakeItemIds: ["intake-demo"], artifactId: "artifact-demo", checksum: "c".repeat(64) },
  destinations: { dropbox: { state: "pending", operationId: "archive-demo" }, sheets: { state: "pending", operationId: "sheet-demo" } },
  audit: [{ action: "staged", actor: "email-intake", at: "2026-10-03T08:00:00Z", revision: 1 }],
  missingEvidence: ["paymentEvidence", "amountEur"], publicationStatus: "not-confirmed", duplicateInvoiceIds: [],
};
const count = (text, part) => text.split(part).length - 1;
const menuOf = (markup) => markup.slice(markup.indexOf('class="dk-menu"'), markup.indexOf("</header>"));

test("a pending invoice says what is missing, holds its one filled button in the Next band and keeps Reject in the menu", () => {
  const markup = invoiceRecordMarkup(draft, escape);
  // The pane head carries the provider: the record starts at its context.
  assert.ok(!markup.includes("dk-record__title"));
  assert.ok(markup.includes('<p class="dk-record__context">Invoice · Hosting, November</p>'));
  assert.ok(markup.includes('<span class="dk-badge dk-badge--info">To review</span>'));
  assert.ok(markup.includes('<span class="dk-record__fact dk-record__fact--data">12.00 USD</span>'));
  // One filled button; it waits for the missing values, which the band names.
  assert.equal(count(markup, "dk-button--primary"), 1);
  assert.match(markup, /dk-next[\s\S]*Fill in what is missing before verifying[\s\S]*Payment evidence, Paid in EUR[\s\S]*dk-button--primary" disabled data-invoice-verify/);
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
  // No storage key, operation id, intake id or checksum is shown.
  assert.doesNotMatch(markup.replaceAll(draft.id, ""), /intake-demo|artifact-demo|archive-demo|sheet-demo|c{64}/);
  assert.ok(markup.includes("Example &lt;Vendor&gt;"));
});

test("a value the invoice still needs is marked and never hidden in a closed row", () => {
  const markup = invoiceRecordMarkup({ ...draft, fields: { ...draft.fields, archiveRequired: false }, missingEvidence: ["archiveExceptionReason"] }, escape);
  assert.match(markup, /<details class="dk-disclosure" open data-invoice-section="filing">/);
  assert.deepEqual([...markup.matchAll(/data-invoice-needed="(\w+)">/g)].map((match) => match[1]), ["archiveExceptionReason"]);
  assert.match(markup, /Why the PDF is not archived <span class="invoice-field__needed" data-invoice-needed="archiveExceptionReason">needed<\/span>/);
  assert.match(markup, /Provider <span class="invoice-field__needed" data-invoice-needed="counterparty" hidden>/);
});

test("a complete pending invoice can be verified, and verifying says when it saves first", () => {
  const ready = { ...draft, missingEvidence: [] };
  assert.match(invoiceNextMarkup(ready), /Check the values against the PDF, then verify[\s\S]*Verifying publishes to the expense sheet and the archive\.[\s\S]*dk-button--primary" data-invoice-verify/);
  assert.match(invoiceNextMarkup(ready, { dirty: true }), /Verifying saves your changes and publishes/);
  assert.match(invoiceNextMarkup(ready, { missing: ["paidDate"], dirty: true }), /Date paid[\s\S]*disabled data-invoice-verify/);
});

test("the client's missing-value rule is the server's", () => {
  const complete = {
    counterparty: "A", description: "B", paymentEvidence: "C", invoiceNumber: "D", accountContext: "E",
    transactionDate: "2026-10-01", paidDate: "2026-10-02", amount: "12.00", amountEur: "11.00", currency: "USD", archiveRequired: true,
  };
  assert.deepEqual(invoiceMissingFields(complete), []);
  assert.deepEqual(invoiceMissingFields({ ...complete, paidDate: "", amountEur: null, currency: "usd" }), ["paidDate", "amountEur", "currency"]);
  assert.deepEqual(invoiceMissingFields({ ...complete, amount: "0", archiveRequired: false }), ["amount", "archiveExceptionReason"]);
});

test("partial publication is the exception badge and the step; the destinations say which one failed", () => {
  const record = {
    ...draft, status: "confirmed", publicationStatus: "incomplete", missingEvidence: [],
    fields: { ...draft.fields, paidDate: "2026-10-04", amountEur: "11.00", paymentEvidence: "Bank line" },
    verification: { actor: "user-1", at: "2026-10-04T09:30:00Z", revision: 3 },
    destinations: { dropbox: { state: "verified", operationId: "archive-demo", reference: "Invoices 2026 / file.pdf" }, sheets: { state: "blocked", operationId: "sheet-demo", error: "Header mapping incompatible" } },
  };
  const markup = invoiceRecordMarkup(record, escape, { people: { "user-1": "Grace" } });
  assert.deepEqual(invoiceStateBadges(record), [{ label: "Verified", tone: "success" }, { label: "Not published", tone: "danger" }]);
  assert.match(markup, /Publication did not finish[\s\S]*Header mapping incompatible[\s\S]*dk-button--primary" data-invoice-action="retry">Retry publication/);
  assert.equal(count(markup, "dk-button--primary"), 1);
  assert.ok(markup.includes('<span class="dk-disclosure__meta">Expense sheet: blocked · Archive: published</span>'));
  assert.match(markup, /<dt>Values verified by<\/dt><dd>Grace, 4 Oct 2026, 09:30<\/dd>/);
  assert.match(markup, /<dt>Archive<\/dt><dd>Published: Invoices 2026 \/ file\.pdf<\/dd>/);
  // A verified invoice is read, not edited: facts, each once; what the head states is not listed again.
  assert.ok(!markup.includes("<input") && !markup.includes("data-invoice-fields") && !markup.includes("data-invoice-verify"));
  assert.match(markup, /<dt>Paid in EUR<\/dt><dd><span class="dk-mono">11\.00 EUR<\/span><\/dd>/);
  assert.equal(count(markup, "12.00 USD"), 1);
  assert.ok(!markup.includes("<dt>Provider</dt>") && !markup.includes("<dt>Amount</dt>"));
  assert.ok(!markup.includes("data-dk-record-more"), "nothing destructive or rare is left to offer");
});

test("a published or rejected invoice has nothing to do but move on to the next one", () => {
  for (const [record, word] of [[{ ...draft, status: "rejected" }, "Rejected"], [{ ...draft, status: "confirmed", publicationStatus: "complete" }, "Published"]]) {
    const markup = invoiceRecordMarkup(record, escape, { nextId: "b".repeat(64), more: 2 });
    assert.ok(!markup.includes("dk-button--primary"));
    assert.ok(!markup.includes("data-invoice-action=") && !markup.includes("data-invoice-reject") && !markup.includes("data-invoice-save"));
    assert.match(markup, new RegExp(`dk-next dk-next--idle[\\s\\S]*${word}\\. 2 more to review\\.[\\s\\S]*data-invoice-open="${"b".repeat(64)}">Next invoice`));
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

test("a blank conversion and a possible duplicate are one exception badge and a note that names the other draft", () => {
  const other = "b".repeat(64);
  const record = {
    ...draft,
    extraction: { ...draft.extraction, blankConversion: true, issues: ["Blank conversion — original needed", "Payment requires bank evidence"] },
    duplicateInvoiceIds: [other],
  };
  assert.deepEqual(invoiceStateBadges(record).map((badge) => badge.label), ["To review", "Original needed"]);
  assert.deepEqual(invoiceStateBadges({ ...draft, duplicateInvoiceIds: [other] }).map((badge) => badge.label), ["To review", "Possible duplicate"]);
  const markup = invoiceRecordMarkup(record, escape, { siblings: { [other]: "Example, 12.00 USD, 1 Oct 2026" } });
  const note = markup.slice(markup.indexOf("data-invoice-check"), markup.indexOf("data-invoice-group"));
  assert.equal(count(note, "<li>"), 3);
  assert.match(note, /The PDF came through blank\. Ask the sender for the original/);
  assert.match(note, new RegExp(`Same provider and invoice number as <a href="/bookkeeping\\?view=invoices&amp;invoice=${other}" data-invoice-open="${other}">Example, 12\\.00 USD, 1 Oct 2026</a>`));
  // The other draft is named, never shown as an id.
  assert.ok(!note.replaceAll(`invoice=${other}`, "").replaceAll(`open="${other}"`, "").includes(other.slice(0, 8)));
});

test("the queue lists what is to review first, as links that hold the selection", () => {
  const rows = [
    { ...draft, id: "b".repeat(64), status: "confirmed", publicationStatus: "complete", fields: { ...draft.fields, counterparty: "Amazon Web Services", transactionDate: "2026-08-02" } },
    { ...draft, id: "c".repeat(64), fields: { ...draft.fields, counterparty: "OpenAI", description: "ChatGPT Plus", transactionDate: "2026-08-01" } },
    { ...draft, id: "d".repeat(64), status: "rejected", fields: { counterparty: "" } },
  ];
  const markup = invoiceQueueMarkup(rows, escape, { selectedId: "c".repeat(64) });
  assert.deepEqual([...markup.matchAll(/data-review-invoice="([a-d])/g)].map((match) => match[1]), ["c", "b", "d"]);
  assert.match(markup, new RegExp(`<a class="dk-split__item invoice-queue__row" href="/bookkeeping\\?view=invoices&amp;invoice=${"c".repeat(64)}"[\\s\\S]*?aria-current="true"`));
  assert.equal(count(markup, 'aria-current="true"'), 1);
  // Only an invoice to review carries a badge; amounts and dates read as data.
  assert.equal(count(markup, 'class="dk-badge'), 1);
  assert.ok(markup.includes('<span class="dk-mono">12.00 USD</span><span class="dk-mono">1 Aug 2026</span>'));
  assert.ok(markup.includes("<span>Published</span>") && markup.includes("<span>Rejected</span>") && markup.includes("Unidentified provider"));
  const empty = invoiceQueueMarkup([], escape);
  assert.ok(empty.includes("No invoices received.") && !empty.includes("dk-split__items"));
});

test("the review is a list–detail split, and publication readiness is a closed row under the list", () => {
  const shell = invoiceReviewShellMarkup();
  assert.match(shell, /<h1 class="dk-page-header__title" id="invoice-review-heading">Forwarded invoices<\/h1>/);
  assert.ok(shell.indexOf("dk-split__list") < shell.indexOf("dk-split__detail"));
  assert.ok(shell.includes('data-view="list"'));
  const blocked = invoiceReadinessMarkup({ ready: false, checks: [{ name: "source-storage", ready: true, message: "ok" }, { name: "publication-config", ready: false, message: "Settings missing" }] }, escape);
  assert.match(blocked, /<summary>Publication is blocked · 1 check<\/summary>/);
  assert.match(blocked, /Source storage: ready<\/li><li>Publication settings: needs attention<span class="invoice-readiness__why">Settings missing/);
  assert.match(invoiceReadinessMarkup({ ready: true, checks: [] }, escape), /Publication is ready/);
  assert.match(invoiceReadinessMarkup({ error: "offline" }, escape), /Publication could not be checked/);
});

test("the open invoice's row is marked, and unmarked while none is open", () => {
  const row = (id) => ({
    dataset: { reviewInvoice: id },
    attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    removeAttribute(name) { delete this.attrs[name]; },
  });
  const rows = [row("a"), row("b")];
  const list = { querySelectorAll: () => rows };
  const marks = () => rows.map((item) => item.attrs["aria-current"]);
  markOpenInvoiceRow(list, { id: "b" });
  assert.deepEqual(marks(), [undefined, "true"]);
  markOpenInvoiceRow(list, { id: "a" });
  assert.deepEqual(marks(), ["true", undefined]);
  markOpenInvoiceRow(list, undefined);
  assert.deepEqual(marks(), [undefined, undefined]);
});
