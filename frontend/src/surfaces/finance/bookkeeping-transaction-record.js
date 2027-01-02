// A posted bookkeeping transaction as a record page (dakit record detail, the
// record beside its document), the same page a forwarded invoice opens as:
// the way back, kind and counterparty, one state badge with the amount, the
// day and the account, the one next step, the values that can be changed as
// a form grid, then the split, the facts and closed rows. Pure markup: the
// page (bookkeeping-transaction-page.js) owns loading and events.
import { recordLayout } from "../../core/record.js";
import { sponsorRecordPath } from "../../core/sponsor-routes.js";
import { cashDate, ledgerDate, monthLabel } from "./bookkeeping-format.js";
import { CLASSIFICATION_FIELDS, eurValue, originalValue, readableTransactionDescription } from "./bookkeeping-ledger.js";
import { bookkeepingVendorPresentation } from "./bookkeeping-vendors.js";
import { invoicePath } from "./invoice-record.js";
import { BOOKKEEPING_ORIGIN } from "./record-page.js";

const text = (value) => String(value ?? "").trim();
const filled = (value) => text(value) !== "";
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const capitalize = (value) => (value ? value.charAt(0).toUpperCase() + value.slice(1) : "");

function requiredRenderers(escape, formatAmount) {
  if (typeof escape !== "function") throw new TypeError("escape must be a function");
  if (typeof formatAmount !== "function") throw new TypeError("formatAmount must be a function");
  const amount = (value, currency) => String(formatAmount(value, currency));
  return {
    e: (value) => escape(String(value ?? "")),
    amount,
    // Money in reads "+", money out "−", as in the month table.
    signed: (value, currency) => `${value < 0 ? "−" : "+"}${amount(Math.abs(value), currency)}`,
  };
}

const DOCUMENT_KINDS = { receipt: "Receipt", "credit-note": "Credit note", credit_note: "Credit note", "other-evidence": "Other evidence", proof: "Proof" };

/** How a file is named where it is listed or opened. */
export function documentName(document, index = 0) {
  return text(document?.filename || document?.originalFilename || document?.fileName || document?.name) || `Attached invoice ${index + 1}`;
}

// A file is shown by its name and opens from it; an invoice needs no kind.
function documentRowMarkup(document, index, e) {
  const id = text(document?.id || document?.documentId);
  const filename = documentName(document, index);
  const kind = DOCUMENT_KINDS[String(document?.documentType || "").toLowerCase()] || "";
  const name = id
    ? `<button type="button" class="bk-text-link bk-tx-row__name" data-view-document="${e(id)}" aria-label="${e(`Open ${filename}`)}">${e(filename)}</button>`
    : `<span class="bk-tx-row__name">${e(filename)}</span>`;
  return `<li class="bk-tx-row">${name}${kind ? `<span class="bk-tx-row__meta">${e(kind)}</span>` : ""}</li>`;
}

/** How many suggestions a loaded result holds; null when the read failed. */
export function suggestionCounts(suggestions) {
  if (!suggestions || suggestions.failed) return null;
  return { documents: (suggestions.documents || []).length, deals: (suggestions.sponsor?.deals || []).length };
}

/**
 * Files and sponsor deals that may belong to the transaction. With `lead`
 * the first one carries the record's filled button; the rest stay secondary.
 */
export function suggestionsMarkup({ suggestions, humanize, formatAmount, e, lead = false }) {
  const documents = suggestions?.documents || [];
  const deals = suggestions?.sponsor?.deals || [];
  const why = (reasons) => e(capitalize((reasons || []).join(", ")));
  const variant = (index) => (lead && index === 0 ? "primary" : "secondary");
  const documentItems = documents.map((item, index) => {
    const facts = item.facts || {};
    const type = humanize ? humanize(item.documentType || "document") : String(item.documentType || "document");
    const parts = [
      facts.counterparty,
      facts.amount ? formatAmount(facts.amount, facts.currency) : "",
      facts.transactionDate ? ledgerDate(facts.transactionDate) : "",
    ].filter(Boolean);
    const label = [type, ...parts].join(" · ");
    return `<li class="bk-tx-row">
        <div class="bk-tx-row__text">
          <button type="button" class="bk-text-link bk-tx-row__name" data-view-document="${e(item.id)}"
            aria-label="${e(`View ${label}`)}">${e(label)}</button>
          <span class="bk-tx-row__meta">${why(item.reasons)}</span>
        </div>
        <button type="button" class="dk-button dk-button--${variant(index)} dk-button--sm" data-attach-suggestion="${e(item.id)}">Attach</button>
      </li>`;
  });
  const dealItems = deals.map((deal, index) => `<li class="bk-tx-row">
      <div class="bk-tx-row__text">
        <span class="bk-tx-row__name">Sponsor deal · ${e(deal.organizationName || "Sponsor")}${deal.dealTitle ? ` · ${e(deal.dealTitle)}` : ""}${
          Number(deal.outstanding) > 0 ? ` · ${e(formatAmount(deal.outstanding, deal.currency))} outstanding` : ""}</span>
        <span class="bk-tx-row__meta">${why(deal.reasons)}</span>
      </div>
      <a class="dk-button dk-button--${variant(documents.length + index)} dk-button--sm" href="${e(sponsorRecordPath("deal", deal.dealId))}">Open deal</a>
    </li>`);
  return `<ul class="bk-tx-rows">${[...documentItems, ...dealItems].join("")}</ul>`;
}

function candidateLabel(candidate, { signed }) {
  const line = candidate?.line || {};
  const value = Number(line.amount);
  const amountText = filled(line.amount) && Number.isFinite(value) ? signed(value, line.currency || "EUR") : "Amount unavailable";
  return [
    line.date ? ledgerDate(line.date) : "Date unavailable",
    amountText,
    line.counterparty || "Counterparty unavailable",
    line.reference || "",
    candidate?.accountLabel || "",
  ].filter(Boolean).join(" · ");
}

function candidateSelectMarkup(candidates, renderers) {
  const { e } = renderers;
  const options = candidates.map((candidate) => {
    const bankKey = text(candidate?.bankKey);
    return bankKey ? `<option value="${e(bankKey)}">${e(candidateLabel(candidate, renderers))}</option>` : "";
  }).join("");
  return `<select class="dk-select bk-tx-candidates" data-statement-candidate aria-label="Statement line">${options}</select>`;
}

const linkLineButton = (variant) =>
  `<button type="button" class="dk-button dk-button--${variant}" data-link-statement-row>Link line</button>`;

const MARK_REVIEWED = { label: "Mark reviewed", attributes: "data-mark-reviewed" };
const UPLOAD_PDF = { label: "Upload PDF", attributes: "data-tx-upload" };

/** The one step a transaction waits for: "invoice", "category", "statement", "review" or "" when nothing is left. */
export function transactionStep(view) {
  if (view.voided) return "";
  if (view.needsInvoice) return "invoice";
  if (view.review?.classified === false) return "category";
  if (view.statementCandidates.length && !view.statementLink) return "statement";
  if (view.awaitsReview) return "review";
  return "";
}

// The next step, said once, with its one control.
function nextMarkup(view, renderers) {
  if (view.voided) return "";
  const base = { attributes: "data-tx-next" };
  if (view.step === "invoice") {
    const { counts } = view;
    const dealOnly = counts && !counts.documents && counts.deals > 0;
    const found = counts ? counts.documents + counts.deals : 0;
    return recordLayout.nextMarkup({
      ...base,
      text: dealOnly ? "Match it to a sponsor deal" : "Attach the invoice",
      meta: dealOnly ? `${plural(counts.deals, "possible deal")} below` : found ? `${plural(found, "suggested match", "suggested matches")} below` : "",
      // The best suggestion carries the filled button; with none, uploading the file is the step.
      action: { ...UPLOAD_PDF, variant: found ? "secondary" : "primary" },
    });
  }
  if (view.step === "category") {
    return recordLayout.nextMarkup({ ...base, text: "Set the category", action: { label: "Go to Category", attributes: 'data-tx-go="category"' } });
  }
  if (view.step === "statement") {
    return recordLayout.nextMarkup({
      ...base,
      text: "Match it to a statement line",
      detailHtml: candidateSelectMarkup(view.statementCandidates, renderers),
      actionHtml: linkLineButton("primary"),
    });
  }
  if (view.step === "review") {
    return recordLayout.nextMarkup({
      ...base,
      text: view.hasDocument ? "Check it against the PDF, then mark it reviewed" : "Check it, then mark it reviewed",
      action: { ...MARK_REVIEWED, variant: "primary" },
    });
  }
  return recordLayout.nextMarkup({ ...base, idle: true, text: "Nothing left to do" });
}

function statementFacts(link, view, { signed }) {
  const line = link.line || {};
  const rowIndex = Number(link.statementRowIndex);
  const hasRow = link.statementRowIndex !== null && link.statementRowIndex !== undefined && Number.isInteger(rowIndex) && rowIndex >= 0;
  return [
    ["Account", link.accountLabel === view.account ? "" : link.accountLabel],
    ["Statement", /^\d{4}-\d{2}$/.test(text(link.statementPeriod)) ? monthLabel(link.statementPeriod) : link.statementPeriod],
    ["Line date", line.date ? ledgerDate(line.date) : ""],
    ["Line amount", filled(line.amount) && Number.isFinite(Number(line.amount))
      ? { text: signed(Number(line.amount), line.currency || "EUR"), data: true } : ""],
    ["Name on the statement", line.counterparty],
    ["Reference", line.reference],
    ["Line in the file", hasRow ? String(rowIndex + 1) : ""],
  ];
}

function openStatementMarkup(link, e) {
  const statementId = text(link.statementId);
  return statementId
    ? `<div><button type="button" class="dk-button dk-button--secondary dk-button--sm" data-view-bank-statement="${e(statementId)}">Open statement</button></div>`
    : "";
}

// The matched line is reference material: a closed row that says which line.
function matchedStatementMarkup(view, renderers) {
  const link = view.statementLink;
  const line = link.line || {};
  const period = /^\d{4}-\d{2}$/.test(text(link.statementPeriod)) ? monthLabel(link.statementPeriod) : text(link.statementPeriod);
  return recordLayout.disclosureMarkup({
    title: "Statement line",
    meta: [period ? `${period} statement` : "", line.date ? `line of ${ledgerDate(line.date)}` : ""].filter(Boolean).join(", "),
    open: view.isOpen("statement"),
    attributes: 'data-tx-disclosure="statement"',
    bodyHtml: recordLayout.factsMarkup(statementFacts(link, view, renderers)) + openStatementMarkup(link, renderers.e),
  });
}

// While another step comes first, the statement match keeps its control in a section of its own.
function statementSectionMarkup(view, renderers) {
  return recordLayout.sectionMarkup({
    title: "Statement",
    attributes: "data-tx-statement",
    bodyHtml: `<div class="bk-tx-match">${candidateSelectMarkup(view.statementCandidates, renderers)}${linkLineButton("secondary")}</div>`,
  });
}

function selectField({ field, label, value, options, needed, e }) {
  const current = text(value);
  const list = current && !options.includes(current) ? [...options, current] : options;
  return `<label class="dk-field"><span class="dk-label">${label}${
    needed ? ' <span class="dk-field__flag" data-tx-needed>needed</span>' : ""}</span>
      <select class="dk-select" name="${field}">
        <option value=""${current ? "" : " selected"}>–</option>
        ${list.map((option) => `<option value="${e(option)}"${option === current ? " selected" : ""}>${e(option)}</option>`).join("")}
      </select></label>`;
}

// What can be changed here: what the payment was for, and how it is classified.
function formMarkup(transaction, view, e) {
  if (view.voided) return "";
  const what = view.editableWhat
    ? `<label class="dk-field dk-field--wide"><span class="dk-label">What for</span>
        <input class="dk-input" name="description" value="${e(view.description)}" maxlength="300" /></label>`
    : "";
  const selects = CLASSIFICATION_FIELDS.map(({ field, label }) => selectField({
    field, label, value: transaction[field], options: view.vocabulary[field] || [],
    needed: field === "category" && view.review?.classified === false, e,
  })).join("");
  return `<form class="bk-tx-form" data-tx-fields novalidate>
      ${recordLayout.sectionMarkup({ title: "Booking", bodyHtml: `<div class="dk-form-grid">${what}${selects}</div>` })}
      <div class="invoice-record__save"><button type="submit" class="dk-button dk-button--secondary" data-tx-save disabled>Save changes</button>
        <span class="invoice-record__quiet" data-tx-unsaved hidden>Not saved yet</span></div>
    </form>`;
}

// One row per invoice a payment was split across.
function allocationsMarkup(transaction, { e, signed }) {
  const allocations = Array.isArray(transaction.allocations) ? transaction.allocations : [];
  if (!allocations.length) return "";
  const direction = (eurValue(transaction) ?? originalValue(transaction) ?? -1) < 0 ? -1 : 1;
  const rows = allocations.map((allocation) => {
    const value = Number(allocation.amount);
    const currency = text(allocation.currency || transaction.currency || "EUR").toUpperCase();
    const what = text(allocation.description) || text(allocation.counterparty) || "Invoice row";
    const meta = [allocation.counterparty && allocation.description ? allocation.counterparty : "", allocation.category].filter(filled).join(" · ");
    return `<li class="bk-tx-row">
        <div class="bk-tx-row__text"><span class="bk-tx-row__name">${e(what)}</span>${meta ? `<span class="bk-tx-row__meta">${e(meta)}</span>` : ""}</div>
        ${Number.isFinite(value) ? `<span class="dk-mono bk-tx-row__amount">${e(signed(direction * Math.abs(value), currency))}</span>` : ""}
      </li>`;
  }).join("");
  return recordLayout.sectionMarkup({
    title: "Split", meta: plural(allocations.length, "invoice row"), attributes: "data-tx-allocations",
    bodyHtml: `<ul class="bk-tx-rows">${rows}</ul>`,
  });
}

function detailFacts(transaction, view, { e, amount, signed }) {
  const presentation = bookkeepingVendorPresentation(transaction);
  const currency = text(transaction.currency || "EUR").toUpperCase();
  const original = originalValue(transaction);
  const vatCurrency = text(transaction.vatCurrency || currency).toUpperCase();
  const eurVat = Number(transaction.vatEur);
  // No VAT, or a zero, is not a fact worth a row.
  const vat = filled(transaction.vatEur) && Number.isFinite(eurVat)
    ? (eurVat ? amount(eurVat, "EUR") : "")
    : Number(transaction.vatAmount) ? amount(transaction.vatAmount, vatCurrency) : "";
  const reverseCharge = transaction.reverseCharge === true || String(transaction.reverseCharge).toLowerCase() === "true";
  const rate = text(transaction.exchangeRate);
  const booked = text(transaction.transactionDate).slice(0, 10);
  const rawName = text(presentation.rawCounterparty);
  const reviewedOn = view.review?.review === "reviewed" ? text(view.review.reviewedAt).slice(0, 10) : "";
  const invoiceId = text(transaction.invoiceId);
  const number = text(transaction.invoiceNumber);
  const plain = [
    // The form holds these while the record can be changed.
    ["What for", view.voided || !view.editableWhat ? view.description : ""],
    ["Type", view.voided ? transaction.subtype : ""],
    ["Category", view.voided ? transaction.category : ""],
    // The state line shows the day the money moved, as the month table does.
    ["Transaction date", booked && view.date && booked !== view.date ? ledgerDate(booked) : ""],
    // The state line shows the EUR value; a payment in another currency adds what was charged.
    ["Original amount", original !== null && view.eur !== null ? { text: signed(original, currency), data: true } : ""],
    ["Exchange rate", rate ? [`1 EUR = ${rate} ${currency}`, transaction.exchangeRateDate ? ledgerDate(transaction.exchangeRateDate) : "",
      transaction.exchangeRateSource].filter(filled).join(" · ") : ""],
    ["VAT", [vat, reverseCharge ? "Reverse charge" : ""].filter(Boolean).join(" · ")],
    ["Reviewed on", reviewedOn ? ledgerDate(reviewedOn) : ""],
    ["Name at the bank", rawName && rawName !== view.title ? rawName : ""],
  ].map(([term, value]) => [term, typeof value === "string" ? text(value) : value]).filter(([, value]) => value !== "" && value != null)
    .map(([term, value]) => [term, typeof value === "string" ? { html: e(value) } : value]);
  // The invoice this payment was booked from keeps its own record: how it was read, verified and published.
  if (invoiceId) plain.push(["Forwarded invoice", { html: `<a href="${e(invoicePath(invoiceId))}" data-tx-invoice>${e(number ? `No. ${number}` : "Verified invoice")}</a>` }]);
  return plain;
}

/** The badges of the head: the review state, and a second one only for what the next step is about. */
export function transactionStateBadges(view) {
  if (view.voided) return [{ label: "Voided", attributes: 'data-tx-state="voided"' }];
  const review = view.review?.kind === "transaction" ? view.review.review : "";
  const state = review === "pending" ? { label: "Pending review", tone: "info", attributes: 'data-tx-state="pending"' }
    : review === "reviewed" ? { label: "Reviewed", tone: "success", attributes: 'data-tx-state="reviewed"' }
    : { label: "Posted", attributes: 'data-tx-state="posted"' };
  const flag = view.step === "invoice" ? { label: "No invoice", tone: "warning", attributes: "data-tx-flag" }
    : view.step === "category" ? { label: "No category", tone: "warning", attributes: "data-tx-flag" } : null;
  return [state, flag].filter(Boolean);
}

/**
 * The transaction record. The caller supplies the attached files (`invoices`,
 * the first one is shown beside the record), the statement context, the
 * loaded suggestions, the review row, the Type and Category values in use and
 * the way back; `noInvoiceNeeded` is set for a row that needs none (a tax, a
 * bank fee recorded in reconciliation); `isOpen(key)` restores an opened row.
 */
export function transactionRecordMarkup({
  transaction = {},
  invoices = [],
  statementLink = null,
  statementCandidates = [],
  suggestions = null,
  accountName = "",
  // The row's entry in its month's review state: pending, reviewed or exempt.
  review = null,
  noInvoiceNeeded = false,
  vocabulary = {},
  origin = BOOKKEEPING_ORIGIN,
  documentHtml = "",
  humanize,
  isOpen = () => false,
  escape,
  formatAmount,
} = {}) {
  const renderers = requiredRenderers(escape, formatAmount);
  const { e, signed } = renderers;
  const invoiceList = Array.isArray(invoices) ? invoices : [];
  const candidates = Array.isArray(statementCandidates) ? statementCandidates : [];
  const voided = transaction.voidStatus === "voided";
  const eur = eurValue(transaction);
  const original = originalValue(transaction);
  const currency = text(transaction.currency || "EUR").toUpperCase();
  const income = String(transaction.entryType || "").toLowerCase().includes("income");
  const exempt = review?.review === "exempt";
  const view = {
    title: text(transaction.counterparty) || "Unknown",
    description: readableTransactionDescription(transaction),
    voided,
    eur,
    needsInvoice: !voided && invoiceList.length === 0 && !noInvoiceNeeded && !exempt,
    hasDocument: invoiceList.length > 0,
    statementLink,
    statementCandidates: candidates,
    counts: suggestionCounts(suggestions),
    account: text(accountName),
    review,
    awaitsReview: !voided && review?.kind === "transaction" && review.review === "pending",
    vocabulary,
    date: cashDate(transaction),
    // A payment a sponsor deal holds takes only its Type and Category.
    editableWhat: !filled(transaction.sponsorDealId),
    isOpen,
  };
  view.step = transactionStep(view);
  const amountFact = eur !== null ? signed(eur, "EUR") : original !== null ? signed(original, currency) : "";
  const deal = filled(transaction.sponsorDealId)
    ? ` · <a href="${e(sponsorRecordPath("deal", transaction.sponsorDealId))}">Sponsor deal</a>` : "";
  const headHtml = recordLayout.headMarkup({
    back: { label: origin.label, href: origin.href, attributes: "data-record-back" },
    contextHtml: `${income ? "Income" : "Expense"}${deal}`,
    title: view.title,
    titleAttributes: 'tabindex="-1"',
    status: transactionStateBadges(view),
    facts: [
      amountFact ? { text: amountFact, data: true, attributes: "data-tx-amount" } : null,
      view.date ? ledgerDate(view.date) : null,
      view.account || null,
    ].filter(Boolean),
    secondary: [
      invoiceList.length ? { label: "Open PDF", attributes: "data-tx-open-pdf" } : null,
      view.awaitsReview && view.step !== "review" ? MARK_REVIEWED : null,
    ].filter(Boolean),
    more: !voided && review?.kind === "transaction" && review.review === "reviewed"
      ? [{ label: "Set back to pending review", attributes: "data-unmark-reviewed" }] : [],
  });

  const found = view.counts ? view.counts.documents + view.counts.deals : 0;
  const suggestionList = found
    ? suggestionsMarkup({ suggestions, humanize, formatAmount: renderers.amount, e, lead: view.needsInvoice })
    : "";
  const others = invoiceList.slice(1);
  const facts = recordLayout.factsMarkup(detailFacts(transaction, view, renderers));
  const disclosures = [
    statementLink ? matchedStatementMarkup(view, renderers) : "",
    // With an invoice attached, further matches are secondary: a closed row, and no row when there are none.
    !view.needsInvoice && found ? recordLayout.disclosureMarkup({
      title: "Other suggestions",
      meta: [view.counts.documents ? plural(view.counts.documents, "file") : "", view.counts.deals ? plural(view.counts.deals, "sponsor deal") : ""]
        .filter(Boolean).join(", "),
      open: isOpen("suggestions"),
      attributes: 'data-tx-disclosure="suggestions"',
      bodyHtml: suggestionList,
    }) : "",
  ].filter(Boolean).join("");
  const mainHtml = [
    view.needsInvoice && found ? recordLayout.sectionMarkup({ title: "Suggested matches", attributes: "data-tx-suggestions", bodyHtml: suggestionList }) : "",
    !view.voided && (suggestions?.pending || suggestions?.failed) ? recordLayout.sectionMarkup({
      title: "Suggested matches", attributes: "data-tx-suggestions",
      bodyHtml: suggestions.pending
        ? '<p class="bk-tx-note" role="status">Loading suggestions…</p>'
        : '<p class="bk-tx-note" role="status">Suggestions could not be loaded.</p>',
    }) : "",
    // The first file is shown beside the record; the others open by name.
    others.length ? recordLayout.sectionMarkup({
      title: "Other documents", attributes: "data-tx-documents",
      bodyHtml: `<ul class="bk-tx-rows">${others.map((document, index) => documentRowMarkup(document, index + 1, e)).join("")}</ul>`,
    }) : "",
    formMarkup(transaction, view, e),
    allocationsMarkup(transaction, renderers),
    candidates.length && !statementLink && view.step !== "statement" ? statementSectionMarkup(view, renderers) : "",
    facts ? recordLayout.sectionMarkup({ title: "Details", bodyHtml: facts }) : "",
    disclosures ? `<div class="dk-disclosures">${disclosures}</div>` : "",
  ].filter(Boolean).join("");
  return recordLayout.markup({
    className: "bk-record-page bk-tx-record",
    attributes: `data-tx-record="${e(transaction.id || "")}"`,
    documentLabel: invoiceList.length ? documentName(invoiceList[0]) : "",
    documentHtml: invoiceList.length ? documentHtml : "",
    headHtml,
    nextHtml: nextMarkup(view, renderers),
    mainHtml,
  });
}
